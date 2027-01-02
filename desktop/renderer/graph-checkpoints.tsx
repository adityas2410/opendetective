import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { CaseGraph, CheckpointRequest, GraphCheckpoint } from '../graph';

export interface Preview {
  entry: GraphCheckpoint;
  graph: CaseGraph;
}

type Prompt = { action: 'save' } | { action: 'restore' | 'delete' | 'rename'; entry: GraphCheckpoint };

function message(error: unknown) {
  return error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': Error: /, '')
    : 'Unable to access graph checkpoints.';
}

export function GraphCheckpoints({ caseId, revision, visible, refresh, preview, onPreview, children, summary, tools }: {
  caseId: string; revision: number; visible: boolean; refresh: number; preview?: Preview;
  onPreview: (value?: Preview) => void; children: ReactNode; summary: ReactNode; tools: ReactNode;
}) {
  const [entries, setEntries] = useState<GraphCheckpoint[]>([]);
  const [open, setOpen] = useState(false);
  const [prompt, setPrompt] = useState<Prompt>();
  const [reviewedRevision, setReviewedRevision] = useState(revision);
  const [name, setName] = useState('');
  const [failure, setFailure] = useState('');
  const [busy, setBusy] = useState(false);
  const modal = useRef<HTMLDialogElement>(null);
  const sequence = useRef(0);
  const isCurrent = (item: GraphCheckpoint) => item.baseRevision === revision;
  const current = entries.find(isCurrent);
  const applying = entries.find(item => item.restoring);
  const target = prompt && 'entry' in prompt ? prompt.entry : undefined;
  const switching = prompt?.action === 'restore';
  const renaming = prompt?.action === 'rename';
  const revisionChanged = !renaming && reviewedRevision !== revision;
  const previewEntry = entries.find(item => item.id === preview?.entry.id) ?? preview?.entry;
  const dirty = switching && !current && !target?.restoring;

  useEffect(() => {
    if (!visible && entries.length && !preview) return;
    const id = ++sequence.current;
    void window.knowledgeGraph.checkpoints(caseId, { action: 'list' }).then(result => {
      if (sequence.current === id) {
        setEntries(result.entries);
        if (preview && !result.entries.some(item => item.id === preview.entry.id)) onPreview();
      }
    }, err => { if (sequence.current === id) setFailure(message(err)); });
    return () => { sequence.current++; };
  }, [caseId, revision, refresh, visible, open, preview, onPreview]);

  useEffect(() => {
    if (prompt) modal.current?.showModal();
    else modal.current?.close();
  }, [prompt]);

  function ask(value: Prompt) {
    setName(value.action === 'rename' ? value.entry.name : '');
    setFailure('');
    setReviewedRevision(revision);
    setPrompt(value);
  }

  async function perform(request: CheckpointRequest) {
    setBusy(true);
    setFailure('');
    const id = ++sequence.current;
    try {
      const result = await window.knowledgeGraph.checkpoints(caseId, { ...request, revision: prompt ? reviewedRevision : revision, name });
      if (id !== sequence.current && request.action === 'preview') return;
      setEntries(result.entries);
      setPrompt(undefined);
      if (result.preview) {
        const entry = result.entries.find(row => row.id === request.checkpointId);
        if (entry) onPreview({ entry, graph: result.preview });
      } else if (request.action === 'restore' || (request.action === 'delete' && request.checkpointId === preview?.entry.id)) {
        onPreview();
      }
      if (request.action === 'save') setOpen(true);
    } catch (err) {
      setFailure(message(err));
      const latest = await window.knowledgeGraph.checkpoints(caseId, { action: 'list' }).catch(() => undefined);
      if (latest) {
        setEntries(latest.entries);
        if (preview && !latest.entries.some(row => row.id === preview.entry.id)) onPreview();
        if ((target && !latest.entries.some(row => row.id === target.id)) || latest.entries.some(row => row.restoring)) {
          setPrompt(undefined);
        }
      }
    } finally { setBusy(false); }
  }

  const date = (entry: GraphCheckpoint) => new Date(entry.created).toLocaleString();
  return <>
    <div className="graph-toolbar">
      <div className="checkpoint-status">
        <strong>{previewEntry ? 'Preview · ' + previewEntry.name : 'Current'}</strong>
        <p className="muted">{previewEntry ? date(previewEntry) + ' · Read only' :
          current ? current.name : entries.length ? 'Changes since checkpoint' : 'No saved checkpoints'}</p>
        {summary}
      </div>
      <div className="graph-actions">
        {preview ? <button className="primary" onClick={() => onPreview()}>Back to current</button>
          : <button className="primary" disabled={!revision || busy || !!applying}
            onClick={() => ask({ action: 'save' })}>Checkpoint</button>}
        <button className="secondary" aria-expanded={open} onClick={() => setOpen(!open)}>Checkpoints ({entries.length})</button>
        {tools}
      </div>
    </div>
    {failure && !prompt && <p role="alert" className="graph-error">{failure}</p>}
    {applying && <p role="status">Restore pending for {applying.name}. <button className="secondary" disabled={busy}
      onClick={() => void perform({ action: 'restore', checkpointId: applying.id })}>Retry restore</button></p>}
    <div className={open ? 'graph-workbench browsing' : 'graph-workbench'}>
      <div className="graph-surface">{children}</div>
      {open && <aside className="checkpoint-list" aria-label="Saved checkpoints">
        <strong>Checkpoints</strong>
        <button className="checkpoint-entry" aria-pressed={!preview} disabled={busy} onClick={() => onPreview()}>
          Current graph<small>{current?.name ?? 'Working copy'}</small>
        </button>
        {!entries.length && <p className="muted">Choose Checkpoint to save a copy of the current graph.</p>}
        {entries.map(entry => <div key={entry.id} className="checkpoint-row">
          <button className="checkpoint-entry" disabled={busy} aria-pressed={preview?.entry.id === entry.id}
            onClick={() => void perform({ action: 'preview', checkpointId: entry.id })}>
            {entry.name}<small>{date(entry)}</small>
            {isCurrent(entry) && <small>Current</small>}
          </button>
          <div className="graph-actions">
            <button className="secondary" disabled={busy || !!applying || isCurrent(entry)}
              onClick={() => ask({ action: 'restore', entry })}>Restore</button>
            <button className="secondary" disabled={busy || !!entry.restoring}
              onClick={() => ask({ action: 'rename', entry })}>Rename</button>
            <button className="secondary" disabled={busy || !!entry.restoring}
              onClick={() => ask({ action: 'delete', entry })}>Delete</button>
          </div>
        </div>)}
      </aside>}
    </div>
    <dialog className="remove-dialog checkpoint-dialog" ref={modal} aria-labelledby="checkpoint-title"
      onCancel={event => { event.preventDefault(); if (!busy) setPrompt(undefined); }}>
      <h2 id="checkpoint-title">{renaming ? 'Rename checkpoint' : switching ? 'Restore checkpoint?' : target ? 'Delete checkpoint?' : 'Save checkpoint'}</h2>
      {target && !renaming && <p><strong>{target.name}</strong><br />{date(target)}</p>}
      {switching && <p>{dirty ? 'The current graph has changes. Save a checkpoint first or discard those changes when the restore succeeds.' :
        'This checkpoint will become the current graph.'} Later imports and edits will build on it.</p>}
      {prompt?.action === 'delete' && <p>This permanently removes the saved copy. The current graph and evidence stay intact.</p>}
      {(dirty || renaming || prompt?.action === 'save') && <label>
        {renaming ? 'Checkpoint name' : 'Checkpoint name (optional)'}
        <input value={name} maxLength={120} placeholder={renaming ? undefined : 'Use current date and time'}
          onChange={e => setName(e.target.value)} />
      </label>}
      {revisionChanged && <p role="alert">The current graph changed. Cancel and review the latest graph.</p>}
      {failure && <p role="alert">{failure}</p>}
      <div className="actions">
        <button disabled={busy} className="secondary" onClick={() => setPrompt(undefined)}>Cancel</button>
        {dirty && <button className="danger" disabled={busy || revisionChanged} onClick={() => void perform({
          action: 'restore', choice: 'discard', checkpointId: target?.id })}>Discard and restore</button>}
        {prompt && <button className={prompt.action === 'delete' ? 'danger' : 'primary'}
          disabled={busy || revisionChanged || (renaming && !name.trim())}
          onClick={() => void perform({ action: prompt.action, checkpointId: target?.id, choice: dirty ? 'save' : 'clean' })}>
          {busy ? 'Working…' : switching ? dirty ? 'Save and restore' : 'Restore' : renaming ? 'Save name' : target ? 'Delete' : 'Save checkpoint'}
        </button>}
      </div>
    </dialog>
  </>;
}
