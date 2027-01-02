"""Synthetic chat turns with real case storage and stubbed model and Neo4j boundaries."""
import json
import unittest
from unittest.mock import MagicMock, patch
from uuid import uuid4

from langchain_core.messages import AIMessage

import test_graph
from opendetective import chat, chat_updates as updates
from opendetective.chat_sources import ChatError
from opendetective.graph import GraphError, load_saved_graph, read_findings, validate_graph


def call(name, **args):
    return AIMessage(content="", tool_calls=[{"id": str(uuid4()), "name": name, "args": args}])


class UpdateTests(unittest.TestCase):
    def setUp(self):
        fixture = test_graph.GraphTests()
        fixture.setUp()
        self.addCleanup(fixture.doCleanups)
        self.db, self.data, self.case = fixture.database, fixture.data, fixture.case
        self.chat = str(uuid4())
        self.directory = self.data / "evidence" / self.case
        self.path = self.directory / "chat.sqlite"
        self.db.executescript("""
            CREATE TABLE app_diagnostics(createdAt TEXT,component TEXT,event TEXT,caseId TEXT,details TEXT);
            CREATE TABLE case_chats(id TEXT PRIMARY KEY, caseId TEXT, deleting INTEGER DEFAULT 0);
            CREATE TABLE chat_graph_cards(chatId TEXT,turnId TEXT,state TEXT,payload TEXT,PRIMARY KEY(chatId,turnId));
        """)
        self.db.execute("INSERT INTO case_chats VALUES (?,?,0)", (self.chat, self.case))
        self.eid = fixture.add_file("Hale Maritime carried S-104.\nInvoice 200 was cancelled.")
        self.db.execute("UPDATE evidence_processing_jobs SET status='complete',phase='complete'")
        self.db.execute("""INSERT INTO evidence_chunks(id,evidenceId,chunkIndex,kind,text,start,end,analyzed)
                         VALUES ('chunk',?,0,'text','inventory',1,2,1)""", (self.eid,))
        self.request = {"caseId": self.case, "graphUpdates": True, "model": "gemini-test",
                        "provider": "gemini", "review": lambda *_: True,
                        "catalog": [{"id": self.eid, "format": "txt", "name": "inventory.txt"}]}
        self.model = MagicMock(profile={"max_input_tokens": 32000})
        self.model.bind_tools.return_value = self.model
        self.enterContext(patch.object(chat, "chat_model", return_value=self.model))
        self.enterContext(patch.object(chat, "provider_key", return_value="synthetic"))
        self.driver = MagicMock()
        self.enterContext(patch("opendetective.processing_workflow.graph_connection", return_value=(self.driver, "neo4j")))

    def turn(self, method="chat:load", **options):
        result = chat.case_chat(self.path, self.chat, {**self.request, "method": method, **options}, self.data / ".env")
        return result["messages"][-1].get("graphCard")

    def offer(self):
        self.model.invoke.side_effect = [
            call("read_evidence", id=self.eid, start=1, end=2),
            call("propose_graph_update", source="E1", start=1, end=1, fact="Hale Maritime carried S-104.",
                 subject="Hale Maritime", predicate="carried", object="S-104"),
            call("propose_graph_update", source="E1", start=2, end=2, fact="Invoice 200 was cancelled."),
            AIMessage(content="Hale Maritime carried the shipment [[E1|line 1]]."),
        ]
        result = self.turn("chat:send", message="Who carried S-104?", turnId=str(uuid4()))
        self.assertIsNotNone(result, [str(c.args[0][-1].content)[:130] for c in self.model.invoke.call_args_list])
        self.turn_id = result["turn"]
        return result

    def decide(self, decision, selected=None):
        return updates.decide(self.data, self.chat, dict(self.request, turn=self.turn_id,
                              decision=decision, token=self.turn()["token"], selected=selected or []))

    def decisions(self):
        rows = self.db.execute("SELECT details FROM app_diagnostics WHERE caseId=? AND event='graph.card.decision'",
                               (self.case,))
        return [json.loads(r[0]) for r in rows]

    def test_select_reload_approve_once(self):
        card = self.offer()
        self.assertEqual(len(card["items"]), 2)
        self.assertIn("S-104", card["items"][0]["preview"])
        self.assertNotIn("Invoice", card["items"][0]["preview"])
        self.assertEqual(self.turn(), card)
        self.decide("select", [0])
        self.assertEqual([p["selected"] for p in self.turn()["items"]], [True, False])
        self.assertFalse(read_findings(self.db, self.case)[0])
        self.assertEqual(self.decide("yes", [0])["graphUpdated"]["revision"], 1)
        self.assertFalse(self.decide("yes", [0]))
        graph = load_saved_graph(self.data, self.case)
        findings, _ = read_findings(self.db, self.case)
        validate_graph(graph, findings)
        self.assertEqual(len(findings), 1)
        self.assertEqual(next(iter(findings.values()))["citations"][0]["end"], 1)
        self.assertEqual({n["label"] for n in graph["nodes"] if n["kind"] == "entity"}, {"Hale Maritime", "S-104"})
        self.assertEqual(self.turn()["state"], "applied")
        self.assertEqual(self.decisions(), [{"chatId": self.chat, "turnId": self.turn_id, "decision": "yes",
                                            "selected": 1, "result": "applied", "revision": 1}])
        self.assertEqual(self.driver.session.return_value.__enter__.return_value.execute_write.call_count, 1)
        self.assertIsNone(self.offer_for_existing())

    def offer_for_existing(self):
        self.model.invoke.side_effect = [
            call("read_evidence", id=self.eid, start=1, end=1),
            call("propose_graph_update", source="E1", fact="The shipment was carried by Hale Maritime.",
                 subject="Hale Maritime", predicate="carried", object="S-104"),
            AIMessage(content="Already linked."),
        ]
        return self.turn("chat:send", message="Check the shipment.")

    def test_next_send_and_no(self):
        self.offer()
        updates.dismiss(self.data, str(uuid4()))
        self.assertIsNotNone(self.turn())
        self.model.invoke.side_effect = [AIMessage(content="Next reply.")]
        self.turn("chat:send", message="Continue.")
        self.assertFalse(updates.cards(self.data, self.chat))
        self.offer()
        self.decide("no")
        self.assertEqual([v["decision"] for v in self.decisions()], ["follow_up", "no"])
        self.assertEqual([v["selected"] for v in self.decisions()], [0, 0])
        self.assertIsNone(self.turn())
        self.assertFalse(read_findings(self.db, self.case)[0])

    def test_source_changed(self):
        self.offer()
        (self.directory / self.eid).write_text("Another carrier.")
        self.assertIn("changed", self.decide("yes", [0])["notice"])
        self.assertEqual(self.decisions()[-1]["result"], "evidence_changed")
        self.assertFalse(read_findings(self.db, self.case)[0])

    def test_failed_publication_retries_same_candidate(self):
        self.offer()
        session = self.driver.session.return_value.__enter__.return_value
        session.execute_write.side_effect = [GraphError("offline"), None]
        with self.assertRaises(GraphError):
            self.decide("yes", [0, 1])
        self.assertEqual(self.turn()["state"], "applying")
        self.assertEqual(load_saved_graph(self.data, self.case)["revision"], 0)
        self.decide("yes")
        self.assertEqual([(r["decision"], r["result"], r["selected"]) for r in self.decisions()],
                         [("yes", "publication_failed", 2), ("retry", "applied", 2)])
        self.assertEqual(load_saved_graph(self.data, self.case)["revision"], 1)
        self.assertEqual(len(read_findings(self.db, self.case)[0]), 2)

    def test_saved_finding_reused_without_reanalysis(self):
        payload = {"kind": "relationship", "subject": "Hale Maritime", "predicate": "carried", "object": "S-104",
                   "text": "Hale Maritime carried S-104.", "citations": [
                       {"id": self.eid, "name": "inventory.txt", "start": 1, "end": 1, "location": "line 1"}]}
        self.db.execute("INSERT INTO evidence_findings VALUES ('saved','chunk',0,?,'gemini','test')", (json.dumps(payload),))
        self.model.invoke.side_effect = [
            call("search_case_graph", query="Hale Maritime"),
            call("propose_graph_update", source="F1", fact=payload["text"]),
            AIMessage(content="The saved carrier finding is supported."),
        ]
        card = self.turn("chat:send", message="Investigate this shipment.")
        self.assertIsNotNone(card, [str(c.args[0][-1].content)[:240] for c in self.model.invoke.call_args_list])
        self.turn_id = card["turn"]
        self.decide("yes", [0])
        self.assertEqual(list(read_findings(self.db, self.case)[0]), ["saved"])
        self.assertTrue(any(link["findingId"] == "saved" for link in self.turn()["items"]))

    def test_stale_selection_does_not_approve_another_change(self):
        card = self.offer()
        self.decide("select", [1])
        response = updates.decide(self.data, self.chat, dict(self.request, turn=self.turn_id, token=card["token"],
                                  decision="yes", selected=[0]))
        self.assertIn("notice", response)
        self.assertFalse(read_findings(self.db, self.case)[0])

    def test_concurrent_import_requires_review_only_when_additions_change(self):
        self.offer()
        # A concurrent graph writer published one of the required endpoints.
        row = self.db.execute("SELECT payload FROM chat_graph_cards").fetchone()
        first = json.loads(row[0])[0]
        updates.add_finding(self.db, first)
        current = updates.with_sources(load_saved_graph(self.data, self.case), [first["items"][0]], [])
        current["revision"] = 1
        updates.store_pending(self.db, self.case, None, current)
        updates.finish_publication(self.db, self.data, self.case, {}, lambda *_: None)
        self.assertIn("notice", self.decide("yes", [0]))
        self.assertEqual(self.decisions()[-1]["result"], "review_again")
        self.assertEqual(len(self.turn()["items"][0]["changes"]), 2)
        self.assertEqual(load_saved_graph(self.data, self.case)["revision"], 1)
        self.decide("yes", [0])
        self.assertEqual(load_saved_graph(self.data, self.case)["revision"], 2)

    def test_ambiguous_identity_and_duplicate_links(self):
        self.offer()
        proposal = json.loads(self.db.execute("SELECT payload FROM chat_graph_cards").fetchone()[0])[0]
        a, b, edge = proposal["items"]
        graph = {"caseId": self.case, "nodes": [a, {**a, "id": "other"}, b], "relationships": []}
        with self.assertRaises(ChatError):
            updates.resolve(graph, proposal["finding"])
        graph["nodes"] = [a, b]
        graph["relationships"] = [edge]
        self.assertIsNone(updates.resolve(graph, proposal["finding"]))

    def test_unknown_source_outside_range_and_unsupported_names(self):
        self.model.invoke.side_effect = [
            call("propose_graph_update", source="E1", fact="No read."),
            call("read_evidence", id=self.eid, start=1, end=1),
            call("propose_graph_update", source="E1", start=2, end=2, fact="Unseen line."),
            call("propose_graph_update", source="E1", subject="Absent Name", fact="No support."),
            AIMessage(content="I could not verify that."), AIMessage(content="unsupported"),
        ]
        self.assertIsNone(self.turn("chat:send", message="Check the source."))
        self.assertFalse(read_findings(self.db, self.case)[0])

    def test_forged_approval_does_not_cross_chats_or_cases(self):
        card = self.offer()
        for other, case in [(str(uuid4()), self.case), (self.chat, str(uuid4()))]:
            result = updates.decide(self.data, other, dict(self.request, caseId=case, turn=self.turn_id,
                                    decision="yes", token=card["token"], selected=[0]))
            self.assertFalse(result)
        self.assertEqual(self.turn(), card)
        self.assertFalse(read_findings(self.db, self.case)[0])

    def test_unavailable_evidence_blocks_publication(self):
        self.offer()
        self.db.execute("INSERT INTO pending_evidence_removals VALUES (?)", (self.eid,))
        self.assertIn("notice", self.decide("yes", [0]))
        self.assertFalse(read_findings(self.db, self.case)[0])
        self.assertEqual(load_saved_graph(self.data, self.case)["revision"], 0)

    def test_no_proposal_for_uncertain_or_uninspected_support(self):
        self.model.invoke.side_effect = [
            call("read_evidence", id=self.eid, start=1, end=1),
            call("propose_graph_update", source="E1", fact="A different order 999 was fulfilled."),
            call("propose_graph_update", source="E1", fact="Hale Maritime disputed S-104."),
            AIMessage(content="No direct support."), AIMessage(content="unsupported"),
        ]
        self.assertIsNone(self.turn("chat:send", message="Check order 999."))

    def test_same_change_in_two_chats_publishes_only_once(self):
        first = self.chat
        pending = self.offer()
        self.chat = str(uuid4())
        self.path = self.directory / ("chat-" + self.chat + ".sqlite")
        self.db.execute("INSERT INTO case_chats VALUES (?,?,0)", (self.chat, self.case))
        self.offer()
        self.decide("yes", [0])
        self.chat = first
        self.path = self.directory / "chat.sqlite"
        self.turn_id = pending["turn"]
        self.assertIn("notice", self.decide("yes", [0]))
        self.assertEqual(self.turn()["items"], [])
        self.assertEqual(load_saved_graph(self.data, self.case)["revision"], 1)

    def test_second_send_failure_still_dismisses_before_model_runs(self):
        self.offer()
        def fail(*_):
            self.assertFalse(updates.cards(self.data, self.chat))
            raise ChatError("Synthetic network failure.")
        self.model.invoke.side_effect = fail
        with self.assertRaises(ChatError):
            self.turn("chat:send", message="Next question.")
        self.assertIsNone(self.turn())

    def investigation(self, responses):
        self.model.invoke.side_effect = responses
        return chat.case_chat(self.path, self.chat, {**self.request, "method": "chat:send",
            "message": "Who recorded the two payments? Check each graph connection.", "turnId": str(uuid4())},
            self.data / ".env")

    def test_answer_only_followed_by_two_independent_proposals(self):
        (self.directory / self.eid).write_text("id,paid_by,recorded_by\nA-1,Blue Ltd,Sid Ray\nA-2,Red Ltd,Sid Ray", encoding="utf8")
        self.request["catalog"][0].update(format="csv", name="register.csv")
        self.db.execute("UPDATE evidence_chunks SET end=3")
        answer = "Sid Ray recorded the two payments [[E1|row 2]] [[E1|row 3]]. The separate links are missing."
        def recorder(row):
            return call("propose_graph_update", source="E1", start=row, end=row, fact=f"Sid Ray recorded A-{row-1}.",
                        subject=f"A-{row-1}", predicate="recorded by", object="Sid Ray").tool_calls[0]
        result = self.investigation([
            call("read_evidence", id=self.eid, start=2, end=3), AIMessage(content=answer),
            AIMessage(content="", tool_calls=[recorder(2), recorder(3)])])
        entry = result["messages"][-1]
        self.assertIn("separate links are missing", entry["text"])
        self.assertEqual([p["citations"][0]["start"] for p in entry["graphCard"]["items"]], [2, 3])
        self.assertEqual(result["proposalDiagnostic"]["reason"], "review_proposed")
        self.assertEqual(result["proposalDiagnostic"]["initialAttempts"], 0)
        self.assertFalse(read_findings(self.db, self.case)[0])
        self.assertEqual(self.turn(), entry["graphCard"])
        self.assertEqual(self.model.invoke.call_count, 3)

    def test_rejected_review_gets_one_correction_with_row_feedback(self):
        args = dict(source="E1", fact="Hale Maritime carried S-104.", subject="Hale Maritime",
                    predicate="carried", object="S-104")
        result = self.investigation([call("read_evidence", id=self.eid, start=1, end=1),
            AIMessage(content="The carrier is Hale Maritime."),
            call("propose_graph_update", **args, start=2), call("propose_graph_update", **args, start=1)])
        self.assertIn("graphCard", result["messages"][-1])
        trace = result["proposalDiagnostic"]
        self.assertEqual(trace["reviewCalls"], 2)
        self.assertEqual(trace["validation"], "outside_read_range,accepted")
        self.assertNotIn("Hale", json.dumps(trace))
        self.assertNotIn("inventory.txt", json.dumps(trace))

    def test_skip_codes_and_review_failure_keep_original_answer(self):
        for decision, expected in [(AIMessage(content="ambiguous_identity"), "ambiguous_identity"),
                                   (AIMessage(content="private free text"), "no_decision"),
                                   (RuntimeError("synthetic outage"), "review_failed")]:
            with self.subTest(reason=expected):
                result = self.investigation([call("read_evidence", id=self.eid, start=1, end=1),
                                             AIMessage(content="Identity unresolved."), decision])
                self.assertEqual(result["proposalDiagnostic"]["reason"], expected)
                self.assertNotIn("private", str(result["proposalDiagnostic"]))
                self.assertEqual(result["messages"][-1]["text"], "Identity unresolved.")
                self.assertNotIn("graphCard", result["messages"][-1])

    def test_diagnostic_counts_rendered_links_after_source_navigation(self):
        hit = {"text": "Hale Maritime carried S-104.", "citations": [{"id": self.eid, "start": 1, "end": 1}],
               "targets": [{"id": key, "kind": "entity", "label": label, "revision": 1, "findingId": "f"}
                           for key, label in (("company", "Hale Maritime"), ("record", "S-104"), ("unused", "Other"))]}
        with patch("opendetective.chat_tools.search_case", return_value=([hit], "")):
            result = self.investigation([call("search_case_graph", query="shipment"),
                call("read_evidence", id=self.eid, start=1, end=2),
                AIMessage(content="Hale Maritime carried S-104 [[E1|line 1]]."), AIMessage(content="already_present")])
        entry = result["messages"][-1]
        self.assertEqual(entry["text"].count("](#G"), 2)
        self.assertEqual(result["proposalDiagnostic"]["blueLinks"], 2)
        self.assertEqual(len(entry["citations"]), 1)

    def test_no_evidence_no_extra_request(self):
        result = self.investigation([AIMessage(content="Which source?")])
        self.assertEqual(result["proposalDiagnostic"]["reason"], "no_direct_source")
        self.model.invoke.assert_called_once()

    def test_saved_role_cannot_be_substituted_for_a_different_role(self):
        saved = {"kind": "relationship", "subject": "Hale Maritime", "predicate": "carried", "object": "S-104",
                 "text": "Hale Maritime carried S-104.", "citations": [
                     {"id": self.eid, "name": "inventory.txt", "start": 1, "end": 1, "location": "line 1"}]}
        self.db.execute("INSERT INTO evidence_findings VALUES ('saved','chunk',0,?,'gemini','test')", (json.dumps(saved),))
        result = self.investigation([call("search_case_graph", query="Hale Maritime"),
            AIMessage(content="The evidence does not establish ownership."),
            call("propose_graph_update", source="F1", subject="Hale Maritime", predicate="owns", object="S-104",
                 fact="Hale Maritime owns S-104."), AIMessage(content="unsupported")])
        self.assertEqual(result["proposalDiagnostic"]["validation"], "saved_role_mismatch")
        self.assertEqual(result["proposalDiagnostic"]["reason"], "unsupported")
        self.assertNotIn("graphCard", result["messages"][-1])

    def test_persistent_rejection_stops_after_one_repair(self):
        invalid = call("propose_graph_update", source="E1", start=2, fact="A claim from outside the read.")
        result = self.investigation([call("read_evidence", id=self.eid, start=1, end=1),
                                     AIMessage(content="Answer preserved."), invalid, invalid])
        self.assertEqual(result["proposalDiagnostic"]["reason"], "validation_rejected")
        self.assertEqual(self.model.invoke.call_count, 4)
        self.assertNotIn("graphCard", result["messages"][-1])
