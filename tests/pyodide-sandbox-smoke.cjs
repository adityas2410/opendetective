const { app } = require('electron');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { runCsvSandbox } = require('../dist/main/csv-sandbox.cjs');
app.setPath('userData', mkdtempSync(join(tmpdir(), 'opendetective-pyodide-')));
app.on('window-all-closed', () => {});

const id = randomUUID();
const files = [{ id, data: Buffer.from('Amount,Group\n12,A\n8,A\n3,B\n').toString('base64') }];
const run = (code, signal = new AbortController().signal, timeout) => runCsvSandbox({ files, code }, signal, timeout);
app.whenReady().then(async () => {
  const result = await run(`
import os, js
selected = df[df['Group'] == 'A']
result = {'value': {'total': int(pd.to_numeric(selected['Amount']).sum()), 'other_file': os.path.exists('/evidence/1.csv'), 'host': os.path.exists('C:/Windows'), 'fetch': hasattr(js, 'fetch'), 'electron': hasattr(js, 'require'), 'host_secret': 'OPENAI_API_KEY' in os.environ}, 'references': [{'id': '${id}', 'start': int(selected['__source_row__'].min()), 'end': int(selected['__source_row__'].max())}]}
`);
  assert.deepEqual(result, { value: { total: 20, other_file: false, host: false, fetch: false, electron: false, host_secret: false }, references: [{ id, start: 2, end: 3 }] });
  const second = randomUUID();
  const records = 150_000;
  const large = 'Amount,Group\n' + '2,A\n'.repeat(records);
  const joined = await runCsvSandbox({ files: [{ id, data: Buffer.from(large).toString('base64') },
    { id: second, data: Buffer.from('Group,Rate\nA,3\n').toString('base64') }], code: `
joined = tables['${id}'].merge(tables['${second}'], on='Group')
result = {'value': int((pd.to_numeric(joined['Amount']) * pd.to_numeric(joined['Rate'])).sum()), 'references': [{'id': '${id}', 'start': 2, 'end': ${records + 1}}, {'id': '${second}', 'start': 2, 'end': 2}]}
` }, new AbortController().signal);
  assert.equal(joined.value, records * 6);
  await assert.rejects(run('while True: pass', new AbortController().signal, 7000), /time limit/);
  const cancellation = new AbortController();
  setTimeout(() => cancellation.abort(), 400);
  await assert.rejects(run('while True: pass', cancellation.signal), /canceled/);
  await assert.rejects(run(`result = {'value': 'x'*33000, 'references': []}`), /output limit/);
  await assert.rejects(runCsvSandbox({ files, code: 'import numpy as np\na = np.ones(256*1024*1024, dtype=np.uint8)\nwhile True: pass' },
    new AbortController().signal, 15_000, 192 * 1024), /memory limit/);
  console.log('PASS: Pyodide pandas calculation, isolation, join of 150,000 records, timeout, cancellation, output and memory limits');
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
