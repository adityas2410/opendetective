import { contextBridge, ipcRenderer } from 'electron';
import type { CaseRecord, CasesApi } from './cases.js';
import type { EvidenceApi, EvidenceChange } from './evidence.js';
import type { ProcessingApi } from './processing.js';
import type { ChatApi, ChatProgressEvent } from './chat.js';
import type { ProvidersApi } from './providers.js';
import type { GraphApi, GraphDatabaseApi, GraphDatabaseStatus, GraphUpdate } from './graph.js';

contextBridge.exposeInMainWorld('modelProviders', {
  status: () => ipcRenderer.invoke('providers:status'),
  reveal: (provider) => ipcRenderer.invoke('providers:reveal', provider),
  save: (keys, custom) => ipcRenderer.invoke('providers:save', keys, custom),
} satisfies ProvidersApi);

contextBridge.exposeInMainWorld('cases', {
  list: () => ipcRenderer.invoke('cases:list'),
  create: (details) => ipcRenderer.invoke('cases:create', details),
  update: (caseId, details) => ipcRenderer.invoke('cases:update', caseId, details),
  updateModels: (caseId, configuration) => ipcRenderer.invoke('cases:update-models', caseId, configuration),
  models: (provider) => ipcRenderer.invoke('cases:models', provider),
  delete: (caseId) => ipcRenderer.invoke('cases:delete', caseId),
  onActivity: (listener) => {
    const receive = (_event: Electron.IpcRendererEvent, record: CaseRecord) => listener(record);
    ipcRenderer.on('cases:activity', receive);
    return () => { ipcRenderer.removeListener('cases:activity', receive); };
  },
} satisfies CasesApi);

contextBridge.exposeInMainWorld('evidence', {
  list: (caseId) => ipcRenderer.invoke('evidence:list', caseId),
  import: (caseId) => ipcRenderer.invoke('evidence:import', caseId),
  read: (caseId, id) => ipcRenderer.invoke('evidence:read', caseId, id),
  csvPage: (caseId, id, page) => ipcRenderer.invoke('evidence:csv-page', caseId, id, page),
  checkpointCount: (caseId, id) => ipcRenderer.invoke('evidence:checkpoint-count', caseId, id),
  remove: (caseId, id, count) => ipcRenderer.invoke('evidence:remove', caseId, id, count),
  onChange: (listener) => {
    const receive = (_event: Electron.IpcRendererEvent, event: EvidenceChange) => listener(event);
    ipcRenderer.on('evidence:change', receive);
    return () => { ipcRenderer.removeListener('evidence:change', receive); };
  },
} satisfies EvidenceApi);

contextBridge.exposeInMainWorld('evidenceProcessing', {
  list: (caseId) => ipcRenderer.invoke('processing:list', caseId),
  details: (caseId, id) => ipcRenderer.invoke('processing:details', caseId, id),
  history: filter => ipcRenderer.invoke('diagnostics:list', filter),
  approve: (caseId, batchId, ids) => ipcRenderer.invoke('processing:approve', caseId, batchId, ids),
  retry: (caseId, id) => ipcRenderer.invoke('processing:retry', caseId, id),
  cancel: (caseId, id) => ipcRenderer.invoke('processing:cancel', caseId, id),
  onChange: (listener) => {
    const receive = (_event: Electron.IpcRendererEvent, caseId: string) => listener(caseId);
    ipcRenderer.on('processing:change', receive);
    return () => { ipcRenderer.removeListener('processing:change', receive); };
  },
} satisfies ProcessingApi);

contextBridge.exposeInMainWorld('knowledgeGraph', {
  load: (caseId) => ipcRenderer.invoke('graph:load', caseId),
  checkpoints: (caseId, request) => ipcRenderer.invoke('graph:checkpoints', caseId, request),
  retryCleanup: (caseId) => ipcRenderer.invoke('graph:retry-cleanup', caseId),
  onUpdate: (listener) => {
    const receive = (_event: Electron.IpcRendererEvent, update: GraphUpdate) => listener(update);
    ipcRenderer.on('graph:updated', receive);
    return () => { ipcRenderer.removeListener('graph:updated', receive); };
  },
  onOpen: (listener) => {
    const receive = (_event: Electron.IpcRendererEvent, caseId: string) => listener(caseId);
    ipcRenderer.on('graph:open', receive);
    return () => { ipcRenderer.removeListener('graph:open', receive); };
  },
} satisfies GraphApi);

contextBridge.exposeInMainWorld('graphDatabase', {
  status: () => ipcRenderer.invoke('graph-db:status'),
  configure: (choice) => ipcRenderer.invoke('graph-db:configure', choice),
  testConnection: () => ipcRenderer.invoke('graph-db:test'),
  retry: () => ipcRenderer.invoke('graph-db:retry'),
  openInstallationGuide: () => ipcRenderer.invoke('graph-db:install-guide'),
  onChange: (listener) => {
    const receive = (_event: Electron.IpcRendererEvent, status: GraphDatabaseStatus) => listener(status);
    ipcRenderer.on('graph-db:change', receive);
    return () => { ipcRenderer.removeListener('graph-db:change', receive); };
  },
} satisfies GraphDatabaseApi);

contextBridge.exposeInMainWorld('investigationChat', {
  list: (caseId) => ipcRenderer.invoke('chat:list', caseId),
  create: (caseId) => ipcRenderer.invoke('chat:create', caseId),
  rename: (caseId, chatId, title) => ipcRenderer.invoke('chat:rename', caseId, chatId, title),
  delete: (caseId, chatId) => ipcRenderer.invoke('chat:delete', caseId, chatId),
  load: (caseId, chatId) => ipcRenderer.invoke('chat:load', caseId, chatId),
  cardShown: (caseId, chatId, turn) => ipcRenderer.invoke('chat:card-shown', caseId, chatId, turn),
  decide: (caseId, chatId, turn, token, decision, selected) =>
    ipcRenderer.invoke('chat:decide', caseId, chatId, turn, token, decision, selected),
  models: (provider) => ipcRenderer.invoke('chat:models', provider),
  send: (caseId, chatId, provider, model, message, mentions, turnId, approvalToken) =>
    ipcRenderer.invoke('chat:send', caseId, chatId, provider, model, message, mentions, turnId, approvalToken),
  scope: (caseId, chatId, provider, model) => ipcRenderer.invoke('chat:scope', caseId, chatId, provider, model),
  revoke: (caseId, chatId) => ipcRenderer.invoke('chat:revoke', caseId, chatId),
  onProgress: (listener) => {
    const receive = (_event: Electron.IpcRendererEvent, progress: ChatProgressEvent) => listener(progress);
    ipcRenderer.on('chat:progress', receive);
    return () => { ipcRenderer.removeListener('chat:progress', receive); };
  },
} satisfies ChatApi);
