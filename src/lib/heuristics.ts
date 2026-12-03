const URL_REGEX = /\bhttps?:\/\/[^\s<>"'`)\]]+/gi;

export function extractUrls(text: string): string[] {
  if (!text) return [];
  const matches = text.match(URL_REGEX) || [];
  const normalized = new Set<string>();
  for (const raw of matches) {
    const cleaned = raw.replace(/[.,;:!?]+$/, '');
    try {
      const parsed = new URL(cleaned);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        normalized.add(parsed.toString());
      }
    } catch {
      // Ignore malformed URLs
    }
  }
  return Array.from(normalized);
}

export function normalizeUrlForMatch(urlStr: string): string {
  try {
    const u = new URL(urlStr);
    const host = u.hostname.replace(/^www\./, '').toLowerCase();
    const path = u.pathname.replace(/\/+$/, '');
    return `${host}${path}${u.search}`.toLowerCase();
  } catch {
    return urlStr.trim().toLowerCase();
  }
}

export function safeExternalUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export function looksLikeSacredContent(text: string): { isSacred: boolean; reason: string } {
  if (!text || text.trim().length < 6) {
    return { isSacred: false, reason: '' };
  }

  if (/```[\s\S]*```/.test(text) || /`[^`\n]{8,}`/.test(text)) {
    return { isSacred: true, reason: 'Code block detected' };
  }

  if (/\b(AIza[0-9A-Za-z_-]{20,}|sk-[0-9A-Za-z_-]{16,}|ghp_[0-9A-Za-z]{20,}|Bearer\s+[A-Za-z0-9._-]{16,}|-----BEGIN [A-Z ]+-----)\b/.test(text)) {
    return { isSacred: true, reason: 'Token or key pattern detected' };
  }

  if (/^\s*(curl|npm|npx|pnpm|bun|yarn|git|docker|kubectl|ssh|scp|chmod|export|pip|python3?|node)\s+/m.test(text)) {
    return { isSacred: true, reason: 'CLI command detected' };
  }

  if (/^\s*[{[][\s\S]{15,}[}\]]\s*$/.test(text.trim())) {
    return { isSacred: true, reason: 'Structured JSON detected' };
  }

  return { isSacred: false, reason: '' };
}

export async function computeTextHash(text: string): Promise<string> {
  const input = text.trim();
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    try {
      const data = new TextEncoder().encode(input);
      const digest = await crypto.subtle.digest('SHA-256', data);
      return Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('')
        .slice(0, 32);
    } catch {
      // Fallback below
    }
  }
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

export function formatRelativeTime(timestamp: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (diffSec < 60) return 'Just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 7) return `${diffDay}d ago`;
  return new Date(timestamp).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
  });
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
