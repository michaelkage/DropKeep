import { get, set } from 'idb-keyval';
import type {
  CloudMutation,
  CloudProviderAdapter,
  CloudRecord,
  CloudSyncCursor,
} from './cloudStorage';
import { getActiveStorageProfile, getStorageKeyForProfile } from './storage';

const STORAGE_KEY_PREFIX = 'dk:cloud-sync-state-v1:';
const MAX_MUTATIONS_PER_BATCH = 100;
const MAX_BATCHES_PER_CYCLE = 10;
const MAX_PULL_PAGES_PER_CYCLE = 20;
const MAX_RETRY_DELAY_MS = 60 * 60 * 1000;

export interface CloudSyncOutboxEntry {
  mutation: CloudMutation;
  attempts: number;
  nextAttemptAt: number;
  blocked: boolean;
  lastError?: string;
}

export interface CloudSyncState {
  workspaceId: string;
  cursor: CloudSyncCursor | null;
  outbox: CloudSyncOutboxEntry[];
  lastSuccessfulSyncAt: number | null;
}

export interface CloudSyncStateStore {
  load(workspaceId: string): Promise<CloudSyncState>;
  save(state: CloudSyncState): Promise<void>;
}

export interface CloudSyncCycleResult {
  pulledRecords: number;
  acceptedMutations: number;
  deferredMutations: number;
  blockedMutations: number;
  cursor: CloudSyncCursor | null;
  lastSuccessfulSyncAt: number | null;
}

export interface RunCloudSyncCycleOptions {
  adapter: CloudProviderAdapter;
  workspaceId: string;
  store?: CloudSyncStateStore;
  applyRemoteRecords(records: CloudRecord[]): Promise<void>;
  signal?: AbortSignal;
  now?: () => number;
  maxPullPages?: number;
  maxBatches?: number;
}

function storageKey(workspaceId: string): string {
  return getStorageKeyForProfile(
    getActiveStorageProfile(),
    `${STORAGE_KEY_PREFIX}${encodeURIComponent(workspaceId)}`
  );
}

function emptyState(workspaceId: string): CloudSyncState {
  return {
    workspaceId,
    cursor: null,
    outbox: [],
    lastSuccessfulSyncAt: null,
  };
}

function isFiniteTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function validateMutation(mutation: CloudMutation, workspaceId: string): void {
  if (mutation.workspaceId !== workspaceId) {
    throw new Error('Cloud mutation belongs to a different workspace.');
  }
  if (!isUuid(mutation.operationId)) {
    throw new Error('Cloud mutation operationId must be a UUID.');
  }
  if (!mutation.deviceId || mutation.deviceId.length > 160) {
    throw new Error('Cloud mutation deviceId must contain 1 to 160 characters.');
  }
  if (!mutation.entityId || mutation.entityId.length > 256) {
    throw new Error('Cloud mutation entityId must contain 1 to 256 characters.');
  }
  if (!['note', 'folder', 'note-version', 'tombstone'].includes(mutation.entityKind)) {
    throw new Error('Cloud mutation entityKind is invalid.');
  }
  if (mutation.operation !== 'upsert' && mutation.operation !== 'delete') {
    throw new Error('Cloud mutation operation is invalid.');
  }
  if (!isFiniteTimestamp(mutation.occurredAt)) {
    throw new Error('Cloud mutation occurredAt must be a non-negative timestamp.');
  }
  if (
    mutation.operation === 'upsert' &&
    (!mutation.payload || typeof mutation.payload !== 'object' || Array.isArray(mutation.payload))
  ) {
    throw new Error('Cloud upsert mutations require an object payload.');
  }
}

function normalizeState(value: unknown, workspaceId: string): CloudSyncState {
  if (!value || typeof value !== 'object') return emptyState(workspaceId);
  const candidate = value as Partial<CloudSyncState>;
  if (candidate.workspaceId !== workspaceId) return emptyState(workspaceId);
  const outbox = Array.isArray(candidate.outbox)
    ? candidate.outbox.filter((entry): entry is CloudSyncOutboxEntry => {
        if (!entry || typeof entry !== 'object' || !entry.mutation) return false;
        try {
          validateMutation(entry.mutation, workspaceId);
          return Number.isInteger(entry.attempts) && entry.attempts >= 0 &&
            isFiniteTimestamp(entry.nextAttemptAt) && typeof entry.blocked === 'boolean';
        } catch {
          return false;
        }
      })
    : [];
  const cursor = candidate.cursor &&
    isFiniteTimestamp(candidate.cursor.updatedAt) &&
    typeof candidate.cursor.recordId === 'string'
    ? candidate.cursor
    : null;
  return {
    workspaceId,
    cursor,
    outbox,
    lastSuccessfulSyncAt: isFiniteTimestamp(candidate.lastSuccessfulSyncAt)
      ? candidate.lastSuccessfulSyncAt
      : null,
  };
}

/** IndexedDB state is automatically isolated by the currently active account profile. */
export const indexedDbCloudSyncStateStore: CloudSyncStateStore = {
  async load(workspaceId) {
    const stored = await get<unknown>(storageKey(workspaceId));
    return normalizeState(stored, workspaceId);
  },
  async save(state) {
    await set(storageKey(state.workspaceId), state);
  },
};

const localLocks = new Map<string, Promise<void>>();

async function withWorkspaceLock<T>(workspaceId: string, task: () => Promise<T>): Promise<T> {
  const lockName = `dropkeep-cloud-sync:${getActiveStorageProfile()}:${workspaceId}`;
  const lockManager = typeof navigator !== 'undefined'
    ? (navigator as Navigator & { locks?: { request<R>(name: string, callback: () => Promise<R>): Promise<R> } }).locks
    : undefined;
  if (lockManager?.request) {
    return lockManager.request(lockName, task);
  }

  const previous = localLocks.get(lockName) || Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  localLocks.set(lockName, current);
  await previous;
  try {
    return await task();
  } finally {
    release();
    if (localLocks.get(lockName) === current) localLocks.delete(lockName);
  }
}

export async function loadCloudSyncState(workspaceId: string): Promise<CloudSyncState> {
  return indexedDbCloudSyncStateStore.load(workspaceId);
}

export async function enqueueCloudMutation(
  workspaceId: string,
  mutation: CloudMutation,
  store: CloudSyncStateStore = indexedDbCloudSyncStateStore
): Promise<void> {
  validateMutation(mutation, workspaceId);
  await withWorkspaceLock(workspaceId, async () => {
    const state = await store.load(workspaceId);
    const existing = state.outbox.find((entry) => entry.mutation.operationId === mutation.operationId);
    if (existing) {
      if (JSON.stringify(existing.mutation) !== JSON.stringify(mutation)) {
        throw new Error('A cloud operation ID cannot be reused for a different mutation.');
      }
      return;
    }
    state.outbox.push({
      mutation,
      attempts: 0,
      nextAttemptAt: 0,
      blocked: false,
    });
    await store.save(state);
  });
}

export async function retryBlockedCloudMutation(
  workspaceId: string,
  operationId: string,
  store: CloudSyncStateStore = indexedDbCloudSyncStateStore
): Promise<boolean> {
  return withWorkspaceLock(workspaceId, async () => {
    const state = await store.load(workspaceId);
    const entry = state.outbox.find((item) => item.mutation.operationId === operationId);
    if (!entry || !entry.blocked) return false;
    entry.blocked = false;
    entry.attempts = 0;
    entry.nextAttemptAt = 0;
    delete entry.lastError;
    await store.save(state);
    return true;
  });
}

function compareCursors(a: CloudSyncCursor, b: CloudSyncCursor): number {
  if (a.updatedAt !== b.updatedAt) return a.updatedAt - b.updatedAt;
  return a.recordId < b.recordId ? -1 : a.recordId > b.recordId ? 1 : 0;
}

function validatePage(
  page: Awaited<ReturnType<CloudProviderAdapter['pullChanges']>>,
  workspaceId: string,
  previousCursor: CloudSyncCursor | null
): void {
  if (!page || !Array.isArray(page.records) || typeof page.hasMore !== 'boolean') {
    throw new Error('Cloud provider returned an invalid sync page.');
  }
  for (const record of page.records) {
    if (
      record.workspaceId !== workspaceId ||
      !record.id ||
      !isFiniteTimestamp(record.updatedAt) ||
      !Number.isInteger(record.version) ||
      record.version < 1
    ) {
      throw new Error('Cloud provider returned a malformed or cross-workspace record.');
    }
  }
  if (page.hasMore && (page.records.length === 0 || !page.nextCursor)) {
    throw new Error('Cloud provider reported more records without advancing its cursor.');
  }
  if (page.nextCursor) {
    if (!isFiniteTimestamp(page.nextCursor.updatedAt) || !page.nextCursor.recordId) {
      throw new Error('Cloud provider returned an invalid sync cursor.');
    }
    if (previousCursor && compareCursors(page.nextCursor, previousCursor) <= 0) {
      throw new Error('Cloud provider returned a non-advancing sync cursor.');
    }
  }
}

function retryDelay(attempt: number): number {
  return Math.min(1000 * (2 ** Math.min(attempt, 12)), MAX_RETRY_DELAY_MS);
}

/**
 * Pulls before pushing so remote state is applied before this device's pending
 * writes. The caller must make applyRemoteRecords idempotent. Cursor persistence
 * happens only after the corresponding page has been applied successfully.
 */
export async function runCloudSyncCycle(
  options: RunCloudSyncCycleOptions
): Promise<CloudSyncCycleResult> {
  const {
    adapter,
    workspaceId,
    store = indexedDbCloudSyncStateStore,
    applyRemoteRecords,
    signal,
    now = Date.now,
    maxPullPages = MAX_PULL_PAGES_PER_CYCLE,
    maxBatches = MAX_BATCHES_PER_CYCLE,
  } = options;

  if (!workspaceId.trim()) throw new Error('A workspace ID is required.');
  if (!Number.isInteger(maxPullPages) || maxPullPages < 1 || maxPullPages > 100) {
    throw new Error('maxPullPages must be between 1 and 100.');
  }
  if (!Number.isInteger(maxBatches) || maxBatches < 1 || maxBatches > 100) {
    throw new Error('maxBatches must be between 1 and 100.');
  }

  return withWorkspaceLock(workspaceId, async () => {
    if (signal?.aborted) throw new DOMException('Cloud sync was cancelled.', 'AbortError');
    let state = await store.load(workspaceId);
    let pulledRecords = 0;
    let acceptedMutations = 0;
    let cursor = state.cursor;

    for (let pageNumber = 0; pageNumber < maxPullPages; pageNumber += 1) {
      if (signal?.aborted) throw new DOMException('Cloud sync was cancelled.', 'AbortError');
      const page = await adapter.pullChanges(workspaceId, cursor, signal);
      validatePage(page, workspaceId, cursor);
      if (page.records.length > 0) {
        await applyRemoteRecords(page.records);
        pulledRecords += page.records.length;
      }
      if (page.nextCursor) cursor = page.nextCursor;
      state = { ...state, cursor };
      await store.save(state);
      if (!page.hasMore) break;
      if (pageNumber === maxPullPages - 1) {
        throw new Error('Cloud pull page limit reached; run another sync cycle to continue.');
      }
    }

    for (let batchNumber = 0; batchNumber < maxBatches; batchNumber += 1) {
      if (signal?.aborted) throw new DOMException('Cloud sync was cancelled.', 'AbortError');
      const timestamp = now();
      const due = state.outbox
        .filter((entry) => !entry.blocked && entry.nextAttemptAt <= timestamp)
        .slice(0, MAX_MUTATIONS_PER_BATCH);
      if (due.length === 0) break;

      const sentIds = new Set(due.map((entry) => entry.mutation.operationId));
      try {
        const result = await adapter.pushMutations(
          workspaceId,
          due.map((entry) => entry.mutation),
          signal
        );
        const accepted = new Set(result.acceptedOperationIds);
        const rejected = new Map(result.rejected.map((item) => [item.operationId, item]));
        for (const id of [...accepted, ...rejected.keys()]) {
          if (!sentIds.has(id)) throw new Error('Cloud provider acknowledged an operation that was not sent.');
        }
        for (const id of accepted) {
          if (rejected.has(id)) throw new Error('Cloud provider both accepted and rejected the same operation.');
        }

        state.outbox = state.outbox.flatMap((entry) => {
          const id = entry.mutation.operationId;
          if (!sentIds.has(id)) return [entry];
          if (accepted.has(id)) {
            acceptedMutations += 1;
            return [];
          }
          const rejection = rejected.get(id);
          const attempts = entry.attempts + 1;
          if (rejection && !rejection.retryable) {
            return [{
              ...entry,
              attempts,
              blocked: true,
              nextAttemptAt: Number.MAX_SAFE_INTEGER,
              lastError: rejection.reason.slice(0, 500),
            }];
          }
          const reason = rejection?.reason || 'Provider did not acknowledge this operation.';
          return [{
            ...entry,
            attempts,
            nextAttemptAt: timestamp + retryDelay(attempts),
            lastError: reason.slice(0, 500),
          }];
        });
        await store.save(state);
      } catch (error) {
        if (signal?.aborted) throw error;
        const message = error instanceof Error ? error.message : 'Cloud mutation push failed.';
        state.outbox = state.outbox.map((entry) => {
          if (!sentIds.has(entry.mutation.operationId)) return entry;
          const attempts = entry.attempts + 1;
          return {
            ...entry,
            attempts,
            nextAttemptAt: timestamp + retryDelay(attempts),
            lastError: message.slice(0, 500),
          };
        });
        await store.save(state);
        break;
      }
    }

    const blockedMutations = state.outbox.filter((entry) => entry.blocked).length;
    const deferredMutations = state.outbox.filter((entry) => !entry.blocked).length;
    const completedAt = now();
    if (state.outbox.length === 0) {
      state.lastSuccessfulSyncAt = completedAt;
      await store.save(state);
    }

    return {
      pulledRecords,
      acceptedMutations,
      deferredMutations,
      blockedMutations,
      cursor: state.cursor,
      lastSuccessfulSyncAt: state.lastSuccessfulSyncAt,
    };
  });
}
