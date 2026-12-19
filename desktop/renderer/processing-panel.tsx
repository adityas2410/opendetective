import { useEffect, useState } from 'react';
import type { EvidenceCitation, EvidenceChange } from '../evidence';
import type { ProcessingApi, ProcessingJob, ProcessedChunk } from '../processing';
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
  const [details, setDetails] = useState<ProcessedChunk[]>();
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const viewed = jobs.find(({ id }) => id === viewing);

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
        <span className="muted">{complete} of {jobs.length} analyzed {expanded ? '▴' : '▾'}</span>
      </button>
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
                  {statusLabel(job)}{job.total > 0 && job.status !== 'complete' ? ` · ${job.completed}/${job.total} chunks` : ''}
                </span>
                {job.prepared && <button className="secondary" type="button" aria-expanded={viewing === job.id}
                  onClick={() => { setDetails(undefined); setViewing(viewing === job.id ? undefined : job.id); }}>View analysis</button>}
                {job.status === 'failed' && <button className="secondary" type="button" disabled={saving}
                  onClick={() => void retry(job.id)}>Retry</button>}
                {['queued', 'preparing', 'analyzing'].includes(job.status) && <button className="secondary" type="button" disabled={saving}
                  onClick={() => void cancel(job.id)}>Cancel</button>}
              </div>
              {job.error && <p className="processing-failed">{job.error}</p>}
              {viewing === job.id && <div className="processing-details">
                {!details ? <p className="muted">Loading analysis…</p> : details.map((chunk) => (
                  <details key={chunk.id} className="processing-chunk">
                    <summary>{chunk.kind === 'media' ? 'Visual analysis' : chunk.kind === 'csv' ? 'CSV analysis' : 'Text chunk'} {chunk.index + 1}
                      {' · '}{chunk.analyzed ? `${chunk.findings.length} findings` : 'Pending analysis'}</summary>
                    {(chunk.searchText || chunk.text) && <pre>{chunk.searchText || chunk.text}</pre>}
                    {chunk.findings.map((finding, index) => (
                      <p key={index}><strong>{finding.kind}</strong> · {finding.text}
                        {finding.uncertainty && <span className="muted"> ({finding.uncertainty})</span>}
                        {finding.citations.map((citation, i) => <button key={i} className="chat-citation" type="button"
                          onClick={() => onOpenCitation(citation)}>{citation.location ?? citation.name}</button>)}
                      </p>
                    ))}
                    {chunk.computations.map((computation) => <details key={computation.id}>
                      <summary>{computation.engine === 'duckdb' ? 'DuckDB query' : 'Python computation'}</summary>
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
        description={`Provider: ${providers.find(({ id }) => id === approval[0].provider)?.name ?? approval[0].provider}\nModel: ${approval[0].model}\nCase description: ${approval[0].description}\n\nFiles in scope:\n${approval.map(({ name, format }) => `${name} (${format === 'csv' ? 'dataset profile and computation results' : 'text excerpts or visual content'})`).join('\n')}\n\nThe selected model may receive the displayed case description and relevant material from these files for analysis.`}
        action="Approve processing" actionClass="primary" cancelLabel="Later" onCancel={() => setApproval(undefined)}
        onConfirm={() => void approve()} /> : null}
    </section>
  );
}

function statusLabel(job: ProcessingJob) {
  const labels = { queued: 'Queued', preparing: 'Preparing', 'awaiting approval': 'Awaiting approval', analyzing: 'Analyzing',
    complete: 'Analyzed', failed: 'Failed' };
  return labels[job.status];
}

function errorMessage(failure: unknown) {
  return failure instanceof Error ? failure.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') : 'Could not update evidence processing.';
}
