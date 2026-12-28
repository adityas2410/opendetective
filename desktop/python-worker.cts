import { spawn } from 'node:child_process';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { app } from 'electron';
import { runCsvSandbox } from './csv-sandbox.cjs';
import type { ChatProgress } from './chat.js';

type ProgressListener<T> = (progress: T) => void;

export type WorkerHealth = (state: 'timeout' | 'unexpected stop' | 'ready', caseId?: string) => void;

export function startPythonWorker<TProgress = ChatProgress>(projectDirectory: string, dataDirectory: string,
  onHealth?: WorkerHealth) {
  const windows = process.platform === 'win32';
  const venvPython = join(projectDirectory, '.venv', ...(windows ? ['Scripts', 'python.exe'] : ['bin', 'python']));
  const python = existsSync(venvPython) ? venvPython : windows ? 'python' : 'python3';
  const worker = spawn(python, ['-X', 'utf8', '-B', '-m', 'opendetective.worker', dataDirectory, projectDirectory], {
    cwd: join(projectDirectory, 'src'),
    windowsHide: true,
    env: { ...process.env, LANGSMITH_TRACING: 'false', LANGCHAIN_TRACING_V2: 'false' },
  });
  const responses = createInterface({ input: worker.stdout });
  const pending = new Map<number, {
    resolve: (result: unknown) => void;
    reject: (error: Error) => void;
    onProgress?: ProgressListener<TProgress>;
    sandbox?: AbortController;
    caseId?: string;
  }>();
  let nextId = 0;
  let stopping = false;
  const cases = new Set<string>();
  const closed = new Promise<void>((resolve) => worker.once('close', () => {
    if (worker.pid) {
      for (const caseId of cases) {
        const directory = join(dataDirectory, 'evidence', caseId);
        try {
          for (const entry of readdirSync(directory, { withFileTypes: true })) {
            if (entry.isDirectory() && entry.name.startsWith(`csv-query-${worker.pid}-`)) {
              rmSync(join(directory, entry.name), { recursive: true, force: true });
            }
          }
        } catch { /* Remaining temporary files can be removed at startup. */ }
      }
    }
    resolve();
  }));

  function stop() {
    if (stopping) return;
    stopping = true;
    responses.close();
    worker.stdin.destroy();
    worker.kill();
    for (const request of pending.values()) {
      request.sandbox?.abort();
      request.reject(new Error('The Python worker stopped.'));
    }
    pending.clear();
  }

  function fail(error: unknown) {
    if (stopping) return;
    const reason = error === 'Timed out waiting for Python.' ? 'timeout' : 'unexpected stop';
    const affected = new Set([...pending.values()].map(request => request.caseId));
    if (!affected.size) affected.add(undefined);
    for (const caseId of affected) onHealth?.(reason, caseId);
    console.error('Python worker:', error);
    stop();
  }

  app.once('will-quit', stop);
  worker.on('error', fail);
  worker.stdin.on('error', fail);
  worker.stderr.on('data', (chunk: Buffer) => process.stderr.write(chunk));
  worker.once('close', (code, signal) => {
    fail(`Exited (${signal ?? code}).`);
    app.removeListener('will-quit', stop);
  });
  responses.on('line', (line) => {
    try {
      const response = JSON.parse(line);
      const request = pending.get(response?.id);
      if (!request) return;
      if (response.sandbox) {
        if (request.sandbox) throw new Error('Overlapping CSV sandbox requests.');
        const controller = new AbortController();
        request.sandbox = controller;
        void runCsvSandbox(response.sandbox, controller.signal).catch((error: unknown) => ({
          error: error instanceof Error ? error.message : 'CSV computation failed.',
        })).then(result => {
          request.sandbox = undefined;
          if (!stopping && pending.get(response.id) === request) {
            worker.stdin.write(`${JSON.stringify({ id: response.id, sandboxResult: result })}\n`);
          }
        }).catch(fail);
        return;
      }
      // Progress is an extra line on the same request. Only the final reply settles it.
      if (response.progress) {
        request.onProgress?.(response.progress);
        return;
      }
      pending.delete(response.id);
      if (typeof response.error === 'string') request.reject(new Error(response.error));
      else {
        onHealth?.('ready', request.caseId);
        request.resolve(response.result);
      }
    } catch (error) {
      fail(error);
    }
  });
  function request(method: string, params = {}, timeoutMs = 60000, onProgress?: ProgressListener<TProgress>): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (stopping) {
        reject(new Error('The Python worker is unavailable. Restart OpenDetective to try again.'));
        return;
      }
      const id = ++nextId;
      const caseId = (params as { caseId?: unknown }).caseId;
      if (typeof caseId === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(caseId)) cases.add(caseId);
      const timeout = setTimeout(() => fail('Timed out waiting for Python.'), timeoutMs);
      pending.set(id, {
        caseId: typeof caseId === 'string' ? caseId : undefined,
        resolve: (result) => { clearTimeout(timeout); resolve(result); },
        reject: (error) => { clearTimeout(timeout); reject(error); },
        onProgress,
      });
      worker.stdin.write(`${JSON.stringify({ id, method, ...params })}\n`);
    });
  }
  void request('ping', {}, 5000).then((result) => {
    if (result === 'pong') console.info('Python worker: pong');
    else fail('Unexpected ping response.');
  }, fail);

  // The worker processes requests serially. Start each timeout when its request is sent.
  let queue: Promise<unknown> = Promise.resolve();
  const send = (method: string, params = {}, timeoutMs?: number, onProgress?: ProgressListener<TProgress>) => {
    const result = queue.then(() => request(method, params, timeoutMs, onProgress));
    queue = result.catch(() => undefined);
    return result;
  };
  function review(token: string, approved: boolean) {
    if (!stopping && pending.size === 1) {
      worker.stdin.write(JSON.stringify({ review: token, approved }) + '\n');
    }
  }
  return Object.assign(send, { stop, closed, review });
}
