import { app, BrowserWindow, session } from 'electron';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const maxInput = 32 * 1024 * 1024;
const maxOutput = 32 * 1024;
const memoryLimitKB = 768 * 1024;
const mimeTypes: Record<string, string> = { html: 'text/html', js: 'text/javascript', wasm: 'application/wasm', json: 'application/json', py: 'text/plain' };
const policy = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const sandboxWindows = new WeakSet<BrowserWindow>();

export function workspaceWindows() {
  return BrowserWindow.getAllWindows().filter(window => !sandboxWindows.has(window));
}

type CsvRequest = { code: string; files: { id: string; data: string }[];
  dataset?: { columns: string[]; rows: unknown[][] };
  sourceReferences?: { id: string; start: number; end: number }[] };

export async function runCsvSandbox(request: CsvRequest, signal: AbortSignal, timeoutMs = 45_000,
  maximumMemoryKB = memoryLimitKB): Promise<unknown> {
  if (signal.aborted) throw new Error('CSV analysis canceled.');
  if (typeof request?.code !== 'string' || !request.code.trim() || request.code.length > 12_000 ||
      !Array.isArray(request.files) || request.files.length > 8 ||
      (!request.files.length && !request.dataset) || (request.files.length > 0 && Boolean(request.dataset)) ||
      request.files.some(file => typeof file?.id !== 'string' || typeof file.data !== 'string' || !/^[\da-f-]{36}$/i.test(file.id)) ||
      request.files.reduce((size, file) => size + Buffer.byteLength(file.data, 'base64'), 0) > maxInput ||
      (request.dataset && (!Array.isArray(request.dataset.columns) || !Array.isArray(request.dataset.rows) ||
        !request.dataset.columns.every(column => typeof column === 'string') ||
        !Array.isArray(request.sourceReferences) || Buffer.byteLength(JSON.stringify(request.dataset)) > maxInput))) {
    throw new Error('Select a bounded Python calculation or filter the dataset with DuckDB first.');
  }
  const directory = join(__dirname, '../csv-sandbox');
  const assets = new Set<string>(JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8')));
  if (signal.aborted) throw new Error('CSV analysis canceled.');
  const origin = `https://${randomUUID()}.csv-sandbox.invalid`;
  const partition = session.fromPartition(`csv-${randomUUID()}`, { cache: false });
  function allowed(url: string) {
    const parsed = new URL(url);
    return parsed.origin === origin && !parsed.search && assets.has(parsed.pathname.slice(1));
  }
  partition.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !allowed(details.url) }));
  partition.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  partition.setPermissionCheckHandler(() => false);
  partition.protocol.handle('https', async request => {
    if (!allowed(request.url) || request.method !== 'GET') return new Response(null, { status: 403 });
    const filename = new URL(request.url).pathname.slice(1);
    const bytes = await readFile(join(directory, filename));
    return new Response(new Uint8Array(bytes), { headers: {
      'Content-Type': mimeTypes[filename.split('.').pop() ?? ''] ?? 'application/octet-stream',
      'Content-Security-Policy': policy,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    } });
  });
  const window = new BrowserWindow({ show: false, webPreferences: {
    session: partition, sandbox: true, contextIsolation: true, nodeIntegration: false, nodeIntegrationInWorker: false,
    devTools: false, webSecurity: true, spellcheck: false,
  } });
  sandboxWindows.add(window);
  const contents = window.webContents;
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', event => event.preventDefault());
  contents.on('will-frame-navigate', event => event.preventDefault());

  let rejectLimit!: (error: Error) => void;
  const aborted = new Promise<never>((_resolve, reject) => { rejectLimit = reject; });
  const cancel = () => rejectLimit(new Error('CSV analysis canceled.'));
  signal.addEventListener('abort', cancel, { once: true });
  if (signal.aborted) cancel();
  const timer = setTimeout(() => rejectLimit(new Error('CSV computation exceeded the execution time limit.')), timeoutMs);
  const monitor = setInterval(() => {
    if (contents.isDestroyed()) return;
    const memory = app.getAppMetrics().find(metric => metric.pid === contents.getOSProcessId())?.memory;
    if (memory && Math.max(memory.workingSetSize, memory.privateBytes ?? 0) > maximumMemoryKB) {
      rejectLimit(new Error('CSV computation exceeded the memory limit. Try a smaller calculation.'));
    }
  }, 250);
  try {
    const evaluate = async () => {
      await window.loadURL(`${origin}/index.html`);
      const output: unknown = await contents.executeJavaScript(`globalThis.runCsv(${JSON.stringify(request)})`);
      if (typeof output !== 'string' || Buffer.byteLength(output) > maxOutput) throw new Error('CSV computation exceeded the output limit.');
      return JSON.parse(output);
    };
    return await Promise.race([evaluate(), aborted]);
  } finally {
    signal.removeEventListener('abort', cancel);
    clearTimeout(timer);
    clearInterval(monitor);
    if (!window.isDestroyed()) window.destroy();
    partition.protocol.unhandle('https');
    void partition.clearStorageData().catch(() => {});
  }
}
