import type { Attachment, FolderItem, Note } from '../types/note';

const DRIVE_API = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3';
const SYNC_FOLDER_NAME = 'DropKeep Sync';
const WORKSPACE_FILE_NAME = 'dropkeep-workspace.json';

export interface WorkspaceSnapshot {
  version: 1;
  exportedAt: number;
  notes: Note[];
  folders: FolderItem[];
}

export interface SyncResult {
  mergedNotes: Note[];
  mergedFolders: FolderItem[];
  syncedAt: number;
  uploadedFiles: number;
  downloadedFiles: number;
}

async function driveFetch(
  url: string,
  token: string,
  init?: RequestInit
): Promise<Response> {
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
  return res;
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

async function findWorkspaceFileId(token: string, folderId: string): Promise<string | null> {
  const q = encodeURIComponent(
    `name='${WORKSPACE_FILE_NAME}' and '${folderId}' in parents and trashed=false`
  );
  const res = await driveFetch(`${DRIVE_API}/files?q=${q}&fields=files(id,modifiedTime)`, token);
  if (!res.ok) {
    throw new Error(`Drive workspace lookup failed (${res.status}).`);
  }
  const data = (await res.json()) as { files?: Array<{ id: string }> };
  return data.files?.[0]?.id ?? null;
}

async function downloadWorkspaceFile(token: string, fileId: string): Promise<WorkspaceSnapshot | null> {
  const res = await driveFetch(`${DRIVE_API}/files/${fileId}?alt=media`, token);
  if (!res.ok) {
    if (res.status === 404) return null;
    throw new Error(`Failed to download workspace (${res.status}).`);
  }
  const text = await res.text();
  if (!text.trim()) return null;
  const parsed = JSON.parse(text) as Partial<WorkspaceSnapshot>;
  return {
    version: 1,
    exportedAt: parsed.exportedAt || Date.now(),
    notes: Array.isArray(parsed.notes) ? parsed.notes : [],
    folders: Array.isArray(parsed.folders) ? parsed.folders : [],
  };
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

export async function downloadDriveAttachment(token: string, driveFileId: string): Promise<Blob> {
  const res = await driveFetch(`${DRIVE_API}/files/${driveFileId}?alt=media`, token);
  if (!res.ok) {
    throw new Error(`Failed to download attachment (${res.status}).`);
  }
  return await res.blob();
}

function mergeNoteVersions(a: Note, b: Note): Note['history'] {
  const map = new Map<string, Note['history'][number]>();
  for (const h of [...(a.history || []), ...(b.history || [])]) {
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
      });
    }
  }
  return Array.from(map.values());
}

export function mergeNotesLWW(localNotes: Note[], remoteNotes: Note[]): Note[] {
  const map = new Map<string, Note>();
  for (const r of remoteNotes) {
    map.set(r.id, r);
  }
  for (const l of localNotes) {
    const r = map.get(l.id);
    if (!r) {
      map.set(l.id, l);
      continue;
    }
    const winner = l.updatedAt >= r.updatedAt ? l : r;
    const loser = winner === l ? r : l;
    map.set(l.id, {
      ...winner,
      history: mergeNoteVersions(winner, loser),
      attachments: mergeAttachments(winner.attachments, loser.attachments),
      embedding: winner.embedding || loser.embedding,
      embeddingTextHash: winner.embedding ? winner.embeddingTextHash : loser.embeddingTextHash,
    });
  }
  return Array.from(map.values()).sort((x, y) => y.updatedAt - x.updatedAt);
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

export async function syncWorkspaceWithDrive(params: {
  token: string;
  localNotes: Note[];
  localFolders: FolderItem[];
  getLocalBlob: (key: string) => Promise<Blob | undefined>;
  saveLocalBlob: (key: string, blob: Blob) => Promise<void>;
}): Promise<SyncResult> {
  const { token, localNotes, localFolders, getLocalBlob, saveLocalBlob } = params;
  const folderId = await ensureSyncFolder(token);
  const workspaceFileId = await findWorkspaceFileId(token, folderId);

  let remoteSnapshot: WorkspaceSnapshot | null = null;
  if (workspaceFileId) {
    remoteSnapshot = await downloadWorkspaceFile(token, workspaceFileId);
  }

  let mergedNotes = mergeNotesLWW(localNotes, remoteSnapshot?.notes || []);
  const mergedFolders = mergeFoldersLWW(localFolders, remoteSnapshot?.folders || []);

  let uploadedFiles = 0;
  let downloadedFiles = 0;

  // Sync attachments (upload missing driveFileId, download missing localBlobKey)
  mergedNotes = await Promise.all(
    mergedNotes.map(async (note) => {
      if (note.deletedAt) return note;
      let changed = false;
      const updatedAttachments = await Promise.all(
        (note.attachments || []).map(async (att) => {
          if (!att.driveFileId && att.localBlobKey) {
            const blob = await getLocalBlob(att.localBlobKey);
            if (blob) {
              const driveFileId = await uploadMultipartFile(
                token,
                {
                  name: `${note.id}_${att.id}_${att.name}`,
                  parents: [folderId],
                },
                blob
              );
              uploadedFiles += 1;
              changed = true;
              return { ...att, driveFileId };
            }
          } else if (att.driveFileId) {
            const localKey = att.localBlobKey || `att-${att.id}`;
            const existing = await getLocalBlob(localKey);
            if (!existing) {
              try {
                const downloaded = await downloadDriveAttachment(token, att.driveFileId);
                await saveLocalBlob(localKey, downloaded);
                downloadedFiles += 1;
                changed = true;
                return { ...att, localBlobKey: localKey };
              } catch (err) {
                console.warn('Could not download remote attachment:', att.name, err);
              }
            }
          }
          return att;
        })
      );
      return changed ? { ...note, attachments: updatedAttachments } : note;
    })
  );

  // Strip transient object URLs and large embeddings from remote JSON payload? Keep lightweight metadata + embeddings if small, or omit embeddings if workspace gets huge.
  // Actually keeping 768-float embeddings in JSON makes cross-device semantic search instant; for reasonable note counts it's tiny (~3KB/note).
  const snapshotToUpload: WorkspaceSnapshot = {
    version: 1,
    exportedAt: Date.now(),
    notes: mergedNotes.map((n) => ({
      ...n,
      attachments: (n.attachments || []).map((a) => ({
        id: a.id,
        name: a.name,
        mimeType: a.mimeType,
        size: a.size,
        localBlobKey: a.localBlobKey,
        driveFileId: a.driveFileId,
        createdAt: a.createdAt,
      })),
    })),
    folders: mergedFolders,
  };

  const jsonBlob = new Blob([JSON.stringify(snapshotToUpload)], { type: 'application/json' });
  await uploadMultipartFile(
    token,
    workspaceFileId
      ? { name: WORKSPACE_FILE_NAME }
      : { name: WORKSPACE_FILE_NAME, parents: [folderId] },
    jsonBlob,
    workspaceFileId
  );

  return {
    mergedNotes,
    mergedFolders,
    syncedAt: Date.now(),
    uploadedFiles,
    downloadedFiles,
  };
}
