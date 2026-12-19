import { BrowserWindow, dialog, ipcMain } from 'electron';
import { workspaceWindows } from './csv-sandbox.cjs';
import { randomUUID } from 'node:crypto';
import { constants, rmSync } from 'node:fs';
import { copyFile, mkdir, open, unlink } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { evidenceFormats, type EvidenceChange, type EvidenceFormat, type EvidenceRecord } from './evidence.js';
import type { CaseProvider } from './cases.js';

const previewLimit = 32 * 1024 * 1024;

interface ImportConfiguration { provider: CaseProvider; model: string; description: string }
interface ProcessingHooks {
  enqueue(caseId: string, id: string, batchId: string, configuration: ImportConfiguration): void;
  schedule(caseId: string): void;
  cancel(caseId: string, id?: string): Promise<void>;
}

function publish(event: EvidenceChange) {
  for (const window of workspaceWindows()) {
    if (!window.webContents.isDestroyed()) window.webContents.send('evidence:change', event);
  }
}

export function registerEvidence(database: DatabaseSync, dataDirectory: string, chatBusy: (caseId: string) => boolean,
  notifyActivity: (caseId: string) => void, requireImportConfiguration: (caseId: string) => Promise<ImportConfiguration>,
  processing: ProcessingHooks) {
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
    CREATE TABLE IF NOT EXISTS pending_case_deletions (
      caseId TEXT PRIMARY KEY NOT NULL REFERENCES cases(id) ON DELETE CASCADE
    ) STRICT;
    UPDATE cases SET updatedAt = max(createdAt, coalesce(
      (SELECT max(importedAt) FROM evidence WHERE caseId = cases.id), createdAt
    )) WHERE updatedAt = '';
    CREATE TRIGGER IF NOT EXISTS case_activity_after_evidence_import AFTER INSERT ON evidence
    BEGIN
      UPDATE cases SET updatedAt = max(updatedAt, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) WHERE id = NEW.caseId;
    END;
    CREATE TRIGGER IF NOT EXISTS case_activity_after_evidence_removal AFTER DELETE ON evidence
    WHEN NOT EXISTS (SELECT 1 FROM pending_case_deletions WHERE caseId = OLD.caseId)
    BEGIN
      UPDATE cases SET updatedAt = max(updatedAt, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) WHERE id = OLD.caseId;
    END;
  `);
  const findCase = database.prepare('SELECT id FROM cases WHERE id = ?');
  const list = database.prepare(
    'SELECT id, name, format, importedAt FROM evidence WHERE caseId = ? ORDER BY importedAt DESC, id',
  );
  const find = database.prepare('SELECT id FROM evidence WHERE caseId = ? AND id = ?');
  const insert = database.prepare(
    'INSERT INTO evidence (id, caseId, name, format, importedAt) VALUES (?, ?, ?, ?, ?)',
  );
  const markForRemoval = database.prepare('INSERT OR IGNORE INTO pending_evidence_removals (id) VALUES (?)');
  const forgetRemoval = database.prepare('DELETE FROM pending_evidence_removals WHERE id = ?');
  const removeRecord = database.prepare('DELETE FROM evidence WHERE caseId = ? AND id = ?');
  const markCaseForDeletion = database.prepare('INSERT OR IGNORE INTO pending_case_deletions (caseId) VALUES (?)');
  const findPendingCase = database.prepare('SELECT caseId FROM pending_case_deletions WHERE caseId = ?');
  const deleteCaseEvidence = database.prepare('DELETE FROM evidence WHERE caseId = ?');
  const deleteCase = database.prepare('DELETE FROM cases WHERE id = ?');
  const importsInProgress = new Set<string>();

  function finishCaseDeletion(caseId: string) {
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(caseId)) {
      throw new Error('Invalid case ID.');
    }
    rmSync(join(dataDirectory, 'evidence', caseId), { recursive: true, force: true });
    database.exec('BEGIN IMMEDIATE');
    try {
      deleteCaseEvidence.run(caseId);
      deleteCase.run(caseId);
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
  }

  for (const { caseId } of database.prepare('SELECT caseId FROM pending_case_deletions').all()) {
    try {
      finishCaseDeletion(caseId as string);
    } catch (error) {
      console.error('Could not finish deleting case:', error);
    }
  }

  function finishRemoval(caseId: string, id: string) {
    try {
      const checkpoint = join(dataDirectory, 'evidence', caseId, `processing-${id}.sqlite`);
      for (const suffix of ['', '-wal', '-shm', '-journal']) rmSync(checkpoint + suffix, { force: true });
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
    if (importsInProgress.has(caseId) || findPendingCase.get(caseId)) {
      throw new Error('Another operation is in progress for this case.');
    }
    importsInProgress.add(caseId);
    try {
      await requireImportConfiguration(caseId);
      const selection = await dialog.showOpenDialog(window, {
        title: 'Import evidence',
        properties: ['openFile', 'multiSelections'],
        filters: [{ name: 'Evidence files', extensions: Object.keys(evidenceFormats) }],
      });
      if (selection.canceled) return { files: [], errors: [] };
      requireCase(caseId);
      const configuration = await requireImportConfiguration(caseId);
      const result = await importFiles(caseId, selection.filePaths, configuration);
      if (result.files.length) notifyActivity(caseId);
      return result;
    } finally {
      importsInProgress.delete(caseId);
      publish({ caseId, kind: 'import finished' });
    }
  });

  async function importFiles(caseId: string, filePaths: string[], configuration: ImportConfiguration) {
    const files: EvidenceRecord[] = [];
    const errors: string[] = [];
    const directory = join(dataDirectory, 'evidence', caseId);
    const batchId = randomUUID();
    await mkdir(directory, { recursive: true });

    for (const [index, source] of filePaths.entries()) {
      const name = basename(source);
      publish({ caseId, kind: 'importing', name, position: index + 1, total: filePaths.length });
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
          database.exec('BEGIN IMMEDIATE');
          try {
            insert.run(record.id, caseId, name, record.format, record.importedAt);
            processing.enqueue(caseId, record.id, batchId, configuration);
            database.exec('COMMIT');
          } catch (error) {
            database.exec('ROLLBACK');
            throw error;
          }
        } catch (error) {
          await unlink(destination).catch(console.error);
          throw error;
        }
      } catch {
        errors.push(`${name}: could not save a local copy.`);
        continue;
      }
      files.push(record);
      publish({ caseId, kind: 'added', file: record });
      processing.schedule(caseId);
    }
    return { files, errors };
  }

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

  ipcMain.handle('evidence:remove', async (_event, caseId: unknown, id: unknown) => {
    requireCase(caseId);
    if (typeof id !== 'string') throw new Error('Evidence not found.');
    if (find.get(caseId, id)) {
      markForRemoval.run(id);
      await processing.cancel(caseId, id);
      finishRemoval(caseId, id);
      notifyActivity(caseId);
      publish({ caseId, kind: 'removed', id });
      processing.schedule(caseId);
    }
  });

  ipcMain.handle('cases:delete', async (_event, caseId: unknown) => {
    if (typeof caseId === 'string' && chatBusy(caseId)) {
      throw new Error('Wait for the chat request to finish, then try again.');
    }
    if (typeof caseId !== 'string') throw new Error('Case not found.');
    if (!findCase.get(caseId)) return;
    if (importsInProgress.has(caseId)) throw new Error('Wait for the evidence import to finish.');
    markCaseForDeletion.run(caseId);
    await processing.cancel(caseId);
    finishCaseDeletion(caseId);
  });
}
