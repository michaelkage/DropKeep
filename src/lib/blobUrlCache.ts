interface CacheEntry {
  url: string;
  refs: number;
  lastUsedAt: number;
}

const MAX_CACHED_URLS = 80;
const cache = new Map<string, CacheEntry>();
const pendingLoads = new Map<string, Promise<string | null>>();

function evictZeroRefEntries() {
  if (cache.size <= MAX_CACHED_URLS) return;
  const zeroRef = Array.from(cache.entries())
    .filter(([, entry]) => entry.refs <= 0)
    .sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);
  for (const [key, entry] of zeroRef) {
    if (cache.size <= MAX_CACHED_URLS) break;
    URL.revokeObjectURL(entry.url);
    cache.delete(key);
  }
}

export async function acquireBlobUrl(
  key: string,
  loader: () => Promise<Blob | null | undefined>
): Promise<string | null> {
  const existing = cache.get(key);
  if (existing) {
    existing.refs += 1;
    existing.lastUsedAt = Date.now();
    return existing.url;
  }

  let pending = pendingLoads.get(key);
  if (!pending) {
    pending = (async () => {
      try {
        const blob = await loader();
        if (!blob) return null;
        const url = URL.createObjectURL(blob);
        cache.set(key, { url, refs: 0, lastUsedAt: Date.now() });
        evictZeroRefEntries();
        return url;
      } finally {
        pendingLoads.delete(key);
      }
    })();
    pendingLoads.set(key, pending);
  }

  const resolved = await pending;
  if (!resolved) return null;
  const entry = cache.get(key);
  if (entry) {
    entry.refs += 1;
    entry.lastUsedAt = Date.now();
  }
  return resolved;
}

export function releaseBlobUrl(key: string): void {
  const entry = cache.get(key);
  if (!entry) return;
  entry.refs = Math.max(0, entry.refs - 1);
  entry.lastUsedAt = Date.now();
  evictZeroRefEntries();
}

export function invalidateBlobUrl(key: string): void {
  const entry = cache.get(key);
  if (!entry) return;
  URL.revokeObjectURL(entry.url);
  cache.delete(key);
}

export function revokeAllBlobUrls(): void {
  for (const [, entry] of cache.entries()) {
    URL.revokeObjectURL(entry.url);
  }
  cache.clear();
  pendingLoads.clear();
}

export function getBlobUrlCacheStats(): { entries: number; activeRefs: number } {
  let activeRefs = 0;
  for (const entry of cache.values()) {
    activeRefs += entry.refs;
  }
  return { entries: cache.size, activeRefs };
}
