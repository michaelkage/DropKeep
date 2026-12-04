import 'dotenv/config';
import express, { type Request, type Response, type NextFunction } from 'express';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { createServer as createViteServer } from 'vite';
import { handleGeminiRequest } from './src/server/geminiHandlers';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const SESSION_COOKIE_NAME = 'dropkeep_session';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const SESSION_SECRET =
  process.env.DROPKEEP_SESSION_SECRET?.trim() || crypto.randomBytes(32).toString('hex');

// Sliding-window per-IP rate limiter
const rateBuckets = new Map<string, number[]>();
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_REQUESTS = 90;

function rateLimitMiddleware(req: Request, res: Response, next: NextFunction) {
  const key = req.ip || req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  const prev = rateBuckets.get(key) || [];
  const active = prev.filter((ts) => now - ts < RATE_WINDOW_MS);
  if (active.length >= RATE_MAX_REQUESTS) {
    res.status(429).json({ error: 'Rate limit exceeded. Please retry shortly.' });
    return;
  }
  active.push(now);
  rateBuckets.set(key, active);
  next();
}

function timingSafeMatch(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function signSessionToken(expiresAt: number): string {
  const payload = String(expiresAt);
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('hex');
  return `${payload}.${sig}`;
}

function verifySessionToken(token: string | undefined): boolean {
  if (!token) return false;
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [expStr, sig] = parts;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || Date.now() > exp) return false;
  const expectedSig = crypto.createHmac('sha256', SESSION_SECRET).update(expStr).digest('hex');
  return timingSafeMatch(sig, expectedSig);
}

function isOriginOrCustomHeaderValid(req: Request): boolean {
  if (req.header('x-requested-with')) return true;
  const origin = req.header('origin');
  const host = req.header('x-forwarded-host') || req.header('host');
  if (!origin || !host) return true;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

function verifyPinMiddleware(req: Request, res: Response, next: NextFunction) {
  const expectedPin = process.env.DROPKEEP_ACCESS_PIN?.trim();
  if (!expectedPin) {
    next();
    return;
  }

  const cookies = parseCookies(req.header('cookie'));
  if (verifySessionToken(cookies[SESSION_COOKIE_NAME])) {
    if (
      req.method !== 'GET' &&
      req.method !== 'HEAD' &&
      !isOriginOrCustomHeaderValid(req)
    ) {
      res.status(403).json({ error: 'Cross-origin session mutation blocked.' });
      return;
    }
    next();
    return;
  }

  const headerPin = req.header('x-dropkeep-pin') || '';
  const authHeader = req.header('authorization') || '';
  const bearerPin = authHeader.toLowerCase().startsWith('bearer ')
    ? authHeader.slice(7).trim()
    : '';
  const provided = headerPin || bearerPin;

  if (!provided || !timingSafeMatch(provided, expectedPin)) {
    res.status(401).json({ error: 'Invalid or missing DropKeep access PIN.' });
    return;
  }
  next();
}

function setSessionCookie(res: Response, value: string, maxAgeSec: number) {
  const encoded = encodeURIComponent(value);
  res.setHeader(
    'Set-Cookie',
    `${SESSION_COOKIE_NAME}=${encoded}; Path=/; Max-Age=${maxAgeSec}; HttpOnly; Secure; SameSite=None; Partitioned`
  );
}

// Localhost/CLI Workspace Bridge storage path strictly pinned under workspace root
const BRIDGE_DIR = path.resolve(__dirname, '.dropkeep');
const BRIDGE_FILE = path.resolve(BRIDGE_DIR, 'workspace.json');
const sseClients = new Set<Response>();
let selfWriteIgnoreUntil = 0;

function broadcastBridgeEvent(event: string, data: unknown) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(payload);
    } catch {
      sseClients.delete(client);
    }
  }
}

function startBridgeFileWatcher() {
  try {
    if (!fs.existsSync(BRIDGE_DIR)) {
      fs.mkdirSync(BRIDGE_DIR, { recursive: true });
    }
    let debounceTimer: NodeJS.Timeout | null = null;
    fs.watch(BRIDGE_DIR, (_eventType, filename) => {
      if (filename && filename !== 'workspace.json') return;
      if (Date.now() < selfWriteIgnoreUntil) return;
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        if (Date.now() < selfWriteIgnoreUntil) return;
        try {
          if (!fs.existsSync(BRIDGE_FILE)) return;
          const parsed = JSON.parse(fs.readFileSync(BRIDGE_FILE, 'utf8')) as {
            exportedAt?: string;
            notes?: unknown[];
          };
          broadcastBridgeEvent('workspace-updated', {
            exportedAt: parsed.exportedAt || new Date().toISOString(),
            count: Array.isArray(parsed.notes) ? parsed.notes.length : 0,
            source: 'cli-watch',
          });
        } catch {
          // Ignore partial atomic write noise
        }
      }, 220);
    });
  } catch (err) {
    console.warn('Bridge watcher disabled:', err instanceof Error ? err.message : err);
  }
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '12mb' }));

  app.get('/api/health', (req, res) => {
    const cookies = parseCookies(req.header('cookie'));
    const pinRequired = Boolean(process.env.DROPKEEP_ACCESS_PIN?.trim());
    res.json({
      ok: true,
      pinRequired,
      sessionValid: !pinRequired || verifySessionToken(cookies[SESSION_COOKIE_NAME]),
      geminiConfigured: Boolean(process.env.GEMINI_API_KEY),
    });
  });

  app.post('/api/auth/session', rateLimitMiddleware, (req, res) => {
    const expectedPin = process.env.DROPKEEP_ACCESS_PIN?.trim();
    if (!expectedPin) {
      res.json({ ok: true, pinRequired: false });
      return;
    }
    const provided = String(req.body?.pin || '');
    if (!provided || !timingSafeMatch(provided, expectedPin)) {
      res.status(401).json({ error: 'Invalid DropKeep access PIN.' });
      return;
    }
    const expiresAt = Date.now() + SESSION_TTL_MS;
    setSessionCookie(res, signSessionToken(expiresAt), Math.floor(SESSION_TTL_MS / 1000));
    res.json({ ok: true, pinRequired: true, expiresAt });
  });

  app.delete('/api/auth/session', (_req, res) => {
    setSessionCookie(res, '', 0);
    res.json({ ok: true });
  });

  // Unified Gemini HTTP handlers shared with Vercel Edge & Cloudflare Pages Functions
  app.all('/api/gemini/*', rateLimitMiddleware, verifyPinMiddleware, async (req, res) => {
    try {
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === 'string') headers.set(k, v);
        else if (Array.isArray(v)) headers.set(k, v.join(', '));
      }
      const url = `http://localhost:${PORT}${req.originalUrl}`;
      const webReq = new Request(url, {
        method: req.method,
        headers,
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : JSON.stringify(req.body ?? {}),
      });

      const webRes = await handleGeminiRequest(webReq, {
        apiKey: process.env.GEMINI_API_KEY,
        accessPin: process.env.DROPKEEP_ACCESS_PIN,
        preferredTextModel: process.env.GEMINI_TEXT_MODEL,
        skipPinCheck: true,
      });

      webRes.headers.forEach((value, key) => {
        res.setHeader(key, value);
      });
      const text = await webRes.text();
      res.status(webRes.status).send(text);
    } catch (err) {
      console.error('Gemini gateway error:', err);
      res.status(500).json({ error: err instanceof Error ? err.message : 'Internal server error' });
    }
  });

  // CLI <-> Browser Localhost Workspace Bridge
  app.get('/api/bridge/workspace', verifyPinMiddleware, (_req, res) => {
    try {
      if (!fs.existsSync(BRIDGE_FILE)) {
        res.json({ ok: true, exists: false, workspace: null });
        return;
      }
      const parsed = JSON.parse(fs.readFileSync(BRIDGE_FILE, 'utf8'));
      res.json({ ok: true, exists: true, workspace: parsed });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Bridge read failed.' });
    }
  });

  app.post('/api/bridge/workspace', verifyPinMiddleware, (req, res) => {
    try {
      const body = req.body;
      if (!body || !Array.isArray(body.notes) || !Array.isArray(body.folders)) {
        res.status(400).json({ error: 'Invalid workspace payload.' });
        return;
      }
      if (!fs.existsSync(BRIDGE_DIR)) {
        fs.mkdirSync(BRIDGE_DIR, { recursive: true });
      }
      const payload = {
        app: 'DropKeep',
        version: 1,
        exportedAt: new Date().toISOString(),
        folders: body.folders,
        notes: body.notes,
        purgedNoteIds: body.purgedNoteIds || {},
      };
      selfWriteIgnoreUntil = Date.now() + 800;
      fs.writeFileSync(BRIDGE_FILE, JSON.stringify(payload, null, 2), 'utf8');
      broadcastBridgeEvent('workspace-updated', {
        exportedAt: payload.exportedAt,
        count: payload.notes.length,
        source: 'browser-push',
      });
      res.json({ ok: true, exportedAt: payload.exportedAt, notes: payload.notes.length });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Bridge write failed.' });
    }
  });

  app.get('/api/bridge/events', verifyPinMiddleware, (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    sseClients.add(res);
    req.on('close', () => {
      sseClients.delete(res);
    });
  });

  startBridgeFileWatcher();

  const httpServer = http.createServer(app);

  if (process.env.NODE_ENV !== 'production') {
    const hmrDisabled = process.env.DISABLE_HMR === 'true';
    const vite = await createViteServer({
      plugins: hmrDisabled
        ? [
            {
              name: 'dropkeep-disable-hmr-ws',
              enforce: 'post',
              transform(code, id) {
                if (id.replace(/\\/g, '/').endsWith('/vite/dist/client/client.mjs')) {
                  return code
                    .replace(
                      'transport.connect(createHMRHandler(handleMessage));',
                      '/* HMR WebSocket disabled via DISABLE_HMR */'
                    )
                    .replace(
                      'setupForwardConsoleHandler(transport, forwardConsole);',
                      '/* Console forwarding disabled via DISABLE_HMR */'
                    )
                    .replace(
                      'else throw new SendBeforeConnectError("send was called before connect");',
                      'else return;'
                    )
                    .replace(
                      'else throw new SendBeforeConnectError("invoke was called before connect");',
                      'else return;'
                    );
                }
                return null;
              },
            },
          ]
        : [],
      server: {
        middlewareMode: true,
        hmr: hmrDisabled ? false : { server: httpServer },
        ws: hmrDisabled ? false : { server: httpServer },
        watch: hmrDisabled ? null : undefined,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build output not found.');
      }
    });
  }

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`DropKeep server running on http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start DropKeep server:', err);
  process.exit(1);
});
