/// <reference path="./electron.d.ts" />
import {
  app,
  BrowserWindow,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  Notification,
  screen,
  session,
  shell,
  Tray,
} from 'electron';
import { spawn, type ChildProcess } from 'child_process';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const SERVER_PORT = Number(process.env.DROPKEEP_DESKTOP_PORT || process.env.PORT || 3000);
const BASE_URL = process.env.DROPKEEP_SERVER_URL || `http://localhost:${SERVER_PORT}`;

const PRELOAD_PATH = fs.existsSync(path.join(__dirname, 'preload.cjs'))
  ? path.join(__dirname, 'preload.cjs')
  : path.join(__dirname, 'preload.ts');

let mainWindow: BrowserWindow | null = null;
let quickCaptureWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let serverProc: ChildProcess | null = null;
let isQuitting = false;

interface PersistedWindowState {
  x?: number;
  y?: number;
  width: number;
  height: number;
  isMaximized?: boolean;
}

function getWindowStatePath(): string {
  return path.join(app.getPath('userData'), 'window-state.json');
}

function loadWindowState(): PersistedWindowState {
  const defaults: PersistedWindowState = { width: 1280, height: 840 };
  try {
    const file = getWindowStatePath();
    if (!fs.existsSync(file)) return defaults;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<PersistedWindowState>;
    const width = typeof raw.width === 'number' && raw.width >= 600 ? raw.width : 1280;
    const height = typeof raw.height === 'number' && raw.height >= 480 ? raw.height : 840;
    if (typeof raw.x === 'number' && typeof raw.y === 'number') {
      const displays = screen.getAllDisplays();
      const visible = displays.some((d) => {
        const b = d.workArea;
        return (
          raw.x! + 60 >= b.x &&
          raw.x! <= b.x + b.width - 60 &&
          raw.y! + 40 >= b.y &&
          raw.y! <= b.y + b.height - 40
        );
      });
      if (visible) {
        return { x: raw.x, y: raw.y, width, height, isMaximized: Boolean(raw.isMaximized) };
      }
    }
    return { width, height, isMaximized: Boolean(raw.isMaximized) };
  } catch {
    return defaults;
  }
}

function saveWindowState(win: BrowserWindow): void {
  try {
    if (win.isDestroyed()) return;
    const bounds = win.getNormalBounds();
    const state: PersistedWindowState = {
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      isMaximized: win.isMaximized(),
    };
    fs.writeFileSync(getWindowStatePath(), JSON.stringify(state), 'utf8');
  } catch {
    // Non-fatal state persistence error
  }
}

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

  const dataDir = path.join(app.getPath('userData'), 'workspace');
  const compiledServer = path.join(__dirname, 'server.mjs');
  const useCompiled = fs.existsSync(compiledServer);

  if (useCompiled) {
    serverProc = spawn(process.execPath, [compiledServer], {
      cwd: ROOT_DIR,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        DROPKEEP_DATA_DIR: dataDir,
        PORT: String(SERVER_PORT),
        NODE_ENV: 'production',
      },
      stdio: 'ignore',
    });
  } else {
    const tsxBin = process.platform === 'win32' ? 'npx.cmd' : 'npx';
    serverProc = spawn(tsxBin, ['tsx', path.join(ROOT_DIR, 'server.ts')], {
      cwd: ROOT_DIR,
      env: {
        ...process.env,
        DROPKEEP_DATA_DIR: dataDir,
        PORT: String(SERVER_PORT),
        NODE_ENV: app.isPackaged ? 'production' : process.env.NODE_ENV || 'development',
      },
      stdio: 'ignore',
    });
  }

  await waitForServer(BASE_URL, 15_000);
}

function applySecurityCsp(): void {
  if (!app.isPackaged) return;
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const csp = [
      "default-src 'self'",
      "script-src 'self' https://apis.google.com https://accounts.google.com",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      "media-src 'self' blob:",
      "connect-src 'self' http://localhost:* https://www.googleapis.com https://accounts.google.com https://oauth2.googleapis.com",
      "frame-src https://accounts.google.com https://content.googleapis.com",
    ].join('; ');
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [csp],
      },
    });
  });
}

function createMainWindow(): BrowserWindow {
  const initial = loadWindowState();
  const win = new BrowserWindow({
    x: initial.x,
    y: initial.y,
    width: initial.width,
    height: initial.height,
    minWidth: 820,
    minHeight: 560,
    title: 'DropKeep',
    backgroundColor: '#f7f6f2',
    webPreferences: {
      preload: PRELOAD_PATH,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  if (initial.isMaximized) {
    win.maximize();
  }

  let saveTimer: NodeJS.Timeout | null = null;
  const scheduleBoundsSave = () => {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => saveWindowState(win), 250);
  };
  win.on('resize', scheduleBoundsSave);
  win.on('move', scheduleBoundsSave);

  win.webContents.setWindowOpenHandler(({ url }: { url: string }) => {
    if (/^https?:\/\//i.test(url) && !url.startsWith(BASE_URL)) {
      shell.openExternal(url).catch(() => undefined);
    }
    return { action: 'deny' };
  });

  win.on('close', (event: unknown) => {
    saveWindowState(win);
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
      preload: PRELOAD_PATH,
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
    applySecurityCsp();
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
