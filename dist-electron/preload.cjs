// electron/preload.ts
var import_electron = require("electron");
import_electron.contextBridge.exposeInMainWorld("electronAPI", {
  isElectron: true,
  platform: process.platform,
  openQuickCapture: () => {
    import_electron.ipcRenderer.send("dropkeep:open-quick-capture");
  },
  closeQuickCapture: () => {
    import_electron.ipcRenderer.send("dropkeep:close-quick-capture");
  },
  showNotification: (payload) => {
    import_electron.ipcRenderer.send("dropkeep:show-notification", payload);
  },
  onQuickCaptureFocus: (cb) => {
    const handler = (_event, prefill) => {
      const obj = prefill && typeof prefill === "object" ? prefill : void 0;
      cb(obj);
    };
    import_electron.ipcRenderer.on("dropkeep:quick-capture-focus", handler);
    return () => import_electron.ipcRenderer.removeListener("dropkeep:quick-capture-focus", handler);
  },
  onOpenReminderNote: (cb) => {
    const handler = (_event, noteId) => {
      if (typeof noteId === "string") cb(noteId);
    };
    import_electron.ipcRenderer.on("dropkeep:open-reminder-note", handler);
    return () => import_electron.ipcRenderer.removeListener("dropkeep:open-reminder-note", handler);
  }
});
