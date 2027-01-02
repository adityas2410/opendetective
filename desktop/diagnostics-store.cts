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

  function cardShown(caseId: string, chatId: string, turnId: string) {
    // A chat may be mounted in multiple windows or reopened at a later date.
    db.prepare(`INSERT INTO app_diagnostics(createdAt,component,event,caseId,details)
      SELECT ?, 'Chat', 'graph.card.shown', c.caseId,
             json_object('chatId',g.chatId,'turnId',g.turnId,'findings',json_array_length(g.payload))
      FROM chat_graph_cards g JOIN case_chats c ON c.id=g.chatId
      WHERE c.caseId=? AND c.deleting=0 AND g.chatId=? AND g.turnId=? AND g.state='pending'
      AND NOT EXISTS (SELECT 1 FROM app_diagnostics a WHERE a.caseId=c.caseId
        AND a.event='graph.card.shown' AND json_extract(a.details,'$.chatId')=g.chatId
        AND json_extract(a.details,'$.turnId')=g.turnId)`).run(new Date().toISOString(), caseId, chatId, turnId);
  }

  function list(filter: DiagnosticFilter) {
    const conditions: string[] = [];
    const values: string[] = [];
    if (filter.issuesOnly) conditions.push("d.resolution = 'open'");
    if (filter.component) {
      conditions.push('d.component = ?');
      values.push(filter.component);
    }
    if (filter.chatId) {
      conditions.push("d.component = 'Chat' AND json_extract(d.details,'$.chatId') = ?");
      values.push(filter.chatId);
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
    const chats = db.prepare(`SELECT h.id, h.title, c.title AS caseTitle FROM case_chats h
      JOIN cases c ON c.id=h.caseId WHERE h.deleting=0 AND EXISTS (
        SELECT 1 FROM app_diagnostics a WHERE a.caseId=h.caseId AND a.component='Chat'
        AND json_extract(a.details,'$.chatId')=h.id)
      ORDER BY c.title,h.createdAt,h.id`).all() as unknown as { id: string; title: string; caseTitle: string }[];
    const titles = new Map(chats.map(chat => [chat.id, chat.title]));
    const events = rows.slice(0, 200).map(row => {
      const details = JSON.parse(row.details as string);
      return { ...row, details, chatTitle: row.component === 'Chat' ? titles.get(details.chatId) : undefined };
    }) as unknown as DiagnosticRow[];
    return { chats, more: rows.length > 200, events };
  }

  // Bound new app history without expiring existing evidence processing records.
  db.prepare('DELETE FROM app_diagnostics WHERE createdAt < ?').run(new Date(Date.now() - 30 * 86400000).toISOString());
  return { record, list, workerReady, cardShown };
}
