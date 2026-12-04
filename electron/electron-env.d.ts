export interface ElectronBridgeApi {
  isElectron: boolean;
  platform: string;
  openQuickCapture: () => void;
  closeQuickCapture: () => void;
  showNotification: (payload: { title: string; body: string; noteId?: string }) => void;
  onQuickCaptureFocus: (cb: (prefill?: { title?: string; text?: string }) => void) => () => void;
  onOpenReminderNote: (cb: (noteId: string) => void) => () => void;
}

declare global {
  interface Window {
    electronAPI?: ElectronBridgeApi;
  }
}
