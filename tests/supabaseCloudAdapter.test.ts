import { describe, expect, it, vi } from 'vitest';
import {
  SupabaseCloudAdapter,
  type SupabaseSessionStore,
} from '../src/lib/supabaseCloudAdapter';
import type { SupabaseProjectConfig } from '../src/lib/cloudStorage';

const config: SupabaseProjectConfig = {
  provider: 'supabase',
  projectUrl: 'https://project.supabase.co',
  publishableKey: 'sb_publishable_test-key',
};

const credentials = {
  provider: 'supabase' as const,
  method: 'password' as const,
  email: 'person@example.com',
  password: 'not-a-real-password',
};

function authResponse(overrides: Record<string, unknown> = {}) {
  return {
    access_token: 'access-token',
    refresh_token: 'refresh-token',
    expires_in: 3600,
    expires_at: 3600,
    user: {
      id: 'f2cce12e-6dd8-44ce-9b1a-1d7fb06dca30',
      email: 'person@example.com',
      user_metadata: { full_name: 'DropKeep User' },
    },
    ...overrides,
  };
}

function createSessionStore(): SupabaseSessionStore & { values: Map<string, unknown> } {
  const values = new Map<string, unknown>();
  return {
    values,
    async load(profileId) {
      return values.get(profileId) as Awaited<ReturnType<SupabaseSessionStore['load']>>;
    },
    async save(profileId, session) {
      values.set(profileId, structuredClone(session));
    },
    async clear(profileId) {
      values.delete(profileId);
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('Supabase cloud adapter', () => {
  it('signs in with password auth and persists refresh tokens under the provider subject', async () => {
    const sessions = createSessionStore();
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => jsonResponse(authResponse()));
    const fetcher = fetchMock as unknown as typeof fetch;
    const adapter = new SupabaseCloudAdapter({
      fetch: fetcher,
      sessionStore: sessions,
      now: () => 1_000,
    });

    const result = await adapter.connect(config, credentials);
    expect(result.identity).toMatchObject({
      provider: 'supabase',
      subject: 'f2cce12e-6dd8-44ce-9b1a-1d7fb06dca30',
      email: 'person@example.com',
      displayName: 'DropKeep User',
    });
    expect(result.sessionHandle).toBe('supabase:f2cce12e-6dd8-44ce-9b1a-1d7fb06dca30');
    expect(sessions.values.has(result.sessionHandle)).toBe(true);
    expect(String(fetchMock.mock.calls[0][0])).toContain('/auth/v1/token?grant_type=password');
  });

  it('maps stable cursor pages and returns a null cursor for an empty page', async () => {
    const sessions = createSessionStore();
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/auth/v1/token')) return jsonResponse(authResponse());
      if (url.includes('/rpc/dropkeep_pull_changes')) {
        return jsonResponse([{
          record_kind: 'note',
          record_id: 'note-1',
          payload: { id: 'note-1', title: 'Remote' },
          version: 2,
          updated_at: '2026-12-12T12:00:00.000Z',
          deleted_at: null,
        }]);
      }
      throw new Error(`Unexpected request: ${url}`);
    }) as unknown as typeof fetch;
    const adapter = new SupabaseCloudAdapter({ fetch: fetcher, sessionStore: sessions, now: () => 1_000 });
    await adapter.connect(config, credentials);

    const page = await adapter.pullChanges('workspace-1', null);
    expect(page.records).toHaveLength(1);
    expect(page.records[0]).toMatchObject({
      id: 'note-1',
      kind: 'note',
      version: 2,
      deletedAt: null,
    });
    expect(page.nextCursor).toEqual({
      updatedAt: Date.parse('2026-12-12T12:00:00.000Z'),
      recordId: 'note:note-1',
    });

    const emptyFetcher = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/auth/v1/token')) return jsonResponse(authResponse());
      return jsonResponse([]);
    }) as unknown as typeof fetch;
    const emptyAdapter = new SupabaseCloudAdapter({
      fetch: emptyFetcher,
      sessionStore: createSessionStore(),
      now: () => 1_000,
    });
    await emptyAdapter.connect(config, credentials);
    const empty = await emptyAdapter.pullChanges('workspace-1', {
      updatedAt: 200,
      recordId: 'note:old-note',
    });
    expect(empty).toEqual({ records: [], nextCursor: null, hasMore: false });
  });

  it('maps workspace membership to workspace summaries without email-based identity matching', async () => {
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/auth/v1/token')) return jsonResponse(authResponse());
      if (url.includes('/dropkeep_workspace_members')) {
        expect(url).toContain('user_id=eq.f2cce12e-6dd8-44ce-9b1a-1d7fb06dca30');
        return jsonResponse([{
          workspace_id: 'workspace-1',
          role: 'owner',
          joined_at: '2026-12-01T00:00:00.000Z',
        }]);
      }
      if (url.includes('/dropkeep_workspaces')) {
        return jsonResponse([{
          id: 'workspace-1',
          name: 'Personal',
          owner_id: 'f2cce12e-6dd8-44ce-9b1a-1d7fb06dca30',
          created_at: '2026-12-01T00:00:00.000Z',
          updated_at: '2026-12-02T00:00:00.000Z',
        }]);
      }
      throw new Error(`Unexpected request: ${url}`);
    }) as unknown as typeof fetch;
    const adapter = new SupabaseCloudAdapter({
      fetch: fetcher,
      sessionStore: createSessionStore(),
      now: () => 1_000,
    });
    await adapter.connect(config, credentials);

    await expect(adapter.listWorkspaces()).resolves.toEqual([{
      id: 'workspace-1',
      name: 'Personal',
      ownerId: 'f2cce12e-6dd8-44ce-9b1a-1d7fb06dca30',
      role: 'owner',
      createdAt: Date.parse('2026-12-01T00:00:00.000Z'),
      updatedAt: Date.parse('2026-12-02T00:00:00.000Z'),
    }]);
  });

  it('sends mutation batches through the validated server RPC', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/auth/v1/token')) return jsonResponse(authResponse());
      return jsonResponse({
        acceptedOperationIds: ['7c3f7e0c-2d1a-4a4e-9a4a-3b1a3f6f8e10'],
        rejected: [],
        serverTime: 1_800_000_000_000,
      });
    });
    const fetcher = fetchMock as unknown as typeof fetch;
    const adapter = new SupabaseCloudAdapter({
      fetch: fetcher,
      sessionStore: createSessionStore(),
      now: () => 1_000,
    });
    await adapter.connect(config, credentials);

    const mutations = [{
      operationId: '7c3f7e0c-2d1a-4a4e-9a4a-3b1a3f6f8e10',
      deviceId: 'device-1',
      workspaceId: 'workspace-1',
      entityKind: 'note' as const,
      entityId: 'note-1',
      operation: 'upsert' as const,
      occurredAt: 100,
      payload: { id: 'note-1', title: 'Local' },
    }];
    await expect(adapter.pushMutations('workspace-1', mutations)).resolves.toMatchObject({
      acceptedOperationIds: [mutations[0].operationId],
      rejected: [],
      serverTime: 1_800_000_000_000,
    });
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/rpc/dropkeep_apply_mutations'))).toBe(true);
  });

  it('serializes concurrent refreshes so a rotating refresh token is only used once', async () => {
    const sessions = createSessionStore();
    let refreshCalls = 0;
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('grant_type=password')) {
        return jsonResponse(authResponse({ expires_at: 1 }));
      }
      if (url.includes('grant_type=refresh_token')) {
        refreshCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 0));
        return jsonResponse(authResponse({
          access_token: 'refreshed-access',
          refresh_token: 'rotated-refresh',
          expires_at: 9_999,
        }));
      }
      if (url.includes('/dropkeep_workspace_members')) return jsonResponse([]);
      if (url.includes('/rpc/dropkeep_pull_changes')) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }) as unknown as typeof fetch;
    const adapter = new SupabaseCloudAdapter({
      fetch: fetcher,
      sessionStore: sessions,
      now: () => 100_000,
    });
    await adapter.connect(config, credentials);

    await Promise.all([
      adapter.listWorkspaces(),
      adapter.pullChanges('workspace-1', null),
    ]);

    expect(refreshCalls).toBe(1);
    const saved = [...sessions.values.values()][0] as { refreshToken: string };
    expect(saved.refreshToken).toBe('rotated-refresh');
  });

  it('rejects missing credentials and privileged project keys before making requests', async () => {
    const fetcher = vi.fn() as unknown as typeof fetch;
    const adapter = new SupabaseCloudAdapter({ fetch: fetcher, sessionStore: createSessionStore() });
    await expect(adapter.connect(config)).rejects.toThrow('requires email and password');
    await expect(adapter.connect({
      ...config,
      publishableKey: 'sb_secret_not-for-browser',
    }, credentials)).rejects.toThrow('secret or service-role');
    expect(fetcher).not.toHaveBeenCalled();
  });
});
