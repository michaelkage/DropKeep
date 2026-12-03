import type { FormatNoteResult, Note, SmartOrganizePlan } from '../types/note';
import { computeTextHash } from './heuristics';

function buildHeaders(proxyPin?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (proxyPin && proxyPin.trim()) {
    headers['X-DropKeep-Pin'] = proxyPin.trim();
  }
  return headers;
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

export async function formatLivingNote(params: {
  note: Note;
  existingFolders: string[];
  proxyPin?: string;
}): Promise<FormatNoteResult> {
  const { note, existingFolders, proxyPin } = params;

  // Hard architectural guardrail: never run AI formatting on locked sacred notes
  if (note.isLocked) {
    throw new Error('Cannot run AI formatting on an Exact Text Locked note.');
  }

  const res = await fetch('/api/gemini/format', {
    method: 'POST',
    headers: buildHeaders(proxyPin),
    body: JSON.stringify({
      title: note.title,
      content: note.content,
      folder: note.folder,
      tags: note.tags,
      isLocked: note.isLocked,
      existingFolders,
    }),
  });

  if (!res.ok) {
    const errBody = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(errBody.error || `Formatting failed (${res.status}).`);
  }

  return (await res.json()) as FormatNoteResult;
}

export async function planSmartOrganization(params: {
  notes: Note[];
  folders: string[];
  proxyPin?: string;
}): Promise<SmartOrganizePlan> {
  const { notes, folders, proxyPin } = params;
  const activeNotes = notes.filter((n) => !n.deletedAt && !n.isArchived);

  if (activeNotes.length === 0) {
    return { folderMoves: [], mergeProposals: [], linkProposals: [] };
  }

  const lockedIds = new Set(activeNotes.filter((n) => n.isLocked).map((n) => n.id));
  const noteMap = new Map(activeNotes.map((n) => [n.id, n]));

  const res = await fetch('/api/gemini/organize', {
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
  });

  if (!res.ok) {
    const errBody = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(errBody.error || `Smart Organize failed (${res.status}).`);
  }

  const raw = (await res.json()) as {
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
  };

  // Hard architectural guardrail: exclude locked notes from merge proposals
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
  const res = await fetch('/api/gemini/classify-folder', {
    method: 'POST',
    headers: buildHeaders(proxyPin),
    body: JSON.stringify({
      title,
      content,
      tags,
      existingFolders,
    }),
  });

  if (!res.ok) {
    const errBody = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(errBody.error || `Folder classification failed (${res.status}).`);
  }

  return (await res.json()) as ClassifyFolderResult;
}

export async function generateEmbedding(text: string, proxyPin?: string): Promise<number[]> {
  const res = await fetch('/api/gemini/embed', {
    method: 'POST',
    headers: buildHeaders(proxyPin),
    body: JSON.stringify({ text }),
  });

  if (!res.ok) {
    const errBody = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(errBody.error || `Embedding failed (${res.status}).`);
  }

  const data = (await res.json()) as { embedding: number[] };
  return l2Normalize(data.embedding);
}

export async function backfillEmbeddings(params: {
  notes: Note[];
  proxyPin?: string;
  onNoteEmbedded: (noteId: string, embedding: number[], hash: string) => void;
  onProgress?: (done: number, total: number) => void;
  signal?: AbortSignal;
}): Promise<number> {
  const { notes, proxyPin, onNoteEmbedded, onProgress, signal } = params;
  const active = notes.filter((n) => !n.deletedAt && (n.title.trim() || n.content.trim()));

  const pending: Array<{ note: Note; text: string; hash: string }> = [];
  for (const note of active) {
    const text = `${note.title}\n${note.content}`.trim();
    if (text.length < 10) continue;
    const hash = await computeTextHash(text);
    if (!note.embedding || note.embedding.length === 0 || note.embeddingTextHash !== hash) {
      pending.push({ note, text, hash });
    }
  }

  let completed = 0;
  onProgress?.(0, pending.length);

  for (const item of pending) {
    if (signal?.aborted) break;
    try {
      const vec = await generateEmbedding(item.text, proxyPin);
      onNoteEmbedded(item.note.id, vec, item.hash);
      completed += 1;
      onProgress?.(completed, pending.length);
    } catch (err) {
      console.warn('Backfill embedding skipped for note:', item.note.id, err);
    }
    // Throttled pacing between requests
    await new Promise((r) => setTimeout(r, 280));
  }

  return completed;
}
