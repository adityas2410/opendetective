import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { citationPosition, evidenceFormats, type CsvPage, type EvidenceApi, type EvidenceCitation, type EvidenceRecord } from '../evidence';
import { ConfirmationDialog } from './confirmation-dialog';

const PdfPreview = lazy(() => import('./pdf-preview'));

declare global {
  interface Window {
    evidence: EvidenceApi;
  }
}

type Preview =
  | { kind: 'pdf'; bytes: Uint8Array }
  | { kind: 'txt'; text: string }
  | { kind: 'image'; url: string };

function csvPageForRow(sourceRow: number) {
  return Math.floor(Math.max(0, sourceRow - 2) / 100);
}

function CsvPreview({ caseId, fileId, citation, visible }: { caseId: string; fileId: string; citation?: EvidenceCitation; visible: boolean }) {
  const target = citation ? citationPosition('csv', citation) : undefined;
  const [page, setPage] = useState(() => csvPageForRow(target ?? 1));
  const [result, setResult] = useState<Exclude<CsvPage, { pending: true }>>();
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const [rowInput, setRowInput] = useState('');
  const [selectedRow, setSelectedRow] = useState<number>();
  const citedRow = useRef<HTMLTableRowElement>(null);
  const highlighted = selectedRow ?? target;

  useEffect(() => {
    if (target !== undefined) { setSelectedRow(undefined); setPage(csvPageForRow(target)); }
  }, [target]);

  useEffect(() => {
    let active = true;
    let retry: ReturnType<typeof setTimeout> | undefined;
    setResult(undefined);
    setError('');
    function load() {
      void window.evidence.csvPage(caseId, fileId, page).then(value => {
        if (!active) return;
        if ('pending' in value) retry = setTimeout(load, 750);
        else setResult(value);
      }).catch((failure: unknown) => {
        if (active) setError(failure instanceof Error ? failure.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') : 'Could not load CSV records.');
      });
    }
    load();
    return () => { active = false; clearTimeout(retry); };
  }, [caseId, fileId, page, revision]);

  useEffect(() => {
    if (visible) citedRow.current?.scrollIntoView({ block: 'center', inline: 'nearest' });
  }, [highlighted, result, visible]);

  if (error) return <div><p role="alert">{error}</p><button className="secondary" onClick={() => setRevision(value => value + 1)}>Retry preview</button></div>;
  if (!result) return <p role="status">Preparing CSV rows…</p>;
  const start = result.page * 100;
  const end = start + result.rows.length;
  const lastSourceRow = result.total + 1;
  return (
    <>
      {target !== undefined && target > lastSourceRow && <p role="status">The cited row is outside this file.</p>}
      <div className="preview-controls">
        <button className="secondary" disabled={result.page === 0} onClick={() => setPage(result.page - 1)}>Previous Rows</button>
        <span>{result.total ? `Records ${start + 1}–${end} of ${result.total.toLocaleString()}` : 'No data records'}</span>
        <button className="secondary" disabled={end >= result.total} onClick={() => setPage(result.page + 1)}>Next Rows</button>
        <form className="csv-row-jump" onSubmit={event => {
          event.preventDefault();
          const row = Number(rowInput);
          if (Number.isSafeInteger(row) && row >= 1 && row <= lastSourceRow) {
            setSelectedRow(row);
            setPage(csvPageForRow(row));
          }
        }}>
          <input aria-label="Go to CSV source row" placeholder="Source row" type="number" min="1" max={lastSourceRow} required value={rowInput}
            onChange={event => setRowInput(event.target.value)} />
          <button className="secondary" type="submit">Go to row</button>
        </form>
      </div>
      <div className="table-scroll">
        <table aria-label="CSV contents">
          <thead>
            <tr ref={highlighted === 1 ? citedRow : undefined} className={highlighted === 1 ? 'cited-row' : undefined}>
              <th scope="col">Source row</th>
              {result.header.map((name, index) => <th key={index} scope="col">{name || `Unnamed column ${index + 1}`}</th>)}
            </tr>
          </thead>
          <tbody>
            {result.rows.map((row, index) => (
              <tr key={start + index} ref={start + index + 2 === highlighted ? citedRow : undefined}
                className={start + index + 2 === highlighted ? 'cited-row' : undefined}>
                <th scope="row">{start + index + 2}</th>
                {result.header.map((_, column) => <td key={column}>{row[column] ?? ''}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function lineBounds(text: string, line: number) {
  const breaks = /\r\n|\n|\r/g;
  let start = 0;
  for (let number = 1; number < line; number++) {
    if (!breaks.exec(text)) return;
    start = breaks.lastIndex;
  }
  if (start === text.length) return;
  return { start, end: breaks.exec(text)?.index ?? text.length };
}

function TextPreview({ text, citation, visible }: { text: string; citation?: EvidenceCitation; visible: boolean }) {
  const line = useRef<HTMLElement>(null);
  const target = citation ? citationPosition('txt', citation) : undefined;
  const bounds = target === undefined ? undefined : lineBounds(text, target);

  useEffect(() => {
    if (visible) line.current?.scrollIntoView({ block: 'center', inline: 'nearest' });
  }, [citation, text, visible]);

  if (!bounds) return (
    <>
      {target !== undefined && <p role="status">The cited line is outside this file.</p>}
      <pre className="text-preview">{text || 'This text file is empty.'}</pre>
    </>
  );
  return (
    <>
      <p className="muted">Cited line {target}</p>
      <pre className="text-preview">{text.slice(0, bounds.start)}<mark ref={line} className="cited-line">
        {text.slice(bounds.start, bounds.end) || ' '}
      </mark>{text.slice(bounds.end)}</pre>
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

function FilePreview({ caseId, file, citation, visible, removeDisabled, onRemove }: {
  caseId: string;
  file: EvidenceRecord;
  citation?: EvidenceCitation;
  visible: boolean;
  removeDisabled: boolean;
  onRemove: () => void;
}) {
  const [preview, setPreview] = useState<Preview>();
  const [error, setError] = useState('');

  useEffect(() => {
    if (file.format === 'csv') return;
    let active = true;
    let url: string | undefined;
    void window.evidence.read(caseId, file.id).then((bytes) => {
      if (!active) return;
      switch (file.format) {
        case 'pdf':
          setPreview({ kind: 'pdf', bytes });
          break;
        case 'txt':
          setPreview({ kind: 'txt', text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) });
          break;
        default:
          url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: evidenceFormats[file.format] }));
          setPreview({ kind: 'image', url });
      }
    }).catch((failure: unknown) => {
      if (!active) return;
      if (failure instanceof Error && /Evidence not found|ENOENT/.test(failure.message)) {
        setError('This evidence file is no longer available in this case.');
      } else if (failure instanceof Error && failure.message.includes('32 MiB preview limit')) {
        setError('The original is saved, but this file exceeds the 32 MiB preview limit.');
      } else if (file.format === 'txt') {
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
      {file.format !== 'csv' && !preview && !error && <p role="status">Loading preview…</p>}
      {preview?.kind === 'pdf' && (
        <Suspense fallback={<p role="status">Loading PDF viewer…</p>}>
          <PdfPreview bytes={preview.bytes} citation={citation} />
        </Suspense>
      )}
      {file.format === 'csv' && <CsvPreview caseId={caseId} fileId={file.id} citation={citation} visible={visible} />}
      {preview?.kind === 'txt' && <TextPreview text={preview.text} citation={citation} visible={visible} />}
      {preview?.kind === 'image' && !error && <ImagePreview url={preview.url} name={file.name}
        onError={() => setError('Could not display this image. The file may be damaged.')} />}
    </section>
  );
}

export function EvidenceView({ caseId, citation, visible, importEnabled }: {
  caseId: string; citation?: EvidenceCitation; visible: boolean; importEnabled: boolean;
}) {
  const [files, setFiles] = useState<EvidenceRecord[]>();
  const [active, setActive] = useState<EvidenceRecord>();
  const [importing, setImporting] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [pendingRemoval, setPendingRemoval] = useState<EvidenceRecord>();
  const [checkpointCount, setCheckpointCount] = useState(0);

  async function reviewRemoval(file: EvidenceRecord) {
    try {
      setCheckpointCount(await window.evidence.checkpointCount(caseId, file.id));
      setPendingRemoval(file);
    } catch { setErrors(['Could not check saved checkpoints. Reopen the file and retry.']); }
  }
  const [errors, setErrors] = useState<string[]>([]);
  const [filenameQuery, setFilenameQuery] = useState('');
  const [previewCitation, setPreviewCitation] = useState<EvidenceCitation>();
  const handledCitation = useRef<EvidenceCitation>(undefined);
  const previewPane = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let mounted = true;
    let revision = 0;
    function refresh() {
      const request = ++revision;
      void window.evidence.list(caseId).then((result) => {
        if (mounted && request === revision) setFiles(result);
      }).catch(() => {
        if (mounted && request === revision) setErrors(['Could not load the evidence list. Reopen the case to retry.']);
      });
    }
    const unsubscribe = window.evidence.onChange((event) => {
      if (event.caseId === caseId && (event.kind === 'added' || event.kind === 'removed')) refresh();
    });
    refresh();
    return () => { mounted = false; unsubscribe(); };
  }, [caseId]);

  useEffect(() => {
    if (!citation || citation === handledCitation.current || !files) return;
    handledCitation.current = citation;
    const selected = files.find(({ id }) => id === citation.id);
    setActive(selected);
    setPreviewCitation(selected ? citation : undefined);
    setFilenameQuery('');
    setErrors(selected ? [] : [citation.name + ' is no longer available in this case.']);
  }, [citation, files]);

  useEffect(() => {
    if (visible && previewCitation && active && !['csv', 'txt'].includes(active.format)) {
      previewPane.current?.scrollIntoView({ block: 'start', inline: 'nearest' });
    }
  }, [visible, previewCitation, active]);

  function selectFile(file: EvidenceRecord | undefined) {
    setPreviewCitation(undefined);
    setActive(file);
  }

  async function importFiles() {
    if (!importEnabled || !files || importing || removing) return;
    setImporting(true);
    setErrors([]);
    try {
      const result = await window.evidence.import(caseId);
      setFiles((current) => [...result.files].reverse().concat((current ?? []).filter((file) => !result.files.some(({ id }) => id === file.id))));
      if (result.files[0]) selectFile(result.files[0]);
      setErrors(result.errors);
    } catch (failure) {
      const message = failure instanceof Error && /case provider|model configuration|configured case|Settings → API providers/.test(failure.message)
        ? failure.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')
        : 'Could not import evidence. Try again.';
      setErrors([message]);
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
      await window.evidence.remove(caseId, file.id, checkpointCount);
      setFiles((current) => current?.filter((entry) => entry.id !== file.id));
      setActive((current) => current?.id === file.id ? undefined : current);
    } catch {
      setErrors([`${file.name}: could not remove the saved copy. Try again.`]);
    } finally {
      setRemoving(false);
    }
  }

  const importButton = (
    <button className="primary" disabled={!importEnabled || !files || importing || removing} onClick={() => void importFiles()}>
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
                      onChange={(event) => selectFile(matchingFiles.find((file) => file.id === event.target.value))}>
                      <option value="" disabled>Choose File</option>
                      {matchingFiles.map((file) => <option key={file.id} value={file.id}>{file.name}</option>)}
                    </select>
                    <ul className="cases evidence-files" aria-label="Evidence files">
                      {matchingFiles.map((file) => (
                        <li key={file.id} className="evidence-row">
                          <button className="case" aria-pressed={active?.id === file.id} onClick={() => selectFile(file)}>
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
            <div className="evidence-preview-pane" key={active?.id} ref={previewPane} role="region" aria-label="Evidence Preview" tabIndex={0}>
              {active ? (
                <FilePreview caseId={caseId} file={active} citation={previewCitation} visible={visible}
                  removeDisabled={removing || importing}
                  onRemove={() => void reviewRemoval(active)} />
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
        onConfirm={() => void removeFile(pendingRemoval)}>
        {checkpointCount > 0 && <p role="alert">Removing this file also permanently deletes {checkpointCount} graph
          {checkpointCount === 1 ? ' checkpoint' : ' checkpoints'} that cite it. Importing it again cannot recover them.</p>}
      </ConfirmationDialog>}
    </div>
  );
}
