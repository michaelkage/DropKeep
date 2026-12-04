import type { Note } from '../types/note';

const URL_REGEX = /\bhttps?:\/\/[^\s<>"'`)\]]+/gi;
const WIKI_LINK_REGEX = /\[\[([^[\]\n]+)\]\]/g;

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

export function extractWikiLinks(content: string): string[] {
  if (!content) return [];
  const out = new Set<string>();
  const re = new RegExp(WIKI_LINK_REGEX.source, 'g');
  let match: RegExpExecArray | null;
  while ((match = re.exec(content)) !== null) {
    const label = match[1].split('|')[0].trim();
    if (label) out.add(label);
  }
  return Array.from(out);
}

export function computeBacklinks(targetNote: Note, allNotes: Note[]): Note[] {
  const targetTitle = targetNote.title.trim().toLowerCase();
  return allNotes.filter((candidate) => {
    if (candidate.id === targetNote.id || candidate.deletedAt) return false;
    if ((candidate.relatedNoteIds || []).includes(targetNote.id)) return true;
    if (!targetTitle) return false;
    const links = extractWikiLinks(candidate.content);
    return links.some((link) => link.toLowerCase() === targetTitle);
  });
}

function parseTimeToken(
  hourStr: string,
  minuteStr: string | undefined,
  ampm: string | undefined
): { hour: number; minute: number } | null {
  let hour = Number(hourStr);
  const minute = minuteStr ? Number(minuteStr) : 0;
  if (!Number.isFinite(hour) || !Number.isFinite(minute) || minute < 0 || minute > 59) {
    return null;
  }
  if (ampm) {
    const lower = ampm.toLowerCase();
    if (hour < 1 || hour > 12) return null;
    if (lower === 'pm' && hour < 12) hour += 12;
    if (lower === 'am' && hour === 12) hour = 0;
  } else if (hour < 0 || hour > 23) {
    return null;
  }
  return { hour, minute };
}

export function extractDueDateFromText(
  text: string,
  now = Date.now()
): { dueAt: number; label: string } | null {
  if (!text) return null;
  const base = new Date(now);

  // 1. Relative: "in 2 hours", "in 30 minutes", "in 3 days"
  const relMatch = /\bin\s+(\d+)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)\b/i.exec(
    text
  );
  if (relMatch) {
    const qty = Number(relMatch[1]);
    const unit = relMatch[2].toLowerCase();
    if (qty > 0 && qty <= 365) {
      let ms = qty * 60_000;
      if (unit.startsWith('h')) ms = qty * 3_600_000;
      else if (unit.startsWith('d')) ms = qty * 86_400_000;
      const dueAt = now + ms;
      return {
        dueAt,
        label: new Date(dueAt).toLocaleString(undefined, {
          month: 'short',
          day: 'numeric',
          hour: 'numeric',
          minute: '2-digit',
        }),
      };
    }
  }

  // 2. "today [at] HH(:MM)?(am|pm)?" or "tomorrow [at] HH(:MM)?(am|pm)?"
  const dayMatch =
    /\b(today|tomorrow)(?:\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?)?\b/i.exec(text);
  if (dayMatch) {
    const isTomorrow = dayMatch[1].toLowerCase() === 'tomorrow';
    const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + (isTomorrow ? 1 : 0));
    if (dayMatch[2]) {
      const parsedTime = parseTimeToken(dayMatch[2], dayMatch[3], dayMatch[4]);
      if (parsedTime) {
        d.setHours(parsedTime.hour, parsedTime.minute, 0, 0);
      } else {
        d.setHours(9, 0, 0, 0);
      }
    } else {
      d.setHours(isTomorrow ? 9 : Math.min(23, base.getHours() + 2), 0, 0, 0);
    }
    const dueAt = d.getTime();
    return {
      dueAt,
      label: d.toLocaleString(undefined, {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      }),
    };
  }

  // 3. Explicit ISO date: YYYY-MM-DD [HH:MM]
  const isoMatch = /\b(\d{4})-(\d{2})-(\d{2})(?:\s+(\d{1,2}):(\d{2}))?\b/.exec(text);
  if (isoMatch) {
    const year = Number(isoMatch[1]);
    const month = Number(isoMatch[2]) - 1;
    const day = Number(isoMatch[3]);
    const hour = isoMatch[4] ? Number(isoMatch[4]) : 9;
    const minute = isoMatch[5] ? Number(isoMatch[5]) : 0;
    const d = new Date(year, month, day, hour, minute, 0, 0);
    if (!Number.isNaN(d.getTime()) && d.getFullYear() === year) {
      return {
        dueAt: d.getTime(),
        label: d.toLocaleString(undefined, {
          month: 'short',
          day: 'numeric',
          hour: 'numeric',
          minute: '2-digit',
        }),
      };
    }
  }

  return null;
}

export function formatDueAt(
  dueAt: number,
  now = Date.now()
): { label: string; overdue: boolean; isToday: boolean } {
  const due = new Date(dueAt);
  const current = new Date(now);
  const sameDay =
    due.getFullYear() === current.getFullYear() &&
    due.getMonth() === current.getMonth() &&
    due.getDate() === current.getDate();

  const tomorrow = new Date(current.getFullYear(), current.getMonth(), current.getDate() + 1);
  const isTomorrow =
    due.getFullYear() === tomorrow.getFullYear() &&
    due.getMonth() === tomorrow.getMonth() &&
    due.getDate() === tomorrow.getDate();

  const timePart = due.toLocaleTimeString(undefined, {
    hour: 'numeric',
    minute: '2-digit',
  });
  const datePart = sameDay
    ? 'Today'
    : isTomorrow
    ? 'Tomorrow'
    : due.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

  return {
    label: `${datePart} ${timePart}`,
    overdue: dueAt < now,
    isToday: sameDay,
  };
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
