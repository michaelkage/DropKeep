import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import type { FolderItem, Note, NoteVersion } from '../src/types/note';
import { exportWorkspaceZipArchive } from '../src/lib/workspaceExporter';

const makeNote = (id: string, overrides: Partial<Note> = {}): Note => ({
  id,
  title: id === 'trashed-note' ? 'Deleted research' : 'Launch plan',
  content: 'Keep this content intact.',
  folder: 'Projects/DropKeep',
  tags: ['release'],
  color: 'default',
  isPinned: false,
  isArchived: false,
  isLocked: false,
  attachments: [{
    id: `attachment-${id}`,
    name: `${id}.txt`,
    mimeType: 'text/plain',
    size: 4,
    localBlobKey: `blob-${id}`,
    driveFileId: `drive-${id}`,
    createdAt: 100,
  }],
  relatedNoteIds: [],
  history: [],
  createdAt: 100,
  updatedAt: 200,
  deletedAt: null,
  ...overrides,
});

describe('portable full workspace backup', () => {
  it('preserves trash, full history, folder records, tombstones and safe settings', async () => {
    const active = makeNote('active-note');
    const trashed = makeNote('trashed-note', { deletedAt: 300 });
    const history: NoteVersion[] = [{
      id: 'version-1',
      title: 'Original title',
      content: 'Original content',
      timestamp: 150,
      reason: 'manual',
    }];
    const folderRecords: FolderItem[] = [{
      id: 'folder-projects',
      name: 'Projects/DropKeep',
      createdAt: 50,
      updatedAt: 250,
      deletedAt: null,
    }];

    const archive = await exportWorkspaceZipArchive({
      notes: [active, trashed],
      folders: ['Projects/DropKeep'],
      folderRecords,
      settings: { theme: 'dark', proxyPin: 'never-export-this' },
      purgedNoteIds: { 'purged-note': 400 },
      includeTrash: true,
      readNoteHistory: async (id) => id === active.id ? history : [],
      readAttachmentBytes: async (key) => new TextEncoder().encode(key),
    });

    const zip = await JSZip.loadAsync(archive.blob);
    const snapshot = JSON.parse(await zip.file('dropkeep-workspace.json')!.async('string'));
    expect(snapshot.kind).toBe('full-backup');
    expect(snapshot.version).toBe(3);
    expect(snapshot.notes.map((note: Note) => note.id)).toEqual(['active-note', 'trashed-note']);
    expect(snapshot.notes[0].history).toEqual(history);
    expect(snapshot.notes[1].deletedAt).toBe(300);
    expect(snapshot.notes[0].attachments[0].driveFileId).toBeUndefined();
    expect(snapshot.folderRecords).toEqual(folderRecords);
    expect(snapshot.purgedNoteIds).toEqual({ 'purged-note': 400 });
    expect(snapshot.settings).toEqual({ theme: 'dark' });
    expect(snapshot.settings.proxyPin).toBeUndefined();
    expect(zip.file('attachments/active-note/active-note.txt')).not.toBeNull();
    expect(zip.file('attachments/trashed-note/trashed-note.txt')).not.toBeNull();
    expect(zip.file('Projects/DropKeep/Launch plan.md')).not.toBeNull();
    expect(zip.file('Projects/DropKeep/Deleted research.md')).toBeNull();
    expect(archive.exportedNotes).toBe(2);
    expect(archive.exportedAttachments).toBe(2);
  });

  it('never exports decrypted vault content or plaintext vault history', async () => {
    const vaultNote = makeNote('vault-note', {
      content: '[Encrypted Sacred Note]',
      isEncrypted: true,
      history: [{
        id: 'legacy-plaintext-version',
        title: 'Private title',
        content: 'Sensitive historical plaintext',
        timestamp: 150,
        reason: 'manual',
      }],
      encryptedPayload: {
        version: 1,
        iv: 'aW52YWxpZA==',
        salt: 'c2FsdA==',
        ciphertext: 'Y2lwaGVydGV4dA==',
      },
    });
    const archive = await exportWorkspaceZipArchive({
      notes: [vaultNote],
      folders: [],
      includeTrash: true,
      readNoteHistory: async () => vaultNote.history,
      readAttachmentBytes: async () => null,
    });
    const zip = await JSZip.loadAsync(archive.blob);
    const snapshot = JSON.parse(await zip.file('dropkeep-workspace.json')!.async('string'));
    expect(snapshot.notes[0].content).toBe('[Encrypted Sacred Note]');
    expect(snapshot.notes[0].history).toEqual([]);
    expect(JSON.stringify(snapshot)).not.toContain('Sensitive historical plaintext');
  });

  it('keeps selected-note exports lightweight and excludes trashed notes by default', async () => {
    const active = makeNote('active-note');
    const trashed = makeNote('trashed-note', { deletedAt: 300 });
    const archive = await exportWorkspaceZipArchive({
      notes: [active, trashed],
      folders: ['Projects/DropKeep'],
      readAttachmentBytes: async () => null,
    });
    const zip = await JSZip.loadAsync(archive.blob);
    const snapshot = JSON.parse(await zip.file('dropkeep-workspace.json')!.async('string'));
    expect(snapshot.notes.map((note: Note) => note.id)).toEqual(['active-note']);
    expect(snapshot.kind).toBe('full-backup');
    expect(archive.exportedNotes).toBe(1);
  });
});
