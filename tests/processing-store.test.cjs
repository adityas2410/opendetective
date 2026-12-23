const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const { createProcessingStore } = require('../dist/main/processing-store.cjs');

function setup(t) {
  const database = new DatabaseSync(':memory:');
  t.after(() => database.close());
  database.exec(`CREATE TABLE cases (id TEXT PRIMARY KEY, embeddingModel TEXT);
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

test('reconcile an existing graph through the maintenance queue without changing evidence jobs', t => {
  const { database, store, configuration } = setup(t);
  store.enqueue('one','a','batch',configuration);
  assert.throws(() => store.reconcileGraph('one'), /Analyze evidence/);
  database.exec("INSERT INTO graph_publications(caseId,revision) VALUES ('one',1)");
  const before = store.get('a');
  store.reconcileGraph('one');
  assert.deepEqual({...store.nextCleanup()}, {caseId:'one'});
  assert.deepEqual(store.get('a'), before);
});
