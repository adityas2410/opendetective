import json
import os
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import MagicMock, Mock, patch
from uuid import uuid4

from langchain_core.messages import AIMessage

from opendetective.graph import GraphError, graph_connection, load_saved_graph, read_findings, remove_case_graph, workspace_id, index_names
from opendetective.graph_generation import apply_delta, prune_graph, reconcile_entities, relevant_context, with_sources
from opendetective.processing_workflow import run_processing, cleanup_graph


SCHEMA = """
CREATE TABLE cases (id TEXT PRIMARY KEY, embeddingModel TEXT);
CREATE TABLE evidence (id TEXT PRIMARY KEY, caseId TEXT, name TEXT, format TEXT);
CREATE TABLE evidence_processing_jobs (id TEXT PRIMARY KEY,caseId TEXT,batchId TEXT, provider TEXT,model TEXT,description TEXT,
    status TEXT,phase TEXT,approved INTEGER,prepared INTEGER,preparationVersion INTEGER,completed INTEGER,total INTEGER,error TEXT,createdAt TEXT,updatedAt TEXT);
CREATE TABLE processing_diagnostics (id INTEGER PRIMARY KEY,jobId TEXT,createdAt TEXT,stage TEXT,event TEXT,details TEXT);
CREATE TABLE evidence_chunks (id TEXT PRIMARY KEY,evidenceId TEXT,chunkIndex INTEGER,kind TEXT,text TEXT,start INTEGER,end INTEGER,
    sourceOffset INTEGER,analyzed INTEGER DEFAULT 0,searchText TEXT DEFAULT '',computations TEXT DEFAULT '[]');
CREATE TABLE evidence_findings (id TEXT PRIMARY KEY,chunkId TEXT,ordinal INTEGER,payload TEXT,provider TEXT,model TEXT);
CREATE TABLE pending_evidence_removals (id TEXT PRIMARY KEY);
CREATE TABLE pending_case_deletions (caseId TEXT PRIMARY KEY);
CREATE TABLE evidence_search_chunks (id TEXT PRIMARY KEY,caseId TEXT,evidenceId TEXT,chunkId TEXT,text TEXT,start INTEGER,end INTEGER,
    findingIds TEXT,fingerprint TEXT,vector TEXT,indexed INTEGER DEFAULT 0);
CREATE TABLE graph_work (jobId TEXT PRIMARY KEY,baseRevision INTEGER,candidate TEXT,nextFinding INTEGER);
CREATE TABLE graph_publications (caseId TEXT PRIMARY KEY,revision INTEGER,pendingJob TEXT,pendingJson TEXT);
CREATE TABLE graph_cleanup (caseId TEXT PRIMARY KEY,deleted INTEGER,error TEXT);
"""


def analysis(directory, request, env_file):
    chunk = request["chunk"]
    text = (directory / request["id"]).read_text().strip()
    citation = {"id": request["id"], "name": request["name"], "start": chunk["start"], "end": chunk["end"], "location": "line 1"}
    return {"searchText": text, "findings": [{"kind": "entity", "subject": "Cedar", "text": text, "citations": [citation]}]}


class GraphTests(unittest.TestCase):
    def setUp(self):
        self.data = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.database = sqlite3.connect(self.data / "opendetective.sqlite", isolation_level=None)
        self.database.row_factory = sqlite3.Row
        self.addCleanup(self.database.close)
        self.database.executescript(SCHEMA)
        self.case = self.create_case()
        self.config = {"uri": "bolt://127.0.0.1:7687", "username": "neo4j", "password": "change-me", "database": "neo4j"}
        self.events, self.graph_prompts = [], []

    def create_case(self):
        case_id = str(uuid4())
        self.database.execute("INSERT INTO cases VALUES (?, 'text-embedding-3-small')", (case_id,))
        (self.data / "evidence" / case_id).mkdir(parents=True)
        return case_id

    def add_file(self, text, approved=True, case_id=None):
        case_id = case_id or self.case
        eid = str(uuid4())
        directory = self.data / "evidence" / case_id
        (directory / eid).write_text(text, encoding="utf-8")
        self.database.execute("INSERT INTO evidence VALUES (?, ?, 'inventory.txt', 'txt')", (eid, case_id))
        self.database.execute("""INSERT INTO evidence_processing_jobs VALUES (?, ?, 'batch', 'openai', 'gpt-4o-mini', 'Check inventory',
            'preparing', 'preparing', ?, 0, 1, 0, 0, NULL, ?, '')""", (eid, case_id, int(approved), str(uuid4())))
        return eid

    def run_job(self, eid, case_id=None, provider_unavailable=False):
        return run_processing(self.data, {"caseId": case_id or self.case, "evidenceId": eid,
                              "apiKey": "synthetic", "graphDatabase": self.config, "preparationVersion": 1, "providerUnavailable": provider_unavailable},
                              self.data / ".env", self.events.append)

    def graph_reply(self, messages, **_):
        context = json.loads(messages[1].content)
        self.graph_prompts.append(context)
        cached = next((node for node in context["nodes"] if node["label"] == "Cedar"), None)
        result = {"nodes": [{"id": cached["id"] if cached else "new:cedar", "kind": "entity", "label": "Cedar",
                             "findingIds": [finding["id"] for finding in context["newFindings"]]}], "relationships": [], "merges": []}
        return AIMessage(content=json.dumps(result))

    def test_approval_after_claim_requires_fresh_credentials_before_analysis(self):
        eid = self.add_file("Local preparation only.", approved=False)
        request = {"caseId": self.case, "evidenceId": eid, "preparationVersion": 1}
        # Approval arrives while the original preparation request is in flight.
        self.database.execute("UPDATE evidence_processing_jobs SET approved=1 WHERE id=?", (eid,))
        with patch("opendetective.processing_workflow.analyze_chunk") as analyze:
            result = run_processing(self.data, {**request, "prepareOnly": True}, self.data / ".env")
            self.assertEqual(result["status"], "queued")
            analyze.assert_not_called()
            self.database.execute("UPDATE evidence_processing_jobs SET status='analyzing' WHERE id=?", (eid,))
            analyze.side_effect = RuntimeError("stop at analysis")
            with self.assertRaisesRegex(RuntimeError, "stop at analysis"):
                self.run_job(eid)
            self.assertEqual(analyze.call_args.args[1]["apiKey"], "synthetic")

    def test_end_to_end_approval_and_failed_embedding_reuse(self):
        eid = self.add_file("Cedar owns inventory A.", approved=False)
        model = Mock(invoke=Mock(side_effect=self.graph_reply))
        with patch("opendetective.processing_workflow.analyze_chunk", side_effect=analysis) as analyzed, \
                patch("opendetective.processing_workflow.embed_documents", side_effect=[GraphError("Embedding unavailable"), [[1.0, 0.0, 0.1]]]) as embedded, \
                patch("opendetective.processing_workflow.graph_connection") as connection, \
                patch("opendetective.processing_workflow.index_batch"), \
                patch("opendetective.graph_generation.chat_model", return_value=model):
            driver, session = Mock(), Mock()
            driver.__enter__ = Mock(return_value=driver); driver.__exit__ = Mock(return_value=False)
            session.__enter__ = Mock(return_value=session); session.__exit__ = Mock(return_value=False)
            driver.session.return_value = session
            connection.return_value = (driver, "neo4j")
            self.assertEqual(self.run_job(eid)["status"], "awaiting approval")
            analyzed.assert_not_called(); embedded.assert_not_called(); model.invoke.assert_not_called()
            self.database.execute("UPDATE evidence_processing_jobs SET approved=1,status='analyzing' WHERE id=?", (eid,))
            with self.assertRaisesRegex(GraphError, "Embedding unavailable"):
                self.run_job(eid)
            self.assertEqual(analyzed.call_count, 1)
            self.assertEqual(self.database.execute("SELECT completed FROM evidence_processing_jobs WHERE id=?", (eid,)).fetchone()[0], 1)
            self.assertEqual(self.run_job(eid)["status"], "complete")
            self.assertEqual(analyzed.call_count, 1)
            self.assertEqual(embedded.call_count, 2)
            self.assertEqual(model.invoke.call_count, 1)
            graph = load_saved_graph(self.data, self.case)
            self.assertEqual(graph["revision"], 1)
            self.assertEqual(len(graph["nodes"]), 2)
            self.assertEqual(self.events[-1]["graphUpdated"]["revision"], 1)
            diagnostic_events = self.database.execute("SELECT stage,event,details FROM processing_diagnostics WHERE jobId=?", (eid,)).fetchall()
            self.assertTrue(any(row["stage"] == "embedding" and row["event"] == "stage.failed" for row in diagnostic_events))
            self.assertTrue(any(row["stage"] == "publishing graph" and row["event"] == "stage.completed" for row in diagnostic_events))
            self.assertNotIn("synthetic", json.dumps([dict(row) for row in diagnostic_events]))
            self.assertNotIn(b"synthetic", (self.data / "evidence" / self.case / f"processing-{eid}.sqlite").read_bytes())

    def test_chat_uses_saved_analysis_without_reprocessing(self):
        from opendetective.chat_search import search_case
        source = self.add_file("Cedar inventory shipment")
        catalog = {source: {"name": "inventory.txt"}}

        activity = {}

        def retrieve(settings=None):
            return search_case(self.data, self.case, catalog, "Cedar inventory", settings or {},
                               self.data / ".env", lambda *_: False, activity)

        self.assertEqual(retrieve()[0], [])
        with patch("opendetective.processing_workflow.analyze_chunk", side_effect=analysis) as analyzed, \
                patch("opendetective.processing_workflow.embed_documents", side_effect=GraphError("Offline")) as embed:
            with self.assertRaises(GraphError):
                self.run_job(source)
            findings, coverage = retrieve()
            self.assertTrue(coverage)
            self.assertEqual(activity, {"graph": "unavailable", "saved": True, "partial": True})
            self.assertEqual(findings[0]["citations"][0]["id"], source)
            self.database.execute("UPDATE evidence_search_chunks SET indexed=1 WHERE evidenceId=?", (source,))
            with patch("opendetective.chat_search.graph_rows", side_effect=OSError("offline")):
                self.assertEqual(retrieve({"graphDatabase": self.config})[0], findings)
            self.assertEqual(activity["graph"], "unavailable")
            self.assertTrue(activity["saved"])
            self.assertEqual(retrieve()[0], findings)
            self.assertEqual(analyzed.call_count, 1)
            self.assertEqual(embed.call_count, 1)

    def test_schema_and_scope_reject_unsupplied_findings(self):
        eid = self.add_file("Cedar owns inventory A.")
        # Provide a saved finding of this case to the graph validator.
        chunk = str(uuid4())
        self.database.execute("INSERT INTO evidence_chunks VALUES (?, ?, 0,'text','note',1,1,0,1,'note','[]')", (chunk,eid))
        finding = {"kind": "entity", "subject": "Cedar", "text": "Cedar exists", "citations": [{"id": eid, "name": "inventory.txt", "start": 1, "end": 1, "location": "line 1"}]}
        self.database.execute("INSERT INTO evidence_findings VALUES (?, ?, 0, ?, 'openai','synthetic')", ("f", chunk, json.dumps(finding)))
        findings, _ = read_findings(self.database, self.case)
        graph = {"schemaVersion": 2, "caseId": self.case, "revision": 0, "nodes": [], "relationships": []}
        _, allowed = relevant_context(graph, list(findings.values()), findings, [])
        delta = {"nodes": [{"id": "new:invalid", "kind": "entity", "label": "Cedar", "findingIds": ["unknown"]}], "relationships": [], "merges": []}
        with self.assertRaisesRegex(GraphError, "outside the supplied context"):
            apply_delta(graph, delta, findings, allowed, list(findings.values()), "seed", set())
        delta = {"nodes": [{"id": "person1", "kind": "entity", "label": "Cedar", "findingIds": ["f"]}],
                 "relationships": [], "merges": []}
        result = apply_delta(graph, delta, findings, allowed, list(findings.values()), "seed", set())
        self.assertTrue(any(node["kind"] == "entity" and node["id"].startswith("graph:") for node in result["nodes"]))
        delta["nodes"][0]["id"] = "graph:unknown"
        with self.assertRaisesRegex(GraphError, r"nodes\[0\]\.id"):
            apply_delta(graph, delta, findings, allowed, list(findings.values()), "seed", set())
        delta["nodes"][0]["id"] = "person1"
        delta["relationships"] = [{"id": "rel1", "label": "related", "source": "person1", "target": "missing", "findingIds": ["f"]}]
        with self.assertRaisesRegex(GraphError, r"relationships\[0\]\.target"):
            apply_delta(graph, delta, findings, allowed, list(findings.values()), "seed", set())
        empty_delta = {"nodes": [], "relationships": [], "merges": []}
        with self.assertRaisesRegex(GraphError, "omitted saved findings"):
            apply_delta(graph, empty_delta, findings, allowed, list(findings.values()), "seed", set())
        preserved = apply_delta(graph, empty_delta, findings, allowed, list(findings.values()), "seed", set(), preserve_missing=True)
        self.assertTrue(any(node["kind"] == "observation" and node["findings"][0]["id"] == "f" for node in preserved["nodes"]))
        self.assertTrue(all(edge["kind"] == "citation" for edge in preserved["relationships"]))

    def test_recover_source_links_from_saved_relationships_and_exact_csv_records(self):
        from opendetective.csv_store import ensure_csv_store
        from opendetective.graph_generation import check_case_graph

        source = self.data / str(uuid4())
        source.write_text("author,organization,document\nSam Green,Aster Publishing,D-10\n"
                          "Sam Green,Other Firm,D-11\nSamantha Green,Aster Publishing,D-12\n", encoding="utf8")
        ensure_csv_store(source)
        source.unlink()  # Only the existing data store is available during the checks.

        def finding(key, text, row):
            return {"id": key, "kind": "observation", "text": text, "provider": "openai", "model": "synthetic",
                    "citations": [{"id": source.name, "name": "catalog.csv", "start": row, "end": row,
                                   "location": f"row {row}"}]}

        fact = {**finding("link", "Sam Green works for Aster Publishing.", 1), "kind": "relationship",
                "subject": "Sam Green", "predicate": "works for", "object": "Aster Publishing",
                "citations": [{"id": "report", "name": "memo.pdf", "start": 1, "end": 1, "location": "page 1"}]}
        saved = [fact, finding("correct", "Sam Green wrote D-10 for Aster Publishing.", 2),
                 finding("different", "Sam Green wrote D-11 for Other Firm.", 3),
                 finding("mismatch", "Sam Green wrote D-12 for Aster Publishing.", 4),
                 finding("uncertain", "Did Sam Green write for Aster Publishing?", 2)]
        saved[-1]["kind"] = "question"
        findings = {f["id"]: f for f in saved}
        nodes = [{"id": "writer", "kind": "entity", "label": "Sam Green", "findings": [fact]},
                 {"id": "press", "kind": "entity", "label": "Aster Publishing", "findings": [saved[1]]},
                 {"id": "records", "kind": "observation", "label": "Records", "findings": saved}]
        base = {"schemaVersion": 2, "caseId": self.case, "revision": 1}
        graph = with_sources(base, nodes, [])
        result = check_case_graph(graph, findings, self.data)
        for node in result["nodes"]:
            if node["kind"] == "entity":
                self.assertEqual({f["id"] for f in node["findings"]}, {"link", "correct"})
        self.assertEqual(check_case_graph(result, findings, self.data), result)
        other = {**nodes[0], "id": "another-author", "uncertainty": "Possible namesake"}
        ambiguous = check_case_graph(with_sources(base, [*nodes, other], []), findings, self.data)
        writers = [n for n in ambiguous["nodes"] if n["label"] == "Sam Green"]
        self.assertEqual(len(writers), 2)
        self.assertTrue(all(node["findings"] == [fact] for node in writers))
        citations = [e for e in result["relationships"] if e["source"] == "writer" and e["kind"] == "citation"]
        self.assertEqual(len(citations), 2)
        after_removal = check_case_graph(result, {"link": fact}, self.data)
        self.assertFalse(any(n["label"] == "catalog.csv" for n in after_removal["nodes"]))

    def test_same_label_groups_merge_only_independently_supported_members(self):
        def check(records, expected):
            findings, nodes = {}, []
            for i, codes in enumerate(records):
                support = []
                for j, code in enumerate(codes):
                    key = f"f{i}-{j}"
                    finding = {"id": key, "kind": "observation", "text": f"Dispatch {code} for Maple Harbor",
                               "citations": [{"id": str(i), "name": f"{i}.txt", "start": j + 1,
                                              "end": j + 1, "location": None}],
                               "provider": "openai", "model": "test"}
                    findings[key] = finding
                    support.append(finding)
                nodes.append({"id": f"n{i}", "kind": "entity", "label": "Maple Harbor", "findings": support})
            base = {"schemaVersion": 2, "caseId": self.case, "revision": 1}
            for order in (nodes, nodes[::-1]):
                graph = with_sources(base, order, [])
                result = reconcile_entities(graph, findings)
                actual = [sorted({c["id"] for f in node["findings"] for c in f["citations"]})
                          for node in result["nodes"] if node["kind"] == "entity"]
                self.assertEqual(sorted(actual), expected)
                self.assertEqual(reconcile_entities(result, findings), result)

        first = ["BL-731", "WH-489"]
        second = ["ZX-777", "MX-112"]
        check([first, ["BL-731"], first], [["0", "2"], ["1"]])
        check([first, first, first], [["0", "1", "2"]])
        check([first, second, first, second], [["0", "2"], ["1", "3"]])
        # The middle node has support for both identities, but the ends have none in common.
        check([first, first + second, second], [["0"], ["1"], ["2"]])
        check([["BL-731 WH-489"], ["BL-731 WH-489"], ["BL-731"]], [["0"], ["1"], ["2"]])

    def test_observations_need_independent_shared_references_to_merge(self):
        def record(key, code, name):
            return {"id": key, "kind": "observation", "text": f"Order {code} for {name}",
                    "citations": [{"id": key, "name": key + ".txt", "start": 1, "end": 1, "location": None}],
                    "provider": "openai", "model": "test"}

        findings = {}
        nodes = []
        for index, (code, name) in enumerate([("RX-301", "Blue Harbor"), ("RX-301", "Blue Harbor"),
                                              ("RX-301", "Jamie Park"), ("RX-709", "Jamie Park")]):
            f = record(str(index), code, name)
            findings[f["id"]] = f
            nodes.append({"id": f"n{index}", "label": name, "kind": "entity", "findings": [f]})
        base = {"schemaVersion": 2, "caseId": self.case, "revision": 1}
        graph = with_sources(base, nodes, [])
        self.assertEqual(reconcile_entities(graph, findings), graph)
        for i in (0, 1):
            f = record(f"more{i}", "TX-892", "Blue Harbor")
            findings[f["id"]] = f
            nodes[i]["findings"].append(f)
        result = reconcile_entities(with_sources(base, nodes, []), findings)
        entities = [n for n in result["nodes"] if n["kind"] == "entity"]
        self.assertEqual(sorted(n["label"] for n in entities), ["Blue Harbor", "Jamie Park", "Jamie Park"])
        self.assertEqual(len(next(n for n in entities if n["label"] == "Blue Harbor")["findings"]), 4)
        self.assertEqual(reconcile_entities(result, findings), result)

    def test_file_alias_retains_authored_edges_after_rebuild(self):
        f = {"id": "seen", "kind": "observation", "text": "An open door.",
             "citations": [{"id": "photo", "name": "Room.jpg", "start": 1, "end": 1, "location": None}],
             "provider": "openai", "model": "test"}
        nodes = [{"id": "alias", "kind": "entity", "label": "Room.jpg", "findings": [f]},
                 {"id": "door", "kind": "observation", "label": "Door", "findings": [f]}]
        edge = {"id": "edge", "kind": "relationship", "source": "alias", "target": "door", "label": "shows", "findings": [f]}
        graph = with_sources({"schemaVersion": 2, "caseId": self.case, "revision": 1}, nodes, [edge])
        result = reconcile_entities(graph, {"seen": f})
        self.assertEqual(len(result["nodes"]), 2)
        self.assertIn({**edge, "source": "evidence:photo"}, result["relationships"])
        self.assertEqual(prune_graph(result, {"seen": f}), result)
        self.assertFalse(prune_graph(result, {})["nodes"])

    def test_incident_number_links_photo_and_report_from_saved_findings(self):
        def observation(identifier, filename, text):
            return {"id": identifier, "kind": "observation", "text": text, "provider": "openai", "model": "synthetic",
                    "citations": [{"id": identifier, "name": filename, "start": 1, "end": 1, "location": None}]}

        photo = observation("photo", "ABCD-26-1234_Scene.png", "A cabinet is visible.")
        report = observation("report", "Incident report.pdf", "The report identifies incident abcd-26-1234.")
        other = observation("other", "Other report.pdf", "The report identifies incident ABCD-26-12345.")
        findings = {f["id"]: f for f in (photo, report, other)}
        graph = with_sources({"schemaVersion": 2, "caseId": self.case, "revision": 0}, [], [])
        for order in ((photo, other, report), (report, other, photo)):
            result = graph
            for finding in order:
                delta = {"nodes": [{"id": "new:observation", "kind": "observation", "label": finding["text"], "findingIds": [finding["id"]]}],
                         "relationships": [], "merges": []}
                result = apply_delta(result, delta, findings, {finding["id"]}, [finding], finding["id"], set())
            links = [edge for edge in result["relationships"] if edge["kind"] == "relationship"]
            self.assertEqual([(edge["source"], edge["target"], edge["label"]) for edge in links],
                             [("evidence:photo", "evidence:report", "Shared incident number: ABCD-26-1234")])
            self.assertEqual(links[0]["findings"], [photo, report])
            self.assertEqual(prune_graph(result, findings), result)
            self.assertFalse(any(edge["kind"] == "relationship" for edge in prune_graph(result, {"photo": photo, "other": other})["relationships"]))
        ambiguous = observation("other", "Another report.pdf", "The report identifies incident ABCD-26-1234.")
        result = prune_graph(result, {**findings, "other": ambiguous})
        self.assertFalse(any(edge["kind"] == "relationship" for edge in result["relationships"]))

    def test_named_entities_reconcile_within_and_across_sources(self):
        evidence = [self.add_file(f"Source {index}") for index in range(3)]
        def finding(identifier, subject, source, uncertainty=None):
            value = {"id": identifier, "kind": "entity", "subject": subject, "text": f"Named {subject}",
                     "citations": [{"id": source, "name": f"{source}.txt", "start": 1, "end": 1, "location": "line 1"}],
                     "provider": "openai", "model": "synthetic"}
            if uncertainty:
                value["uncertainty"] = uncertainty
            return value
        first = finding("f1", "Cedar Transport", evidence[0])
        same_file = finding("same-file", "Cedar Transport", evidence[0])
        initial_findings = {f["id"]: f for f in (first, same_file)}
        initial_graph = with_sources({"schemaVersion": 2, "caseId": self.case, "revision": 0}, [], [])
        initial_delta = {"nodes": [
            {"id": "new:carrier", "kind": "entity", "label": "Cedar Transport, recorded carrier", "findingIds": ["f1"]},
            {"id": "new:payee", "kind": "entity", "label": "Cedar Transport, payee", "findingIds": ["same-file"]},
        ], "relationships": [], "merges": []}
        initial_result = apply_delta(initial_graph, initial_delta, initial_findings, set(initial_findings),
                                     list(initial_findings.values()), "first-file", set())
        entities = [node for node in initial_result["nodes"] if node["kind"] == "entity"]
        self.assertEqual(len(entities), 1)
        self.assertEqual(entities[0]["label"], "Cedar Transport")
        self.assertEqual(entities[0]["findings"], [first, same_file])
        self.assertEqual(len(initial_result["relationships"]), 1)
        second = finding("f2", "Cedar Transport", evidence[1])
        third = finding("f3", "Cedar Transport", evidence[2])
        generic1 = finding("g1", "Metal cabinet", evidence[0])
        generic2 = finding("g2", "Metal cabinet", evidence[1])
        uncertain = finding("u1", "Cedar Transport", evidence[2], "Identity uncertain")
        findings = {f["id"]: f for f in (first, second, third, generic1, generic2, uncertain)}
        nodes = [{"id": id_, "kind": "entity", "label": label, "findings": [f]} for id_, label, f in (
            ("a", "Cedar Transport, recorded carrier", first), ("b", "Cedar Transport, payee", second),
            ("c", "Cedar Transport", third), ("g1", "Metal cabinet", generic1), ("g2", "Metal cabinet", generic2),
            ("uncertain", "Cedar Transport, possible match", uncertain))]
        edges = [{"id": "edge1", "kind": "relationship", "label": "related", "source": "b", "target": "g2", "findings": [second]}]
        graph = with_sources({"schemaVersion": 2, "caseId": self.case, "revision": 1}, nodes, edges)
        result = reconcile_entities(graph, findings)
        retained = next(node for node in result["nodes"] if node["id"] == "a")
        self.assertEqual(retained["label"], "Cedar Transport")
        self.assertEqual([f["id"] for f in retained["findings"]], ["f1", "f2", "f3"])
        self.assertEqual({node["id"] for node in result["nodes"] if node["kind"] == "entity"}, {"a", "g1", "g2", "uncertain"})
        self.assertEqual(next(edge for edge in result["relationships"] if edge["id"] == "edge1")["source"], "a")
        self.assertEqual(len([edge for edge in result["relationships"] if edge["source"] == "a" and edge["kind"] == "citation"]), 3)
        self.assertEqual(reconcile_entities(result, findings), result)
        new_finding = finding("f4", "Cedar Transport", self.add_file("Later source"))
        extended_findings = {**findings, "f4": new_finding}
        delta = {"nodes": [{"id": "new:duplicate", "kind": "entity", "label": "Cedar Transport, later record", "findingIds": ["f4"]}],
                 "relationships": [], "merges": []}
        updated = apply_delta(result, delta, extended_findings, {"f4"}, [new_finding], "later", {"a"})
        self.assertEqual([f["id"] for f in next(n for n in updated["nodes"] if n["id"] == "a")["findings"]], ["f1", "f2", "f3", "f4"])
        self.assertEqual(len([n for n in updated["nodes"] if n["label"] == "Cedar Transport"]), 1)

    def test_failed_index_and_publication_reuse_embeddings_and_graph_candidate(self):
        eid = self.add_file("Cedar owns inventory A.")
        driver, session = MagicMock(), MagicMock()
        driver.__enter__.return_value = driver
        driver.session.return_value.__enter__.return_value = session
        model = Mock(invoke=Mock(side_effect=self.graph_reply))
        with patch("opendetective.processing_workflow.analyze_chunk", side_effect=analysis) as analyzed, \
                patch("opendetective.processing_workflow.embed_documents", return_value=[[1.,0.1,0.]]) as embedded, \
                patch("opendetective.processing_workflow.graph_connection", return_value=(driver,"neo4j")), \
                patch("opendetective.processing_workflow.index_batch", side_effect=[GraphError("index unavailable"), None]), \
                patch("opendetective.graph_generation.chat_model", return_value=model):
            with self.assertRaisesRegex(GraphError, "index unavailable"):
                self.run_job(eid)
            self.assertEqual(embedded.call_count, 1)
            with patch("opendetective.processing_workflow.save_graph", side_effect=OSError("interrupted before graph file")):
                with self.assertRaises(OSError):
                    self.run_job(eid)
            self.assertEqual(load_saved_graph(self.data,self.case)["revision"], 0)
            self.assertEqual(self.database.execute("SELECT count(*) FROM graph_publications WHERE pendingJson IS NOT NULL").fetchone()[0], 1)
            self.assertEqual(self.run_job(eid, provider_unavailable=True)["status"], "complete")
            self.assertEqual(analyzed.call_count, 1)
            self.assertEqual(embedded.call_count, 1)
            self.assertEqual(model.invoke.call_count, 1)
            self.assertEqual(load_saved_graph(self.data,self.case)["revision"],1)

    @unittest.skipUnless(os.environ.get("OPENDETECTIVE_TEST_NEO4J"), "Local Neo4j integration is opt-in")
    def test_real_neo4j_incremental_graph_vectors_and_cleanup(self):
        first = self.add_file("Cedar owns inventory A.")
        second = self.add_file("Cedar shipment was received.")
        other_case = self.create_case()
        isolated = self.add_file("Cedar is mentioned elsewhere.", case_id=other_case)
        model = Mock(invoke=Mock(side_effect=self.graph_reply))
        def vectors(job, documents, *args):
            return [[1.0, 0.1, 0.0] for _ in documents]

        try:
            with patch("opendetective.processing_workflow.analyze_chunk", side_effect=analysis) as analyzed, \
                    patch("opendetective.processing_workflow.embed_documents", side_effect=vectors) as embedded, \
                    patch("opendetective.graph_generation.chat_model", return_value=model):
                self.assertEqual(self.run_job(first)["status"], "complete")
                self.assertEqual(self.run_job(isolated, other_case)["status"], "complete")
                self.assertEqual(self.run_job(second)["status"], "complete")
                graph = load_saved_graph(self.data, self.case)
                self.assertEqual(graph["revision"], 2)
                entities = [node for node in graph["nodes"] if node["kind"] == "entity"]
                self.assertEqual(len(entities), 1)
                self.assertEqual({f["citations"][0]["id"] for f in entities[0]["findings"]}, {first, second})
                self.assertEqual({f["citations"][0]["id"] for f in self.graph_prompts[-1]["relatedFindings"]}, {first})
                self.assertEqual(analyzed.call_count, 3)
                self.assertEqual(embedded.call_count, 3)
                self.assertEqual(model.invoke.call_count, 3)
                driver, database = graph_connection(self.config)
                with driver, driver.session(database=database) as session:
                    rows = session.run("MATCH (n:ODEvidenceChunk {workspace:$workspace}) RETURN n.caseId AS caseId,count(n) AS n", workspace=workspace_id(self.data)).data()
                    self.assertEqual({r["caseId"]: r["n"] for r in rows}, {self.case: 2, other_case: 1})
                    self.assertEqual(session.run("MATCH (n:ODGraphRevision {workspace:$workspace,caseId:$case}) RETURN n.revision AS revision", workspace=workspace_id(self.data), case=self.case).single()["revision"], 2)
                from opendetective.chat_search import search_case
                catalog = {key: {"name": key} for key in (first, second)}
                configuration = {"graphDatabase": self.config, "provider": "openai",
                                 "embeddingModel": "text-embedding-3-small"}
                with patch("opendetective.vector_index.embedding_model") as encoder:
                    encoder.return_value.embed_query.return_value = [1.0, 0.1, 0.0]
                    hits, status = search_case(self.data, self.case, catalog, "unrelated-keyword", configuration,
                                               self.data / ".env", lambda *_: True)
                    self.assertFalse(status)
                    self.assertEqual({ref["id"] for hit in hits for ref in hit["citations"]}, {first, second})
                    shared = [[t["id"] for t in hit.get("targets", []) if t["kind"] == "entity"] for hit in hits]
                    self.assertTrue(set(shared[0]).intersection(shared[1]))
                    encoder.return_value.embed_query.assert_called_once()
                self.database.execute("DELETE FROM evidence WHERE id=?", (first,))
                self.database.execute("INSERT INTO graph_cleanup VALUES (?,0,NULL)", (self.case,))
                cleanup_graph(self.data, self.case, self.config, self.events.append)
                graph = load_saved_graph(self.data, self.case)
                self.assertEqual(graph["revision"], 3)
                self.assertNotIn(first, json.dumps(graph))
                self.assertEqual(model.invoke.call_count, 3)
        finally:
            for case_id in (self.case, other_case):
                remove_case_graph(self.data, case_id, self.config)

    @unittest.skipUnless(os.environ.get("OPENDETECTIVE_TEST_NEO4J"), "Local Neo4j integration is opt-in")
    def test_vector_context_produces_cited_relationship_in_both_import_orders(self):
        reverse = self.create_case()
        for case_id, order in ((self.case, ["Cedar inventory", "Receipt documentation"]), (reverse, ["Receipt documentation", "Cedar inventory"])):
            for text in order:
                self.add_file(text, case_id=case_id)

        def analyze_named(directory, request, env_file):
            result = analysis(directory,request,env_file)
            finding = result["findings"][0]
            finding["subject"] = finding["text"].split()[0]
            return result

        def graph_reply(messages, **_):
            context = json.loads(messages[1].content)
            finding = context["newFindings"][0]
            nodes = [{"id":"new:entity","kind":"entity","label":finding["subject"],"findingIds":[finding["id"]]}]
            edges = []
            if context["nodes"]:
                prior = context["relatedFindings"][0]
                existing = next(node for node in context["nodes"] if node["label"] == prior["subject"])
                endpoints = {finding["subject"]:"new:entity",existing["label"]:existing["id"]}
                edges = [{"id":"new:relation","source":endpoints["Receipt"],"target":endpoints["Cedar"],"label":"documents inventory of",
                          "findingIds":[finding["id"],prior["id"]],"inferred":True,"uncertainty":"Association requires confirmation."}]
            return AIMessage(content=json.dumps({"nodes":nodes,"relationships":edges,"merges":[]}))

        try:
            with patch("opendetective.processing_workflow.analyze_chunk", side_effect=analyze_named), \
                    patch("opendetective.processing_workflow.embed_documents", side_effect=lambda job,docs,*_: [[1.,0.2,0.] for _ in docs]), \
                    patch("opendetective.graph_generation.chat_model",return_value=Mock(invoke=Mock(side_effect=graph_reply))):
                for case_id in (self.case,reverse):
                    files = self.database.execute("SELECT id FROM evidence WHERE caseId=? ORDER BY rowid",(case_id,)).fetchall()
                    for file in files:
                        self.run_job(file["id"],case_id)
                    result = load_saved_graph(self.data,case_id)
                    edge = next(edge for edge in result["relationships"] if edge["kind"]=="relationship")
                    nodes = {node["id"]:node["label"] for node in result["nodes"]}
                    self.assertEqual((nodes[edge["source"]],edge["label"],nodes[edge["target"]]),("Receipt","documents inventory of","Cedar"))
                    self.assertTrue(edge["inferred"])
                    self.assertEqual(len({f["citations"][0]["id"] for f in edge["findings"]}),2)
        finally:
            for case_id in (self.case,reverse):
                remove_case_graph(self.data,case_id,self.config)
