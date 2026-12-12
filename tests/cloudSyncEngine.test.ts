import { describe, expect, it, vi } from 'vitest';
import type {
  CloudMutation,
  CloudProviderAdapter,
  CloudRecord,
  CloudSyncCursor,
} from '../src/lib/cloudStorage';
import {
  enqueueCloudMutation,
  retryBlockedCloudMutation,
  runCloudSyncCycle,
  type CloudSyncState,
  type CloudSyncStateStore,
} from '../src/lib/cloudSyncEngine';

const workspaceId = 'workspace-1';
const operationId = '7c3f7e0c-2d1a-4a4e-9a4a-3b1a3f6f8e10';

function mutation(overrides: Partial<CloudMutation> = {}): CloudMutation {
  return {
    operationId,
    deviceId: 'device-1',
    workspaceId,
    entityKind: 'note',
    entityId: 'note-1',
    operation: 'upsert',
    occurredAt: 100,
    payload: { id: 'note-1', title: 'Local note' },
    ...overrides,
  };
}

function record(overrides: Partial<CloudRecord> = {}): CloudRecord {
  return {
    id: 'note-remote',
    workspaceId,
    kind: 'note',
    payload: { id: 'note-remote', title: 'Remote note' },
    updatedAt: 200,
    version: 1,
    deletedAt: null,
    ...overrides,
  };
}

function cursor(overrides: Partial<CloudSyncCursor> = {}): CloudSyncCursor {
  return { updatedAt: 200, recordId: 'note:note-remote', ...overrides };
}

function createStore(): CloudSyncStateStore & { state: CloudSyncState } {
  const store: CloudSyncStateStore & { state: CloudSyncState } = {
    state: {
      workspaceId,
      cursor: null,
      outbox: [],
      lastSuccessfulSyncAt: null,
    },
    async load(id) {
      if (id !== workspaceId) throw new Error('unexpected workspace');
      return structuredClone(store.state);
    },
    async save(next) {
      store.state = structuredClone(next);
    },
  };
  return store;
}

function adapter(overrides: Partial<CloudProviderAdapter> = {}): CloudProviderAdapter {
  return {
    id: 'supabase',
    async connect() { throw new Error('not used'); },
    async restoreSession() { return null; },
    async disconnect() {},
    async getIdentity() { return null; },
    async listWorkspaces() { return []; },
    async pullChanges() { return { records: [], nextCursor: null, hasMore: false }; },
    async pushMutations() {
      return { acceptedOperationIds: [], rejected: [], serverTime: 300 };
    },
    async uploadAttachment() { throw new Error('not used'); },
    async downloadAttachment() { throw new Error('not used'); },
    subscribeWorkspace() { return () => {}; },
    async healthCheck() {
      return { connected: true, authenticated: true, checkedAt: 300 };
    },
    ...overrides,
  };
}

describe('cloud sync engine', () => {
  it('persists a pull cursor only after remote records are applied', async () => {
    const store = createStore();
    const remote = record();
    const apply = vi.fn(async () => {
      throw new Error('local apply failed');
    });
    const provider = adapter({
      async pullChanges() {
        return { records: [remote], nextCursor: cursor(), hasMore: false };
      },
    });

    await expect(runCloudSyncCycle({
      adapter: provider,
      workspaceId,
      store,
      applyRemoteRecords: apply,
    })).rejects.toThrow('local apply failed');
    expect(store.state.cursor).toBeNull();
  });

  it('pulls all pages in order and applies each before advancing its cursor', async () => {
    const store = createStore();
    const first = record({ id: 'first', updatedAt: 200 });
    const second = record({ id: 'second', updatedAt: 201 });
    const applyOrder: string[] = [];
    const provider = adapter({
      async pullChanges(_id, current) {
        if (!current) return {
          records: [first],
          nextCursor: cursor({ updatedAt: 200, recordId: 'note:first' }),
          hasMore: true,
        };
        return {
          records: [second],
          nextCursor: cursor({ updatedAt: 201, recordId: 'note:second' }),
          hasMore: false,
        };
      },
    });

    const result = await runCloudSyncCycle({
      adapter: provider,
      workspaceId,
      store,
      applyRemoteRecords: async (items) => {
        applyOrder.push(items[0].id);
      },
    });
    expect(applyOrder).toEqual(['first', 'second']);
    expect(result.pulledRecords).toBe(2);
    expect(result.cursor).toEqual(cursor({ updatedAt: 201, recordId: 'note:second' }));
  });

  it('rejects pages that are not ordered by timestamp and database record tuple', async () => {
    const provider = adapter({
      async pullChanges() {
        return {
          records: [
            record({ id: 'later-kind', kind: 'note-version', updatedAt: 200 }),
            record({ id: 'earlier-kind', kind: 'note', updatedAt: 200 }),
          ],
          nextCursor: cursor({ updatedAt: 200, recordId: 'note:earlier-kind' }),
          hasMore: false,
        };
      },
    });
    await expect(runCloudSyncCycle({
      adapter: provider,
      workspaceId,
      store: createStore(),
      applyRemoteRecords: async () => {},
    })).rejects.toThrow('stable cursor order');
  });

  it('rejects a cursor that skips past the final record in a page', async () => {
    const provider = adapter({
      async pullChanges() {
        return {
          records: [record({ id: 'note-a', updatedAt: 200 })],
          nextCursor: cursor({ updatedAt: 201, recordId: 'note:note-z' }),
          hasMore: false,
        };
      },
    });
    await expect(runCloudSyncCycle({
      adapter: provider,
      workspaceId,
      store: createStore(),
      applyRemoteRecords: async () => {},
    })).rejects.toThrow('does not match the last record');
  });

  it('rejects cross-workspace provider records before applying them', async () => {
    const apply = vi.fn(async () => {});
    const provider = adapter({
      async pullChanges() {
        return {
          records: [record({ workspaceId: 'another-workspace' })],
          nextCursor: cursor(),
          hasMore: false,
        };
      },
    });
    await expect(runCloudSyncCycle({
      adapter: provider,
      workspaceId,
      store: createStore(),
      applyRemoteRecords: apply,
    })).rejects.toThrow('cross-workspace');
    expect(apply).not.toHaveBeenCalled();
  });

  it('compares composite cursors using database tuple order, not concatenated-string order', async () => {
    const store = createStore();
    store.state.cursor = cursor({ updatedAt: 200, recordId: 'note:note-1' });
    const provider = adapter({
      async pullChanges() {
        return {
          records: [record({ id: 'version-1', kind: 'note-version', updatedAt: 200 })],
          nextCursor: cursor({ updatedAt: 200, recordId: 'note-version:version-1' }),
          hasMore: false,
        };
      },
    });
    const result = await runCloudSyncCycle({
      adapter: provider,
      workspaceId,
      store,
      applyRemoteRecords: async () => {},
    });
    expect(result.cursor).toEqual(cursor({ updatedAt: 200, recordId: 'note-version:version-1' }));
    expect(result.pulledRecords).toBe(1);
  });

  it('requires a progressing cursor when the provider says more pages exist', async () => {
    const provider = adapter({
      async pullChanges() {
        return { records: [], nextCursor: null, hasMore: true };
      },
    });
    await expect(runCloudSyncCycle({
      adapter: provider,
      workspaceId,
      store: createStore(),
      applyRemoteRecords: async () => {},
    })).rejects.toThrow('without advancing');
  });

  it('deduplicates stable operation IDs and rejects ID reuse with a different payload', async () => {
    const store = createStore();
    await enqueueCloudMutation(workspaceId, mutation(), store);
    await enqueueCloudMutation(workspaceId, mutation(), store);
    expect(store.state.outbox).toHaveLength(1);
    await expect(enqueueCloudMutation(workspaceId, mutation({
      payload: { id: 'note-1', title: 'Changed payload' },
    }), store)).rejects.toThrow('cannot be reused');
  });

  it('removes only provider-acknowledged mutations and retries transient rejections', async () => {
    const store = createStore();
    const first = mutation();
    const second = mutation({
      operationId: '2a2f72cb-81f1-47ec-a5d5-2c2e57eaa1a1',
      entityId: 'note-2',
    });
    await enqueueCloudMutation(workspaceId, first, store);
    await enqueueCloudMutation(workspaceId, second, store);

    const provider = adapter({
      async pushMutations() {
        return {
          acceptedOperationIds: [first.operationId],
          rejected: [{ operationId: second.operationId, reason: 'temporarily unavailable', retryable: true }],
          serverTime: 300,
        };
      },
    });
    const result = await runCloudSyncCycle({
      adapter: provider,
      workspaceId,
      store,
      applyRemoteRecords: async () => {},
      now: () => 500,
    });

    expect(result.acceptedMutations).toBe(1);
    expect(store.state.outbox).toHaveLength(1);
    expect(store.state.outbox[0].mutation.operationId).toBe(second.operationId);
    expect(store.state.outbox[0].attempts).toBe(1);
    expect(store.state.outbox[0].nextAttemptAt).toBeGreaterThan(500);
  });

  it('blocks permanent rejections until explicitly retried', async () => {
    const store = createStore();
    await enqueueCloudMutation(workspaceId, mutation(), store);
    const provider = adapter({
      async pushMutations() {
        return {
          acceptedOperationIds: [],
          rejected: [{ operationId, reason: 'viewer cannot edit', retryable: false }],
          serverTime: 300,
        };
      },
    });
    const result = await runCloudSyncCycle({
      adapter: provider,
      workspaceId,
      store,
      applyRemoteRecords: async () => {},
    });
    expect(result.blockedMutations).toBe(1);
    expect(store.state.outbox[0].blocked).toBe(true);
    expect(await retryBlockedCloudMutation(workspaceId, operationId, store)).toBe(true);
    expect(store.state.outbox[0].blocked).toBe(false);
    expect(store.state.outbox[0].attempts).toBe(0);
  });

  it('retains the outbox and records transport failures instead of losing writes', async () => {
    const store = createStore();
    await enqueueCloudMutation(workspaceId, mutation(), store);
    const provider = adapter({
      async pushMutations() {
        throw new Error('network offline');
      },
    });
    const result = await runCloudSyncCycle({
      adapter: provider,
      workspaceId,
      store,
      applyRemoteRecords: async () => {},
      now: () => 1000,
    });
    expect(result.deferredMutations).toBe(1);
    expect(store.state.outbox[0].lastError).toBe('network offline');
    expect(store.state.outbox[0].attempts).toBe(1);
  });

  it('does not advance a cursor when local application fails', async () => {
    const store = createStore();
    const provider = adapter({
      async pullChanges() {
        return { records: [record()], nextCursor: cursor(), hasMore: false };
      },
    });
    await expect(runCloudSyncCycle({
      adapter: provider,
      workspaceId,
      store,
      applyRemoteRecords: async () => { throw new Error('apply failed'); },
    })).rejects.toThrow('apply failed');
    expect(store.state.cursor).toBeNull();
  });
});
