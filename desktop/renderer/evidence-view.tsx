import { lazy, Suspense, useEffect, useState } from 'react';
import { parse } from 'csv-parse/browser/esm/sync';
import { evidenceFormats, type EvidenceApi, type EvidenceRecord } from '../evidence';
import { ConfirmationDialog } from './confirmation-dialog';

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
        <button className="secondary" disabled={page === 0} onClick={() => setPage(page - 1)}>Previous Rows</button>
        <span>Rows {start + 1}–{end} of {rows.length}</span>
        <button className="secondary" disabled={end === rows.length} onClick={() => setPage(page + 1)}>Next Rows</button>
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

function ImagePreview({ url, name, onError }: { url: string; name: string; onError: () => void }) {
  const [zoom, setZoom] = useState(100);
  const [size, setSize] = useState<{ width: number; height: number }>();
  const width = size
    ? `calc(min(100cqw, ${100 * size.width / size.height}cqh, ${size.width}px) * ${zoom / 100})`
    : undefined;

  return (
    <>
      <div className="preview-controls" role="group" aria-label="Image zoom">
        <button className="secondary" aria-pressed={zoom === 100} disabled={!size}
          onClick={() => setZoom(100)}>Fit Image</button>
        <div className="preview-control-group">
          <button className="secondary" aria-label="Zoom Out" title="Zoom Out" disabled={!size || zoom === 50}
            onClick={() => setZoom(zoom - 25)}>−</button>
          <output aria-label="Zoom level">{zoom}%</output>
          <button className="secondary" aria-label="Zoom In" title="Zoom In" disabled={!size || zoom === 400}
            onClick={() => setZoom(zoom + 25)}>+</button>
        </div>
      </div>
      <div className="image-preview-frame" role="region" aria-label="Image view" tabIndex={0}>
        <img className="image-preview" src={url} alt={name} style={{ width }}
          onLoad={({ currentTarget }) => setSize({ width: currentTarget.naturalWidth, height: currentTarget.naturalHeight })}
          onError={onError} />
      </div>
    </>
  );
}

function FilePreview({ caseId, file, removeDisabled, onRemove }: {
  caseId: string;
  file: EvidenceRecord;
  removeDisabled: boolean;
  onRemove: () => void;
}) {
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
    <section className={file.format === 'pdf' || preview?.kind === 'image' ? 'preview preview-media' : 'preview'}
      aria-label={`Preview of ${file.name}`}>
      <div className="heading evidence-preview-heading">
        <h3>{file.name}</h3>
        <button className="secondary remove-evidence" aria-label={`Remove ${file.name}`}
          disabled={removeDisabled} onClick={onRemove}>Remove</button>
      </div>
      {error && <p role="alert">{error}</p>}
      {!preview && !error && <p role="status">Loading preview…</p>}
      {preview?.kind === 'pdf' && (
        <Suspense fallback={<p role="status">Loading PDF viewer…</p>}>
          <PdfPreview bytes={preview.bytes} />
        </Suspense>
      )}
      {preview?.kind === 'csv' && <CsvPreview rows={preview.rows} />}
      {preview?.kind === 'txt' && <pre className="text-preview">{preview.text || 'This text file is empty.'}</pre>}
      {preview?.kind === 'image' && !error && <ImagePreview url={preview.url} name={file.name}
        onError={() => setError('Could not display this image. The file may be damaged.')} />}
    </section>
  );
}

export function EvidenceView({ caseId }: { caseId: string }) {
  const [files, setFiles] = useState<EvidenceRecord[]>();
  const [active, setActive] = useState<EvidenceRecord>();
  const [importing, setImporting] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [pendingRemoval, setPendingRemoval] = useState<EvidenceRecord>();
  const [errors, setErrors] = useState<string[]>([]);
  const [filenameQuery, setFilenameQuery] = useState('');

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

  const importButton = (
    <button className="primary" disabled={!files || importing || removing} onClick={() => void importFiles()}>
      {importing ? 'Importing…' : 'Import Evidence'}
    </button>
  );
  const query = filenameQuery.trim().toLowerCase();
  const matchingFiles = files?.filter((file) => file.name.toLowerCase().includes(query)) ?? [];

  return (
    <div className="evidence-panel">
      {errors.length > 0 && <ul role="alert">{errors.map((error, index) => <li key={index}>{error}</li>)}</ul>}
      {files?.length === 0 ? (
        <div className="workspace-empty">
          <p>No evidence yet.</p>
          {importButton}
        </div>
      ) : (
        <>
          <div className="evidence-toolbar">
            {importButton}
          </div>
          <div className="evidence-split">
            {!!files?.length && (
              <div className="evidence-navigation">
                <input type="search" aria-label="Search evidence by filename" placeholder="Search filenames"
                  value={filenameQuery} onChange={(event) => setFilenameQuery(event.target.value)} />
                {matchingFiles.length ? (
                  <>
                    <select className="evidence-picker" aria-label="Choose File"
                      value={matchingFiles.some((file) => file.id === active?.id) ? active?.id : ''}
                      onChange={(event) => setActive(matchingFiles.find((file) => file.id === event.target.value))}>
                      <option value="" disabled>Choose File</option>
                      {matchingFiles.map((file) => <option key={file.id} value={file.id}>{file.name}</option>)}
                    </select>
                    <ul className="cases evidence-files" aria-label="Evidence files">
                      {matchingFiles.map((file) => (
                        <li key={file.id} className="evidence-row">
                          <button className="case" aria-pressed={active?.id === file.id} onClick={() => setActive(file)}>
                            <span className="evidence-filename" title={file.name}>{file.name}</span>
                            <span className="muted evidence-format">{file.format.toUpperCase()}</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  </>
                ) : <p className="muted" role="status">No matching files.</p>}
              </div>
            )}
            <div className="evidence-preview-pane" key={active?.id} role="region" aria-label="Evidence Preview" tabIndex={0}>
              {active ? (
                <FilePreview caseId={caseId} file={active} removeDisabled={removing || importing}
                  onRemove={() => setPendingRemoval(active)} />
              ) : (
                <>
                  {!files && !errors.length && <p role="status">Loading evidence…</p>}
                  {!!files?.length && <p className="muted">Choose a file to preview.</p>}
                </>
              )}
            </div>
          </div>
        </>
      )}
      {pendingRemoval && <ConfirmationDialog title={`Remove “${pendingRemoval.name}”?`}
        description="This deletes the copy saved in this case. Your original file stays where it is."
        action="Remove"
        onCancel={() => setPendingRemoval(undefined)}
        onConfirm={() => void removeFile(pendingRemoval)} />}
    </div>
  );
}
