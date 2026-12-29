import { useEffect, useRef, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { MAX_DESCRIPTION_LENGTH, MAX_TITLE_LENGTH, caseModelConfiguration, type CaseDetails,
  type CaseModelConfiguration, type CaseRecord, type CasesApi } from '../cases';
import type { EvidenceCitation } from '../evidence';
import { CaseTabs } from './case-tabs';
import { ConfirmationDialog } from './confirmation-dialog';
import { CaseChatSidebar } from './case-chat-sidebar';
import { CaseModelFields } from './case-models';
import { ProviderSettingsDialog } from './provider-settings';
import { GraphDatabaseSettings } from './graph-database-settings';
import { Diagnostics } from './diagnostics';
import type { GraphDatabaseStatus, GraphReference, GraphUpdate } from '../graph';
import type { Provider } from '../providers';
import './styles.css';

declare global {
  interface Window {
    cases: CasesApi;
  }
}

const activityDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

function saveError(failure: unknown) {
  return failure instanceof Error
    ? failure.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')
    : 'Could not save changes. Try again.';
}

function CaseForm({ initial, onSave, onCancel, onOpenProviders, providerRevision }: {
  initial?: CaseDetails;
  onSave: (details: CaseDetails, configuration?: CaseModelConfiguration) => Promise<void>;
  onCancel: () => void;
  onOpenProviders: (provider: Provider) => void;
  providerRevision: number;
}) {
  const [title, setTitle] = useState(initial?.title ?? '');
  const [description, setDescription] = useState(initial?.description ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [configuration, setConfiguration] = useState<CaseModelConfiguration>();
  const canSave = !saving && title.trim() && description.trim() && (initial || configuration);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSave) return;
    setSaving(true);
    setError('');
    try {
      await onSave({ title, description }, configuration);
    } catch (failure) {
      setError(saveError(failure));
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
      {!initial && <CaseModelFields disabled={saving} providerRevision={providerRevision}
        onOpenProviders={onOpenProviders} onSelection={setConfiguration} />}
      {error && <p role="alert">{error}</p>}
      <div className="actions">
        <button className="secondary" type="button" disabled={saving} onClick={onCancel}>Cancel</button>
        <button className="primary" disabled={!canSave}>
          {saving ? 'Saving…' : initial ? 'Save Changes' : 'Create Case'}
        </button>
      </div>
    </form>
  );
}

function CaseModelForm({ initial, onSave, onCancel, onOpenProviders, providerRevision }: {
  initial: CaseModelConfiguration;
  onSave: (configuration: CaseModelConfiguration) => Promise<void>;
  onCancel: () => void;
  onOpenProviders: (provider: Provider) => void;
  providerRevision: number;
}) {
  const [configuration, setConfiguration] = useState<CaseModelConfiguration>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const canSave = !saving && configuration && configuration.investigationModel !== initial.investigationModel;

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSave) return;
    setSaving(true);
    setError('');
    try {
      await onSave(configuration);
    } catch (failure) {
      setError(saveError(failure));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={save} className="case-model-form">
      <CaseModelFields initial={initial} disabled={saving} providerRevision={providerRevision}
        onOpenProviders={onOpenProviders} onSelection={setConfiguration} />
      {error && <p role="alert">{error}</p>}
      <div className="actions">
        <button className="secondary" type="button" disabled={saving} onClick={onCancel}>Cancel</button>
        <button className="primary" disabled={!canSave}>{saving ? 'Saving…' : 'Save Changes'}</button>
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
  const [editingModels, setEditingModels] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [confirmingDeletion, setConfirmingDeletion] = useState(false);
  const [deletingCase, setDeletingCase] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const [chatOpen, setChatOpen] = useState(false);
  const [openCitation, setOpenCitation] = useState<EvidenceCitation>();
  const [settingsProvider, setSettingsProvider] = useState<Provider>();
  const [providerRevision, setProviderRevision] = useState(0);
  const [graphSettings, setGraphSettings] = useState(false);
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const [graphStatus, setGraphStatus] = useState<GraphDatabaseStatus>({ state: 'unconfigured' });
  const [graphNotice, setGraphNotice] = useState<GraphUpdate>();
  const [graphTarget, setGraphTarget] = useState<{ caseId: string; item?: GraphReference }>();
  const chatToggle = useRef<HTMLButtonElement>(null);
  const caseActionsButton = useRef<HTMLButtonElement>(null);
  const caseActions = useRef<HTMLDivElement>(null);
  const settingsButton = useRef<HTMLButtonElement>(null);
  const settingsMenu = useRef<HTMLDivElement>(null);

  function chooseCaseAction(action: () => void) {
    caseActions.current?.hidePopover();
    caseActionsButton.current?.focus();
    action();
  }

  function chooseSettings(action: () => void) {
    settingsMenu.current?.hidePopover();
    settingsButton.current?.focus();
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

  useEffect(() => {
    let current = true;
    void window.graphDatabase.status().then(status => { if (current) setGraphStatus(status); });
    const status = window.graphDatabase.onChange(setGraphStatus);
    const updates = window.knowledgeGraph.onUpdate(setGraphNotice);
    return () => { current = false; status(); updates(); };
  }, []);

  function openGraph(caseId: string, item?: GraphReference) {
    const record = cases.find(item => item.id === caseId);
    if (!record) return;
    setActiveCase(record); setOpenCitation(undefined); setGraphNotice(undefined);
    setGraphTarget({ caseId, item });
  }

  useEffect(() => window.knowledgeGraph.onOpen(openGraph), [cases]);

  async function createCase(details: CaseDetails, configuration?: CaseModelConfiguration) {
    if (!configuration) throw new Error('Choose the case provider and models.');
    const record = await window.cases.create({ ...details, ...configuration });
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

  async function updateModels(caseId: string, configuration: CaseModelConfiguration) {
    const record = await window.cases.updateModels(caseId, configuration);
    setCases((previous) => previous.map((entry) => entry.id === record.id ? record : entry));
    setActiveCase(record);
    setEditingModels(false);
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
  const activeConfiguration = activeCase && caseModelConfiguration(activeCase);
  const graphStatusLabel = { ready: 'Connected', starting: 'Connecting', failed: 'Unavailable', unconfigured: 'Set up' }[graphStatus.state];
  const visibleCases = cases
    .filter(({ title, description }) => title.toLocaleLowerCase().includes(query)
      || description.toLocaleLowerCase().includes(query))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.createdAt.localeCompare(a.createdAt)
      || a.id.localeCompare(b.id));

  return (
    <>
      <header className="topbar">
        <span>OpenDetective</span>
        <div className="topbar-actions">
        {activeCase && (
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
        )}
        <button ref={settingsButton} className="secondary settings-toggle" type="button" popoverTarget="settings-menu">
          Settings
          <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="m4 6 4 4 4-4" /></svg>
        </button>
        <div ref={settingsMenu} id="settings-menu" className="case-actions settings-menu" popover="auto">
          <button type="button" onClick={() => chooseSettings(() => setSettingsProvider('gemini'))}>API providers</button>
          <button type="button" aria-label="Graph database" onClick={() => chooseSettings(() => setGraphSettings(true))}>
            <span>Graph database</span><span className="settings-graph-status muted"><i className={`graph-db-indicator ${graphStatus.state}`} aria-hidden="true" />{graphStatusLabel}</span>
          </button>
          <button type="button" onClick={() => chooseSettings(() => setShowDiagnostics(true))}>Diagnostics</button>
        </div>
        </div>
      </header>
      <main className={activeCase ? 'workspace-main' : undefined}>
        {activeCase ? (
          <section key={activeCase.id} className={`case-workspace-body${chatOpen ? ' with-chat' : ''}`}
            aria-labelledby="case-title">
              <div className="case-workspace-content">
                <div className="case-workspace-inner">
                <div className="heading case-toolbar">
                  <button className="secondary" disabled={deletingCase || editing || editingModels} onClick={() => {
                    setDeleteError('');
                    setChatOpen(false);
                    setOpenCitation(undefined);
                    setActiveCase(undefined);
                  }}>← All Cases</button>
                  <button ref={caseActionsButton} className="secondary case-actions-toggle" type="button"
                    popoverTarget="case-actions" aria-label="Case Actions" title="Case Actions"
                    disabled={deletingCase || editing || editingModels}>
                    <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true" fill="currentColor">
                      <circle cx="4" cy="10" r="1.5" />
                      <circle cx="10" cy="10" r="1.5" />
                      <circle cx="16" cy="10" r="1.5" />
                    </svg>
                  </button>
                  <div ref={caseActions} id="case-actions" className="case-actions" popover="auto">
                    <button type="button" onClick={() => chooseCaseAction(() => setEditing(true))}>Edit Case</button>
                    <button type="button" disabled={!activeConfiguration}
                      onClick={() => chooseCaseAction(() => setEditingModels(true))}>Model configuration</button>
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
                    onCancel={() => setEditing(false)} onOpenProviders={setSettingsProvider} providerRevision={providerRevision} />
                ) : activeCase.description.trim() ? (
                  <p className="case-description">{activeCase.description}</p>
                ) : (
                  <div className="heading case-description-prompt">
                    <p className="muted">Add an investigation description to provide context for case analysis.</p>
                    <button className="secondary" type="button" disabled={deletingCase}
                      onClick={() => setEditing(true)}>Add Description</button>
                  </div>
                )}
                {editingModels && activeConfiguration && (
                  <CaseModelForm initial={activeConfiguration} onSave={(configuration) => updateModels(activeCase.id, configuration)}
                    onCancel={() => setEditingModels(false)} onOpenProviders={setSettingsProvider} providerRevision={providerRevision} />
                )}
                {graphStatus.state !== 'ready' && <div className="graph-setup-banner"><span>Connect a local graph database to import and index evidence.</span>
                  <button className="secondary" type="button" onClick={() => setGraphSettings(true)}>Graph database settings</button></div>}
                <CaseTabs caseId={activeCase.id} importEnabled={Boolean(activeConfiguration && activeCase.description.trim() && graphStatus.state === 'ready')} citation={openCitation}
                  openGraphRequest={graphTarget?.caseId === activeCase.id ? graphTarget : undefined}
                  onOpenCitation={(citation) => setOpenCitation({ ...citation })} />
                </div>
              </div>
              <CaseChatSidebar caseId={activeCase.id} open={chatOpen} onClose={closeChat}
                onOpenCitation={(citation) => setOpenCitation({ ...citation })}
                onOpenGraph={item => {
                  if (item.caseId !== activeCase.id) return;
                  if (window.matchMedia('(max-width: 880px)').matches) setChatOpen(false);
                  openGraph(activeCase.id, item);
                }}
                providerRevision={providerRevision} />
            {confirmingDeletion && <ConfirmationDialog title={`Delete “${activeCase.title}”?`}
              description="This permanently deletes the case and its saved copies of evidence. Your original files stay where they are."
              action="Delete Case" onCancel={() => setConfirmingDeletion(false)}
              onConfirm={() => void deleteCase(activeCase)} />}
          </section>
        ) : (
          <section aria-labelledby="case-list-title">
            <div className="heading">
              <h1 id="case-list-title">{creating ? 'New Case' : 'Cases'}</h1>
              {!creating && <button className="primary" disabled={loading || Boolean(error)}
                onClick={() => setCreating(true)}>New Case</button>}
            </div>
            {creating && <CaseForm onSave={createCase} onCancel={() => setCreating(false)}
              onOpenProviders={setSettingsProvider} providerRevision={providerRevision} />}
            {error && <p role="alert">{error} {!creating &&
              <button className="secondary" onClick={() => void loadCases()}>Retry</button>}</p>}
            {loading && <p role="status" className="muted">Loading cases…</p>}
            {!loading && !error && cases.length === 0 && !creating && <p className="empty">No cases yet.</p>}
            {!creating && cases.length > 0 && (
              <>
                <input className="case-search" type="search" aria-label="Search cases" placeholder="Search cases"
                  value={caseQuery} onChange={(event) => setCaseQuery(event.target.value)} />
                {visibleCases.length ? (
                  <ul className="cases">
                    {visibleCases.map((record) => (
                      <li key={record.id}>
                        <button className="case case-list-row" onClick={() => setActiveCase(record)}>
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
      {graphSettings && <GraphDatabaseSettings status={graphStatus} onClose={() => setGraphSettings(false)} />}
      {showDiagnostics && <Diagnostics onClose={() => setShowDiagnostics(false)} />}
      {graphNotice && <div className="graph-notification" role="status"><div><strong>Knowledge graph updated</strong>
        <p>{graphNotice.title ?? 'Case'}</p></div>
        <button className="secondary" onClick={() => openGraph(graphNotice.caseId)}>View graph</button>
        <button className="secondary" aria-label="Dismiss graph notification" onClick={() => setGraphNotice(undefined)}>×</button></div>}
    </>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
