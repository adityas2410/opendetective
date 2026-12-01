import { BrowserWindow, dialog, ipcMain } from 'electron';
import { randomUUID } from 'node:crypto';
import { constants, rmSync } from 'node:fs';
import { copyFile, mkdir, open, unlink } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { evidenceFormats, type EvidenceFormat, type EvidenceRecord } from './evidence.js';

const previewLimit = 32 * 1024 * 1024;

export function registerEvidence(database: DatabaseSync, dataDirectory: string) {
  database.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS evidence (
      id TEXT PRIMARY KEY NOT NULL,
      caseId TEXT NOT NULL REFERENCES cases(id),
      name TEXT NOT NULL,
      format TEXT NOT NULL,
      importedAt TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS evidence_by_case ON evidence(caseId);
    CREATE TABLE IF NOT EXISTS pending_evidence_removals (
      id TEXT PRIMARY KEY NOT NULL REFERENCES evidence(id) ON DELETE CASCADE
    ) STRICT;
  `);
  const findCase = database.prepare('SELECT id FROM cases WHERE id = ?');
  const list = database.prepare(
    'SELECT id, name, format, importedAt FROM evidence WHERE caseId = ? ORDER BY importedAt DESC, id',
  );
  const find = database.prepare('SELECT name FROM evidence WHERE caseId = ? AND id = ?');
  const insert = database.prepare(
    'INSERT INTO evidence (id, caseId, name, format, importedAt) VALUES (?, ?, ?, ?, ?)',
  );
  const markForRemoval = database.prepare('INSERT OR IGNORE INTO pending_evidence_removals (id) VALUES (?)');
  const forgetRemoval = database.prepare('DELETE FROM pending_evidence_removals WHERE id = ?');
  const removeRecord = database.prepare('DELETE FROM evidence WHERE caseId = ? AND id = ?');

  function finishRemoval(caseId: string, id: string) {
    try {
      rmSync(join(dataDirectory, 'evidence', caseId, id), { force: true });
    } catch (error) {
      forgetRemoval.run(id);
      throw error;
    }
    removeRecord.run(caseId, id);
  }

  // Finish a removal if the previous process exited between deleting the copy and updating SQLite.
  const pending = database.prepare(`
    SELECT evidence.caseId, evidence.id FROM pending_evidence_removals
    JOIN evidence USING (id)
  `).all() as { caseId: string; id: string }[];
  for (const { caseId, id } of pending) {
    try {
      finishRemoval(caseId, id);
    } catch (error) {
      console.error('Could not finish removing evidence:', error);
    }
  }

  function requireCase(caseId: unknown): asserts caseId is string {
    if (typeof caseId !== 'string' || !findCase.get(caseId)) throw new Error('Case not found.');
  }

  ipcMain.handle('evidence:list', (_event, caseId: unknown) => {
    requireCase(caseId);
    return list.all(caseId);
  });

  ipcMain.handle('evidence:import', async (event, caseId: unknown) => {
    requireCase(caseId);
    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window) throw new Error('The case window is unavailable.');

    const selection = await dialog.showOpenDialog(window, {
      title: 'Import evidence',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Evidence files', extensions: Object.keys(evidenceFormats) }],
    });

    const files: EvidenceRecord[] = [];
    const errors: string[] = [];
    if (selection.canceled) return { files, errors };
    const directory = join(dataDirectory, 'evidence', caseId);
    await mkdir(directory, { recursive: true });

    for (const source of selection.filePaths) {
      const name = basename(source);
      const extension = extname(name).slice(1).toLowerCase();
      if (!Object.hasOwn(evidenceFormats, extension)) {
        errors.push(`${name}: unsupported file type.`);
        continue;
      }

      const record: EvidenceRecord = {
        id: randomUUID(), name, format: extension as EvidenceFormat,
        importedAt: new Date().toISOString(),
      };
      const destination = join(directory, record.id);
      try {
        await copyFile(source, destination, constants.COPYFILE_EXCL);
        try {
          insert.run(record.id, caseId, name, record.format, record.importedAt);
        } catch (error) {
          await unlink(destination).catch(console.error);
          throw error;
        }
        files.push(record);
      } catch {
        errors.push(`${name}: could not save a local copy.`);
      }
    }
    return { files, errors };
  });

  ipcMain.handle('evidence:read', async (_event, caseId: unknown, id: unknown) => {
    requireCase(caseId);
    if (typeof id !== 'string' || !find.get(caseId, id)) throw new Error('Evidence not found.');
    const file = await open(join(dataDirectory, 'evidence', caseId, id), 'r');
    try {
      const { size } = await file.stat();
      if (size > previewLimit) throw new Error('This file exceeds the 32 MiB preview limit.');
      const bytes = Buffer.alloc(size + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset !== size) throw new Error('The stored file changed while loading the preview.');
      return bytes.subarray(0, size);
    } finally {
      await file.close();
    }
  });

  ipcMain.handle('evidence:remove', async (event, caseId: unknown, id: unknown) => {
    requireCase(caseId);
    if (typeof id !== 'string') throw new Error('Evidence not found.');
    const record = find.get(caseId, id);
    if (!record) return true;
    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window) throw new Error('The case window is unavailable.');

    const { response } = await dialog.showMessageBox(window, {
      type: 'warning',
      message: 'Remove this file from the case?',
      detail: `${record.name}\n\nOpenDetective will delete its saved copy. The original file will stay where it is.`,
      buttons: ['Cancel', 'Remove'],
      defaultId: 0,
      cancelId: 0,
    });
    if (response !== 1) return false;
    if (find.get(caseId, id)) {
      markForRemoval.run(id);
      finishRemoval(caseId, id);
    }
    return true;
  });
}
