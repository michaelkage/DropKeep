import type {
  AttachmentExtractionResult,
  AutoCleanProposal,
  FormatNoteResult,
  Note,
  SmartOrganizePlan,
} from '../types/note';
import {
  normalizeClarificationQuestions,
  normalizeSuggestedAdditions,
} from './aiCleanHelpers';
import { normalizeFolderPath } from './folders';
import { computeTextHash } from './heuristics';
import { parseGeminiError, parseRetryAfterSeconds } from './geminiResilience';
import { saveBackfillCheckpoint } from './storage';
import { apiUrl, isGitHubPagesWithoutApi } from './apiBase';

export class GeminiClientError extends Error {
  status: number;
  code: string;
  retryable: boolean;
  retryAfterSec?: number;

  constructor(
    message: string,
    options: { status?: number; code?: string; retryable?: boolean; retryAfterSec?: number } = {}
  ) {
    super(message);
    this.name = 'GeminiClientError';
    this.status = options.status ?? 500;
    this.code = options.code ?? 'AI_ERROR';
    this.retryable = Boolean(options.retryable);
    this.retryAfterSec = options.retryAfterSec;
  }
}

export function formatAiErrorForUser(err: unknown, fallback = 'AI request failed.'): string {
  if (err instanceof GeminiClientError) {
    return err.message;
  }
  const parsed = parseGeminiError(err);
  return parsed.userMessage || fallback;
}

export function isRetryableAiError(err: unknown): boolean {
  if (err instanceof GeminiClientError) return err.retryable;
  return parseGeminiError(err).retryable;
}

function buildHeaders(proxyPin?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-Requested-With': 'DropKeep',
  };
  if (proxyPin && proxyPin.trim()) {
    headers['X-DropKeep-Pin'] = proxyPin.trim();
  }
  return headers;
}

async function toClientError(res: Response, fallbackMsg: string): Promise<GeminiClientError> {
  const rawText = await res.text().catch(() => '');
  let bodyMsg = rawText;
  let bodyCode: string | undefined;
  let retryable: boolean | undefined;
  let retryAfterSec = parseRetryAfterSeconds(res.headers.get('Retry-After'));

  try {
    const parsedJson = JSON.parse(rawText) as {
      error?: string | { message?: string; code?: number; status?: string };
      status?: string;
      retryable?: boolean;
      retryAfterSec?: number;
    };
    if (typeof parsedJson.error === 'string') {
      bodyMsg = parsedJson.error;
    } else if (parsedJson.error && typeof parsedJson.error.message === 'string') {
      bodyMsg = parsedJson.error.message;
    }
    if (typeof parsedJson.status === 'string') bodyCode = parsedJson.status;
    if (typeof parsedJson.retryable === 'boolean') retryable = parsedJson.retryable;
    if (typeof parsedJson.retryAfterSec === 'number') retryAfterSec = parsedJson.retryAfterSec;
  } catch {
    // Keep rawText
  }

  const parsed = parseGeminiError(bodyMsg || fallbackMsg, res.status);
  return new GeminiClientError(parsed.userMessage || fallbackMsg, {
    status: res.status || parsed.httpStatus,
    code: bodyCode || parsed.grpcStatus,
    retryable: retryable ?? parsed.retryable,
    retryAfterSec: retryAfterSec ?? parsed.retryAfterSec,
  });
}

async function fetchAiJson<T>(
  url: string,
  init: RequestInit,
  options: { maxRetries?: number; baseDelayMs?: number; fallbackMsg: string; signal?: AbortSignal }
): Promise<T> {
  const { maxRetries = 2, baseDelayMs = 850, fallbackMsg, signal } = options;

  if (isGitHubPagesWithoutApi()) {
    throw new GeminiClientError(
      'AI features need a separately hosted DropKeep API. Local notes, offline storage and Google Drive sync remain available on GitHub Pages.',
      { status: 503, code: 'API_NOT_CONFIGURED', retryable: false }
    );
  }

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (signal?.aborted) {
      throw new GeminiClientError('Request cancelled.', { status: 499, code: 'ABORTED', retryable: false });
    }

    try {
      const res = await fetch(url, { ...init, signal, credentials: 'include' });
      if (res.ok) {
        return (await res.json()) as T;
      }

      const clientErr = await toClientError(res, fallbackMsg);
      if (!clientErr.retryable || attempt === maxRetries) {
        throw clientErr;
      }

      const jitter = Math.floor(Math.random() * 250);
      const retryMs = Math.min(
        4000,
        Math.max(baseDelayMs * Math.pow(2, attempt) + jitter, (clientErr.retryAfterSec || 0) * 1000)
      );
      await new Promise((r) => setTimeout(r, retryMs));
    } catch (err) {
      if (err instanceof GeminiClientError) {
        if (!err.retryable || attempt === maxRetries) throw err;
      } else if (signal?.aborted) {
        throw new GeminiClientError('Request cancelled.', { status: 499, code: 'ABORTED', retryable: false });
      } else if (attempt === maxRetries) {
        const parsed = parseGeminiError(err);
        throw new GeminiClientError(parsed.userMessage || fallbackMsg, {
          status: parsed.httpStatus,
          code: parsed.grpcStatus,
          retryable: parsed.retryable,
          retryAfterSec: parsed.retryAfterSec,
        });
      }

      const jitter = Math.floor(Math.random() * 250);
      await new Promise((r) => setTimeout(r, baseDelayMs * Math.pow(2, attempt) + jitter));
    }
  }

  throw new GeminiClientError(fallbackMsg, { status: 503, code: 'UNAVAILABLE', retryable: true });
}

export function l2Normalize(vec: number[]): number[] {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) {
    sumSq += vec[i] * vec[i];
  }
  const norm = Math.sqrt(sumSq);
  if (norm === 0) return vec;
  return vec.map((v) => v / norm);
}

export async function establishPinSession(pin: string): Promise<boolean> {
  const res = await fetch(apiUrl('/api/auth/session'), {
    method: 'POST',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      'X-Requested-With': 'DropKeep',
    },
    body: JSON.stringify({ pin }),
  });
  return res.ok;
}

export async function clearPinSession(): Promise<void> {
  await fetch(apiUrl('/api/auth/session'), {
    method: 'DELETE',
    credentials: 'include',
    headers: { 'X-Requested-With': 'DropKeep' },
  }).catch(() => undefined);
}

export async function formatLivingNote(params: {
  note: Note;
  existingFolders: string[];
  proxyPin?: string;
  userGuidance?: string;
  attachmentContext?: string;
}): Promise<FormatNoteResult> {
  const { note, existingFolders, proxyPin, userGuidance, attachmentContext } = params;

  if (note.isLocked) {
    throw new GeminiClientError('Cannot run AI formatting on an Exact Text Locked note.', {
      status: 400,
      code: 'LOCKED_NOTE_GUARDRAIL',
      retryable: false,
    });
  }

  const derivedAttachmentContext =
    attachmentContext ??
    ((note.attachments || [])
      .map((a) => {
        const extra = [a.caption, a.extractedText].filter(Boolean).join(' — ');
        return extra ? `[${a.name}]: ${extra}` : '';
      })
      .filter(Boolean)
      .join('\n') ||
      undefined);

  const raw = await fetchAiJson<FormatNoteResult>(
    apiUrl('/api/gemini/format'),
    {
      method: 'POST',
      headers: buildHeaders(proxyPin),
      body: JSON.stringify({
        title: note.title,
        content: note.content,
        folder: note.folder,
        tags: note.tags,
        isLocked: note.isLocked,
        existingFolders,
        userGuidance,
        attachmentContext: derivedAttachmentContext,
      }),
    },
    { maxRetries: 2, baseDelayMs: 900, fallbackMsg: 'AI formatting failed.' }
  );

  return {
    title: typeof raw.title === 'string' ? raw.title : note.title,
    formattedContent:
      typeof raw.formattedContent === 'string' ? raw.formattedContent : note.content,
    suggestedFolder: normalizeFolderPath(raw.suggestedFolder || note.folder || 'Inbox'),
    suggestedTags: Array.isArray(raw.suggestedTags)
      ? Array.from(
          new Set(raw.suggestedTags.map((t) => String(t).trim().toLowerCase()).filter(Boolean))
        )
      : [],
    summary: typeof raw.summary === 'string' ? raw.summary : '',
    clarificationQuestions: normalizeClarificationQuestions(raw.clarificationQuestions),
    suggestedAdditions: normalizeSuggestedAdditions(raw.suggestedAdditions),
  };
}

export async function cleanNotesWorkspaceChunked(params: {
  notes: Note[];
  existingFolders: string[];
  proxyPin?: string;
  userGuidance?: string;
  signal?: AbortSignal;
  onProgress?: (done: number, total: number, batchIndex: number, batchCount: number) => void;
}): Promise<AutoCleanProposal[]> {
  const { notes, existingFolders, proxyPin, userGuidance, signal, onProgress } = params;
  const eligible = notes.filter(
    (n) => !n.deletedAt && !n.isLocked && !n.isEncrypted && (n.title.trim() || n.content.trim())
  );

  if (eligible.length === 0) {
    onProgress?.(0, 0, 0, 0);
    return [];
  }

  const noteMap = new Map(eligible.map((n) => [n.id, n]));
  const CHUNK_SIZE = 5;
  const chunks: Note[][] = [];
  for (let i = 0; i < eligible.length; i += CHUNK_SIZE) {
    chunks.push(eligible.slice(i, i + CHUNK_SIZE));
  }

  const proposals: AutoCleanProposal[] = [];
  let done = 0;
  onProgress?.(0, eligible.length, 0, chunks.length);

  for (let bIdx = 0; bIdx < chunks.length; bIdx++) {
    if (signal?.aborted) {
      throw new GeminiClientError('Auto-clean cancelled.', {
        status: 499,
        code: 'ABORTED',
        retryable: false,
      });
    }

    const chunk = chunks[bIdx];
    const data = await fetchAiJson<{
      items?: Array<{
        noteId: string;
        cleanedTitle?: string;
        cleanedContent?: string;
        suggestedFolder?: string;
        suggestedTags?: string[];
        summary?: string;
        clarificationQuestions?: unknown;
        suggestedAdditions?: unknown;
      }>;
    }>(
      apiUrl('/api/gemini/clean-all'),
      {
        method: 'POST',
        headers: buildHeaders(proxyPin),
        body: JSON.stringify({
          notes: chunk.map((n) => ({
            id: n.id,
            title: n.title,
            content: n.content,
            folder: n.folder,
            tags: n.tags,
            isLocked: false,
            isEncrypted: false,
          })),
          existingFolders,
          userGuidance,
        }),
      },
      {
        maxRetries: 2,
        baseDelayMs: 950,
        fallbackMsg: 'Auto-structure & clean failed.',
        signal,
      }
    );

    for (const item of data.items || []) {
      const orig = noteMap.get(item.noteId);
      if (!orig) continue;
      proposals.push({
        noteId: orig.id,
        originalTitle: orig.title,
        originalContent: orig.content,
        originalFolder: orig.folder || 'Inbox',
        originalTags: orig.tags || [],
        cleanedTitle:
          typeof item.cleanedTitle === 'string' && item.cleanedTitle.trim()
            ? item.cleanedTitle.trim()
            : orig.title,
        cleanedContent:
          typeof item.cleanedContent === 'string' && item.cleanedContent.trim()
            ? item.cleanedContent
            : orig.content,
        suggestedFolder: normalizeFolderPath(item.suggestedFolder || orig.folder || 'Inbox'),
        suggestedTags: Array.isArray(item.suggestedTags)
          ? Array.from(
              new Set([
                ...(orig.tags || []).map((t) => t.toLowerCase()),
                ...item.suggestedTags.map((t) => String(t).trim().toLowerCase()).filter(Boolean),
              ])
            )
          : orig.tags || [],
        summary: typeof item.summary === 'string' ? item.summary : '',
        clarificationQuestions: normalizeClarificationQuestions(item.clarificationQuestions),
        suggestedAdditions: normalizeSuggestedAdditions(item.suggestedAdditions),
      });
    }

    done += chunk.length;
    onProgress?.(Math.min(done, eligible.length), eligible.length, bIdx + 1, chunks.length);
  }

  return proposals;
}

export async function planSmartOrganization(params: {
  notes: Note[];
  folders: string[];
  proxyPin?: string;
}): Promise<SmartOrganizePlan> {
  const { notes, folders, proxyPin } = params;
  const activeNotes = notes.filter((n) => !n.deletedAt && !n.isArchived && !n.isEncrypted);

  if (activeNotes.length === 0) {
    return { folderMoves: [], mergeProposals: [], linkProposals: [] };
  }

  const lockedIds = new Set(activeNotes.filter((n) => n.isLocked).map((n) => n.id));
  const noteMap = new Map(activeNotes.map((n) => [n.id, n]));

  const raw = await fetchAiJson<{
    folderMoves?: Array<{
      noteId: string;
      suggestedFolder: string;
      suggestedTags: string[];
      reason: string;
    }>;
    mergeProposals?: Array<{
      targetNoteId: string;
      sourceNoteIds: string[];
      mergedTitle: string;
      mergedContent: string;
      reason: string;
    }>;
    linkProposals?: Array<{
      noteIdA: string;
      noteIdB: string;
      reason: string;
    }>;
  }>(
    apiUrl('/api/gemini/organize'),
    {
      method: 'POST',
      headers: buildHeaders(proxyPin),
      body: JSON.stringify({
        notes: activeNotes.map((n) => ({
          id: n.id,
          title: n.title,
          content: n.content,
          folder: n.folder,
          tags: n.tags,
          isLocked: n.isLocked,
        })),
        folders,
      }),
    },
    { maxRetries: 2, baseDelayMs: 1000, fallbackMsg: 'Smart Organize failed.' }
  );

  const mergeProposals = (raw.mergeProposals || []).filter(
    (m) =>
      noteMap.has(m.targetNoteId) &&
      !lockedIds.has(m.targetNoteId) &&
      Array.isArray(m.sourceNoteIds) &&
      m.sourceNoteIds.length > 0 &&
      m.sourceNoteIds.every((id) => noteMap.has(id) && !lockedIds.has(id) && id !== m.targetNoteId)
  );

  const folderMoves = (raw.folderMoves || [])
    .filter((f) => noteMap.has(f.noteId))
    .map((f) => ({
      ...f,
      isLocked: lockedIds.has(f.noteId),
    }));

  const linkProposals = (raw.linkProposals || []).filter(
    (l) => noteMap.has(l.noteIdA) && noteMap.has(l.noteIdB) && l.noteIdA !== l.noteIdB
  );

  return { folderMoves, mergeProposals, linkProposals };
}

export interface ClassifyFolderResult {
  suggestedFolder: string;
  suggestedTags: string[];
  suggestedTitle: string;
  reason: string;
}

export async function classifyNoteFolder(params: {
  title: string;
  content: string;
  tags: string[];
  existingFolders: string[];
  proxyPin?: string;
}): Promise<ClassifyFolderResult> {
  const { title, content, tags, existingFolders, proxyPin } = params;
  return fetchAiJson<ClassifyFolderResult>(
    apiUrl('/api/gemini/classify-folder'),
    {
      method: 'POST',
      headers: buildHeaders(proxyPin),
      body: JSON.stringify({
        title,
        content,
        tags,
        existingFolders,
      }),
    },
    { maxRetries: 2, baseDelayMs: 800, fallbackMsg: 'Folder classification failed.' }
  );
}

export async function extractAttachmentContent(params: {
  file: Blob;
  name: string;
  mimeType: string;
  existingFolders: string[];
  proxyPin?: string;
}): Promise<AttachmentExtractionResult | null> {
  const { file, name, mimeType, existingFolders, proxyPin } = params;
  if (file.size > 8 * 1024 * 1024) return null;

  const supported =
    mimeType.startsWith('image/') ||
    mimeType === 'application/pdf' ||
    mimeType.startsWith('text/') ||
    mimeType === 'application/json';
  if (!supported) return null;

  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let bin = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  const base64Data = btoa(bin);

  try {
    return await fetchAiJson<AttachmentExtractionResult>(
      apiUrl('/api/gemini/extract-attachment'),
      {
        method: 'POST',
        headers: buildHeaders(proxyPin),
        body: JSON.stringify({
          name,
          mimeType,
          base64Data,
          existingFolders,
        }),
      },
      { maxRetries: 2, baseDelayMs: 900, fallbackMsg: 'Attachment extraction failed.' }
    );
  } catch {
    return null;
  }
}

export interface AudioTranscriptionResult {
  transcript: string;
  summary: string;
  suggestedTags: string[];
}

export async function transcribeAudioMemo(params: {
  file: Blob;
  name: string;
  mimeType: string;
  proxyPin?: string;
}): Promise<AudioTranscriptionResult> {
  const { file, name, mimeType, proxyPin } = params;
  if (file.size > 8 * 1024 * 1024) {
    throw new GeminiClientError('Voice recording exceeds 8MB transcription limit.', {
      status: 413,
      code: 'PAYLOAD_TOO_LARGE',
      retryable: false,
    });
  }

  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let bin = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  const base64Data = btoa(bin);

  return fetchAiJson<AudioTranscriptionResult>(
    apiUrl('/api/gemini/transcribe-audio'),
    {
      method: 'POST',
      headers: buildHeaders(proxyPin),
      body: JSON.stringify({
        name,
        mimeType,
        base64Data,
      }),
    },
    { maxRetries: 2, baseDelayMs: 900, fallbackMsg: 'Audio transcription failed.' }
  );
}

export async function generateEmbedding(
  text: string,
  proxyPin?: string,
  signal?: AbortSignal
): Promise<number[]> {
  const data = await fetchAiJson<{ embedding: number[] }>(
    apiUrl('/api/gemini/embed'),
    {
      method: 'POST',
      headers: buildHeaders(proxyPin),
      body: JSON.stringify({ text }),
    },
    { maxRetries: 1, baseDelayMs: 650, fallbackMsg: 'Embedding generation failed.', signal }
  );
  return l2Normalize(data.embedding);
}

export async function generateEmbeddingsBatch(
  items: Array<{ id: string; text: string }>,
  proxyPin?: string,
  signal?: AbortSignal
): Promise<Array<{ id: string; embedding: number[] }>> {
  const data = await fetchAiJson<{
    embeddings: Array<{ id: string; embedding: number[] }>;
  }>(
    apiUrl('/api/gemini/embed-batch'),
    {
      method: 'POST',
      headers: buildHeaders(proxyPin),
      body: JSON.stringify({ items }),
    },
    { maxRetries: 2, baseDelayMs: 950, fallbackMsg: 'Batch embedding failed.', signal }
  );
  return (data.embeddings || []).map((e) => ({
    id: e.id,
    embedding: l2Normalize(e.embedding),
  }));
}

export async function backfillEmbeddings(params: {
  notes: Note[];
  proxyPin?: string;
  onNoteEmbedded: (noteId: string, embedding: number[], hash: string) => void;
  onProgress?: (done: number, total: number) => void;
  signal?: AbortSignal;
}): Promise<number> {
  const { notes, proxyPin, onNoteEmbedded, onProgress, signal } = params;
  const active = notes.filter(
    (n) => !n.deletedAt && !n.isEncrypted && (n.title.trim() || n.content.trim())
  );

  const pending: Array<{ note: Note; text: string; hash: string }> = [];
  for (const note of active) {
    const attachmentExtra = (note.attachments || [])
      .map((a) => `${a.caption || ''} ${a.extractedText || ''}`.trim())
      .filter(Boolean)
      .join('\n');
    const text = `${note.title}\n${note.content}\n${attachmentExtra}`.trim();
    if (text.length < 10) continue;
    const hash = await computeTextHash(text);
    if (!note.embedding || note.embedding.length === 0 || note.embeddingTextHash !== hash) {
      pending.push({ note, text, hash });
    }
  }

  let completed = 0;
  onProgress?.(0, pending.length);
  if (pending.length === 0) {
    await saveBackfillCheckpoint(null).catch(() => undefined);
    return 0;
  }

  const BATCH_SIZE = 12;
  for (let i = 0; i < pending.length; i += BATCH_SIZE) {
    if (signal?.aborted) break;
    const batch = pending.slice(i, i + BATCH_SIZE);
    const hashById = new Map(batch.map((b) => [b.note.id, b.hash]));

    try {
      const results = await generateEmbeddingsBatch(
        batch.map((b) => ({ id: b.note.id, text: b.text })),
        proxyPin,
        signal
      );
      for (const r of results) {
        onNoteEmbedded(r.id, r.embedding, hashById.get(r.id) || '');
        completed += 1;
      }
      onProgress?.(completed, pending.length);
      await saveBackfillCheckpoint({
        done: completed,
        total: pending.length,
        lastNoteId: batch[batch.length - 1].note.id,
        updatedAt: Date.now(),
      }).catch(() => undefined);
    } catch (err) {
      if (signal?.aborted) break;
      // Back off on 503/429 before attempting per-item fallback
      if (isRetryableAiError(err)) {
        await new Promise((r) => setTimeout(r, 1500));
      }
      for (const item of batch) {
        if (signal?.aborted) break;
        try {
          const vec = await generateEmbedding(item.text, proxyPin, signal);
          onNoteEmbedded(item.note.id, vec, item.hash);
          completed += 1;
          onProgress?.(completed, pending.length);
        } catch {
          // Skip transient failure without corrupting remaining notes
        }
        await new Promise((r) => setTimeout(r, 250));
      }
    }

    await new Promise((r) => setTimeout(r, 250));
  }

  if (completed >= pending.length) {
    await saveBackfillCheckpoint(null).catch(() => undefined);
  }
  return completed;
}
