import json
import os
import sqlite3
import tempfile
import unittest
from pathlib import Path
from uuid import uuid4

from opendetective.graph import GraphError, build_case_graph, graph_connection, publish_graph, validate_graph


class GraphTests(unittest.TestCase):
    def setUp(self):
        self.database = sqlite3.connect(":memory:")
        self.addCleanup(self.database.close)
        self.database.executescript("""
            CREATE TABLE evidence (id TEXT, caseId TEXT, name TEXT);
            CREATE TABLE evidence_processing_jobs (id TEXT, caseId TEXT);
            CREATE TABLE evidence_chunks (id TEXT, evidenceId TEXT, start INTEGER, end INTEGER, analyzed INTEGER, chunkIndex INTEGER);
            CREATE TABLE evidence_findings (id TEXT, chunkId TEXT, ordinal INTEGER, payload TEXT, provider TEXT, model TEXT);
            CREATE TABLE pending_evidence_removals (id TEXT);
            CREATE TABLE pending_case_deletions (caseId TEXT);
        """)
        self.case = str(uuid4())
        self.other_case = str(uuid4())
        self.save_findings("a", self.case, [
            {"kind": "entity", "subject": "Cedar", "text": "Cedar is listed."},
            {"kind": "relationship", "subject": "Cedar", "predicate": "owns", "object": "Inventory A", "text": "Cedar owns Inventory A."},
            {"kind": "inference", "text": "A delivery may be pending.", "uncertainty": "No receipt available."},
        ])
        self.save_findings("b", self.case, [{"kind": "entity", "subject": "Cedar", "text": "Cedar is mentioned again."}])
        self.save_findings("c", self.other_case, [{"kind": "entity", "subject": "Maple", "text": "Maple is listed."}])

    def save_findings(self, evidence_id, case_id, findings):
        name = f"{evidence_id}.txt"
        self.database.execute("INSERT INTO evidence VALUES (?, ?, ?)", (evidence_id, case_id, name))
        self.database.execute("INSERT INTO evidence_processing_jobs VALUES (?, ?)", (evidence_id, case_id))
        self.database.execute("INSERT INTO evidence_chunks VALUES (?, ?, 1, 3, 1, 0)", (f"chunk-{evidence_id}", evidence_id))
        for index, finding in enumerate(findings):
            payload = {**finding, "citations": [{"id": evidence_id, "name": name, "location": "line 2", "start": 2, "end": 2}]}
            self.database.execute("INSERT INTO evidence_findings VALUES (?, ?, ?, ?, 'openai', 'synthetic')",
                                  (f"{evidence_id}:{index}", f"chunk-{evidence_id}", index, json.dumps(payload)))

    def test_case_scope_stable_ids_and_saved_relationships(self):
        graph, sources = build_case_graph(self.database, self.case)
        self.assertEqual(sources, {"a", "b"})
        self.assertEqual(graph, build_case_graph(self.database, self.case)[0])
        self.assertEqual(sum(node["label"] == "Cedar" for node in graph["nodes"]), 2)
        self.assertNotIn("Maple", [node["label"] for node in graph["nodes"]])
        relationships = [edge for edge in graph["relationships"] if edge["kind"] == "relationship"]
        self.assertEqual(len(relationships), 1)
        self.assertEqual(relationships[0]["findings"][0]["citations"][0]["location"], "line 2")
        relationships[0]["target"] = "missing"
        with self.assertRaises(GraphError):
            validate_graph(graph, sources)

    def test_excludes_removed_evidence_and_rejects_invalid_citations(self):
        self.database.execute("INSERT INTO pending_evidence_removals VALUES ('a')")
        graph, sources = build_case_graph(self.database, self.case)
        self.assertEqual(sources, {"b"})
        self.assertEqual(len(graph["nodes"]), 2)
        self.database.execute("UPDATE evidence_findings SET payload = json_set(payload, '$.citations[0].end', 9) WHERE id = 'b:0'")
        with self.assertRaisesRegex(GraphError, "invalid source citation"):
            build_case_graph(self.database, self.case)

    @unittest.skipUnless(os.environ.get("OPENDETECTIVE_TEST_NEO4J"), "Local Neo4j integration is opt-in")
    def test_real_neo4j_round_trip_isolated_cases_and_removal(self):
        graph, _ = build_case_graph(self.database, self.case)
        second, _ = build_case_graph(self.database, self.other_case)
        workspace = f"synthetic-test-{uuid4()}"
        env = Path(self.enterContext(tempfile.TemporaryDirectory())) / ".env"
        driver, database = graph_connection(env)
        with driver, driver.session(database=database) as session:
            try:
                self.assertEqual(session.execute_write(publish_graph, workspace, graph), graph)
                self.assertEqual(session.execute_write(publish_graph, workspace, second), second)
                self.assertEqual(session.execute_write(publish_graph, workspace, graph), graph)
                self.database.execute("INSERT INTO pending_evidence_removals VALUES ('a')")
                reduced, _ = build_case_graph(self.database, self.case)
                self.assertEqual(session.execute_write(publish_graph, workspace, reduced), reduced)
                rows = session.run("""
                    MATCH (n:ODGraphNode {workspace: $workspace}) RETURN n.caseId AS caseId, count(n) AS count
                """, workspace=workspace).data()
                self.assertEqual({row["caseId"]: row["count"] for row in rows}, {self.case: 2, self.other_case: 2})
            finally:
                session.run("MATCH (n:ODGraphNode {workspace: $workspace}) DETACH DELETE n", workspace=workspace).consume()
