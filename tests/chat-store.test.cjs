const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const { createChatStore } = require('../dist/main/chat-store.cjs');

function setup(t) {
  const directory = mkdtempSync(join(tmpdir(), 'opendetective-chat-store-'));
  const database = new DatabaseSync(join(directory, 'case-metadata.sqlite'));
  t.after(() => {
    database.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const first = randomUUID();
  const second = randomUUID();
  database.exec('CREATE TABLE cases (id TEXT PRIMARY KEY, createdAt TEXT NOT NULL)');
  const insert = database.prepare('INSERT INTO cases VALUES (?, ?)');
  for (const id of [first, second]) insert.run(id, '2026-01-01T00:00:00.000Z');
  const caseFolder = join(directory, 'evidence', first);
  mkdirSync(caseFolder, { recursive: true });
  return { database, directory, caseFolder, first, second };
}

test('an existing database becomes the first chat exactly once', (t) => {
  const { database, directory, caseFolder, first, second } = setup(t);
  writeFileSync(join(caseFolder, 'chat.sqlite'), 'legacy history');
  const store = createChatStore(database, directory);
  const newer = store.create(first);
  const legacy = store.rename(first, first, 'Original investigation');
  assert.deepEqual(createChatStore(database, directory).list(first), [legacy, newer]);
  assert.deepEqual(store.list(second), []);
  assert.throws(() => store.rename(second, newer.id, 'Different case'), /not found/);
  assert.throws(() => store.rename(first, newer.id, '  '), /chat name/);
  assert.throws(() => store.delete(second, first), /not found/);
  assert.equal(existsSync(join(caseFolder, 'chat.sqlite')), true);
});

test('deletion recovery removes only the selected chat and its SQLite sidecars', (t) => {
  const { database, directory, caseFolder, first } = setup(t);
  const legacyPath = join(caseFolder, 'chat.sqlite');
  const evidencePath = join(caseFolder, randomUUID());
  writeFileSync(legacyPath, 'legacy history');
  writeFileSync(legacyPath + '-wal', 'pending writes');
  writeFileSync(evidencePath, 'evidence');
  const store = createChatStore(database, directory);
  const newer = store.create(first);
  const newPath = join(caseFolder, `chat-${newer.id}.sqlite`);
  writeFileSync(newPath, 'new history');

  database.prepare('UPDATE case_chats SET deleting = 1 WHERE id = ?').run(first);
  const reopened = createChatStore(database, directory);
  assert.deepEqual(reopened.list(first), [newer]);
  assert.equal(existsSync(legacyPath), false);
  assert.equal(existsSync(legacyPath + '-wal'), false);
  assert.equal(existsSync(newPath), true);
  assert.equal(existsSync(evidencePath), true);
  reopened.delete(first, newer.id);
  assert.deepEqual(reopened.list(first), []);
  assert.equal(existsSync(newPath), false);
});

test('sharing grants persist by chat and are removed with the chat', (t) => {
  const { database, directory, first, second } = setup(t);
  const store = createChatStore(database, directory);
  const a = store.create(first);
  const b = store.create(second);
  // Earlier versions saved a file list alongside the destination.
  database.prepare('INSERT INTO chat_sharing(chatId, scope) VALUES (?, ?)').run(a.id,
    JSON.stringify({ destination: 'chat and embedding', evidence: [randomUUID()] }));
  const reopened = createChatStore(database, directory);
  assert.equal(reopened.sharing(a.id).destination, 'chat and embedding');
  assert.equal(reopened.sharing(b.id), undefined);
  reopened.approve(a.id, 'hosted chat');
  assert.deepEqual(store.sharing(a.id), { destination: 'hosted chat' });
  reopened.delete(first, a.id);
  assert.equal(store.sharing(a.id), undefined);
});

test('graph proposals survive reopening and follow the owning chat on deletion', t => {
  const { database, directory, first } = setup(t);
  database.exec('PRAGMA foreign_keys = ON');
  const store = createChatStore(database, directory);
  const original = store.create(first);
  const other = store.create(first);
  const insert = database.prepare("INSERT INTO chat_graph_cards VALUES (?, 'turn', 'pending', '[]')");
  insert.run(original.id);
  insert.run(other.id);
  const reopened = createChatStore(database, directory);
  assert.equal(database.prepare('SELECT count(*) AS total FROM chat_graph_cards').get().total, 2);
  reopened.delete(first, other.id);
  assert.deepEqual(database.prepare('SELECT chatId FROM chat_graph_cards').all().map(row => row.chatId), [original.id]);
});
