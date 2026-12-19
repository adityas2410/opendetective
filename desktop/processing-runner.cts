import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { CaseProvider } from './cases.js';
import { preparationVersion, type ChunkAnalysis, type EvidenceChunk, type ProcessingJob } from './processing.js';
import { startPythonWorker } from './python-worker.cjs';
import type { createProcessingStore } from './processing-store.cjs';

type Store = ReturnType<typeof createProcessingStore>;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function createProcessingRunner(store: Store, projectDirectory: string, dataDirectory: string,
  embeddingModel: (caseId: string) => string, connection: (provider: CaseProvider) => Promise<{ apiKey?: string }>,
  changed: (caseId: string) => void) {
  let worker: ReturnType<typeof startPythonWorker> | undefined;
  let running = false;
  let current: ProcessingJob | undefined;
  let canceled: string | undefined;
  let stopped = false;
  let idle: Promise<void> = Promise.resolve();

  function clearCheckpoint(caseId: string, id: string) {
    if (!uuid.test(caseId) || !uuid.test(id)) return;
    const checkpoint = join(dataDirectory, 'evidence', caseId, `processing-${id}.sqlite`);
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      try { rmSync(checkpoint + suffix, { force: true }); } catch { /* Retained until evidence removal. */ }
    }
  }

  async function process(job: ProcessingJob) {
    const source = { id: job.id, name: job.name, format: job.format };
    const input = { caseId: job.caseId, evidenceId: job.id, source, embeddingModel: embeddingModel(job.caseId) };
    if (job.status === 'preparing') {
      worker ??= startPythonWorker(projectDirectory, dataDirectory);
      const result = await worker('processing:prepare', { ...input, preparationVersion: preparationVersion(source.format) },
        source.format === 'csv' ? 900_000 : 180_000) as EvidenceChunk[];
      if (canceled !== job.id && !stopped) store.savePrepared(job.id, result);
      return;
    }
    const chunk = store.nextChunk(job.id);
    if (!job.approved || !chunk) throw new Error('No approved evidence chunk is available for analysis.');
    const credentials = await connection(job.provider);
    if (canceled === job.id || stopped || store.get(job.id)?.status !== 'analyzing') return;
    worker ??= startPythonWorker(projectDirectory, dataDirectory);
    const result = await worker('processing:analyze', { ...input, chunk, provider: job.provider, model: job.model,
      description: job.description, ...credentials }, chunk.kind === 'csv' ? 900_000 : 240_000) as ChunkAnalysis;
    if (canceled !== job.id && !stopped && store.saveAnalysis(job.id, chunk, result)
        && store.get(job.id)?.status === 'complete') clearCheckpoint(job.caseId, job.id);
  }

  async function drain() {
    if (running || stopped) return;
    running = true;
    try {
      while (!stopped) {
        const job = store.claim();
        if (!job) break;
        current = job;
        changed(job.caseId);
        try {
          await process(job);
        } catch (failure) {
          if (!stopped && canceled !== job.id) {
            store.fail(job.id, failure instanceof Error ? failure.message : 'Could not process this file.');
          }
          // A timed-out or crashed worker can be replaced for the next job.
          if (worker) { worker.stop(); await worker.closed; worker = undefined; }
        } finally {
          current = undefined;
          if (canceled === job.id) canceled = undefined;
          changed(job.caseId);
        }
      }
    } finally { running = false; }
  }

  return {
    schedule() {
      if (!running && !stopped) idle = drain();
    },
    async cancel(caseId: string, id?: string) {
      if (current?.caseId === caseId && (!id || current.id === id)) {
        canceled = current.id;
        const activeWorker = worker;
        worker = undefined;
        activeWorker?.stop();
        if (activeWorker) await activeWorker.closed;
      }
      if (id) clearCheckpoint(caseId, id);
    },
    stop() {
      stopped = true;
      worker?.stop();
      return idle;
    },
  };
}
