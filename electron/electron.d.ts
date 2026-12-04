declare module 'electron' {
  export interface BrowserWindowConstructorOptions {
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    minWidth?: number;
    minHeight?: number;
    title?: string;
    frame?: boolean;
    alwaysOnTop?: boolean;
    skipTaskbar?: boolean;
    resizable?: boolean;
    show?: boolean;
    backgroundColor?: string;
    webPreferences?: {
      preload?: string;
      contextIsolation?: boolean;
      nodeIntegration?: boolean;
      sandbox?: boolean;
    };
  }

  export class BrowserWindow {
    constructor(options?: BrowserWindowConstructorOptions);
    loadURL(url: string): Promise<void>;
    show(): void;
    hide(): void;
    focus(): void;
    close(): void;
    maximize(): void;
    isMaximized(): boolean;
    isMinimized(): boolean;
    isDestroyed(): boolean;
    getNormalBounds(): { x: number; y: number; width: number; height: number };
    restore(): void;
    on(event: string, listener: (...args: unknown[]) => void): this;
    once(event: string, listener: (...args: unknown[]) => void): this;
    webContents: {
      send(channel: string, ...args: unknown[]): void;
      setWindowOpenHandler(handler: (details: { url: string }) => { action: 'allow' | 'deny' }): void;
    };
  }

  export class Tray {
    constructor(image: unknown);
    setToolTip(tip: string): void;
    setContextMenu(menu: unknown): void;
    on(event: string, listener: (...args: unknown[]) => void): this;
  }

  export class Notification {
    constructor(options: { title: string; body?: string; silent?: boolean });
    show(): void;
    on(event: string, listener: (...args: unknown[]) => void): this;
  }

  export const nativeImage: {
    createFromDataURL(dataUrl: string): unknown;
    createEmpty(): unknown;
  };

  export const Menu: {
    buildFromTemplate(template: Array<Record<string, unknown>>): unknown;
  };

  export const screen: {
    getAllDisplays(): Array<{ workArea: { x: number; y: number; width: number; height: number } }>;
  };

  export const session: {
    defaultSession: {
      webRequest: {
        onHeadersReceived(
          listener: (
            details: { responseHeaders?: Record<string, string[]> },
            callback: (resp: { responseHeaders?: Record<string, string[]> }) => void
          ) => void
        ): void;
      };
    };
  };

  export const shell: {
    openExternal(url: string): Promise<void>;
  };

  export const globalShortcut: {
    register(accelerator: string, callback: () => void): boolean;
    unregisterAll(): void;
  };

  export const app: {
    isPackaged: boolean;
    requestSingleInstanceLock(): boolean;
    setAsDefaultProtocolClient(protocol: string): boolean;
    quit(): void;
    getPath(name: string): string;
    whenReady(): Promise<void>;
    on(event: string, listener: (...args: unknown[]) => void): void;
  };

  export const ipcMain: {
    on(channel: string, listener: (event: unknown, ...args: unknown[]) => void): void;
  };

  export const contextBridge: {
    exposeInMainWorld(apiKey: string, api: unknown): void;
  };

  export const ipcRenderer: {
    send(channel: string, ...args: unknown[]): void;
    on(channel: string, listener: (event: unknown, ...args: unknown[]) => void): void;
    removeListener(channel: string, listener: (...args: unknown[]) => void): void;
  };
}
