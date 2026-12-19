const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const { createProcessingStore } = require('../dist/main/processing-store.cjs');

function setup(t) {
  const database = new DatabaseSync(':memory:');
  t.after(() => database.close());
  database.exec(`CREATE TABLE cases (id TEXT PRIMARY KEY);
    CREATE TABLE evidence (id TEXT PRIMARY KEY, caseId TEXT, name TEXT, format TEXT);
    CREATE TABLE pending_evidence_removals (id TEXT PRIMARY KEY);
    CREATE TABLE pending_case_deletions (caseId TEXT PRIMARY KEY);
    INSERT INTO cases VALUES ('one'), ('two');
    INSERT INTO evidence VALUES ('a', 'one', 'a.txt', 'txt'), ('b', 'two', 'b.txt', 'txt');`);
  const configuration = { provider: 'gemini', model: 'small', description: 'Check the account.' };
  const store = createProcessingStore(database);
  const chunk = { id: 'a:0', evidenceId: 'a', index: 0, kind: 'text', text: 'source', start: 1, end: 1 };
  return { database, store, configuration, chunk };
}

test('prepare locally, approve only displayed case jobs, and retain findings across recovery', (t) => {
  const { database, store, configuration, chunk } = setup(t);
  store.enqueue('one', 'a', 'batch', configuration);
  store.enqueue('two', 'b', 'batch', configuration);
  assert.equal(store.claim().id, 'a');
  store.savePrepared('a', [chunk]);
  assert.equal(store.get('a').status, 'awaiting approval');
  assert.throws(() => store.approve('one', 'batch', ['a', 'b']), /scope changed/);
  assert.equal(store.get('a').approved, false);
  store.approve('one', 'batch', ['a']);
  assert.equal(store.get('b').approved, false);
  assert.equal(store.claim().id, 'a');
  const resumed = createProcessingStore(database);
  assert.equal(resumed.claim().id, 'a');
  const analysis = { searchText: 'source', findings: [{ kind: 'observation', text: 'finding', citations: [] }] };
  assert.equal(resumed.saveAnalysis('a', chunk, analysis), true);
  assert.equal(resumed.saveAnalysis('a', chunk, analysis), false);
  assert.equal(resumed.get('a').status, 'complete');
  assert.equal(resumed.details('one', 'a')[0].findings[0].model, 'small');
  assert.deepEqual(resumed.details('two', 'a'), []);
});

test('retry preserves completed preparation and a changed model requires fresh approval', (t) => {
  const { database, store, configuration, chunk } = setup(t);
  store.enqueue('one', 'a', 'batch', configuration);
  store.claim();
  store.savePrepared('a', [chunk]);
  store.approve('one', 'batch', ['a']);
  store.claim();
  store.fail('a', 'quota');
  store.retry('one', 'a', { ...configuration, model: 'replacement' });
  assert.equal(store.get('a').status, 'awaiting approval');
  assert.equal(store.get('a').prepared, true);
  assert.notEqual(store.get('a').batchId, 'batch');
  database.exec("DELETE FROM evidence WHERE id = 'a'");
  assert.equal(store.get('a'), undefined);
  assert.equal(database.prepare('SELECT count(*) AS n FROM evidence_chunks').get().n, 0);
  assert.equal(store.saveAnalysis('a', chunk, { searchText: '', findings: [] }), false);
});

test('canceling an active job preserves prepared chunks and rejects stale results', t => {
  const { store, configuration, chunk } = setup(t);
  store.enqueue('one', 'a', 'batch', configuration);
  store.claim();
  store.savePrepared('a', [chunk]);
  store.approve('one', 'batch', ['a']);
  store.claim();
  assert.equal(store.cancel('two', 'a'), false);
  assert.equal(store.cancel('one', 'a'), true);
  assert.equal(store.get('a').status, 'failed');
  assert.equal(store.saveAnalysis('a', chunk, { searchText: '', findings: [] }), false);
  store.retry('one', 'a', configuration);
  assert.equal(store.claim().status, 'analyzing');
  assert.equal(store.nextChunk('a').id, chunk.id);
});

for (const format of ['csv', 'pdf']) test(`refresh older unapproved ${format} preparation without reprocessing completed evidence`, t => {
  const { database, store, configuration, chunk } = setup(t);
  database.prepare('UPDATE evidence SET format = ?').run(format);
  const kind = format === 'csv' ? 'csv' : 'text';
  store.enqueue('one', 'a', 'batch', configuration);
  store.enqueue('two', 'b', 'batch', configuration);
  store.claim();
  store.savePrepared('a', [{ ...chunk, kind }, { ...chunk, id: 'a:1', index: 1, kind }]);
  store.claim();
  const second = { ...chunk, id: 'b:0', evidenceId: 'b', kind };
  store.savePrepared('b', [second]);
  store.approve('two', 'batch', ['b']);
  store.claim();
  store.saveAnalysis('b', second, { searchText: 'saved', findings: [] });
  database.exec('UPDATE evidence_processing_jobs SET preparationVersion = 1');
  const reopened = createProcessingStore(database);
  assert.equal(reopened.get('a').status, 'queued');
  assert.equal(reopened.get('a').approved, false);
  assert.deepEqual(reopened.details('one', 'a'), []);
  assert.equal(reopened.get('b').status, 'complete');
  assert.equal(reopened.details('two', 'b')[0].searchText, 'saved');
  reopened.claim();
  reopened.savePrepared('a', [{ ...chunk, kind }]);
  assert.equal(reopened.get('a').total, 1);
  assert.equal(createProcessingStore(database).get('a').status, 'awaiting approval');
});
