import { del, get, keys, set } from 'idb-keyval';
import type {
  AppSettings,
  BackfillCheckpoint,
  FolderItem,
  Note,
  NoteVersion,
  OfflineAiTask,
  QuarantinedRecord,
  ShareTargetPayload,
  StorageDiagnostics,
  SyncConflictRecord,
  SyncOutboxItem,
} from '../types/note';
import { validateAndSanitizeNote, validateFolderItem } from './schemaMigration';

// Legacy v1 keys (migrated automatically to partitioned v2 stores)
const LEGACY_NOTES_KEY = 'dropkeep-notes-v1';
const LEGACY_FOLDERS_KEY = 'dropkeep-folders-v1';

// Partitioned v2 keys
const NOTE_IDS_KEY = 'dk:note-ids';
const NOTE_META_PREFIX = 'dk:note:';
const NOTE_HISTORY_PREFIX = 'dk:history:';
const NOTE_EMBED_PREFIX = 'dk:embed:';
const FOLDERS_KEY = 'dk:folders-v2';
const SETTINGS_KEY = 'dropkeep-settings-v1';
const SHARE_TARGET_KEY = 'dropkeep-pending-share-target';
const BLOB_PREFIX = 'dropkeep-blob:';
const PURGED_IDS_KEY = 'dk:purged-v1';
const OUTBOX_KEY = 'dk:sync-outbox-v1';
const CONFLICTS_KEY = 'dk:sync-conflicts-v1';
const BACKFILL_CHECKPOINT_KEY = 'dk:backfill-checkpoint-v1';
const OFFLINE_AI_QUEUE_KEY = 'dk:offline-ai-queue-v1';
const QUARANTINE_KEY = 'dk:quarantine-v1';
const TOMBSTONE_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

interface StoredEmbedRecord {
  hash?: string;
  embedding?: number[];
}

export const DEFAULT_FOLDERS: FolderItem[] = [
  { id: 'folder-inbox', name: 'Inbox', createdAt: 1700000000000, updatedAt: 1700000000000 },
  { id: 'folder-work', name: 'Work', createdAt: 1700000001000, updatedAt: 1700000001000 },
  { id: 'folder-work-projects', name: 'Work/Projects', createdAt: 1700000001500, updatedAt: 1700000001500 },
  { id: 'folder-personal', name: 'Personal', createdAt: 1700000002000, updatedAt: 1700000002000 },
  { id: 'folder-reference', name: 'Reference', createdAt: 1700000003000, updatedAt: 1700000003000 },
];

export const DEFAULT_SETTINGS: AppSettings = {
  autoRunFormatOnAppend: false,
  autoSortOnCapture: true,
  folderSort: 'alpha',
  noteSort: 'updated',
  viewMode: 'grid',
  proxyPin: '',
  customGisClientId: '',
  theme: 'system',
  autoLockMinutes: 15,
  trashRetentionDays: 30,
  savedViews: [],
  readerFontScale: 'default',
  readerMeasure: 'comfortable',
};

// In-memory fingerprint cache so saving notes only writes dirty partitions
const metaDigestCache = new Map<string, string>();
const historyDigestCache = new Map<string, string>();
const embedDigestCache = new Map<string, string>();
const lazyUnloadedHistoryIds = new Set<string>();
let knownIdsCache: string[] | null = null;

function splitNotePartitions(note: Note): {
  meta: Omit<Note, 'history' | 'embedding'>;
  history: NoteVersion[];
  embed: StoredEmbedRecord | null;
} {
  const { history, embedding, ...meta } = note;
  return {
    meta,
    history: Array.isArray(history) ? history : [],
    embed:
      Array.isArray(embedding) && embedding.length > 0
        ? { hash: note.embeddingTextHash, embedding }
        : null,
  };
}

async function writeNotePartitions(note: Note): Promise<void> {
  const { meta, history, embed } = splitNotePartitions(note);

  const metaJson = JSON.stringify(meta);
  if (metaDigestCache.get(note.id) !== metaJson) {
    await set(`${NOTE_META_PREFIX}${note.id}`, meta);
    metaDigestCache.set(note.id, metaJson);
  }

  const histDigest = `${history.length}:${history[0]?.id || ''}:${history[0]?.timestamp || 0}`;
  if (!(lazyUnloadedHistoryIds.has(note.id) && history.length === 0)) {
    if (historyDigestCache.get(note.id) !== histDigest) {
      if (history.length > 0) {
        await set(`${NOTE_HISTORY_PREFIX}${note.id}`, history);
        lazyUnloadedHistoryIds.delete(note.id);
      } else {
        await del(`${NOTE_HISTORY_PREFIX}${note.id}`);
      }
      historyDigestCache.set(note.id, histDigest);
    }
  }

  const embedDigest = embed ? `${embed.hash || ''}:${embed.embedding?.length || 0}` : 'none';
  if (embedDigestCache.get(note.id) !== embedDigest) {
    if (embed) {
      await set(`${NOTE_EMBED_PREFIX}${note.id}`, embed);
    } else {
      await del(`${NOTE_EMBED_PREFIX}${note.id}`);
    }
    embedDigestCache.set(note.id, embedDigest);
  }
}

export async function deleteNotePartitions(noteId: string): Promise<void> {
  metaDigestCache.delete(noteId);
  historyDigestCache.delete(noteId);
  embedDigestCache.delete(noteId);
  lazyUnloadedHistoryIds.delete(noteId);
  await Promise.all([
    del(`${NOTE_META_PREFIX}${noteId}`),
    del(`${NOTE_HISTORY_PREFIX}${noteId}`),
    del(`${NOTE_EMBED_PREFIX}${noteId}`),
  ]);
}

export async function loadNoteHistory(noteId: string): Promise<NoteVersion[]> {
  const stored = await get<NoteVersion[]>(`${NOTE_HISTORY_PREFIX}${noteId}`);
  const normalized = Array.isArray(stored) ? stored : [];
  lazyUnloadedHistoryIds.delete(noteId);
  historyDigestCache.set(
    noteId,
    `${normalized.length}:${normalized[0]?.id || ''}:${normalized[0]?.timestamp || 0}`
  );
  return normalized;
}

export async function loadQuarantinedRecords(): Promise<QuarantinedRecord[]> {
  const stored = await get<QuarantinedRecord[]>(QUARANTINE_KEY);
  return Array.isArray(stored) ? stored : [];
}

export async function saveQuarantinedRecords(records: QuarantinedRecord[]): Promise<void> {
  await set(QUARANTINE_KEY, records.slice(0, 100));
}

export async function loadNotes(options?: { lazyHistory?: boolean }): Promise<Note[]> {
  const lazyHistory = Boolean(options?.lazyHistory);
  const indexedIds = await get<string[]>(NOTE_IDS_KEY);
  if (Array.isArray(indexedIds)) {
    knownIdsCache = indexedIds;
    const quarantineAdditions: QuarantinedRecord[] = [];
    const loaded = await Promise.all(
      indexedIds.map(async (id) => {
        const [meta, history, embed] = await Promise.all([
          get<Omit<Note, 'history' | 'embedding'>>(`${NOTE_META_PREFIX}${id}`),
          lazyHistory
            ? Promise.resolve<NoteVersion[] | undefined>(undefined)
            : get<NoteVersion[]>(`${NOTE_HISTORY_PREFIX}${id}`),
          get<StoredEmbedRecord>(`${NOTE_EMBED_PREFIX}${id}`),
        ]);
        if (!meta) return null;
        const sanitized = validateAndSanitizeNote({
          ...meta,
          history: lazyHistory ? [] : Array.isArray(history) ? history : [],
          embedding: embed?.embedding,
          embeddingTextHash: embed?.hash || meta.embeddingTextHash,
        });
        if (!sanitized.ok) {
          quarantineAdditions.push({
            id: `q-idb-${Date.now()}-${id}`,
            entity: 'note',
            reason: sanitized.reason,
            rawPreview: sanitized.rawPreview,
            quarantinedAt: Date.now(),
          });
          await deleteNotePartitions(id);
          return null;
        }
        const note = sanitized.note;
        if (lazyHistory) {
          lazyUnloadedHistoryIds.add(id);
        } else {
          lazyUnloadedHistoryIds.delete(id);
        }
        const parts = splitNotePartitions(note);
        metaDigestCache.set(id, JSON.stringify(parts.meta));
        if (!lazyHistory) {
          historyDigestCache.set(
            id,
            `${parts.history.length}:${parts.history[0]?.id || ''}:${parts.history[0]?.timestamp || 0}`
          );
        }
        embedDigestCache.set(
          id,
          parts.embed ? `${parts.embed.hash || ''}:${parts.embed.embedding?.length || 0}` : 'none'
        );
        return note;
      })
    );
    if (quarantineAdditions.length > 0) {
      const existingQ = await loadQuarantinedRecords();
      await saveQuarantinedRecords([...quarantineAdditions, ...existingQ]);
    }
    return loaded.filter((n): n is Note => Boolean(n));
  }

  // Migrate legacy monolithic dropkeep-notes-v1 store cleanly into partitioned keys
  const legacy = await get<unknown[]>(LEGACY_NOTES_KEY);
  if (Array.isArray(legacy) && legacy.length > 0) {
    const cleanLegacy: Note[] = [];
    const quarantineAdditions: QuarantinedRecord[] = [];
    for (let i = 0; i < legacy.length; i++) {
      const res = validateAndSanitizeNote(legacy[i]);
      if (res.ok) cleanLegacy.push(res.note);
      else {
        quarantineAdditions.push({
          id: `q-legacy-${Date.now()}-${i}`,
          entity: 'note',
          reason: res.reason,
          rawPreview: res.rawPreview,
          quarantinedAt: Date.now(),
        });
      }
    }
    if (quarantineAdditions.length > 0) {
      const existingQ = await loadQuarantinedRecords();
      await saveQuarantinedRecords([...quarantineAdditions, ...existingQ]);
    }
    await saveNotes(cleanLegacy);
    await del(LEGACY_NOTES_KEY);
    return cleanLegacy;
  }

  await set(NOTE_IDS_KEY, []);
  knownIdsCache = [];
  return [];
}

export async function saveNotes(notes: Note[]): Promise<void> {
  const nextIds = notes.map((n) => n.id);
  const nextSet = new Set(nextIds);
  const prevIds = knownIdsCache ?? (await get<string[]>(NOTE_IDS_KEY)) ?? [];

  const removedIds = prevIds.filter((id) => !nextSet.has(id));
  await Promise.all([
    ...removedIds.map((id) => deleteNotePartitions(id)),
    ...notes.map((n) => writeNotePartitions(n)),
  ]);

  const idsChanged =
    prevIds.length !== nextIds.length || prevIds.some((id, idx) => id !== nextIds[idx]);
  if (idsChanged || knownIdsCache === null) {
    await set(NOTE_IDS_KEY, nextIds);
  }
  knownIdsCache = nextIds;
}

export async function loadFolders(): Promise<FolderItem[]> {
  const stored = await get<unknown[]>(FOLDERS_KEY);
  if (Array.isArray(stored) && stored.length > 0) {
    const valid: FolderItem[] = [];
    for (const item of stored) {
      const res = validateFolderItem(item);
      if (res.ok) valid.push(res.folder);
    }
    if (valid.length > 0) return valid;
  }
  const legacy = await get<unknown[]>(LEGACY_FOLDERS_KEY);
  if (Array.isArray(legacy) && legacy.length > 0) {
    const valid: FolderItem[] = [];
    for (const item of legacy) {
      const res = validateFolderItem(item);
      if (res.ok) valid.push(res.folder);
    }
    const resolved = valid.length > 0 ? valid : DEFAULT_FOLDERS;
    await set(FOLDERS_KEY, resolved);
    await del(LEGACY_FOLDERS_KEY);
    return resolved;
  }
  await set(FOLDERS_KEY, DEFAULT_FOLDERS);
  return DEFAULT_FOLDERS;
}

export async function saveFolders(folders: FolderItem[]): Promise<void> {
  await set(FOLDERS_KEY, folders);
}

export async function loadSettings(): Promise<AppSettings> {
  const stored = await get<Partial<AppSettings>>(SETTINGS_KEY);
  return { ...DEFAULT_SETTINGS, ...(stored || {}) };
}

export async function saveSettings(settings: AppSettings): Promise<void> {
  await set(SETTINGS_KEY, settings);
}

export async function saveAttachmentBlob(key: string, blob: Blob): Promise<void> {
  await set(`${BLOB_PREFIX}${key}`, blob);
}

export async function getAttachmentBlob(key: string): Promise<Blob | undefined> {
  return await get<Blob>(`${BLOB_PREFIX}${key}`);
}

export async function deleteAttachmentBlob(key: string): Promise<void> {
  await del(`${BLOB_PREFIX}${key}`);
}

export async function consumePendingShareTarget(): Promise<ShareTargetPayload | null> {
  const payload = await get<ShareTargetPayload>(SHARE_TARGET_KEY);
  if (!payload) return null;
  await del(SHARE_TARGET_KEY);
  return payload;
}

export async function loadPurgedIds(): Promise<Record<string, number>> {
  const stored = await get<Record<string, number>>(PURGED_IDS_KEY);
  return stored && typeof stored === 'object' ? stored : {};
}

export async function savePurgedIds(map: Record<string, number>): Promise<void> {
  await set(PURGED_IDS_KEY, map);
}

export async function loadSyncOutbox(): Promise<SyncOutboxItem[]> {
  const stored = await get<SyncOutboxItem[]>(OUTBOX_KEY);
  return Array.isArray(stored) ? stored : [];
}

export async function saveSyncOutbox(items: SyncOutboxItem[]): Promise<void> {
  await set(OUTBOX_KEY, items);
}

export async function loadSyncConflicts(): Promise<SyncConflictRecord[]> {
  const stored = await get<SyncConflictRecord[]>(CONFLICTS_KEY);
  return Array.isArray(stored) ? stored : [];
}

export async function saveSyncConflicts(items: SyncConflictRecord[]): Promise<void> {
  await set(CONFLICTS_KEY, items.slice(0, 50));
}

export async function loadBackfillCheckpoint(): Promise<BackfillCheckpoint | null> {
  const stored = await get<BackfillCheckpoint>(BACKFILL_CHECKPOINT_KEY);
  return stored && typeof stored === 'object' ? stored : null;
}

export async function saveBackfillCheckpoint(checkpoint: BackfillCheckpoint | null): Promise<void> {
  if (!checkpoint) {
    await del(BACKFILL_CHECKPOINT_KEY);
  } else {
    await set(BACKFILL_CHECKPOINT_KEY, checkpoint);
  }
}

export async function loadOfflineAiQueue(): Promise<OfflineAiTask[]> {
  const stored = await get<OfflineAiTask[]>(OFFLINE_AI_QUEUE_KEY);
  return Array.isArray(stored) ? stored : [];
}

export async function saveOfflineAiQueue(tasks: OfflineAiTask[]): Promise<void> {
  await set(OFFLINE_AI_QUEUE_KEY, tasks.slice(0, 200));
}

export async function getStorageDiagnostics(
  notes: Note[],
  purgedIds: Record<string, number> = {},
  now = Date.now()
): Promise<StorageDiagnostics> {
  let quotaBytes: number | null = null;
  let usageBytes: number | null = null;
  if (typeof navigator !== 'undefined' && navigator.storage?.estimate) {
    try {
      const est = await navigator.storage.estimate();
      quotaBytes = typeof est.quota === 'number' ? est.quota : null;
      usageBytes = typeof est.usage === 'number' ? est.usage : null;
    } catch {
      // Optional storage estimate unsupported
    }
  }

  const referencedBlobKeys = new Set<string>();
  for (const note of notes) {
    for (const att of note.attachments || []) {
      if (att.localBlobKey) referencedBlobKeys.add(att.localBlobKey);
    }
  }

  let blobKeys: string[] = [];
  try {
    const allKeys = await keys();
    blobKeys = allKeys
      .filter((k): k is string => typeof k === 'string' && k.startsWith(BLOB_PREFIX))
      .map((k) => k.slice(BLOB_PREFIX.length));
  } catch {
    blobKeys = [];
  }

  const orphanBlobKeys = blobKeys.filter((k) => !referencedBlobKeys.has(k));
  const cutoff = now - TOMBSTONE_RETENTION_MS;
  const expiredTombstoneCount = Object.values(purgedIds).filter(
    (ts) => typeof ts === 'number' && ts < cutoff
  ).length;

  return {
    quotaBytes,
    usageBytes,
    noteCount: notes.length,
    blobCount: blobKeys.length,
    orphanBlobKeys,
    expiredTombstoneCount,
  };
}

export async function cleanupStorageOrphansAndTombstones(params: {
  notes: Note[];
  purgedIds: Record<string, number>;
  now?: number;
}): Promise<{
  removedOrphanCount: number;
  prunedTombstoneCount: number;
  nextPurgedIds: Record<string, number>;
}> {
  const now = params.now ?? Date.now();
  const diag = await getStorageDiagnostics(params.notes, params.purgedIds, now);

  await Promise.all(diag.orphanBlobKeys.map((k) => deleteAttachmentBlob(k)));

  const cutoff = now - TOMBSTONE_RETENTION_MS;
  const nextPurgedIds: Record<string, number> = {};
  let prunedTombstoneCount = 0;
  for (const [id, ts] of Object.entries(params.purgedIds)) {
    if (typeof ts === 'number' && ts >= cutoff) {
      nextPurgedIds[id] = ts;
    } else {
      prunedTombstoneCount += 1;
    }
  }

  return {
    removedOrphanCount: diag.orphanBlobKeys.length,
    prunedTombstoneCount,
    nextPurgedIds,
  };
}
