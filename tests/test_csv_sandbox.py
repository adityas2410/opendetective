import base64
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch
from uuid import uuid4

from langchain_core.messages import AIMessage

from opendetective.chat_sources import ChatError
from opendetective.csv_agent import csv_tool_loop
from opendetective.csv_sandbox import run_csv_analysis


class CsvSandboxTests(unittest.TestCase):
    def setUp(self):
        self.folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.source = {"id": str(uuid4()), "name": "transactions.csv", "format": "csv"}
        (self.folder / self.source["id"]).write_text("Amount,Group\n12,A\n8,A\n3,B\n", encoding="utf-8")

    def result(self):
        return {"value": {"total": 20}, "references": [{"id": self.source["id"], "start": 2, "end": 3}]}

    def test_only_selected_file_is_sent_and_references_are_validated(self):
        (self.folder / str(uuid4())).write_text("Unrelated file", encoding="utf-8")
        with patch("opendetective.csv_sandbox.execute_sandbox", return_value=self.result()) as run:
            result = run_csv_analysis(self.folder, [self.source], "result = {}")
            self.assertEqual(result["value"]["total"], 20)
            files = run.call_args.args[0]["files"]
            self.assertEqual(len(files), 1)
            self.assertEqual(files[0]["id"], self.source["id"])
            self.assertEqual(base64.b64decode(files[0]["data"]), (self.folder / self.source["id"]).read_bytes())
            run.return_value = {"value": 20, "references": [{"id": self.source["name"], "start": 2, "end": 3}]}
            self.assertEqual(run_csv_analysis(self.folder, [self.source], "result = {}")["references"][0]["id"], self.source["id"])
            run.return_value = {"value": 20, "references": [{"id": self.source["id"], "start": 2, "end": 5}]}
            with self.assertRaisesRegex(ChatError, "outside"):
                run_csv_analysis(self.folder, [self.source], "result = {}")

    def test_model_tool_calls_return_bounded_computation(self):
        model = Mock()
        replies = iter([AIMessage(content="", tool_calls=[{"name": "analyze_csv", "args": {"code": "result = {}"}, "id": "tool1"}]),
                        AIMessage(content='{"summary":"Computed total","findings":[]}')])
        with patch("opendetective.csv_agent.run_csv_analysis", return_value={"id": "calc", "code": "result = {}", **self.result()}) as run:
            final, results, calls = csv_tool_loop(model, [], self.folder, [self.source],
                lambda bound, messages: next(replies), require_computation=True)
        self.assertEqual(calls, 2)
        self.assertIn("Computed total", final.text)
        self.assertEqual(results[0]["id"], "calc")
        run.assert_called_once()

    def test_input_size_limit_and_missing_desktop(self):
        with patch("opendetective.csv_sandbox.MAX_INPUT", 4):
            with self.assertRaisesRegex(ChatError, "32 MiB"):
                run_csv_analysis(self.folder, [self.source], "result = {}")
        with self.assertRaisesRegex(ChatError, "desktop sandbox"):
            run_csv_analysis(self.folder, [self.source], "result = {}")
