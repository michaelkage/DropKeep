import JSZip from 'jszip';
import type { Attachment, Note } from '../../types/note';
import { normalizeFolderPath } from '../folders';
import { computeTextHash } from '../heuristics';
import { parseFrontmatter } from './markdownParser';

function extractBearTagTokens(text: string): string[] {
  const found = new Set<string>();
  // Bear supports #tag, #parent/subtag, and #multi word tag#
  const multiWordRx = /(?:^|\s)#([A-Za-z0-9][A-Za-z0-9 _/-]{1,48})#/g;
  let m: RegExpExecArray | null;
  while ((m = multiWordRx.exec(text)) !== null) {
    const cleaned = m[1].trim().replace(/\s+/g, '-');
    if (cleaned) found.add(cleaned);
  }

  const singleRx = /(?:^|\s)#([A-Za-z][A-Za-z0-9_/-]{0,48})(?=\s|$|[.,;:!?])/g;
  while ((m = singleRx.exec(text)) !== null) {
    const cleaned = m[1].trim().replace(/\/+$/, '');
    if (cleaned) found.add(cleaned);
  }

  return Array.from(found);
}

export async function parseBearMarkdownNote(params: {
  rawText: string;
  relativePath: string;
  existingHashes: Set<string>;
  defaultFolder?: string;
}): Promise<{
  note: Note | null;
  folder: string;
  skippedDuplicate: boolean;
  referencedAssets: string[];
}> {
  const { rawText, relativePath, existingHashes, defaultFolder = 'Bear Import' } = params;
  const { meta, body } = parseFrontmatter(rawText);

  const normalizedRel = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = normalizedRel.split('/').filter(Boolean);
  const fileName = parts.pop() || 'Bear Note';
  const fallbackTitle = fileName.replace(/\.(md|markdown|txt)$/i, '');

  let title = typeof meta.title === 'string' && meta.title.trim() ? meta.title.trim() : '';
  let content = body.trim();

  if (!title) {
    const h1 = /^#\s+(.+)(?:\r?\n([\s\S]*))?$/.exec(content);
    if (h1) {
      title = h1[1].trim();
      content = (h1[2] || '').trim();
    } else {
      title = fallbackTitle;
    }
  }

  const bearTags = extractBearTagTokens(content);
  const fmTags = Array.isArray(meta.tags)
    ? meta.tags.map((t) => String(t).replace(/^#/, '').trim()).filter(Boolean)
    : typeof meta.tags === 'string'
    ? meta.tags.split(',').map((t) => t.replace(/^#/, '').trim()).filter(Boolean)
    : [];

  const allRawTags = Array.from(new Set([...fmTags, ...bearTags]));

  // Map deepest nested Bear #parent/subtag hierarchy to DropKeep folder path
  let folder = defaultFolder;
  const nestedTag = allRawTags
    .filter((t) => t.includes('/'))
    .sort((a, b) => b.split('/').length - a.split('/').length)[0];

  if (typeof meta.folder === 'string' && meta.folder.trim()) {
    folder = normalizeFolderPath(meta.folder);
  } else if (nestedTag) {
    folder = normalizeFolderPath(nestedTag);
  } else if (allRawTags.length > 0 && !allRawTags[0].includes('/')) {
    folder = normalizeFolderPath(allRawTags[0]);
  }

  const flatTags = Array.from(
    new Set(
      allRawTags
        .flatMap((t) => t.split('/'))
        .map((t) => t.trim().toLowerCase())
        .filter(Boolean)
    )
  );

  // Extract relative image/attachment references inside Bear markdown (e.g. ![alt](assets/foo.png))
  const referencedAssets: string[] = [];
  const assetRx = /!\[[^\]]*\]\(([^)]+)\)|\[[^\]]+\]\((assets\/[^)]+)\)/g;
  let am: RegExpExecArray | null;
  while ((am = assetRx.exec(content)) !== null) {
    const target = (am[1] || am[2] || '').trim();
    if (target && !/^https?:\/\//i.test(target) && !target.startsWith('data:')) {
      referencedAssets.push(decodeURIComponent(target));
    }
  }

  const hash = await computeTextHash(`bear|${folder}|${title}|${content}`);
  if (existingHashes.has(hash)) {
    return { note: null, folder, skippedDuplicate: true, referencedAssets: [] };
  }
  existingHashes.add(hash);

  const now = Date.now();
  return {
    note: {
      id: `note-${now}-${Math.random().toString(36).slice(2, 8)}`,
      title,
      content,
      folder,
      tags: flatTags,
      color: 'default',
      isPinned: Boolean(meta.pinned),
      isArchived: Boolean(meta.archived),
      isLocked: false,
      attachments: [],
      relatedNoteIds: [],
      history: [],
      takeoutSourceHash: hash,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    },
    folder,
    skippedDuplicate: false,
    referencedAssets,
  };
}

export async function parseBearArchiveZip(params: {
  file: File | Blob | ArrayBuffer | Uint8Array;
  existingHashes: Set<string>;
  defaultFolder?: string;
  onAsset?: (info: {
    bytes: Uint8Array;
    fileName: string;
    mimeType: string;
  }) => Promise<Attachment | null>;
}): Promise<{
  notes: Note[];
  folders: string[];
  skippedDuplicates: number;
  importedAttachments: number;
}> {
  const { file, existingHashes, defaultFolder = 'Bear Import', onAsset } = params;
  const zip = await JSZip.loadAsync(file);
  const entries = Object.values(zip.files).filter((e) => !e.dir);

  const byPath = new Map<string, JSZip.JSZipObject>();
  for (const e of entries) {
    byPath.set(e.name.replace(/\\/g, '/').toLowerCase(), e);
  }

  const mdEntries = entries.filter((e) => /\.(md|markdown|txt)$/i.test(e.name));
  const notes: Note[] = [];
  const folders = new Set<string>();
  let skippedDuplicates = 0;
  let importedAttachments = 0;

  for (const entry of mdEntries) {
    const rawText = await entry.async('string');
    const parsed = await parseBearMarkdownNote({
      rawText,
      relativePath: entry.name,
      existingHashes,
      defaultFolder,
    });
    if (parsed.skippedDuplicate) {
      skippedDuplicates += 1;
      continue;
    }
    if (!parsed.note) continue;

    if (onAsset && parsed.referencedAssets.length > 0) {
      const entryDir = entry.name.replace(/\\/g, '/').split('/').slice(0, -1).join('/');
      for (const relRef of parsed.referencedAssets) {
        const cleanRef = relRef.replace(/^\.\//, '').replace(/^\/+/, '');
        const candidateKeys = [
          entryDir ? `${entryDir}/${cleanRef}`.toLowerCase() : cleanRef.toLowerCase(),
          cleanRef.toLowerCase(),
        ];
        const assetEntry = candidateKeys.map((k) => byPath.get(k)).find(Boolean);
        if (!assetEntry) continue;
        const bytes = await assetEntry.async('uint8array');
        const ext = cleanRef.split('.').pop()?.toLowerCase() || '';
        const mimeType =
          ext === 'png'
            ? 'image/png'
            : ext === 'jpg' || ext === 'jpeg'
            ? 'image/jpeg'
            : ext === 'webp'
            ? 'image/webp'
            : ext === 'gif'
            ? 'image/gif'
            : ext === 'pdf'
            ? 'application/pdf'
            : 'application/octet-stream';
        const fileName = cleanRef.split('/').pop() || 'asset';
        const att = await onAsset({ bytes, fileName, mimeType });
        if (att) {
          parsed.note.attachments.push(att);
          importedAttachments += 1;
        }
      }
    }

    notes.push(parsed.note);
    folders.add(parsed.folder);
  }

  return {
    notes,
    folders: Array.from(folders),
    skippedDuplicates,
    importedAttachments,
  };
}
