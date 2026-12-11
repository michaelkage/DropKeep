import { describe, expect, it } from 'vitest';
import type { Note } from '../src/types/note';
import {
  createCloudFolderRecord,
  createCloudHistoryRecord,
  createCloudNoteRecord,
  toCloudNotePayload,
  validateNeonApiConfig,
  validateSupabaseProjectConfig,
} from '../src/lib/cloudStorage';

const note = (overrides: Partial<Note> = {}): Note => ({
  id: 'note-1',
  title: 'Cloud note',
  content: 'Keep this local-first.',
  folder: 'Inbox',
  tags: [],
  color: 'default',
  isPinned: false,
  isArchived: false,
  isLocked: false,
  attachments: [],
  relatedNoteIds: [],
  history: [],
  createdAt: 100,
  updatedAt: 200,
  ...overrides,
});

function legacyJwt(role: string): string {
  const payload = btoa(JSON.stringify({ role })).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
  return `eyJhbGciOiJIUzI1NiJ9.${payload}.signature`;
}

describe('cloud storage contract and configuration', () => {
  it('accepts Supabase publishable keys and normalizes the project origin', () => {
    expect(
      validateSupabaseProjectConfig('https://project.supabase.co/', 'sb_publishable_abc123')
    ).toEqual({
      valid: true,
      value: {
        provider: 'supabase',
        projectUrl: 'https://project.supabase.co',
        publishableKey: 'sb_publishable_abc123',
      },
    });
  });

  it('accepts legacy anon keys but rejects service-role and secret keys', () => {
    expect(validateSupabaseProjectConfig('https://project.supabase.co', legacyJwt('anon')).valid).toBe(true);
    expect(validateSupabaseProjectConfig('https://project.supabase.co', legacyJwt('service_role')).valid).toBe(false);
    expect(validateSupabaseProjectConfig('https://project.supabase.co', 'sb_secret_do_not_use').valid).toBe(false);
  });

  it('rejects unsafe Supabase URLs and malformed keys', () => {
    expect(validateSupabaseProjectConfig('http://project.supabase.co', 'sb_publishable_abc').valid).toBe(false);
    expect(validateSupabaseProjectConfig('https://project.supabase.co/rest/v1', 'sb_publishable_abc').valid).toBe(false);
    expect(validateSupabaseProjectConfig('https://project.supabase.co', 'not-a-key').valid).toBe(false);
  });

  it('accepts local development origins without permitting insecure public origins', () => {
    expect(validateSupabaseProjectConfig('http://localhost:54321', 'sb_publishable_local').valid).toBe(true);
    expect(validateNeonApiConfig('http://127.0.0.1:3000').valid).toBe(true);
    expect(validateNeonApiConfig('http://api.example.com').valid).toBe(false);
  });

  it('rejects Neon database URLs because the browser must only receive the API origin', () => {
    expect(validateNeonApiConfig('postgres://user:password@host/db').valid).toBe(false);
    expect(validateNeonApiConfig('https://api.example.com/v1').valid).toBe(false);
  });

  it('keeps Local-only notes out of every cloud record', () => {
    const local = note({ isLocalOnly: true });
    expect(toCloudNotePayload(local)).toBeNull();
    expect(createCloudNoteRecord('workspace-1', local, 1)).toBeNull();
  });

  it('removes local attachment pointers and derived embeddings from cloud payloads', () => {
    const attachmentNote = note({
        embedding: [0.1, 0.2],
        embeddingTextHash: 'derived',
        attachments: [
          {
            id: 'attachment-1',
            name: 'photo.png',
            mimeType: 'image/png',
            size: 10,
            localBlobKey: 'device-blob-key',
            driveFileId: 'google-drive-file-id',
            createdAt: 150,
          },
        ],
      });
    expect(toCloudNotePayload(attachmentNote)).toBeNull();

    const payload = toCloudNotePayload(attachmentNote, {
      'attachment-1': 'workspace-1/attachments/attachment-1',
    }) as Record<string, unknown>;

    expect(payload.embedding).toBeUndefined();
    expect(payload.history).toBeUndefined();
    expect(payload.embeddingTextHash).toBeUndefined();
    expect(payload.attachments).toEqual([
      {
        id: 'attachment-1',
        name: 'photo.png',
        mimeType: 'image/png',
        size: 10,
        createdAt: 150,
        objectKey: 'workspace-1/attachments/attachment-1',
      },
    ]);
  });

  it('creates normalized records for notes, folders and immutable note history', () => {
    const noteRecord = createCloudNoteRecord('workspace-1', note(), 2);
    const folderRecord = createCloudFolderRecord('workspace-1', {
      id: 'folder-1',
      name: 'Work',
      createdAt: 100,
      updatedAt: 150,
    }, 1);
    const historyRecord = createCloudHistoryRecord('workspace-1', 'note-1', {
      id: 'version-1',
      title: 'Old title',
      content: 'Old content',
      timestamp: 120,
      reason: 'manual',
    }, 1);

    expect(noteRecord?.kind).toBe('note');
    expect(folderRecord.kind).toBe('folder');
    expect(historyRecord.id).toBe('note-1:version-1');
    expect(historyRecord.kind).toBe('note-version');
  });
});
