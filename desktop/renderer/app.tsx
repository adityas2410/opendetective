import { useEffect, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { MAX_TITLE_LENGTH, type CaseRecord, type CasesApi } from '../cases';
import { EvidenceView } from './evidence-view';
import { ConfirmationDialog } from './confirmation-dialog';
import './styles.css';

declare global {
  interface Window {
    cases: CasesApi;
  }
}

function App() {
  const [cases, setCases] = useState<CaseRecord[]>([]);
  const [activeCase, setActiveCase] = useState<CaseRecord>();
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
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

  async function createCase(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || !title.trim()) return;
    setSaving(true);
    setError('');
    try {
      const record = await window.cases.create(title);
      setCases((previous) => [record, ...previous]);
      setActiveCase(record);
      setCreating(false);
      setTitle('');
    } catch {
      setError('Could not save the case. Try again.');
    } finally {
      setSaving(false);
    }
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
      setDeleteError(failure instanceof Error && failure.message.includes('Wait for the evidence import')
        ? 'Wait for the evidence import to finish, then try again.'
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
          <section aria-labelledby="case-title">
            <div className="heading case-toolbar">
              <button className="secondary" disabled={deletingCase} onClick={() => {
                setDeleteError('');
                setActiveCase(undefined);
              }}>← All cases</button>
              <button className="secondary case-delete" disabled={deletingCase}
                onClick={() => setConfirmingDeletion(true)}>
                {deletingCase ? 'Deleting…' : 'Delete case'}
              </button>
            </div>
            <h1 id="case-title">{activeCase.title}</h1>
            {deleteError && <p role="alert">{deleteError}</p>}
            <p className="muted">Created <time dateTime={activeCase.createdAt}>
              {new Date(activeCase.createdAt).toLocaleDateString(undefined, { dateStyle: 'long' })}
            </time></p>
            <EvidenceView key={activeCase.id} caseId={activeCase.id} />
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
            {creating && (
              <form onSubmit={createCase}>
                <label htmlFor="title">Case title</label>
                <input id="title" value={title} maxLength={MAX_TITLE_LENGTH} required autoFocus
                  disabled={saving} onChange={(event) => setTitle(event.target.value)} />
                <div className="actions">
                  <button className="secondary" type="button" disabled={saving} onClick={() => {
                    setCreating(false);
                    setTitle('');
                    setError('');
                  }}>Cancel</button>
                  <button className="primary" disabled={saving || !title.trim()}>
                    {saving ? 'Creating…' : 'Create case'}
                  </button>
                </div>
              </form>
            )}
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
