import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { parse } from 'csv-parse/browser/esm/sync';
import { evidenceFormats, type EvidenceApi, type EvidenceRecord } from '../evidence';

const PdfPreview = lazy(() => import('./pdf-preview'));

declare global {
  interface Window {
    evidence: EvidenceApi;
  }
}

type Preview =
  | { kind: 'pdf'; bytes: Uint8Array }
  | { kind: 'csv'; rows: string[][] }
  | { kind: 'txt'; text: string }
  | { kind: 'image'; url: string };

function CsvPreview({ rows }: { rows: string[][] }) {
  const [page, setPage] = useState(0);
  const size = 100;
  const start = page * size;
  const end = Math.min(start + size, rows.length);
  if (!rows.length) return <p className="muted">This CSV is empty.</p>;

  return (
    <>
      <div className="preview-controls">
        <button className="secondary" disabled={page === 0} onClick={() => setPage(page - 1)}>Previous rows</button>
        <span>Rows {start + 1}–{end} of {rows.length}</span>
        <button className="secondary" disabled={end === rows.length} onClick={() => setPage(page + 1)}>Next rows</button>
      </div>
      <div className="table-scroll">
        <table aria-label="CSV contents">
          <tbody>
            {rows.slice(start, end).map((row, index) => (
              <tr key={start + index}>
                <th scope="row">{start + index + 1}</th>
                {row.map((cell, column) => <td key={column}>{cell}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function FilePreview({ caseId, file }: { caseId: string; file: EvidenceRecord }) {
  const [preview, setPreview] = useState<Preview>();
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    let url: string | undefined;
    void window.evidence.read(caseId, file.id).then((bytes) => {
      if (!active) return;
      switch (file.format) {
        case 'pdf':
          setPreview({ kind: 'pdf', bytes });
          break;
        case 'csv': {
          const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
          const rows = parse(text, { bom: true, relax_column_count: true }) as string[][];
          setPreview({ kind: 'csv', rows });
          break;
        }
        case 'txt':
          setPreview({ kind: 'txt', text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) });
          break;
        default:
          url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: evidenceFormats[file.format] }));
          setPreview({ kind: 'image', url });
      }
    }).catch((failure: unknown) => {
      if (!active) return;
      if (failure instanceof Error && failure.message.includes('32 MiB preview limit')) {
        setError('The original is saved, but this file exceeds the 32 MiB preview limit.');
      } else if (file.format === 'csv' || file.format === 'txt') {
        setError('Could not preview this file. Check that it is valid UTF-8.');
      } else {
        setError('Could not read the stored file.');
      }
    });
    return () => {
      active = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [caseId, file]);

  return (
    <section className="preview" aria-label={`Preview of ${file.name}`}>
      <h3>{file.name}</h3>
      {error && <p role="alert">{error}</p>}
      {!preview && !error && <p role="status">Loading preview…</p>}
      {preview?.kind === 'pdf' && (
        <Suspense fallback={<p role="status">Loading PDF viewer…</p>}>
          <PdfPreview bytes={preview.bytes} />
        </Suspense>
      )}
      {preview?.kind === 'csv' && <CsvPreview rows={preview.rows} />}
      {preview?.kind === 'txt' && <pre className="text-preview">{preview.text || 'This text file is empty.'}</pre>}
      {preview?.kind === 'image' && !error && <img className="image-preview" src={preview.url} alt={file.name}
        onError={() => setError('Could not display this image. The file may be damaged.')} />}
    </section>
  );
}

function RemoveEvidenceDialog({ file, onCancel, onConfirm }: {
  file: EvidenceRecord;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    element.showModal();
    cancelButton.current?.focus();
    return () => element.close();
  }, []);

  return (
    <dialog ref={dialog} className="remove-dialog" aria-labelledby="remove-title"
      aria-describedby="remove-description" onCancel={(event) => {
        event.preventDefault();
        onCancel();
      }}>
      <h2 id="remove-title">Remove “{file.name}”?</h2>
      <p id="remove-description">This deletes the copy saved in this case. Your original file stays where it is.</p>
      <div className="actions">
        <button ref={cancelButton} className="secondary" onClick={onCancel}>Cancel</button>
        <button className="danger" onClick={onConfirm}>Remove</button>
      </div>
    </dialog>
  );
}

export function EvidenceView({ caseId }: { caseId: string }) {
  const [files, setFiles] = useState<EvidenceRecord[]>();
  const [active, setActive] = useState<EvidenceRecord>();
  const [importing, setImporting] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [pendingRemoval, setPendingRemoval] = useState<EvidenceRecord>();
  const [errors, setErrors] = useState<string[]>([]);

  useEffect(() => {
    let mounted = true;
    void window.evidence.list(caseId).then((result) => {
      if (mounted) setFiles(result);
    }).catch(() => {
      if (mounted) setErrors(['Could not load the evidence list. Reopen the case to retry.']);
    });
    return () => { mounted = false; };
  }, [caseId]);

  async function importFiles() {
    if (!files || importing || removing) return;
    setImporting(true);
    setErrors([]);
    try {
      const result = await window.evidence.import(caseId);
      setFiles((current) => [...result.files].reverse().concat(current ?? []));
      setActive((current) => result.files[0] ?? current);
      setErrors(result.errors);
    } catch {
      setErrors(['Could not import evidence. Try again.']);
    } finally {
      setImporting(false);
    }
  }

  async function removeFile(file: EvidenceRecord) {
    if (removing || importing) return;
    setPendingRemoval(undefined);
    setRemoving(true);
    setErrors([]);
    try {
      await window.evidence.remove(caseId, file.id);
      setFiles((current) => current?.filter((entry) => entry.id !== file.id));
      setActive((current) => current?.id === file.id ? undefined : current);
    } catch {
      setErrors([`${file.name}: could not remove the saved copy. Try again.`]);
    } finally {
      setRemoving(false);
    }
  }

  return (
    <section className="evidence-panel" aria-labelledby="evidence-title">
      <div className="heading">
        <h2 id="evidence-title">Evidence</h2>
        <button className="primary" disabled={!files || importing || removing}
          onClick={() => void importFiles()}>
          {importing ? 'Importing…' : 'Import evidence'}
        </button>
      </div>
      {errors.length > 0 && <ul role="alert">{errors.map((error, index) => <li key={index}>{error}</li>)}</ul>}
      {!files && !errors.length && <p role="status">Loading evidence…</p>}
      {files?.length === 0 && <p className="muted">No evidence yet.</p>}
      {!!files?.length && <ul className="cases evidence-files">
        {files.map((file) => (
          <li key={file.id} className="evidence-row">
            <button className="case" aria-pressed={active?.id === file.id} onClick={() => setActive(file)}>
              <span>{file.name}</span><span className="muted">{file.format.toUpperCase()}</span>
            </button>
            {active?.id === file.id && (
              <button className="secondary remove-evidence" aria-label={`Remove ${file.name}`}
                disabled={removing || importing} onClick={() => setPendingRemoval(file)}>
                {removing ? 'Removing…' : 'Remove'}
              </button>
            )}
          </li>
        ))}
      </ul>}
      {active && <FilePreview key={active.id} caseId={caseId} file={active} />}
      {pendingRemoval && <RemoveEvidenceDialog file={pendingRemoval}
        onCancel={() => setPendingRemoval(undefined)}
        onConfirm={() => void removeFile(pendingRemoval)} />}
    </section>
  );
}
