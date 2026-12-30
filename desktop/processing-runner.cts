import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { CaseProvider } from './cases.js';
import type { GraphConnection, GraphUpdate } from './graph.js';
import { preparationVersion, type ProcessingJob } from './processing.js';
import { startPythonWorker, type WorkerHealth } from './python-worker.cjs';
import type { createProcessingStore } from './processing-store.cjs';

type Store = ReturnType<typeof createProcessingStore>;
type Progress = { stage: string; graphUpdated?: GraphUpdate };
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function createProcessingRunner(store: Store, projectDirectory: string, dataDirectory: string,
  connection: (provider: CaseProvider) => Promise<{ apiKey?: string }>, graphConnection: () => Promise<GraphConnection | undefined>,
  changed: (caseId: string) => void, graphUpdated: (update: GraphUpdate) => void, unavailable: (message: string) => void,
  onWorkerHealth: WorkerHealth) {
  let worker: ReturnType<typeof startPythonWorker<Progress>> | undefined;
  let running = false;
  let current: ProcessingJob | undefined;
  let cleanupCase: string | undefined;
  let canceled = false;
  let paused = 0;
  let stopped = false;
  let idle: Promise<void> = Promise.resolve();

  function clearCheckpoint(caseId: string, id: string) {
    if (!uuid.test(caseId) || !uuid.test(id)) return;
    const path = join(dataDirectory, 'evidence', caseId, `processing-${id}.sqlite`);
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      try { rmSync(path + suffix, { force: true }); } catch { /* Retained until evidence removal. */ }
    }
  }

  function progress(caseId: string, message: Progress) {
    if (stopped) return;
    changed(caseId);
    if (message.graphUpdated) graphUpdated(message.graphUpdated);
  }

  async function stopWorker() {
    const active = worker;
    worker = undefined;
    active?.stop();
    if (active) await active.closed;
  }

  async function process(job: ProcessingJob) {
    const credentials = job.approved ? await connection(job.provider).catch(() => ({ providerUnavailable: true })) : {};
    const graphDatabase = job.approved ? await graphConnection().catch(() => undefined) : undefined;
    if (canceled || stopped) return;
    worker ??= startPythonWorker<Progress>(projectDirectory, dataDirectory, onWorkerHealth);
    const result = await worker('processing:run', { caseId: job.caseId, evidenceId: job.id,
      preparationVersion: preparationVersion(job.format), prepareOnly: !job.approved,
      graphDatabase, ...credentials }, 3_600_000, event => progress(job.caseId, event)) as { status: string };
    if (!canceled && !stopped && result.status === 'complete') clearCheckpoint(job.caseId, job.id);
  }

  async function cleanup(caseId: string) {
    const graphDatabase = await graphConnection();
    if (canceled || stopped) return;
    worker ??= startPythonWorker<Progress>(projectDirectory, dataDirectory, onWorkerHealth);
    await worker('graph:cleanup', { caseId, graphDatabase }, 120_000, event => progress(caseId, event));
  }

  async function drain() {
    if (running || stopped || paused) return;
    running = true;
    try {
      while (!stopped && !paused) {
        const pendingCleanup = store.nextCleanup();
        if (pendingCleanup) cleanupCase = pendingCleanup.caseId;
        else current = store.claim();
        if (!current && !cleanupCase) break;
        const caseId = current?.caseId ?? cleanupCase!;
        changed(caseId);
        try {
          if (current) await process(current);
          else await cleanup(caseId);
        } catch (failure) {
          if (!stopped && !canceled) {
            const message = failure instanceof Error ? failure.message : 'Could not complete background processing.';
            if (current) store.fail(current.id, message);
            else store.failCleanup(caseId, message);
            if (/Neo4j.*(?:unavailable|could not connect)|Set up a graph database/i.test(message)) unavailable(message);
          }
          await stopWorker();
        } finally {
          current = undefined;
          cleanupCase = undefined;
          canceled = false;
          if (!stopped) changed(caseId);
        }
      }
    } finally { running = false; }
  }

  function schedule() { if (!running && !stopped && !paused) idle = drain(); }

  return {
    schedule,
    busy: () => running || paused > 0,
    async publishGraphUpdate<T>(caseId: string, apply: () => Promise<T>) {
      // Serialize the read/check/publish cycle with imports and cleanup, including retries.
      if (current?.caseId === caseId || cleanupCase === caseId || paused || stopped) {
        throw new Error('Wait for evidence processing to finish and retry the graph update.');
      }
      paused++;
      try { return await apply(); }
      finally { paused--; schedule(); }
    },
    async cancel(caseId: string, id?: string) {
      if (current?.caseId === caseId && (!id || current.id === id)) {
        canceled = true;
        await stopWorker();
      }
    },
    async pauseForRemoval(caseId: string) {
      paused++;
      if (current?.caseId === caseId || cleanupCase === caseId) {
        canceled = true;
        if (current) store.requeue(current.id);
        await stopWorker();
        await idle;
      }
    },
    resume() { paused = Math.max(0, paused - 1); schedule(); },
    async stop() { stopped = true; await Promise.all([stopWorker(), idle]); },
  };
}
