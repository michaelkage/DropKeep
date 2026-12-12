/**
 * Provider-neutral cloud storage contract.
 *
 * This module deliberately contains no SDK imports. Browser-safe providers (Supabase)
 * and API-backed providers (Neon) can implement the same contract without leaking
 * provider credentials or database details into the workspace store.
 */

import type { FolderItem, Note, NoteVersion } from '../types/note';

export type CloudProviderId = 'supabase' | 'neon';

export type CloudJson =
  | string
  | number
  | boolean
  | null
  | CloudJson[]
  | { [key: string]: CloudJson };

export type CloudWorkspaceRole = 'owner' | 'editor' | 'viewer';

export interface CloudIdentity {
  provider: CloudProviderId;
  subject: string;
  email: string | null;
  displayName: string | null;
}

export interface CloudWorkspaceSummary {
  id: string;
  name: string;
  ownerId: string;
  role: CloudWorkspaceRole;
  createdAt: number;
  updatedAt: number;
}

export interface CloudWorkspaceMembership {
  workspaceId: string;
  userId: string;
  role: CloudWorkspaceRole;
  joinedAt: number;
}

export type CloudRecordKind = 'note' | 'folder' | 'note-version' | 'tombstone';

export interface CloudRecord {
  id: string;
  workspaceId: string;
  kind: CloudRecordKind;
  payload: CloudJson;
  updatedAt: number;
  version: number;
  deletedAt: number | null;
}

export interface CloudMutation {
  /** Stable UUID generated once and retained across retries. */
  operationId: string;
  /** Stable installation identifier, not a user identifier. */
  deviceId: string;
  workspaceId: string;
  entityKind: CloudRecordKind;
  entityId: string;
  operation: 'upsert' | 'delete';
  occurredAt: number;
  /** Omitted for tombstone-only deletes. */
  payload?: CloudJson;
}

export interface CloudSyncCursor {
  updatedAt: number;
  /** Composite key in database sort order: "<record-kind>:<record-id>". */
  recordId: string;
}

export interface CloudSyncPage {
  records: CloudRecord[];
  nextCursor: CloudSyncCursor | null;
  hasMore: boolean;
}

export interface CloudMutationResult {
  acceptedOperationIds: string[];
  rejected: Array<{ operationId: string; reason: string; retryable: boolean }>;
  serverTime: number;
}

export interface CloudAttachmentObject {
  objectKey: string;
  contentType: string;
  size: number;
  etag?: string;
}

export interface CloudProviderHealth {
  connected: boolean;
  authenticated: boolean;
  checkedAt: number;
  message?: string;
}

export interface CloudProviderSession {
  identity: CloudIdentity;
  /** Opaque provider-owned session state. Never export this in a workspace backup. */
  sessionHandle: string;
  expiresAt: number | null;
}

export interface SupabasePasswordCredentials {
  provider: 'supabase';
  method: 'password';
  email: string;
  password: string;
}

export type CloudConnectCredentials = SupabasePasswordCredentials;

export interface SupabaseProjectConfig {
  provider: 'supabase';
  projectUrl: string;
  publishableKey: string;
}

export interface NeonApiConfig {
  provider: 'neon';
  apiOrigin: string;
}

export type CloudProviderConfig = SupabaseProjectConfig | NeonApiConfig;

export interface CloudProviderAdapter<C extends CloudProviderConfig = CloudProviderConfig> {
  readonly id: CloudProviderId;
  connect(
    config: C,
    credentials?: CloudConnectCredentials,
    signal?: AbortSignal
  ): Promise<CloudProviderSession>;
  restoreSession(signal?: AbortSignal): Promise<CloudProviderSession | null>;
  disconnect(): Promise<void>;
  getIdentity(): Promise<CloudIdentity | null>;
  listWorkspaces(signal?: AbortSignal): Promise<CloudWorkspaceSummary[]>;
  pullChanges(
    workspaceId: string,
    cursor: CloudSyncCursor | null,
    signal?: AbortSignal
  ): Promise<CloudSyncPage>;
  pushMutations(
    workspaceId: string,
    mutations: CloudMutation[],
    signal?: AbortSignal
  ): Promise<CloudMutationResult>;
  uploadAttachment(
    workspaceId: string,
    attachmentId: string,
    blob: Blob,
    signal?: AbortSignal
  ): Promise<CloudAttachmentObject>;
  downloadAttachment(
    workspaceId: string,
    objectKey: string,
    signal?: AbortSignal
  ): Promise<Blob>;
  subscribeWorkspace(
    workspaceId: string,
    onChange: (cursorHint?: CloudSyncCursor) => void,
    onError?: (error: Error) => void
  ): () => void;
  healthCheck(signal?: AbortSignal): Promise<CloudProviderHealth>;
}

export type ConfigValidationResult<T> =
  | { valid: true; value: T }
  | { valid: false; error: string };

function isLocalHostname(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

function isPrivilegedSupabaseKey(key: string): boolean {
  if (/^sb_secret_/i.test(key)) return true;
  const parts = key.split('.');
  if (parts.length !== 3) return false;

  try {
    const normalized = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
    const payload = JSON.parse(atob(padded)) as { role?: unknown };
    return payload.role === 'service_role';
  } catch {
    return false;
  }
}

/**
 * Supabase publishable keys (and legacy anon JWTs) are designed for browser use.
 * Secret/service-role keys are rejected because GitHub Pages ships all frontend
 * configuration to every visitor.
 */
export function validateSupabaseProjectConfig(
  projectUrlInput: string,
  publishableKeyInput: string
): ConfigValidationResult<SupabaseProjectConfig> {
  const projectUrl = projectUrlInput.trim().replace(/\/+$/, '');
  const publishableKey = publishableKeyInput.trim();

  if (!projectUrl || !publishableKey) {
    return { valid: false, error: 'Enter both the Supabase project URL and publishable key.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(projectUrl);
  } catch {
    return { valid: false, error: 'The Supabase project URL is not valid.' };
  }

  if (
    (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocalHostname(parsed.hostname))) ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    parsed.pathname !== '/'
  ) {
    return {
      valid: false,
      error: 'Use an HTTPS Supabase project origin without credentials, paths, query strings or fragments.',
    };
  }

  if (isPrivilegedSupabaseKey(publishableKey)) {
    return {
      valid: false,
      error: 'This is a secret or service-role key. Use the project publishable key instead.',
    };
  }

  const isNewPublishableKey = /^sb_publishable_[A-Za-z0-9_-]+$/.test(publishableKey);
  const isLegacyAnonJwt =
    publishableKey.split('.').length === 3 &&
    (() => {
      try {
        const payload = publishableKey.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
        const decoded = JSON.parse(atob(payload.padEnd(Math.ceil(payload.length / 4) * 4, '='))) as {
          role?: unknown;
        };
        return decoded.role === 'anon';
      } catch {
        return false;
      }
    })();

  if (!isNewPublishableKey && !isLegacyAnonJwt) {
    return {
      valid: false,
      error: 'The key format is not a Supabase publishable key or legacy anon key.',
    };
  }

  return {
    valid: true,
    value: { provider: 'supabase', projectUrl: parsed.origin, publishableKey },
  };
}

export function validateNeonApiConfig(
  apiOriginInput: string
): ConfigValidationResult<NeonApiConfig> {
  const apiOrigin = apiOriginInput.trim().replace(/\/+$/, '');
  if (!apiOrigin) return { valid: false, error: 'Enter the URL of your DropKeep API.' };

  let parsed: URL;
  try {
    parsed = new URL(apiOrigin);
  } catch {
    return { valid: false, error: 'The DropKeep API URL is not valid.' };
  }

  if (
    (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocalHostname(parsed.hostname))) ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    parsed.pathname !== '/'
  ) {
    return {
      valid: false,
      error: 'Use an HTTPS API origin without credentials, paths, query strings or fragments.',
    };
  }

  return { valid: true, value: { provider: 'neon', apiOrigin: parsed.origin } };
}

/**
 * Build a provider payload only after every attachment has been uploaded.
 * A note with missing remote object keys is withheld rather than synced with
 * broken attachment references. Device-local and Google Drive pointers never
 * cross this provider boundary.
 */
export function toCloudNotePayload(
  note: Note,
  attachmentObjectKeys: Record<string, string> = {}
): CloudJson | null {
  if (note.isLocalOnly) return null;

  const sourceAttachments = note.attachments || [];
  if (sourceAttachments.some((attachment) => !attachmentObjectKeys[attachment.id]?.trim())) {
    return null;
  }

  const attachments = sourceAttachments.map((attachment) => {
    const { localBlobKey: _localBlobKey, driveFileId: _driveFileId, ...portable } = attachment;
    return { ...portable, objectKey: attachmentObjectKeys[attachment.id] };
  });

  const {
    isLocalOnly: _isLocalOnly,
    history: _history,
    embedding: _embedding,
    embeddingTextHash: _embeddingTextHash,
    takeoutSourceHash: _takeoutSourceHash,
    ...portableNote
  } = note;

  return JSON.parse(JSON.stringify({ ...portableNote, attachments })) as CloudJson;
}

export function createCloudNoteRecord(
  workspaceId: string,
  note: Note,
  version: number,
  attachmentObjectKeys: Record<string, string> = {}
): CloudRecord | null {
  const payload = toCloudNotePayload(note, attachmentObjectKeys);
  if (!payload) return null;
  return {
    id: note.id,
    workspaceId,
    kind: 'note',
    payload,
    updatedAt: note.updatedAt,
    version,
    deletedAt: note.deletedAt ?? null,
  };
}

export function createCloudFolderRecord(
  workspaceId: string,
  folder: FolderItem,
  version: number
): CloudRecord {
  return {
    id: folder.id,
    workspaceId,
    kind: 'folder',
    payload: JSON.parse(JSON.stringify(folder)) as CloudJson,
    updatedAt: folder.updatedAt,
    version,
    deletedAt: folder.deletedAt ?? null,
  };
}

export function createCloudHistoryRecord(
  workspaceId: string,
  noteId: string,
  history: NoteVersion,
  version: number
): CloudRecord {
  return {
    id: `${noteId}:${history.id}`,
    workspaceId,
    kind: 'note-version',
    payload: JSON.parse(JSON.stringify(history)) as CloudJson,
    updatedAt: history.timestamp,
    version,
    deletedAt: null,
  };
}
