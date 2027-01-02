const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const { createProcessingStore } = require('../dist/main/processing-store.cjs');
const { createDiagnosticsStore } = require('../dist/main/diagnostics-store.cjs');

function setup(t) {
  const database = new DatabaseSync(':memory:');
  t.after(() => database.close());
  database.exec(`CREATE TABLE cases (id TEXT PRIMARY KEY, embeddingModel TEXT);
    CREATE TABLE case_chats (id TEXT PRIMARY KEY, caseId TEXT, title TEXT, createdAt TEXT, deleting INTEGER DEFAULT 0);
    CREATE TABLE chat_graph_cards (chatId TEXT,turnId TEXT,state TEXT,payload TEXT,PRIMARY KEY(chatId,turnId));
    CREATE TABLE evidence (id TEXT PRIMARY KEY, caseId TEXT, name TEXT, format TEXT);
    CREATE TABLE pending_evidence_removals (id TEXT PRIMARY KEY);
    CREATE TABLE pending_case_deletions (caseId TEXT PRIMARY KEY);
    INSERT INTO cases VALUES ('one','embed'), ('two','embed');
    INSERT INTO evidence VALUES ('a','one','a.txt','txt'), ('b','two','b.txt','txt');`);
  return { database, store: createProcessingStore(database), configuration: { provider: 'gemini', model: 'small', description: 'Check the account.' } };
}

// The Python workflow owns stage writes. Simulate its committed preparation for the queue tests.
function prepared(database, id) {
  database.prepare(`INSERT INTO evidence_chunks(id,evidenceId,chunkIndex,kind,text,start,end) VALUES (?,?,0,'text','source',1,1)`).run(`${id}:0`, id);
  database.prepare(`UPDATE evidence_processing_jobs SET prepared=1,total=1,status='awaiting approval' WHERE id=?`).run(id);
}

test('app history combines existing file failures with global and case events', t => {
  const { database, store, configuration } = setup(t);
  database.exec("ALTER TABLE cases ADD COLUMN title TEXT DEFAULT 'Sample case'");
  store.enqueue('one','a','batch',configuration);
  store.claim();
  store.fail('a','quota');
  const diagnostics = createDiagnosticsStore(database);
  diagnostics.record('Docker', 'engine.failed');
  diagnostics.record('Chat', 'request.completed', { elapsedMs: 50 }, 'two');
  const all = { issuesOnly: false, component: '', search: '', day: '' };
  assert.equal(diagnostics.list(all).events.length, 3);
  assert.equal(diagnostics.list({ ...all, issuesOnly: true }).events.length, 2);
  assert.equal(diagnostics.list({ ...all, component: 'Chat' }).events[0].details.elapsedMs, 50);
  assert.equal(diagnostics.list({ ...all, search: 'A.TXT' }).events[0].caseTitle, 'Sample case');
  assert.equal(diagnostics.list({ ...all, day: '2000-01-01' }).events.length, 0);
  database.exec("DELETE FROM cases WHERE id='two'");
  assert.equal(diagnostics.list({ ...all, component: 'Chat' }).events.length, 0);
});

test('failed retries leave one issue per file and saved completion resolves earlier failures across restarts', t => {
  const { database, store, configuration } = setup(t);
  database.exec("ALTER TABLE cases ADD COLUMN title TEXT DEFAULT 'Iceberg'");
  store.enqueue('one','a','batch',configuration);
  store.claim();
  database.exec(`INSERT INTO processing_diagnostics(jobId,createdAt,stage,event,details)
    VALUES ('a','2026-12-24T01:00:00Z','analyzing','stage.failed','{}')`);
  store.fail('a','quota');
  const diagnostics = createDiagnosticsStore(database);
  const issues = { issuesOnly: true, component: '', search: '', day: '' };
  assert.deepEqual(diagnostics.list(issues).events.map(row => row.event), ['job.failed']);
  store.retry('one','a',configuration);
  assert.equal(diagnostics.list(issues).events.length, 0);
  store.claim();
  store.fail('a','timeout');
  assert.equal(diagnostics.list(issues).events.length, 1);
  database.exec("UPDATE evidence_processing_jobs SET status='complete' WHERE id='a'");
  assert.equal(diagnostics.list(issues).events.length, 0);
  const history = diagnostics.list({ ...issues, issuesOnly: false }).events;
  assert.equal(history.length, 3);
  assert(history.every(row => row.resolution === 'resolved'));
  diagnostics.record('Chat', 'request.failed', { turnId: 'original' }, 'one');
  diagnostics.record('Python', 'worker.failed', { task: 'Processing' }, 'one');
  diagnostics.record('Docker', 'engine.failed');
  database.exec("DELETE FROM evidence WHERE caseId='one'; DELETE FROM cases WHERE id='one'");
  assert.equal(database.prepare('SELECT count(*) AS n FROM processing_diagnostics').get().n, 0);
  assert.equal(database.prepare('SELECT count(*) AS n FROM app_diagnostics WHERE caseId IS NOT NULL').get().n, 0);
  assert.deepEqual(diagnostics.list(issues).events.map(row => row.component), ['Docker']);
});

test('recovery is scoped to the same service, case, worker task or chat turn', t => {
  const { database } = setup(t);
  database.exec("ALTER TABLE cases ADD COLUMN title TEXT DEFAULT 'Sample'");
  const log = createDiagnosticsStore(database);
  const issues = { issuesOnly: true, component: '', search: '', day: '' };
  log.record('Docker', 'engine.failed');
  log.record('Python', 'worker.failed', { task: 'Graph' }, 'one');
  log.record('Chat', 'request.failed', { turnId: 'a' }, 'one');
  log.record('Neo4j', 'connection.ready');
  log.workerReady('Graph', 'two');
  log.record('Chat', 'request.completed', { turnId: 'b' }, 'one');
  assert.equal(log.list(issues).events.length, 3);
  log.record('Docker', 'engine.ready');
  log.workerReady('Graph', 'one');
  log.record('Chat', 'request.completed', { turnId: 'a' }, 'one');
  assert.equal(log.list(issues).events.length, 0);
});

test('approve only displayed case jobs and retain unfinished phases across restart', t => {
  const { database, store, configuration } = setup(t);
  store.enqueue('one','a','batch',configuration); store.enqueue('two','b','batch',configuration);
  assert.equal(store.claim().id, 'a');
  prepared(database, 'a');
  assert.throws(() => store.approve('one','batch',['a','b']), /scope changed/);
  assert.equal(store.get('a').approved, false);
  store.approve('one','batch',['a']);
  assert.equal(store.get('b').approved, false);
  assert.equal(store.claim().id, 'a');
  database.exec("UPDATE evidence_processing_jobs SET phase='embedding', completed=1 WHERE id='a'");
  const resumed = createProcessingStore(database);
  assert.equal(resumed.claim().id, 'a');
  assert.equal(resumed.get('a').phase, 'embedding');
  assert.equal(resumed.get('a').status, 'analyzing');
  assert.equal(resumed.get('a').embeddingModel, 'embed');
  assert.deepEqual(resumed.details('two','a'), []);
});

test('changing investigation model on retry requires fresh sharing approval', t => {
  const { database, store, configuration } = setup(t);
  store.enqueue('one','a','batch',configuration); store.claim();
  prepared(database,'a'); store.approve('one','batch',['a']); store.claim();
  store.fail('a','quota'); store.retry('one','a',{ ...configuration, model: 'replacement' });
  assert.equal(store.get('a').status, 'awaiting approval');
  assert.equal(store.get('a').prepared, true);
  assert.notEqual(store.get('a').batchId, 'batch');
});

test('cancel and resume a failed stage without losing saved preparation', t => {
  const { database, store, configuration } = setup(t);
  store.enqueue('one','a','batch',configuration); store.claim();
  prepared(database,'a'); store.approve('one','batch',['a']); store.claim();
  database.exec("UPDATE evidence_processing_jobs SET phase='publishing graph' WHERE id='a'");
  assert.equal(store.cancel('two','a'), false);
  assert.equal(store.cancel('one','a'), true);
  store.retry('one','a',configuration);
  assert.equal(store.claim().phase, 'publishing graph');
  assert.equal(store.details('one','a')[0].id, 'a:0');
});

test('evidence deletion and case deletion queue durable graph cleanup', t => {
  const { database, store, configuration } = setup(t);
  store.enqueue('one','a','batch',configuration); store.claim(); prepared(database,'a');
  database.exec("INSERT INTO graph_publications(caseId,revision) VALUES ('one',1)");
  database.exec("DELETE FROM evidence WHERE id='a'");
  assert.equal(store.get('a'), undefined);
  assert.deepEqual({ ...store.nextCleanup() }, { caseId: 'one' });
  store.failCleanup('one','offline'); assert.equal(store.nextCleanup(), undefined);
  assert.equal(store.cleanupError('one'), 'offline');
  database.exec("DELETE FROM cases WHERE id='one'");
  assert.equal(database.prepare("SELECT deleted FROM graph_cleanup WHERE caseId='one'").get().deleted, 1);
  assert.equal(store.nextCleanup().caseId, 'one');
});

test('Chat diagnostics isolate namesakes and record a visible proposal once', t => {
  const { database } = setup(t);
  database.exec(`ALTER TABLE cases ADD COLUMN title TEXT DEFAULT 'Test';
    INSERT INTO case_chats VALUES ('a1','one','Chat 1','2027',0), ('a2','one','Chat 2','2027',0),
      ('b1','two','Chat 1','2027',0);
    INSERT INTO chat_graph_cards VALUES ('a1','t','pending','[{"fact":"private"},{}]');`);
  const diagnostics = createDiagnosticsStore(database);
  diagnostics.record('Chat', 'request.started', { chatId: 'a2', turnId: 'b' }, 'one');
  diagnostics.record('Chat', 'request.started', { chatId: 'b1', turnId: 't' }, 'two');
  diagnostics.cardShown('two', 'a1', 't');
  diagnostics.cardShown('one', 'a1', 't');
  diagnostics.cardShown('one', 'a1', 't');
  const all = { issuesOnly: false, component: '', search: '', day: '' };
  const result = diagnostics.list({ ...all, chatId: 'a1' });
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].event, 'graph.card.shown');
  assert.equal(result.events[0].chatTitle, 'Chat 1');
  assert.deepEqual(result.events[0].details, { chatId: 'a1', turnId: 't', findings: 2 });
  assert.equal(result.chats.length, 3);
  assert.equal(diagnostics.list({ ...all, chatId: 'b1' }).events.length, 1);
});
