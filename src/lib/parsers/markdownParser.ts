import type { Note } from '../../types/note';
import { normalizeFolderPath } from '../folders';
import { computeTextHash } from '../heuristics';

export function parseFrontmatter(raw: string): {
  meta: Record<string, string | string[] | boolean>;
  body: string;
} {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (!match) return { meta: {}, body: raw };

  const meta: Record<string, string | string[] | boolean> = {};
  const lines = match[1].split(/\r?\n/);
  let currentArrayKey: string | null = null;

  for (const line of lines) {
    const arrayItem = /^\s*-\s+(.*)$/.exec(line);
    if (arrayItem && currentArrayKey) {
      const existing = Array.isArray(meta[currentArrayKey])
        ? (meta[currentArrayKey] as string[])
        : [];
      meta[currentArrayKey] = [...existing, arrayItem[1].trim().replace(/^["']|["']$/g, '')];
      continue;
    }
    currentArrayKey = null;

    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1].toLowerCase();
    const val = kv[2].trim();

    if (!val) {
      currentArrayKey = key;
      meta[key] = [];
    } else if (val.startsWith('[') && val.endsWith(']')) {
      meta[key] = val
        .slice(1, -1)
        .split(',')
        .map((s) => s.trim().replace(/^["']|["']$/g, ''))
        .filter(Boolean);
    } else if (val === 'true' || val === 'false') {
      meta[key] = val === 'true';
    } else {
      meta[key] = val.replace(/^["']|["']$/g, '');
    }
  }

  return { meta, body: match[2] };
}

export function cleanNotionSuffix(name: string): string {
  return name.replace(/\s+[0-9a-f]{32}(\.[^.]+)?$/i, '$1').trim();
}

export async function parseMarkdownNote(params: {
  rawText: string;
  relativePath: string;
  existingHashes: Set<string>;
  defaultFolder: string;
  cleanNotionIds?: boolean;
}): Promise<{ note: Note | null; folder: string; skippedDuplicate: boolean }> {
  const { rawText, relativePath, existingHashes, defaultFolder, cleanNotionIds } = params;
  const { meta, body } = parseFrontmatter(rawText);

  const normalizedRel = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = normalizedRel.split('/').filter(Boolean);
  const fileName = parts.pop() || 'Imported Note';
  const baseTitle = (cleanNotionIds ? cleanNotionSuffix(fileName) : fileName).replace(
    /\.(md|markdown|txt)$/i,
    ''
  );

  let folderPath = defaultFolder;
  if (typeof meta.folder === 'string' && meta.folder.trim()) {
    folderPath = normalizeFolderPath(meta.folder);
  } else if (parts.length > 0) {
    const cleanedParts = cleanNotionIds ? parts.map(cleanNotionSuffix) : parts;
    folderPath = normalizeFolderPath(cleanedParts.join('/'));
  }

  let title = typeof meta.title === 'string' && meta.title.trim() ? meta.title.trim() : '';
  let content = body.trim();

  if (!title) {
    const h1Match = /^#\s+(.+)\r?\n?([\s\S]*)$/.exec(content);
    if (h1Match) {
      title = (cleanNotionIds ? cleanNotionSuffix(h1Match[1]) : h1Match[1]).trim();
      content = h1Match[2].trim();
    } else {
      title = baseTitle;
    }
  }

  const inlineTags = Array.from(
    new Set(
      (content.match(/(?:^|\s)#([A-Za-z][A-Za-z0-9_-]{1,30})/g) || []).map((m) =>
        m.trim().slice(1).toLowerCase()
      )
    )
  );
  const fmTags = Array.isArray(meta.tags)
    ? meta.tags.map((t) => String(t).replace(/^#/, '').toLowerCase())
    : typeof meta.tags === 'string'
    ? meta.tags
        .split(',')
        .map((t) => t.trim().replace(/^#/, '').toLowerCase())
        .filter(Boolean)
    : [];
  const tags = Array.from(new Set([...fmTags, ...inlineTags]));

  const hash = await computeTextHash(`md|${folderPath}|${title}|${content}`);
  if (existingHashes.has(hash)) {
    return { note: null, folder: folderPath, skippedDuplicate: true };
  }
  existingHashes.add(hash);

  const now = Date.now();
  return {
    note: {
      id: `note-${now}-${Math.random().toString(36).slice(2, 8)}`,
      title,
      content,
      folder: folderPath,
      tags,
      color: 'default',
      isPinned: Boolean(meta.pinned),
      isArchived: Boolean(meta.archived),
      isLocked: Boolean(meta.locked),
      attachments: [],
      relatedNoteIds: [],
      history: [],
      takeoutSourceHash: hash,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    },
    folder: folderPath,
    skippedDuplicate: false,
  };
}
