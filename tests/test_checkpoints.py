"""Local graph versions with synthetic evidence and a stub Neo4j driver."""
import json
import unittest
from unittest.mock import MagicMock, patch
from uuid import uuid4

import test_graph
from opendetective.checkpoints import checkpoints
from opendetective.graph import GraphError, empty_graph, load_saved_graph, save_graph, read_findings


class CheckpointTests(unittest.TestCase):
    def setUp(self):
        self.fixture = test_graph.GraphTests()
        self.fixture.setUp()
        self.addCleanup(self.fixture.doCleanups)
        self.db = self.fixture.database
        self.case = self.fixture.case
        self.data = self.fixture.data
        self.first = self.add("First record")
        self.publish(1, [self.first])

    def add(self, text):
        eid = self.fixture.add_file(text)
        self.db.execute("UPDATE evidence_processing_jobs SET status='complete',phase='complete' WHERE id=?", (eid,))
        self.db.execute("""INSERT INTO evidence_chunks(id,evidenceId,chunkIndex,kind,text,start,end,analyzed)
                           VALUES (?,?,0,'text',?,1,1,1)""", (eid, eid, text))
        fact = {"kind": "observation", "text": text, "citations": [
            {"id": eid, "name": "inventory.txt", "start": 1, "end": 1, "location": "line 1"}]}
        self.db.execute("INSERT INTO evidence_findings VALUES (?,?,0,?,'synthetic','mock')",
                        (eid, eid, json.dumps(fact)))
        return eid

    def publish(self, revision, ids):
        findings, _ = read_findings(self.db, self.case)
        graph = empty_graph(self.case)
        graph["revision"] = revision
        graph["nodes"] = [{"id": key, "label": findings[key]["text"], "kind": "observation",
                           "findings": [findings[key]]} for key in ids]
        save_graph(self.data, graph)
        self.db.execute("INSERT OR REPLACE INTO graph_publications VALUES (?,?,NULL,NULL)", (self.case, revision))

    def act(self, action="list", **kw):
        return checkpoints(self.data, self.case, dict(action=action, **kw))

    def save(self, revision=1, name=""):
        return self.act("save", revision=revision, name=name)["entries"][0]["id"]

    def test_named_snapshots_are_manual_and_case_scoped(self):
        self.assertEqual(self.act()["entries"], [])
        a = self.save(name=" Before import ")
        b = self.save(name="Before import")
        self.assertEqual([x["name"] for x in self.act()["entries"]], ["Before import (2)", "Before import"])
        self.assertTrue(self.save())
        self.assertTrue(self.save())
        other = self.fixture.create_case()
        with self.assertRaises(GraphError):
            checkpoints(self.data, other, dict(action="preview", checkpointId=b))
        self.act("delete", checkpointId=a)
        self.assertEqual(len(self.act()["entries"]), 3)
        self.assertEqual(load_saved_graph(self.data, self.case)["revision"], 1)

    def test_removal_deletes_only_dependent_snapshots(self):
        earlier = self.save()
        new = self.add("Second record")
        self.publish(2, [self.first, new])
        self.save(2)
        self.save(2)
        count = self.db.execute("SELECT count(*) FROM graph_checkpoints WHERE ? IN (SELECT value FROM json_each(sources))",
                                (new,)).fetchone()[0]
        self.assertEqual(count, 2)
        self.db.execute("DELETE FROM evidence WHERE id=?", (new,))
        self.assertEqual([x["id"] for x in self.act()["entries"]], [earlier])
        self.add("Second record")
        self.assertEqual(len(self.act()["entries"]), 1)

    def test_missing_file_and_temporary_failure(self):
        key = self.save()
        with patch("opendetective.checkpoints.available", side_effect=PermissionError), self.assertRaises(PermissionError):
            self.act()
        self.assertEqual(len(self.act()["entries"]), 1)
        (self.data / "evidence" / self.case / self.first).unlink()
        with self.assertRaises(GraphError):
            self.act("preview", checkpointId=key)
        self.assertEqual(self.act()["entries"], [])

    def test_preview_is_read_only_and_save_checks_revision(self):
        key = self.save()
        self.publish(2, [self.first, self.add("Second record")])
        old = self.act("preview", checkpointId=key)["preview"]
        self.assertEqual(len(old["nodes"]), 1)
        with self.assertRaises(GraphError):
            self.save(1)
        self.assertEqual(load_saved_graph(self.data, self.case)["revision"], 2)
        self.assertEqual(len(self.act()["entries"]), 1)
