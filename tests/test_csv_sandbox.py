import os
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
        self.project = Path(__file__).resolve().parents[1]

    def result(self):
        return {"value": {"total": 20}, "references": [{"id": self.source["id"], "start": 2, "end": 3}]}

    def test_only_selected_file_is_mounted_and_references_are_validated(self):
        with (patch("opendetective.csv_sandbox.docker_command", return_value=["docker"]),
              patch("opendetective.csv_sandbox.ensure_image"),
              patch("opendetective.csv_sandbox.run_container", return_value=self.result()) as run):
            result = run_csv_analysis(self.folder, [self.source], "result = {}", self.project)
            self.assertEqual(result["value"]["total"], 20)
            mounts = run.call_args.args[1]
            self.assertEqual(len(mounts), 2)
            self.assertIn("readonly", mounts[1])
            self.assertIn(self.source["id"], mounts[1])
            run.return_value = {"value": 20, "references": [{"id": self.source["name"], "start": 2, "end": 3}]}
            self.assertEqual(run_csv_analysis(self.folder, [self.source], "result = {}", self.project)["references"][0]["id"], self.source["id"])
            run.return_value = {"value": 20, "references": [{"id": self.source["id"], "start": 2, "end": 5}]}
            with self.assertRaisesRegex(ChatError, "outside"):
                run_csv_analysis(self.folder, [self.source], "result = {}", self.project)

    def test_model_tool_calls_return_bounded_computation(self):
        model = Mock()
        replies = iter([AIMessage(content="", tool_calls=[{"name": "analyze_csv", "args": {"code": "result = {}"}, "id": "tool1"}]),
                        AIMessage(content='{"summary":"Computed total","findings":[]}')])
        with patch("opendetective.csv_agent.run_csv_analysis", return_value={"id": "calc", "code": "result = {}", **self.result()}) as run:
            final, results, calls = csv_tool_loop(model, [], self.folder, [self.source], self.project,
                lambda bound, messages: next(replies), require_computation=True)
        self.assertEqual(calls, 2)
        self.assertIn("Computed total", final.text)
        self.assertEqual(results[0]["id"], "calc")
        run.assert_called_once()

    @unittest.skipUnless(os.environ.get("OPENDETECTIVE_TEST_DOCKER") == "1", "requires local Docker engine")
    def test_container_computes_with_read_only_evidence_and_no_network(self):
        code = f"""
import socket
import os
write_blocked = False
try:
    with open('/evidence/0.csv', 'a') as stream:
        stream.write('invalid')
except OSError:
    write_blocked = True
selected = df[df['Group'] == 'A']
result = {{'value': {{'total': int(pd.to_numeric(selected['Amount']).sum()),
                    'write_blocked': write_blocked, 'interfaces': [name for _, name in socket.if_nameindex()],
                    'other_file_exists': os.path.exists('/evidence/1.csv')}},
          'references': [{{'id': '{self.source['id']}', 'start': selected['__source_row__'].min(),
                           'end': selected['__source_row__'].max()}}]}}
"""
        result = run_csv_analysis(self.folder, [self.source], code, self.project)
        self.assertEqual(result["value"], {"total": 20, "write_blocked": True, "interfaces": ["lo"], "other_file_exists": False})
        self.assertEqual((self.folder / self.source["id"]).read_text(), "Amount,Group\n12,A\n8,A\n3,B\n")
