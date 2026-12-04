import JSZip from 'jszip';
import type { Note } from '../types/note';
import { normalizeFolderPath } from './folders';
import { getAttachmentBlob } from './storage';

function sanitizeZipSegment(segment: string, fallback = 'untitled'): string {
  const cleaned = segment
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') return fallback;
  return cleaned.slice(0, 96);
}

function sanitizeZipFolderPath(folderPath: string): string {
  const normalized = normalizeFolderPath(folderPath || 'Inbox');
  return normalized
    .split('/')
    .map((seg) => sanitizeZipSegment(seg, 'Inbox'))
    .join('/');
}

function yamlEscape(val: string): string {
  if (/[:#[\]{}&*!|>'"%@`]/.test(val) || /^\s|\s$/.test(val) || val === '') {
    return JSON.stringify(val);
  }
  return val;
}

export function buildMarkdownWithFrontmatter(note: Note): string {
  const lines: string[] = [
    '---',
    `id: ${yamlEscape(note.id)}`,
    `title: ${yamlEscape(note.title || 'Untitled')}`,
    `folder: ${yamlEscape(normalizeFolderPath(note.folder || 'Inbox'))}`,
    `pinned: ${Boolean(note.isPinned)}`,
    `archived: ${Boolean(note.isArchived)}`,
    `locked: ${Boolean(note.isLocked)}`,
    `encrypted: ${Boolean(note.isEncrypted)}`,
  ];
  if (typeof note.dueAt === 'number' && Number.isFinite(note.dueAt)) {
    lines.push(`dueAt: ${yamlEscape(new Date(note.dueAt).toISOString())}`);
  }
  lines.push(`createdAt: ${yamlEscape(new Date(note.createdAt).toISOString())}`);
  lines.push(`updatedAt: ${yamlEscape(new Date(note.updatedAt).toISOString())}`);
  if (note.tags && note.tags.length > 0) {
    lines.push('tags:');
    for (const tag of note.tags) {
      lines.push(`  - ${yamlEscape(tag)}`);
    }
  } else {
    lines.push('tags: []');
  }
  lines.push('---', '');

  if (note.isEncrypted) {
    lines.push('_Sacred Vault encrypted note. Decrypt inside DropKeep to read plaintext._');
  } else {
    if (note.title?.trim()) {
      lines.push(`# ${note.title.trim()}`, '');
    }
    lines.push(note.content || '');
  }

  if (note.attachments && note.attachments.length > 0) {
    lines.push('', '## Attachments');
    for (const att of note.attachments) {
      const safeName = sanitizeZipSegment(att.name, att.id);
      lines.push(`- [${safeName}](attachments/${sanitizeZipSegment(note.id)}/${safeName})`);
    }
  }

  return lines.join('\n').trimEnd() + '\n';
}

export async function exportWorkspaceZipArchive(params: {
  notes: Note[];
  folders: string[];
  purgedNoteIds?: Record<string, number>;
  readAttachmentBytes?: (localBlobKey: string) => Promise<Uint8Array | Blob | null>;
}): Promise<{ blob: Blob; uint8: Uint8Array; exportedNotes: number; exportedAttachments: number }> {
  const { notes, folders, purgedNoteIds = {}, readAttachmentBytes } = params;
  const zip = new JSZip();

  const activeNotes = notes.filter((n) => !n.deletedAt);
  const usedPaths = new Set<string>();
  let exportedAttachments = 0;

  for (const note of activeNotes) {
    const folderDir = sanitizeZipFolderPath(note.folder || 'Inbox');
    const baseName = sanitizeZipSegment(note.title || note.id, note.id);
    let candidatePath = `${folderDir}/${baseName}.md`;
    let suffix = 2;
    while (usedPaths.has(candidatePath.toLowerCase())) {
      candidatePath = `${folderDir}/${baseName} (${suffix}).md`;
      suffix += 1;
    }
    usedPaths.add(candidatePath.toLowerCase());

    zip.file(candidatePath, buildMarkdownWithFrontmatter(note));

    for (const att of note.attachments || []) {
      if (!att.localBlobKey) continue;
      let rawData: Uint8Array | Blob | null = null;
      if (readAttachmentBytes) {
        rawData = await readAttachmentBytes(att.localBlobKey);
      } else {
        rawData = (await getAttachmentBlob(att.localBlobKey)) ?? null;
      }
      if (!rawData) continue;
      const safeName = sanitizeZipSegment(att.name, att.id);
      const attPath = `attachments/${sanitizeZipSegment(note.id)}/${safeName}`;
      zip.file(attPath, rawData);
      exportedAttachments += 1;
    }
  }

  // Include lossless metadata snapshot so re-importing into DropKeep restores every property cleanly
  const workspaceSnapshot = {
    app: 'DropKeep',
    version: 2,
    exportedAt: new Date().toISOString(),
    folders,
    notes: activeNotes,
    purgedNoteIds,
  };
  zip.file('dropkeep-workspace.json', JSON.stringify(workspaceSnapshot, null, 2));

  const uint8 = await zip.generateAsync({
    type: 'uint8array',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });
  const bufCopy = new Uint8Array(uint8.byteLength);
  bufCopy.set(uint8);
  const blob = new Blob([bufCopy.buffer], { type: 'application/zip' });

  return {
    blob,
    uint8,
    exportedNotes: activeNotes.length,
    exportedAttachments,
  };
}
