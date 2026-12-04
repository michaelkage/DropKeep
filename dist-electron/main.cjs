var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));

// electron/main.ts
var import_electron = require("electron");
var import_child_process = require("child_process");
var import_fs = __toESM(require("fs"), 1);
var import_http = __toESM(require("http"), 1);
var import_path = __toESM(require("path"), 1);
var import_url = require("url");
var import_meta = {};
var __filename = (0, import_url.fileURLToPath)(import_meta.url);
var __dirname = import_path.default.dirname(__filename);
var ROOT_DIR = import_path.default.resolve(__dirname, "..");
var SERVER_PORT = Number(process.env.DROPKEEP_DESKTOP_PORT || process.env.PORT || 3e3);
var BASE_URL = process.env.DROPKEEP_SERVER_URL || `http://localhost:${SERVER_PORT}`;
var PRELOAD_PATH = import_fs.default.existsSync(import_path.default.join(__dirname, "preload.cjs")) ? import_path.default.join(__dirname, "preload.cjs") : import_path.default.join(__dirname, "preload.ts");
var mainWindow = null;
var quickCaptureWindow = null;
var tray = null;
var serverProc = null;
var isQuitting = false;
function getWindowStatePath() {
  return import_path.default.join(import_electron.app.getPath("userData"), "window-state.json");
}
function loadWindowState() {
  const defaults = { width: 1280, height: 840 };
  try {
    const file = getWindowStatePath();
    if (!import_fs.default.existsSync(file)) return defaults;
    const raw = JSON.parse(import_fs.default.readFileSync(file, "utf8"));
    const width = typeof raw.width === "number" && raw.width >= 600 ? raw.width : 1280;
    const height = typeof raw.height === "number" && raw.height >= 480 ? raw.height : 840;
    if (typeof raw.x === "number" && typeof raw.y === "number") {
      const displays = import_electron.screen.getAllDisplays();
      const visible = displays.some((d) => {
        const b = d.workArea;
        return raw.x + 60 >= b.x && raw.x <= b.x + b.width - 60 && raw.y + 40 >= b.y && raw.y <= b.y + b.height - 40;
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
function saveWindowState(win) {
  try {
    if (win.isDestroyed()) return;
    const bounds = win.getNormalBounds();
    const state = {
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      isMaximized: win.isMaximized()
    };
    import_fs.default.writeFileSync(getWindowStatePath(), JSON.stringify(state), "utf8");
  } catch {
  }
}
var TRAY_ICON_DATA_URL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAWElEQVQ4T2NkoBAwUqifAa6A8f///0wMDAwM48aNY0DXgM0QGBgYGP7//4+iGJsL8BlA1AAMDAwM//79wy+LzRDsLiBmAEZ0YGRgYGJgZGSkJjoIA0QDAKM3G98B6eQ3AAAAAElFTkSuQmCC";
function waitForServer(url, timeoutMs = 15e3) {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    const check = () => {
      const req = import_http.default.get(`${url}/api/health`, (res) => {
        res.resume();
        if (res.statusCode && res.statusCode < 500) {
          resolve();
          return;
        }
        retry();
      });
      req.on("error", retry);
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
async function ensureLocalServer() {
  if (process.env.DROPKEEP_SERVER_URL) {
    await waitForServer(BASE_URL, 1e4);
    return;
  }
  const alreadyUp = await new Promise((resolve) => {
    const req = import_http.default.get(`${BASE_URL}/api/health`, (res) => {
      res.resume();
      resolve(Boolean(res.statusCode && res.statusCode < 500));
    });
    req.on("error", () => resolve(false));
  });
  if (alreadyUp) return;
  const dataDir = import_path.default.join(import_electron.app.getPath("userData"), "workspace");
  const compiledServer = import_path.default.join(__dirname, "server.mjs");
  const useCompiled = import_fs.default.existsSync(compiledServer);
  if (useCompiled) {
    serverProc = (0, import_child_process.spawn)(process.execPath, [compiledServer], {
      cwd: ROOT_DIR,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: "1",
        DROPKEEP_DATA_DIR: dataDir,
        PORT: String(SERVER_PORT),
        NODE_ENV: "production"
      },
      stdio: "ignore"
    });
  } else {
    const tsxBin = process.platform === "win32" ? "npx.cmd" : "npx";
    serverProc = (0, import_child_process.spawn)(tsxBin, ["tsx", import_path.default.join(ROOT_DIR, "server.ts")], {
      cwd: ROOT_DIR,
      env: {
        ...process.env,
        DROPKEEP_DATA_DIR: dataDir,
        PORT: String(SERVER_PORT),
        NODE_ENV: import_electron.app.isPackaged ? "production" : process.env.NODE_ENV || "development"
      },
      stdio: "ignore"
    });
  }
  await waitForServer(BASE_URL, 15e3);
}
function applySecurityCsp() {
  if (!import_electron.app.isPackaged) return;
  import_electron.session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const csp = [
      "default-src 'self'",
      "script-src 'self' https://apis.google.com https://accounts.google.com",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      "media-src 'self' blob:",
      "connect-src 'self' http://localhost:* https://www.googleapis.com https://accounts.google.com https://oauth2.googleapis.com",
      "frame-src https://accounts.google.com https://content.googleapis.com"
    ].join("; ");
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        "Content-Security-Policy": [csp]
      }
    });
  });
}
function createMainWindow() {
  const initial = loadWindowState();
  const win = new import_electron.BrowserWindow({
    x: initial.x,
    y: initial.y,
    width: initial.width,
    height: initial.height,
    minWidth: 820,
    minHeight: 560,
    title: "DropKeep",
    backgroundColor: "#f7f6f2",
    webPreferences: {
      preload: PRELOAD_PATH,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  if (initial.isMaximized) {
    win.maximize();
  }
  let saveTimer = null;
  const scheduleBoundsSave = () => {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => saveWindowState(win), 250);
  };
  win.on("resize", scheduleBoundsSave);
  win.on("move", scheduleBoundsSave);
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url) && !url.startsWith(BASE_URL)) {
      import_electron.shell.openExternal(url).catch(() => void 0);
    }
    return { action: "deny" };
  });
  win.on("close", (event) => {
    saveWindowState(win);
    if (!isQuitting && tray) {
      event.preventDefault?.();
      win.hide();
    }
  });
  win.loadURL(BASE_URL).catch(() => void 0);
  return win;
}
function openOrFocusQuickCapture(prefill) {
  const params = new URLSearchParams({ mode: "quick-capture" });
  if (prefill?.title) params.set("title", prefill.title);
  if (prefill?.text) params.set("text", prefill.text);
  const captureUrl = `${BASE_URL}/?${params.toString()}`;
  if (quickCaptureWindow && !quickCaptureWindow.isDestroyed()) {
    if (prefill?.title || prefill?.text) {
      quickCaptureWindow.loadURL(captureUrl).catch(() => void 0);
    }
    quickCaptureWindow.show();
    quickCaptureWindow.focus();
    quickCaptureWindow.webContents.send("dropkeep:quick-capture-focus", prefill);
    return;
  }
  quickCaptureWindow = new import_electron.BrowserWindow({
    width: 560,
    height: 360,
    minWidth: 420,
    minHeight: 260,
    title: "DropKeep Quick Capture",
    alwaysOnTop: true,
    skipTaskbar: false,
    resizable: true,
    backgroundColor: "#f7f6f2",
    webPreferences: {
      preload: PRELOAD_PATH,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  quickCaptureWindow.on("closed", () => {
    quickCaptureWindow = null;
  });
  quickCaptureWindow.loadURL(captureUrl).catch(() => void 0);
  quickCaptureWindow.once("ready-to-show", () => {
    quickCaptureWindow?.show();
    quickCaptureWindow?.focus();
    quickCaptureWindow?.webContents.send("dropkeep:quick-capture-focus", prefill);
  });
}
function handleDeepLink(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "dropkeep:") return;
    if (parsed.hostname === "capture" || parsed.pathname === "/capture") {
      const title = parsed.searchParams.get("title") || void 0;
      const text = parsed.searchParams.get("text") || void 0;
      openOrFocusQuickCapture({ title, text });
    } else {
      if (!mainWindow || mainWindow.isDestroyed()) {
        mainWindow = createMainWindow();
      }
      mainWindow.show();
      mainWindow.focus();
    }
  } catch {
  }
}
function setupTray() {
  const icon = import_electron.nativeImage.createFromDataURL(TRAY_ICON_DATA_URL);
  tray = new import_electron.Tray(icon);
  tray.setToolTip("DropKeep Workspace");
  tray.setContextMenu(
    import_electron.Menu.buildFromTemplate([
      {
        label: "Open DropKeep",
        click: () => {
          if (!mainWindow || mainWindow.isDestroyed()) mainWindow = createMainWindow();
          if (mainWindow.isMinimized()) mainWindow.restore();
          mainWindow.show();
          mainWindow.focus();
        }
      },
      {
        label: "Quick Capture (Cmd/Ctrl+Shift+Space)",
        click: () => openOrFocusQuickCapture()
      },
      { type: "separator" },
      {
        label: "Quit DropKeep",
        click: () => {
          isQuitting = true;
          import_electron.app.quit();
        }
      }
    ])
  );
  tray.on("click", () => {
    if (!mainWindow || mainWindow.isDestroyed()) mainWindow = createMainWindow();
    mainWindow.show();
    mainWindow.focus();
  });
}
var singleLock = import_electron.app.requestSingleInstanceLock();
if (!singleLock) {
  import_electron.app.quit();
} else {
  import_electron.app.setAsDefaultProtocolClient("dropkeep");
  import_electron.app.on("second-instance", (_event, argv) => {
    const args = Array.isArray(argv) ? argv : [];
    const deep = args.find((a) => a.startsWith("dropkeep://"));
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
  import_electron.app.on("open-url", (event, url) => {
    event.preventDefault?.();
    if (typeof url === "string") handleDeepLink(url);
  });
  import_electron.app.whenReady().then(async () => {
    applySecurityCsp();
    await ensureLocalServer();
    mainWindow = createMainWindow();
    setupTray();
    import_electron.globalShortcut.register("CommandOrControl+Shift+Space", () => {
      openOrFocusQuickCapture();
    });
    import_electron.ipcMain.on("dropkeep:open-quick-capture", () => {
      openOrFocusQuickCapture();
    });
    import_electron.ipcMain.on("dropkeep:close-quick-capture", () => {
      if (quickCaptureWindow && !quickCaptureWindow.isDestroyed()) {
        quickCaptureWindow.hide();
      }
    });
    import_electron.ipcMain.on("dropkeep:show-notification", (_event, payload) => {
      const p = payload || {};
      const noteNotification = new import_electron.Notification({
        title: p.title || "DropKeep Reminder",
        body: p.body || ""
      });
      noteNotification.on("click", () => {
        if (!mainWindow || mainWindow.isDestroyed()) mainWindow = createMainWindow();
        mainWindow.show();
        mainWindow.focus();
        if (p.noteId) {
          mainWindow.webContents.send("dropkeep:open-reminder-note", p.noteId);
        }
      });
      noteNotification.show();
    });
    const initialDeepLink = process.argv.find((a) => a.startsWith("dropkeep://"));
    if (initialDeepLink) handleDeepLink(initialDeepLink);
  });
  import_electron.app.on("before-quit", () => {
    isQuitting = true;
  });
  import_electron.app.on("will-quit", () => {
    import_electron.globalShortcut.unregisterAll();
    if (serverProc && !serverProc.killed) {
      serverProc.kill();
    }
  });
}
