import { useEffect, useRef, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { MAX_DESCRIPTION_LENGTH, MAX_TITLE_LENGTH, type CaseDetails, type CaseRecord, type CasesApi } from '../cases';
import type { EvidenceCitation } from '../evidence';
import { CaseTabs } from './case-tabs';
import { ConfirmationDialog } from './confirmation-dialog';
import { CaseChatSidebar } from './case-chat-sidebar';
import { ProviderSettingsDialog } from './provider-settings';
import type { Provider } from '../providers';
import './styles.css';

declare global {
  interface Window {
    cases: CasesApi;
  }
}

const activityDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

function CaseForm({ initial, onSave, onCancel }: {
  initial?: CaseDetails;
  onSave: (details: CaseDetails) => Promise<void>;
  onCancel: () => void;
}) {
  const [title, setTitle] = useState(initial?.title ?? '');
  const [description, setDescription] = useState(initial?.description ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || !title.trim() || !description.trim()) return;
    setSaving(true);
    setError('');
    try {
      await onSave({ title, description });
    } catch {
      setError('Could not save the case. Try again.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={save}>
      <label htmlFor="title">Case title</label>
      <input id="title" value={title} maxLength={MAX_TITLE_LENGTH} required autoFocus
        disabled={saving} onChange={(event) => setTitle(event.target.value)} />
      <label className="description-label" htmlFor="description">Investigation description</label>
      <textarea id="description" rows={4} value={description} maxLength={MAX_DESCRIPTION_LENGTH} required
        disabled={saving} onChange={(event) => setDescription(event.target.value)} />
      {error && <p role="alert">{error}</p>}
      <div className="actions">
        <button className="secondary" type="button" disabled={saving} onClick={onCancel}>Cancel</button>
        <button className="primary" disabled={saving || !title.trim() || !description.trim()}>
          {saving ? 'Saving…' : initial ? 'Save Changes' : 'Create Case'}
        </button>
      </div>
    </form>
  );
}

function App() {
  const [cases, setCases] = useState<CaseRecord[]>([]);
  const [caseQuery, setCaseQuery] = useState('');
  const [activeCase, setActiveCase] = useState<CaseRecord>();
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [confirmingDeletion, setConfirmingDeletion] = useState(false);
  const [deletingCase, setDeletingCase] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const [chatOpen, setChatOpen] = useState(false);
  const [openCitation, setOpenCitation] = useState<EvidenceCitation>();
  const [settingsProvider, setSettingsProvider] = useState<Provider>();
  const [providerRevision, setProviderRevision] = useState(0);
  const chatToggle = useRef<HTMLButtonElement>(null);
  const caseActionsButton = useRef<HTMLButtonElement>(null);
  const caseActions = useRef<HTMLDivElement>(null);

  function chooseCaseAction(action: () => void) {
    caseActions.current?.hidePopover();
    caseActionsButton.current?.focus();
    action();
  }

  function closeChat() {
    setChatOpen(false);
    chatToggle.current?.focus();
  }

  async function loadCases() {
    setLoading(true);
    setError('');
    try {
      setCases(await window.cases.list());
    } catch {
      setError('Could not load cases.');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadCases();
    return window.cases.onActivity((record) => {
      setCases((previous) => previous.map((entry) => entry.id === record.id ? record : entry));
    });
  }, []);

  async function createCase(details: CaseDetails) {
    const record = await window.cases.create(details);
    setCases((previous) => [record, ...previous]);
    setActiveCase(record);
    setCreating(false);
  }

  async function updateCase(caseId: string, details: CaseDetails) {
    const record = await window.cases.update(caseId, details);
    setCases((previous) => previous.map((entry) => entry.id === record.id ? record : entry));
    setActiveCase(record);
    setEditing(false);
  }

  async function deleteCase(record: CaseRecord) {
    if (deletingCase) return;
    setConfirmingDeletion(false);
    setDeletingCase(true);
    setDeleteError('');
    try {
      await window.cases.delete(record.id);
      setCases((previous) => previous.filter((entry) => entry.id !== record.id));
      setChatOpen(false);
      setOpenCitation(undefined);
      setActiveCase(undefined);
    } catch (failure) {
      const retryMessage = failure instanceof Error
        ? failure.message.match(/Wait for the (?:evidence import|chat request) to finish, then try again\./)?.[0]
        : undefined;
      setDeleteError(retryMessage
        ? retryMessage
        : 'Could not finish deleting this case. Try again.');
    } finally {
      setDeletingCase(false);
    }
  }

  const query = caseQuery.trim().toLocaleLowerCase();
  const visibleCases = cases
    .filter(({ title, description }) => title.toLocaleLowerCase().includes(query)
      || description.toLocaleLowerCase().includes(query))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.createdAt.localeCompare(a.createdAt)
      || a.id.localeCompare(b.id));

  return (
    <>
      <header className="topbar">
        <span>OpenDetective</span>
        {activeCase ? (
          <button ref={chatToggle} className="secondary chat-toggle" type="button"
            aria-expanded={chatOpen} aria-controls="case-chat"
            onClick={() => chatOpen ? closeChat() : setChatOpen(true)}>
            <svg width="18" height="18" viewBox="0 0 20 20" aria-hidden="true" fill="none"
              stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
              <rect x="2.5" y="3.5" width="15" height="13" rx="2" />
              {chatOpen && <path d="M13 4h2.5A1.5 1.5 0 0 1 17 5.5v9a1.5 1.5 0 0 1-1.5 1.5H13z" fill="currentColor" stroke="none" opacity=".28" />}
              <path d="M12.5 4v12" />
              <path d={chatOpen ? 'm6.5 8 2 2-2 2' : 'm8.5 8-2 2 2 2'} />
            </svg>
            {chatOpen ? 'Close Chat' : 'Open Chat'}
          </button>
        ) : <button className="secondary" type="button" onClick={() => setSettingsProvider('gemini')}>Settings</button>}
      </header>
      <main className={activeCase ? 'workspace-main' : undefined}>
        {activeCase ? (
          <section key={activeCase.id} className={`case-workspace-body${chatOpen ? ' with-chat' : ''}`}
            aria-labelledby="case-title">
              <div className="case-workspace-content">
                <div className="case-workspace-inner">
                <div className="heading case-toolbar">
                  <button className="secondary" disabled={deletingCase || editing} onClick={() => {
                    setDeleteError('');
                    setChatOpen(false);
                    setOpenCitation(undefined);
                    setActiveCase(undefined);
                  }}>← All Cases</button>
                  <button ref={caseActionsButton} className="secondary case-actions-toggle" type="button"
                    popoverTarget="case-actions" aria-label="Case Actions" title="Case Actions"
                    disabled={deletingCase || editing}>
                    <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true" fill="currentColor">
                      <circle cx="4" cy="10" r="1.5" />
                      <circle cx="10" cy="10" r="1.5" />
                      <circle cx="16" cy="10" r="1.5" />
                    </svg>
                  </button>
                  <div ref={caseActions} id="case-actions" className="case-actions" popover="auto">
                    <button type="button" onClick={() => chooseCaseAction(() => setEditing(true))}>Edit Case</button>
                    <button className="case-delete" type="button"
                      onClick={() => chooseCaseAction(() => setConfirmingDeletion(true))}>Delete Case</button>
                  </div>
                </div>
                <h1 id="case-title">{activeCase.title}</h1>
                {deleteError && <p role="alert">{deleteError}</p>}
                <p className="muted">Created <time dateTime={activeCase.createdAt}>
                  {new Date(activeCase.createdAt).toLocaleDateString(undefined, { dateStyle: 'long' })}
                </time></p>
                {editing ? (
                  <CaseForm initial={activeCase} onSave={(details) => updateCase(activeCase.id, details)}
                    onCancel={() => setEditing(false)} />
                ) : activeCase.description.trim() ? (
                  <p className="case-description">{activeCase.description}</p>
                ) : (
                  <div className="heading case-description-prompt">
                    <p className="muted">Add an investigation description to provide context for case analysis.</p>
                    <button className="secondary" type="button" disabled={deletingCase}
                      onClick={() => setEditing(true)}>Add Description</button>
                  </div>
                )}
                <CaseTabs caseId={activeCase.id} citation={openCitation} />
                </div>
              </div>
              <CaseChatSidebar caseId={activeCase.id} open={chatOpen} onClose={closeChat}
                onOpenCitation={(citation) => setOpenCitation({ ...citation })} onOpenProviders={setSettingsProvider}
                providerRevision={providerRevision} />
            {confirmingDeletion && <ConfirmationDialog title={`Delete “${activeCase.title}”?`}
              description="This permanently deletes the case and its saved copies of evidence. Your original files stay where they are."
              action="Delete Case" onCancel={() => setConfirmingDeletion(false)}
              onConfirm={() => void deleteCase(activeCase)} />}
          </section>
        ) : (
          <section aria-labelledby="case-list-title">
            <div className="heading">
              <h1 id="case-list-title">Cases</h1>
              {!creating && <button className="primary" disabled={loading || Boolean(error)}
                onClick={() => setCreating(true)}>New Case</button>}
            </div>
            {creating && <CaseForm onSave={createCase} onCancel={() => setCreating(false)} />}
            {error && <p role="alert">{error} {!creating &&
              <button className="secondary" onClick={() => void loadCases()}>Retry</button>}</p>}
            {loading && <p role="status" className="muted">Loading cases…</p>}
            {!loading && !error && cases.length === 0 && !creating && <p className="empty">No cases yet.</p>}
            {cases.length > 0 && (
              <>
                <input className="case-search" type="search" aria-label="Search cases" placeholder="Search cases"
                  value={caseQuery} onChange={(event) => setCaseQuery(event.target.value)} />
                {visibleCases.length ? (
                  <ul className="cases">
                    {visibleCases.map((record) => (
                      <li key={record.id}>
                        <button className="case case-list-row" disabled={creating} onClick={() => setActiveCase(record)}>
                          <span>{record.title}</span>
                          <span className="case-list-activity muted">
                            Last Updated <time dateTime={record.updatedAt}>{activityDate.format(new Date(record.updatedAt))}</time>
                          </span>
                          <span aria-hidden="true">→</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : <p className="empty" role="status">No matching cases.</p>}
              </>
            )}
          </section>
        )}
      </main>
      {settingsProvider && <ProviderSettingsDialog initialProvider={settingsProvider}
        onClose={() => setSettingsProvider(undefined)} onChange={() => setProviderRevision((revision) => revision + 1)} />}
    </>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
