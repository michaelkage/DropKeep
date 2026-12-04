import type {
  Attachment,
  EncryptedPayload,
  FolderItem,
  Note,
  NoteColor,
  NoteRecurrence,
  NoteVersion,
  QuarantinedRecord,
  VersionReason,
} from '../types/note';
import { normalizeFolderPath } from './folders';

export const CURRENT_WORKSPACE_SCHEMA_VERSION = 2;

const VALID_COLORS = new Set<NoteColor>([
  'default',
  'amber',
  'emerald',
  'sky',
  'violet',
  'rose',
  'slate',
]);

const VALID_RECURRENCE = new Set<NoteRecurrence>([
  'none',
  'daily',
  'weekdays',
  'weekly',
  'monthly',
]);

const VALID_REASONS = new Set<VersionReason>([
  'manual',
  'merge',
  'ai-format',
  'ai-clean',
  'smart-organize',
  'restore',
]);

function safePreview(raw: unknown): string {
  try {
    return JSON.stringify(raw).slice(0, 240);
  } catch {
    return String(raw).slice(0, 240);
  }
}

function sanitizeEncryptedPayload(raw: unknown): EncryptedPayload | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  if (
    typeof r.iv === 'string' &&
    r.iv.length > 0 &&
    typeof r.salt === 'string' &&
    r.salt.length > 0 &&
    typeof r.ciphertext === 'string' &&
    r.ciphertext.length > 0
  ) {
    return {
      version: 1,
      iv: r.iv,
      salt: r.salt,
      ciphertext: r.ciphertext,
    };
  }
  return undefined;
}

function sanitizeAttachment(raw: unknown): Attachment | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === 'string' && r.id.trim() ? r.id.trim() : '';
  const name = typeof r.name === 'string' && r.name.trim() ? r.name.trim() : '';
  if (!id && !name) return null;
  return {
    id: id || `att-repaired-${Math.random().toString(36).slice(2, 8)}`,
    name: name || 'attachment',
    mimeType:
      typeof r.mimeType === 'string' && r.mimeType.trim()
        ? r.mimeType
        : 'application/octet-stream',
    size: typeof r.size === 'number' && Number.isFinite(r.size) && r.size >= 0 ? r.size : 0,
    localBlobKey: typeof r.localBlobKey === 'string' ? r.localBlobKey : undefined,
    driveFileId: typeof r.driveFileId === 'string' ? r.driveFileId : undefined,
    extractedText: typeof r.extractedText === 'string' ? r.extractedText : undefined,
    caption: typeof r.caption === 'string' ? r.caption : undefined,
    isEncrypted: Boolean(r.isEncrypted),
    createdAt:
      typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) ? r.createdAt : Date.now(),
  };
}

function sanitizeVersion(raw: unknown): NoteVersion | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.content !== 'string' && typeof r.title !== 'string') return null;
  const reason: VersionReason = VALID_REASONS.has(r.reason as VersionReason)
    ? (r.reason as VersionReason)
    : 'manual';
  return {
    id:
      typeof r.id === 'string' && r.id.trim()
        ? r.id.trim()
        : `ver-repaired-${Math.random().toString(36).slice(2, 8)}`,
    title: typeof r.title === 'string' ? r.title : '',
    content: typeof r.content === 'string' ? r.content : '',
    timestamp:
      typeof r.timestamp === 'number' && Number.isFinite(r.timestamp) ? r.timestamp : Date.now(),
    reason,
  };
}

export function validateAndSanitizeNote(
  raw: unknown,
  now = Date.now()
): { ok: true; note: Note; repaired: boolean } | { ok: false; reason: string; rawPreview: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      ok: false,
      reason: 'Note entry is not an object.',
      rawPreview: safePreview(raw),
    };
  }

  const r = raw as Record<string, unknown>;
  const id = typeof r.id === 'string' ? r.id.trim() : '';
  if (!id) {
    return {
      ok: false,
      reason: 'Note entry is missing a valid string id.',
      rawPreview: safePreview(raw),
    };
  }

  let repaired = false;
  const title = typeof r.title === 'string' ? r.title : ((repaired = true), '');
  const content = typeof r.content === 'string' ? r.content : ((repaired = true), '');

  const rawFolder = typeof r.folder === 'string' ? r.folder : 'Inbox';
  const folder = normalizeFolderPath(rawFolder || 'Inbox');
  if (rawFolder !== folder) repaired = true;

  const tags = Array.isArray(r.tags)
    ? Array.from(
        new Set(
          r.tags
            .filter((t): t is string => typeof t === 'string')
            .map((t) => t.trim().toLowerCase())
            .filter(Boolean)
        )
      )
    : ((repaired = true), []);

  const color: NoteColor = VALID_COLORS.has(r.color as NoteColor)
    ? (r.color as NoteColor)
    : 'default';
  if (r.color !== color) repaired = true;

  const createdAt =
    typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) ? r.createdAt : now;
  const rawUpdatedAt =
    typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) ? r.updatedAt : createdAt;
  const updatedAt = Math.max(createdAt, rawUpdatedAt);
  if (typeof r.createdAt !== 'number' || typeof r.updatedAt !== 'number') repaired = true;

  const attachments = Array.isArray(r.attachments)
    ? r.attachments.map(sanitizeAttachment).filter((a): a is Attachment => Boolean(a))
    : ((repaired = true), []);

  const relatedNoteIds = Array.isArray(r.relatedNoteIds)
    ? Array.from(
        new Set(r.relatedNoteIds.filter((x): x is string => typeof x === 'string' && x !== id))
      )
    : ((repaired = true), []);

  const history = Array.isArray(r.history)
    ? r.history.map(sanitizeVersion).filter((v): v is NoteVersion => Boolean(v)).slice(0, 40)
    : ((repaired = true), []);

  const encryptedPayload = sanitizeEncryptedPayload(r.encryptedPayload);
  const isEncrypted = Boolean(r.isEncrypted && encryptedPayload);

  const dueAt =
    typeof r.dueAt === 'number' && Number.isFinite(r.dueAt) ? r.dueAt : null;

  const recurrence: NoteRecurrence | undefined = VALID_RECURRENCE.has(
    r.recurrence as NoteRecurrence
  )
    ? (r.recurrence as NoteRecurrence)
    : undefined;

  const deletedAt =
    typeof r.deletedAt === 'number' && Number.isFinite(r.deletedAt) ? r.deletedAt : null;

  const note: Note = {
    id,
    title,
    content,
    folder,
    tags,
    color,
    isPinned: Boolean(r.isPinned),
    isArchived: Boolean(r.isArchived),
    isLocked: Boolean(r.isLocked || isEncrypted),
    isEncrypted,
    isLocalOnly: Boolean(r.isLocalOnly),
    ...(typeof r.background === 'string' && /^(#[0-9a-f]{3,8}|[a-z][a-z0-9-]{0,31})$/i.test(r.background)
      ? { background: r.background }
      : {}),
    ...(typeof r.templateId === 'string' ? { templateId: r.templateId.slice(0, 160) } : {}),
    ...(r.reminderLocation && typeof r.reminderLocation === 'object' &&
      Number.isFinite((r.reminderLocation as Record<string, unknown>).latitude) &&
      Number.isFinite((r.reminderLocation as Record<string, unknown>).longitude) &&
      Number.isFinite((r.reminderLocation as Record<string, unknown>).radiusMeters)
      ? { reminderLocation: {
          latitude: Math.max(-90, Math.min(90, Number((r.reminderLocation as Record<string, unknown>).latitude))),
          longitude: Math.max(-180, Math.min(180, Number((r.reminderLocation as Record<string, unknown>).longitude))),
          radiusMeters: Math.max(50, Math.min(10000, Number((r.reminderLocation as Record<string, unknown>).radiusMeters))),
          ...(typeof (r.reminderLocation as Record<string, unknown>).label === 'string'
            ? { label: String((r.reminderLocation as Record<string, unknown>).label).slice(0, 120) }
            : {}),
        } }
      : {}),
    ...(typeof r.locationRemindedAt === 'number' && Number.isFinite(r.locationRemindedAt)
      ? { locationRemindedAt: r.locationRemindedAt }
      : {}),
    ...(Array.isArray(r.transcriptSegments)
      ? { transcriptSegments: r.transcriptSegments.slice(0, 5000).flatMap((segment, index) => {
          if (!segment || typeof segment !== 'object') return [];
          const item = segment as Record<string, unknown>;
          if (typeof item.text !== 'string' || !Number.isFinite(item.startMs) || !Number.isFinite(item.endMs)) return [];
          const startMs = Math.max(0, Number(item.startMs));
          const endMs = Math.max(startMs, Number(item.endMs));
          return [{ id: typeof item.id === 'string' ? item.id.slice(0, 120) : `segment-${index}`, startMs, endMs, text: item.text.slice(0, 4000) }];
        }) }
      : {}),
    ...(encryptedPayload ? { encryptedPayload } : {}),
    attachments,
    relatedNoteIds,
    history,
    ...(typeof r.historyCount === 'number' ? { historyCount: r.historyCount } : {}),
    ...(Array.isArray(r.embedding) ? { embedding: r.embedding as number[] } : {}),
    ...(typeof r.embeddingTextHash === 'string'
      ? { embeddingTextHash: r.embeddingTextHash }
      : {}),
    ...(typeof r.takeoutSourceHash === 'string'
      ? { takeoutSourceHash: r.takeoutSourceHash }
      : {}),
    dueAt,
    ...(recurrence ? { recurrence } : {}),
    ...(typeof r.remindedAt === 'number' ? { remindedAt: r.remindedAt } : {}),
    createdAt,
    updatedAt,
    deletedAt,
  };

  return { ok: true, note, repaired };
}

export function validateFolderItem(
  raw: unknown,
  now = Date.now()
): { ok: true; folder: FolderItem } | { ok: false; reason: string; rawPreview: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'Folder entry is not an object.', rawPreview: safePreview(raw) };
  }
  const r = raw as Record<string, unknown>;
  const name = typeof r.name === 'string' ? normalizeFolderPath(r.name) : '';
  const id =
    typeof r.id === 'string' && r.id.trim()
      ? r.id.trim()
      : name
      ? `folder-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`
      : '';
  if (!id || !name) {
    return {
      ok: false,
      reason: 'Folder entry missing valid id or name.',
      rawPreview: safePreview(raw),
    };
  }
  const createdAt =
    typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) ? r.createdAt : now;
  const updatedAt =
    typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt)
      ? Math.max(createdAt, r.updatedAt)
      : createdAt;
  const deletedAt =
    typeof r.deletedAt === 'number' && Number.isFinite(r.deletedAt) ? r.deletedAt : null;

  return {
    ok: true,
    folder: {
      id,
      name,
      createdAt,
      updatedAt,
      deletedAt,
    },
  };
}

export function migrateWorkspacePayload(
  raw: unknown,
  now = Date.now()
): {
  notes: Note[];
  folders: FolderItem[];
  purgedNoteIds: Record<string, number>;
  migratedFromVersion: number;
  quarantine: QuarantinedRecord[];
} {
  const quarantine: QuarantinedRecord[] = [];
  if (!raw || typeof raw !== 'object') {
    return {
      notes: [],
      folders: [],
      purgedNoteIds: {},
      migratedFromVersion: 0,
      quarantine: raw === null || raw === undefined
        ? []
        : [{ id: `q-${now}`, entity: 'note', reason: 'Top-level workspace payload is not an object.', rawPreview: safePreview(raw), quarantinedAt: now }],
    };
  }

  const obj = raw as Record<string, unknown>;
  const rawVersion = typeof obj.version === 'number' && Number.isFinite(obj.version) ? obj.version : 0;

  const rawNotes = Array.isArray(obj.notes) ? obj.notes : [];
  const notes: Note[] = [];
  for (let i = 0; i < rawNotes.length; i++) {
    const res = validateAndSanitizeNote(rawNotes[i], now);
    if (res.ok) {
      notes.push(res.note);
    } else {
      quarantine.push({
        id: `q-note-${now}-${i}`,
        entity: 'note',
        reason: res.reason,
        rawPreview: res.rawPreview,
        quarantinedAt: now,
      });
    }
  }

  const rawFolders = Array.isArray(obj.folders) ? obj.folders : [];
  const folders: FolderItem[] = [];
  for (let i = 0; i < rawFolders.length; i++) {
    const entry = rawFolders[i];
    // Handle v0/v2 string[] folders arrays cleanly
    if (typeof entry === 'string' && entry.trim()) {
      const normalized = normalizeFolderPath(entry);
      folders.push({
        id: `folder-${normalized.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
        name: normalized,
        createdAt: now,
        updatedAt: now,
      });
      continue;
    }
    const res = validateFolderItem(entry, now);
    if (res.ok) {
      folders.push(res.folder);
    } else {
      quarantine.push({
        id: `q-folder-${now}-${i}`,
        entity: 'folder',
        reason: res.reason,
        rawPreview: res.rawPreview,
        quarantinedAt: now,
      });
    }
  }

  const purgedNoteIds: Record<string, number> = {};
  if (obj.purgedNoteIds && typeof obj.purgedNoteIds === 'object') {
    for (const [k, v] of Object.entries(obj.purgedNoteIds as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isFinite(v)) {
        purgedNoteIds[k] = v;
      }
    }
  }

  return {
    notes,
    folders,
    purgedNoteIds,
    migratedFromVersion: rawVersion,
    quarantine,
  };
}
