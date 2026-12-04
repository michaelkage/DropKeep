/// <reference path="./electron.d.ts" />
import {
  app,
  BrowserWindow,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  Notification,
  shell,
  Tray,
} from 'electron';
import { spawn, type ChildProcess } from 'child_process';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const SERVER_PORT = Number(process.env.DROPKEEP_DESKTOP_PORT || process.env.PORT || 3000);
const BASE_URL = process.env.DROPKEEP_SERVER_URL || `http://localhost:${SERVER_PORT}`;

let mainWindow: BrowserWindow | null = null;
let quickCaptureWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let serverProc: ChildProcess | null = null;
let isQuitting = false;

const TRAY_ICON_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAWElEQVQ4T2NkoBAwUqifAa6A8f///0wMDAwM48aNY0DXgM0QGBgYGP7//4+iGJsL8BlA1AAMDAwM//79wy+LzRDsLiBmAEZ0YGRgYGJgZGSkJjoIA0QDAKM3G98B6eQ3AAAAAElFTkSuQmCC';

function waitForServer(url: string, timeoutMs = 15_000): Promise<void> {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    const check = () => {
      const req = http.get(`${url}/api/health`, (res) => {
        res.resume();
        if (res.statusCode && res.statusCode < 500) {
          resolve();
          return;
        }
        retry();
      });
      req.on('error', retry);
    };
    const retry = () => {
      if (Date.now() - startedAt >= timeoutMs) {
        resolve();
        return;
      }
      setTimeout(check, 250);
    };
    check();
  });
}

async function ensureLocalServer(): Promise<void> {
  if (process.env.DROPKEEP_SERVER_URL) {
    await waitForServer(BASE_URL, 10_000);
    return;
  }

  // Spawn embedded DropKeep Express server only if port isn't already running
  const alreadyUp = await new Promise<boolean>((resolve) => {
    const req = http.get(`${BASE_URL}/api/health`, (res) => {
      res.resume();
      resolve(Boolean(res.statusCode && res.statusCode < 500));
    });
    req.on('error', () => resolve(false));
  });

  if (alreadyUp) return;

  const tsxBin = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  serverProc = spawn(tsxBin, ['tsx', path.join(ROOT_DIR, 'server.ts')], {
    cwd: ROOT_DIR,
    env: {
      ...process.env,
      PORT: String(SERVER_PORT),
      NODE_ENV: app.isPackaged ? 'production' : process.env.NODE_ENV || 'development',
    },
    stdio: 'ignore',
  });

  await waitForServer(BASE_URL, 15_000);
}

function createMainWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 820,
    minHeight: 560,
    title: 'DropKeep',
    backgroundColor: '#f7f6f2',
    webPreferences: {
      preload: path.join(__dirname, 'preload.ts'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.webContents.setWindowOpenHandler(({ url }: { url: string }) => {
    if (/^https?:\/\//i.test(url) && !url.startsWith(BASE_URL)) {
      shell.openExternal(url).catch(() => undefined);
    }
    return { action: 'deny' };
  });

  win.on('close', (event: unknown) => {
    if (!isQuitting && tray) {
      (event as { preventDefault?: () => void }).preventDefault?.();
      win.hide();
    }
  });

  win.loadURL(BASE_URL).catch(() => undefined);
  return win;
}

function openOrFocusQuickCapture(prefill?: { title?: string; text?: string }): void {
  const params = new URLSearchParams({ mode: 'quick-capture' });
  if (prefill?.title) params.set('title', prefill.title);
  if (prefill?.text) params.set('text', prefill.text);
  const captureUrl = `${BASE_URL}/?${params.toString()}`;

  if (quickCaptureWindow && !quickCaptureWindow.isDestroyed()) {
    if (prefill?.title || prefill?.text) {
      quickCaptureWindow.loadURL(captureUrl).catch(() => undefined);
    }
    quickCaptureWindow.show();
    quickCaptureWindow.focus();
    quickCaptureWindow.webContents.send('dropkeep:quick-capture-focus', prefill);
    return;
  }

  quickCaptureWindow = new BrowserWindow({
    width: 560,
    height: 360,
    minWidth: 420,
    minHeight: 260,
    title: 'DropKeep Quick Capture',
    alwaysOnTop: true,
    skipTaskbar: false,
    resizable: true,
    backgroundColor: '#f7f6f2',
    webPreferences: {
      preload: path.join(__dirname, 'preload.ts'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  quickCaptureWindow.on('closed', () => {
    quickCaptureWindow = null;
  });

  quickCaptureWindow.loadURL(captureUrl).catch(() => undefined);
  quickCaptureWindow.once('ready-to-show', () => {
    quickCaptureWindow?.show();
    quickCaptureWindow?.focus();
    quickCaptureWindow?.webContents.send('dropkeep:quick-capture-focus', prefill);
  });
}

function handleDeepLink(rawUrl: string): void {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'dropkeep:') return;
    if (parsed.hostname === 'capture' || parsed.pathname === '/capture') {
      const title = parsed.searchParams.get('title') || undefined;
      const text = parsed.searchParams.get('text') || undefined;
      openOrFocusQuickCapture({ title, text });
    } else {
      if (!mainWindow || mainWindow.isDestroyed()) {
        mainWindow = createMainWindow();
      }
      mainWindow.show();
      mainWindow.focus();
    }
  } catch {
    // Ignore malformed deep links
  }
}

function setupTray(): void {
  const icon = nativeImage.createFromDataURL(TRAY_ICON_DATA_URL);
  tray = new Tray(icon);
  tray.setToolTip('DropKeep Workspace');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      {
        label: 'Open DropKeep',
        click: () => {
          if (!mainWindow || mainWindow.isDestroyed()) mainWindow = createMainWindow();
          if (mainWindow.isMinimized()) mainWindow.restore();
          mainWindow.show();
          mainWindow.focus();
        },
      },
      {
        label: 'Quick Capture (Cmd/Ctrl+Shift+Space)',
        click: () => openOrFocusQuickCapture(),
      },
      { type: 'separator' },
      {
        label: 'Quit DropKeep',
        click: () => {
          isQuitting = true;
          app.quit();
        },
      },
    ])
  );
  tray.on('click', () => {
    if (!mainWindow || mainWindow.isDestroyed()) mainWindow = createMainWindow();
    mainWindow.show();
    mainWindow.focus();
  });
}

const singleLock = app.requestSingleInstanceLock();
if (!singleLock) {
  app.quit();
} else {
  app.setAsDefaultProtocolClient('dropkeep');

  app.on('second-instance', (_event: unknown, argv: unknown) => {
    const args = Array.isArray(argv) ? (argv as string[]) : [];
    const deep = args.find((a) => a.startsWith('dropkeep://'));
    if (deep) {
      handleDeepLink(deep);
      return;
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.on('open-url', (event: unknown, url: unknown) => {
    (event as { preventDefault?: () => void }).preventDefault?.();
    if (typeof url === 'string') handleDeepLink(url);
  });

  app.whenReady().then(async () => {
    await ensureLocalServer();
    mainWindow = createMainWindow();
    setupTray();

    globalShortcut.register('CommandOrControl+Shift+Space', () => {
      openOrFocusQuickCapture();
    });

    ipcMain.on('dropkeep:open-quick-capture', () => {
      openOrFocusQuickCapture();
    });

    ipcMain.on('dropkeep:close-quick-capture', () => {
      if (quickCaptureWindow && !quickCaptureWindow.isDestroyed()) {
        quickCaptureWindow.hide();
      }
    });

    ipcMain.on('dropkeep:show-notification', (_event: unknown, payload: unknown) => {
      const p = (payload || {}) as { title?: string; body?: string; noteId?: string };
      const noteNotification = new Notification({
        title: p.title || 'DropKeep Reminder',
        body: p.body || '',
      });
      noteNotification.on('click', () => {
        if (!mainWindow || mainWindow.isDestroyed()) mainWindow = createMainWindow();
        mainWindow.show();
        mainWindow.focus();
        if (p.noteId) {
          mainWindow.webContents.send('dropkeep:open-reminder-note', p.noteId);
        }
      });
      noteNotification.show();
    });

    const initialDeepLink = process.argv.find((a) => a.startsWith('dropkeep://'));
    if (initialDeepLink) handleDeepLink(initialDeepLink);
  });

  app.on('before-quit', () => {
    isQuitting = true;
  });

  app.on('will-quit', () => {
    globalShortcut.unregisterAll();
    if (serverProc && !serverProc.killed) {
      serverProc.kill();
    }
  });
}
