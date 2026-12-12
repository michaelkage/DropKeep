import { del, get, set } from 'idb-keyval';
import {
  createStorageProfileId,
  getActiveStorageProfile,
  getStorageKeyForProfile,
} from './storage';
import {
  validateSupabaseProjectConfig,
  type CloudConnectCredentials,
  type CloudIdentity,
  type CloudMutation,
  type CloudMutationResult,
  type CloudProviderAdapter,
  type CloudProviderHealth,
  type CloudProviderSession,
  type CloudRecord,
  type CloudSyncCursor,
  type CloudSyncPage,
  type CloudWorkspaceSummary,
  type SupabaseProjectConfig,
} from './cloudStorage';

const SESSION_KEY = 'dk:supabase-session-v1';
const BUCKET = 'dropkeep-attachments';
const PAGE_SIZE = 250;
const REFRESH_SKEW_MS = 60_000;

interface StoredSession {
  config: SupabaseProjectConfig;
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  identity: CloudIdentity;
}

export interface SupabaseSessionStore {
  load(profileId: string): Promise<StoredSession | undefined>;
  save(profileId: string, session: StoredSession): Promise<void>;
  clear(profileId: string): Promise<void>;
}

export const indexedDbSupabaseSessionStore: SupabaseSessionStore = {
  load(profileId) {
    return get<StoredSession>(getStorageKeyForProfile(profileId, SESSION_KEY));
  },
  save(profileId, session) {
    return set(getStorageKeyForProfile(profileId, SESSION_KEY), session);
  },
  clear(profileId) {
    return del(getStorageKeyForProfile(profileId, SESSION_KEY));
  },
};

interface SupabaseAuthResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  expires_at?: number;
  user: {
    id: string;
    email?: string;
    user_metadata?: Record<string, unknown>;
  };
}

interface SupabaseWorkspaceRow {
  id: string;
  name: string;
  owner_id: string;
  created_at: string;
  updated_at: string;
}

interface SupabaseMembershipRow {
  workspace_id: string;
  role: 'owner' | 'editor' | 'viewer';
  joined_at: string;
}

interface SupabaseRecordRow {
  record_kind: CloudRecord['kind'];
  record_id: string;
  payload: CloudRecord['payload'];
  version: number;
  updated_at: string;
  deleted_at: string | null;
}

export interface SupabaseAdapterOptions {
  fetch?: typeof fetch;
  sessionStore?: SupabaseSessionStore;
  now?: () => number;
  webSocketFactory?: (url: string) => WebSocket;
}

function asErrorMessage(value: unknown, fallback: string): string {
  if (value && typeof value === 'object') {
    const item = value as Record<string, unknown>;
    const message = item.message || item.msg || item.error_description || item.error;
    if (typeof message === 'string' && message.trim()) return message.slice(0, 500);
  }
  return fallback;
}

function toMillis(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function encodeObjectKey(objectKey: string): string {
  return objectKey.split('/').map(encodeURIComponent).join('/');
}

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

/**
 * Supabase adapter implemented against the stable Auth, PostgREST, Storage and
 * Realtime HTTP/WebSocket protocols. Auth refresh tokens are persisted only in
 * IndexedDB under the immutable Supabase subject profile, never localStorage.
 */
export class SupabaseCloudAdapter implements CloudProviderAdapter<SupabaseProjectConfig> {
  readonly id = 'supabase' as const;

  private readonly fetcher: typeof fetch;
  private readonly sessions: SupabaseSessionStore;
  private readonly now: () => number;
  private readonly socketFactory: (url: string) => WebSocket;
  private session: StoredSession | null = null;
  private profileId: string | null = null;
  private refreshInFlight: Promise<StoredSession> | null = null;

  constructor(options: SupabaseAdapterOptions = {}) {
    this.fetcher = options.fetch || fetch.bind(globalThis);
    this.sessions = options.sessionStore || indexedDbSupabaseSessionStore;
    this.now = options.now || Date.now;
    this.socketFactory = options.webSocketFactory || ((url) => new WebSocket(url));
  }

  async connect(
    config: SupabaseProjectConfig,
    credentials?: CloudConnectCredentials,
    signal?: AbortSignal
  ): Promise<CloudProviderSession> {
    const validated = validateSupabaseProjectConfig(config.projectUrl, config.publishableKey);
    if (!validated.valid || validated.value.projectUrl !== config.projectUrl ||
      validated.value.publishableKey !== config.publishableKey) {
      throw new Error(validated.valid ? 'Supabase configuration is not normalized.' : validated.error);
    }
    if (!credentials || credentials.provider !== 'supabase' || credentials.method !== 'password') {
      throw new Error('Supabase sign-in requires email and password credentials.');
    }
    const email = credentials.email.trim().toLowerCase();
    if (!email || email.length > 320 || !credentials.password) {
      throw new Error('Enter a valid email address and password.');
    }

    const response = await this.authRequest<SupabaseAuthResponse>(
      config,
      '/auth/v1/token?grant_type=password',
      {
        method: 'POST',
        body: JSON.stringify({ email, password: credentials.password }),
        signal,
      }
    );
    const session = this.toStoredSession(config, response);
    this.profileId = createStorageProfileId('supabase', session.identity.subject);
    this.session = session;
    await this.sessions.save(this.profileId, session);
    return this.toPublicSession(session);
  }

  async restoreSession(signal?: AbortSignal): Promise<CloudProviderSession | null> {
    const activeProfile = getActiveStorageProfile();
    if (!activeProfile.startsWith('supabase:')) return null;
    const stored = await this.sessions.load(activeProfile);
    if (!stored) return null;
    this.profileId = activeProfile;
    this.session = stored;
    try {
      await this.ensureFreshSession(signal);
      return this.session ? this.toPublicSession(this.session) : null;
    } catch (error) {
      // A temporary network failure must never erase a valid refresh token.
      // The caller can retry restoration when connectivity returns.
      throw error;
    }
  }

  async disconnect(): Promise<void> {
    const activeProfile = getActiveStorageProfile();
    const profileId = this.profileId ||
      (activeProfile.startsWith('supabase:') ? activeProfile : null);
    const session = this.session || (profileId ? await this.sessions.load(profileId) || null : null);
    if (session) {
      try {
        await this.fetcher(`${session.config.projectUrl}/auth/v1/logout`, {
          method: 'POST',
          headers: this.authHeaders(session.config, session.accessToken),
        });
      } finally {
        if (profileId) await this.sessions.clear(profileId);
        this.session = null;
        this.profileId = null;
      }
      return;
    }
    if (profileId) await this.sessions.clear(profileId);
    this.profileId = null;
  }

  async getIdentity(): Promise<CloudIdentity | null> {
    if (!this.session) return null;
    return { ...this.session.identity };
  }

  async listWorkspaces(signal?: AbortSignal): Promise<CloudWorkspaceSummary[]> {
    const session = await this.requireSession(signal);
    const memberships = await this.rest<SupabaseMembershipRow[]>(
      session,
      `/rest/v1/dropkeep_workspace_members?select=workspace_id,role,joined_at&user_id=eq.${encodeURIComponent(session.identity.subject)}`,
      { signal }
    );
    if (memberships.length === 0) return [];
    const ids = [...new Set(memberships.map((item) => item.workspace_id))];
    const filter = `in.(${ids.join(',')})`;
    const workspaces = await this.rest<SupabaseWorkspaceRow[]>(
      session,
      `/rest/v1/dropkeep_workspaces?select=id,name,owner_id,created_at,updated_at&id=${encodeURIComponent(filter)}`,
      { signal }
    );
    const membershipById = new Map(memberships.map((item) => [item.workspace_id, item]));
    return workspaces.flatMap((workspace) => {
      const membership = membershipById.get(workspace.id);
      if (!membership) return [];
      const createdAt = toMillis(workspace.created_at);
      const updatedAt = toMillis(workspace.updated_at);
      const joinedAt = toMillis(membership.joined_at);
      if (createdAt === null || updatedAt === null || joinedAt === null) return [];
      return [{
        id: workspace.id,
        name: workspace.name,
        ownerId: workspace.owner_id,
        role: membership.role,
        createdAt,
        updatedAt,
      }];
    });
  }

  async pullChanges(
    workspaceId: string,
    cursor: CloudSyncCursor | null,
    signal?: AbortSignal
  ): Promise<CloudSyncPage> {
    const session = await this.requireSession(signal);
    const rows = await this.rest<SupabaseRecordRow[]>(
      session,
      '/rest/v1/rpc/dropkeep_pull_changes',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          target_workspace_id: workspaceId,
          cursor_updated_at: cursor ? new Date(cursor.updatedAt).toISOString() : null,
          cursor_record_key: cursor?.recordId || null,
          page_size: PAGE_SIZE + 1,
        }),
        signal,
      }
    );
    const hasMore = rows.length > PAGE_SIZE;
    const pageRows = hasMore ? rows.slice(0, PAGE_SIZE) : rows;
    const records: CloudRecord[] = pageRows.map((row) => {
      const updatedAt = toMillis(row.updated_at);
      const deletedAt = toMillis(row.deleted_at);
      if (updatedAt === null) throw new Error('Supabase returned a record without a valid update timestamp.');
      return {
        id: row.record_id,
        workspaceId,
        kind: row.record_kind,
        payload: row.payload,
        updatedAt,
        version: Number(row.version),
        deletedAt,
      };
    });
    const last = records[records.length - 1];
    return {
      records,
      nextCursor: last
        ? { updatedAt: last.updatedAt, recordId: `${last.kind}:${last.id}` }
        : null,
      hasMore,
    };
  }

  async pushMutations(
    workspaceId: string,
    mutations: CloudMutation[],
    signal?: AbortSignal
  ): Promise<CloudMutationResult> {
    const session = await this.requireSession(signal);
    const result = await this.rest<{
      acceptedOperationIds?: string[];
      rejected?: CloudMutationResult['rejected'];
      serverTime?: number;
    }>(
      session,
      '/rest/v1/rpc/dropkeep_apply_mutations',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target_workspace_id: workspaceId, mutations }),
        signal,
      }
    );
    return {
      acceptedOperationIds: Array.isArray(result.acceptedOperationIds) ? result.acceptedOperationIds : [],
      rejected: Array.isArray(result.rejected) ? result.rejected : [],
      serverTime: Number(result.serverTime) || this.now(),
    };
  }

  async uploadAttachment(
    workspaceId: string,
    attachmentId: string,
    blob: Blob,
    signal?: AbortSignal
  ): Promise<{ objectKey: string; contentType: string; size: number; etag?: string }> {
    const session = await this.requireSession(signal);
    const objectKey = `${workspaceId}/${attachmentId}`;
    const path = encodeObjectKey(objectKey);
    const upload = await this.fetcher(
      `${session.config.projectUrl}/storage/v1/object/${BUCKET}/${path}`,
      {
        method: 'POST',
        headers: {
          ...this.authHeaders(session.config, session.accessToken),
          'Content-Type': blob.type || 'application/octet-stream',
          'x-upsert': 'true',
        },
        body: blob,
        signal,
      }
    );
    if (!upload.ok) throw new Error(asErrorMessage(await this.readBody(upload), 'Attachment upload failed.'));

    const metadata = await this.fetcher(`${session.config.projectUrl}/rest/v1/dropkeep_attachments`, {
      method: 'POST',
      headers: {
        ...this.authHeaders(session.config, session.accessToken),
        'Content-Type': 'application/json',
        Prefer: 'resolution=merge-duplicates,return=minimal',
      },
      body: JSON.stringify([{
        workspace_id: workspaceId,
        attachment_id: attachmentId,
        object_key: objectKey,
        content_type: blob.type || 'application/octet-stream',
        size_bytes: blob.size,
      }]),
      signal,
    });
    if (!metadata.ok) {
      // Do not delete the object here: x-upsert may have replaced an existing
      // object already referenced by a note. Orphan cleanup is a separate,
      // metadata-aware maintenance operation.
      throw new Error(asErrorMessage(await this.readBody(metadata), 'Attachment metadata registration failed.'));
    }
    const etag = upload.headers.get('ETag') || undefined;
    return {
      objectKey,
      contentType: blob.type || 'application/octet-stream',
      size: blob.size,
      ...(etag ? { etag } : {}),
    };
  }

  async downloadAttachment(workspaceId: string, objectKey: string, signal?: AbortSignal): Promise<Blob> {
    const session = await this.requireSession(signal);
    if (!objectKey.startsWith(`${workspaceId}/`)) {
      throw new Error('Attachment object key is outside the selected workspace.');
    }
    const response = await this.fetcher(
      `${session.config.projectUrl}/storage/v1/object/authenticated/${BUCKET}/${encodeObjectKey(objectKey)}`,
      { headers: this.authHeaders(session.config, session.accessToken), signal }
    );
    if (!response.ok) throw new Error(asErrorMessage(await this.readBody(response), 'Attachment download failed.'));
    return response.blob();
  }

  subscribeWorkspace(
    workspaceId: string,
    onChange: (cursorHint?: CloudSyncCursor) => void,
    onError?: (error: Error) => void
  ): () => void {
    let cancelled = false;
    let socket: WebSocket | null = null;
    let heartbeat: ReturnType<typeof setInterval> | null = null;
    const close = () => {
      if (heartbeat) clearInterval(heartbeat);
      heartbeat = null;
      if (socket && socket.readyState < WebSocket.CLOSING) socket.close(1000, 'unsubscribed');
      socket = null;
    };

    void this.requireSession().then((session) => {
      if (cancelled) return;
      const realtimeUrl = new URL('/realtime/v1/websocket', session.config.projectUrl);
      realtimeUrl.protocol = realtimeUrl.protocol === 'https:' ? 'wss:' : 'ws:';
      realtimeUrl.searchParams.set('apikey', session.config.publishableKey);
      realtimeUrl.searchParams.set('vsn', '1.0.0');
      socket = this.socketFactory(realtimeUrl.toString());
      socket.onopen = () => {
        if (!socket || cancelled) return;
        socket.send(JSON.stringify({
          topic: `realtime:dropkeep:${workspaceId}`,
          event: 'phx_join',
          payload: {
            access_token: session.accessToken,
            config: {
              broadcast: { ack: false, self: false },
              presence: { key: '' },
              postgres_changes: [{
                event: '*',
                schema: 'public',
                table: 'dropkeep_records',
                filter: `workspace_id=eq.${workspaceId}`,
              }],
            },
          },
          ref: '1',
        }));
        heartbeat = setInterval(() => {
          if (socket?.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({
              topic: 'phoenix',
              event: 'heartbeat',
              payload: {},
              ref: String(this.now()),
            }));
          }
        }, 25_000);
      };
      socket.onmessage = (event) => {
        try {
          const message = JSON.parse(String(event.data)) as { event?: string; payload?: { data?: unknown } };
          if (message.event === 'postgres_changes' || message.payload?.data) onChange();
        } catch {
          onError?.(new Error('Supabase Realtime sent an unreadable event.'));
        }
      };
      socket.onerror = () => onError?.(new Error('Supabase Realtime connection failed.'));
      socket.onclose = (event) => {
        close();
        if (!cancelled && event.code !== 1000) onError?.(new Error('Supabase Realtime connection closed.'));
      };
    }).catch((error) => {
      if (!cancelled) onError?.(error instanceof Error ? error : new Error('Supabase subscription failed.'));
    });

    return () => {
      cancelled = true;
      close();
    };
  }

  async healthCheck(signal?: AbortSignal): Promise<CloudProviderHealth> {
    try {
      const session = await this.requireSession(signal);
      await this.authRequest(session.config, '/auth/v1/user', {
        method: 'GET',
        headers: { Authorization: `Bearer ${session.accessToken}` },
        signal,
      });
      return { connected: true, authenticated: true, checkedAt: this.now() };
    } catch (error) {
      if (isAbort(error)) throw error;
      return {
        connected: false,
        authenticated: false,
        checkedAt: this.now(),
        message: error instanceof Error ? error.message : 'Supabase health check failed.',
      };
    }
  }

  private toStoredSession(config: SupabaseProjectConfig, response: SupabaseAuthResponse): StoredSession {
    if (!response.user?.id || !response.access_token || !response.refresh_token) {
      throw new Error('Supabase Auth returned an incomplete session.');
    }
    const displayName = response.user.user_metadata?.full_name ||
      response.user.user_metadata?.name ||
      null;
    return {
      config,
      accessToken: response.access_token,
      refreshToken: response.refresh_token,
      expiresAt: (response.expires_at ? response.expires_at * 1000 : this.now() + response.expires_in * 1000),
      identity: {
        provider: 'supabase',
        subject: response.user.id,
        email: response.user.email || null,
        displayName: typeof displayName === 'string' ? displayName : null,
      },
    };
  }

  private toPublicSession(session: StoredSession): CloudProviderSession {
    return {
      identity: { ...session.identity },
      sessionHandle: this.profileId || createStorageProfileId('supabase', session.identity.subject),
      expiresAt: session.expiresAt,
    };
  }

  private authHeaders(config: SupabaseProjectConfig, accessToken?: string): HeadersInit {
    return {
      apikey: config.publishableKey,
      Authorization: `Bearer ${accessToken || config.publishableKey}`,
    };
  }

  private async authRequest<T = unknown>(
    config: SupabaseProjectConfig,
    path: string,
    init: RequestInit
  ): Promise<T> {
    const response = await this.fetcher(`${config.projectUrl}${path}`, {
      ...init,
      headers: {
        apikey: config.publishableKey,
        'Content-Type': 'application/json',
        ...(init.headers || {}),
      },
    });
    const body = await this.readBody(response);
    if (!response.ok) throw new Error(asErrorMessage(body, `Supabase Auth request failed (${response.status}).`));
    return body as T;
  }

  private async readBody(response: Response): Promise<unknown> {
    const text = await response.text();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  private async ensureFreshSession(signal?: AbortSignal): Promise<StoredSession> {
    if (!this.session || !this.profileId) throw new Error('Connect a Supabase account first.');
    if (this.session.expiresAt > this.now() + REFRESH_SKEW_MS) return this.session;
    if (this.refreshInFlight) return this.refreshInFlight;

    const currentSession = this.session;
    const currentProfileId = this.profileId;
    const refresh = (async () => {
      const response = await this.authRequest<SupabaseAuthResponse>(
        currentSession.config,
        '/auth/v1/token?grant_type=refresh_token',
        {
          method: 'POST',
          body: JSON.stringify({ refresh_token: currentSession.refreshToken }),
          signal,
        }
      );
      const refreshedSession = this.toStoredSession(currentSession.config, response);
      if (refreshedSession.identity.subject !== currentSession.identity.subject) {
        throw new Error('Supabase refresh returned a different user identity; refusing to switch account profiles.');
      }
      if (this.profileId !== currentProfileId || this.session !== currentSession) {
        throw new DOMException('Supabase session changed while refreshing.', 'AbortError');
      }
      this.session = refreshedSession;
      await this.sessions.save(currentProfileId, refreshedSession);
      return refreshedSession;
    })();

    this.refreshInFlight = refresh;
    try {
      return await refresh;
    } finally {
      if (this.refreshInFlight === refresh) this.refreshInFlight = null;
    }
  }

  private async requireSession(signal?: AbortSignal): Promise<StoredSession> {
    return this.ensureFreshSession(signal);
  }

  private async rest<T>(
    session: StoredSession,
    path: string,
    init: RequestInit = {}
  ): Promise<T> {
    const response = await this.fetcher(`${session.config.projectUrl}${path}`, {
      ...init,
      headers: {
        ...this.authHeaders(session.config, session.accessToken),
        ...(init.headers || {}),
      },
    });
    const body = await this.readBody(response);
    if (!response.ok) throw new Error(asErrorMessage(body, `Supabase request failed (${response.status}).`));
    return body as T;
  }

}
