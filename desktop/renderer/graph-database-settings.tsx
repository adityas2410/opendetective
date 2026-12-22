import { useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import type { GraphDatabaseApi, GraphDatabaseChoice, GraphDatabaseStatus } from '../graph';

declare global { interface Window { graphDatabase: GraphDatabaseApi } }

export function GraphDatabaseSettings({ status, onClose }: { status: GraphDatabaseStatus; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [mode, setMode] = useState<'managed' | 'existing'>(status.mode ?? 'managed');
  const [uri, setUri] = useState(status.mode === 'existing' ? status.uri ?? '' : 'bolt://127.0.0.1:7687');
  const [database, setDatabase] = useState(status.database ?? 'neo4j');
  const [username, setUsername] = useState(status.username ?? 'neo4j');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState<'setup' | 'test' | 'retry' | null>(null);
  const busy = saving !== null || status.state === 'starting';
  const sameConnection = status.mode === mode && (mode === 'managed' ||
    (uri === status.uri && database === status.database && username === status.username && !password));
  const action = sameConnection && status.state === 'ready' ? 'test' :
    sameConnection && status.state === 'failed' && status.uri ? 'retry' : 'setup';
  const activeAction = saving ?? action;
  const actionLabel = busy ? activeAction === 'test' ? 'Testing connection…' : activeAction === 'retry' ? 'Connecting…' : 'Setting up…' :
    action === 'test' ? 'Test connection' : action === 'retry' ? 'Retry connection' : mode === 'managed' ? 'Set up local database' : 'Connect database';

  useLayoutEffect(() => { const element = dialog.current; element?.showModal(); return () => element?.close(); }, []);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setSaving(action); setError('');
    const choice: GraphDatabaseChoice = mode === 'managed' ? { mode } : { mode, uri, database, username, password };
    try {
      const result = action === 'test' ? await window.graphDatabase.testConnection() :
        action === 'retry' ? await window.graphDatabase.retry() : await window.graphDatabase.configure(choice);
      if (result.state === 'ready') setPassword('');
    } catch (failure) { setError(failure instanceof Error ? failure.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') : 'Could not connect to Neo4j.'); }
    finally { setSaving(null); }
  }

  return <dialog ref={dialog} className="remove-dialog provider-dialog graph-settings" onCancel={event => { event.preventDefault(); onClose(); }} aria-labelledby="graph-settings-title">
    <div className="heading"><h2 id="graph-settings-title">Graph database</h2><button className="secondary provider-close" type="button" aria-label="Close graph settings" title="Close settings" onClick={onClose}>×</button></div>
    <p className="muted">OpenDetective uses Neo4j for local knowledge graphs and evidence search.</p>
    <div className={`graph-db-status ${status.state}`} role="status">
      <strong><i className={`graph-db-indicator ${status.state}`} aria-hidden="true" />{status.state === 'ready' ? `Connected · Neo4j ${status.version ?? ''}` : status.state === 'starting' ? 'Connecting…' : status.state === 'failed' ? 'Connection unavailable' : 'Setup required'}</strong>
      {status.uri && <p>{status.uri}</p>}{status.message && <p>{status.message}</p>}
      {Boolean(status.pendingCleanup) && <p>{status.pendingCleanup} pending graph cleanup {status.pendingCleanup === 1 ? 'job' : 'jobs'}</p>}
    </div>
    <form onSubmit={submit} className="provider-settings-form">
      <label className="graph-option"><input type="radio" name="graph-mode" checked={mode === 'managed'} disabled={busy} onChange={() => setMode('managed')} />
        <span><strong>Managed local database</strong><br/><span className="muted">OpenDetective starts Neo4j using Docker and stops it when the app closes. Case data is kept in a local volume.</span></span></label>
      <label className="graph-option"><input type="radio" name="graph-mode" checked={mode === 'existing'} disabled={busy} onChange={() => setMode('existing')} />
        <span><strong>Connect an existing local Neo4j database</strong><br/><span className="muted">Use a running instance from Neo4j Desktop or another local installation.</span></span></label>
      {mode === 'managed' && status.state !== 'ready' && <button className="secondary" type="button" onClick={() => void window.graphDatabase.openInstallationGuide()}>Docker installation guide</button>}
      {mode === 'existing' && <fieldset disabled={busy} className="graph-connection-fields">
        <label>Connection URI<input value={uri} onChange={event => setUri(event.target.value)} required /></label>
        <label>Database name<input value={database} onChange={event => setDatabase(event.target.value)} required /></label>
        <label>Username<input value={username} onChange={event => setUsername(event.target.value)} required /></label>
        <label>Password<input value={password} onChange={event => setPassword(event.target.value)} type="password" autoComplete="off" required={action === 'setup'} /></label>
      </fieldset>}
      {error && <p role="alert">{error}</p>}
      <div className="actions">
        {status.mode && action !== 'retry' && (status.state === 'failed' || Boolean(status.pendingCleanup)) && <button type="button" className="secondary" disabled={busy} onClick={() => void window.graphDatabase.retry()}>Retry connection and cleanup</button>}
        <button className="primary" type="submit" disabled={busy}>{actionLabel}</button>
      </div>
    </form>
  </dialog>;
}
