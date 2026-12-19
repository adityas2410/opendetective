import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch
from uuid import uuid4

from langchain_core.messages import AIMessage

from opendetective.chat_sources import ChatError
from opendetective.csv_agent import csv_tool_loop
from opendetective.csv_query import run_csv_query
from opendetective.csv_sandbox import run_csv_analysis


class CsvQueryTests(unittest.TestCase):
    def setUp(self):
        self.folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.first = self.source('transactions.csv', 'Account,Amount\n001,12\n001,8\n002,3\n')
        self.second = self.source('accounts.csv', 'Account,Owner\n001,Alice\n002,Bob\n')
        self.sources = [self.first, self.second]

    def source(self, name, text):
        source = {'id': str(uuid4()), 'name': name, 'format': 'csv'}
        (self.folder / source['id']).write_bytes(text.encode())
        return source

    def test_join_aggregates_complete_datasets_and_preserves_identifiers(self):
        result = run_csv_query(self.folder, self.sources, "SELECT Owner, SUM(TRY_CAST(Amount AS INTEGER)) AS total "
                               "FROM file_1 JOIN file_2 USING (Account) GROUP BY Owner ORDER BY Owner")
        self.assertEqual(result['value']['rows'], [['Alice', 20], ['Bob', 3]])
        self.assertEqual({ref['id'] for ref in result['references']}, {item['id'] for item in self.sources})
        result = run_csv_query(self.folder, self.sources, "SELECT __source_id__, __source_row__, Account FROM file_1 WHERE Account='002'")
        self.assertEqual(result['value']['rows'][0][2], '002')
        self.assertEqual(result['references'], [{'id': self.first['id'], 'start': 4, 'end': 4}])

    def test_restricts_external_and_mutating_sql(self):
        for sql in ("SELECT * FROM read_csv('secret.csv')", "SELECT * FROM file_3", "DROP VIEW file_1",
                    "SELECT * FROM file_1; SELECT * FROM file_2", "SELECT getenv('SECRET') FROM file_1",
                    "SELECT * FROM file_1 WHERE EXISTS (SELECT * FROM duckdb_tables())",
                    "SELECT query('SELECT 1') FROM file_1"):
            with self.subTest(sql=sql), self.assertRaises(ChatError):
                run_csv_query(self.folder, self.sources, sql)

    def test_pandas_query_payload_bypasses_raw_file_transfer(self):
        query = "SELECT __source_id__, __source_row__, Amount FROM file_1 WHERE Account='001'"
        output = {'value': 20, 'references': [{'id': self.first['id'], 'start': 2, 'end': 3}]}
        with patch('opendetective.csv_sandbox.MAX_INPUT', 1), patch('opendetective.csv_sandbox.execute_sandbox', return_value=output) as execute:
            result = run_csv_analysis(self.folder, self.sources, 'result = {}', query)
        payload = execute.call_args.args[0]
        self.assertEqual(payload['files'], [])
        self.assertEqual([row[2] for row in payload['dataset']['rows']], ['12', '8'])
        self.assertEqual(result['engine'], 'pandas')
        self.assertIn('SELECT', result['query'])

    def test_agent_selects_and_combines_tools(self):
        model = Mock()
        query = 'SELECT SUM(TRY_CAST(Amount AS INTEGER)) AS total FROM file_1'
        replies = iter([
            AIMessage(content='', tool_calls=[{'name': 'query_csv', 'args': {'sql': query}, 'id': 'query'}]),
            AIMessage(content='', tool_calls=[{'name': 'analyze_csv', 'args': {'code': 'result = {}', 'query': query}, 'id': 'pandas'}]),
            AIMessage(content='The total is 23.'),
        ])
        output = {'value': 23, 'references': [{'id': self.first['id'], 'start': 2, 'end': 4}]}
        with patch('opendetective.csv_sandbox.execute_sandbox', return_value=output):
            final, results, _ = csv_tool_loop(model, [], self.folder, self.sources, lambda *_: next(replies), require_computation=True)
        self.assertEqual([result['engine'] for result in results], ['duckdb', 'pandas'])
        self.assertEqual(results[0]['value']['rows'], [[23]])
        self.assertEqual(final.text, 'The total is 23.')
