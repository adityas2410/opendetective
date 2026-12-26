"""One durable LangGraph workflow from local evidence preparation to graph publication."""

import json
import sqlite3
import sys
from contextlib import closing, contextmanager
from datetime import datetime, timezone
from pathlib import Path
from time import monotonic
from typing import TypedDict
from uuid import UUID

from langgraph.checkpoint.sqlite import SqliteSaver
from langgraph.errors import GraphInterrupt
from langgraph.graph import END, START, StateGraph
from langgraph.types import Command, interrupt
from neo4j.exceptions import DriverError, Neo4jError

from .chat_sources import ChatError
from .evidence_analysis import analyze_chunk
from .evidence_processing import prepare_evidence
from .graph import (GraphError, empty_graph, graph_connection, load_saved_graph, publish_graph,
                    read_findings, remove_case_graph, save_graph, validate_graph, workspace_id)
from .graph_generation import check_case_graph, generate_graph, prune_graph
from .model_errors import error_diagnostics
from .vector_index import embed_documents, index_batch, search_representations, vector_candidates


class ProcessingState(TypedDict, total=False):
    more: bool
    additionIds: list[str]
    semanticIds: list[str]
    generationOffset: int


def connect(data: Path):
    db = sqlite3.connect(data / "opendetective.sqlite", timeout=5, isolation_level=None)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA foreign_keys = ON")
    return db


@contextmanager
def transaction(db):
    db.execute("BEGIN IMMEDIATE")
    try:
        yield
        db.execute("COMMIT")
    except BaseException:
        db.execute("ROLLBACK")
        raise


def now():
    return datetime.now(timezone.utc).isoformat()


def job_record(db, case_id, evidence_id):
    row = db.execute("""
        SELECT j.*, e.name, e.format, c.embeddingModel FROM evidence_processing_jobs j
        JOIN evidence e ON e.id = j.id AND e.caseId = j.caseId JOIN cases c ON c.id = j.caseId
        WHERE j.caseId = ? AND j.id = ? AND j.phase IS NOT NULL AND j.id NOT IN (SELECT id FROM pending_evidence_removals)
        AND j.caseId NOT IN (SELECT caseId FROM pending_case_deletions)
    """, (case_id, evidence_id)).fetchone()
    if row is None:
        raise ChatError("Evidence is no longer available for processing.")
    return dict(row)


def publication(db, case_id):
    row = db.execute("SELECT * FROM graph_publications WHERE caseId = ?", (case_id,)).fetchone()
    return dict(row) if row else {"revision": 0, "pendingJson": None, "pendingJob": None}


def store_pending(db, case_id, job_id, graph):
    db.execute("""
        INSERT INTO graph_publications(caseId, revision, pendingJob, pendingJson) VALUES (?, ?, ?, ?)
        ON CONFLICT(caseId) DO UPDATE SET pendingJob=excluded.pendingJob, pendingJson=excluded.pendingJson
    """, (case_id, graph["revision"] - 1, job_id, json.dumps(graph, ensure_ascii=False)))


def finish_publication(db, data, case_id, config, report):
    record = publication(db, case_id)
    if not record["pendingJson"]:
        return
    graph = json.loads(record["pendingJson"])
    findings, locations = read_findings(db, case_id)
    validate_graph(graph, findings)
    driver, database_name = graph_connection(config)
    with driver, driver.session(database=database_name) as session:
        session.execute_write(publish_graph, workspace_id(data), graph, locations)
    # The candidate stays in SQLite until both the Neo4j transaction and the local file are durable.
    save_graph(data, graph)
    with transaction(db):
        db.execute("UPDATE graph_publications SET revision=?, pendingJob=NULL, pendingJson=NULL WHERE caseId=?", (graph["revision"], case_id))
        job_id = record["pendingJob"]
        if job_id:
            db.execute("UPDATE evidence_processing_jobs SET status='complete', phase='complete', error=NULL, updatedAt=? WHERE id=? AND caseId=?",
                       (now(), job_id, case_id))
            db.execute("DELETE FROM graph_work WHERE jobId=?", (job_id,))
    report({"stage": "complete", "graphUpdated": {"caseId": case_id, "revision": graph["revision"],
                                                      "nodes": len(graph["nodes"]), "relationships": len(graph["relationships"])}})


def run_processing(data: Path, request: dict, env_file: Path, on_progress=None):
    case_id, evidence_id = str(UUID(request["caseId"])), str(UUID(request["evidenceId"]))
    directory = data / "evidence" / case_id
    config = request.get("graphDatabase")
    report = on_progress or (lambda progress: None)
    key = request.get("apiKey")
    with closing(connect(data)) as db:
        job = job_record(db, case_id, evidence_id)
        source = {"id": evidence_id, "name": job["name"], "format": job["format"]}
        if not (directory / evidence_id).is_file():
            raise ChatError("Evidence is no longer available for processing.")

        def diagnostic(stage, event, **details):
            try:
                db.execute("INSERT INTO processing_diagnostics(jobId,createdAt,stage,event,details) VALUES (?,?,?,?,?)",
                           (evidence_id, now(), stage, event, json.dumps(details, ensure_ascii=False)))
            except sqlite3.Error as error:
                print(f"Could not persist processing diagnostic ({type(error).__name__}).", file=sys.stderr)

        def trace_stage(name, operation):
            def run(state):
                started = monotonic()
                diagnostic(name, "stage.started", provider=job["provider"], model=job["model"])
                try:
                    result = operation(state)
                except GraphInterrupt:
                    diagnostic(name, "stage.waiting", elapsedMs=round((monotonic() - started) * 1000))
                    raise
                except Exception as error:
                    diagnostic(name, "stage.failed", elapsedMs=round((monotonic() - started) * 1000), **error_diagnostics(error))
                    raise
                diagnostic(name, "stage.completed", elapsedMs=round((monotonic() - started) * 1000))
                return result
            return run

        def active(approved=False):
            current = job_record(db, case_id, evidence_id)
            if current["status"] not in ("preparing", "analyzing") or (approved and not current["approved"]):
                raise ChatError("Evidence processing was paused or canceled.")
            return current

        def require_provider():
            if request.get("providerUnavailable"):
                raise ChatError("Connect the case model provider in Settings before resuming this model request.")

        def phase(name):
            active(name != "preparing")
            db.execute("UPDATE evidence_processing_jobs SET phase=?, status=?, updatedAt=? WHERE id=?",
                       (name, "preparing" if name == "preparing" else "analyzing", now(), evidence_id))
            report({"stage": name})

        def prepare(_state):
            if not active()["prepared"]:
                phase("preparing")
                chunks = prepare_evidence(directory, source, job["embeddingModel"])
                with transaction(db):
                    active()
                    db.executemany("""INSERT INTO evidence_chunks (id,evidenceId,chunkIndex,kind,text,start,end,sourceOffset)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?)""", [(c["id"], c["evidenceId"], c["index"], c["kind"], c["text"], c["start"], c["end"], c.get("offset")) for c in chunks])
                    db.execute("UPDATE evidence_processing_jobs SET prepared=1,total=?,preparationVersion=?,updatedAt=? WHERE id=?",
                               (len(chunks), request["preparationVersion"], now(), evidence_id))
            return {}

        def authorize(_state):
            if request.get("prepareOnly") or not active()["approved"]:
                # Approval can arrive after Electron claimed this job without
                # credentials. Reclaim it with both connections before analysis.
                with transaction(db):
                    status = "queued" if active()["approved"] else "awaiting approval"
                    db.execute("UPDATE evidence_processing_jobs SET status=?,updatedAt=? WHERE id=?", (status, now(), evidence_id))
                report({"stage": status})
                interrupt(status)
            active(True)
            return {}

        def pending_chunk():
            return db.execute("""SELECT id,evidenceId,chunkIndex AS 'index',kind,text,start,end,sourceOffset AS offset
                FROM evidence_chunks WHERE evidenceId=? AND analyzed=0 ORDER BY chunkIndex LIMIT 1""", (evidence_id,)).fetchone()

        def analyze(_state):
            phase("analyzing")
            row = pending_chunk()
            if row is None:
                return {"more": False}
            require_provider()
            chunk = dict(row)
            def record(event, **details):
                diagnostic("analyzing", event, chunkId=chunk["id"], format=source["format"],
                           start=chunk["start"], end=chunk["end"], **details)
            analysis = analyze_chunk(directory, {**job, "source": source, "chunk": chunk, "apiKey": key, "diagnostic": record}, env_file)
            with transaction(db):
                active(True)
                changed = db.execute("UPDATE evidence_chunks SET analyzed=1,searchText=?,computations=? WHERE id=? AND analyzed=0",
                                     (analysis["searchText"], json.dumps(analysis.get("computations", [])), chunk["id"]))
                if changed.rowcount:
                    db.executemany("INSERT INTO evidence_findings VALUES (?, ?, ?, ?, ?, ?)",
                                   [(f"{chunk['id']}:{i}", chunk["id"], i, json.dumps(f), job["provider"], job["model"]) for i, f in enumerate(analysis["findings"])])
                    db.execute("UPDATE evidence_processing_jobs SET completed=completed+1,updatedAt=? WHERE id=?", (now(), evidence_id))
            report({"stage": "analyzing"})
            return {"more": pending_chunk() is not None}

        def embed(_state):
            phase("embedding")
            if not db.execute("SELECT 1 FROM evidence_search_chunks WHERE evidenceId=? LIMIT 1", (evidence_id,)).fetchone():
                records = search_representations(db, job)
                with transaction(db):
                    active(True)
                    db.executemany("""INSERT INTO evidence_search_chunks(id,caseId,evidenceId,chunkId,text,start,end,findingIds,fingerprint)
                        VALUES (?,?,?,?,?,?,?,?,?)""", records)
            while True:
                rows = db.execute("SELECT * FROM evidence_search_chunks WHERE evidenceId=? AND indexed=0 AND vector IS NULL ORDER BY id LIMIT 16", (evidence_id,)).fetchall()
                if not rows:
                    break
                require_provider()
                vectors = embed_documents({**job, "diagnostic": lambda event, **details: diagnostic("embedding", event, **details)}, rows, key, env_file)
                with transaction(db):
                    active(True)
                    db.executemany("UPDATE evidence_search_chunks SET vector=? WHERE id=?", [(json.dumps(vector), row["id"]) for row, vector in zip(rows, vectors)])
                report({"stage": "embedding"})
            return {}

        def index(_state):
            phase("indexing")
            driver, database_name = graph_connection(config)
            with driver:
                driver.verify_connectivity()
                db.execute("INSERT OR IGNORE INTO graph_publications(caseId,revision) VALUES (?,0)", (case_id,))
                while True:
                    rows = db.execute("SELECT * FROM evidence_search_chunks WHERE evidenceId=? AND indexed=0 ORDER BY id LIMIT 32", (evidence_id,)).fetchall()
                    if not rows:
                        break
                    if any(row["vector"] is None for row in rows):
                        raise GraphError("A searchable chunk is missing its completed embedding.")
                    index_batch(driver, database_name, workspace_id(data), job, rows)
                    with transaction(db):
                        active(True)
                        db.executemany("UPDATE evidence_search_chunks SET indexed=1,vector=NULL WHERE id=?", [(row["id"],) for row in rows])
                    report({"stage": "indexing"})
            return {}

        def current_work():
            return db.execute("SELECT * FROM graph_work WHERE jobId=?", (evidence_id,)).fetchone()

        def eligible_findings():
            findings, locations = read_findings(db, case_id)
            eligible = {r["id"] for r in db.execute("SELECT id FROM evidence_processing_jobs WHERE caseId=? AND status='complete'", (case_id,))} | {evidence_id}
            return {fid: finding for fid, finding in findings.items() if locations[fid]["evidenceId"] in eligible}, locations

        def reconcile(_state):
            # A prior job may have committed Neo4j before the file was saved; repair its publication first.
            finish_publication(db, data, case_id, config, report)
            if job_record(db, case_id, evidence_id)["status"] == "complete":
                return {"more": False, "additionIds": [], "semanticIds": []}
            phase("cross-referencing")
            revision = publication(db, case_id)["revision"]
            work = current_work()
            if work is None or work["baseRevision"] != revision:
                graph = load_saved_graph(data, case_id) if revision else empty_graph(case_id)
                if graph["revision"] != revision:
                    raise GraphError("The saved case graph revision changed unexpectedly. Retry the update.")
                all_findings, _ = read_findings(db, case_id)
                graph = prune_graph(graph, all_findings)
                db.execute("""INSERT INTO graph_work(jobId,baseRevision,candidate,nextFinding) VALUES (?,?,?,0)
                    ON CONFLICT(jobId) DO UPDATE SET baseRevision=excluded.baseRevision,candidate=excluded.candidate,nextFinding=0""",
                           (evidence_id, revision, json.dumps(graph, ensure_ascii=False)))
                work = current_work()
            findings, locations = eligible_findings()
            new_ids = [fid for fid in findings if locations[fid]["evidenceId"] == evidence_id]
            addition_ids = []
            budget = 14000
            for fid in new_ids[work["nextFinding"]:work["nextFinding"] + 10]:
                size = len(json.dumps(findings[fid], ensure_ascii=False))
                if addition_ids and size > budget:
                    break
                addition_ids.append(fid)
                budget -= size
            if not addition_ids:
                return {"more": False, "additionIds": [], "semanticIds": []}
            related = vector_candidates(data, job, config, addition_ids) if revision else []
            return {"more": True, "additionIds": addition_ids, "semanticIds": related, "generationOffset": work["nextFinding"]}

        def generate(state):
            phase("generating graph")
            work = current_work()
            if work is None or work["baseRevision"] != publication(db, case_id)["revision"] or work["nextFinding"] != state["generationOffset"]:
                return {}
            findings, _ = eligible_findings()
            additions = [findings[fid] for fid in state["additionIds"] if fid in findings]
            if not additions:
                return {}
            require_provider()
            graph = json.loads(work["candidate"])
            candidate = generate_graph(graph, additions, findings, state["semanticIds"],
                                       {**job, "diagnostic": lambda event, **details: diagnostic("generating graph", event, **details)}, env_file, key,
                                       f"{evidence_id}:{work['nextFinding']}")
            with transaction(db):
                active(True)
                db.execute("UPDATE graph_work SET candidate=?,nextFinding=nextFinding+? WHERE jobId=?",
                           (json.dumps(candidate, ensure_ascii=False), len(additions), evidence_id))
            return {}

        def publish(_state):
            finish_publication(db, data, case_id, config, report)
            if job_record(db, case_id, evidence_id)["status"] == "complete":
                return {}
            phase("publishing graph")
            work = current_work()
            graph = json.loads(work["candidate"])
            findings, _ = read_findings(db, case_id)
            graph = check_case_graph(graph, findings, directory)
            graph["revision"] = publication(db, case_id)["revision"] + 1
            validate_graph(graph, findings)
            with transaction(db):
                active(True)
                store_pending(db, case_id, evidence_id, graph)
            finish_publication(db, data, case_id, config, report)
            return {}

        builder = StateGraph(ProcessingState)
        for name, stage, operation in (("prepare", "preparing", prepare), ("approval", "approval", authorize),
                                       ("analyze", "analyzing", analyze), ("embed", "embedding", embed),
                                       ("index", "indexing", index), ("reconcile", "cross-referencing", reconcile),
                                       ("generate", "generating graph", generate), ("publish", "publishing graph", publish)):
            builder.add_node(name, trace_stage(stage, operation))
        builder.add_edge(START, "prepare")
        builder.add_edge("prepare", "approval")
        builder.add_edge("approval", "analyze")
        builder.add_conditional_edges("analyze", lambda state: "analyze" if state["more"] else "embed")
        builder.add_edge("embed", "index")
        builder.add_edge("index", "reconcile")
        builder.add_conditional_edges("reconcile", lambda state: "generate" if state["more"] else "publish")
        builder.add_edge("generate", "reconcile")
        builder.add_edge("publish", END)
        checkpoint = {"configurable": {"thread_id": f"{evidence_id}:{request['preparationVersion']}"}, "recursion_limit": 100000}
        try:
            with SqliteSaver.from_conn_string(str(directory / f"processing-{evidence_id}.sqlite")) as saver:
                workflow = builder.compile(checkpointer=saver)
                snapshot = workflow.get_state(checkpoint)
                if snapshot.interrupts:
                    workflow.invoke(Command(resume=True), checkpoint)
                elif snapshot.next:
                    workflow.invoke(None, checkpoint)
                else:
                    workflow.invoke({}, checkpoint)
        except (Neo4jError, DriverError) as error:
            raise GraphError("The local Neo4j database is unavailable. Reconnect in Settings → Graph database and retry.") from error
        return {"status": job_record(db, case_id, evidence_id)["status"]}


def cleanup_graph(data, case_id, config, report):
    """Reconcile the published graph and remove deleted evidence, retrying durably when offline."""
    with closing(connect(data)) as db:
        task = db.execute("SELECT * FROM graph_cleanup WHERE caseId=?", (case_id,)).fetchone()
        if task is None:
            return
        if task["deleted"]:
            remove_case_graph(data, case_id, config)
        else:
            active = [row["id"] for row in db.execute("SELECT id FROM evidence WHERE caseId=?", (case_id,))]
            driver, database_name = graph_connection(config)
            with driver, driver.session(database=database_name) as session:
                session.run("""MATCH (n:ODEvidenceChunk {workspace:$workspace,caseId:$caseId})
                    WHERE NOT n.evidenceId IN $active DETACH DELETE n""", workspace=workspace_id(data), caseId=case_id, active=active).consume()
            record = publication(db, case_id)
            if record["revision"] or record["pendingJson"]:
                findings, _ = read_findings(db, case_id)
                previous = json.loads(record["pendingJson"]) if record["pendingJson"] else load_saved_graph(data, case_id)
                graph = check_case_graph(previous, findings, data / "evidence" / case_id)
                if graph != previous or record["pendingJson"]:
                    graph["revision"] = record["revision"] + 1
                    validate_graph(graph, findings)
                    store_pending(db, case_id, record["pendingJob"], graph)
                    finish_publication(db, data, case_id, config, report)
        db.execute("DELETE FROM graph_cleanup WHERE caseId=?", (case_id,))
