import { app, BrowserWindow, ipcMain, Notification, shell } from 'electron';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MAX_DESCRIPTION_LENGTH, MAX_TITLE_LENGTH, caseModelConfiguration, caseProviders,
  type CaseDetails, type CaseModelCatalog, type CaseModelConfiguration, type CaseProvider, type CaseRecord } from './cases.js';
import { registerEvidence } from './evidence-store.cjs';
import { createChatStore } from './chat-store.cjs';
import { startPythonWorker, type WorkerHealth } from './python-worker.cjs';
import { createProviderStore } from './provider-store.cjs';
import { createProcessingStore } from './processing-store.cjs';
import { createDiagnosticsStore } from './diagnostics-store.cjs';
import type { DiagnosticFilter } from './processing.js';
import { createProcessingRunner } from './processing-runner.cjs';
import { createGraphDatabase } from './graph-database.cjs';
import type { CheckpointResult, CheckpointRequest, GraphConnection, GraphSnapshot, GraphUpdate } from './graph.js';
import { workspaceWindows } from './csv-sandbox.cjs';
import { providers, type CustomEndpoint, type Provider, type ProviderSettings } from './providers.js';
import type { ChatProgress, ChatProgressEvent, Conversation } from './chat.js';
import type { CsvPage } from './evidence.js';

function requireProvider(value: unknown): asserts value is Provider {
  if (!providers.some(({ id }) => id === value)) throw new Error('Choose a supported provider.');
}

function readApiKey(value: unknown) {
  if (typeof value !== 'string' || value.length > 4096 || !/^[!-~]+$/.test(value.trim())) {
    throw new Error('Paste a valid API key without spaces or line breaks.');
  }
  return value.trim();
}

function validModel(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9._:/@+~-]{0,239}$/i.test(value);
}

function requireCaseProvider(value: unknown): asserts value is CaseProvider {
  if (!caseProviders.some((provider) => provider === value)) {
    throw new Error('Choose a provider that supports investigation and embedding models.');
  }
}

function readCaseModels(value: unknown): CaseModelConfiguration {
  const { provider, investigationModel, embeddingModel } = (value ?? {}) as Partial<CaseModelConfiguration>;
  requireCaseProvider(provider);
  if (!validModel(investigationModel) || !validModel(embeddingModel)) {
    throw new Error('Choose an investigation model and an embedding model.');
  }
  return { provider, investigationModel, embeddingModel };
}

function readCustomEndpoint(value: unknown): CustomEndpoint {
  const { url, model } = (value ?? {}) as Partial<CustomEndpoint>;
  if (!validModel(model)) throw new Error('Enter a valid endpoint model ID.');
  if (typeof url !== 'string' || url.length > 2048 || !URL.canParse(url)) throw new Error('Enter the endpoint base URL.');
  const endpoint = new URL(url);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname);
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
      (endpoint.protocol !== 'https:' && !(loopback && endpoint.protocol === 'http:'))) {
    throw new Error('Use an HTTPS base URL, or HTTP for a local endpoint. Put credentials in the API key field.');
  }
  return { url: endpoint.href.replace(/\/+$/, ''), model };
}

function openWindow() {
  const window = new BrowserWindow({
    title: 'OpenDetective',
    width: 1080,
    height: 700,
    minWidth: 640,
    minHeight: 480,
    backgroundColor: '#101519',
    autoHideMenuBar: true,
    webPreferences: { preload: join(__dirname, 'preload.cjs') },
  });

  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.on('closed', () => {
    if (process.platform !== 'darwin' && !workspaceWindows().length) app.quit();
  });
  void window.loadFile(join(__dirname, '../renderer/index.html'));
}

function readCaseDetails(value: unknown): CaseDetails {
  if (typeof value !== 'object' || value === null) throw new Error('Enter valid case details.');
  const { title, description } = value as Partial<CaseDetails>;
  if (typeof title !== 'string' || !title.trim() || title.trim().length > MAX_TITLE_LENGTH) {
    throw new Error('Enter a valid case title.');
  }
  if (typeof description !== 'string' || !description.trim() || description.length > MAX_DESCRIPTION_LENGTH) {
    throw new Error('Enter a valid investigation description.');
  }
  return { title: title.trim(), description: description.trim() };
}

void app.whenReady().then(() => {
  const dataDirectory = app.getPath('userData');
  mkdirSync(dataDirectory, { recursive: true });
  const database = new DatabaseSync(join(dataDirectory, 'opendetective.sqlite'), {
    timeout: 5000,
  });
  database.exec('BEGIN IMMEDIATE');
  try {
    database.exec(`
      CREATE TABLE IF NOT EXISTS cases (
        id TEXT PRIMARY KEY NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL DEFAULT '',
        provider TEXT,
        investigationModel TEXT,
        embeddingModel TEXT
      ) STRICT
    `);
    const columns = database.prepare('PRAGMA table_info(cases)').all();
    if (!columns.some((column) => column.name === 'description')) {
      database.exec("ALTER TABLE cases ADD COLUMN description TEXT NOT NULL DEFAULT ''");
    }
    if (!columns.some((column) => column.name === 'updatedAt')) {
      database.exec("ALTER TABLE cases ADD COLUMN updatedAt TEXT NOT NULL DEFAULT ''");
    }
    for (const name of ['provider', 'investigationModel', 'embeddingModel']) {
      if (!columns.some((column) => column.name === name)) database.exec(`ALTER TABLE cases ADD COLUMN ${name} TEXT`);
    }
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
  const chatRequests = new Map<string, string>();
  const restoringCases = new Set<string>();
  const workerHealth = (task: string, defaultCase?: string): WorkerHealth => (state, caseId = defaultCase) => {
    if (shuttingDown) return;
    if (state === 'ready') diagnostics.workerReady(task, caseId);
    else diagnostics.record('Python', 'worker.failed', { task, reason: state }, caseId);
  };
  let previewWorker: ReturnType<typeof startPythonWorker> | undefined;
  let graphWorker: ReturnType<typeof startPythonWorker> | undefined;
  let graphQueue: Promise<unknown> = Promise.resolve();
  let shuttingDown = false;
  const previews = new Set<{ caseId: string; id: string }>();
  const caseColumns = 'id, title, description, createdAt, updatedAt, provider, investigationModel, embeddingModel';
  const findCase = database.prepare(`SELECT ${caseColumns} FROM cases WHERE id = ?`);
  const touchCase = database.prepare('UPDATE cases SET updatedAt = max(updatedAt, ?) WHERE id = ?');

  function notifyActivity(caseId: string) {
    const record = findCase.get(caseId);
    if (!record) return;
    for (const window of workspaceWindows()) window.webContents.send('cases:activity', record);
  }

  async function cancelPreview(caseId: string, id?: string) {
    if (previewWorker && [...previews].some(item => item.caseId === caseId && (!id || item.id === id))) {
      const worker = previewWorker;
      previewWorker = undefined;
      worker.stop();
      await worker.closed;
    }
  }

  async function readCsvPage(caseId: string, id: string, page: number): Promise<CsvPage> {
    if (app.isPackaged) throw new Error('CSV preview is available in the development build.');
    const job = processingStore.get(id);
    if (job?.status === 'failed' && !job.prepared && job.error?.startsWith('Processing canceled')) {
      throw new Error('CSV preparation was canceled. Retry evidence processing to open this preview.');
    }
    const build = !job || job.prepared || job.status === 'failed';
    const item = { caseId, id };
    previews.add(item);
    const worker = previewWorker ??= startPythonWorker(app.getAppPath(), dataDirectory, workerHealth('CSV preview'));
    try {
      return await worker('csv:page', { caseId, evidenceId: id, page, build }, build ? 900_000 : 30_000) as CsvPage;
    } catch (error) {
      if (previewWorker === worker) { previewWorker = undefined; worker.stop(); await worker.closed; }
      throw error;
    } finally { previews.delete(item); }
  }

  function graphRequest(method: 'graph:load' | 'graph:test', params: { caseId: string } | { graphDatabase: GraphConnection }) {
    const result = graphQueue.then(async () => {
      if (shuttingDown) throw new Error('OpenDetective is closing.');
      if ('caseId' in params) requireCase(params.caseId);
      if (app.isPackaged) throw new Error('Knowledge Graph is available in the development build.');
      const worker = graphWorker ??= startPythonWorker(app.getAppPath(), dataDirectory, workerHealth('Graph'));
      try {
        return await worker(method, params, 60_000);
      } catch (error) {
        if (graphWorker === worker) { graphWorker = undefined; worker.stop(); await worker.closed; }
        throw error;
      }
    });
    graphQueue = result.catch(() => undefined);
    return result;
  }

  registerEvidence(database, dataDirectory, (caseId) => [...chatRequests.values()].includes(caseId), notifyActivity,
    requireImportConfiguration, {
      enqueue: (caseId, id, batchId, configuration) => processingStore.enqueue(caseId, id, batchId, configuration),
      schedule: (caseId) => { notifyProcessing(caseId); processingRunner?.schedule(); },
      restoring: caseId => restoringCases.has(caseId),
      cancel: async (caseId, id) => {
        await Promise.all([processingRunner?.pauseForRemoval(caseId), cancelPreview(caseId, id)]);
      },
      resume: () => processingRunner?.resume(),
    }, readCsvPage);
  const processingStore = createProcessingStore(database);
  const diagnostics = createDiagnosticsStore(database);
  diagnostics.record('Application', 'app.started', { version: app.getVersion() });
  app.on('render-process-gone', (_event, _contents, details) => {
    if (details.reason !== 'clean-exit' && !shuttingDown) {
      diagnostics.record('Application', 'renderer.failed', { reason: details.reason, exitCode: details.exitCode });
    }
  });
  const chatStore = createChatStore(database, dataDirectory);
  const availableCase = database.prepare(`
    SELECT id FROM cases WHERE id = ?
    AND id NOT IN (SELECT caseId FROM pending_case_deletions)
  `);
  const requestPython = app.isPackaged ? undefined : startPythonWorker(app.getAppPath(), dataDirectory, workerHealth('Providers'));
  const providerStore = createProviderStore(database);
  async function providerConnection(provider: Provider) {
    if (provider !== 'custom') {
      if (providerStore.disabled(provider)) {
        throw new Error('Add an API key in Settings â†’ API providers.');
      }
      return { apiKey: await providerStore.key(provider) };
    }
    const custom = readCustomEndpoint(providerStore.custom());
    const apiKey = await providerStore.key(provider);
    if (providerStore.custom()?.url !== custom.url) throw new Error('The custom endpoint changed. Try again.');
    return { custom, apiKey };
  }

  function notifyProcessing(caseId: string) {
    if (shuttingDown) return;
    for (const window of workspaceWindows()) {
      if (!window.webContents.isDestroyed()) window.webContents.send('processing:change', caseId);
      if (!window.webContents.isDestroyed()) window.webContents.send('graph-db:change', { ...graphDatabase.status(), pendingCleanup: processingStore.cleanupCount() });
    }
  }

  function notifyGraph(update: GraphUpdate) {
    if (shuttingDown) return;
    const record = findCase.get(update.caseId) as CaseRecord | undefined;
    if (!record) return;
    touchCase.run(new Date().toISOString(), update.caseId);
    notifyActivity(update.caseId);
    const event = { ...update, title: record.title };
    const windows = workspaceWindows();
    for (const window of windows) if (!window.webContents.isDestroyed()) window.webContents.send('graph:updated', event);
    if (Notification.isSupported() && !windows.some(window => window.isFocused())) {
      const notification = new Notification({ title: 'Knowledge graph updated', body: record.title });
      notification.on('click', () => {
        const window = workspaceWindows()[0];
        if (window) { window.show(); window.focus(); window.webContents.send('graph:open', update.caseId); }
      });
      notification.show();
    }
  }

  const graphDatabase = createGraphDatabase(database, dataDirectory, providerStore.secureStorage,
    (connection) => graphRequest('graph:test', { graphDatabase: connection }) as Promise<{ version: string }>,
    (status) => {
      if (shuttingDown) return;
      if (status.state === 'failed' || status.state === 'ready') {
        diagnostics.record('Neo4j', status.state === 'ready' ? 'connection.ready' : 'connection.failed',
          { mode: status.mode ?? 'unknown' });
      }
      for (const window of workspaceWindows()) if (!window.webContents.isDestroyed()) window.webContents.send('graph-db:change', { ...status, pendingCleanup: processingStore.cleanupCount() });
      if (status.state === 'ready') { processingStore.retryCleanup(); processingRunner?.schedule(); }
    }, success => diagnostics.record('Docker', success ? 'engine.ready' : 'engine.failed'));

  function processingConfiguration(caseId: string) {
    const record = findCase.get(caseId) as CaseRecord | undefined;
    const configuration = record && caseModelConfiguration(record);
    if (!configuration || !record?.description.trim()) throw new Error('Create a configured case before importing evidence.');
    return { provider: configuration.provider, model: configuration.investigationModel, description: record.description };
  }

  const processingRunner = app.isPackaged ? undefined : createProcessingRunner(processingStore, app.getAppPath(), dataDirectory,
    providerConnection, graphDatabase.connection, notifyProcessing, notifyGraph, graphDatabase.unavailable, workerHealth('Processing'));

  async function caseCatalog(provider: CaseProvider): Promise<CaseModelCatalog> {
    if (!requestPython) throw new Error('Model discovery is available in the development build.');
    const connection = await providerConnection(provider);
    return await requestPython('cases:models', { provider, ...connection }, 120_000) as CaseModelCatalog;
  }

  async function requireAvailableModels(configuration: CaseModelConfiguration, checkEmbedding: boolean) {
    const catalog = await caseCatalog(configuration.provider);
    if (!catalog.investigation.some(({ id }) => id === configuration.investigationModel)) {
      throw new Error('The selected investigation model is unavailable. Refresh the models and choose another.');
    }
    if (checkEmbedding && !catalog.embedding.some(({ id }) => id === configuration.embeddingModel)) {
      throw new Error('The selected embedding model is unavailable. Refresh the models and choose another.');
    }
  }

  async function requireImportConfiguration(caseId: string) {
    if (processingStore.hasEarlierProcessing(caseId)) throw new Error('Create a fresh case for the automatic evidence and graph workflow.');
    if (graphDatabase.status().state !== 'ready') throw new Error('Connect a graph database in Settings â†’ Graph database before importing evidence.');
    const configuration = processingConfiguration(caseId);
    const { provider } = configuration;
    if (!processingRunner) throw new Error('Evidence processing is available in the development build.');
    if (provider !== 'ollama') await providerConnection(provider);
      if (providerStore.disabled(provider)) throw new Error('Connect the case provider in Settings â†’ API providers before importing evidence.');
    return configuration;
  }
  ipcMain.handle('providers:status', async (): Promise<ProviderSettings> => {
    const sources = Object.fromEntries(providers.map(({ id }) => [id, providerStore.source(id)])) as ProviderSettings['sources'];
    const secureStorage = await providerStore.secureStorage();
    if (requestPython && Object.values(sources).includes('none')) {
      const environment = await requestPython('providers:environment').catch(() => undefined) as Provider[] | undefined;
      for (const provider of environment ?? []) {
        if (sources[provider] === 'none' && !providerStore.disabled(provider)) sources[provider] = 'environment';
      }
    }
    return { sources, secureStorage, custom: providerStore.custom() };
  });
  ipcMain.handle('providers:save', (_event, changes: unknown, endpoint: unknown) => {
    if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw new Error('Invalid provider changes.');
    const keys = new Map<Provider, string | null>();
    for (const [provider, value] of Object.entries(changes)) {
      requireProvider(provider);
      if (provider === 'ollama') throw new Error('Local Ollama uses no API key.');
      keys.set(provider, value === null ? null : readApiKey(value));
    }
    const custom = endpoint === undefined ? undefined : readCustomEndpoint(endpoint);
    if (keys.has('custom') && !custom && !providerStore.custom()) throw new Error('Enter the custom endpoint first.');
    return providerStore.save(keys, custom);
  });
  ipcMain.handle('providers:reveal', async (_event, provider: unknown) => {
    requireProvider(provider);
    const saved = await providerStore.key(provider);
    if (saved && !providerStore.disabled(provider)) return saved;
    if (!providerStore.disabled(provider) && requestPython && provider !== 'custom' && provider !== 'ollama') {
      const key = await requestPython('providers:environment-key', { provider });
      if (typeof key === 'string' && key && !providerStore.disabled(provider)) return key;
    }
    throw new Error('No API key is configured.');
  });
  const chatEvidence = database.prepare(`
    SELECT id, name, format FROM evidence WHERE caseId = ?
    AND id NOT IN (SELECT id FROM pending_evidence_removals) ORDER BY name, id
  `);

  function requireCase(caseId: unknown): asserts caseId is string {
    if (typeof caseId !== 'string' || !availableCase.get(caseId)) throw new Error('Case not found.');
  }

  ipcMain.handle('processing:list', (_event, caseId: unknown) => {
    requireCase(caseId);
    return processingStore.list(caseId);
  });
  ipcMain.handle('graph:load', async (_event, caseId: unknown) => {
    requireCase(caseId);
    const snapshot = await graphRequest('graph:load', { caseId }) as GraphSnapshot;
    return { ...snapshot, cleanupPending: processingStore.cleanupPending(caseId), cleanupError: processingStore.cleanupError(caseId) ?? undefined };
  });
  ipcMain.handle('graph:checkpoints', async (_event, caseId: unknown, input: CheckpointRequest) => {
    requireCase(caseId);
    if (!requestPython || !processingRunner) throw new Error('Checkpoints require the development build.');
    if (!input || !['list', 'save', 'restore', 'preview', 'delete'].includes(input.action) ||
        (input.checkpointId !== undefined && typeof input.checkpointId !== 'string')) {
      throw new Error('Invalid checkpoint request.');
    }
    const invoke = requestPython;
    const run = async () => {
      const graphDatabaseConfig = input.action === 'restore' ? await graphDatabase.connection() : undefined;
      return await invoke('graph:checkpoints', { caseId, action: input.action, checkpointId: input.checkpointId,
        name: input.name, choice: input.choice, revision: input.revision, graphDatabase: graphDatabaseConfig },
        120_000) as CheckpointResult;
    };
    if (input.action !== 'restore') return run();
    if (restoringCases.has(caseId)) throw new Error('A restore is already running.');
    restoringCases.add(caseId);
    try {
      const result = await processingRunner.publishGraphUpdate(caseId, run);
      if (result.graphUpdated) notifyGraph(result.graphUpdated);
      return result;
    } finally { restoringCases.delete(caseId); }
  });
  ipcMain.handle('graph:retry-cleanup', (_event, caseId: unknown) => {
    requireCase(caseId); processingStore.retryCleanup(caseId); processingRunner?.schedule();
  });
  ipcMain.handle('graph-db:status', () => ({ ...graphDatabase.status(), pendingCleanup: processingStore.cleanupCount() }));
  ipcMain.handle('graph-db:configure', (_event, value: unknown) => {
    if (processingRunner?.busy()) throw new Error('Wait for evidence processing to finish before changing the graph connection.');
    return graphDatabase.configure(value);
  });
  ipcMain.handle('graph-db:retry', () => graphDatabase.retry());
  ipcMain.handle('graph-db:test', () => graphDatabase.testConnection());
  ipcMain.handle('graph-db:install-guide', () => shell.openExternal('https://docs.docker.com/get-docker/'));
  ipcMain.handle('processing:details', (_event, caseId: unknown, id: unknown) => {
    requireCase(caseId);
    if (typeof id !== 'string') throw new Error('Evidence not found.');
    return processingStore.details(caseId, id);
  });
  ipcMain.handle('diagnostics:list', (_event, filter: DiagnosticFilter) => {
    if ((filter?.chatId !== undefined && typeof filter.chatId !== 'string') || typeof filter?.issuesOnly !== 'boolean' || typeof filter.component !== 'string' ||
        typeof filter.search !== 'string' || typeof filter.day !== 'string') throw new Error('Invalid diagnostics filter.');
    return diagnostics.list(filter);
  });
  ipcMain.handle('processing:approve', (_event, caseId: unknown, batchId: unknown, ids: unknown) => {
    requireCase(caseId);
    if (typeof batchId !== 'string' || !Array.isArray(ids) || !ids.length || !ids.every((id) => typeof id === 'string')) {
      throw new Error('Choose the evidence processing scope.');
    }
    processingStore.approve(caseId, batchId, ids);
    notifyProcessing(caseId);
    processingRunner?.schedule();
  });
  ipcMain.handle('processing:retry', async (_event, caseId: unknown, id: unknown) => {
    requireCase(caseId);
    if (typeof id !== 'string') throw new Error('Evidence not found.');
    const configuration = processingConfiguration(caseId);
    processingStore.retry(caseId, id, configuration);
    notifyProcessing(caseId);
    processingRunner?.schedule();
  });

  ipcMain.handle('processing:cancel', async (_event, caseId: unknown, id: unknown) => {
    requireCase(caseId);
    if (typeof id !== 'string') throw new Error('Evidence not found.');
    if (!processingStore.cancel(caseId, id)) return;
    notifyProcessing(caseId);
    await processingRunner?.cancel(caseId, id);
    processingRunner?.schedule();
  });

  async function chat(method: string, caseId: unknown, chatId: unknown, params = {},
    onProgress?: (progress: ChatProgress) => void, catalog?: { id: string; name: string; format: string }[]) {
    requireCase(caseId);
    if (typeof chatId !== 'string' || !chatStore.has(caseId, chatId)) throw new Error('Chat not found in this case.');
    if (!requestPython) throw new Error('Chat is available in the development build.');
    if (chatRequests.has(chatId)) throw new Error('Wait for the current request in this chat to finish.');
    const turn = method === 'chat:send' ? { turnId: (params as { turnId: string }).turnId,
      worker: startPythonWorker(app.getAppPath(), dataDirectory, workerHealth('Chat', caseId)) } : undefined;
    chatRequests.set(chatId, caseId);
    const started = Date.now();
    if (turn) {
      diagnostics.record('Chat', 'request.started', { chatId, turnId: turn.turnId }, caseId);
    }
    try {
      // One send can now run the whole evidence loop, including up to 15 model calls.
      const result = await (turn?.worker ?? requestPython)(method, { caseId, chatId, ...params, catalog, graphUpdates: true },
        method === 'chat:send' ? 900_000 : undefined, onProgress) as Conversation & {
          proposalDiagnostic?: Record<string, string | number>;
        };
      if (turn && result.proposalDiagnostic) {
        diagnostics.record('Chat', 'graph.proposal', { chatId, turnId: turn.turnId, ...result.proposalDiagnostic }, caseId);
        delete result.proposalDiagnostic;
      }
      if (method === 'chat:send') {
        touchCase.run(new Date().toISOString(), caseId);
        notifyActivity(caseId);
      }
      if (turn) diagnostics.record('Chat', 'request.completed', { chatId, turnId: turn.turnId, elapsedMs: Date.now() - started }, caseId);
      return result;
    } catch (failure) {
      if (turn) diagnostics.record('Chat', 'request.failed',
        { chatId, turnId: turn.turnId, elapsedMs: Date.now() - started }, caseId);
      throw failure;
    } finally {
      if (turn) { turn.worker.stop(); await turn.worker.closed; }
      chatRequests.delete(chatId);
    }
  }

  ipcMain.handle('chat:list', (_event, caseId: unknown) => {
    requireCase(caseId);
    return chatStore.list(caseId);
  });
  ipcMain.handle('chat:create', (_event, caseId: unknown) => {
    requireCase(caseId);
    return chatStore.create(caseId);
  });
  ipcMain.handle('chat:rename', (_event, caseId: unknown, chatId: unknown, title: unknown) => {
    requireCase(caseId);
    if (typeof chatId !== 'string') throw new Error('Chat not found in this case.');
    return chatStore.rename(caseId, chatId, title);
  });
  ipcMain.handle('chat:delete', (_event, caseId: unknown, chatId: unknown) => {
    requireCase(caseId);
    if (typeof chatId !== 'string') throw new Error('Chat not found in this case.');
    if (chatRequests.get(chatId) === caseId) {
      throw new Error('Wait for the current request in this chat to finish before deleting it.');
    }
    chatStore.delete(caseId, chatId);
  });
  ipcMain.handle('chat:load', (_event, caseId: unknown, chatId: unknown) => chat('chat:load', caseId, chatId));
  ipcMain.handle('chat:card-shown', (_event, caseId: unknown, chatId: unknown, turn: unknown) => {
    requireCase(caseId);
    if (typeof chatId !== 'string' || typeof turn !== 'string') throw new Error('Invalid chat reference.');
    diagnostics.cardShown(caseId, chatId, turn);
  });
  ipcMain.handle('chat:decide', async (_event, caseId: unknown, chatId: unknown, turn: unknown, token: unknown,
    decision: unknown, selected: unknown) => {
    requireCase(caseId);
    if (typeof chatId !== 'string' || !chatStore.has(caseId, chatId) || typeof turn !== 'string' ||
        typeof token !== 'string' || typeof decision !== 'string' || !['yes', 'no', 'select'].includes(decision) || !Array.isArray(selected)) {
      throw new Error('Invalid graph proposal.');
    }
    if (!requestPython || !processingRunner || chatRequests.has(chatId)) throw new Error('Chat is busy or unavailable.');
    const invoke = requestPython;
    chatRequests.set(chatId, caseId);
    let dispatched = false;
    const decide = async () => {
      const graphDatabaseConfig = decision === 'yes' ? await graphDatabase.connection() : undefined;
      dispatched = true;
      return await invoke('graph:decide', { caseId, chatId, turn, token, decision, selected,
        catalog: chatEvidence.all(caseId), graphDatabase: graphDatabaseConfig }, 120_000) as {
        graphUpdated?: GraphUpdate; notice?: string;
      };
    };
    let result;
    try {
      result = decision === 'yes' ? await processingRunner.publishGraphUpdate(caseId, decide) : await decide();
      if (result.graphUpdated) notifyGraph(result.graphUpdated);
    } catch (error) {
      if (decision === 'yes' && !dispatched) {
        diagnostics.record('Chat', 'graph.card.decision', {
          chatId, turnId: turn, decision, selected: selected.length, result: 'blocked_before_publication',
        }, caseId);
      }
      throw error;
    } finally { chatRequests.delete(chatId); }
    return { ...await chat('chat:load', caseId, chatId), notice: result.notice };
  });
  ipcMain.handle('chat:models', async (_event, provider: unknown) => {
    requireProvider(provider);
    if (!requestPython) throw new Error('Chat is available in the development build.');
    return requestPython('chat:models', { provider, ...await providerConnection(provider) });
  });
  function sharingScope(caseId: string, chatId: string, provider: Provider, model: string) {
    requireCase(caseId);
    if (!chatStore.has(caseId, chatId)) throw new Error('Chat not found in this case.');
    const record = findCase.get(caseId) as unknown as CaseRecord;
    const configuration = caseModelConfiguration(record);
    const catalog = chatEvidence.all(caseId) as unknown as { id: string; name: string; format: string }[];
    const endpoint = provider === 'custom' ? readCustomEndpoint(providerStore.custom()).url : undefined;
    const chatModel = [provider, model, endpoint].filter(Boolean).join(' / ');
    const chat = provider === 'ollama' ? '' : chatModel;
    const embedding = configuration && configuration.provider !== 'ollama' && catalog.length
      ? configuration.provider + ' / ' + configuration.embeddingModel : '';
    const destination = JSON.stringify([provider, model, endpoint, embedding]);
    const evidence = catalog.map(file => file.id).sort();
    const saved = chatStore.sharing(chatId);
    const needsApproval = Boolean(chat || embedding) &&
      (saved?.destination !== destination || evidence.some(id => !saved.evidence.includes(id)));
    const token = createHash('sha256').update(JSON.stringify([caseId, chatId, destination, evidence])).digest('hex');
    return { record, configuration, catalog, destination, evidence,
      scope: { chat, embedding, token, files: catalog.map(file => file.name), saved: Boolean(saved), needsApproval } };
  }

  ipcMain.handle('chat:scope', (_event, caseId: string, chatId: string, provider: unknown, model: unknown) => {
    requireProvider(provider);
    if (!validModel(model)) throw new Error('Choose a valid model.');
    return sharingScope(caseId, chatId, provider, model).scope;
  });

  ipcMain.handle('chat:revoke', (_event, caseId: string, chatId: string) => {
    requireCase(caseId);
    if (typeof chatId !== 'string' || !chatStore.has(caseId, chatId)) throw new Error('Chat not found.');
    if (chatRequests.has(chatId)) throw new Error('Wait for this reply to finish before revoking approval.');
    chatStore.revoke(chatId);
  });

  ipcMain.handle('chat:send', async (event, caseId: unknown, chatId: unknown, provider: unknown, model: unknown,
    message: unknown, mentions: unknown, turnId: unknown, approvalToken: unknown) => {
    requireProvider(provider);
    if (!validModel(model)) {
      throw new Error('Choose a valid model.');
    }
    if (typeof message !== 'string' || !message.trim() || message.length > 12000) {
      throw new Error('Enter a message of 1 to 12,000 characters.');
    }
    if (typeof caseId !== 'string') throw new Error('Case not found.');
    if (typeof chatId !== 'string') throw new Error('Chat not found in this case.');
    if (!Array.isArray(mentions) || !mentions.every((id) => typeof id === 'string' && id.length === 36)) {
      throw new Error('Choose valid evidence references.');
    }
    if (typeof turnId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(turnId)) {
      throw new Error('Invalid chat message ID.');
    }
    const connection = await providerConnection(provider).catch(error => {
      diagnostics.record('Chat', 'provider.failed', { chatId, turnId, provider }, caseId);
      throw error;
    });
    const { configuration, destination, evidence, scope } = sharingScope(caseId, chatId, provider, model);
    if (mentions.some(id => !evidence.includes(id))) throw new Error('An evidence file is no longer available.');
    if (scope.needsApproval && approvalToken !== scope.token) throw new Error('Review the changed sharing scope before sending.');
    const retrieval = configuration && {
      provider: configuration.provider, embeddingModel: configuration.embeddingModel,
      graphDatabase: graphDatabase.status().state === 'ready' ? await graphDatabase.connection().catch(() => undefined) : undefined,
      ...await providerConnection(configuration.provider).catch(() => ({ providerUnavailable: true })),
    };
    // Check again after async credential lookup, immediately before dispatch.
    const latest = sharingScope(caseId, chatId, provider, model);
    if (latest.scope.token !== scope.token || (latest.scope.needsApproval && approvalToken !== latest.scope.token)) {
      throw new Error('The sharing scope changed. Review it before sending.');
    }
    if (latest.scope.needsApproval) chatStore.approve(chatId, destination, evidence);
    return chat('chat:send', caseId, chatId, { provider, model, retrieval,
      sharingGrant: { chat: Boolean(scope.chat), embedding: Boolean(scope.embedding) },
      caseContext: { title: latest.record.title, description: latest.record.description }, message: message.trim(), mentions, turnId, csvTools: true, ...connection }, (progress) => {
      try {
        if (!event.sender.isDestroyed()) {
          event.sender.send('chat:progress', { caseId, chatId, turnId, progress } satisfies ChatProgressEvent);
        }
      } catch {
        // Progress delivery must not interrupt a turn when its window has closed.
      }
    }, latest.catalog);
  });
  const list = database.prepare(`SELECT ${caseColumns} FROM cases ORDER BY updatedAt DESC, createdAt DESC, id`);
  const insert = database.prepare(`INSERT INTO cases (${caseColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  const update = database.prepare(`
    UPDATE cases
    SET updatedAt = CASE WHEN title <> :title OR description <> :description
      THEN max(updatedAt, :now) ELSE updatedAt END,
      title = :title, description = :description
    WHERE id = :caseId
    RETURNING ${caseColumns}
  `);
  const updateModels = database.prepare(`
    UPDATE cases SET updatedAt = CASE WHEN investigationModel <> :investigationModel
      THEN max(updatedAt, :now) ELSE updatedAt END, investigationModel = :investigationModel
    WHERE id = :caseId AND provider = :provider AND embeddingModel = :embeddingModel
    AND id NOT IN (SELECT caseId FROM pending_case_deletions)
    RETURNING ${caseColumns}
  `);

  ipcMain.handle('cases:list', () => list.all());
  ipcMain.handle('cases:models', (_event, provider: unknown) => {
    requireCaseProvider(provider);
    return caseCatalog(provider);
  });
  ipcMain.handle('cases:create', async (_event, value: unknown): Promise<CaseRecord> => {
    const details = readCaseDetails(value);
    const configuration = readCaseModels(value);
    await requireAvailableModels(configuration, true);
    const now = new Date().toISOString();
    const record = { id: randomUUID(), ...details, ...configuration, createdAt: now, updatedAt: now };
    insert.run(record.id, record.title, record.description, record.createdAt, record.updatedAt,
      record.provider, record.investigationModel, record.embeddingModel);
    return record;
  });
  ipcMain.handle('cases:update', (_event, caseId: unknown, value: unknown) => {
    if (typeof caseId !== 'string') throw new Error('Case not found.');
    const { title, description } = readCaseDetails(value);
    if (value && typeof value === 'object' && ['provider', 'investigationModel', 'embeddingModel'].some((key) => key in value)) {
      throw new Error('Use Model configuration to change the investigation model.');
    }
    const record = update.get({ title, description, caseId, now: new Date().toISOString() });
    if (!record) throw new Error('Case not found.');
    return record;
  });
  ipcMain.handle('cases:update-models', async (_event, caseId: unknown, value: unknown) => {
    requireCase(caseId);
    const current = findCase.get(caseId) as CaseRecord | undefined;
    const existing = current && caseModelConfiguration(current);
    if (!existing) throw new Error('Create a new case with a model configuration.');
    const configuration = readCaseModels(value);
    if (configuration.provider !== existing.provider || configuration.embeddingModel !== existing.embeddingModel) {
      throw new Error('The case provider and embedding model are fixed.');
    }
    await requireAvailableModels(configuration, false);
    const record = updateModels.get({ ...configuration, caseId, now: new Date().toISOString() });
    if (!record) throw new Error('Case not found.');
    return record;
  });

  let shutdownComplete = false;
  app.on('before-quit', event => {
    if (shutdownComplete) return;
    event.preventDefault();
    if (shuttingDown) return;
    shuttingDown = true;
    const processingStopped = processingRunner?.stop();
    graphWorker?.stop();
    void Promise.allSettled([processingStopped, graphWorker?.closed, graphDatabase.stop()]).then(results => {
      for (const result of results) if (result.status === 'rejected') console.warn('Shutdown:', result.reason?.message ?? result.reason);
      shutdownComplete = true;
      app.quit();
    });
  });
  app.once('will-quit', () => {
    diagnostics.record('Application', 'app.stopped');
    database.close();
  });
  openWindow();
  void graphDatabase.retry();
  processingRunner?.schedule();
  app.on('activate', () => {
    if (workspaceWindows().length === 0) openWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
