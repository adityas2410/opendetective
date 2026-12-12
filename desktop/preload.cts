import { contextBridge, ipcRenderer } from 'electron';
import type { CaseRecord, CasesApi } from './cases.js';
import type { EvidenceApi } from './evidence.js';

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
  load: (caseId: string) => ipcRenderer.invoke('chat:load', caseId),
  models: (provider: string) => ipcRenderer.invoke('chat:models', provider),
  send: (caseId: string, provider: string, model: string, message: string, mentions: string[]) =>
    ipcRenderer.invoke('chat:send', caseId, provider, model, message, mentions),
  inspect: (caseId: string, token: string) => ipcRenderer.invoke('chat:inspect', caseId, token),
  cancel: (caseId: string, token: string) => ipcRenderer.invoke('chat:cancel', caseId, token),
});
