import { app, BrowserWindow, ipcMain } from 'electron';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MAX_DESCRIPTION_LENGTH, MAX_TITLE_LENGTH, type CaseDetails, type CaseRecord } from './cases.js';
import { registerEvidence } from './evidence-store.cjs';
import { createChatStore } from './chat-store.cjs';
import { startPythonWorker } from './python-worker.cjs';
import { createProviderStore } from './provider-store.cjs';
import { providers, type Provider, type ProviderSettings } from './providers.js';
import type { ChatProgress, ChatProgressEvent, Conversation } from './chat.js';

function requireProvider(value: unknown): asserts value is Provider {
  if (!providers.some(({ id }) => id === value)) throw new Error('Choose a supported provider.');
}

function readApiKey(value: unknown) {
  if (typeof value !== 'string' || value.length > 4096 || !/^[!-~]+$/.test(value.trim())) {
    throw new Error('Paste a valid API key without spaces or line breaks.');
  }
  return value.trim();
}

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
  const chatRequests = new Map<string, string>();
  const findCase = database.prepare('SELECT id, title, description, createdAt, updatedAt FROM cases WHERE id = ?');
  const touchCase = database.prepare('UPDATE cases SET updatedAt = max(updatedAt, ?) WHERE id = ?');

  function notifyActivity(caseId: string) {
    const record = findCase.get(caseId);
    if (!record) return;
    for (const window of BrowserWindow.getAllWindows()) window.webContents.send('cases:activity', record);
  }

  registerEvidence(database, dataDirectory, (caseId) => [...chatRequests.values()].includes(caseId), notifyActivity);
  const chatStore = createChatStore(database, dataDirectory);
  const availableCase = database.prepare(`
    SELECT id FROM cases WHERE id = ?
    AND id NOT IN (SELECT caseId FROM pending_case_deletions)
  `);
  const requestPython = app.isPackaged ? undefined : startPythonWorker(app.getAppPath(), dataDirectory);
  const providerStore = createProviderStore(database);
  ipcMain.handle('providers:status', async (): Promise<ProviderSettings> => {
    const sources: ProviderSettings['sources'] = { gemini: providerStore.source('gemini'), openai: providerStore.source('openai') };
    const secureStorage = await providerStore.secureStorage();
    if (requestPython && Object.values(sources).includes('none')) {
      const environment = await requestPython('providers:environment').catch(() => undefined) as Provider[] | undefined;
      for (const provider of environment ?? []) {
        if (sources[provider] === 'none') sources[provider] = 'environment';
      }
    }
    return { sources, secureStorage, workerAvailable: Boolean(requestPython) };
  });
  ipcMain.handle('providers:save', (_event, provider: unknown, key: unknown, sessionOnly: unknown) => {
    requireProvider(provider);
    if (typeof sessionOnly !== 'boolean') throw new Error('Choose how to store this key.');
    return providerStore.save(provider, readApiKey(key), sessionOnly);
  });
  ipcMain.handle('providers:remove', (_event, provider: unknown) => {
    requireProvider(provider);
    providerStore.remove(provider);
  });
  ipcMain.handle('providers:test', async (_event, provider: unknown, candidate: unknown) => {
    requireProvider(provider);
    if (!requestPython) throw new Error('Model testing is available in the development build.');
    const apiKey = candidate === undefined ? await providerStore.key(provider) : readApiKey(candidate);
    return requestPython('providers:test', { provider, apiKey });
  });
  const chatEvidence = database.prepare(`
    SELECT id, name, format FROM evidence WHERE caseId = ?
    AND id NOT IN (SELECT id FROM pending_evidence_removals) ORDER BY name, id
  `);

  function requireCase(caseId: unknown): asserts caseId is string {
    if (typeof caseId !== 'string' || !availableCase.get(caseId)) throw new Error('Case not found.');
  }

  async function chat(method: string, caseId: unknown, chatId: unknown, params = {},
    onProgress?: (progress: ChatProgress) => void) {
    requireCase(caseId);
    if (typeof chatId !== 'string' || !chatStore.has(caseId, chatId)) throw new Error('Chat not found in this case.');
    if (!requestPython) throw new Error('Chat is available in the development build.');
    if (chatRequests.has(chatId)) throw new Error('Wait for the current request in this chat to finish.');
    chatRequests.set(chatId, caseId);
    try {
      const catalog = method === 'chat:load' ? undefined : chatEvidence.all(caseId);
      // One send can now run the whole evidence loop, including up to 15 model calls.
      const result = await requestPython(method, { caseId, chatId, ...params, catalog },
        method === 'chat:send' ? 240_000 : undefined, onProgress) as Conversation;
      if (method === 'chat:send') {
        touchCase.run(new Date().toISOString(), caseId);
        notifyActivity(caseId);
      }
      return result;
    } finally {
      chatRequests.delete(chatId);
    }
  }

  ipcMain.handle('chat:list', (_event, caseId: unknown) => {
    requireCase(caseId);
    return chatStore.list(caseId);
  });
  ipcMain.handle('chat:create', (_event, caseId: unknown) => {
    requireCase(caseId);
    return chatStore.create(caseId);
  });
  ipcMain.handle('chat:rename', (_event, caseId: unknown, chatId: unknown, title: unknown) => {
    requireCase(caseId);
    if (typeof chatId !== 'string') throw new Error('Chat not found in this case.');
    return chatStore.rename(caseId, chatId, title);
  });
  ipcMain.handle('chat:delete', (_event, caseId: unknown, chatId: unknown) => {
    requireCase(caseId);
    if (typeof chatId !== 'string') throw new Error('Chat not found in this case.');
    if (chatRequests.get(chatId) === caseId) {
      throw new Error('Wait for the current request in this chat to finish before deleting it.');
    }
    chatStore.delete(caseId, chatId);
  });
  ipcMain.handle('chat:load', (_event, caseId: unknown, chatId: unknown) => chat('chat:load', caseId, chatId));
  ipcMain.handle('chat:models', async (_event, provider: unknown) => {
    requireProvider(provider);
    if (!requestPython) throw new Error('Chat is available in the development build.');
    return requestPython('chat:models', { provider, apiKey: await providerStore.key(provider) });
  });
  ipcMain.handle('chat:send', async (event, caseId: unknown, chatId: unknown, provider: unknown, model: unknown,
    message: unknown, mentions: unknown, turnId: unknown) => {
    requireProvider(provider);
    if (typeof model !== 'string' || !/^(?:models\/)?[a-z0-9._-]{1,120}$/i.test(model)) {
      throw new Error('Choose a valid model.');
    }
    if (typeof message !== 'string' || !message.trim() || message.length > 12000) {
      throw new Error('Enter a message of 1 to 12,000 characters.');
    }
    if (typeof caseId !== 'string') throw new Error('Case not found.');
    if (typeof chatId !== 'string') throw new Error('Chat not found in this case.');
    if (!Array.isArray(mentions) || !mentions.every((id) => typeof id === 'string' && id.length === 36)) {
      throw new Error('Choose valid evidence references.');
    }
    if (typeof turnId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(turnId)) {
      throw new Error('Invalid chat message ID.');
    }
    const apiKey = await providerStore.key(provider);
    return chat('chat:send', caseId, chatId, { provider, model, message: message.trim(), mentions, turnId, apiKey }, (progress) => {
      try {
        if (!event.sender.isDestroyed()) {
          event.sender.send('chat:progress', { caseId, chatId, turnId, progress } satisfies ChatProgressEvent);
        }
      } catch {
        // Progress delivery must not interrupt a turn when its window has closed.
      }
    });
  });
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
