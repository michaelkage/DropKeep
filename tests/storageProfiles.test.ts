import { describe, expect, it } from 'vitest';
import {
  createStorageProfileId,
  getStorageKeyForProfile,
  LOCAL_STORAGE_PROFILE_ID,
} from '../src/lib/storage';

describe('account storage namespaces', () => {
  it('preserves the existing unscoped local profile keys', () => {
    expect(LOCAL_STORAGE_PROFILE_ID).toBe('local');
    expect(getStorageKeyForProfile(LOCAL_STORAGE_PROFILE_ID, 'dk:note:note-1')).toBe(
      'dk:note:note-1'
    );
  });

  it('derives stable profile IDs from provider subjects, not email addresses', () => {
    expect(createStorageProfileId('supabase', 'user-123')).toBe('supabase:user-123');
    expect(createStorageProfileId('neon', 'identity-456')).toBe('neon:identity-456');
    expect(() => createStorageProfileId('supabase', '   ')).toThrow();
  });

  it('isolates the same logical key across different accounts', () => {
    const key = 'dk:note:note-1';
    const first = getStorageKeyForProfile('supabase:user-a', key);
    const second = getStorageKeyForProfile('supabase:user-b', key);

    expect(first).not.toBe(second);
    expect(first).toContain(encodeURIComponent('supabase:user-a'));
    expect(second).toContain(encodeURIComponent('supabase:user-b'));
  });

  it('isolates all workspace data, including attachment blobs', () => {
    const profile = 'supabase:user-a';
    expect(getStorageKeyForProfile(profile, 'dropkeep-blob:photo-1')).not.toBe(
      getStorageKeyForProfile('supabase:user-b', 'dropkeep-blob:photo-1')
    );
    expect(getStorageKeyForProfile(profile, 'dk:sync-outbox-v1')).not.toBe(
      getStorageKeyForProfile('supabase:user-b', 'dk:sync-outbox-v1')
    );
  });
});
