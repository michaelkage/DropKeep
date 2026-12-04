import type { Attachment, Note, NoteColor } from '../../types/note';
import { normalizeFolderPath } from '../folders';
import { computeTextHash } from '../heuristics';

export interface KeepListItem {
  text?: string;
  isChecked?: boolean;
}

export interface KeepLabel {
  name?: string;
}

export interface KeepAnnotation {
  url?: string;
  title?: string;
}

export interface KeepAttachmentRef {
  filePath?: string;
  mimetype?: string;
}

export interface KeepJsonNote {
  title?: string;
  textContent?: string;
  listContent?: KeepListItem[];
  labels?: KeepLabel[];
  annotations?: KeepAnnotation[];
  attachments?: KeepAttachmentRef[];
  isPinned?: boolean;
  isArchived?: boolean;
  isTrashed?: boolean;
  color?: string;
  createdTimestampUsec?: number;
  userEditedTimestampUsec?: number;
}

export function mapKeepColor(keepColor?: string): NoteColor {
  switch ((keepColor || '').toUpperCase()) {
    case 'YELLOW':
    case 'ORANGE':
    case 'BROWN':
      return 'amber';
    case 'GREEN':
    case 'TEAL':
      return 'emerald';
    case 'BLUE':
    case 'CERULEAN':
      return 'sky';
    case 'PURPLE':
      return 'violet';
    case 'PINK':
    case 'RED':
      return 'rose';
    case 'GRAY':
      return 'slate';
    default:
      return 'default';
  }
}

export function buildContentFromKeep(raw: KeepJsonNote): string {
  const parts: string[] = [];

  if (raw.textContent && raw.textContent.trim()) {
    parts.push(raw.textContent.trim());
  }

  if (Array.isArray(raw.listContent) && raw.listContent.length > 0) {
    const checklist = raw.listContent
      .filter((item) => typeof item.text === 'string' && item.text.trim().length > 0)
      .map((item) => `${item.isChecked ? '- [x]' : '- [ ]'} ${item.text!.trim()}`)
      .join('\n');
    if (checklist) parts.push(checklist);
  }

  const combinedSoFar = parts.join('\n\n');
  if (Array.isArray(raw.annotations) && raw.annotations.length > 0) {
    const extraLinks = raw.annotations
      .filter((a) => a.url && !combinedSoFar.includes(a.url))
      .map((a) => (a.title ? `- [${a.title}](${a.url})` : `- ${a.url}`));
    if (extraLinks.length > 0) {
      parts.push(extraLinks.join('\n'));
    }
  }

  return parts.join('\n\n').trim();
}

export async function parseKeepJsonNote(params: {
  jsonText: string;
  existingHashes: Set<string>;
  resolveAttachment?: (
    att: KeepAttachmentRef,
    createdMs: number
  ) => Promise<Attachment | null>;
}): Promise<{
  note: Note | null;
  folder?: string;
  skippedDuplicate?: boolean;
  skippedTrashed?: boolean;
  attachmentsCount?: number;
}> {
  const { jsonText, existingHashes, resolveAttachment } = params;
  let raw: KeepJsonNote;
  try {
    raw = JSON.parse(jsonText) as KeepJsonNote;
  } catch {
    return { note: null };
  }

  if (raw.isTrashed) {
    return { note: null, skippedTrashed: true };
  }

  const title = (raw.title || '').trim();
  const content = buildContentFromKeep(raw);
  const createdMs = raw.createdTimestampUsec
    ? Math.round(raw.createdTimestampUsec / 1000)
    : Date.now();
  const updatedMs = raw.userEditedTimestampUsec
    ? Math.round(raw.userEditedTimestampUsec / 1000)
    : createdMs;

  const labels = Array.isArray(raw.labels)
    ? raw.labels.map((l) => (l.name || '').trim()).filter(Boolean)
    : [];
  const tags = labels.map((l) => l.toLowerCase().replace(/\s+/g, '-'));
  const folder = normalizeFolderPath(labels[0] || 'Keep Import');

  const hashSeed = `${title}|${content}|${createdMs}|${labels.join(',')}`;
  const takeoutSourceHash = await computeTextHash(hashSeed);
  if (existingHashes.has(takeoutSourceHash)) {
    return { note: null, skippedDuplicate: true };
  }
  existingHashes.add(takeoutSourceHash);

  const attachments: Attachment[] = [];
  if (resolveAttachment && Array.isArray(raw.attachments)) {
    for (const attRef of raw.attachments) {
      const resolved = await resolveAttachment(attRef, createdMs);
      if (resolved) attachments.push(resolved);
    }
  }

  if (!title && !content && attachments.length === 0) {
    return { note: null };
  }

  return {
    note: {
      id: `note-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      title,
      content,
      folder,
      tags,
      color: mapKeepColor(raw.color),
      isPinned: Boolean(raw.isPinned),
      isArchived: Boolean(raw.isArchived),
      isLocked: false,
      attachments,
      relatedNoteIds: [],
      history: [],
      takeoutSourceHash,
      createdAt: createdMs,
      updatedAt: updatedMs,
      deletedAt: null,
    },
    folder,
    attachmentsCount: attachments.length,
  };
}
