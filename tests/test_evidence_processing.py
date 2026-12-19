import io
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

from PIL import Image
from pypdf import PdfWriter

from opendetective.chat_sources import ChatError
from opendetective.evidence_processing import EvidenceTextSplitter, estimated_tokens, prepare_evidence
from opendetective.processing_workflow import stage_workflow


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

    def test_pdf_media_pages_preserve_page_numbers(self):
        writer = PdfWriter()
        writer.add_blank_page(width=100, height=100)
        writer.add_blank_page(width=100, height=100)
        data = io.BytesIO()
        writer.write(data)
        source = self.source("pdf", data.getvalue())
        chunks = prepare_evidence(self.directory, source, "small")
        self.assertEqual([(chunk["kind"], chunk["start"]) for chunk in chunks], [("media", 1), ("media", 2)])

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

    def test_completed_preparation_checkpoint_is_reused(self):
        source = self.source("txt", b"A synthetic note.")
        request = {"method": "processing:prepare", "source": source, "evidenceId": source["id"], "embeddingModel": "small"}
        result = stage_workflow(self.directory, request, self.directory / ".env")
        with patch("opendetective.processing_workflow.prepare_evidence", side_effect=AssertionError("already prepared")):
            self.assertEqual(stage_workflow(self.directory, request, self.directory / ".env"), result)
