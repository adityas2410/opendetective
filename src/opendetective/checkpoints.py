"""Manual, case-scoped snapshots of validated graph data."""
import json
import stat
from contextlib import closing
from datetime import datetime, timezone
from uuid import UUID, uuid4

from .graph import GraphError, load_saved_graph, read_findings, validate_graph
from .processing_workflow import connect, publication, store_pending, finish_publication, transaction


def initialize(db):
    db.executescript("""
        CREATE TABLE IF NOT EXISTS graph_checkpoints (
            id TEXT PRIMARY KEY, caseId TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
            name TEXT NOT NULL, created TEXT NOT NULL, baseRevision INTEGER NOT NULL,
            sources TEXT NOT NULL, snapshot TEXT NOT NULL, restoring INTEGER, UNIQUE(caseId,name)
        );
        CREATE TRIGGER IF NOT EXISTS drop_dependent_checkpoints BEFORE DELETE ON evidence
        BEGIN
            DELETE FROM graph_checkpoints WHERE caseId=OLD.caseId
                AND OLD.id IN (SELECT value FROM json_each(graph_checkpoints.sources));
        END;
    """)


def sources(graph):
    return sorted({c["id"] for collection in ("nodes", "relationships") for item in graph[collection]
                   for f in item["findings"] for c in f["citations"]})


def available(directory, identifier):
    try:
        return stat.S_ISREG((directory / str(UUID(identifier))).stat().st_mode)
    except FileNotFoundError:
        return False


def prune_missing(db, directory, case):
    # A temporary I/O failure must leave all saved copies intact.
    if not directory.is_dir():
        raise GraphError("The case evidence folder is unavailable.")
    refs = db.execute("""SELECT DISTINCT value FROM graph_checkpoints, json_each(sources)
                         WHERE caseId=?""", (case,)).fetchall()
    for row in refs:
        if not available(directory, row[0]):
            db.execute("""DELETE FROM graph_checkpoints WHERE caseId=?
                          AND ? IN (SELECT value FROM json_each(sources))""", (case, row[0]))


def list_saved(db, case):
    return [dict(row) for row in db.execute("""
        SELECT id,name,created,baseRevision,restoring FROM graph_checkpoints
        WHERE caseId=? ORDER BY created DESC,rowid DESC""", (case,))]


def current(db, data, case, expected):
    graph = load_saved_graph(data, case)
    record = publication(db, case)
    if record["pendingJson"] or db.execute("SELECT 1 FROM graph_cleanup WHERE caseId=?", (case,)).fetchone():
        raise GraphError("Finish the pending graph update first.")
    if not graph["revision"] or graph["revision"] != record["revision"] or expected != graph["revision"]:
        raise GraphError("The current graph changed. Refresh and try again.")
    return graph


def checkpoint_name(name):
    if not isinstance(name, str) or len(name.strip()) > 120:
        raise GraphError("Use up to 120 characters for the checkpoint name.")
    return name.strip()


def rename(db, case, key, name):
    label = checkpoint_name(name)
    if not label:
        raise GraphError("Enter a checkpoint name.")
    entries = list_saved(db, case)
    target = next((entry for entry in entries if entry["id"] == key), None)
    if not target:
        raise GraphError("This checkpoint is no longer available.")
    if target["restoring"] is not None:
        raise GraphError("Finish restoring this checkpoint before renaming it.")
    if any(entry["id"] != key and entry["name"].casefold() == label.casefold() for entry in entries):
        raise GraphError("A checkpoint with this name already exists.")
    db.execute("UPDATE graph_checkpoints SET name=? WHERE caseId=? AND id=?", (label, case, key))


def save(db, directory, graph, name):
    case = graph["caseId"]
    validate_graph(graph, read_findings(db, case)[0])
    refs = sources(graph)
    if any(not available(directory, key) for key in refs):
        raise GraphError("A cited file is missing. Check the case evidence.")
    stamp = datetime.now(timezone.utc)
    base = checkpoint_name(name) or stamp.astimezone().strftime("%Y-%m-%d %H-%M")
    label = base
    taken = {row["name"].casefold() for row in list_saved(db, case)}
    suffix = 1
    while label.casefold() in taken:
        suffix += 1
        label = f"{base[:110]} ({suffix})"
    db.execute("""INSERT INTO graph_checkpoints VALUES (?,?,?,?,?,?,?,NULL)""",
               (str(uuid4()), case, label, stamp.isoformat(), graph["revision"],
                json.dumps(refs), json.dumps(graph, ensure_ascii=False)))


def read_snapshot(db, case, key):
    row = db.execute("SELECT snapshot FROM graph_checkpoints WHERE caseId=? AND id=?", (case, key)).fetchone()
    if not row:
        raise GraphError("This checkpoint is no longer available.")
    graph = json.loads(row[0])
    if graph["caseId"] != case:
        raise GraphError("The checkpoint belongs to another case.")
    validate_graph(graph, read_findings(db, case)[0])
    return graph


def stage_restore(db, data, case, request):
    key = request.get("checkpointId")
    restored = read_snapshot(db, case, key)
    prior = publication(db, case)
    if prior["pendingJson"]:
        retry = db.execute("SELECT restoring FROM graph_checkpoints WHERE caseId=? AND id=?", (case, key)).fetchone()
        restored["revision"] = prior["revision"] + 1
        if retry[0] == restored["revision"] and json.loads(prior["pendingJson"]) == restored:
            return
        raise GraphError("Finish the pending publication before restoring.")
    graph = current(db, data, case, request.get("revision"))
    choice = request.get("choice")
    if choice == "save":
        save(db, data / "evidence" / case, graph, request.get("name", ""))
    elif choice != "discard":
        if choice != "clean" or not any(item["baseRevision"] == graph["revision"] for item in list_saved(db, case)):
            raise GraphError("Save or discard the current changes before switching checkpoints.")
    # A restore moves the working graph forward by one publication revision.
    # Existing graph work will rebase on that revision when imports resume.
    restored["revision"] = graph["revision"] + 1
    store_pending(db, case, None, restored)
    db.execute("UPDATE graph_checkpoints SET restoring=? WHERE caseId=? AND id=?",
               (restored["revision"], case, key))


def checkpoints(data, case, request):
    directory = data / "evidence" / case
    action = request["action"]
    key = request.get("checkpointId")
    with closing(connect(data)) as db:
        initialize(db)
        # Commit cleanup even when the requested checkpoint itself disappeared.
        with transaction(db):
            if not db.execute("SELECT 1 FROM cases WHERE id=?", (case,)).fetchone():
                raise GraphError("Case unavailable.")
            if db.execute("SELECT 1 FROM graph_checkpoints WHERE caseId=?", (case,)).fetchone():
                prune_missing(db, directory, case)
        with transaction(db):
            # A restarted import may have finished a previously staged restore.
            db.execute("""UPDATE graph_checkpoints SET baseRevision=restoring,restoring=NULL
                          WHERE caseId=? AND restoring<=?""", (case, publication(db, case)["revision"]))
            result = {}
            if action == "save":
                save(db, directory, current(db, data, case, request.get("revision")), request.get("name", ""))
            elif action == "rename":
                rename(db, case, key, request.get("name"))
            elif action == "preview":
                result["preview"] = read_snapshot(db, case, key)
            elif action == "restore":
                stage_restore(db, data, case, request)
            elif action == "delete":
                if db.execute("SELECT 1 FROM graph_checkpoints WHERE caseId=? AND id=? AND restoring IS NOT NULL",
                              (case, key)).fetchone():
                    raise GraphError("Finish restoring this checkpoint before deleting it.")
                db.execute("DELETE FROM graph_checkpoints WHERE caseId=? AND id=?", (case, key))
            elif action != "list":
                raise GraphError("Unknown checkpoint action.")
        if action == "restore":
            finish_publication(db, data, case, request.get("graphDatabase"), result.update)
            db.execute("""UPDATE graph_checkpoints SET baseRevision=restoring,restoring=NULL
                          WHERE caseId=? AND id=? AND restoring IS NOT NULL""", (case, key))
        result["entries"] = list_saved(db, case)
        return result
