import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { EvidenceCitation, EvidenceChange } from '../evidence';
import type { ProcessingApi, ProcessingDiagnostic, ProcessingJob, ProcessedChunk } from '../processing';
import { providers } from '../providers';
import { ConfirmationDialog } from './confirmation-dialog';

declare global { interface Window { evidenceProcessing: ProcessingApi } }

type ImportProgress = Extract<EvidenceChange, { kind: 'importing' }>;

export function ProcessingPanel({ caseId, onOpenCitation }: {
  caseId: string;
  onOpenCitation: (citation: EvidenceCitation) => void;
}) {
  const [jobs, setJobs] = useState<ProcessingJob[]>([]);
  const [importing, setImporting] = useState<ImportProgress>();
  const [expanded, setExpanded] = useState(true);
  const [approval, setApproval] = useState<ProcessingJob[]>();
  const [viewing, setViewing] = useState<string>();
  const analysisPanel = useRef<HTMLDivElement>(null);
  const [diagnosing, setDiagnosing] = useState<string>();
  const [details, setDetails] = useState<ProcessedChunk[]>();
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const viewed = jobs.find(({ id }) => id === viewing);

  useLayoutEffect(() => { if (viewing) analysisPanel.current?.scrollIntoView({ block: 'nearest' }); }, [viewing]);

  useEffect(() => {
    let current = true;
    let revision = 0;
    function refresh() {
      const request = ++revision;
      void window.evidenceProcessing.list(caseId).then((result) => {
        if (current && revision === request) setJobs(result);
      }, () => { if (current && revision === request) setError('Could not load evidence processing status.'); });
    }
    const unsubscribe = window.evidenceProcessing.onChange((changed) => {
      if (changed === caseId) refresh();
    });
    const evidence = window.evidence.onChange((event) => {
      if (event.caseId !== caseId) return;
      if (event.kind === 'importing') { setImporting(event); setExpanded(true); }
      if (event.kind === 'import finished') { setImporting(undefined); refresh(); }
      if (event.kind === 'removed') refresh();
    });
    refresh();
    return () => { current = false; unsubscribe(); evidence(); };
  }, [caseId]);

  useEffect(() => {
    if (!viewed) { setDetails(undefined); return; }
    let current = true;
    void window.evidenceProcessing.details(caseId, viewed.id).then((result) => {
      if (current) setDetails(result);
    }, () => { if (current) setError('Could not load the saved analysis.'); });
    return () => { current = false; };
  }, [caseId, viewed?.id, viewed?.prepared, viewed?.completed]);

  async function approve() {
    if (!approval?.length || saving) return;
    setSaving(true);
    setError('');
    try { await window.evidenceProcessing.approve(caseId, approval[0].batchId, approval.map(({ id }) => id)); }
    catch (failure) { setError(errorMessage(failure)); }
    finally { setSaving(false); setApproval(undefined); }
  }

  async function retry(id: string) {
    if (saving) return;
    setSaving(true);
    setError('');
    try { await window.evidenceProcessing.retry(caseId, id); }
    catch (failure) { setError(errorMessage(failure)); }
    finally { setSaving(false); }
  }

  async function cancel(id: string) {
    if (saving) return;
    setSaving(true);
    setError('');
    try { await window.evidenceProcessing.cancel(caseId, id); }
    catch (failure) { setError(errorMessage(failure)); }
    finally { setSaving(false); }
  }

  if (!jobs.length && !importing && !error) return null;
  const complete = jobs.filter(({ status }) => status === 'complete').length;
  const failed = jobs.filter(({ status }) => status === 'failed').length;
  const active = jobs.find(({ status }) => status === 'analyzing' || status === 'preparing');
  const awaiting = new Map<string, ProcessingJob[]>();
  for (const job of jobs) {
    if (!job.approved && job.status !== 'failed' && job.status !== 'complete') {
      awaiting.set(job.batchId, [...(awaiting.get(job.batchId) ?? []), job]);
    }
  }
  return (
    <section className="processing-panel" aria-label="Evidence processing">
      <button type="button" className="processing-toggle secondary" aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}>
        <span>Evidence processing</span>
        <span className="muted">{complete} of {jobs.length} complete{failed > 0 && ` · ${failed} failed`} {expanded ? '▴' : '▾'}</span>
      </button>
      {jobs.length > 0 && <progress className="processing-progress" value={complete} max={jobs.length} aria-label="Evidence files complete" />}
      {active && <p className="processing-active" role="status"><span className="processing-spinner" aria-hidden="true" />
        {statusLabel(active)} {active.name}
        {active.nextStep && active.phase === 'analyzing' && ` · ${stepSource(active, active.nextStep)}`}
      </p>}
      {importing && <p role="status">Importing {importing.position} of {importing.total} · {importing.name}</p>}
      {error && <p role="alert">{error}</p>}
      {expanded && <div className="processing-content">
        {[...awaiting.values()].map((batch) => (
          <div className="processing-approval" key={batch[0].batchId}>
            <span>{batch.length} {batch.length === 1 ? 'file needs' : 'files need'} sharing approval</span>
            <button className="primary" type="button" disabled={saving || Boolean(importing)}
              onClick={() => setApproval(batch)}>Review batch</button>
          </div>
        ))}
        <ul className="processing-files" aria-live="polite">
          {jobs.map((job) => (
            <li key={job.id}>
              <div className="processing-row">
                <span title={job.name}>{job.name}</span>
                <span className={`processing-status ${job.status === 'failed' ? 'processing-failed' : ''}`}>
                  {statusLabel(job)}{job.total > 0 ? ` · ${job.completed}/${job.total} ${job.total === 1 ? 'step' : 'steps'}` : ''}
                </span>
                {job.prepared && <button className="secondary" type="button" aria-expanded={viewing === job.id}
                  onClick={() => { setDetails(undefined); setViewing(viewing === job.id ? undefined : job.id); }}>View analysis</button>}
                <button className="secondary" type="button" onClick={() => setDiagnosing(job.id)}>Diagnostics</button>
                {job.status === 'failed' && <button className="secondary" type="button" disabled={saving}
                  onClick={() => void retry(job.id)}>Retry</button>}
                {['queued', 'preparing', 'analyzing'].includes(job.status) && <button className="secondary" type="button" disabled={saving}
                  onClick={() => void cancel(job.id)}>Cancel</button>}
              </div>
              {job.nextStep && (job.status === 'analyzing' || job.status === 'failed') && <p className="muted processing-current-step">
                {job.status === 'failed' ? 'Failed step' : 'Current step'} · {stepSource(job, job.nextStep)}
              </p>}
              {job.error && <p className="processing-failed">{job.error}</p>}
              {viewing === job.id && <div ref={analysisPanel} className="processing-details">
                {!details ? <p className="muted">Loading analysis…</p> : details.map((chunk) => (
                  <details key={chunk.id} className="processing-chunk">
                    <summary>{stepLabel(job, chunk, details)} · {stepStatus(job, chunk, details)}</summary>
                    {!chunk.analyzed && <p className="muted">{!job.approved
                      ? 'Analysis will begin after you approve sharing this evidence.'
                      : 'Findings will appear here when this step is complete.'}</p>}
                    {chunk.kind === 'media' && job.format === 'pdf' && <button type="button" className="secondary" onClick={() => onOpenCitation({
                      id: job.id, name: job.name, start: chunk.start, end: chunk.end,
                      location: `page ${chunk.start}`,
                    })}>Open page {chunk.start}</button>}
                    {chunk.kind === 'text' && <><p className="muted">Extracted text</p><pre>{chunk.text}</pre></>}
                    {chunk.kind === 'csv' && <DatasetPreview text={chunk.text} />}
                    {chunk.analyzed && chunk.kind !== 'text' && <p>{chunk.searchText.startsWith(chunk.text)
                      ? chunk.searchText.slice(chunk.text.length).trim() : chunk.searchText}</p>}
                    {chunk.findings.map((finding, index) => (
                      <p key={index}><strong>{finding.kind}</strong> · {finding.text}
                        {finding.uncertainty && <span className="muted"> ({finding.uncertainty})</span>}
                        {finding.citations.map((citation, i) => <button key={i} className="chat-citation" type="button"
                          onClick={() => onOpenCitation(citation)}>{citation.location ?? citation.name}</button>)}
                      </p>
                    ))}
                    {chunk.computations.map((computation) => <details key={computation.id}>
                      <summary>Calculation results</summary>
                      {computation.query && <pre>{computation.query}</pre>}<pre>{computation.code}</pre><pre>{JSON.stringify(computation.value, null, 2)}</pre>
                    </details>)}
                  </details>
                ))}
              </div>}
            </li>
          ))}
        </ul>
      </div>}
      {approval?.length ? <ConfirmationDialog title="Approve evidence processing"
        description={`Provider: ${providers.find(({ id }) => id === approval[0].provider)?.name ?? approval[0].provider}\nInvestigation model: ${approval[0].model}\nEmbedding model: ${approval[0].embeddingModel}\nCase description: ${approval[0].description}\n\nFiles in scope:\n${approval.map(({ name, format }) => `${name} (${format === 'csv' ? 'dataset profile and computation results' : 'text excerpts or visual content'})`).join('\n')}\n\nPreviously approved case evidence eligible for cross-referencing:\n${jobs.filter(job => job.approved && !approval.some(item => item.id === job.id)).map(job => job.name).join('\n') || 'None'}\n\nThe provider may receive the case description, relevant evidence, saved findings and graph context for analysis, embeddings and graph generation. Cross-referencing may include other evidence after its own batch approval. Graph and vector data stay in your local Neo4j database.`}
        action="Approve processing" actionClass="primary" cancelLabel="Later" onCancel={() => setApproval(undefined)}
        onConfirm={() => void approve()} /> : null}
      {diagnosing && jobs.some(job => job.id === diagnosing) && <ProcessingDiagnostics caseId={caseId}
        job={jobs.find(job => job.id === diagnosing)!} onClose={() => setDiagnosing(undefined)} />}
    </section>
  );
}

function ProcessingDiagnostics({ caseId, job, onClose }: { caseId: string; job: ProcessingJob; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [events, setEvents] = useState<ProcessingDiagnostic[]>();
  const [error, setError] = useState('');
  useLayoutEffect(() => { const element = dialog.current; element?.showModal(); return () => element?.close(); }, []);
  useEffect(() => {
    let active = true;
    const refresh = () => void window.evidenceProcessing.diagnostics(caseId, job.id).then(result => {
      if (active) setEvents(result);
    }, () => { if (active) setError('Could not load processing diagnostics.'); });
    refresh();
    const timer = setInterval(refresh, 2000);
    return () => { active = false; clearInterval(timer); };
  }, [caseId, job.id]);
  return <dialog ref={dialog} className="remove-dialog provider-dialog processing-diagnostics" aria-labelledby="processing-diagnostics-title"
    onCancel={event => { event.preventDefault(); onClose(); }}>
    <div className="heading"><h2 id="processing-diagnostics-title">Processing diagnostics</h2><button className="secondary provider-close" type="button" aria-label="Close diagnostics" onClick={onClose}>×</button></div>
    <p>{job.name}</p>
    <p className="muted">{job.provider} · {job.model} · {statusLabel(job)}</p>
    {job.error && <p className="processing-failed">{job.error}</p>}
    {error && <p role="alert">{error}</p>}
    {!events && !error && <p className="muted">Loading diagnostics…</p>}
    {events?.length === 0 && <p className="muted">No diagnostic events have been recorded yet.</p>}
    {events?.map(event => <details className="processing-diagnostic" key={event.id} open={event.event.includes('failed')}>
      <summary><strong>{event.stage} · {event.event.replaceAll('.', ' ')}</strong> <span className="muted">{new Date(event.createdAt).toLocaleTimeString()}
        {typeof event.details.elapsedMs === 'number' && ` · ${(event.details.elapsedMs / 1000).toFixed(2)} s`}</span></summary>
      <pre>{JSON.stringify(event.details, null, 2)}</pre>
    </details>)}
  </dialog>;
}

function statusLabel(job: ProcessingJob) {
  if (job.status === 'analyzing') return { preparing: 'Preparing', analyzing: 'Analyzing', embedding: 'Embedding', indexing: 'Indexing',
    'cross-referencing': 'Cross-referencing', 'generating graph': 'Generating graph', 'publishing graph': 'Publishing graph', complete: 'Complete' }[job.phase];
  if (job.status === 'failed') return `Failed · ${job.phase}`;
  const labels = { queued: 'Queued', preparing: 'Preparing', 'awaiting approval': 'Awaiting approval', analyzing: 'Analyzing',
    complete: 'Complete', failed: 'Failed' };
  return labels[job.status];
}

function stepLabel(job: ProcessingJob, chunk: ProcessedChunk, details: ProcessedChunk[]) {
  const matching = details.filter(item => item.kind === chunk.kind && (job.format !== 'pdf' || item.start === chunk.start));
  const part = matching.length > 1 ? ` · Part ${matching.indexOf(chunk) + 1} of ${matching.length}` : '';
  return `${stepSource(job, chunk)}${part}`;
}

function stepSource(job: ProcessingJob, chunk: NonNullable<ProcessingJob['nextStep']>) {
  if (chunk.kind === 'csv') return 'Analyze CSV dataset';
  if (job.format === 'pdf') return `Page ${chunk.start} · ${chunk.kind === 'media' ? 'Visual review' : 'Text review'}`;
  if (chunk.kind === 'media') return 'Review image';
  return `Review text · ${chunk.start === chunk.end ? `Line ${chunk.start}` : `Lines ${chunk.start}–${chunk.end}`}`;
}

function stepStatus(job: ProcessingJob, chunk: ProcessedChunk, details: ProcessedChunk[]) {
  if (chunk.analyzed) return `${chunk.findings.length} ${chunk.findings.length === 1 ? 'finding' : 'findings'} · Complete`;
  if (!job.approved) return 'Awaiting approval';
  const current = details.find(item => !item.analyzed) === chunk;
  if (current && job.status === 'analyzing') return 'Analyzing…';
  if (current && job.status === 'failed') return 'Failed';
  return 'Waiting';
}

function DatasetPreview({ text }: { text: string }) {
  let profile: { dataRecords: number; columns: { name: string; missing: number }[]; irregularRecords: number; extraColumns: string[] };
  try { profile = JSON.parse(text); }
  catch { return <><p className="muted">Dataset summary</p><pre>{text}</pre></>; }
  if (!Array.isArray(profile.columns)) return <pre>{text}</pre>;
  return <>
    <p>Dataset overview · {profile.dataRecords.toLocaleString()} records · {profile.columns.length} columns</p>
    <ul className="processing-columns">{profile.columns.map((column, index) => (
      <li key={index}>{column.name || `Unnamed column ${index + 1}`}{column.missing > 0 && <span className="muted"> · {column.missing.toLocaleString()} missing values</span>}</li>
    ))}</ul>
    {profile.irregularRecords > 0 && <p>{profile.irregularRecords.toLocaleString()} records have an unexpected number of columns.</p>}
  </>;
}

function errorMessage(failure: unknown) {
  return failure instanceof Error ? failure.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') : 'Could not update evidence processing.';
}
