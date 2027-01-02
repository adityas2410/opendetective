import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { DiagnosticFilter, DiagnosticHistory, DiagnosticRow } from '../processing';

const initial: DiagnosticFilter = { issuesOnly: true, component: '', search: '', day: '', chatId: '' };

function EventRow({ row }: { row: DiagnosticRow }) {
  const { component, event, stage, fileName, caseTitle, createdAt, details } = row;
  const context = [caseTitle, row.chatTitle, fileName].filter(Boolean).join(' · ');
  const issue = row.resolution === 'open';
  return <details className="diagnostic-event">
    <summary>
      <span className={issue ? 'processing-failed' : ''}>{component} · {stage && stage + ' · '}<strong>{event.replaceAll('.', ' ')}</strong>
        {row.resolution === 'resolved' && ' · Resolved'}</span>
      <time dateTime={createdAt}>{new Date(createdAt).toLocaleString()}</time>
      {context && <div className="muted">{context}</div>}
    </summary>
    {Object.keys(details).length ? <dl>{Object.entries(details).map(([key, value]) =>
      <div key={key}><dt>{key}</dt><dd>{typeof value === 'object' ? JSON.stringify(value) : String(value)}</dd></div>
    )}</dl> : <p>No additional information recorded.</p>}
  </details>;
}

export function Diagnostics({ onClose }: { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [filter, setFilter] = useState(initial);
  const [result, setResult] = useState<DiagnosticHistory>();
  const [error, setError] = useState(false);
  const [chats, setChats] = useState<DiagnosticHistory['chats']>([]);
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  useEffect(() => {
    let active = true;
    const timer = setTimeout(() => {
      void window.evidenceProcessing.history(filter).then(data => {
        if (active) { setResult(data); setChats(data.chats ?? []); }
      }, () => { if (active) setError(true); });
    }, 150);
    return () => { active = false; clearTimeout(timer); };
  }, [filter]);

  function update(change: Partial<DiagnosticFilter>) {
    setError(false);
    setResult(undefined);
    setFilter({ ...filter, ...change });
  }
  return <dialog ref={dialog} className="remove-dialog diagnostics" aria-labelledby="diagnostics-title"
    onCancel={event => { event.preventDefault(); onClose(); }}>
    <div className="heading">
      <h2 id="diagnostics-title">Diagnostics</h2>
      <button className="secondary provider-close" aria-label="Close diagnostics" onClick={onClose}>×</button>
    </div>
    <div className="diagnostic-filters">
      <select aria-label="Event type" value={filter.issuesOnly ? 'issues' : 'all'}
        onChange={event => update({ issuesOnly: event.target.value === 'issues' })}>
        <option value="issues">Issues only</option><option value="all">All events</option>
      </select>
      <select aria-label="Component" value={filter.component} onChange={event => update({ component: event.target.value, chatId: '' })}>
        <option value="">All components</option>
        {['Application', 'Chat', 'Docker', 'Neo4j', 'Processing', 'Python'].map(name => <option key={name}>{name}</option>)}
      </select>
      <select aria-label="Chat" value={filter.chatId} onChange={event => {
        const chatId = event.target.value;
        update({ chatId, component: chatId ? 'Chat' : filter.component, issuesOnly: chatId ? false : filter.issuesOnly });
      }}>
        <option value="">All chats</option>
        {chats.map(chat => <option key={chat.id} value={chat.id}>{chat.caseTitle} / {chat.title}</option>)}
      </select>
      <input type="search" aria-label="Search by case or file" placeholder="Search by case or file" value={filter.search}
        onChange={event => update({ search: event.target.value })} />
      <input type="date" aria-label="Event date" value={filter.day} onChange={event => update({ day: event.target.value })} />
      <button className="secondary" onClick={() => update({})}>Refresh</button>
    </div>
    <div className="diagnostic-history" key={JSON.stringify(filter)}>
      {error ? <p role="alert">Could not load diagnostics. Select Refresh to retry.</p>
        : !result ? <p role="status">Loading diagnostics…</p>
        : !result.events.length ? <p role="status">{filter.issuesOnly ? 'No issues found.' : 'No events found.'}</p>
        : <>
          {result.more && <p>Showing the latest 200 matches. Narrow the filters to see older events.</p>}
          {result.events.map(row => <EventRow key={row.component + row.id} row={row} />)}
        </>}
    </div>
  </dialog>;
}
