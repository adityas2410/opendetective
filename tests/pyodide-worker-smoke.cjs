const { app } = require('electron');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { mkdtempSync, mkdirSync, writeFileSync } = require('node:fs');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { startPythonWorker } = require('../dist/main/python-worker.cjs');

app.on('window-all-closed', () => {});
const caseId = randomUUID();
const source = { id: randomUUID(), name: 'inventory.csv', format: 'csv' };
const profile = mkdtempSync(join(tmpdir(), 'opendetective-pyodide-worker-'));
app.setPath('userData', profile);
const folder = join(profile, 'evidence', caseId);
mkdirSync(folder, { recursive: true });
writeFileSync(join(folder, source.id), 'Amount\n12\n8\n');
const code = "result = {'value': int(pd.to_numeric(df['Amount']).sum()), 'references': source_references}";
const query = 'SELECT SUM(TRY_CAST(Amount AS INTEGER)) AS total FROM file_1';
const intermediate = 'SELECT __source_id__, __source_row__, Amount FROM file_1';
let receivedCalculation = false;
let receivedQuery = false;
const server = createServer((req, res) => {
  let body = '';
  req.on('data', chunk => body += chunk);
  req.on('end', () => {
    const request = JSON.parse(body);
    const responses = req.url.endsWith('/responses');
    const contents = responses ? request.input.map(item => item.output ?? item.content) : request.messages.map(message => message.content);
    const queried = contents.some(content => typeof content === 'string' && content.includes('"rows": [[20]]'));
    const calculated = contents.some(content => typeof content === 'string' && content.includes('"value": 20'));
    receivedQuery ||= queried;
    receivedCalculation ||= calculated;
    const background = request.model === 'gpt-4o-mini';
    const finished = calculated || (background && queried);
    const result = background ? { summary: 'The inventory totals 20.', findings: [{ kind: 'observation', text: 'Total is 20', citations: [{ start: 2, end: 3 }] }] }
      : { action: 'answer', text: 'The total is 20 [[E1|rows 2–3]].' };
    const method = queried ? { name: 'analyze_csv', arguments: JSON.stringify({ code, query: intermediate }) }
      : { name: 'query_csv', arguments: JSON.stringify({ sql: query }) };
    const message = finished ? { role: 'assistant', content: JSON.stringify(result) }
      : { role: 'assistant', content: null, tool_calls: [{ id: queried ? 'call2' : 'call1', type: 'function', function: method }] };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (responses) {
      assert.equal(request.store, false);
      if (queried) assert(request.input.some(item => item.type === 'reasoning' && item.encrypted_content === 'synthetic-reasoning'));
      const output = finished ? [{ type: 'message', id: 'msg_test', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: JSON.stringify(result), annotations: [] }] }]
        : [{ type: 'reasoning', id: 'rs_test', summary: [], encrypted_content: 'synthetic-reasoning' }, { type: 'function_call', id: 'fc_test', call_id: 'call1', name: method.name, arguments: method.arguments, status: 'completed' }];
      return res.end(JSON.stringify({ id: 'resp_test', object: 'response', created_at: 1, model: 'gpt-4o-mini', status: 'completed', output, error: null, incomplete_details: null, usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 } }));
    }
    res.end(JSON.stringify({ id: 'completion', object: 'chat.completion', created: 1, model: 'test-model', choices: [{ index: 0, message, finish_reason: finished ? 'stop' : 'tool_calls' }] }));
  });
});
app.whenReady().then(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${server.address().port}/v1`;
  // All model calls in this process use the fabricated loopback endpoint and token.
  process.env.OPENAI_BASE_URL = endpoint;
  process.env.OPENAI_API_BASE = endpoint;
  const worker = startPythonWorker(resolve(__dirname, '..'), profile);
  try {
    const response = await worker('chat:send', { caseId, chatId: caseId, provider: 'custom', model: 'test-model',
      custom: { url: endpoint, model: 'test-model' },
      message: 'Total @inventory.csv', mentions: [source.id], catalog: [source], csvTools: true, turnId: randomUUID() }, 120_000);
    assert(receivedCalculation, JSON.stringify(response));
    assert(receivedQuery);
    assert.match(response.messages.at(-1).text, /20/);
    assert.equal(response.messages.at(-1).citations[0].id, source.id);
    const [chunk] = await worker('processing:prepare', { caseId, evidenceId: source.id, source, embeddingModel: 'test-embedding' });
    const analysis = await worker('processing:analyze', { caseId, evidenceId: source.id, source, chunk,
      provider: 'openai', model: 'gpt-4o-mini', apiKey: 'synthetic-local-test', description: 'Check inventory total' }, 120_000);
    assert.equal(analysis.computations[0].engine, 'duckdb');
    assert.deepEqual(analysis.computations[0].value.rows, [[20]]);
    assert.equal(analysis.findings[0].citations[0].id, source.id);
    const page = await worker('csv:page', { caseId, evidenceId: source.id, page: 0 });
    assert.deepEqual(page.header, ['Amount']);
    assert.equal(page.total, 2);
    assert.deepEqual(page.rows, [['12'], ['8']]);
    console.log('PASS: real DuckDB and Pyodide workers, LangGraph chat and background analysis, citations and CSV preview');
  } finally {
    worker.stop();
    await worker.closed;
    server.close();
  }
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
