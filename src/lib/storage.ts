import { del, get, set } from 'idb-keyval';
import type { AppSettings, FolderItem, Note, ShareTargetPayload } from '../types/note';

const NOTES_KEY = 'dropkeep-notes-v1';
const FOLDERS_KEY = 'dropkeep-folders-v1';
const SETTINGS_KEY = 'dropkeep-settings-v1';
const SHARE_TARGET_KEY = 'dropkeep-pending-share-target';
const BLOB_PREFIX = 'dropkeep-blob:';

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
};

export async function loadNotes(): Promise<Note[]> {
  const stored = await get<Note[]>(NOTES_KEY);
  return Array.isArray(stored) ? stored : [];
}

export async function saveNotes(notes: Note[]): Promise<void> {
  await set(NOTES_KEY, notes);
}

export async function loadFolders(): Promise<FolderItem[]> {
  const stored = await get<FolderItem[]>(FOLDERS_KEY);
  if (Array.isArray(stored) && stored.length > 0) {
    return stored;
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
