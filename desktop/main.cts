import { app, BrowserWindow, ipcMain } from 'electron';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MAX_TITLE_LENGTH, type CaseRecord } from './cases.js';
import { registerEvidence } from './evidence-store.cjs';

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

void app.whenReady().then(() => {
  const dataDirectory = app.getPath('userData');
  mkdirSync(dataDirectory, { recursive: true });
  const database = new DatabaseSync(join(dataDirectory, 'opendetective.sqlite'), {
    timeout: 5000,
  });
  database.exec(`
    CREATE TABLE IF NOT EXISTS cases (
      id TEXT PRIMARY KEY NOT NULL,
      title TEXT NOT NULL,
      createdAt TEXT NOT NULL
    ) STRICT
  `);
  registerEvidence(database, dataDirectory);

  const list = database.prepare('SELECT id, title, createdAt FROM cases ORDER BY createdAt DESC, id');
  const insert = database.prepare('INSERT INTO cases (id, title, createdAt) VALUES (?, ?, ?)');

  ipcMain.handle('cases:list', () => list.all());
  ipcMain.handle('cases:create', (_event, value: unknown): CaseRecord => {
    const title = typeof value === 'string' ? value.trim() : '';
    if (!title || title.length > MAX_TITLE_LENGTH) {
      throw new Error('Enter a valid case title.');
    }

    const record = { id: randomUUID(), title, createdAt: new Date().toISOString() };
    insert.run(record.id, record.title, record.createdAt);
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
