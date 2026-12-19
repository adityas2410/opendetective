import json
import tempfile
import unittest
from pathlib import Path
from uuid import uuid4

from opendetective.csv_store import csv_page, ensure_csv_store


class CsvStoreTests(unittest.TestCase):
    def test_source_records_and_pagination_survive_reopen(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / str(uuid4())
            original = 'ID,Note,ID\n0001,"first\nline",0002\n' + '0003,normal,0004\n' * 150 + '0005,last,0006,extra\n'
            path.write_bytes(original.encode('utf-8'))
            store = ensure_csv_store(path)
            self.assertEqual(store.columns, ['ID', 'Note', 'ID_2', 'extra_column_4'])
            self.assertEqual(store.total, 153)
            self.assertEqual(json.loads(store.profile)['irregularRecords'], 1)
            self.assertEqual(csv_page(path, 0)['rows'][1], ['0001', 'first\nline', '0002'])
            self.assertEqual(csv_page(path, 1)['rows'][-1], ['0005', 'last', '0006', 'extra'])
            self.assertEqual(ensure_csv_store(path), store)
            self.assertEqual(path.read_bytes(), original.encode('utf-8'))
