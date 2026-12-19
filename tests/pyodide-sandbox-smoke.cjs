const { app } = require('electron');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { runCsvSandbox } = require('../dist/main/csv-sandbox.cjs');
app.on('window-all-closed', () => {});

const id = randomUUID();
const files = [{ id, data: Buffer.from('Amount,Group\n12,A\n8,A\n3,B\n').toString('base64') }];
const run = (code, signal = new AbortController().signal, timeout) => runCsvSandbox({ files, code }, signal, timeout);
app.whenReady().then(async () => {
  const result = await run(`
import os
selected = df[df['Group'] == 'A']
result = {'value': {'total': int(pd.to_numeric(selected['Amount']).sum()), 'other_file': os.path.exists('/evidence/1.csv')}, 'references': [{'id': '${id}', 'start': int(selected['__source_row__'].min()), 'end': int(selected['__source_row__'].max())}]}
`);
  assert.deepEqual(result, { value: { total: 20, other_file: false }, references: [{ id, start: 2, end: 3 }] });
  await assert.rejects(run('while True: pass', new AbortController().signal, 2500), /time limit/);
  console.log('PASS: real Pyodide pandas calculation and time-limit termination');
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
