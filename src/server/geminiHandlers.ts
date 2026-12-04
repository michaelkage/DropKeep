import {
  FALLBACK_TEXT_MODEL,
  PRIMARY_EMBEDDING_MODEL,
  PRIMARY_TEXT_MODEL,
  getTextModelChain,
  parseGeminiError,
  parseRetryAfterSeconds,
  withModelRetryAndFallback,
} from '../lib/geminiResilience';

export const ALLOWED_PROXY_ENDPOINTS = new Set([
  `${PRIMARY_TEXT_MODEL}:generateContent`,
  `${FALLBACK_TEXT_MODEL}:generateContent`,
  'gemini-3.8-flash:generateContent',
  'gemini-3.5-transcribe:generateContent',
  `${PRIMARY_EMBEDDING_MODEL}:embedContent`,
  `${PRIMARY_EMBEDDING_MODEL}:batchEmbedContents`,
  'gemini-embedding-2:embedContent',
  'gemini-embedding-2:batchEmbedContents',
]);

export const ALLOWED_OCR_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'application/pdf',
  'text/plain',
  'text/markdown',
  'text/csv',
  'application/json',
]);

export const ALLOWED_AUDIO_MIMES = new Set([
  'audio/webm',
  'audio/mp4',
  'audio/mpeg',
  'audio/mp3',
  'audio/wav',
  'audio/wave',
  'audio/x-wav',
  'audio/ogg',
  'audio/aac',
  'audio/x-m4a',
  'audio/m4a',
]);

const BASE64_REGEX = /^[A-Za-z0-9+/]+={0,2}$/;

function normalizeMimeType(raw: string): string {
  return raw.split(';')[0].trim().toLowerCase();
}

function sanitizeBase64Payload(raw: unknown): { ok: true; data: string } | { ok: false; status: number; error: string } {
  if (typeof raw !== 'string') {
    return { ok: false, status: 400, error: 'base64Data must be a string.' };
  }
  const stripped = raw.replace(/\s+/g, '');
  if (!stripped) {
    return { ok: false, status: 400, error: 'base64Data is required.' };
  }
  if (stripped.length > 10_800_000) {
    return { ok: false, status: 413, error: 'Attachment exceeds 8MB limit.' };
  }
  if (stripped.length % 4 !== 0 || !BASE64_REGEX.test(stripped)) {
    return { ok: false, status: 400, error: 'Invalid base64 encoding.' };
  }
  return { ok: true, data: stripped };
}

export interface GeminiHandlerOptions {
  apiKey?: string;
  accessPin?: string;
  skipPinCheck?: boolean;
  preferredTextModel?: string;
  fetchImpl?: typeof fetch;
}

export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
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

function decodeBase64Utf8(b64: string): string {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

function jsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...extraHeaders,
    },
  });
}

function errorJsonResponse(err: unknown, fallbackMessage: string): Response {
  const parsed = parseGeminiError(err);
  const status = parsed.httpStatus >= 400 && parsed.httpStatus <= 599 ? parsed.httpStatus : 500;
  const headers: Record<string, string> = {};
  if (parsed.retryable && parsed.retryAfterSec) {
    headers['Retry-After'] = String(parsed.retryAfterSec);
  }
  return jsonResponse(
    {
      error: parsed.userMessage || fallbackMessage,
      code: status,
      status: parsed.grpcStatus,
      retryable: parsed.retryable,
      retryAfterSec: parsed.retryAfterSec,
    },
    status,
    headers
  );
}

async function callGeminiRest(
  actionPath: string,
  payload: unknown,
  apiKey: string,
  fetchImpl: typeof fetch
): Promise<Response> {
  const res = await fetchImpl(
    `https://generativelanguage.googleapis.com/v1beta/models/${actionPath}`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
        'User-Agent': 'aistudio-build',
      },
      body: JSON.stringify(payload),
    }
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    const parsed = parseGeminiError(errText, res.status);
    const retryAfter = parseRetryAfterSeconds(res.headers.get('retry-after'));
    const err = new Error(parsed.userMessage || errText || `Gemini error ${res.status}`) as Error & {
      status?: number;
      retryAfterSec?: number;
    };
    err.status = res.status;
    err.retryAfterSec = retryAfter ?? parsed.retryAfterSec;
    throw err;
  }
  return res;
}

async function callGenerateJson<T>(params: {
  models: string[];
  systemInstruction: string;
  contents: unknown[];
  responseSchema: unknown;
  apiKey: string;
  fetchImpl: typeof fetch;
  maxAttemptsPerModel?: number;
  baseDelayMs?: number;
}): Promise<T> {
  const {
    models,
    systemInstruction,
    contents,
    responseSchema,
    apiKey,
    fetchImpl,
    maxAttemptsPerModel = 3,
    baseDelayMs = 600,
  } = params;

  const { result: res } = await withModelRetryAndFallback({
    models,
    maxAttemptsPerModel,
    baseDelayMs,
    invoke: (model) =>
      callGeminiRest(
        `${model}:generateContent`,
        {
          system_instruction: { parts: [{ text: systemInstruction }] },
          contents,
          generationConfig: {
            responseMimeType: 'application/json',
            responseSchema,
          },
        },
        apiKey,
        fetchImpl
      ),
  });

  const data = (await res.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  const text = (data.candidates?.[0]?.content?.parts?.[0]?.text ?? '{}').trim();
  return JSON.parse(text) as T;
}

const clarificationSchema = {
  type: 'ARRAY',
  items: {
    type: 'OBJECT',
    properties: {
      id: { type: 'STRING' },
      kind: { type: 'STRING' },
      targetSnippet: { type: 'STRING' },
      question: { type: 'STRING' },
      reason: { type: 'STRING' },
      recommendedOptionId: { type: 'STRING' },
      options: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            id: { type: 'STRING' },
            label: { type: 'STRING' },
            action: { type: 'STRING' },
            replacementText: { type: 'STRING' },
          },
          required: ['id', 'label', 'action'],
        },
      },
    },
    required: ['id', 'kind', 'targetSnippet', 'question', 'reason', 'options'],
  },
};

const suggestedAdditionsSchema = {
  type: 'ARRAY',
  items: {
    type: 'OBJECT',
    properties: {
      id: { type: 'STRING' },
      category: { type: 'STRING' },
      title: { type: 'STRING' },
      contentToAdd: { type: 'STRING' },
      reason: { type: 'STRING' },
    },
    required: ['id', 'category', 'title', 'contentToAdd', 'reason'],
  },
};

export async function handleGeminiRequest(
  req: Request,
  options: GeminiHandlerOptions = {}
): Promise<Response> {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204 });
  }
  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405);
  }

  const expectedPin = options.accessPin?.trim();
  if (expectedPin && !options.skipPinCheck) {
    const pinHeader = req.headers.get('x-dropkeep-pin') || '';
    const authHeader = req.headers.get('authorization') || '';
    const bearer = authHeader.toLowerCase().startsWith('bearer ')
      ? authHeader.slice(7).trim()
      : '';
    const provided = pinHeader || bearer;
    if (!provided || !constantTimeEqual(provided, expectedPin)) {
      return jsonResponse({ error: 'Invalid or missing DropKeep access PIN.' }, 401);
    }
  }

  const apiKey = options.apiKey?.trim();
  if (!apiKey) {
    return jsonResponse({ error: 'GEMINI_API_KEY is not configured on the server.' }, 500);
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const textModelChain = getTextModelChain(options.preferredTextModel);

  const url = new URL(req.url, 'http://localhost');
  const routePath = (url.searchParams.get('path') || url.pathname)
    .replace(/^\/?api\/gemini\/?/, '')
    .replace(/^\/+/, '');

  const rawBody = await req.text();
  if (rawBody.length > 10_500_000) {
    return jsonResponse({ error: 'Payload exceeds 10MB limit.' }, 413);
  }

  let body: Record<string, unknown> = {};
  if (rawBody.trim()) {
    try {
      body = JSON.parse(rawBody) as Record<string, unknown>;
    } catch {
      return jsonResponse({ error: 'Invalid JSON request body.' }, 400);
    }
  }

  if (routePath === 'format') {
    try {
      const {
        title,
        content,
        folder,
        tags,
        isLocked,
        existingFolders,
        userGuidance,
        attachmentContext,
      } = body;

      if (isLocked === true) {
        return jsonResponse({ error: 'Cannot run AI formatting on an Exact Text Locked note.' }, 400);
      }
      if (typeof content !== 'string' || !content.trim()) {
        return jsonResponse({ error: 'Note content is required.' }, 400);
      }

      const folderList = Array.isArray(existingFolders) ? existingFolders.join(', ') : 'Inbox';
      const prompt = [
        'Reorganize and clean up this personal note into crisp, structured Markdown.',
        'STRICT RULES:',
        '1. Preserve 100% of factual details: URLs, numbers, commands, code snippets, names, dates, prices, and caveats.',
        '2. Use clean Markdown: ## section headings where helpful, bullet lists, and - [ ] checkboxes for actionable tasks or shopping/todo items.',
        '3. NEVER silently delete ambiguous, outdated-looking, duplicate-looking, or potentially risky lines, nor rewrite uncertain abbreviations/values without permission.',
        '   Instead, keep uncertain text intact inside `formattedContent` and add an entry to `clarificationQuestions` asking the user before deleting or changing it:',
        '   - `kind`: "delete" | "change" | "merge"',
        '   - `targetSnippet`: EXACT verbatim substring copied from `formattedContent` that the question applies to.',
        '   - `options`: 2-3 clear options where `action` is strictly one of "keep", "apply_change", or "delete" (include `replacementText` when action is "apply_change").',
        '   If nothing is uncertain or destructive, return an empty array `[]` for `clarificationQuestions`.',
        '4. `suggestedAdditions`: Provide 0 to 4 genuinely helpful suggestions of information, missing context, next steps, verification checks, or reference fields the user could add to make this note more complete.',
        '   - `category`: strictly one of "missing-detail" | "next-step" | "reference" | "checklist" | "warning".',
        '   - `contentToAdd`: clean Markdown ready to append (use placeholders like `<port>` or `<owner>` instead of inventing private details).',
        '   Do NOT insert `suggestedAdditions` into `formattedContent` automatically — keep them opt-in.',
        `5. Prefer an existing folder or subfolder from [${folderList}] if appropriate, or suggest a concise hierarchical path like "Parent/Subfolder" (max 2 levels) using title case.`,
        typeof userGuidance === 'string' && userGuidance.trim()
          ? `6. USER GUIDANCE FOR THIS PASS: ${userGuidance.trim().slice(0, 1200)}`
          : '',
        typeof attachmentContext === 'string' && attachmentContext.trim()
          ? `Attachment OCR/captions context:\n${attachmentContext.trim().slice(0, 4000)}`
          : '',
        '',
        `Current title: ${typeof title === 'string' ? title : ''}`,
        `Current folder: ${typeof folder === 'string' ? folder : 'Inbox'}`,
        `Current tags: ${Array.isArray(tags) ? tags.join(', ') : ''}`,
        '',
        'Original note content:',
        content.slice(0, 24_000),
      ]
        .filter(Boolean)
        .join('\n');

      const parsed = await callGenerateJson({
        models: textModelChain,
        systemInstruction:
          'You are DropKeep, a meticulous personal knowledge organizer. Never delete or alter uncertain note content without asking via clarificationQuestions. Return valid JSON matching the schema.',
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        responseSchema: {
          type: 'OBJECT',
          properties: {
            title: { type: 'STRING' },
            formattedContent: { type: 'STRING' },
            suggestedFolder: { type: 'STRING' },
            suggestedTags: { type: 'ARRAY', items: { type: 'STRING' } },
            summary: { type: 'STRING' },
            clarificationQuestions: clarificationSchema,
            suggestedAdditions: suggestedAdditionsSchema,
          },
          required: [
            'title',
            'formattedContent',
            'suggestedFolder',
            'suggestedTags',
            'summary',
            'clarificationQuestions',
            'suggestedAdditions',
          ],
        },
        apiKey,
        fetchImpl,
      });

      return jsonResponse(parsed);
    } catch (err) {
      return errorJsonResponse(err, 'Failed to format note with Gemini.');
    }
  }

  if (routePath === 'clean-all') {
    try {
      const { notes, existingFolders, userGuidance } = body;
      if (!Array.isArray(notes) || notes.length === 0) {
        return jsonResponse({ error: 'At least one unlocked note is required.' }, 400);
      }

      type BatchNoteInput = {
        id: string;
        title?: string;
        content?: string;
        folder?: string;
        tags?: string[];
        isLocked?: boolean;
        isEncrypted?: boolean;
      };

      const unlockedBatch = (notes as BatchNoteInput[])
        .filter((n) => n && typeof n.id === 'string' && !n.isLocked && !n.isEncrypted)
        .slice(0, 10)
        .map((n) => ({
          id: n.id,
          title: typeof n.title === 'string' ? n.title.slice(0, 240) : '',
          folder: typeof n.folder === 'string' ? n.folder : 'Inbox',
          tags: Array.isArray(n.tags) ? n.tags.slice(0, 12) : [],
          content: typeof n.content === 'string' ? n.content.slice(0, 8000) : '',
        }))
        .filter((n) => n.title.trim() || n.content.trim());

      if (unlockedBatch.length === 0) {
        return jsonResponse({ items: [] });
      }

      const validIds = new Set(unlockedBatch.map((n) => n.id));
      const folderList = Array.isArray(existingFolders) ? existingFolders.join(', ') : 'Inbox';
      const prompt = [
        'Clean, structure, and enrich each of these unlocked personal notes into crisp Markdown.',
        'STRICT RULES:',
        '1. Return one item per input note with the exact matching `noteId`.',
        '2. Preserve 100% of factual details: URLs, numbers, commands, code snippets, names, dates, prices, and caveats.',
        '3. Normalize messy spacing, convert plain action lists into `- [ ]` checklists, organize sections with `##` headings, and give untitled notes a concise accurate `cleanedTitle`.',
        '4. NEVER silently delete ambiguous, outdated-looking, duplicate lines, completed items you are unsure about pruning, or uncertain rewrites.',
        '   Instead, leave uncertain content inside `cleanedContent` and add a question to `clarificationQuestions`:',
        '   - `kind`: "delete" | "change" | "merge"',
        '   - `targetSnippet`: EXACT verbatim substring present in `cleanedContent`.',
        '   - `options`: 2-3 choices with `action` set to "keep", "apply_change" (with `replacementText`), or "delete".',
        '5. Populate `suggestedAdditions` (0-3 concise, genuinely useful opt-in additions per note — missing details, follow-up checklist steps, or warnings; use placeholders rather than inventing private data). Do NOT auto-insert these into `cleanedContent`.',
        `6. Prefer existing folders from [${folderList}] or clean 2-level paths ("Parent/Subfolder") for \`suggestedFolder\`, plus up to 4 lowercase topic tags.`,
        typeof userGuidance === 'string' && userGuidance.trim()
          ? `7. USER REFINEMENT GUIDANCE: ${userGuidance.trim().slice(0, 1200)}`
          : '',
        '',
        `Notes JSON:\n${JSON.stringify(unlockedBatch)}`,
      ]
        .filter(Boolean)
        .join('\n');

      const parsed = await callGenerateJson<{ items?: Array<Record<string, unknown>> }>({
        models: textModelChain,
        systemInstruction:
          'You are DropKeep Batch Auto-Cleaner. Structure every note cleanly while asking permission via clarificationQuestions whenever unsure about deleting or modifying text, and proposing helpful opt-in suggestedAdditions. Return valid JSON matching the schema.',
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        responseSchema: {
          type: 'OBJECT',
          properties: {
            items: {
              type: 'ARRAY',
              items: {
                type: 'OBJECT',
                properties: {
                  noteId: { type: 'STRING' },
                  cleanedTitle: { type: 'STRING' },
                  cleanedContent: { type: 'STRING' },
                  suggestedFolder: { type: 'STRING' },
                  suggestedTags: { type: 'ARRAY', items: { type: 'STRING' } },
                  summary: { type: 'STRING' },
                  clarificationQuestions: clarificationSchema,
                  suggestedAdditions: suggestedAdditionsSchema,
                },
                required: [
                  'noteId',
                  'cleanedTitle',
                  'cleanedContent',
                  'suggestedFolder',
                  'suggestedTags',
                  'summary',
                  'clarificationQuestions',
                  'suggestedAdditions',
                ],
              },
            },
          },
          required: ['items'],
        },
        apiKey,
        fetchImpl,
        baseDelayMs: 650,
      });

      const items = (parsed.items || []).filter(
        (it) => it && typeof it.noteId === 'string' && validIds.has(it.noteId)
      );
      return jsonResponse({ items });
    } catch (err) {
      return errorJsonResponse(err, 'Failed to auto-structure & clean notes with Gemini.');
    }
  }

  if (routePath === 'classify-folder') {
    try {
      const { title, content, tags, existingFolders } = body;
      if (typeof content !== 'string' && typeof title !== 'string') {
        return jsonResponse({ error: 'Note title or content is required.' }, 400);
      }

      const folderList = Array.isArray(existingFolders) ? existingFolders.join(', ') : 'Inbox';
      const prompt = [
        'Classify this personal note into the best folder or subfolder path.',
        'RULES:',
        `1. Reuse an existing folder/subfolder from [${folderList}] whenever it fits well.`,
        '2. If a dedicated subfolder makes the hierarchy noticeably clearer, suggest a clean 2-level path like "Work/Engineering", "Personal/Health", or "Reference/Snippets".',
        '3. Return up to 3 concise lowercase topic tags and an optional short title ONLY if the current title is empty.',
        '4. Never rewrite or modify the note text itself.',
        '',
        `Current title: ${typeof title === 'string' ? title : ''}`,
        `Current tags: ${Array.isArray(tags) ? tags.join(', ') : ''}`,
        `Note text:\n${String(content || '').slice(0, 3000)}`,
      ].join('\n');

      const parsed = await callGenerateJson({
        models: textModelChain,
        systemInstruction: 'You are DropKeep auto-folder router. Return valid JSON matching the schema.',
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        responseSchema: {
          type: 'OBJECT',
          properties: {
            suggestedFolder: { type: 'STRING' },
            suggestedTags: { type: 'ARRAY', items: { type: 'STRING' } },
            suggestedTitle: { type: 'STRING' },
            reason: { type: 'STRING' },
          },
          required: ['suggestedFolder', 'suggestedTags', 'suggestedTitle', 'reason'],
        },
        apiKey,
        fetchImpl,
      });

      return jsonResponse(parsed);
    } catch (err) {
      return errorJsonResponse(err, 'Failed to classify folder.');
    }
  }

  if (routePath === 'organize') {
    try {
      const { notes, folders } = body;
      if (!Array.isArray(notes) || notes.length === 0) {
        return jsonResponse({ error: 'At least one active note is required.' }, 400);
      }

      type InputNote = {
        id: string;
        title: string;
        content: string;
        folder: string;
        tags: string[];
        isLocked: boolean;
      };

      const rawNotes = notes as InputNote[];
      const lockedIds = new Set<string>(rawNotes.filter((n) => Boolean(n.isLocked)).map((n) => n.id));
      const ordered = [
        ...rawNotes.filter((n) => (n.folder || 'Inbox') === 'Inbox'),
        ...rawNotes.filter((n) => (n.folder || 'Inbox') !== 'Inbox'),
      ].slice(0, 150);

      const chunks: InputNote[][] = [];
      for (let i = 0; i < ordered.length; i += 50) {
        chunks.push(ordered.slice(i, i + 50));
      }

      const folderStr = Array.isArray(folders) ? folders.join(', ') : 'Inbox';
      const allMoves: Array<{ noteId: string; suggestedFolder: string; suggestedTags: string[]; reason: string }> = [];
      const allMerges: Array<{
        targetNoteId: string;
        sourceNoteIds: string[];
        mergedTitle: string;
        mergedContent: string;
        reason: string;
      }> = [];
      const allLinks: Array<{ noteIdA: string; noteIdB: string; reason: string }> = [];

      for (const chunk of chunks) {
        const digestNotes = chunk.map((n) => ({
          id: n.id,
          title: n.title || 'Untitled',
          folder: n.folder || 'Inbox',
          tags: Array.isArray(n.tags) ? n.tags : [],
          isLocked: Boolean(n.isLocked),
          excerpt: String(n.content || '').slice(0, 600),
        }));

        const prompt = [
          'Analyze these active personal notes and propose clean workspace organization.',
          'HARD RULES:',
          '1. folderMoves: Suggest cleaner folder or hierarchical subfolder paths (e.g. "Work/API", "Personal/Travel") and tag assignments when genuinely better than current, especially moving unfiled notes out of Inbox.',
          '2. mergeProposals: ONLY propose merging unlocked notes (isLocked === false) that are obvious duplicates or fragments of the exact same topic. NEVER include any note where isLocked === true in mergeProposals.',
          '3. linkProposals: Propose complementary note pairs that should cross-link via relatedNoteIds.',
          '4. Preserve 100% of factual details in any mergedContent preview.',
          '',
          `Existing folders: ${folderStr}`,
          `Notes JSON: ${JSON.stringify(digestNotes)}`,
        ].join('\n');

        const parsed = await callGenerateJson<{
          folderMoves?: typeof allMoves;
          mergeProposals?: typeof allMerges;
          linkProposals?: typeof allLinks;
        }>({
          models: textModelChain,
          systemInstruction:
            'You are DropKeep Smart Organize. Return structured JSON proposals for user review. Never propose merging locked notes.',
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          responseSchema: {
            type: 'OBJECT',
            properties: {
              folderMoves: {
                type: 'ARRAY',
                items: {
                  type: 'OBJECT',
                  properties: {
                    noteId: { type: 'STRING' },
                    suggestedFolder: { type: 'STRING' },
                    suggestedTags: { type: 'ARRAY', items: { type: 'STRING' } },
                    reason: { type: 'STRING' },
                  },
                  required: ['noteId', 'suggestedFolder', 'suggestedTags', 'reason'],
                },
              },
              mergeProposals: {
                type: 'ARRAY',
                items: {
                  type: 'OBJECT',
                  properties: {
                    targetNoteId: { type: 'STRING' },
                    sourceNoteIds: { type: 'ARRAY', items: { type: 'STRING' } },
                    mergedTitle: { type: 'STRING' },
                    mergedContent: { type: 'STRING' },
                    reason: { type: 'STRING' },
                  },
                  required: ['targetNoteId', 'sourceNoteIds', 'mergedTitle', 'mergedContent', 'reason'],
                },
              },
              linkProposals: {
                type: 'ARRAY',
                items: {
                  type: 'OBJECT',
                  properties: {
                    noteIdA: { type: 'STRING' },
                    noteIdB: { type: 'STRING' },
                    reason: { type: 'STRING' },
                  },
                  required: ['noteIdA', 'noteIdB', 'reason'],
                },
              },
            },
            required: ['folderMoves', 'mergeProposals', 'linkProposals'],
          },
          apiKey,
          fetchImpl,
          baseDelayMs: 650,
        });

        allMoves.push(...(parsed.folderMoves || []));
        allMerges.push(...(parsed.mergeProposals || []));
        allLinks.push(...(parsed.linkProposals || []));
      }

      const safeMerges = allMerges.filter(
        (m) =>
          !lockedIds.has(m.targetNoteId) &&
          Array.isArray(m.sourceNoteIds) &&
          m.sourceNoteIds.length > 0 &&
          m.sourceNoteIds.every((id) => !lockedIds.has(id) && id !== m.targetNoteId)
      );

      return jsonResponse({
        folderMoves: allMoves,
        mergeProposals: safeMerges,
        linkProposals: allLinks.filter((l) => l.noteIdA !== l.noteIdB),
      });
    } catch (err) {
      return errorJsonResponse(err, 'Failed to plan smart organization.');
    }
  }

  if (routePath === 'embed') {
    try {
      const { text } = body;
      if (typeof text !== 'string' || !text.trim()) {
        return jsonResponse({ error: 'Text is required for embedding.' }, 400);
      }

      const { result: res } = await withModelRetryAndFallback({
        models: [PRIMARY_EMBEDDING_MODEL],
        maxAttemptsPerModel: 4,
        baseDelayMs: 650,
        invoke: (model) =>
          callGeminiRest(
            `${model}:embedContent`,
            {
              content: { parts: [{ text: text.slice(0, 8000) }] },
              outputDimensionality: 768,
            },
            apiKey,
            fetchImpl
          ),
      });

      const data = (await res.json()) as {
        embedding?: { values?: number[] };
        embeddings?: Array<{ values?: number[] }>;
      };
      const values = data.embedding?.values || data.embeddings?.[0]?.values;
      if (!values || values.length === 0) {
        return jsonResponse({ error: 'Empty embedding returned from Gemini.', retryable: true }, 502);
      }
      return jsonResponse({ embedding: l2Normalize(values) });
    } catch (err) {
      return errorJsonResponse(err, 'Failed to generate embedding.');
    }
  }

  if (routePath === 'embed-batch') {
    try {
      const { items } = body;
      if (!Array.isArray(items) || items.length === 0) {
        return jsonResponse({ error: 'Array of { id, text } items is required.' }, 400);
      }
      const batch = items.slice(0, 25) as Array<{ id: string; text: string }>;
      const valid = batch.filter(
        (it) => it && typeof it.id === 'string' && typeof it.text === 'string' && it.text.trim()
      );
      if (valid.length === 0) {
        return jsonResponse({ embeddings: [] });
      }

      const { result: res } = await withModelRetryAndFallback({
        models: [PRIMARY_EMBEDDING_MODEL],
        maxAttemptsPerModel: 4,
        baseDelayMs: 700,
        invoke: (model) =>
          callGeminiRest(
            `${model}:batchEmbedContents`,
            {
              requests: valid.map((v) => ({
                model: `models/${model}`,
                content: { parts: [{ text: v.text.slice(0, 8000) }] },
                outputDimensionality: 768,
              })),
            },
            apiKey,
            fetchImpl
          ),
      });

      const data = (await res.json()) as {
        embeddings?: Array<{ values?: number[] }>;
      };
      const vectors = (data.embeddings || []).map((emb, idx) => ({
        id: valid[idx].id,
        embedding: emb.values ? l2Normalize(emb.values) : [],
      }));
      return jsonResponse({ embeddings: vectors.filter((v) => v.embedding.length > 0) });
    } catch (err) {
      return errorJsonResponse(err, 'Batch embedding failed.');
    }
  }

  if (routePath === 'extract-attachment') {
    try {
      const { name, mimeType, base64Data, existingFolders } = body;
      const normalizedMime = typeof mimeType === 'string' ? normalizeMimeType(mimeType) : '';
      if (!normalizedMime || !ALLOWED_OCR_MIMES.has(normalizedMime)) {
        return jsonResponse({ error: 'Unsupported attachment MIME type for text extraction.' }, 400);
      }
      const b64Check = sanitizeBase64Payload(base64Data);
      if (!b64Check.ok) {
        return jsonResponse({ error: b64Check.error }, b64Check.status);
      }

      const folderStr = Array.isArray(existingFolders) ? existingFolders.join(', ') : 'Inbox';
      const parts =
        normalizedMime.startsWith('text/') || normalizedMime === 'application/json'
          ? [
              {
                text: [
                  `Extract key text, facts, caption, and folder suggestion for file "${String(name || 'file')}". Existing folders: [${folderStr}]`,
                  decodeBase64Utf8(b64Check.data).slice(0, 24_000),
                ].join('\n\n'),
              },
            ]
          : [
              {
                inline_data: {
                  mime_type: normalizedMime,
                  data: b64Check.data,
                },
              },
              {
                text: `Extract all readable text (OCR), concise caption, up to 3 tags, and best folder from [${folderStr}] for "${String(name || 'attachment')}".`,
              },
            ];

      const parsed = await callGenerateJson({
        models: textModelChain,
        systemInstruction:
          'You are DropKeep Attachment Indexer. Transcribe readable text faithfully and return JSON.',
        contents: [{ role: 'user', parts }],
        responseSchema: {
          type: 'OBJECT',
          properties: {
            extractedText: { type: 'STRING' },
            caption: { type: 'STRING' },
            suggestedTags: { type: 'ARRAY', items: { type: 'STRING' } },
            suggestedFolder: { type: 'STRING' },
          },
          required: ['extractedText', 'caption', 'suggestedTags', 'suggestedFolder'],
        },
        apiKey,
        fetchImpl,
      });

      return jsonResponse(parsed);
    } catch (err) {
      return errorJsonResponse(err, 'Attachment extraction failed.');
    }
  }

  if (routePath === 'transcribe-audio') {
    try {
      const { name, mimeType, base64Data } = body;
      const normalizedMime = typeof mimeType === 'string' ? normalizeMimeType(mimeType) : '';
      if (!normalizedMime || !ALLOWED_AUDIO_MIMES.has(normalizedMime)) {
        return jsonResponse({ error: 'Unsupported audio MIME type for transcription.' }, 400);
      }
      const b64Check = sanitizeBase64Payload(base64Data);
      if (!b64Check.ok) {
        return jsonResponse({ error: b64Check.error }, b64Check.status);
      }

      const parsed = await callGenerateJson<{
        transcript?: string;
        summary?: string;
        suggestedTags?: string[];
      }>({
        models: ['gemini-3.5-transcribe', ...textModelChain],
        systemInstruction:
          'You are DropKeep Voice Memo Transcriber. Produce a faithful verbatim transcript, a crisp 1-3 bullet summary in markdown, and up to 3 topic tags.',
        contents: [
          {
            role: 'user',
            parts: [
              {
                inline_data: {
                  mime_type: normalizedMime,
                  data: b64Check.data,
                },
              },
              {
                text: `Transcribe the voice memo "${String(name || 'voice-memo')}" verbatim and summarize key points or action items.`,
              },
            ],
          },
        ],
        responseSchema: {
          type: 'OBJECT',
          properties: {
            transcript: { type: 'STRING' },
            summary: { type: 'STRING' },
            suggestedTags: { type: 'ARRAY', items: { type: 'STRING' } },
          },
          required: ['transcript', 'summary', 'suggestedTags'],
        },
        apiKey,
        fetchImpl,
      });

      return jsonResponse({
        transcript: typeof parsed.transcript === 'string' ? parsed.transcript.trim() : '',
        summary: typeof parsed.summary === 'string' ? parsed.summary.trim() : '',
        suggestedTags: Array.isArray(parsed.suggestedTags)
          ? parsed.suggestedTags.map((t) => String(t).trim().toLowerCase()).filter(Boolean).slice(0, 4)
          : [],
      });
    } catch (err) {
      return errorJsonResponse(err, 'Audio transcription failed.');
    }
  }

  // Fallback pass-through /v1beta/models/:modelAction
  const cleanAction = routePath.replace(/^v1beta\/models\//, '').replace(/^models\//, '');
  if (!ALLOWED_PROXY_ENDPOINTS.has(cleanAction)) {
    return jsonResponse({ error: 'Endpoint not permitted by DropKeep proxy allowlist.' }, 403);
  }

  try {
    const [reqModel, reqAction] = cleanAction.split(':');
    const actionChain =
      reqAction === 'generateContent'
        ? getTextModelChain(reqModel).map((m) => `${m}:generateContent`)
        : [cleanAction];

    const { result: upstream } = await withModelRetryAndFallback({
      models: actionChain,
      maxAttemptsPerModel: 3,
      baseDelayMs: 550,
      invoke: (targetAction) => callGeminiRest(targetAction, body, apiKey, fetchImpl),
    });

    const text = await upstream.text();
    return new Response(text, {
      status: upstream.status,
      headers: { 'Content-Type': upstream.headers.get('Content-Type') || 'application/json' },
    });
  } catch (err) {
    return errorJsonResponse(err, 'Upstream Gemini proxy error.');
  }
}
