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
    CREATE TEMP VIEW IF NOT EXISTS diagnostic_history AS
      SELECT d.id, d.createdAt, 'Processing' AS component, d.stage, d.event, d.details,
             e.caseId, e.name AS fileName
      FROM processing_diagnostics d JOIN evidence e ON d.jobId = e.id
      UNION ALL
      SELECT id, createdAt, component, '', event, details, caseId, NULL FROM app_diagnostics;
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

  function list(filter: DiagnosticFilter) {
    const conditions: string[] = [];
    const values: string[] = [];
    if (filter.issuesOnly) conditions.push("(d.event LIKE '%.failed' OR d.event LIKE '%.warning')");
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
  return { record, list };
}
