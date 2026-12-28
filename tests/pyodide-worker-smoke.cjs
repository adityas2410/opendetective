const { app } = require('electron');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { mkdtempSync, mkdirSync, writeFileSync } = require('node:fs');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { startPythonWorker } = require('../dist/main/python-worker.cjs');
const { DatabaseSync } = require('node:sqlite');
const { createProcessingStore } = require('../dist/main/processing-store.cjs');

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
let embeddingCalls = 0;
let graphCalls = 0;
const server = createServer((req, res) => {
  let body = '';
  req.on('data', chunk => body += chunk);
  req.on('end', () => {
    const request = JSON.parse(body);
    if (req.url.endsWith('/embeddings')) {
      embeddingCalls++;
      const inputs = Array.isArray(request.input) ? request.input : [request.input];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({object:'list',model:request.model,data:inputs.map((_,index)=>({object:'embedding',index,embedding:[1,0.2,0.1]})),usage:{prompt_tokens:10,total_tokens:10}}));
    }
    const responses = req.url.endsWith('/responses');
    const contents = responses ? request.input.map(item => item.output ?? item.content) : request.messages.map(message => message.content);
    if (JSON.stringify(request).includes('Construct or update the case knowledge graph')) {
      graphCalls++;
      const text = contents.flatMap(content => Array.isArray(content) ? content.map(part => part.text) : [content])
        .find(content => typeof content === 'string' && content.includes('"newFindings"'));
      const context = JSON.parse(text);
      const result = {nodes:context.newFindings.map((finding,index)=>({id:`new:observation${index}`,kind:'observation',label:finding.text,findingIds:[finding.id]})),relationships:[],merges:[]};
      res.writeHead(200,{'Content-Type':'application/json'});
      return res.end(JSON.stringify({id:'resp_graph',object:'response',created_at:1,model:request.model,status:'completed',output:[{type:'message',id:'msg_graph',role:'assistant',status:'completed',content:[{type:'output_text',text:JSON.stringify(result),annotations:[]}]}],error:null,incomplete_details:null,usage:{input_tokens:10,output_tokens:10,total_tokens:20}}));
    }
    const queried = contents.some(content => typeof content === 'string' && content.includes('"rows": [[20]]'));
    const calculated = contents.some(content => typeof content === 'string' && content.includes('"value": 20'));
    receivedQuery ||= queried;
    receivedCalculation ||= calculated;
    const background = request.model === 'gpt-4o-mini';
    const finished = calculated || (background && queried);
    const result = background ? { summary: 'The inventory totals 20.', findings: [{ kind: 'observation', text: 'Total is 20', citations: [{ start: 2, end: 3 }] }] }
      : 'The total is 20 [[E1|rows 2–3]].';
    const method = queried ? { name: 'analyze_csv', arguments: JSON.stringify({ code, query: intermediate }) }
      : { name: 'query_csv', arguments: JSON.stringify({ sql: query }) };
    const message = finished ? { role: 'assistant', content: background ? JSON.stringify(result) : result }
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
  const database = new DatabaseSync(join(profile, 'opendetective.sqlite'));
  database.exec(`CREATE TABLE cases(id TEXT PRIMARY KEY,embeddingModel TEXT); CREATE TABLE evidence(id TEXT PRIMARY KEY,caseId TEXT,name TEXT,format TEXT);
    CREATE TABLE pending_evidence_removals(id TEXT PRIMARY KEY); CREATE TABLE pending_case_deletions(caseId TEXT PRIMARY KEY);`);
  database.prepare("INSERT INTO cases VALUES (?, 'text-embedding-3-small')").run(caseId);
  database.prepare('INSERT INTO evidence VALUES (?,?,?,?)').run(source.id,caseId,source.name,source.format);
  const store = createProcessingStore(database);
  store.enqueue(caseId,source.id,'batch',{provider:'openai',model:'gpt-4o-mini',description:'Check inventory total'});
  const realNeo4j = Boolean(process.env.OPENDETECTIVE_TEST_NEO4J);
  const graphDatabase = realNeo4j ? {uri:'bolt://127.0.0.1:7687',database:'neo4j',username:'neo4j',password:'change-me'} : undefined;
  try {
    const response = await worker('chat:send', { caseId, chatId: caseId, provider: 'custom', model: 'test-model',
      custom: { url: endpoint, model: 'test-model' },
      message: 'Total @inventory.csv', mentions: [source.id], catalog: [source], csvTools: true, turnId: randomUUID() }, 120_000, progress => {
        if (progress.stage === 'review') worker.review(progress.token, true);
      });
    assert(receivedCalculation, JSON.stringify(response));
    assert(receivedQuery);
    assert.match(response.messages.at(-1).text, /20/);
    assert.equal(response.messages.at(-1).citations[0].id, source.id);
    store.claim();
    assert.equal((await worker('processing:run',{caseId,evidenceId:source.id,preparationVersion:2})).status,'awaiting approval');
    assert.equal(embeddingCalls,0);
    store.approve(caseId,'batch',[source.id]); store.claim();
    const request = worker('processing:run',{caseId,evidenceId:source.id,preparationVersion:2,apiKey:'synthetic-local-test',graphDatabase},120_000);
    if (realNeo4j) {
      assert.equal((await request).status,'complete');
      assert.equal(graphCalls,1);
      const result = await worker('graph:load',{caseId});
      assert.equal(result.graph.revision,1);
      assert(result.graph.nodes.some(node=>node.label==='Total is 20'));
    } else await assert.rejects(request,/Set up a graph database/);
    assert(embeddingCalls>0);
    const [saved] = store.details(caseId,source.id);
    assert.equal(saved.computations[0].engine, 'duckdb');
    assert.deepEqual(saved.computations[0].value.rows, [[20]]);
    assert.equal(saved.findings[0].citations[0].id, source.id);
    const page = await worker('csv:page', { caseId, evidenceId: source.id, page: 0 });
    assert.deepEqual(page.header, ['Amount']);
    assert.equal(page.total, 2);
    assert.deepEqual(page.rows, [['12'], ['8']]);
    console.log(`PASS: real DuckDB and Pyodide workers, LangGraph background processing, embeddings, ${realNeo4j ? 'real graph publication' : 'saved analysis before indexing'}, citations and CSV preview`);
  } finally {
    if (realNeo4j) {
      database.prepare('INSERT OR REPLACE INTO graph_cleanup VALUES (?,1,NULL)').run(caseId);
      await worker('graph:cleanup',{caseId,graphDatabase}).catch(()=>undefined);
    }
    database.close();
    worker.stop();
    await worker.closed;
    server.close();
  }
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
