import { contextBridge, ipcRenderer } from 'electron';
import type { CasesApi } from './cases.js';
import type { EvidenceApi } from './evidence.js';

contextBridge.exposeInMainWorld('cases', {
  list: () => ipcRenderer.invoke('cases:list'),
  create: (title) => ipcRenderer.invoke('cases:create', title),
  delete: (caseId) => ipcRenderer.invoke('cases:delete', caseId),
} satisfies CasesApi);

contextBridge.exposeInMainWorld('evidence', {
  list: (caseId) => ipcRenderer.invoke('evidence:list', caseId),
  import: (caseId) => ipcRenderer.invoke('evidence:import', caseId),
  read: (caseId, id) => ipcRenderer.invoke('evidence:read', caseId, id),
  remove: (caseId, id) => ipcRenderer.invoke('evidence:remove', caseId, id),
} satisfies EvidenceApi);
