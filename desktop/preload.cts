import { contextBridge, ipcRenderer } from 'electron';
import type { CasesApi } from './cases.js';

contextBridge.exposeInMainWorld('cases', {
  list: () => ipcRenderer.invoke('cases:list'),
  create: (title) => ipcRenderer.invoke('cases:create', title),
} satisfies CasesApi);
