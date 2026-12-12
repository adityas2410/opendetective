import { app, BrowserWindow, ipcMain } from 'electron';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MAX_DESCRIPTION_LENGTH, MAX_TITLE_LENGTH, type CaseDetails, type CaseRecord } from './cases.js';
import { registerEvidence } from './evidence-store.cjs';
import { startPythonWorker } from './python-worker.cjs';
import type { ChatTurn } from './chat.js';

function openWindow() {
  const window = new BrowserWindow({
    title: 'OpenDetective',
    width: 1080,
    height: 700,
    minWidth: 640,
    minHeight: 480,
    backgroundColor: '#101519',
    autoHideMenuBar: true,
    webPreferences: { preload: join(__dirname, 'preload.cjs') },
  });

  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  void window.loadFile(join(__dirname, '../renderer/index.html'));
}

function readCaseDetails(value: unknown): CaseDetails {
  if (typeof value !== 'object' || value === null) throw new Error('Enter valid case details.');
  const { title, description } = value as Partial<CaseDetails>;
  if (typeof title !== 'string' || !title.trim() || title.trim().length > MAX_TITLE_LENGTH) {
    throw new Error('Enter a valid case title.');
  }
  if (typeof description !== 'string' || description.length > MAX_DESCRIPTION_LENGTH) {
    throw new Error('Enter a valid investigation description.');
  }
  return { title: title.trim(), description: description.trim() };
}

void app.whenReady().then(() => {
  const dataDirectory = app.getPath('userData');
  mkdirSync(dataDirectory, { recursive: true });
  const database = new DatabaseSync(join(dataDirectory, 'opendetective.sqlite'), {
    timeout: 5000,
  });
  database.exec('BEGIN IMMEDIATE');
  try {
    database.exec(`
      CREATE TABLE IF NOT EXISTS cases (
        id TEXT PRIMARY KEY NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL DEFAULT ''
      ) STRICT
    `);
    const columns = database.prepare('PRAGMA table_info(cases)').all();
    if (!columns.some((column) => column.name === 'description')) {
      database.exec("ALTER TABLE cases ADD COLUMN description TEXT NOT NULL DEFAULT ''");
    }
    if (!columns.some((column) => column.name === 'updatedAt')) {
      database.exec("ALTER TABLE cases ADD COLUMN updatedAt TEXT NOT NULL DEFAULT ''");
    }
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
  const chatRequests = new Set<string>();
  const findCase = database.prepare('SELECT id, title, description, createdAt, updatedAt FROM cases WHERE id = ?');
  const touchCase = database.prepare('UPDATE cases SET updatedAt = max(updatedAt, ?) WHERE id = ?');

  function notifyActivity(caseId: string) {
    const record = findCase.get(caseId);
    if (!record) return;
    for (const window of BrowserWindow.getAllWindows()) window.webContents.send('cases:activity', record);
  }

  registerEvidence(database, dataDirectory, (caseId) => chatRequests.has(caseId), notifyActivity);
  const availableCase = database.prepare(`
    SELECT id FROM cases WHERE id = ?
    AND id NOT IN (SELECT caseId FROM pending_case_deletions)
  `);
  const requestPython = app.isPackaged ? undefined : startPythonWorker(app.getAppPath(), dataDirectory);
  const chatEvidence = database.prepare(`
    SELECT id, name, format FROM evidence WHERE caseId = ?
    AND id NOT IN (SELECT id FROM pending_evidence_removals) ORDER BY name, id
  `);

  async function chat(method: string, caseId: unknown, params = {}) {
    if (typeof caseId !== 'string' || !availableCase.get(caseId)) throw new Error('Case not found.');
    if (!requestPython) throw new Error('Chat is available in the development build.');
    if (chatRequests.has(caseId)) throw new Error('Wait for the current chat request to finish.');
    chatRequests.add(caseId);
    try {
      const catalog = method === 'chat:load' ? undefined : chatEvidence.all(caseId);
      const result = await requestPython(method, { caseId, ...params, catalog }) as ChatTurn;
      if (method !== 'chat:load' && result.kind === 'reply' && !result.keepDraft) {
        touchCase.run(new Date().toISOString(), caseId);
        notifyActivity(caseId);
      }
      return result;
    } finally {
      chatRequests.delete(caseId);
    }
  }

  ipcMain.handle('chat:load', (_event, caseId: unknown) => chat('chat:load', caseId));
  ipcMain.handle('chat:models', (_event, provider: unknown) => {
    if (provider !== 'gemini' && provider !== 'openai') throw new Error('Choose a supported provider.');
    if (!requestPython) throw new Error('Chat is available in the development build.');
    return requestPython('chat:models', { provider });
  });
  ipcMain.handle('chat:send', async (_event, caseId: unknown, provider: unknown, model: unknown,
    message: unknown, mentions: unknown) => {
    if (provider !== 'gemini' && provider !== 'openai') throw new Error('Choose a supported provider.');
    if (typeof model !== 'string' || !/^(?:models\/)?[a-z0-9._-]{1,120}$/i.test(model)) {
      throw new Error('Choose a valid model.');
    }
    if (typeof message !== 'string' || !message.trim() || message.length > 12000) {
      throw new Error('Enter a message of 1 to 12,000 characters.');
    }
    if (typeof caseId !== 'string') throw new Error('Case not found.');
    if (!Array.isArray(mentions) || !mentions.every((id) => typeof id === 'string' && id.length === 36)) {
      throw new Error('Choose valid evidence references.');
    }
    return chat('chat:send', caseId, { provider, model, message: message.trim(), mentions });
  });
  for (const method of ['chat:inspect', 'chat:cancel']) {
    ipcMain.handle(method, (_event, caseId: unknown, token: unknown) => {
      if (typeof token !== 'string') throw new Error('Review the current evidence selection before continuing.');
      return chat(method, caseId, { token });
    });
  }

  const list = database.prepare('SELECT id, title, description, createdAt, updatedAt FROM cases ORDER BY updatedAt DESC, createdAt DESC, id');
  const insert = database.prepare('INSERT INTO cases (id, title, description, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)');
  const update = database.prepare(`
    UPDATE cases
    SET updatedAt = CASE WHEN title <> :title OR description <> :description
      THEN max(updatedAt, :now) ELSE updatedAt END,
      title = :title, description = :description
    WHERE id = :caseId
    RETURNING id, title, description, createdAt, updatedAt
  `);

  ipcMain.handle('cases:list', () => list.all());
  ipcMain.handle('cases:create', (_event, value: unknown): CaseRecord => {
    const now = new Date().toISOString();
    const record = { id: randomUUID(), ...readCaseDetails(value), createdAt: now, updatedAt: now };
    insert.run(record.id, record.title, record.description, record.createdAt, record.updatedAt);
    return record;
  });
  ipcMain.handle('cases:update', (_event, caseId: unknown, value: unknown) => {
    if (typeof caseId !== 'string') throw new Error('Case not found.');
    const { title, description } = readCaseDetails(value);
    const record = update.get({ title, description, caseId, now: new Date().toISOString() });
    if (!record) throw new Error('Case not found.');
    return record;
  });

  app.once('will-quit', () => database.close());
  openWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) openWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
