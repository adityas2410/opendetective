import { app, BrowserWindow, ipcMain } from 'electron';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MAX_DESCRIPTION_LENGTH, MAX_TITLE_LENGTH, type CaseDetails, type CaseRecord } from './cases.js';
import { registerEvidence } from './evidence-store.cjs';
import { startPythonWorker } from './python-worker.cjs';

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
        createdAt TEXT NOT NULL
      ) STRICT
    `);
    if (!database.prepare('PRAGMA table_info(cases)').all().some((column) => column.name === 'description')) {
      database.exec("ALTER TABLE cases ADD COLUMN description TEXT NOT NULL DEFAULT ''");
    }
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
  registerEvidence(database, dataDirectory);

  const list = database.prepare('SELECT id, title, description, createdAt FROM cases ORDER BY createdAt DESC, id');
  const insert = database.prepare('INSERT INTO cases (id, title, description, createdAt) VALUES (?, ?, ?, ?)');
  const update = database.prepare(
    'UPDATE cases SET title = ?, description = ? WHERE id = ? RETURNING id, title, description, createdAt',
  );

  ipcMain.handle('cases:list', () => list.all());
  ipcMain.handle('cases:create', (_event, value: unknown): CaseRecord => {
    const record = { id: randomUUID(), ...readCaseDetails(value), createdAt: new Date().toISOString() };
    insert.run(record.id, record.title, record.description, record.createdAt);
    return record;
  });
  ipcMain.handle('cases:update', (_event, caseId: unknown, value: unknown) => {
    if (typeof caseId !== 'string') throw new Error('Case not found.');
    const { title, description } = readCaseDetails(value);
    const record = update.get(title, description, caseId);
    if (!record) throw new Error('Case not found.');
    return record;
  });

  app.once('will-quit', () => database.close());
  openWindow();
  if (!app.isPackaged) startPythonWorker(app.getAppPath());
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) openWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
