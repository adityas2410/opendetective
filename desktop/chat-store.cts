import { randomUUID } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { MAX_CHAT_TITLE_LENGTH, type ChatSession } from './chat.js';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export function createChatStore(database: DatabaseSync, dataDirectory: string) {
  database.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS case_chats (
      id TEXT PRIMARY KEY NOT NULL,
      caseId TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      createdAt TEXT NOT NULL,
      deleting INTEGER NOT NULL DEFAULT 0 CHECK (deleting IN (0, 1))
    ) STRICT;
    CREATE TABLE IF NOT EXISTS chat_graph_cards (
      chatId TEXT NOT NULL REFERENCES case_chats(id) ON DELETE CASCADE,
      turnId TEXT NOT NULL, state TEXT NOT NULL, payload TEXT NOT NULL,
      PRIMARY KEY(chatId, turnId)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS chat_sharing (
      chatId TEXT PRIMARY KEY NOT NULL REFERENCES case_chats(id) ON DELETE CASCADE,
      scope TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS case_chats_by_case ON case_chats(caseId, createdAt);
  `);
  const list = database.prepare(`
    SELECT id, title, createdAt FROM case_chats
    WHERE caseId = ? AND deleting = 0 ORDER BY createdAt, rowid
  `);
  const find = database.prepare('SELECT id FROM case_chats WHERE caseId = ? AND id = ? AND deleting = 0');
  const insert = database.prepare('INSERT INTO case_chats (id, caseId, title, createdAt) VALUES (?, ?, ?, ?)');
  const registerLegacy = database.prepare(`
    INSERT OR IGNORE INTO case_chats (id, caseId, title, createdAt)
    SELECT id, id, 'Chat 1', createdAt FROM cases WHERE id = ?
  `);
  const rename = database.prepare(`
    UPDATE case_chats SET title = ? WHERE caseId = ? AND id = ? AND deleting = 0
    RETURNING id, title, createdAt
  `);
  const markForDeletion = database.prepare('UPDATE case_chats SET deleting = 1 WHERE caseId = ? AND id = ?');
  const remove = database.prepare('DELETE FROM case_chats WHERE caseId = ? AND id = ? AND deleting = 1');

  function historyPath(caseId: string, chatId: string) {
    if (!uuid.test(caseId) || !uuid.test(chatId)) throw new Error('Invalid chat ID.');
    // The worker uses the same naming rule. The original conversation keeps its database and thread ID.
    return join(dataDirectory, 'evidence', caseId, chatId === caseId ? 'chat.sqlite' : `chat-${chatId}.sqlite`);
  }

  function finishDeletion(caseId: string, chatId: string) {
    const path = historyPath(caseId, chatId);
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      rmSync(path + suffix, { force: true });
    }
    remove.run(caseId, chatId);
  }

  // A pending row keeps the chat hidden and prevents remigrating a legacy file after a partial deletion.
  for (const row of database.prepare('SELECT id, caseId FROM case_chats WHERE deleting = 1').all()) {
    try {
      finishDeletion(row.caseId as string, row.id as string);
    } catch (error) {
      console.error('Could not finish deleting chat:', error);
    }
  }

  function listChats(caseId: string) {
    if (existsSync(historyPath(caseId, caseId))) registerLegacy.run(caseId);
    return (list.all(caseId) as unknown as ChatSession[]).map((session) => ({ ...session }));
  }

  const grant = database.prepare('SELECT scope FROM chat_sharing WHERE chatId = ?');
  const saveGrant = database.prepare('INSERT OR REPLACE INTO chat_sharing(chatId, scope) VALUES (?, ?)');
  const revoke = database.prepare('DELETE FROM chat_sharing WHERE chatId = ?');

  return {
    list: listChats,
    sharing(chatId: string) {
      const row = grant.get(chatId);
      return row ? JSON.parse(row.scope as string) as { destination: string; evidence: string[] } : undefined;
    },
    approve(chatId: string, destination: string, evidence: string[]) {
      saveGrant.run(chatId, JSON.stringify({ destination, evidence }));
    },
    revoke(chatId: string) {
      revoke.run(chatId);
    },
    has: (caseId: string, chatId: string) => Boolean(find.get(caseId, chatId)),
    create(caseId: string): ChatSession {
      const titles = new Set(listChats(caseId).map(({ title }) => title));
      let number = 1;
      while (titles.has(`Chat ${number}`)) number++;
      const session = { id: randomUUID(), title: `Chat ${number}`, createdAt: new Date().toISOString() };
      insert.run(session.id, caseId, session.title, session.createdAt);
      return session;
    },
    rename(caseId: string, chatId: string, value: unknown): ChatSession {
      const title = typeof value === 'string' ? value.trim() : '';
      if (!title || title.length > MAX_CHAT_TITLE_LENGTH) {
        throw new Error(`Enter a chat name of 1 to ${MAX_CHAT_TITLE_LENGTH} characters.`);
      }
      const session = rename.get(title, caseId, chatId) as unknown as ChatSession | undefined;
      if (!session) throw new Error('Chat not found in this case.');
      return { ...session };
    },
    delete(caseId: string, chatId: string) {
      // The main process excludes in-flight worker requests before calling this.
      if (!markForDeletion.run(caseId, chatId).changes) throw new Error('Chat not found in this case.');
      finishDeletion(caseId, chatId);
    },
  };
}
