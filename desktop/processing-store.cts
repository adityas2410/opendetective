import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { CaseProvider } from './cases.js';
import { preparationVersion, type ProcessedChunk, type ProcessingDiagnostic, type ProcessingJob, type ProcessingStatus } from './processing.js';

interface JobConfiguration {
  provider: CaseProvider;
  model: string;
  description: string;
}

type StoredJob = Omit<ProcessingJob, 'approved' | 'prepared'> & { approved: number; prepared: number };

export function createProcessingStore(database: DatabaseSync) {
  database.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS evidence_processing_jobs (
      id TEXT PRIMARY KEY NOT NULL REFERENCES evidence(id) ON DELETE CASCADE,
      caseId TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
      batchId TEXT NOT NULL,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      description TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('queued','preparing','awaiting approval','analyzing','complete','failed')),
      phase TEXT NOT NULL DEFAULT 'preparing',
      approved INTEGER NOT NULL CHECK (approved IN (0,1)),
      prepared INTEGER NOT NULL DEFAULT 0 CHECK (prepared IN (0,1)),
      preparationVersion INTEGER NOT NULL DEFAULT 1,
      completed INTEGER NOT NULL DEFAULT 0,
      total INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS processing_by_case ON evidence_processing_jobs(caseId, status);
    CREATE TABLE IF NOT EXISTS processing_diagnostics (
      id INTEGER PRIMARY KEY, jobId TEXT NOT NULL REFERENCES evidence_processing_jobs(id) ON DELETE CASCADE,
      createdAt TEXT NOT NULL, stage TEXT NOT NULL, event TEXT NOT NULL, details TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS processing_diagnostics_by_job ON processing_diagnostics(jobId, id);
    CREATE TABLE IF NOT EXISTS evidence_chunks (
      id TEXT PRIMARY KEY NOT NULL,
      evidenceId TEXT NOT NULL REFERENCES evidence_processing_jobs(id) ON DELETE CASCADE,
      chunkIndex INTEGER NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('text','media','csv')),
      text TEXT NOT NULL,
      start INTEGER NOT NULL,
      end INTEGER NOT NULL,
      sourceOffset INTEGER,
      analyzed INTEGER NOT NULL DEFAULT 0 CHECK (analyzed IN (0,1)),
      searchText TEXT NOT NULL DEFAULT '',
      computations TEXT NOT NULL DEFAULT '[]',
      UNIQUE(evidenceId, chunkIndex)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS evidence_findings (
      id TEXT PRIMARY KEY NOT NULL,
      chunkId TEXT NOT NULL REFERENCES evidence_chunks(id) ON DELETE CASCADE,
      ordinal INTEGER NOT NULL,
      payload TEXT NOT NULL,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      UNIQUE(chunkId, ordinal)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS evidence_search_chunks (
      id TEXT PRIMARY KEY NOT NULL, caseId TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
      evidenceId TEXT NOT NULL REFERENCES evidence(id) ON DELETE CASCADE,
      chunkId TEXT NOT NULL REFERENCES evidence_chunks(id) ON DELETE CASCADE,
      text TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL,
      findingIds TEXT NOT NULL, fingerprint TEXT NOT NULL,
      vector TEXT, indexed INTEGER NOT NULL DEFAULT 0 CHECK (indexed IN (0,1))
    ) STRICT;
    CREATE INDEX IF NOT EXISTS search_chunks_by_evidence ON evidence_search_chunks(evidenceId);
    CREATE TABLE IF NOT EXISTS graph_work (
      jobId TEXT PRIMARY KEY NOT NULL REFERENCES evidence_processing_jobs(id) ON DELETE CASCADE,
      baseRevision INTEGER NOT NULL, candidate TEXT NOT NULL, nextFinding INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE TABLE IF NOT EXISTS graph_publications (
      caseId TEXT PRIMARY KEY NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL DEFAULT 0, pendingJob TEXT, pendingJson TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS graph_cleanup (
      caseId TEXT PRIMARY KEY NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, error TEXT
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS queue_evidence_graph_cleanup BEFORE DELETE ON evidence
    WHEN EXISTS (SELECT 1 FROM evidence_search_chunks WHERE evidenceId=OLD.id)
      OR EXISTS (SELECT 1 FROM graph_publications WHERE caseId=OLD.caseId)
    BEGIN
      INSERT INTO graph_cleanup(caseId,deleted,error) VALUES (OLD.caseId,0,NULL)
      ON CONFLICT(caseId) DO UPDATE SET error=NULL;
    END;
    CREATE TRIGGER IF NOT EXISTS queue_case_graph_cleanup BEFORE DELETE ON cases
    WHEN EXISTS (SELECT 1 FROM graph_cleanup WHERE caseId=OLD.id) OR EXISTS (SELECT 1 FROM graph_publications WHERE caseId=OLD.id)
    BEGIN
      INSERT INTO graph_cleanup(caseId,deleted,error) VALUES (OLD.id,1,NULL)
      ON CONFLICT(caseId) DO UPDATE SET deleted=1,error=NULL;
    END;
    UPDATE evidence_processing_jobs SET status = CASE WHEN prepared = 1 AND approved = 0 THEN 'awaiting approval'
      ELSE 'queued' END WHERE status IN ('preparing','analyzing');
  `);
  if (!database.prepare('PRAGMA table_info(evidence_processing_jobs)').all().some(row => row.name === 'phase')) {
    // Only newly enqueued jobs belong to the complete processing workflow.
    database.exec('ALTER TABLE evidence_processing_jobs ADD COLUMN phase TEXT');
  }
  if (!database.prepare('PRAGMA table_info(evidence_chunks)').all().some((row) => row.name === 'computations')) {
    database.exec("ALTER TABLE evidence_chunks ADD COLUMN computations TEXT NOT NULL DEFAULT '[]'");
  }
  if (!database.prepare('PRAGMA table_info(evidence_processing_jobs)').all().some(row => row.name === 'preparationVersion')) {
    database.exec('ALTER TABLE evidence_processing_jobs ADD COLUMN preparationVersion INTEGER NOT NULL DEFAULT 1');
  }
  // Refresh local-only preparations after a change to the analysis plan. Any approved or
  // partially analyzed file retains its saved work and scope.
  const pendingPreparations = database.prepare(`SELECT j.id, j.preparationVersion, e.format
    FROM evidence_processing_jobs j JOIN evidence e ON e.id = j.id
    WHERE j.phase IS NOT NULL AND j.status = 'awaiting approval' AND j.approved = 0 AND j.completed = 0 AND j.prepared = 1`).all();
  const stalePreparations = pendingPreparations.filter(row => Number(row.preparationVersion) < preparationVersion(row.format as ProcessingJob['format']));
  if (stalePreparations.length) {
    const removeChunks = database.prepare('DELETE FROM evidence_chunks WHERE evidenceId = ?');
    const reset = database.prepare("UPDATE evidence_processing_jobs SET prepared = 0, total = 0, status = 'queued', error = NULL WHERE id = ?");
    database.exec('BEGIN IMMEDIATE');
    try {
      for (const { id } of stalePreparations) { removeChunks.run(id); reset.run(id); }
      database.exec('COMMIT');
    } catch (failure) {
      database.exec('ROLLBACK');
      throw failure;
    }
  }
  const active = `j.phase IS NOT NULL AND j.id NOT IN (SELECT id FROM pending_evidence_removals)
    AND j.caseId NOT IN (SELECT caseId FROM pending_case_deletions)`;
  const selection = `SELECT j.id, j.caseId, j.batchId, e.name, e.format, j.provider, j.model, j.description,
    j.status, j.phase, k.embeddingModel, j.approved, j.prepared, j.completed, j.total, j.error
    FROM evidence_processing_jobs j JOIN evidence e ON e.id = j.id AND e.caseId = j.caseId JOIN cases k ON k.id = j.caseId`;
  const find = database.prepare(`${selection} WHERE ${active} AND j.id = ?`);
  const list = database.prepare(`${selection} WHERE ${active} AND j.caseId = ? ORDER BY j.createdAt, j.id`);
  const next = database.prepare(`${selection} WHERE ${active} AND j.status = 'queued' ORDER BY j.createdAt, j.id LIMIT 1`);
  const insert = database.prepare(`INSERT INTO evidence_processing_jobs
    (id, caseId, batchId, provider, model, description, status, phase, approved, createdAt, updatedAt)
    SELECT id, caseId, ?, ?, ?, ?, 'queued', 'preparing', ?, ?, ? FROM evidence WHERE id = ? AND caseId = ?`);
  const stage = database.prepare('UPDATE evidence_processing_jobs SET status = ?, error = ?, updatedAt = ? WHERE id = ?');
  const attempt = database.prepare('UPDATE evidence_processing_jobs SET attempts = attempts + 1 WHERE id = ?');
  const chunks = database.prepare(`SELECT id, evidenceId, chunkIndex AS 'index', kind, text, start, end,
    sourceOffset AS offset, analyzed, searchText, computations FROM evidence_chunks WHERE evidenceId = ? ORDER BY chunkIndex`);
  const pendingStep = database.prepare(`SELECT kind, start, end FROM evidence_chunks
    WHERE evidenceId = ? AND analyzed = 0 ORDER BY chunkIndex LIMIT 1`);
  const chunkFindings = database.prepare('SELECT payload, provider, model FROM evidence_findings WHERE chunkId = ? ORDER BY ordinal');
  const diagnosticRows = database.prepare('SELECT id, createdAt, stage, event, details FROM processing_diagnostics WHERE jobId=? ORDER BY id DESC LIMIT 200');
  const addDiagnostic = database.prepare('INSERT INTO processing_diagnostics(jobId,createdAt,stage,event,details) VALUES (?,?,?,?,?)');
  const approveJob = database.prepare(`UPDATE evidence_processing_jobs SET approved = 1,
    status = CASE WHEN status = 'awaiting approval' THEN 'queued' ELSE status END, updatedAt = ?
    WHERE id = ? AND caseId = ? AND batchId = ? AND status <> 'complete'`);
  const retryJob = database.prepare(`UPDATE evidence_processing_jobs SET provider = ?, model = ?, description = ?,
    batchId = ?, approved = ?, status = CASE WHEN prepared = 1 AND ? = 0 THEN 'awaiting approval' ELSE 'queued' END,
    error = NULL, updatedAt = ? WHERE id = ? AND status = 'failed'`);

  function transaction<T>(operation: () => T): T {
    database.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      database.exec('COMMIT');
      return result;
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
  }

  function read(row: unknown): ProcessingJob | undefined {
    if (!row) return;
    const stored = row as StoredJob;
    return { ...stored, approved: Boolean(stored.approved), prepared: Boolean(stored.prepared) };
  }

  function get(id: string) { return read(find.get(id)); }
  const now = () => new Date().toISOString();

  return {
    enqueue(caseId: string, id: string, batchId: string, configuration: JobConfiguration) {
      const timestamp = now();
      const result = insert.run(batchId, configuration.provider, configuration.model, configuration.description,
        Number(configuration.provider === 'ollama'), timestamp, timestamp, id, caseId);
      if (!result.changes) throw new Error('Evidence not found for processing.');
    },
    get,
    hasEarlierProcessing(caseId: string) { return Boolean(database.prepare('SELECT 1 FROM evidence_processing_jobs WHERE caseId=? AND phase IS NULL LIMIT 1').get(caseId)); },
    list(caseId: string) {
      return list.all(caseId).map(row => {
        const job = read(row)!;
        const nextStep = pendingStep.get(job.id) as ProcessingJob['nextStep'];
        return { ...job, nextStep };
      });
    },
    claim() {
      const job = read(next.get());
      if (!job) return;
      const status: ProcessingStatus = job.prepared ? 'analyzing' : 'preparing';
      if (job.prepared && !job.approved) {
        stage.run('awaiting approval', null, now(), job.id);
        return;
      }
      stage.run(status, null, now(), job.id);
      attempt.run(job.id);
      return { ...job, status };
    },
    requeue(id: string) {
      const job = get(id);
      if (job && (job.status === 'preparing' || job.status === 'analyzing')) stage.run('queued', null, now(), id);
    },
    nextCleanup() { return database.prepare('SELECT caseId FROM graph_cleanup WHERE error IS NULL ORDER BY caseId LIMIT 1').get() as { caseId: string } | undefined; },
    failCleanup(caseId: string, error: string) { database.prepare('UPDATE graph_cleanup SET error=? WHERE caseId=?').run(error, caseId); },
    cleanupError(caseId: string) { return database.prepare('SELECT error FROM graph_cleanup WHERE caseId=?').get(caseId)?.error as string | undefined; },
    cleanupPending(caseId: string) { return Boolean(database.prepare('SELECT 1 FROM graph_cleanup WHERE caseId=?').get(caseId)); },
    cleanupCount() { return Number(database.prepare('SELECT count(*) AS n FROM graph_cleanup').get()!.n); },
    retryCleanup(caseId?: string) {
      if (caseId) database.prepare('UPDATE graph_cleanup SET error=NULL WHERE caseId=?').run(caseId);
      else database.exec('UPDATE graph_cleanup SET error=NULL');
    },
    reconcileGraph(caseId: string) {
      if (!database.prepare('SELECT 1 FROM graph_publications WHERE caseId=? AND revision>0').get(caseId)) throw new Error('Analyze evidence to create a graph first.');
      database.prepare(`INSERT INTO graph_cleanup(caseId,deleted,error) VALUES (?,0,NULL)
        ON CONFLICT(caseId) DO UPDATE SET error=NULL`).run(caseId);
    },
    fail(id: string, error: string) {
      const job = get(id);
      if (job && (job.status === 'preparing' || job.status === 'analyzing')) {
        stage.run('failed', error, now(), id);
        addDiagnostic.run(id, now(), job.phase, 'job.failed', JSON.stringify({ provider: job.provider, model: job.model }));
      }
    },
    cancel(caseId: string, id: string) {
      const job = get(id);
      if (!job || job.caseId !== caseId || !['queued', 'preparing', 'analyzing'].includes(job.status)) return false;
      stage.run('failed', 'Processing canceled. Retry to continue from saved work.', now(), id);
      return true;
    },
    approve(caseId: string, batchId: string, ids: string[]) {
      transaction(() => {
        for (const id of new Set(ids)) {
          const job = get(id);
          if (!job || job.caseId !== caseId || job.batchId !== batchId) throw new Error('Processing scope changed. Review the batch again.');
          approveJob.run(now(), id, caseId, batchId);
        }
      });
    },
    retry(caseId: string, id: string, configuration: JobConfiguration) {
      const job = get(id);
      if (!job || job.caseId !== caseId || job.status !== 'failed') throw new Error('This processing job cannot be retried.');
      const changed = job.provider !== configuration.provider || job.model !== configuration.model || job.description !== configuration.description;
      const approved = Number(configuration.provider === 'ollama' || (!changed && job.approved));
      retryJob.run(configuration.provider, configuration.model, configuration.description,
        changed ? randomUUID() : job.batchId, approved, approved, now(), id);
    },
    details(caseId: string, id: string): ProcessedChunk[] {
      if (get(id)?.caseId !== caseId) return [];
      return chunks.all(id).map((row) => ({ ...row, analyzed: Boolean(row.analyzed), computations: JSON.parse(row.computations as string),
        findings: chunkFindings.all(row.id).map((finding) => ({ ...JSON.parse(finding.payload as string),
          provider: finding.provider, model: finding.model })) })) as unknown as ProcessedChunk[];
    },
    diagnostics(caseId: string, id: string): ProcessingDiagnostic[] {
      if (get(id)?.caseId !== caseId) return [];
      return diagnosticRows.all(id).map(row => ({ ...row, details: JSON.parse(row.details as string) })) as unknown as ProcessingDiagnostic[];
    },
  };
}
