import { contextBridge, ipcRenderer } from 'electron';
import type { CaseRecord, CasesApi } from './cases.js';
import type { EvidenceApi } from './evidence.js';
import type { ChatApi, ChatProgressEvent } from './chat.js';
import type { ProvidersApi } from './providers.js';

contextBridge.exposeInMainWorld('modelProviders', {
  status: () => ipcRenderer.invoke('providers:status'),
  reveal: (provider) => ipcRenderer.invoke('providers:reveal', provider),
  save: (provider, key, custom) => ipcRenderer.invoke('providers:save', provider, key, custom),
  remove: (provider, custom) => ipcRenderer.invoke('providers:remove', provider, custom),
  test: (provider, key, custom) => ipcRenderer.invoke('providers:test', provider, key, custom),
} satisfies ProvidersApi);

contextBridge.exposeInMainWorld('cases', {
  list: () => ipcRenderer.invoke('cases:list'),
  create: (details) => ipcRenderer.invoke('cases:create', details),
  update: (caseId, details) => ipcRenderer.invoke('cases:update', caseId, details),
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
  remove: (caseId, id) => ipcRenderer.invoke('evidence:remove', caseId, id),
} satisfies EvidenceApi);

contextBridge.exposeInMainWorld('investigationChat', {
  list: (caseId) => ipcRenderer.invoke('chat:list', caseId),
  create: (caseId) => ipcRenderer.invoke('chat:create', caseId),
  rename: (caseId, chatId, title) => ipcRenderer.invoke('chat:rename', caseId, chatId, title),
  delete: (caseId, chatId) => ipcRenderer.invoke('chat:delete', caseId, chatId),
  load: (caseId, chatId) => ipcRenderer.invoke('chat:load', caseId, chatId),
  models: (provider) => ipcRenderer.invoke('chat:models', provider),
  send: (caseId, chatId, provider, model, message, mentions, turnId) =>
    ipcRenderer.invoke('chat:send', caseId, chatId, provider, model, message, mentions, turnId),
  onProgress: (listener) => {
    const receive = (_event: Electron.IpcRendererEvent, progress: ChatProgressEvent) => listener(progress);
    ipcRenderer.on('chat:progress', receive);
    return () => { ipcRenderer.removeListener('chat:progress', receive); };
  },
} satisfies ChatApi);
