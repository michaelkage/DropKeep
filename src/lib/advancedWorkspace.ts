import type { Note, NoteColor, NoteRecurrence } from '../types/note';

export interface ChecklistLine { depth: number; checked: boolean; text: string }
export interface TextMatch { start: number; end: number; value: string }
export interface NoteFilter {
  type?: 'all' | 'lists' | 'images' | 'drawings' | 'audio' | 'urls' | 'locked';
  color?: NoteColor;
  folder?: string;
  tag?: string;
  shared?: boolean;
}

const CHECKBOX = /^(\s*)- \[([ xX])\] (.*)$/;
const URL_PATTERN = /https?:\/\/[^\s<>()]+/gi;

export function textToChecklist(content: string): string {
  return content.split('\n').map((line) => {
    if (!line.trim() || CHECKBOX.test(line)) return line;
    const indent = /^\s*/.exec(line)?.[0] ?? '';
    return indent + '- [ ] ' + line.slice(indent.length);
  }).join('\n');
}

export function checklistToText(content: string, preserveChecked = true): string {
  return content.split('\n').map((line) => {
    const match = CHECKBOX.exec(line);
    if (!match) return line;
    const prefix = preserveChecked && match[2].toLowerCase() === 'x' ? '✓ ' : '';
    return match[1] + prefix + match[3];
  }).join('\n');
}

export function parseChecklist(content: string): ChecklistLine[] {
  return content.split('\n').flatMap((line) => {
    const match = CHECKBOX.exec(line);
    if (!match) return [];
    return [{ depth: Math.floor(match[1].replace(/\t/g, '  ').length / 2), checked: match[2].toLowerCase() === 'x', text: match[3] }];
  });
}

export function indentChecklistLine(content: string, lineIndex: number, delta: -1 | 1): string {
  const lines = content.split('\n');
  if (lineIndex < 0 || lineIndex >= lines.length) return content;
  const match = CHECKBOX.exec(lines[lineIndex]);
  if (!match) return content;
  const current = match[1].replace(/\t/g, '  ').length;
  const next = Math.max(0, current + delta * 2);
  lines[lineIndex] = ' '.repeat(next) + '- [' + match[2] + '] ' + match[3];
  return lines.join('\n');
}

export function normalizeChecklistText(value: string): string {
  return value.replace(/^\s*- \[[ xX]\]\s*/, '').trim().replace(/\s+/g, ' ').toLocaleLowerCase();
}

export function findChecklistDuplicate(content: string, candidate: string): string | null {
  const normalized = normalizeChecklistText(candidate);
  if (!normalized) return null;
  for (const line of content.split('\n')) {
    const match = CHECKBOX.exec(line);
    const value = normalizeChecklistText(match ? match[3] : line);
    if (value && value === normalized) return match ? match[3] : line.trim();
  }
  return null;
}

export function findTextMatches(content: string, query: string, caseSensitive = false): TextMatch[] {
  if (!query) return [];
  const haystack = caseSensitive ? content : content.toLocaleLowerCase();
  const needle = caseSensitive ? query : query.toLocaleLowerCase();
  const matches: TextMatch[] = [];
  let from = 0;
  while (from <= haystack.length - needle.length) {
    const start = haystack.indexOf(needle, from);
    if (start < 0) break;
    matches.push({ start, end: start + needle.length, value: content.slice(start, start + needle.length) });
    from = start + Math.max(needle.length, 1);
  }
  return matches;
}

export function replaceText(content: string, search: string, replacement: string, caseSensitive = false): { content: string; count: number } {
  const matches = findTextMatches(content, search, caseSensitive);
  if (!matches.length) return { content, count: 0 };
  let result = content;
  for (let i = matches.length - 1; i >= 0; i--) {
    const match = matches[i];
    result = result.slice(0, match.start) + replacement + result.slice(match.end);
  }
  return { content: result, count: matches.length };
}

export function extractInternalLinkTitles(content: string): string[] {
  const found = new Set<string>();
  const pattern = /\[\[([^\]]+)\]\]|(?:^|\s)@([\p{L}\p{N}_-][^\n,;]{0,100})/gu;
  for (const match of content.matchAll(pattern)) {
    const title = (match[1] || match[2] || '').trim().replace(/\s+/g, ' ');
    if (title) found.add(title);
  }
  return [...found];
}

export function computeNoteBacklinks(target: Note, notes: Note[]): Note[] {
  const title = target.title.trim().toLocaleLowerCase();
  if (!title) return [];
  return notes.filter((note) => {
    if (note.id === target.id || note.deletedAt) return false;
    return Boolean(note.relatedNoteIds?.includes(target.id) || extractInternalLinkTitles(note.content).some((item) => item.toLocaleLowerCase() === title));
  });
}

export function filterNotes(notes: Note[], filter: NoteFilter): Note[] {
  return notes.filter((note) => {
    if (note.deletedAt) return false;
    if (filter.color && note.color !== filter.color) return false;
    if (filter.folder && note.folder !== filter.folder && !note.folder.startsWith(filter.folder + '/')) return false;
    if (filter.tag && !note.tags.some((tag) => tag.toLocaleLowerCase() === filter.tag?.toLocaleLowerCase())) return false;
    if (filter.shared !== undefined && Boolean((note as Note & { sharedWith?: string[] }).sharedWith?.length) !== filter.shared) return false;
    switch (filter.type) {
      case 'lists': return /(^|\n)\s*- \[[ xX]\]/.test(note.content);
      case 'images': return note.attachments.some((a) => a.mimeType.startsWith('image/'));
      case 'audio': return note.attachments.some((a) => a.mimeType.startsWith('audio/'));
      case 'drawings': return note.attachments.some((a) => a.mimeType === 'application/x-dropkeep-drawing');
      case 'urls': URL_PATTERN.lastIndex = 0; return URL_PATTERN.test(note.content);
      case 'locked': return note.isLocked || note.isEncrypted;
      default: return true;
    }
  });
}

export function duplicateNote(note: Note, now = Date.now()): Note {
  const id = 'note-' + now + '-' + Math.random().toString(36).slice(2, 9);
  return {
    ...note, id, title: note.title ? note.title + ' (copy)' : 'Untitled (copy)',
    isPinned: false, isArchived: false, isLocked: false, isEncrypted: false, encryptedPayload: undefined,
    relatedNoteIds: [], history: [], historyCount: 0,
    attachments: note.attachments.map((attachment) => ({ ...attachment, id: id + '-' + attachment.id })),
    createdAt: now, updatedAt: now, deletedAt: null,
  };
}

export function mergeNotes(notes: Note[], now = Date.now()): Note {
  if (!notes.length) throw new Error('Select at least one note to merge.');
  const sorted = [...notes].sort((a, b) => a.createdAt - b.createdAt);
  return {
    ...sorted[0], id: 'merged-' + now + '-' + Math.random().toString(36).slice(2, 8),
    title: 'Merged notes (' + sorted.length + ')',
    content: sorted.map((note) => [note.title.trim() ? '## ' + note.title.trim() : '', note.content].filter(Boolean).join('\n')).join('\n\n---\n\n'),
    tags: [...new Set(sorted.flatMap((note) => note.tags))],
    isPinned: false, isArchived: false, isLocked: false, isEncrypted: false, encryptedPayload: undefined,
    isLocalOnly: sorted.some((note) => note.isLocalOnly),
    attachments: sorted.flatMap((note) => note.attachments),
    relatedNoteIds: [...new Set(sorted.flatMap((note) => note.relatedNoteIds))],
    history: [], historyCount: 0, createdAt: now, updatedAt: now, deletedAt: null,
  };
}

export function getNextReminderAt(from: number, recurrence: NoteRecurrence): number | null {
  if (recurrence === 'none') return null;
  const date = new Date(from);
  if (recurrence === 'daily') date.setDate(date.getDate() + 1);
  if (recurrence === 'weekdays') {
    do { date.setDate(date.getDate() + 1); } while (date.getDay() === 0 || date.getDay() === 6);
  }
  if (recurrence === 'weekly') date.setDate(date.getDate() + 7);
  if (recurrence === 'monthly') {
    const day = date.getDate();
    date.setDate(1); date.setMonth(date.getMonth() + 1);
    date.setDate(Math.min(day, new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate()));
  }
  return date.getTime();
}

export function getNoteUrls(content: string): string[] {
  URL_PATTERN.lastIndex = 0;
  return [...new Set(content.match(URL_PATTERN) || [])];
}

export function getCloudSyncNotes(notes: Note[]): Note[] { return notes.filter((note) => !note.isLocalOnly); }

export function shouldAutoPurge(note: Note, now = Date.now(), retentionDays = 7): boolean {
  return note.deletedAt != null && retentionDays > 0 && now - note.deletedAt >= retentionDays * 86400000;
}

export function makeTemplate(note: Note, name: string): Note {
  const cleanName = name.trim().slice(0, 80);
  if (!cleanName) throw new Error('Template name is required.');
  return {
    ...note, id: 'template-' + cleanName.toLocaleLowerCase().replace(/[^a-z0-9]+/g, '-'),
    title: cleanName, isPinned: false, isArchived: false, isLocked: false, isEncrypted: false,
    encryptedPayload: undefined, relatedNoteIds: [], history: [], historyCount: 0, createdAt: 0, updatedAt: 0,
  };
}
