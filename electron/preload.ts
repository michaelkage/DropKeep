/// <reference path="./electron.d.ts" />
import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('electronAPI', {
  isElectron: true,
  platform: process.platform,
  openQuickCapture: () => {
    ipcRenderer.send('dropkeep:open-quick-capture');
  },
  closeQuickCapture: () => {
    ipcRenderer.send('dropkeep:close-quick-capture');
  },
  showNotification: (payload: { title: string; body: string; noteId?: string }) => {
    ipcRenderer.send('dropkeep:show-notification', payload);
  },
  onQuickCaptureFocus: (cb: (prefill?: { title?: string; text?: string }) => void) => {
    const handler = (_event: unknown, prefill?: unknown) => {
      const obj =
        prefill && typeof prefill === 'object'
          ? (prefill as { title?: string; text?: string })
          : undefined;
      cb(obj);
    };
    ipcRenderer.on('dropkeep:quick-capture-focus', handler);
    return () => ipcRenderer.removeListener('dropkeep:quick-capture-focus', handler);
  },
  onOpenReminderNote: (cb: (noteId: string) => void) => {
    const handler = (_event: unknown, noteId: unknown) => {
      if (typeof noteId === 'string') cb(noteId);
    };
    ipcRenderer.on('dropkeep:open-reminder-note', handler);
    return () => ipcRenderer.removeListener('dropkeep:open-reminder-note', handler);
  },
});
