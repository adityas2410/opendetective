import type { DatabaseSync } from 'node:sqlite';
import type { DiagnosticFilter, DiagnosticRow } from './processing.js';

export function createDiagnosticsStore(db: DatabaseSync) {
  // Keep existing processing history and its file deletion cascade intact.
  db.exec(`
    CREATE TABLE IF NOT EXISTS app_diagnostics (
      id INTEGER PRIMARY KEY, createdAt TEXT NOT NULL, component TEXT NOT NULL,
      event TEXT NOT NULL, caseId TEXT REFERENCES cases(id) ON DELETE CASCADE, details TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS app_diagnostics_time ON app_diagnostics(createdAt);
    CREATE INDEX IF NOT EXISTS processing_diagnostics_time ON processing_diagnostics(createdAt);
    CREATE INDEX IF NOT EXISTS app_diagnostics_scope ON app_diagnostics(component, caseId, id);
    CREATE TEMP VIEW IF NOT EXISTS diagnostic_history AS
      SELECT d.id, d.createdAt, 'Processing' AS component, d.stage, d.event, d.details,
             j.caseId, e.name AS fileName,
             CASE WHEN d.event LIKE '%failed' OR d.event LIKE '%.warning' THEN
               CASE WHEN j.status = 'complete' THEN 'resolved'
                    WHEN j.status = 'failed' AND d.id = (
                      SELECT max(f.id) FROM processing_diagnostics f
                      WHERE f.jobId = j.id AND (f.event LIKE '%.failed' OR f.event LIKE '%.warning')
                    ) THEN 'open'
                    ELSE 'history' END
             END AS resolution
      FROM processing_diagnostics d JOIN evidence_processing_jobs j ON j.id = d.jobId
      JOIN evidence e ON j.id = e.id
      UNION ALL
      SELECT a.id, a.createdAt, a.component, '', a.event, a.details, a.caseId, NULL,
        CASE WHEN a.event LIKE '%.failed' OR a.event LIKE '%.warning' THEN
          CASE WHEN EXISTS (
            SELECT 1 FROM app_diagnostics later
            WHERE later.component = a.component AND later.caseId IS a.caseId AND later.id > a.id
              AND CASE a.component
                WHEN 'Docker' THEN later.event = 'engine.ready'
                WHEN 'Neo4j' THEN later.event = 'connection.ready'
                WHEN 'Application' THEN later.event = 'app.started'
                WHEN 'Chat' THEN later.event = 'request.completed' AND
                  json_extract(later.details,'$.turnId') = json_extract(a.details,'$.turnId')
                WHEN 'Python' THEN later.event = 'worker.ready' AND
                  json_extract(later.details,'$.task') = json_extract(a.details,'$.task')
              END
          ) THEN 'resolved' ELSE 'open' END
        END FROM app_diagnostics a;
  `);
  const insert = db.prepare('INSERT INTO app_diagnostics(createdAt, component, event, caseId, details) VALUES (?,?,?,?,?)');
  function record(component: 'Application' | 'Chat' | 'Neo4j' | 'Docker' | 'Python', event: string,
    details: Record<string, string | number> = {}, caseId: string | null = null) {
    try {
      insert.run(new Date().toISOString(), component, event, caseId, JSON.stringify(details));
    } catch {
      console.warn('Could not save diagnostic event', component, event);
    }
  }

  // A successful reply clears a previous worker failure for this task and case.
  // Avoid writing a readiness event for every successful Python call.
  const lastWorkerEvent = db.prepare(`SELECT event FROM app_diagnostics
    WHERE component = 'Python' AND caseId IS ? AND json_extract(details, '$.task') = ?
    ORDER BY id DESC LIMIT 1`);
  function workerReady(task: string, caseId: string | null = null) {
    try {
      if (lastWorkerEvent.get(caseId, task)?.event === 'worker.failed') {
        record('Python', 'worker.ready', { task }, caseId);
      }
    } catch {
      console.warn('Could not check Python worker history', task);
    }
  }

  function list(filter: DiagnosticFilter) {
    const conditions: string[] = [];
    const values: string[] = [];
    if (filter.issuesOnly) conditions.push("d.resolution = 'open'");
    if (filter.component) {
      conditions.push('d.component = ?');
      values.push(filter.component);
    }
    if (filter.search) {
      conditions.push("instr(lower(coalesce(c.title,'') || ' ' || coalesce(d.fileName,'')), lower(?)) > 0");
      values.push(filter.search);
    }
    if (filter.day) {
      const start = new Date(filter.day + 'T00:00:00');
      const end = new Date(start);
      end.setDate(end.getDate() + 1);
      conditions.push('d.createdAt >= ? AND d.createdAt < ?');
      values.push(start.toISOString(), end.toISOString());
    }
    const rows = db.prepare(`
      SELECT d.*, c.title AS caseTitle FROM diagnostic_history d LEFT JOIN cases c ON c.id = d.caseId
      ${conditions.length ? 'WHERE ' + conditions.join(' AND ') : ''}
      ORDER BY d.createdAt DESC, d.id DESC LIMIT 201
    `).all(...values);
    return { more: rows.length > 200, events: rows.slice(0, 200).map(row => ({
      ...row, details: JSON.parse(row.details as string),
    })) as unknown as DiagnosticRow[] };
  }

  // Bound new app history without expiring existing evidence processing records.
  db.prepare('DELETE FROM app_diagnostics WHERE createdAt < ?').run(new Date(Date.now() - 30 * 86400000).toISOString());
  return { record, list, workerReady };
}
