import json
import unittest
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import Mock, patch
from uuid import uuid4

from langchain_core.messages import AIMessage, HumanMessage
from langchain_google_genai import ChatGoogleGenerativeAI
from langchain_openai import ChatOpenAI
from pypdf import PdfReader, PdfWriter

from opendetective import chat
from opendetective.chat_sources import read_excerpt


def decision(action, text="", findings="", files=()):
    return AIMessage(content=json.dumps({
        "action": action, "text": text, "findings": findings, "files": list(files),
    }))


class ChatEvidenceTest(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(TemporaryDirectory())
        self.folder = Path(directory)
        self.case_id = str(uuid4())
        self.catalog = []
        self.model = Mock(profile={"max_input_tokens": 32_768})
        self.enterContext(patch.object(chat, "ChatGoogleGenerativeAI", return_value=self.model))
        self.enterContext(patch.object(chat, "provider_key", return_value="testing"))

    def source(self, name, data):
        item = {"id": str(uuid4()), "name": name, "format": Path(name).suffix[1:]}
        self.catalog.append(item)
        (self.folder / item["id"]).write_bytes(data)
        return item

    def turn(self, method, message="", ids=(), token=None, model="gemini-test"):
        return chat.case_chat(self.folder / "chat.sqlite", self.case_id, {
            "method": method, "message": message, "provider": "gemini", "model": model,
            "mentions": list(ids), "catalog": self.catalog, "token": token,
        }, self.folder / ".env")

    def test_mention_pauses_and_removed_source_is_not_sent(self):
        source = self.source("Duty Log.csv", b"Name\nKeene")
        pending = self.turn("chat:send", "Read @Duty Log.csv", [source["id"]])
        self.assertEqual(pending["proposal"]["files"], [
            {"id": source["id"], "name": "Duty Log.csv", "location": "rows 1–2"},
        ])
        self.assertEqual(self.turn("chat:load"), pending)
        self.model.invoke.assert_not_called()

        self.catalog.clear()
        with self.assertRaisesRegex(chat.ChatError, "no longer available"):
            self.turn("chat:inspect", token=pending["token"])
        self.assertEqual(self.turn("chat:load")["conversation"]["messages"], [])
        self.model.invoke.assert_not_called()

    def test_clarification_then_selection_and_citation_reload(self):
        source = self.source("Duty Log.csv", b'Name,Notes\r\nKeene,"first\nsecond"\r\n')
        self.model.invoke.side_effect = [
            decision("clarify", "Which record can I check?"),
            decision("read", files=[{"id": source["id"]}]),
            decision("answer", f"Keene was on duty. [[{source['id']}|row 2]] [[E8]]"),
        ]
        result = self.turn("chat:send", "Was he working?")
        self.assertEqual(result["conversation"]["messages"][-1]["text"], "Which record can I check?")
        pending = self.turn("chat:send", "Use Duty Log.csv", model="gemini-new")
        self.assertEqual(pending["proposal"]["files"][0]["id"], source["id"])
        router = self.model.invoke.call_args.args[0]
        self.assertIn("Was he working?", [message.text for message in router])
        self.assertNotIn("first\nsecond", "\n".join(message.text for message in router))

        saved = self.turn("chat:inspect", token=pending["token"])["conversation"]
        self.assertIn('row 2: ["Keene", "first\\nsecond"]', self.model.invoke.call_args.args[0][-1].content[-1]["text"])
        self.assertEqual(saved["model"], "gemini-new")
        self.assertIn("(Duty Log.csv, row 2)", saved["messages"][-1]["text"])
        self.assertNotIn("E8", saved["messages"][-1]["text"])
        self.assertEqual(self.turn("chat:load")["conversation"], saved)
        self.assertNotIn("second", json.dumps(saved))

    def test_foreign_ids_from_user_and_model_are_rejected(self):
        self.source("Only Source.txt", b"a")
        foreign = str(uuid4())
        with self.assertRaisesRegex(chat.ChatError, "no longer available"):
            self.turn("chat:send", "Read a different case's file", [foreign])
        self.model.invoke.return_value = decision("read", files=[{"id": foreign}])
        result = self.turn("chat:send", "Read the report.")
        self.assertEqual(result["conversation"]["messages"][-1]["text"], chat.ASK_FOR_SOURCE)
        self.assertEqual(self.model.invoke.call_count, 1)

    def test_discovers_six_sources_in_one_turn_and_approvals_are_single_use(self):
        files = [self.source(f"Clue {i}.txt", f"Source Fact #{i}".encode()) for i in range(1, 8)]
        self.model.invoke.side_effect = [
            decision("read", findings="First clue. [[E1|line 1]]",
                     files=[{"id": item["id"]} for item in files[1:6]]),
            decision("answer", "Six observations support the conclusion. " +
                     " ".join(f"[[E{i}|line 1]]" for i in range(1, 7))),
        ]
        first = self.turn("chat:send", "Follow the clues from @Clue 1.txt", [files[0]["id"]])
        self.assertEqual(self.model.invoke.call_count, 0)
        next_read = self.turn("chat:inspect", token=first["token"])
        self.assertEqual(self.model.invoke.call_count, 1)
        self.assertEqual(next_read["proposal"]["readsCompleted"], 1)
        self.assertEqual(len(next_read["proposal"]["files"]), 5)
        self.assertEqual(self.turn("chat:load"), next_read)
        with self.assertRaisesRegex(chat.ChatError, "Review"):
            self.turn("chat:inspect", token=first["token"])
        saved = self.turn("chat:inspect", token=next_read["token"])["conversation"]
        self.assertEqual(len(saved["messages"]), 2)
        self.assertTrue(all(item["name"] in saved["messages"][-1]["text"] for item in files[:6]))
        self.assertEqual(self.turn("chat:load")["conversation"], saved)
        request = "\n".join(message.text for message in self.model.invoke.call_args.args[0])
        self.assertIn("First clue.", request)
        self.assertNotIn("Source Fact #1", request)
        self.assertNotIn("Source Fact #7", request)

    def test_requested_ranges_continue_at_unread_line_with_fresh_approval(self):
        source = self.source("Long.txt", ("x" * 100 + "\n").encode() * 300)
        self.model.invoke.side_effect = [
            decision("read", files=[{"id": source["id"], "start": 1, "end": 100}]),
            decision("read", findings="An opening observation [[E1|line 1]].", files=[{"id": source["id"]}]),
            decision("answer", "The next excerpt adds detail. [[E1|line 1]] [[E2|line 1]]"),
        ]
        first = self.turn("chat:send", "Read the first 100 lines of Long.txt.")
        first_end = int(first["proposal"]["files"][0]["location"].split("–")[-1])
        self.assertLess(first_end, 300)
        second = self.turn("chat:inspect", token=first["token"])
        self.assertTrue(second["proposal"]["files"][0]["location"].startswith(f"lines {first_end + 1}–"))
        result = self.turn("chat:inspect", token=second["token"])
        self.assertIn(f"(Long.txt, lines {first_end + 1}–", result["conversation"]["messages"][-1]["text"])
        blocks = self.model.invoke.call_args.args[0][-1].content
        self.assertTrue(blocks[-1]["text"].startswith(f"line {first_end + 1}:"))

    def test_cancellation_before_or_after_read_preserves_the_right_state(self):
        first = self.source("Start.txt", b"start")
        second = self.source("Later.txt", b"later")
        pending = self.turn("chat:send", "Check @Start.txt", [first["id"]])
        result = self.turn("chat:cancel", token=pending["token"])
        self.assertTrue(result["keepDraft"])
        self.assertEqual(result["conversation"]["messages"], [])
        self.model.invoke.assert_not_called()

        self.model.invoke.return_value = decision(
            "read", findings="The start was recorded. [[E1|line 1]]", files=[{"id": second["id"]}],
        )
        pending = self.turn("chat:send", "Check @Start.txt", [first["id"]])
        pending = self.turn("chat:inspect", token=pending["token"])
        saved = self.turn("chat:cancel", token=pending["token"])["conversation"]
        self.assertEqual(self.model.invoke.call_count, 1)
        self.assertIn("(Start.txt, line 1)", saved["messages"][-1]["text"])
        self.assertIn("Stopped before sending", saved["messages"][-1]["text"])
        self.assertNotIn("Later.txt", saved["messages"][-1]["text"])

    def test_work_budget_returns_cited_partial_result(self):
        first = self.source("First.txt", b"first")
        second = self.source("Second.txt", b"second")
        self.model.invoke.return_value = decision(
            "read", findings="Found a fact. [[E1|line 1]]", files=[{"id": second["id"]}],
        )
        with patch.object(chat, "MAX_CALLS", 1):
            pending = self.turn("chat:send", "Read @First.txt", [first["id"]])
            result = self.turn("chat:inspect", token=pending["token"])
        self.assertIn("reading budget", result["conversation"]["messages"][-1]["text"])
        self.assertIn("(First.txt, line 1)", result["conversation"]["messages"][-1]["text"])
        self.assertEqual(self.model.invoke.call_count, 1)

    def test_large_batch_reaches_provider_and_rejection_keeps_draft(self):
        source = self.source("Long.txt", ("sample data " * 100 + "\n").encode() * 400)
        self.model.invoke.side_effect = ValueError("context_length_exceeded")
        first = self.turn("chat:send", "Read @Long.txt", [source["id"]])
        self.assertEqual(first["proposal"]["files"][0]["location"], "lines 1–400")
        self.model.invoke.assert_not_called()
        with self.assertRaisesRegex(chat.ChatError, "too large for the selected model"):
            self.turn("chat:inspect", token=first["token"])
        payload = self.model.invoke.call_args.args[0][-1].content[-1]["text"]
        self.assertIn("line 400:", payload)
        self.assertGreater(len(payload), 160_000)
        self.assertEqual(self.model.invoke.call_count, 1)
        self.assertEqual(self.turn("chat:load")["conversation"]["messages"], [])

    def test_provider_size_rejection_keeps_earlier_citations(self):
        first = self.source("Start.txt", b"start")
        second = self.source("Later.txt", b"later")
        self.model.invoke.side_effect = [
            decision("read", findings="The start was recorded. [[E1|line 1]]", files=[{"id": second["id"]}]),
            ValueError("input token count exceeds the maximum"),
        ]
        pending = self.turn("chat:send", "Check @Start.txt", [first["id"]])
        pending = self.turn("chat:inspect", token=pending["token"])
        result = self.turn("chat:inspect", token=pending["token"])
        text = result["conversation"]["messages"][-1]["text"]
        self.assertIn("(Start.txt, line 1)", text)
        self.assertIn("too large for the selected model", text)
        self.assertNotIn("(Later.txt", text)
        self.assertEqual(self.turn("chat:load"), result)
        self.assertEqual(self.model.invoke.call_count, 2)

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

        model = ChatOpenAI(model="gpt-4o", api_key="testing", use_responses_api=True)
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
