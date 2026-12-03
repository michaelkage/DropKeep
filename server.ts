import 'dotenv/config';
import express, { type Request, type Response, type NextFunction } from 'express';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { createServer as createViteServer } from 'vite';
import { GoogleGenAI, Type } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const ALLOWED_PROXY_ENDPOINTS = new Set([
  'gemini-3.8-flash:generateContent',
  'gemini-embedding-001:embedContent',
]);

function getAiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured on the server.');
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function l2Normalize(vec: number[]): number[] {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) {
    sumSq += vec[i] * vec[i];
  }
  const norm = Math.sqrt(sumSq);
  if (norm === 0) return vec;
  return vec.map((v) => v / norm);
}

function timingSafeMatch(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function verifyPinMiddleware(req: Request, res: Response, next: NextFunction) {
  const expectedPin = process.env.DROPKEEP_ACCESS_PIN?.trim();
  if (!expectedPin) {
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

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '10mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      pinRequired: Boolean(process.env.DROPKEEP_ACCESS_PIN?.trim()),
      geminiConfigured: Boolean(process.env.GEMINI_API_KEY),
    });
  });

  app.post('/api/gemini/format', verifyPinMiddleware, async (req, res) => {
    try {
      const { title, content, folder, tags, isLocked, existingFolders } = req.body || {};

      if (isLocked === true) {
        res.status(400).json({ error: 'Cannot run AI formatting on an Exact Text Locked note.' });
        return;
      }

      if (typeof content !== 'string' || !content.trim()) {
        res.status(400).json({ error: 'Note content is required.' });
        return;
      }

      const ai = getAiClient();
      const folderList = Array.isArray(existingFolders) ? existingFolders.join(', ') : 'Inbox';

      const prompt = [
        'Reorganize and clean up this personal note into crisp, structured Markdown.',
        'STRICT RULES:',
        '1. Preserve 100% of factual details: URLs, numbers, commands, code snippets, names, dates, prices, and caveats.',
        '2. Use clean Markdown: ## section headings where helpful, bullet lists, and - [ ] checkboxes for actionable tasks or shopping/todo items.',
        '3. Do not invent facts or drop any detail from the original text.',
        `4. Prefer an existing folder or subfolder from [${folderList}] if appropriate, or suggest a concise hierarchical path like "Parent/Subfolder" (max 2 levels) using title case.`,
        '',
        `Current title: ${typeof title === 'string' ? title : ''}`,
        `Current folder: ${typeof folder === 'string' ? folder : 'Inbox'}`,
        `Current tags: ${Array.isArray(tags) ? tags.join(', ') : ''}`,
        '',
        'Original note content:',
        content,
      ].join('\n');

      const response = await ai.models.generateContent({
        model: 'gemini-3.8-flash',
        contents: prompt,
        config: {
          systemInstruction:
            'You are DropKeep, a meticulous personal knowledge organizer. Return valid JSON matching the schema.',
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              title: {
                type: Type.STRING,
                description: 'Concise descriptive title for the note.',
              },
              formattedContent: {
                type: Type.STRING,
                description: 'Clean Markdown preserving 100% of factual details.',
              },
              suggestedFolder: {
                type: Type.STRING,
                description: 'Best folder or subfolder path (e.g. Work/Projects) for this note.',
              },
              suggestedTags: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
                description: 'Up to 4 short lowercase topic tags.',
              },
              summary: {
                type: Type.STRING,
                description: 'One-sentence summary of what was organized.',
              },
            },
            required: ['title', 'formattedContent', 'suggestedFolder', 'suggestedTags', 'summary'],
          },
        },
      });

      const parsed = JSON.parse((response.text ?? '{}').trim());
      res.json(parsed);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to format note with Gemini.';
      console.error('Format error:', err);
      res.status(500).json({ error: message });
    }
  });

  app.post('/api/gemini/classify-folder', verifyPinMiddleware, async (req, res) => {
    try {
      const { title, content, tags, existingFolders } = req.body || {};
      if (typeof content !== 'string' && typeof title !== 'string') {
        res.status(400).json({ error: 'Note title or content is required.' });
        return;
      }

      const ai = getAiClient();
      const folderList = Array.isArray(existingFolders) ? existingFolders.join(', ') : 'Inbox';

      const prompt = [
        'Classify this personal note into the best folder or subfolder path.',
        'RULES:',
        `1. Reuse an existing folder/subfolder from [${folderList}] whenever it fits well.`,
        '2. If a dedicated subfolder makes the hierarchy noticeably clearer, suggest a clean 2-level path like "Work/Engineering", "Personal/Health", or "Reference/Snippets" (avoid placing everything in Inbox).',
        '3. Return up to 3 concise lowercase topic tags and an optional short title ONLY if the current title is empty.',
        '4. Never rewrite or modify the note text itself.',
        '',
        `Current title: ${typeof title === 'string' ? title : ''}`,
        `Current tags: ${Array.isArray(tags) ? tags.join(', ') : ''}`,
        `Note text:\n${String(content || '').slice(0, 2000)}`,
      ].join('\n');

      const response = await ai.models.generateContent({
        model: 'gemini-3.8-flash',
        contents: prompt,
        config: {
          systemInstruction:
            'You are DropKeep auto-folder router. Return valid JSON matching the schema.',
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              suggestedFolder: {
                type: Type.STRING,
                description: 'Folder or subfolder path (e.g. Work/Projects).',
              },
              suggestedTags: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
                description: 'Up to 3 short lowercase tags.',
              },
              suggestedTitle: {
                type: Type.STRING,
                description: 'Concise title if original title is blank, otherwise empty string.',
              },
              reason: {
                type: Type.STRING,
                description: 'Brief explanation for folder assignment.',
              },
            },
            required: ['suggestedFolder', 'suggestedTags', 'suggestedTitle', 'reason'],
          },
        },
      });

      const parsed = JSON.parse((response.text ?? '{}').trim());
      res.json(parsed);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to classify folder.';
      console.error('Classify folder error:', err);
      res.status(500).json({ error: message });
    }
  });

  app.post('/api/gemini/organize', verifyPinMiddleware, async (req, res) => {
    try {
      const { notes, folders } = req.body || {};
      if (!Array.isArray(notes) || notes.length === 0) {
        res.status(400).json({ error: 'At least one active note is required.' });
        return;
      }

      const lockedIds = new Set<string>(
        notes.filter((n: { isLocked?: boolean }) => Boolean(n.isLocked)).map((n: { id: string }) => n.id)
      );

      const digestNotes = notes.slice(0, 60).map((n: {
        id: string;
        title: string;
        content: string;
        folder: string;
        tags: string[];
        isLocked: boolean;
      }) => ({
        id: n.id,
        title: n.title || 'Untitled',
        folder: n.folder || 'Inbox',
        tags: Array.isArray(n.tags) ? n.tags : [],
        isLocked: Boolean(n.isLocked),
        excerpt: String(n.content || '').slice(0, 600),
      }));

      const ai = getAiClient();
      const prompt = [
        'Analyze these active personal notes and propose clean workspace organization.',
        'HARD RULES:',
        '1. folderMoves: Suggest cleaner folder or hierarchical subfolder paths (e.g. "Work/API", "Personal/Travel") and tag assignments when genuinely better than current, especially moving unfiled notes out of Inbox.',
        '2. mergeProposals: ONLY propose merging unlocked notes (isLocked === false) that are obvious duplicates or fragments of the exact same topic. NEVER include any note where isLocked === true in mergeProposals.',
        '3. linkProposals: Propose complementary note pairs that should cross-link via relatedNoteIds.',
        '4. Preserve 100% of factual details in any mergedContent preview.',
        '',
        `Existing folders: ${Array.isArray(folders) ? folders.join(', ') : 'Inbox'}`,
        `Notes JSON: ${JSON.stringify(digestNotes)}`,
      ].join('\n');

      const response = await ai.models.generateContent({
        model: 'gemini-3.8-flash',
        contents: prompt,
        config: {
          systemInstruction:
            'You are DropKeep Smart Organize. Return structured JSON proposals for user review. Never propose merging locked notes.',
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              folderMoves: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    noteId: { type: Type.STRING },
                    suggestedFolder: { type: Type.STRING },
                    suggestedTags: { type: Type.ARRAY, items: { type: Type.STRING } },
                    reason: { type: Type.STRING },
                  },
                  required: ['noteId', 'suggestedFolder', 'suggestedTags', 'reason'],
                },
              },
              mergeProposals: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    targetNoteId: { type: Type.STRING },
                    sourceNoteIds: { type: Type.ARRAY, items: { type: Type.STRING } },
                    mergedTitle: { type: Type.STRING },
                    mergedContent: { type: Type.STRING },
                    reason: { type: Type.STRING },
                  },
                  required: ['targetNoteId', 'sourceNoteIds', 'mergedTitle', 'mergedContent', 'reason'],
                },
              },
              linkProposals: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    noteIdA: { type: Type.STRING },
                    noteIdB: { type: Type.STRING },
                    reason: { type: Type.STRING },
                  },
                  required: ['noteIdA', 'noteIdB', 'reason'],
                },
              },
            },
            required: ['folderMoves', 'mergeProposals', 'linkProposals'],
          },
        },
      });

      const parsed = JSON.parse((response.text ?? '{}').trim()) as {
        folderMoves?: Array<{ noteId: string; suggestedFolder: string; suggestedTags: string[]; reason: string }>;
        mergeProposals?: Array<{
          targetNoteId: string;
          sourceNoteIds: string[];
          mergedTitle: string;
          mergedContent: string;
          reason: string;
        }>;
        linkProposals?: Array<{ noteIdA: string; noteIdB: string; reason: string }>;
      };

      const safeMerges = (parsed.mergeProposals || []).filter(
        (m) =>
          !lockedIds.has(m.targetNoteId) &&
          Array.isArray(m.sourceNoteIds) &&
          m.sourceNoteIds.length > 0 &&
          m.sourceNoteIds.every((id) => !lockedIds.has(id) && id !== m.targetNoteId)
      );

      res.json({
        folderMoves: parsed.folderMoves || [],
        mergeProposals: safeMerges,
        linkProposals: (parsed.linkProposals || []).filter((l) => l.noteIdA !== l.noteIdB),
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to plan smart organization.';
      console.error('Organize error:', err);
      res.status(500).json({ error: message });
    }
  });

  app.post('/api/gemini/embed', verifyPinMiddleware, async (req, res) => {
    try {
      const { text } = req.body || {};
      if (typeof text !== 'string' || !text.trim()) {
        res.status(400).json({ error: 'Text is required for embedding.' });
        return;
      }

      const ai = getAiClient();
      const result = await ai.models.embedContent({
        model: 'gemini-embedding-001',
        contents: text.slice(0, 8000),
        config: {
          outputDimensionality: 768,
        },
      });

      const values = result.embeddings?.[0]?.values;
      if (!values || values.length === 0) {
        res.status(502).json({ error: 'Empty embedding returned from Gemini.' });
        return;
      }

      res.json({ embedding: l2Normalize(values) });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to generate embedding.';
      console.error('Embed error:', err);
      res.status(500).json({ error: message });
    }
  });

  // Edge-compatible pass-through endpoint matching Vercel/Cloudflare proxy allowlist
  app.post('/api/gemini/v1beta/models/:modelAction', verifyPinMiddleware, async (req, res) => {
    try {
      const modelAction = req.params.modelAction;
      if (!ALLOWED_PROXY_ENDPOINTS.has(modelAction)) {
        res.status(403).json({ error: 'Endpoint not permitted by DropKeep proxy allowlist.' });
        return;
      }
      const apiKey = process.env.GEMINI_API_KEY;
      if (!apiKey) {
        res.status(500).json({ error: 'GEMINI_API_KEY is not configured on the server.' });
        return;
      }

      const upstream = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${modelAction}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey,
            'User-Agent': 'aistudio-build',
          },
          body: JSON.stringify(req.body),
        }
      );

      const text = await upstream.text();
      res.status(upstream.status).type('application/json').send(text);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Upstream Gemini proxy error.';
      res.status(502).json({ error: message });
    }
  });

  const httpServer = http.createServer(app);

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: process.env.DISABLE_HMR === 'true' ? false : { server: httpServer },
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
