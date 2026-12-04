import { useEffect, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { MAX_DESCRIPTION_LENGTH, MAX_TITLE_LENGTH, type CaseDetails, type CaseRecord, type CasesApi } from '../cases';
import { EvidenceView } from './evidence-view';
import { ConfirmationDialog } from './confirmation-dialog';
import { InvestigationChat } from './investigation-chat';
import './styles.css';

declare global {
  interface Window {
    cases: CasesApi;
  }
}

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
    if (saving || !title.trim()) return;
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
      <label className="description-label" htmlFor="description">Investigation description <span className="muted">(optional)</span></label>
      <textarea id="description" rows={4} value={description} maxLength={MAX_DESCRIPTION_LENGTH}
        disabled={saving} onChange={(event) => setDescription(event.target.value)} />
      {error && <p role="alert">{error}</p>}
      <div className="actions">
        <button className="secondary" type="button" disabled={saving} onClick={onCancel}>Cancel</button>
        <button className="primary" disabled={saving || !title.trim()}>
          {saving ? 'Saving…' : initial ? 'Save changes' : 'Create case'}
        </button>
      </div>
    </form>
  );
}

function App() {
  const [cases, setCases] = useState<CaseRecord[]>([]);
  const [activeCase, setActiveCase] = useState<CaseRecord>();
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [confirmingDeletion, setConfirmingDeletion] = useState(false);
  const [deletingCase, setDeletingCase] = useState(false);
  const [deleteError, setDeleteError] = useState('');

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

  return (
    <>
      <header className="topbar">OpenDetective</header>
      <main>
        {activeCase ? (
          <section key={activeCase.id} aria-labelledby="case-title">
            <div className="heading case-toolbar">
              <button className="secondary" disabled={deletingCase || editing} onClick={() => {
                setDeleteError('');
                setActiveCase(undefined);
              }}>← All cases</button>
              <div className="case-toolbar-actions">
                <button className="secondary" disabled={deletingCase || editing}
                  onClick={() => setEditing(true)}>Edit case</button>
                <button className="secondary case-delete" disabled={deletingCase || editing}
                  onClick={() => setConfirmingDeletion(true)}>
                  {deletingCase ? 'Deleting…' : 'Delete case'}
                </button>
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
            ) : activeCase.description && <p className="case-description">{activeCase.description}</p>}
            <EvidenceView caseId={activeCase.id} />
            <InvestigationChat caseId={activeCase.id} />
            {confirmingDeletion && <ConfirmationDialog title={`Delete “${activeCase.title}”?`}
              description="This permanently deletes the case and its saved copies of evidence. Your original files stay where they are."
              action="Delete case" onCancel={() => setConfirmingDeletion(false)}
              onConfirm={() => void deleteCase(activeCase)} />}
          </section>
        ) : (
          <section aria-labelledby="case-list-title">
            <div className="heading">
              <h1 id="case-list-title">Cases</h1>
              {!creating && <button className="primary" disabled={loading || Boolean(error)}
                onClick={() => setCreating(true)}>New case</button>}
            </div>
            {creating && <CaseForm onSave={createCase} onCancel={() => setCreating(false)} />}
            {error && <p role="alert">{error} {!creating &&
              <button className="secondary" onClick={() => void loadCases()}>Retry</button>}</p>}
            {loading && <p role="status" className="muted">Loading cases…</p>}
            {!loading && !error && cases.length === 0 && !creating && <p className="empty">No cases yet.</p>}
            {cases.length > 0 && (
              <ul className="cases">
                {cases.map((record) => (
                  <li key={record.id}>
                    <button className="case" disabled={creating} onClick={() => setActiveCase(record)}>
                      <span>{record.title}</span><span aria-hidden="true">→</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}
      </main>
    </>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
