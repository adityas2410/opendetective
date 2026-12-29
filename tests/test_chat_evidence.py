import json
import unittest
from io import BytesIO, StringIO
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import Mock, patch
from uuid import uuid4

from httpx2 import MockTransport, Response
from langchain_core.messages import AIMessage, HumanMessage
from langchain_google_genai import ChatGoogleGenerativeAI
from langchain_google_genai.chat_models import GoogleAPIError
from langchain_openai import ChatOpenAI
from langgraph.checkpoint.sqlite import SqliteSaver
from langgraph.graph import START, MessagesState, StateGraph
from langgraph.types import interrupt
from pypdf import PdfReader, PdfWriter

from opendetective import chat, worker
from opendetective.chat_sources import read_excerpt


def read(*files, note=""):
    return AIMessage(content=note, tool_calls=[{"name": "read_evidence", "args": spec, "id": str(uuid4())}
                                              for spec in files])


def answer(text):
    return AIMessage(content=text)


class ChatEvidenceTest(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(TemporaryDirectory())
        self.folder = Path(directory)
        self.case_id = str(uuid4())
        self.catalog = []
        self.model = Mock(profile={"max_input_tokens": 32_768})
        self.model.bind_tools.return_value = self.model
        self.enterContext(patch.object(chat, "ChatGoogleGenerativeAI", return_value=self.model))
        self.enterContext(patch.object(chat, "provider_key", return_value="testing"))

    def source(self, name, data):
        item = {"id": str(uuid4()), "name": name, "format": Path(name).suffix[1:]}
        self.catalog.append(item)
        (self.folder / item["id"]).write_bytes(data)
        return item

    def test_app_key_is_used_for_chat_without_entering_the_checkpoint(self):
        path = self.folder / "chat.sqlite"
        self.model.invoke.return_value = AIMessage(content="Hello.")
        with patch.object(chat, "ChatGoogleGenerativeAI", return_value=self.model) as adapter:
            result = chat.case_chat(path, self.case_id, {
                "method": "chat:send", "message": "Hello", "provider": "gemini", "model": "gemini-test",
                "apiKey": "synthetic-app-key",
            }, self.folder / ".env")
        self.assertEqual(adapter.call_args.kwargs["api_key"], "synthetic-app-key")
        self.assertEqual(result["messages"][-1]["text"], "Hello.")
        self.assertNotIn(b"synthetic-app-key", path.read_bytes())

    def test_case_chat_can_compute_csv_results_with_the_approved_tool(self):
        source = self.source("Accounts.csv", b"Amount\n12\n8\n")
        self.model.bind_tools.return_value = self.model
        self.model.invoke.side_effect = [
            AIMessage(content="", tool_calls=[{"name": "analyze_csv", "args": {"code": "result = {}"}, "id": "call1"}]),
            answer("The total is 20 [[E1|rows 2–3]]."),
        ]
        computation = {"id": "calc", "code": "result = {}", "value": 20,
                       "references": [{"id": source["id"], "start": 2, "end": 3}]}
        with patch("opendetective.csv_agent.run_csv_analysis", return_value=computation) as run:
            result = chat.case_chat(self.folder / "chat.sqlite", self.case_id, {
                "method": "chat:send", "message": "Total @Accounts.csv", "provider": "gemini", "model": "gemini-test",
                "mentions": [source["id"]], "catalog": self.catalog, "csvTools": True, "review": lambda *_: True,
            }, self.folder / ".env")
        self.assertIn("20", result["messages"][-1]["text"])
        self.assertEqual(result["messages"][-1]["citations"][0]["id"], source["id"])
        run.assert_called_once()

    def test_case_chat_recommends_model_change_for_rejected_csv_tools(self):
        source = self.source("Accounts.csv", b"Amount\n12\n8\n")
        self.model.bind_tools.return_value = self.model
        self.model.invoke.side_effect = GoogleAPIError(code=400, response_json={"error": {
            "message": "The selected model does not support tool calling", "status": "INVALID_ARGUMENT"}})
        with self.assertRaisesRegex(chat.ChatError, "Change to a model that supports tool calling, then retry"):
            chat.case_chat(self.folder / "chat.sqlite", self.case_id, {
                "method": "chat:send", "message": "Total @Accounts.csv", "provider": "gemini", "model": "gemini-test",
                "mentions": [source["id"]], "catalog": self.catalog, "csvTools": True, "review": lambda *_: True,
            }, self.folder / ".env")

    def test_case_chat_recommends_model_change_for_rejected_pdf_input(self):
        pdf = PdfWriter()
        pdf.add_blank_page(width=100, height=100)
        content = BytesIO()
        pdf.write(content)
        source = self.source("Scanned.pdf", content.getvalue())
        self.model.invoke.side_effect = [read({"id": source["id"]}), GoogleAPIError(code=400, response_json={"error": {
            "message": "PDF input is not supported by this model", "status": "INVALID_ARGUMENT"}})]
        with self.assertRaisesRegex(chat.ChatError, "Change to a model that supports images or PDFs.*retry"):
            self.turn("chat:send", "Read @Scanned.pdf", [source["id"]])

    def test_added_providers_can_discover_models_and_send_through_case_chat(self):
        for provider, model, base in (
            ("anthropic", "claude-example", None),
            ("xai", "grok-example", "https://api.x.ai/v1"),
            ("openrouter", "vendor/model:free", "https://openrouter.ai/api/v1"),
            ("ollama", "qwen:latest", "http://127.0.0.1:11434/v1"),
            ("custom", "org/custom-model", "https://example.test/v1"),
        ):
            with self.subTest(provider=provider):
                sdk = "Anthropic" if provider == "anthropic" else "OpenAI"
                adapter_class = "ChatAnthropic" if provider == "anthropic" else "ChatOpenAI"
                custom = {"url": base, "model": model} if provider == "custom" else None
                env_file = self.folder / ".env"
                with patch.object(chat, sdk) as catalog, patch.object(chat, adapter_class) as adapter:
                    catalog.return_value.__enter__.return_value.models.list.return_value = [
                        Mock(id=model, name=model, display_name=model),
                    ]
                    adapter.return_value.invoke.return_value = AIMessage(content="OK")
                    self.assertEqual(chat.list_models(provider, env_file, "synthetic-key", custom)[0]["id"], model)
                    if provider in chat.COMPATIBLE_URLS:
                        self.assertEqual(catalog.call_args.kwargs["base_url"], base)
                    result = chat.case_chat(self.folder / f"{provider}.sqlite", self.case_id, {
                        "method": "chat:send", "message": "Hello", "provider": provider, "model": model,
                        "apiKey": "synthetic-key", "custom": custom,
                    }, env_file)
                    self.assertEqual(result["provider"], provider)
                    self.assertEqual(result["model"], model)
                    self.assertEqual(adapter.call_args.kwargs["api_key"], "synthetic-key")
                    if base:
                        self.assertEqual(adapter.call_args.kwargs["base_url"], base)
                        self.assertFalse(adapter.call_args.kwargs["use_responses_api"])
                    if custom:
                        with self.assertRaisesRegex(chat.ChatError, "different custom endpoint"):
                            chat.case_chat(self.folder / f"{provider}.sqlite", self.case_id, {
                                "method": "chat:send", "message": "Private follow-up", "provider": provider, "model": model,
                                "custom": {**custom, "url": "https://another.example/v1"},
                            }, env_file)
                        self.assertEqual(adapter.return_value.invoke.call_count, 1)

    def test_custom_endpoint_without_a_token_uses_chat_completions(self):
        def send(request):
            self.assertEqual(str(request.url), "https://example.test/v1/chat/completions")
            self.assertNotIn("Authorization", request.headers)
            self.assertEqual(json.loads(request.content)["model"], "my-model")
            return Response(200, json={"id": "test", "choices": [
                {"index": 0, "message": {"role": "assistant", "content": "OK"}, "finish_reason": "stop"},
            ]})

        transport = MockTransport(send)
        make_client = chat.DefaultHttpxClient
        with (patch.object(chat, "provider_key", return_value=chat.NO_API_KEY),
              patch.object(chat, "DefaultHttpxClient", side_effect=lambda **kwargs: make_client(transport=transport, **kwargs))):
            result = chat.case_chat(self.folder / "custom.sqlite", self.case_id, {
                "method": "chat:send", "message": "Hello", "provider": "custom", "model": "my-model",
                "custom": {"url": "https://example.test/v1", "model": "my-model"},
            }, self.folder / ".env")
        self.assertEqual(result["messages"][-1]["text"], "OK")

    def test_native_openai_plain_chat_uses_responses_with_local_history(self):
        requests = []

        def send(request):
            self.assertEqual(request.url.path, "/v1/responses")
            payload = json.loads(request.content)
            self.assertFalse(payload["store"])
            self.assertIn("reasoning.encrypted_content", payload["include"])
            requests.append(payload)
            text = "First reply" if len(requests) == 1 else "Follow-up reply"
            return Response(200, json={
                "id": f"resp_{len(requests)}", "object": "response", "created_at": 1,
                "model": "gpt-5.6-luna", "status": "completed", "output": [
                    {"type": "reasoning", "id": "rs_test", "summary": [], "encrypted_content": "synthetic"},
                    {"type": "message", "id": "msg_test", "role": "assistant", "status": "completed",
                     "content": [{"type": "output_text", "text": text, "annotations": []}]},
                ],
            })

        client = chat.DefaultHttpxClient(transport=MockTransport(send))
        self.addCleanup(client.close)
        path = self.folder / "openai.sqlite"
        with patch.object(chat, "ChatOpenAI", side_effect=lambda **kwargs: ChatOpenAI(http_client=client, base_url="https://example.test/v1", **kwargs)):
            for message in ("First question", "Second question"):
                result = chat.case_chat(path, self.case_id, {
                    "method": "chat:send", "message": message, "provider": "openai", "model": "gpt-5.6-luna",
                    "apiKey": "synthetic-key",
                }, self.folder / ".env")
        self.assertEqual(result["messages"][-1]["text"], "Follow-up reply")
        self.assertIn("First reply", json.dumps(requests[1]["input"]))
        self.assertIn("Second question", json.dumps(requests[1]["input"]))

    def turn(self, method, message="", ids=(), model="gemini-test", turn_id=None):
        return chat.case_chat(self.folder / "chat.sqlite", self.case_id, {
            "method": method, "caseId": self.case_id, "message": message, "provider": "gemini", "model": model,
            "mentions": list(ids), "catalog": self.catalog, "turnId": turn_id, "review": lambda *_: True,
        }, self.folder / ".env")

    def test_missing_mentioned_source_is_not_sent(self):
        source = self.source("Duty Log.csv", b"Name\nKeene")
        (self.folder / source["id"]).unlink()
        self.model.invoke.side_effect = [read({"id": source["id"]}), answer("File unavailable.")]
        with self.assertRaisesRegex(chat.ChatError, "Could not read"):
            self.turn("chat:send", "Read @Duty Log.csv", [source["id"]])
        self.assertEqual(self.turn("chat:load")["messages"], [])
        self.model.invoke.assert_called_once()
        self.assertNotIn("line 1:", str(self.model.invoke.call_args))

    def test_old_approval_checkpoint_does_not_send_its_pending_evidence(self):
        def approve(_state):
            interrupt({"files": ["Pending.txt"]})
            return {}

        config = {"configurable": {"thread_id": self.case_id}}
        legacy = StateGraph(MessagesState)
        legacy.add_node("approve", approve)
        legacy.add_edge(START, "approve")
        with SqliteSaver.from_conn_string(str(self.folder / "chat.sqlite")) as saver:
            legacy.compile(checkpointer=saver).invoke(
                {"messages": [HumanMessage(content="Earlier chat")]}, config,
            )

        self.assertEqual(self.turn("chat:load")["messages"][0]["text"], "Earlier chat")
        self.model.invoke.assert_not_called()
        self.model.invoke.return_value = AIMessage(content="Ready.")
        saved = self.turn("chat:send", "Continue")
        self.assertEqual(saved["messages"][-1]["text"], "Ready.")
        self.assertEqual(self.model.invoke.call_count, 1)

    def test_retry_uses_the_same_turn_without_duplicating_a_saved_reply(self):
        turn_id = str(uuid4())
        source = self.source("Notes.txt", b"Original evidence")
        self.model.invoke.side_effect = [
            GoogleAPIError(code=503, response_json={"error": {"status": "UNAVAILABLE"}}),
            read({"id": source["id"]}),
            answer("The notes show original evidence. [[E1|line 1]]"),
        ]
        with self.assertRaisesRegex(chat.ChatError, "HTTP 503"):
            self.turn("chat:send", "Read @Notes.txt", [source["id"]], turn_id=turn_id)
        self.assertEqual(self.turn("chat:load")["messages"], [])
        result = self.turn("chat:send", "Read @Notes.txt", [source["id"]], turn_id=turn_id)
        self.assertEqual(len(result["messages"]), 2)
        self.assertEqual(result["messages"][-1]["evidenceRead"], ["Notes.txt"])
        self.assertEqual(self.turn("chat:send", "Read @Notes.txt", [source["id"]], turn_id=turn_id), result)
        self.assertEqual(self.model.invoke.call_count, 3)
        with self.assertRaisesRegex(chat.ChatError, "message ID already belongs"):
            self.turn("chat:send", "Different question", turn_id=turn_id)

    def test_worker_isolates_new_sessions_and_keeps_the_legacy_history(self):
        self.enterContext(patch.object(worker.sys, "argv", ["worker", str(self.folder), str(self.folder)]))
        self.enterContext(patch.object(chat, "ChatOpenAI", return_value=self.model))
        self.model.invoke.side_effect = [AIMessage(content="Original reply."), AIMessage(content="New reply.")]

        def dispatch(method, chat_id=None, **params):
            selection = {} if chat_id is None else {"chatId": chat_id}
            return worker.dispatch({"method": method, "caseId": self.case_id, **selection, **params})

        legacy = dispatch("chat:send", provider="gemini", model="gemini-test", message="Original question")["result"]
        new_id = str(uuid4())
        self.assertEqual(dispatch("chat:load", new_id)["result"]["messages"], [])
        fresh = dispatch("chat:send", new_id, provider="openai", model="gpt-5", message="New question")["result"]

        self.assertEqual(dispatch("chat:load", self.case_id)["result"], legacy)
        self.assertEqual(dispatch("chat:load", new_id)["result"], fresh)
        self.assertEqual(legacy["provider"], "gemini")
        self.assertEqual(fresh["provider"], "openai")
        self.assertEqual(fresh["messages"][0]["text"], "New question")
        self.assertNotIn("Original question", [message.text for message in self.model.invoke.call_args.args[0]])
        case_folder = self.folder / "evidence" / self.case_id
        self.assertTrue((case_folder / "chat.sqlite").is_file())
        self.assertTrue((case_folder / f"chat-{new_id}.sqlite").is_file())

    def test_worker_emits_each_actual_file_batch_before_the_final_reply(self):
        case_folder = self.folder / "evidence" / self.case_id
        case_folder.mkdir(parents=True)
        first = self.source("First.txt", b"Evidence for the first read.")
        second = self.source("Second.txt", b"Evidence for the second read.")
        self.source("Unrelated.txt", b"Not selected.")
        for item in self.catalog:
            (case_folder / item["id"]).write_bytes((self.folder / item["id"]).read_bytes())

        output = StringIO()

        def respond(messages):
            lines = [json.loads(line) for line in output.getvalue().splitlines()]
            progress = lines[-1]["progress"]
            if progress == {"stage": "planning"}:
                return read({"id": first["id"]})
            if progress == {"stage": "checking", "files": ["First.txt"]}:
                return read({"id": second["id"]})
            self.assertEqual(progress, {"stage": "checking", "files": ["Second.txt"]})
            return answer("Two files checked. [[E1|line 1]] [[E2|line 1]]")

        self.model.invoke.side_effect = respond
        request = {"id": 17, "method": "chat:send", "sharingGrant": {"chat": True}, "caseId": self.case_id, "provider": "gemini",
                   "model": "gemini-test", "message": "Check the evidence", "catalog": self.catalog}
        with patch.object(worker.sys, "argv", ["worker", str(self.folder), str(self.folder)]), \
                patch.object(worker.sys, "stdin", StringIO(json.dumps(request) + "\n")), \
                patch.object(worker.sys, "stdout", output):
            worker.main()

        events = [json.loads(line) for line in output.getvalue().splitlines()]
        self.assertEqual(events[:-1], [
            {"id": 17, "progress": {"stage": "planning"}},
            {"id": 17, "progress": {"stage": "checking", "files": ["First.txt"]}},
            {"id": 17, "progress": {"stage": "checking", "files": ["Second.txt"]}},
        ])
        self.assertEqual(events[-1]["id"], 17)
        self.assertEqual(events[-1]["result"]["messages"][-1]["evidenceRead"], ["First.txt", "Second.txt"])

    def test_clarification_then_selection_and_citation_reload(self):
        source = self.source("Duty Log.csv", b'Name,Notes\r\nKeene,"first\nsecond"\r\n')
        self.model.invoke.side_effect = [
            answer("Which record can I check?"),
            read({"id": source["id"]}),
            answer(f"Keene was on duty. [[{source['id']}|row 2]] [[E8]]"),
        ]
        result = self.turn("chat:send", "Was he working?")
        self.assertEqual(result["messages"][-1]["text"], "Which record can I check?")
        saved = self.turn("chat:send", "Use Duty Log.csv", model="gemini-new")
        router = self.model.invoke.call_args_list[1].args[0]
        self.assertTrue(any("Was he working?" in message.text for message in router))
        self.assertNotIn("first\\nsecond", "\n".join(message.text for message in router))
        self.assertIn('row 2: ["Keene", "first\\nsecond"]', self.model.invoke.call_args.args[0][-1].text)
        self.assertEqual(saved["model"], "gemini-new")
        self.assertIn("(Duty Log.csv, row 2)", saved["messages"][-1]["text"])
        self.assertNotIn("E8", saved["messages"][-1]["text"])
        self.assertEqual(saved["messages"][-1]["citations"], [{
            "id": source["id"], "name": "Duty Log.csv", "location": "row 2", "start": 1, "end": 2,
        }])
        self.assertEqual(self.turn("chat:load"), saved)
        self.assertNotIn("second", json.dumps(saved))

    def test_foreign_ids_from_user_and_model_are_rejected(self):
        self.source("Only Source.txt", b"a")
        foreign = str(uuid4())
        with self.assertRaisesRegex(chat.ChatError, "no longer available"):
            self.turn("chat:send", "Read a different case's file", [foreign])
        self.model.invoke.side_effect = [read({"id": foreign}), answer("Which source?")]
        result = self.turn("chat:send", "Read the report.")
        self.assertIn("Unknown", self.model.invoke.call_args.args[0][-1].text)
        self.assertEqual(result["messages"][-1]["evidenceRead"], [])

    def test_discovers_six_sources_in_one_turn(self):
        files = [self.source(f"Clue {i}.txt", f"Source Fact #{i}".encode()) for i in range(1, 8)]
        self.model.invoke.side_effect = [
            read({"id": files[0]["id"]}),
            read(*[{"id": item["id"]} for item in files[1:6]], note="First clue. [[E1|line 1]]"),
            answer("Six observations support the conclusion. " +
                     " ".join(f"[[E{i}|line 1]]" for i in range(1, 7))),
        ]
        saved = self.turn("chat:send", "Follow the clues from @Clue 1.txt", [files[0]["id"]])
        self.assertEqual(self.model.invoke.call_count, 3)
        self.assertEqual(len(saved["messages"]), 2)
        self.assertTrue(all(item["name"] in saved["messages"][-1]["text"] for item in files[:6]))
        self.assertEqual(self.turn("chat:load"), saved)
        request = "\n".join(message.text for message in self.model.invoke.call_args.args[0])
        self.assertIn("First clue.", request)
        self.assertIn("Source Fact #1", request)
        self.assertNotIn("Source Fact #7", request)

    def test_requested_ranges_continue_at_unread_line(self):
        source = self.source("Long.txt", ("x" * 100 + "\n").encode() * 300)
        self.model.invoke.side_effect = [
            read({"id": source["id"], "start": 1, "end": 100}),
            read({"id": source["id"]}, note="An opening observation [[E1|line 1]]."),
            answer("The next excerpt adds detail. [[E1|line 1]] [[E2|line 1]]"),
        ]
        result = self.turn("chat:send", "Read the first 100 lines of Long.txt.")
        self.assertIn("(Long.txt, lines 101–300)", result["messages"][-1]["text"])
        result = self.model.invoke.call_args.args[0][-1].text
        self.assertIn("line 101:", result)
        self.assertNotIn("line 100:", result)

    def test_agent_follows_a_file_clue_by_name_in_one_turn(self):
        first = self.source("Index.txt", b"Read Shipment Log next.")
        second = self.source("Shipment Log.csv", b"item,count\nCrates,12")
        self.source("Unrelated.txt", b"No relevant facts")
        self.model.invoke.side_effect = [
            read({"id": first["id"]}), read({"id": "Shipment Log"}),
            answer("The log records 12 crates. [[E2|row 2]]"),
        ]
        result = self.turn("chat:send", "Follow the reference in @Index.txt", [first["id"]])
        self.assertEqual(result["messages"][-1]["evidenceRead"], [first["name"], second["name"]])
        self.assertEqual(self.model.invoke.call_count, 3)
        self.assertIn("Shipment Log", self.model.invoke.call_args_list[1].args[0][-1].text)
        self.assertNotIn("No relevant facts", str(self.model.invoke.call_args))

    def test_follow_up_reuses_graph_citations_and_a_repeated_query_is_cached(self):
        source = self.source("Findings.txt", b"Original record")
        record = {"text": "Verified original", "citations": [{"id": source["id"], "start": 1, "end": 1}]}
        def request(token):
            return AIMessage(content="", tool_calls=[{"name": "search_case_graph",
                             "args": {"query": "Saved findings"}, "id": token}])

        self.model.invoke.side_effect = [
            request("first"), request("again"), answer("Verified [[E1|line 1]]."), answer("Verified [[P1]]."),
        ]
        with patch("opendetective.chat_tools.search_case", return_value=([record], "")) as search:
            initial = self.turn("chat:send", "What links the supporting evidence?")
            follow_up = self.turn("chat:send", "What was the source again?")
        search.assert_called_once()
        self.assertEqual(initial["messages"][-1]["activity"], follow_up["messages"][-3]["activity"])
        self.assertEqual(initial["messages"][-1]["activity"]["files"], [])
        self.assertFalse(follow_up["messages"][-1]["activity"]["attempted"])
        self.assertEqual(initial["messages"][-1]["citations"], follow_up["messages"][-1]["citations"])
        self.assertEqual(self.model.invoke.call_args_list[2].args[0][-1].tool_call_id, "again")
        self.assertEqual(self.model.invoke.call_count, 4)

    def test_turn_local_graph_links_survive_reopening_with_separate_citations(self):
        source = self.source("Shipment.txt", b"Trigate paid")
        item = {"id": "private-node", "kind": "entity", "label": "Trigate", "revision": 7, "findingId": "a"}
        edge = dict(item, id="private-edge", kind="relationship", label="Paid", source="private-node", target="b")
        namesake = dict(item, id="other-company")
        ambiguous = {"text": "Trigate", "targets": [item, namesake],
                     "citations": [{"id": source["id"], "start": 1, "end": 1}]}
        hit = {"text": "Trigate paid", "targets": [item, edge],
               "citations": [{"id": source["id"], "start": 1, "end": 1}]}
        self.model.invoke.side_effect = [
            AIMessage(content="", tool_calls=[{"name": "search_case_graph", "args": {"query": "payments"}, "id": "q"}]),
            answer("[[G1|Trigate|E1]] [[G2|paid|E1]]. [[G3|Unknown]] [[G1|Wrong|E1]]"),
            answer("[[G1|Trigate]] [[P1]]."),
        ]
        with patch("opendetective.chat_tools.search_case", return_value=([ambiguous, hit], "")):
            reply = self.turn("chat:send", "Find payments")["messages"][-1]
        self.assertNotIn("private-node", self.model.invoke.call_args.args[0][-1].text)
        self.assertIn("[Trigate](#G1) (Shipment.txt, line 1) [paid](#G2) (Shipment.txt, line 1)", reply["text"])
        self.assertIn('"evidenceRefs": ["E1"]', self.model.invoke.call_args.args[0][-1].text)
        self.assertIn("Unknown Wrong", reply["text"])
        self.assertEqual(reply["citations"][0]["id"], source["id"])
        self.assertEqual(reply["graphLinks"]["G1"]["id"], "private-node")
        self.assertEqual(reply["graphLinks"]["G2"]["id"], "private-edge")
        self.assertEqual(reply["graphLinks"]["G2"]["caseId"], self.case_id)
        self.assertNotIn("graphAudit", reply)
        # The audit stays in the local checkpoint, outside the renderer and model history.
        from langgraph.checkpoint.sqlite import SqliteSaver
        with SqliteSaver.from_conn_string(str(self.folder / "chat.sqlite")) as saver:
            state = saver.get({"configurable": {"thread_id": self.case_id}})
            audit = state["channel_values"]["messages"][-1].additional_kwargs["graphAudit"]
        self.assertEqual(set(audit["offered"]), {"G1", "G2"})
        self.assertEqual(audit["offered"]["G1"]["support"][0]["id"], source["id"])
        self.assertNotIn("supportText", str(audit))
        self.assertTrue(any(d.get("reason") == "label-mismatch" for d in audit["decisions"]))
        self.assertEqual(self.turn("chat:load")["messages"][-1], reply)
        follow = self.turn("chat:send", "What was the source?")["messages"][-1]
        self.assertNotIn("#G1", self.model.invoke.call_args.args[0][-2].text)
        self.assertNotIn("graphLinks", follow)
        self.assertNotIn("#G1", follow["text"])

    def test_query_review_is_independent_of_a_local_chat_model(self):
        source = self.source("Notes.txt", b"Local evidence")
        reviews = []
        def retrieve(directory, case_id, catalog, query, settings, env_file, review, activity, report):
            self.assertFalse(review("embedding", "host / fixed-model", [query]))
            return [], "Embedding declined. Saved findings only."

        self.model.invoke.side_effect = [
            AIMessage(content="", tool_calls=[{"name": "search_case_graph",
                      "args": {"query": "Which shipments?"}, "id": "query"}]),
            read({"id": source["id"]}), answer("Local evidence [[E1|line 1]]."),
        ]
        with patch("opendetective.chat_tools.search_case", side_effect=retrieve), \
                patch.object(chat, "chat_model", return_value=self.model):
            chat.case_chat(self.folder / "chat.sqlite", self.case_id, {
                "method": "chat:send", "caseId": self.case_id, "message": "Find linked shipments.",
                "provider": "ollama", "model": "llama3.2", "catalog": self.catalog,
                "review": lambda *args: reviews.append(args) or False,
            }, self.folder / ".env")
        self.assertEqual(reviews, [("embedding", "host / fixed-model", ["Which shipments?"])])
        self.assertIn("Local evidence", self.model.invoke.call_args.args[0][-1].text)

    def test_graph_hit_guides_a_native_file_read(self):
        source = self.source("Ledger.txt", b"Shipment A-12 paid.")
        hit = {"text": "A-12 paid", "citations": [{"id": source["id"], "start": 1, "end": 1}]}
        self.model.invoke.side_effect = [
            AIMessage(content="", tool_calls=[{"name": "search_case_graph", "args": {"query": "payments"}, "id": "q"}]),
            read({"id": source["id"]}),
            answer("Shipment A-12 was paid. [[E1|line 1]]"),
        ]
        with patch("opendetective.chat_tools.search_case", return_value=([hit], "")) as search:
            result = self.turn("chat:send", "Trace the payments")
        search.assert_called_once()
        self.assertEqual(self.model.invoke.call_args_list[1].args[0][-1].tool_call_id, "q")
        self.assertEqual(result["messages"][-1]["citations"][0]["id"], source["id"])
        self.assertEqual(self.model.invoke.call_count, 3)

    def test_direct_follow_up_reuses_citations_and_never_searches(self):
        source = self.source("Shipment.txt", b"Crate reference A-12")
        self.model.invoke.side_effect = [
            read({"id": source["id"]}), answer("Reference A-12 [[E1|line 1]]."),
            answer("A-12 [[P1]]."), answer("Corroboration means independent support."),
            answer("I can only answer questions related to this case."),
        ]
        self.turn("chat:send", "Check the shipment reference.")
        with patch("opendetective.chat_tools.search_case") as graph_search, \
                patch("opendetective.chat_tools.read_excerpt") as reader:
            follow_up = self.turn("chat:send", "Repeat just that reference.")
            self.assertEqual(follow_up["messages"][-1]["citations"][0]["id"], source["id"])
            self.turn("chat:send", "What does corroboration mean?")
            self.turn("chat:send", "Plan my holiday", [source["id"]])
            graph_search.assert_not_called()
            reader.assert_not_called()
        self.assertEqual(self.model.invoke.call_count, 5)

    def test_multiple_native_calls_share_the_same_chat_grant(self):
        log = self.source("Inventory.csv", b"Quantity\n12\n8\n")
        note = self.source("Note.txt", b"Both shipments received.")
        self.model.invoke.side_effect = [
            read({"id": log["id"], "end": 1}, {"id": note["id"]}),
            AIMessage(content="", tool_calls=[{"id": "sum", "name": "query_csv", "args": {
                "sql": "SELECT SUM(TRY_CAST(Quantity AS INTEGER)) AS total FROM file_1"}}]),
            answer("Both shipments [[E2|line 1]] total 20 [[E3|rows 2–3]]."),
        ]
        reviews = []
        saved = chat.case_chat(self.folder / "chat.sqlite", self.case_id, {
            "method": "chat:send", "caseId": self.case_id, "message": "Verify the total",
            "provider": "gemini", "model": "gemini-test", "catalog": self.catalog, "csvTools": True,
            "caseContext": {"title": "Inventory", "description": "Inspect receipts."},
            "review": lambda *args: reviews.append(args) or True,
        }, self.folder / ".env")
        self.assertTrue(reviews)
        self.assertTrue(all(item[0] == "chat" and item[2] == [] for item in reviews))
        self.assertIn("Both shipments received", str(self.model.invoke.call_args_list[1]))
        activity = saved["messages"][-1]["activity"]
        self.assertEqual(len(activity["files"]), 2)
        self.assertEqual(len(activity["calculations"]), 1)
        self.assertIn("Quantity", str(self.model.invoke.call_args_list[1]))
        self.assertIn("20", str(self.model.invoke.call_args_list[2]))
        self.assertIn("Inspect receipts", self.model.invoke.call_args_list[0].args[0][0].text)
        self.assertEqual(self.model.invoke.call_args.args[0][-1].tool_call_id, "sum")
        self.assertEqual([c["id"] for c in saved["messages"][-1]["citations"]], [note["id"], log["id"]])

    def test_filename_in_the_model_id_field_works_only_when_unique(self):
        first = self.source("Index.txt", b"Check the ledger.")
        second = self.source("Ledger.txt", b"Payment received.")
        self.model.invoke.side_effect = [
            read({"id": first["id"]}), read({"id": "Ledger.txt"}),
            answer("Payment received. [[E2|line 1]]"),
        ]
        result = self.turn("chat:send", "Follow the reference in @Index.txt", [first["id"]])
        self.assertEqual(result["messages"][-1]["evidenceRead"], [first["name"], second["name"]])
        self.source("Ledger.txt", b"Different imported file.")
        self.assertIsNone(chat.file_id("Ledger.txt", {item["id"]: item for item in self.catalog}))
        self.assertEqual(chat.read_requests(["Ledger.txt"], {item["id"]: item for item in self.catalog[:2]}, []),
                         [{"id": second["id"], "start": 1, "end": None}])

    def test_text_cannot_request_tools_even_with_a_mention(self):
        source = self.source("Secret.txt", b"never share")
        self.model.invoke.return_value = answer(json.dumps({"action": "read", "files": [source]}))
        with patch("opendetective.chat_tools.read_excerpt") as reader:
            result = self.turn("chat:send", "Plan my holiday @Secret.txt", [source["id"]])
        reader.assert_not_called()
        self.assertEqual(result["messages"][-1]["evidenceRead"], [])

    def test_work_budget_returns_cited_partial_result(self):
        first = self.source("First.txt", b"first")
        second = self.source("Second.txt", b"second")
        self.model.invoke.side_effect = [
            read({"id": first["id"]}),
            read({"id": second["id"]}, note="Found a fact. [[E1|line 1]]"),
        ]
        with patch.object(chat, "MAX_CALLS", 2):
            result = self.turn("chat:send", "Read @First.txt", [first["id"]])
        self.assertIn("reading budget", result["messages"][-1]["text"])
        self.assertIn("(First.txt, line 1)", result["messages"][-1]["text"])
        self.assertNotIn("Checked:", result["messages"][-1]["text"])
        self.assertEqual(result["messages"][-1]["readSources"], [
            {"id": first["id"], "name": "First.txt", "location": "line 1", "start": 1, "end": 1},
        ])
        self.assertEqual(self.model.invoke.call_count, 2)

    def test_old_checked_footer_moves_to_the_files_read_links(self):
        files = [
            {"id": "image", "name": "Photo.png", "format": "png", "start": 1, "end": 1},
            {"id": "notes", "name": "Notes.txt", "format": "txt", "start": 1, "end": 5},
        ]
        saved = chat.cited_reply("A cabinet [[E1]].\n\nChecked: [[E1]], [[E2]]", files, [])
        entry = chat.transcript_message(saved)
        self.assertEqual(entry["text"], "A cabinet (Photo.png).")
        self.assertEqual([source["id"] for source in entry["readSources"]], ["image", "notes"])
        self.assertEqual([citation["id"] for citation in entry["citations"]], ["image"])
        self.assertIn("Checked:", saved.text)

    def test_follow_up_receives_the_previous_read_record(self):
        photo = self.source("Scene_02.png", b"photo")
        self.model.invoke.side_effect = [
            read({"id": photo["id"]}), answer("A cabinet is visible. [[E1]]"),
            answer("I previously described a cabinet."),
            read({"id": photo["id"]}), answer("A case sits to the right. [[E1]]"),
        ]
        first = self.turn("chat:send", "What do you see in @Scene_02.png?", [photo["id"]])
        self.assertEqual(first["messages"][-1]["evidenceRead"], ["Scene_02.png"])
        recall = self.turn("chat:send", "What did you say you saw there?")
        self.assertEqual(recall["messages"][-1]["evidenceRead"], [])
        inspected = self.turn("chat:send", "What do you see to the right of it?")
        router = self.model.invoke.call_args_list[3].args[0]
        self.assertTrue(any(photo["id"] in message.text for message in router))
        self.assertIn("cabinet", " ".join(message.text for message in router))
        self.assertEqual(self.model.invoke.call_args.args[0][-1].content[-1]["type"], "image")
        self.assertEqual(inspected["messages"][-2]["text"], "What do you see to the right of it?")
        self.assertEqual(inspected["messages"][-1]["evidenceRead"], ["Scene_02.png"])
        self.assertEqual(self.turn("chat:load"), inspected)

    def test_comparison_reuses_cited_chat_fact_without_resending_original_excerpt(self):
        inquiry = self.source("Intake.txt", b"The complaint was logged at 14:48.")
        log = self.source("Duty Log.csv", b"name,start,end\nKeene,12:00,16:00")
        self.model.invoke.side_effect = [
            read({"id": inquiry["id"]}), answer("The complaint was logged at 14:48. [[E1|line 1]]"),
            answer("Unrelated conversation detail."),
            read({"id": log["id"]}),
            answer("Keene was on duty [[E1|row 2]] when the complaint was logged [[P1]]."),
        ]
        self.turn("chat:send", "When was the complaint logged in @Intake.txt?", [inquiry["id"]])
        self.turn("chat:send", "An irrelevant question")
        result = self.turn("chat:send", "Was Keene working at that time according to @Duty Log.csv?", [log["id"]])
        reading = self.model.invoke.call_args.args[0]
        prompt = "\n".join(message.text for message in reading)
        self.assertIn("14:48", prompt)
        self.assertIn("P1: (Intake.txt, line 1)", prompt)
        self.assertNotIn("01:23", prompt)
        self.assertNotIn("line 1: The complaint", prompt)
        self.assertEqual(result["messages"][-1]["evidenceRead"], ["Duty Log.csv"])
        self.assertIn("(Intake.txt, line 1)", result["messages"][-1]["text"])
        self.assertIn("(Duty Log.csv, row 2)", result["messages"][-1]["text"])

    def test_inline_earlier_citation_is_not_repeated_in_a_source_list(self):
        citation = {"id": "prior", "name": "Intake.txt", "location": "line 1", "start": 1, "end": 1}
        answer = chat.cited_reply("The earlier intake time was 14:48 [[P1]].", [], [citation])
        self.assertEqual(answer.text, "The earlier intake time was 14:48 (Intake.txt, line 1).")
        self.assertEqual(answer.additional_kwargs["citations"], [citation])
        self.assertEqual(answer.additional_kwargs["evidence_reads"], [])

    def test_evidence_list_uses_filenames_once_and_keeps_citation_metadata(self):
        files = [
            {"id": "image", "name": "Scene_01.png", "format": "png", "start": 1, "end": 1},
            {"id": "report", "name": "Incident.pdf", "format": "pdf", "start": 1, "end": 2},
        ]
        answer = chat.cited_reply(
            "- **Scene_01.png** [[E1]]: Dockside photo.\n"
            "- Incident.pdf [[E2|pages 1–2]]: Incident report.\n"
            "- [[E2|page 2]]: Property register.\n"
            "The photograph shows the office [[E1]].",
            files, [],
        )
        self.assertEqual(answer.text, "- **Scene_01.png**: Dockside photo.\n"
                                      "- Incident.pdf (pages 1–2): Incident report.\n"
                                      "- Incident.pdf (page 2): Property register.\n"
                                      "The photograph shows the office (Scene_01.png).")
        self.assertEqual(answer.additional_kwargs["citations"][1]["id"], "report")
        self.assertEqual(answer.additional_kwargs["evidence_reads"], files)

    def test_standalone_mention_goes_through_agent_before_reading_after_prior_chat(self):
        photo = self.source("Scene_02.png", b"photo")
        self.model.invoke.side_effect = [
            answer("An unrelated earlier reply."),
            read({"id": photo["id"]}), answer("A cabinet. [[E1]]"),
        ]
        self.turn("chat:send", "Hello")
        self.model.invoke.reset_mock()
        result = self.turn("chat:send", "Describe @Scene_02.png", [photo["id"]])
        self.assertEqual(result["messages"][-1]["evidenceRead"], ["Scene_02.png"])
        self.assertEqual(self.model.invoke.call_count, 2)
        self.assertIn(photo["id"], self.model.invoke.call_args_list[0].args[0][0].text)

    def test_missing_grant_blocks_hosted_evidence_tools(self):
        source = self.source("Private.txt", b"PRIVATE ROW")
        self.model.invoke.side_effect = [read({"id": source["id"]}), answer("Should not reach model")]
        with self.assertRaisesRegex(chat.ChatError, "Review sharing"), patch("opendetective.chat_tools.read_excerpt") as reader:
            chat.case_chat(self.folder / "chat.sqlite", self.case_id, {
                "method": "chat:send", "message": "Read it", "provider": "gemini", "model": "gemini-test",
                "review": lambda *_: False, "catalog": self.catalog,
            }, self.folder / ".env")
        reader.assert_not_called()
        self.assertNotIn("PRIVATE ROW", str(self.model.invoke.call_args_list))

    def test_large_batch_reaches_provider_and_rejection_keeps_draft(self):
        source = self.source("Long.txt", ("sample data " * 100 + "\n").encode() * 400)
        self.model.invoke.side_effect = [read({"id": source["id"]}), ValueError("context_length_exceeded")]
        with self.assertRaisesRegex(chat.ChatError, "too large for the selected model"):
            self.turn("chat:send", "Read @Long.txt", [source["id"]])
        payload = self.model.invoke.call_args.args[0][-1].text
        self.assertIn("line 400:", payload)
        self.assertGreater(len(payload), 160_000)
        self.assertEqual(self.model.invoke.call_count, 2)
        self.assertEqual(self.turn("chat:load")["messages"], [])

    def test_provider_size_rejection_keeps_earlier_citations(self):
        first = self.source("Start.txt", b"start")
        second = self.source("Later.txt", b"later")
        self.model.invoke.side_effect = [
            read({"id": first["id"]}), read({"id": second["id"]}, note="The start was recorded. [[E1|line 1]]"),
            ValueError("input token count exceeds the maximum"),
        ]
        result = self.turn("chat:send", "Check @Start.txt", [first["id"]])
        text = result["messages"][-1]["text"]
        self.assertIn("(Start.txt, line 1)", text)
        self.assertIn("too large for the selected model", text)
        self.assertNotIn("(Later.txt", text)
        self.assertEqual(self.turn("chat:load"), result)
        self.assertEqual(self.model.invoke.call_count, 3)

    def test_gemini_server_error_reports_status_and_model_without_provider_payload(self):
        self.model.invoke.side_effect = GoogleAPIError(
            code=503, response_json={"error": {"message": "Private evidence details", "status": "UNAVAILABLE"}},
        )
        with self.assertRaisesRegex(chat.ChatError, r"server error \(HTTP 503\) for gemini-test") as failure:
            self.turn("chat:send", "Describe the case")
        self.assertNotIn("Private evidence details", str(failure.exception))

    def test_shared_adapters_serialize_the_selected_original_pdf_page(self):
        pdf = PdfWriter()
        for width in (100, 200, 300):
            pdf.add_blank_page(width=width, height=200)
        buffer = BytesIO()
        pdf.write(buffer)
        files = [self.source("Fictional.pdf", buffer.getvalue()), self.source("Fictional.png", b"fixture")]
        excerpts = [
            read_excerpt(self.folder, item, {"id": item["id"], "start": start, "end": start})
            for item, start in zip(files, (2, 1))
        ]
        self.assertEqual(excerpts[0].excerpt["start"], 2)
        message = HumanMessage(content=[excerpt.block for excerpt in excerpts])

        model = chat.chat_model("openai", "gpt-4o", "testing")
        payload = model._get_request_payload([message])
        pdf_block, image_block = payload["input"][0]["content"]
        self.assertEqual(pdf_block["type"], "input_file")
        self.assertEqual(pdf_block["filename"], "Fictional.pdf")
        self.assertTrue(pdf_block["file_data"].startswith("data:application/pdf;base64,"))
        self.assertEqual(image_block["type"], "input_image")

        model = ChatGoogleGenerativeAI(model="gemini-3.1-flash-lite", api_key="testing", vertexai=False)
        payload = model._prepare_request([message])
        pdf_part, image_part = payload["contents"][0].parts
        sent_pdf = PdfReader(BytesIO(pdf_part.inline_data.data))
        self.assertEqual(len(sent_pdf.pages), 1)
        self.assertEqual(sent_pdf.pages[0].mediabox.width, 200)
        self.assertEqual(image_part.inline_data.mime_type, "image/png")
