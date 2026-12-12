import type {
  Attachment,
  FolderItem,
  Note,
  NoteVersion,
  QuarantinedRecord,
  SyncConflictRecord,
  SyncOutboxItem,
} from '../types/note';
import { encryptVaultBlob, isEncryptedVaultBytes } from './cryptoVault';
import { computeTextHash } from './heuristics';
import { migrateWorkspacePayload } from './schemaMigration';

const DRIVE_API = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3';
const SYNC_FOLDER_NAME = 'DropKeep Sync';
const WORKSPACE_FILE_NAME = 'dropkeep-workspace.json';
const EMBEDDINGS_FILE_NAME = 'dropkeep-embeddings.json';
const HISTORY_FILE_NAME = 'dropkeep-history.json';
const PURGE_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const INLINE_HISTORY_LIMIT = 3;

export interface WorkspaceSnapshot {
  version: number;
  exportedAt: number;
  notes: Note[];
  folders: FolderItem[];
  purgedNoteIds?: Record<string, number>;
}

export interface EmbeddingsSnapshot {
  version: 1;
  updatedAt: number;
  vectors: Record<string, { hash?: string; embedding: number[] }>;
}

export interface HistorySnapshot {
  version: 1;
  updatedAt: number;
  histories: Record<string, NoteVersion[]>;
}

export interface SyncResult {
  mergedNotes: Note[];
  mergedFolders: FolderItem[];
  mergedPurgedIds: Record<string, number>;
  conflicts: SyncConflictRecord[];
  newOutboxItems: SyncOutboxItem[];
  snapshotHash: string;
  remoteModifiedTime?: string;
  skippedUpload: boolean;
  syncedAt: number;
  uploadedFiles: number;
  downloadedFiles: number;
  deletedOrphans: number;
  quarantinedRecords: QuarantinedRecord[];
}

export async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return [];
  const concurrency = Math.max(1, Math.min(limit, items.length));
  const results = new Array<R>(items.length);
  let cursor = 0;

  async function runWorker() {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx], idx);
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => runWorker()));
  return results;
}

async function driveFetch(
  url: string,
  token: string,
  init?: RequestInit,
  maxRetries = 3
): Promise<Response> {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const res = await fetch(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(init?.headers || {}),
      },
    });
    if (res.status === 401) {
      throw new Error('DRIVE_AUTH_EXPIRED');
    }

    const isRetryableStatus =
      res.status === 429 ||
      res.status === 500 ||
      res.status === 502 ||
      res.status === 503 ||
      res.status === 504;
    let isRateLimit403 = false;
    if (res.status === 403 && attempt < maxRetries) {
      const cloneText = await res.clone().text().catch(() => '');
      isRateLimit403 = /rateLimitExceeded|userRateLimitExceeded|quota/i.test(cloneText);
    }

    if ((!isRetryableStatus && !isRateLimit403) || attempt === maxRetries) {
      return res;
    }

    const retryAfterHdr = Number(res.headers.get('Retry-After'));
    const retryAfterMs = Number.isFinite(retryAfterHdr) && retryAfterHdr > 0 ? retryAfterHdr * 1000 : 0;
    const backoffMs = Math.min(8000, Math.max(retryAfterMs, 500 * Math.pow(2, attempt) + Math.floor(Math.random() * 250)));
    await new Promise((resolve) => setTimeout(resolve, backoffMs));
  }

  throw new Error('Drive request retry limit reached.');
}

async function ensureSyncFolder(token: string): Promise<string> {
  const q = encodeURIComponent(
    `name='${SYNC_FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and trashed=false`
  );
  const searchRes = await driveFetch(`${DRIVE_API}/files?q=${q}&fields=files(id,name)`, token);
  if (!searchRes.ok) {
    throw new Error(`Drive folder lookup failed (${searchRes.status}).`);
  }
  const searchJson = (await searchRes.json()) as { files?: Array<{ id: string }> };
  if (searchJson.files && searchJson.files.length > 0) {
    return searchJson.files[0].id;
  }

  const createRes = await driveFetch(`${DRIVE_API}/files`, token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: SYNC_FOLDER_NAME,
      mimeType: 'application/vnd.google-apps.folder',
    }),
  });
  if (!createRes.ok) {
    throw new Error(`Failed to create DropKeep Sync folder (${createRes.status}).`);
  }
  const created = (await createRes.json()) as { id: string };
  return created.id;
}

interface DriveFileMeta {
  id: string;
  modifiedTime?: string;
  headRevisionId?: string;
}

async function findFileInSyncFolder(
  token: string,
  folderId: string,
  fileName: string
): Promise<DriveFileMeta | null> {
  const q = encodeURIComponent(
    `name='${fileName}' and '${folderId}' in parents and trashed=false`
  );
  const res = await driveFetch(
    `${DRIVE_API}/files?q=${q}&fields=files(id,modifiedTime,headRevisionId)`,
    token
  );
  if (!res.ok) {
    throw new Error(`Drive file lookup failed (${res.status}).`);
  }
  const data = (await res.json()) as { files?: DriveFileMeta[] };
  return data.files?.[0] ?? null;
}

async function getFileMeta(token: string, fileId: string): Promise<DriveFileMeta | null> {
  const res = await driveFetch(
    `${DRIVE_API}/files/${fileId}?fields=id,modifiedTime,headRevisionId`,
    token
  );
  if (!res.ok) return null;
  return (await res.json()) as DriveFileMeta;
}

async function downloadJsonFile<T>(token: string, fileId: string): Promise<T | null> {
  const res = await driveFetch(`${DRIVE_API}/files/${fileId}?alt=media`, token);
  if (!res.ok) {
    if (res.status === 404) return null;
    throw new Error(`Failed to download Drive file (${res.status}).`);
  }
  const text = await res.text();
  if (!text.trim()) return null;
  return JSON.parse(text) as T;
}

async function uploadMultipartFile(
  token: string,
  metadata: Record<string, unknown>,
  blob: Blob,
  existingFileId?: string | null
): Promise<string> {
  const boundary = `dropkeep_${Math.random().toString(36).slice(2)}`;
  const metaPart = JSON.stringify(metadata);
  const body = new Blob([
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n`,
    metaPart,
    `\r\n--${boundary}\r\nContent-Type: ${blob.type || 'application/octet-stream'}\r\n\r\n`,
    blob,
    `\r\n--${boundary}--`,
  ]);

  const url = existingFileId
    ? `${DRIVE_UPLOAD_API}/files/${existingFileId}?uploadType=multipart&fields=id`
    : `${DRIVE_UPLOAD_API}/files?uploadType=multipart&fields=id`;

  const res = await driveFetch(url, token, {
    method: existingFileId ? 'PATCH' : 'POST',
    headers: {
      'Content-Type': `multipart/related; boundary=${boundary}`,
    },
    body,
  });

  if (!res.ok) {
    throw new Error(`Failed to upload file to Drive (${res.status}).`);
  }
  const data = (await res.json()) as { id: string };
  return data.id;
}

export async function deleteDriveFile(token: string, driveFileId: string): Promise<boolean> {
  const res = await driveFetch(`${DRIVE_API}/files/${driveFileId}`, token, {
    method: 'DELETE',
  });
  if (res.status === 404 || res.status === 204 || res.ok) {
    return true;
  }
  throw new Error(`Failed to delete orphaned Drive file (${res.status}).`);
}

export async function downloadDriveAttachment(token: string, driveFileId: string): Promise<Blob> {
  const res = await driveFetch(`${DRIVE_API}/files/${driveFileId}?alt=media`, token);
  if (!res.ok) {
    throw new Error(`Failed to download attachment (${res.status}).`);
  }
  return await res.blob();
}

export function mergePurgedIds(
  localPurged: Record<string, number>,
  remotePurged: Record<string, number> = {},
  now = Date.now()
): Record<string, number> {
  const merged: Record<string, number> = {};
  const cutoff = now - PURGE_RETENTION_MS;
  for (const [id, ts] of [...Object.entries(localPurged), ...Object.entries(remotePurged)]) {
    if (typeof ts === 'number' && ts >= cutoff) {
      merged[id] = Math.max(merged[id] || 0, ts);
    }
  }
  return merged;
}

function mergeNoteVersions(a: Note, b: Note, extraVersions: NoteVersion[] = []): Note['history'] {
  const map = new Map<string, Note['history'][number]>();
  for (const h of [...extraVersions, ...(a.history || []), ...(b.history || [])]) {
    map.set(h.id, h);
  }
  return Array.from(map.values())
    .sort((x, y) => y.timestamp - x.timestamp)
    .slice(0, 40);
}

function mergeAttachments(a: Attachment[], b: Attachment[]): Attachment[] {
  const map = new Map<string, Attachment>();
  for (const att of [...(b || []), ...(a || [])]) {
    const existing = map.get(att.id);
    if (!existing) {
      map.set(att.id, att);
    } else {
      map.set(att.id, {
        ...existing,
        ...att,
        driveFileId: att.driveFileId || existing.driveFileId,
        localBlobKey: att.localBlobKey || existing.localBlobKey,
        extractedText: att.extractedText || existing.extractedText,
        caption: att.caption || existing.caption,
        isEncrypted: Boolean(att.isEncrypted || existing.isEncrypted),
      });
    }
  }
  return Array.from(map.values());
}

export function mergeNotesLWW(
  localNotes: Note[],
  remoteNotes: Note[],
  purgedIds: Record<string, number> = {},
  lastSyncedAt = 0
): { notes: Note[]; conflicts: SyncConflictRecord[] } {
  const map = new Map<string, Note>();
  const conflicts: SyncConflictRecord[] = [];

  for (const r of remoteNotes) {
    const purgedAt = purgedIds[r.id];
    if (purgedAt && purgedAt >= r.updatedAt) continue;
    map.set(r.id, r);
  }

  for (const l of localNotes) {
    const purgedAt = purgedIds[l.id];
    if (purgedAt && purgedAt >= l.updatedAt) continue;

    const r = map.get(l.id);
    if (!r) {
      map.set(l.id, l);
      continue;
    }

    const winnerSide: 'local' | 'remote' = l.updatedAt >= r.updatedAt ? 'local' : 'remote';
    const winner = winnerSide === 'local' ? l : r;
    const loser = winnerSide === 'local' ? r : l;
    const extraVersions: NoteVersion[] = [];

    // Detect concurrent independent edits on both devices since last sync
    const bothEditedIndependently =
      lastSyncedAt > 0 &&
      l.updatedAt > lastSyncedAt &&
      r.updatedAt > lastSyncedAt &&
      !l.deletedAt &&
      !r.deletedAt &&
      (l.content !== r.content || l.title !== r.title);

    if (bothEditedIndependently) {
      const conflictId = `conflict-${l.id}-${winner.updatedAt}-${loser.updatedAt}`;
      extraVersions.push({
        id: `ver-conflict-${loser.updatedAt}-${Math.random().toString(36).slice(2, 6)}`,
        title: loser.title,
        content: loser.content,
        timestamp: loser.updatedAt,
        reason: 'merge',
      });
      conflicts.push({
        id: conflictId,
        noteId: l.id,
        noteTitle: winner.title || loser.title || 'Untitled Note',
        winnerSide,
        winnerUpdatedAt: winner.updatedAt,
        winnerContent: winner.content,
        winnerFolder: winner.folder,
        winnerTags: winner.tags,
        loserUpdatedAt: loser.updatedAt,
        loserTitle: loser.title,
        loserContent: loser.content,
        loserFolder: loser.folder,
        loserTags: loser.tags,
        loserContentPreview: (loser.content || '').slice(0, 180),
        detectedAt: Date.now(),
      });
    }

    map.set(l.id, {
      ...winner,
      history: mergeNoteVersions(winner, loser, extraVersions),
      attachments: mergeAttachments(winner.attachments, loser.attachments),
      embedding: winner.embedding || loser.embedding,
      embeddingTextHash: winner.embedding ? winner.embeddingTextHash : loser.embeddingTextHash,
    });
  }

  return {
    notes: Array.from(map.values()).sort((x, y) => y.updatedAt - x.updatedAt),
    conflicts,
  };
}

export function resolveSyncConflict(params: {
  notes: Note[];
  conflict: SyncConflictRecord;
  strategy: 'local' | 'remote' | 'fork';
  now?: number;
}): { notes: Note[]; forkedNoteId?: string } {
  const now = params.now ?? Date.now();
  const { conflict, strategy } = params;
  const target = params.notes.find((n) => n.id === conflict.noteId);
  if (!target) {
    return { notes: params.notes };
  }

  const winnerIsLocal = conflict.winnerSide !== 'remote';
  const localTitle = winnerIsLocal
    ? target.title
    : conflict.loserTitle ?? target.title;
  const localContent = winnerIsLocal
    ? target.content
    : conflict.loserContent ?? target.content;
  const localFolder = winnerIsLocal
    ? target.folder
    : conflict.loserFolder || target.folder;
  const localTags = winnerIsLocal
    ? target.tags
    : conflict.loserTags || target.tags;

  const remoteTitle = winnerIsLocal
    ? conflict.loserTitle ?? target.title
    : target.title;
  const remoteContent = winnerIsLocal
    ? conflict.loserContent ?? target.content
    : target.content;
  const remoteFolder = winnerIsLocal
    ? conflict.loserFolder || target.folder
    : target.folder;
  const remoteTags = winnerIsLocal
    ? conflict.loserTags || target.tags
    : target.tags;

  if (strategy === 'fork') {
    const forkedId = `note-fork-${now}-${Math.random().toString(36).slice(2, 7)}`;
    const forkedNote: Note = {
      ...target,
      id: forkedId,
      title: `${conflict.loserTitle || target.title || 'Untitled Note'} (Conflict Copy)`,
      content: conflict.loserContent ?? conflict.loserContentPreview ?? '',
      folder: conflict.loserFolder || target.folder || 'Inbox',
      tags: conflict.loserTags || target.tags || [],
      isPinned: false,
      attachments: [],
      history: [],
      embedding: undefined,
      embeddingTextHash: undefined,
      createdAt: now,
      updatedAt: now,
    };
    return {
      notes: [forkedNote, ...params.notes],
      forkedNoteId: forkedId,
    };
  }

  const chosenTitle = strategy === 'local' ? localTitle : remoteTitle;
  const chosenContent = strategy === 'local' ? localContent : remoteContent;
  const chosenFolder = strategy === 'local' ? localFolder : remoteFolder;
  const chosenTags = strategy === 'local' ? localTags : remoteTags;

  if (
    chosenTitle === target.title &&
    chosenContent === target.content &&
    chosenFolder === target.folder
  ) {
    return { notes: params.notes };
  }

  const snapshot: NoteVersion = {
    id: `ver-resolve-${now}-${Math.random().toString(36).slice(2, 6)}`,
    title: target.title,
    content: target.content,
    timestamp: now,
    reason: 'merge',
  };

  return {
    notes: params.notes.map((n) =>
      n.id === target.id
        ? {
            ...n,
            title: chosenTitle,
            content: chosenContent,
            folder: chosenFolder,
            tags: chosenTags,
            history: [snapshot, ...(n.history || [])].slice(0, 40),
            updatedAt: now,
          }
        : n
    ),
  };
}

export function mergeFoldersLWW(localFolders: FolderItem[], remoteFolders: FolderItem[]): FolderItem[] {
  const map = new Map<string, FolderItem>();
  for (const r of remoteFolders) {
    map.set(r.id, r);
  }
  for (const l of localFolders) {
    const r = map.get(l.id);
    if (!r || l.updatedAt >= r.updatedAt) {
      map.set(l.id, l);
    }
  }
  return Array.from(map.values()).sort((a, b) => a.createdAt - b.createdAt);
}

export async function flushOutboxItems(params: {
  token: string;
  outbox: SyncOutboxItem[];
  notes?: Note[];
  getLocalBlob?: (key: string) => Promise<Blob | undefined>;
  vaultPassphrase?: string | null;
  vaultSalt?: string;
}): Promise<{
  remaining: SyncOutboxItem[];
  deletedCount: number;
  uploadedAttachments: Array<{ noteId: string; attachmentId: string; driveFileId: string }>;
}> {
  const remaining: SyncOutboxItem[] = [];
  let deletedCount = 0;
  const uploadedAttachments: Array<{ noteId: string; attachmentId: string; driveFileId: string }> =
    [];

  let syncFolderId: string | null = null;

  for (const item of params.outbox) {
    if (item.type === 'delete-drive-file' && item.driveFileId) {
      try {
        await deleteDriveFile(params.token, item.driveFileId);
        deletedCount += 1;
      } catch (err) {
        const nextAttempts = item.attempts + 1;
        const delayMs = Math.min(30 * 60_000, 1000 * Math.pow(2, nextAttempts));
        remaining.push({
          ...item,
          attempts: nextAttempts,
          nextRetryAt: Date.now() + delayMs,
          lastError: err instanceof Error ? err.message : 'Drive file cleanup failed',
        });
      }
      continue;
    }

    if (
      item.type === 'upload-attachment' &&
      item.noteId &&
      item.attachmentId &&
      item.blobKey &&
      params.getLocalBlob
    ) {
      try {
        const targetNote = params.notes?.find((n) => n.id === item.noteId);
        // Do not upload orphaned or Local-Only attachments through a stale outbox entry.
        if (!targetNote || targetNote.isLocalOnly) continue;
        const rawBlob = await params.getLocalBlob(item.blobKey);
        if (!rawBlob) continue; // Local blob was already removed
        if (!syncFolderId) syncFolderId = await ensureSyncFolder(params.token);

        let uploadBlob = rawBlob;
        if (targetNote?.isEncrypted && params.vaultPassphrase) {
          const rawBytes = new Uint8Array(await rawBlob.arrayBuffer());
          if (!isEncryptedVaultBytes(rawBytes)) {
            uploadBlob = await encryptVaultBlob(rawBlob, params.vaultPassphrase, params.vaultSalt);
          }
        }

        const driveFileId = await uploadMultipartFile(
          params.token,
          {
            name: `${item.noteId}_${item.attachmentId}_${item.fileName || 'attachment'}`,
            parents: [syncFolderId],
          },
          uploadBlob
        );
        uploadedAttachments.push({
          noteId: item.noteId,
          attachmentId: item.attachmentId,
          driveFileId,
        });
      } catch (err) {
        const nextAttempts = item.attempts + 1;
        const delayMs = Math.min(30 * 60_000, 1000 * Math.pow(2, nextAttempts));
        remaining.push({
          ...item,
          attempts: nextAttempts,
          nextRetryAt: Date.now() + delayMs,
          lastError: err instanceof Error ? err.message : 'Attachment upload failed',
        });
      }
    }
  }

  return { remaining, deletedCount, uploadedAttachments };
}

export async function flushOutboxDeletes(params: {
  token: string;
  outbox: SyncOutboxItem[];
}): Promise<{ remaining: SyncOutboxItem[]; deletedCount: number }> {
  const res = await flushOutboxItems(params);
  return { remaining: res.remaining, deletedCount: res.deletedCount };
}

async function computeWorkspaceDeterministicHash(params: {
  notes: Note[];
  folders: FolderItem[];
  purgedNoteIds: Record<string, number>;
}): Promise<string> {
  const strippedNotes = [...params.notes]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((n) => {
      const { embedding: _emb, ...rest } = n;
      return rest;
    });
  const sortedFolders = [...params.folders].sort((a, b) => a.id.localeCompare(b.id));
  const sortedPurged = Object.entries(params.purgedNoteIds).sort(([a], [b]) =>
    a.localeCompare(b)
  );
  return computeTextHash(
    JSON.stringify({
      notes: strippedNotes,
      folders: sortedFolders,
      purgedNoteIds: sortedPurged,
    })
  );
}

export async function syncWorkspaceWithDrive(params: {
  token: string;
  localNotes: Note[];
  localFolders: FolderItem[];
  localPurgedIds?: Record<string, number>;
  lastSyncedAt?: number;
  lastSyncedSnapshotHash?: string;
  lastRemoteModifiedTime?: string;
  vaultPassphrase?: string | null;
  vaultSalt?: string;
  getLocalBlob: (key: string) => Promise<Blob | undefined>;
  saveLocalBlob: (key: string, blob: Blob) => Promise<void>;
  onSyncProgress?: (stage: string, completed: number, total: number) => void;
}): Promise<SyncResult> {
  const {
    token,
    localNotes,
    localFolders,
    localPurgedIds = {},
    lastSyncedAt = 0,
    lastSyncedSnapshotHash,
    lastRemoteModifiedTime,
    vaultPassphrase,
    vaultSalt,
    getLocalBlob,
    saveLocalBlob,
    onSyncProgress,
  } = params;

  onSyncProgress?.('Checking Google Drive folder', 0, 5);
  const folderId = await ensureSyncFolder(token);
  const [workspaceMeta, embeddingsMeta, historyMeta] = await Promise.all([
    findFileInSyncFolder(token, folderId, WORKSPACE_FILE_NAME),
    findFileInSyncFolder(token, folderId, EMBEDDINGS_FILE_NAME),
    findFileInSyncFolder(token, folderId, HISTORY_FILE_NAME),
  ]);

  const mergedPurgedInitial = mergePurgedIds(localPurgedIds, {});
  const localHash = await computeWorkspaceDeterministicHash({
    notes: localNotes,
    folders: localFolders,
    purgedNoteIds: mergedPurgedInitial,
  });

  const hasPendingAttachmentUploads = localNotes.some(
    (n) => !n.deletedAt && (n.attachments || []).some((a) => !a.driveFileId && a.localBlobKey)
  );
  const hasRemoteAttachmentDownloads = localNotes.some(
    (n) => !n.deletedAt && (n.attachments || []).some((a) => Boolean(a.driveFileId))
  );

  // Fast conditional short-circuit when neither remote modifiedTime nor local snapshot hash changed
  if (
    workspaceMeta?.id &&
    workspaceMeta.modifiedTime &&
    lastRemoteModifiedTime &&
    workspaceMeta.modifiedTime === lastRemoteModifiedTime &&
    lastSyncedSnapshotHash &&
    localHash === lastSyncedSnapshotHash &&
    !hasPendingAttachmentUploads &&
    !hasRemoteAttachmentDownloads
  ) {
    onSyncProgress?.('Workspace up to date', 5, 5);
    return {
      mergedNotes: localNotes,
      mergedFolders: localFolders,
      mergedPurgedIds: mergedPurgedInitial,
      conflicts: [],
      newOutboxItems: [],
      snapshotHash: localHash,
      remoteModifiedTime: workspaceMeta.modifiedTime,
      skippedUpload: true,
      syncedAt: Date.now(),
      uploadedFiles: 0,
      downloadedFiles: 0,
      deletedOrphans: 0,
      quarantinedRecords: [],
    };
  }

  onSyncProgress?.('Downloading remote snapshots', 1, 5);
  let remoteSnapshot: WorkspaceSnapshot | null = null;
  const quarantinedRecords: QuarantinedRecord[] = [];
  if (workspaceMeta?.id) {
    const raw = await downloadJsonFile<unknown>(token, workspaceMeta.id);
    if (raw) {
      const migrated = migrateWorkspacePayload(raw);
      quarantinedRecords.push(...migrated.quarantine);
      remoteSnapshot = {
        version: 2,
        exportedAt:
          typeof (raw as { exportedAt?: unknown }).exportedAt === 'number'
            ? (raw as { exportedAt: number }).exportedAt
            : Date.now(),
        notes: migrated.notes,
        folders: migrated.folders,
        purgedNoteIds: migrated.purgedNoteIds,
      };
    }
  }

  const [remoteEmbeddings, remoteHistory] = await Promise.all([
    embeddingsMeta?.id ? downloadJsonFile<EmbeddingsSnapshot>(token, embeddingsMeta.id) : Promise.resolve(null),
    historyMeta?.id ? downloadJsonFile<HistorySnapshot>(token, historyMeta.id) : Promise.resolve(null),
  ]);

  // Rehydrate sharded history into remote notes before LWW merge
  const remoteHistoryMap = remoteHistory?.histories || {};
  const remoteNotesWithHistory = (remoteSnapshot?.notes || []).map((rn) => {
    const sharded = remoteHistoryMap[rn.id];
    if (!Array.isArray(sharded) || sharded.length === 0) return rn;
    const combined = new Map<string, NoteVersion>();
    for (const v of [...(rn.history || []), ...sharded]) {
      combined.set(v.id, v);
    }
    return {
      ...rn,
      history: Array.from(combined.values())
        .sort((a, b) => b.timestamp - a.timestamp)
        .slice(0, 40),
    };
  });

  const mergedPurgedIds = mergePurgedIds(localPurgedIds, remoteSnapshot?.purgedNoteIds || {});
  const { notes: lwwNotes, conflicts } = mergeNotesLWW(
    localNotes,
    remoteNotesWithHistory,
    mergedPurgedIds,
    lastSyncedAt
  );
  const mergedFolders = mergeFoldersLWW(localFolders, remoteSnapshot?.folders || []);

  // Rehydrate embeddings from companion dropkeep-embeddings.json
  const remoteVectors = remoteEmbeddings?.vectors || {};
  let mergedNotes = lwwNotes.map((n) => {
    if (n.embedding && n.embedding.length > 0) return n;
    const remoteVec = remoteVectors[n.id];
    if (remoteVec && Array.isArray(remoteVec.embedding) && remoteVec.embedding.length > 0) {
      return {
        ...n,
        embedding: remoteVec.embedding,
        embeddingTextHash: remoteVec.hash || n.embeddingTextHash,
      };
    }
    return n;
  });

  // Track driveFileIds present on purged notes so orphaned Drive files are removed
  let deletedOrphans = 0;
  const activeDriveIds = new Set<string>();
  mergedNotes.forEach((n) => {
    if (!n.deletedAt) {
      (n.attachments || []).forEach((a) => {
        if (a.driveFileId) activeDriveIds.add(a.driveFileId);
      });
    }
  });
  for (const rNote of remoteSnapshot?.notes || []) {
    const purgedAt = mergedPurgedIds[rNote.id];
    if (purgedAt && purgedAt >= rNote.updatedAt) {
      for (const att of rNote.attachments || []) {
        if (att.driveFileId && !activeDriveIds.has(att.driveFileId)) {
          try {
            await deleteDriveFile(token, att.driveFileId);
            deletedOrphans += 1;
          } catch {
            // Non-fatal orphan cleanup failure
          }
        }
      }
    }
  }

  onSyncProgress?.('Syncing note attachments', 2, 5);
  let uploadedFiles = 0;
  let downloadedFiles = 0;
  const newOutboxItems: SyncOutboxItem[] = [];

  type AttachmentJob = { noteId: string; att: Attachment };
  const pendingJobs: AttachmentJob[] = [];
  for (const n of mergedNotes) {
    if (n.deletedAt) continue;
    for (const att of n.attachments || []) {
      if ((!att.driveFileId && att.localBlobKey) || att.driveFileId) {
        pendingJobs.push({ noteId: n.id, att });
      }
    }
  }

  const attUpdatesByKey = new Map<string, Attachment>();
  let completedJobs = 0;

  await runWithConcurrency(pendingJobs, 3, async (job) => {
    const { noteId, att } = job;
    const note = mergedNotes.find((n) => n.id === noteId);
    if (!note) return;

    if (!att.driveFileId && att.localBlobKey) {
      const rawBlob = await getLocalBlob(att.localBlobKey);
      if (rawBlob) {
        try {
          let uploadBlob = rawBlob;
          let markedEncrypted = Boolean(att.isEncrypted || note.isEncrypted);
          if (note.isEncrypted) {
            const bytes = new Uint8Array(await rawBlob.arrayBuffer());
            if (!isEncryptedVaultBytes(bytes)) {
              if (!vaultPassphrase) {
                return;
              }
              uploadBlob = await encryptVaultBlob(rawBlob, vaultPassphrase, vaultSalt);
              await saveLocalBlob(att.localBlobKey, uploadBlob);
            }
            markedEncrypted = true;
          }

          const driveFileId = await uploadMultipartFile(
            token,
            {
              name: `${note.id}_${att.id}_${att.name}`,
              parents: [folderId],
            },
            uploadBlob
          );
          uploadedFiles += 1;
          attUpdatesByKey.set(`${noteId}:${att.id}`, {
            ...att,
            driveFileId,
            isEncrypted: markedEncrypted,
          });
        } catch (err) {
          const now = Date.now();
          newOutboxItems.push({
            id: `outbox-up-${att.id}-${now}`,
            type: 'upload-attachment',
            noteId: note.id,
            attachmentId: att.id,
            blobKey: att.localBlobKey,
            fileName: att.name,
            attempts: 1,
            nextRetryAt: now + 5000,
            lastError: err instanceof Error ? err.message : 'Upload failed',
            createdAt: now,
          });
        }
      }
    } else if (att.driveFileId) {
      const localKey = att.localBlobKey || `att-${att.id}`;
      const existing = await getLocalBlob(localKey);
      if (!existing) {
        try {
          const downloaded = await downloadDriveAttachment(token, att.driveFileId);
          await saveLocalBlob(localKey, downloaded);
          const headBytes = new Uint8Array(await downloaded.slice(0, 32).arrayBuffer());
          const detectedEncrypted = isEncryptedVaultBytes(headBytes);
          downloadedFiles += 1;
          attUpdatesByKey.set(`${noteId}:${att.id}`, {
            ...att,
            localBlobKey: localKey,
            isEncrypted: Boolean(att.isEncrypted || detectedEncrypted),
          });
        } catch (err) {
          console.warn('Could not download remote attachment:', att.name, err);
        }
      }
    }

    completedJobs += 1;
    onSyncProgress?.('Syncing attachments', completedJobs, Math.max(1, pendingJobs.length));
  });

  if (attUpdatesByKey.size > 0) {
    mergedNotes = mergedNotes.map((note) => {
      let changed = false;
      const updatedAttachments = (note.attachments || []).map((att) => {
        const updated = attUpdatesByKey.get(`${note.id}:${att.id}`);
        if (updated) {
          changed = true;
          return updated;
        }
        return att;
      });
      return changed ? { ...note, attachments: updatedAttachments } : note;
    });
  }

  onSyncProgress?.('Uploading workspace snapshot', 3, 5);
  // Optimistic revision check before committing remote workspace JSON
  if (workspaceMeta?.id && workspaceMeta.headRevisionId) {
    const latestMeta = await getFileMeta(token, workspaceMeta.id);
    if (latestMeta?.headRevisionId && latestMeta.headRevisionId !== workspaceMeta.headRevisionId) {
      const concurrentRaw = await downloadJsonFile<unknown>(token, workspaceMeta.id);
      if (concurrentRaw) {
        const concurrentMigrated = migrateWorkspacePayload(concurrentRaw);
        quarantinedRecords.push(...concurrentMigrated.quarantine);
        if (concurrentMigrated.notes.length > 0) {
          const remerged = mergeNotesLWW(
            mergedNotes,
            concurrentMigrated.notes,
            mergedPurgedIds,
            lastSyncedAt
          );
          mergedNotes = remerged.notes;
          conflicts.push(...remerged.conflicts);
        }
      }
    }
  }

  const now = Date.now();
  const nextSnapshotHash = await computeWorkspaceDeterministicHash({
    notes: mergedNotes,
    folders: mergedFolders,
    purgedNoteIds: mergedPurgedIds,
  });

  const remoteSnapshotHash = remoteSnapshot
    ? await computeWorkspaceDeterministicHash({
        notes: remoteNotesWithHistory,
        folders: remoteSnapshot.folders,
        purgedNoteIds: remoteSnapshot.purgedNoteIds || {},
      })
    : '';

  const shouldUploadWorkspace =
    !workspaceMeta?.id ||
    nextSnapshotHash !== remoteSnapshotHash ||
    (lastSyncedSnapshotHash !== undefined && nextSnapshotHash !== lastSyncedSnapshotHash) ||
    uploadedFiles > 0;

  let skippedUpload = false;
  let updatedRemoteModifiedTime = workspaceMeta?.modifiedTime;

  if (shouldUploadWorkspace) {
    // Strip embeddings and shard older history versions into dropkeep-history.json
    const historyShardMap: Record<string, NoteVersion[]> = {};
    let hasOverflowHistory = false;

    const snapshotToUpload: WorkspaceSnapshot = {
      version: 2,
      exportedAt: now,
      purgedNoteIds: mergedPurgedIds,
      notes: mergedNotes.map((n) => {
        const { embedding: _omitEmbedding, ...rest } = n;
        const fullHistory = Array.isArray(n.history) ? n.history : [];
        if (fullHistory.length > INLINE_HISTORY_LIMIT) {
          historyShardMap[n.id] = fullHistory;
          hasOverflowHistory = true;
        }
        return {
          ...rest,
          history: fullHistory.slice(0, INLINE_HISTORY_LIMIT),
          historyCount: fullHistory.length,
          attachments: (n.attachments || []).map((a) => ({
            id: a.id,
            name: a.name,
            mimeType: a.mimeType,
            size: a.size,
            localBlobKey: a.localBlobKey,
            driveFileId: a.driveFileId,
            extractedText: a.extractedText,
            caption: a.caption,
            isEncrypted: a.isEncrypted,
            createdAt: a.createdAt,
          })),
        };
      }),
      folders: mergedFolders,
    };

    const jsonBlob = new Blob([JSON.stringify(snapshotToUpload)], { type: 'application/json' });
    const uploadedWsId = await uploadMultipartFile(
      token,
      workspaceMeta?.id
        ? { name: WORKSPACE_FILE_NAME }
        : { name: WORKSPACE_FILE_NAME, parents: [folderId] },
      jsonBlob,
      workspaceMeta?.id
    );
    const refreshedMeta = await getFileMeta(token, uploadedWsId);
    if (refreshedMeta?.modifiedTime) {
      updatedRemoteModifiedTime = refreshedMeta.modifiedTime;
    }

    if (hasOverflowHistory || historyMeta?.id) {
      const historySnapshot: HistorySnapshot = {
        version: 1,
        updatedAt: now,
        histories: historyShardMap,
      };
      const histBlob = new Blob([JSON.stringify(historySnapshot)], { type: 'application/json' });
      await uploadMultipartFile(
        token,
        historyMeta?.id
          ? { name: HISTORY_FILE_NAME }
          : { name: HISTORY_FILE_NAME, parents: [folderId] },
        histBlob,
        historyMeta?.id
      );
    }
  } else {
    skippedUpload = true;
  }

  onSyncProgress?.('Syncing semantic embeddings', 4, 5);
  // Sync companion embeddings file when vectors exist and workspace uploaded or missing remote embeddings
  const vectorEntries: EmbeddingsSnapshot['vectors'] = {};
  let hasAnyVector = false;
  for (const n of mergedNotes) {
    if (!n.deletedAt && !n.isEncrypted && n.embedding && n.embedding.length > 0) {
      vectorEntries[n.id] = { hash: n.embeddingTextHash, embedding: n.embedding };
      hasAnyVector = true;
    }
  }
  if (hasAnyVector && (!skippedUpload || !embeddingsMeta?.id)) {
    const embedSnapshot: EmbeddingsSnapshot = {
      version: 1,
      updatedAt: now,
      vectors: vectorEntries,
    };
    const embedBlob = new Blob([JSON.stringify(embedSnapshot)], { type: 'application/json' });
    await uploadMultipartFile(
      token,
      embeddingsMeta?.id
        ? { name: EMBEDDINGS_FILE_NAME }
        : { name: EMBEDDINGS_FILE_NAME, parents: [folderId] },
      embedBlob,
      embeddingsMeta?.id
    );
  }

  onSyncProgress?.('Sync complete', 5, 5);
  return {
    mergedNotes,
    mergedFolders,
    mergedPurgedIds,
    conflicts,
    newOutboxItems,
    snapshotHash: nextSnapshotHash,
    remoteModifiedTime: updatedRemoteModifiedTime,
    skippedUpload,
    syncedAt: now,
    uploadedFiles,
    downloadedFiles,
    deletedOrphans,
    quarantinedRecords,
  };
}
