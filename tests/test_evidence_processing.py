import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch
from uuid import uuid4

from PIL import Image
from pypdf import PdfWriter
from pypdf.generic import DecodedStreamObject, NameObject
from langchain_core.messages import AIMessage
from langchain_google_genai.chat_models import GoogleAPIError
from openai import APITimeoutError
from httpx import Request

from opendetective.chat_sources import ChatError
from opendetective.evidence_processing import EvidenceTextSplitter, estimated_tokens, prepare_evidence, visually_significant
from opendetective.evidence_analysis import analyze_chunk, invoke_analysis
from opendetective.chat import MODEL_REQUEST_TIMEOUT, chat_model


class EvidencePreparationTests(unittest.TestCase):
    def setUp(self):
        self.directory = Path(self.enterContext(tempfile.TemporaryDirectory()))

    def source(self, format_, data):
        evidence = {"id": str(uuid4()), "name": f"sample.{format_}", "format": format_}
        (self.directory / evidence["id"]).write_bytes(data)
        return evidence

    def test_repeated_multilingual_text_keeps_offsets_and_bounded_overlap(self):
        text = ("Repeat the exact passage. नमस्ते\r\n" * 60) + "Last line."
        chunks = list(EvidenceTextSplitter("small", 60).split(text))
        self.assertGreater(len(chunks), 1)
        self.assertEqual(chunks[0][1], 0)
        self.assertEqual(chunks[-1][1] + len(chunks[-1][0]), len(text))
        for content, offset in chunks:
            self.assertEqual(text[offset:offset + len(content)], content)
            self.assertLessEqual(estimated_tokens(content), 61)
        source = self.source("txt", text.encode())
        saved = prepare_evidence(self.directory, source, "small", chunk_tokens=60)
        self.assertEqual(saved[-1]["end"], 61)
        self.assertEqual(saved, prepare_evidence(self.directory, source, "small", chunk_tokens=60))

    def test_csv_profile_preserves_multiline_record_count(self):
        source = self.source("csv", b'Name,Amount\n"Long\nname",42\nSecond,\n')
        chunks = prepare_evidence(self.directory, source, "small")
        self.assertEqual(len(chunks), 1)
        self.assertEqual(chunks[0]["kind"], "csv")
        self.assertEqual((chunks[0]["start"], chunks[0]["end"]), (1, 3))
        self.assertIn('"dataRecords": 2', chunks[0]["text"])
        self.assertNotIn("Long\nname", chunks[0]["text"])

    def test_csv_profile_is_one_analysis_even_above_text_chunk_budget(self):
        header = ','.join(f'column_{number}' for number in range(12))
        source = self.source("csv", (header + '\n' + ','.join(['123'] * 12) + '\n').encode())
        chunks = prepare_evidence(self.directory, source, "small", chunk_tokens=60)
        self.assertEqual(len(chunks), 1)
        self.assertGreater(estimated_tokens(chunks[0]["text"]), 60)
        self.assertEqual((chunks[0]["start"], chunks[0]["end"]), (1, 2))
        self.assertEqual(len(json.loads(chunks[0]["text"])["columns"]), 12)

    def test_pdf_media_pages_preserve_page_numbers(self):
        writer = PdfWriter()
        writer.add_blank_page(width=100, height=100)
        writer.add_blank_page(width=100, height=100)
        data = io.BytesIO()
        writer.write(data)
        source = self.source("pdf", data.getvalue())
        chunks = prepare_evidence(self.directory, source, "small")
        self.assertEqual([(chunk["kind"], chunk["start"]) for chunk in chunks], [("media", 1), ("media", 2)])

    def test_pdf_header_and_footer_rules_do_not_require_visual_analysis(self):
        for instructions in (b"54 43 m 558 43 l S", b"q 1 0 0 1 54 740 cm 0 0 m 504 0 l S Q"):
            with self.subTest(instructions=instructions):
                page = PdfWriter().add_blank_page(width=612, height=792)
                stream = DecodedStreamObject()
                stream.set_data(instructions)
                page[NameObject("/Contents")] = stream
                self.assertFalse(visually_significant(page, "A text document"))
                self.assertTrue(visually_significant(page, ""))

    def test_pdf_meaningful_graphics_still_require_visual_analysis(self):
        for instructions in (b"54 43 m 558 43 l S 100 300 m 100 500 l S",
                             b"100 200 50 60 re f", b"/Image1 Do", b"100 300 m 250 300 l S"):
            with self.subTest(instructions=instructions):
                page = PdfWriter().add_blank_page(width=612, height=792)
                stream = DecodedStreamObject()
                stream.set_data(instructions)
                page[NameObject("/Contents")] = stream
                self.assertTrue(visually_significant(page, "A text document"))

    def test_image_and_corrupted_file(self):
        data = io.BytesIO()
        Image.new("RGB", (4, 4), "red").save(data, format="PNG")
        source = self.source("png", data.getvalue())
        chunk = prepare_evidence(self.directory, source, "small")[0]
        self.assertEqual(chunk["kind"], "media")
        self.assertEqual(chunk["text"], "")
        bad = self.source("png", b"invalid")
        with self.assertRaisesRegex(ChatError, "Could not prepare"):
            prepare_evidence(self.directory, bad, "small")

    def test_analysis_validates_locations_and_retries_invalid_citations(self):
        source = self.source("txt", b"First line\nSecond line")
        chunk = prepare_evidence(self.directory, source, "small")[0]
        valid = {"summary": "A note", "findings": [{"kind": "observation", "text": "Second line", "citations": [{"start": 2, "end": 2}]}]}
        invalid = {"summary": "Bad", "findings": [{"kind": "observation", "text": "Bad", "citations": [{"start": 3, "end": 3}]}]}
        model = Mock()
        model.invoke.side_effect = [AIMessage(content=json.dumps(invalid)), AIMessage(content=json.dumps(valid))]
        request = {"source": source, "evidenceId": source["id"], "chunk": chunk,
                   "provider": "gemini", "model": "gemini-small", "description": "Check the note", "apiKey": "synthetic-secret"}
        with patch("opendetective.evidence_analysis.chat_model", return_value=model):
            result = analyze_chunk(self.directory, request, self.directory / ".env")
            self.assertEqual(result["findings"][0]["citations"][0]["location"], "line 2")
            self.assertEqual(model.invoke.call_count, 2)

    def test_pdf_correction_uses_exact_page_and_logs_invalid_bounds(self):
        writer = PdfWriter()
        writer.add_blank_page(width=100, height=100)
        writer.add_blank_page(width=100, height=100)
        data = io.BytesIO()
        writer.write(data)
        source = self.source("pdf", data.getvalue())
        chunk = prepare_evidence(self.directory, source, "small")[1]
        def reply(start, end):
            return AIMessage(content=json.dumps({"summary": "Page note", "findings": [{"kind": "observation", "text": "Blank page", "citations": [{"start": start, "end": end}]}]}))
        model = Mock()
        model.invoke.side_effect = [reply(1, 1), reply(2, 2)]
        events = []
        request = {"source": source, "chunk": chunk, "provider": "openai", "model": "gpt-4.1-mini", "description": "Review page", "apiKey": "synthetic",
                   "diagnostic": lambda event, **details: events.append((event, details))}
        with patch("opendetective.evidence_analysis.chat_model", return_value=model):
            result = analyze_chunk(self.directory, request, self.directory / ".env")
        self.assertEqual(result["findings"][0]["citations"][0]["location"], "page 2")
        self.assertIn('"start":2,"end":2', model.invoke.call_args_list[0].args[0][0].content)
        invalid = next(details for event, details in events if event == "analysis.validation_failed")
        self.assertEqual(invalid["expected"], [2, 2]); self.assertEqual(invalid["actual"], [1, 1])
        self.assertEqual([event for event, _ in events].count("model.completed"), 2)

    def test_timeout_is_distinct_and_diagnostics_exclude_request_contents(self):
        self.assertGreaterEqual(MODEL_REQUEST_TIMEOUT, 60)
        self.assertEqual(chat_model("openai", "gpt-4.1-mini", "synthetic").request_timeout, MODEL_REQUEST_TIMEOUT)
        model = Mock()
        model.invoke.side_effect = APITimeoutError(request=Request("POST", "https://example.invalid/private-payload"))
        events = []
        with self.assertRaisesRegex(ChatError, "timed out"):
            invoke_analysis(model, [], "openai", True, lambda event, **details: events.append((event, details)), "gpt-4.1-mini")
        self.assertEqual([event for event, _ in events], ["model.request", "model.failed"])
        self.assertEqual(events[1][1]["category"], "timeout")
        self.assertIn("APITimeoutError", events[1][1]["exceptionTypes"])
        self.assertNotIn("private-payload", json.dumps(events))

    def test_invalid_finding_field_is_identified_without_recording_its_content(self):
        source = self.source("txt", b"First line")
        chunk = prepare_evidence(self.directory, source, "small")[0]
        finding = {"kind": "observation", "text": ["private evidence text"], "citations": [{"start": 1, "end": 1}]}
        model = Mock()
        model.invoke.return_value = AIMessage(content=json.dumps({"summary": "Note", "findings": [finding]}))
        events = []
        request = {"source": source, "chunk": chunk, "provider": "openai", "model": "gpt-4.1-mini", "description": "Check", "apiKey": "synthetic",
                   "diagnostic": lambda event, **details: events.append((event, details))}
        with patch("opendetective.evidence_analysis.chat_model", return_value=model):
            with self.assertRaisesRegex(ChatError, r"findings\[0\]\.text.*received list"):
                analyze_chunk(self.directory, request, self.directory / ".env")
        failures = [details for event, details in events if event == "analysis.validation_failed"]
        self.assertEqual(failures[0]["field"], "findings[0].text")
        self.assertEqual(failures[0]["category"], "validation")
        self.assertNotIn("private evidence text", json.dumps(events))

    def test_media_analysis_sends_original_image_and_persists_description(self):
        data = io.BytesIO()
        Image.new("RGB", (4, 4), "red").save(data, format="PNG")
        source = self.source("png", data.getvalue())
        chunk = prepare_evidence(self.directory, source, "small")[0]
        reply = {"summary": "A red square", "findings": []}
        model = Mock()
        model.invoke.return_value = AIMessage(content=json.dumps(reply))
        request = {"source": source, "chunk": chunk, "provider": "gemini", "model": "gemini-small",
                   "description": "Inspect the sample", "apiKey": "synthetic"}
        with patch("opendetective.evidence_analysis.chat_model", return_value=model):
            result = analyze_chunk(self.directory, request, self.directory / ".env")
        self.assertEqual(result["searchText"], "A red square")
        self.assertEqual(model.invoke.call_args.args[0][-1].content[-1]["type"], "image")

    def test_unsupported_features_tell_investigator_to_change_model_and_retry(self):
        image = io.BytesIO()
        Image.new("RGB", (4, 4), "red").save(image, format="PNG")
        pdf = io.BytesIO()
        writer = PdfWriter()
        writer.add_blank_page(width=100, height=100)
        writer.write(pdf)
        for format_, data, provider_message, expected in (
            ("png", image.getvalue(), "This model does not support image inputs", "supports images or PDFs"),
            ("pdf", pdf.getvalue(), "PDF input is not supported", "supports images or PDFs"),
            ("csv", b"Amount\n12\n8\n", "This model does not support tool calling", "supports tool calling"),
        ):
            with self.subTest(format=format_):
                source = self.source(format_, data)
                chunk = prepare_evidence(self.directory, source, "small")[0]
                model = Mock()
                model.bind_tools.return_value = model
                model.invoke.side_effect = GoogleAPIError(code=400, response_json={"error": {"message": provider_message, "status": "INVALID_ARGUMENT"}})
                request = {"source": source, "chunk": chunk, "provider": "gemini", "model": "gemini-small",
                           "description": "Check the evidence", "apiKey": "synthetic"}
                with patch("opendetective.evidence_analysis.chat_model", return_value=model):
                    with self.assertRaisesRegex(ChatError, f"Change to a model that {expected}.*retry"):
                        analyze_chunk(self.directory, request, self.directory / ".env")

    def test_csv_quota_and_missing_tool_calls_produce_distinct_errors(self):
        source = self.source("csv", b"Amount\n12\n8\n")
        chunk = prepare_evidence(self.directory, source, "small")[0]
        request = {"source": source, "chunk": chunk, "provider": "gemini", "model": "gemini-small",
                   "description": "Check the total", "apiKey": "synthetic"}
        model = Mock()
        model.bind_tools.return_value = model
        model.invoke.side_effect = GoogleAPIError(code=429, response_json={"error": {"message": "Quota exceeded", "status": "RESOURCE_EXHAUSTED"}})
        with patch("opendetective.evidence_analysis.chat_model", return_value=model):
            with self.assertRaisesRegex(ChatError, "rate limit or insufficient quota"):
                analyze_chunk(self.directory, request, self.directory / ".env")
            model.invoke.side_effect = None
            model.invoke.return_value = AIMessage(content='{"summary":"No tool used","findings":[]}')
            with self.assertRaisesRegex(ChatError, "did not call the tools.*Change to a model.*retry"):
                analyze_chunk(self.directory, request, self.directory / ".env")

    def test_csv_invalid_tool_request_does_not_blame_model_support(self):
        source = self.source("csv", b"Amount\n12\n8\n")
        chunk = prepare_evidence(self.directory, source, "small")[0]
        request = {"source": source, "chunk": chunk, "provider": "gemini", "model": "gemini-small",
                   "description": "Check the total", "apiKey": "synthetic"}
        model = Mock()
        model.bind_tools.return_value = model
        model.invoke.side_effect = GoogleAPIError(code=400, response_json={"error": {"message": "Invalid schema for function analyze_csv: private payload", "status": "INVALID_ARGUMENT"}})
        with patch("opendetective.evidence_analysis.chat_model", return_value=model):
            with self.assertRaisesRegex(ChatError, "rejected the CSV calculation tool definition") as caught:
                analyze_chunk(self.directory, request, self.directory / ".env")
        self.assertNotIn("private payload", str(caught.exception))
        self.assertNotIn("Change to a model", str(caught.exception))
