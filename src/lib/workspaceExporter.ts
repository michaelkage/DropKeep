import JSZip from 'jszip';
import type { AppSettings, FolderItem, Note, NoteVersion } from '../types/note';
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
    `localOnly: ${Boolean(note.isLocalOnly)}`,
    ...(note.background ? [`background: ${yamlEscape(note.background)}`] : []),
    ...(note.reminderLocation ? [`reminderLocation: ${yamlEscape(JSON.stringify(note.reminderLocation))}`] : []),
  ];
  if (typeof note.dueAt === 'number' && Number.isFinite(note.dueAt)) {
    lines.push(`dueAt: ${yamlEscape(new Date(note.dueAt).toISOString())}`);
  }
  if (note.recurrence && note.recurrence !== 'none') {
    lines.push(`recurrence: ${yamlEscape(note.recurrence)}`);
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

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatInlineHtml(raw: string): string {
  return escapeHtml(raw)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/==([^=]+)==/g, '<mark>$1</mark>');
}

function renderBasicMarkdownHtml(content: string): string {
  const lines = content.split('\n');
  const out: string[] = [];
  let inCode = false;
  let codeLines: string[] = [];

  for (const line of lines) {
    if (line.trimStart().startsWith('```')) {
      if (inCode) {
        out.push(`<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
        codeLines = [];
        inCode = false;
      } else {
        inCode = true;
      }
      continue;
    }
    if (inCode) {
      codeLines.push(line);
      continue;
    }
    const hMatch = /^(#{1,3})\s+(.*)$/.exec(line);
    if (hMatch) {
      const level = hMatch[1].length;
      out.push(`<h${level}>${formatInlineHtml(hMatch[2])}</h${level}>`);
      continue;
    }
    const cbMatch = /^(\s*)-\s+\[([ xX])\]\s+(.*)$/.exec(line);
    if (cbMatch) {
      const checked = cbMatch[2].toLowerCase() === 'x';
      out.push(
        `<div class="checklist"><input type="checkbox" disabled ${checked ? 'checked' : ''} /> <span class="${checked ? 'done' : ''}">${formatInlineHtml(cbMatch[3])}</span></div>`
      );
      continue;
    }
    if (/^\s*[-*]\s+/.test(line)) {
      out.push(`<li>${formatInlineHtml(line.replace(/^\s*[-*]\s+/, ''))}</li>`);
      continue;
    }
    if (!line.trim()) {
      out.push('<br />');
      continue;
    }
    out.push(`<p>${formatInlineHtml(line)}</p>`);
  }
  if (inCode && codeLines.length > 0) {
    out.push(`<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
  }
  return out.join('\n');
}

export function buildStandaloneHtmlNote(note: Note): string {
  const title = note.title?.trim() || 'Untitled Note';
  const tagsHtml = (note.tags || [])
    .map((t) => `<span class="tag">#${escapeHtml(t)}</span>`)
    .join(' ');
  const bodyHtml = note.isEncrypted
    ? '<p><em>Sacred Vault encrypted note. Decrypt inside DropKeep to read plaintext.</em></p>'
    : renderBasicMarkdownHtml(note.content || '');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: #1e293b; background: #fafaf9; max-width: 720px; margin: 40px auto; padding: 0 20px; line-height: 1.65; }
  header { border-bottom: 1px solid #e2e8f0; padding-bottom: 16px; margin-bottom: 24px; }
  h1 { margin: 0 0 8px 0; font-size: 1.75rem; }
  .meta { font-size: 0.82rem; color: #64748b; display: flex; gap: 12px; flex-wrap: wrap; }
  .tag { color: #2563eb; margin-right: 6px; }
  pre { background: #0f172a; color: #f8fafc; padding: 14px; border-radius: 10px; overflow-x: auto; font-size: 0.85rem; }
  code { font-family: ui-monospace, SFMono-Regular, monospace; background: #e2e8f0; padding: 1px 5px; border-radius: 4px; font-size: 0.9em; }
  pre code { background: transparent; padding: 0; }
  mark { background: #fef08a; padding: 0 3px; border-radius: 3px; }
  .checklist { display: flex; align-items: center; gap: 8px; margin: 4px 0; }
  .done { text-decoration: line-through; color: #94a3b8; }
</style>
</head>
<body>
  <header>
    <h1>${escapeHtml(title)}</h1>
    <div class="meta">
      <span>Folder: ${escapeHtml(normalizeFolderPath(note.folder || 'Inbox'))}</span>
      <span>Updated: ${escapeHtml(new Date(note.updatedAt).toLocaleString())}</span>
      ${tagsHtml ? `<span>${tagsHtml}</span>` : ''}
    </div>
  </header>
  <main>
    ${bodyHtml}
  </main>
</body>
</html>\n`;
}

export function buildStandaloneHtmlWorkspace(notes: Note[]): string {
  const sections = notes.filter((note) => !note.deletedAt).map((note) => {
    const title = note.title?.trim() || 'Untitled Note';
    const body = note.isEncrypted
      ? '<p><em>Sacred Vault encrypted note. Decrypt inside DropKeep to read plaintext.</em></p>'
      : renderBasicMarkdownHtml(note.content || '');
    const tags = (note.tags || []).map((tag) => '<span class="tag">#' + escapeHtml(tag) + '</span>').join(' ');
    return '<article><header><h1>' + escapeHtml(title) + '</h1><div class="meta">' + escapeHtml(normalizeFolderPath(note.folder || 'Inbox')) + ' · ' + escapeHtml(new Date(note.updatedAt).toLocaleString()) + ' ' + tags + '</div></header><main>' + body + '</main></article>';
  }).join('<div class="page-break"></div>');
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>DropKeep selected notes</title><style>body{font-family:Arial,sans-serif;color:#1e293b;max-width:800px;margin:32px auto;padding:0 24px;line-height:1.6}article{break-after:page;margin-bottom:48px}header{border-bottom:1px solid #ddd;margin-bottom:20px}h1{font-size:24px}.meta,.tag{font-size:12px;color:#64748b}pre{background:#0f172a;color:#fff;padding:14px;border-radius:8px;white-space:pre-wrap}code{font-family:monospace}.checklist{display:flex;gap:8px}.done{text-decoration:line-through;color:#94a3b8}.page-break{break-after:page}@media print{body{margin:0 auto}.page-break{break-after:page}}</style></head><body>' + sections + '</body></html>';
}

export async function exportWorkspaceZipArchive(params: {
  notes: Note[];
  folders: string[];
  folderRecords?: FolderItem[];
  settings?: Partial<AppSettings>;
  purgedNoteIds?: Record<string, number>;
  includeTrash?: boolean;
  readNoteHistory?: (noteId: string) => Promise<NoteVersion[]>;
  readAttachmentBytes?: (localBlobKey: string) => Promise<Uint8Array | Blob | null>;
}): Promise<{ blob: Blob; uint8: Uint8Array; exportedNotes: number; exportedAttachments: number }> {
  const {
    notes,
    folders,
    folderRecords = [],
    settings,
    purgedNoteIds = {},
    includeTrash = false,
    readNoteHistory,
    readAttachmentBytes,
  } = params;
  const zip = new JSZip();

  const activeNotes = notes.filter((note) => !note.deletedAt);
  const archiveNotes = includeTrash ? notes : activeNotes;
  const snapshotNotes: Note[] = [];
  const usedPaths = new Set<string>();
  let exportedAttachments = 0;

  for (const note of archiveNotes) {
    // Sacred Vault history is not encrypted by the current vault implementation.
    // Never copy potentially plaintext historical versions into a portable archive.
    const fullHistory = note.isEncrypted
      ? []
      : readNoteHistory
        ? await readNoteHistory(note.id).catch(() => note.history || [])
        : note.history || [];
    snapshotNotes.push({
      ...note,
      content: note.isEncrypted ? '[Encrypted Sacred Note]' : note.content,
      attachments: (note.attachments || []).map((attachment) => ({ ...attachment, driveFileId: undefined })),
      history: fullHistory,
      historyCount: Math.max(note.historyCount || 0, fullHistory.length),
    });

    if (!note.deletedAt) {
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
    }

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

  // The JSON snapshot is authoritative for a lossless restore; Markdown files are for portability.
  const safeSettings = settings ? { ...settings } : undefined;
  if (safeSettings) {
    delete safeSettings.proxyPin;
    delete safeSettings.lastSyncedAt;
    delete safeSettings.lastSyncedSnapshotHash;
    delete safeSettings.lastRemoteModifiedTime;
  }

  const workspaceSnapshot = {
    app: 'DropKeep',
    kind: 'full-backup',
    version: 3,
    exportedAt: new Date().toISOString(),
    includeTrash,
    folders,
    folderRecords,
    notes: snapshotNotes,
    purgedNoteIds,
    settings: safeSettings,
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
    exportedNotes: snapshotNotes.length,
    exportedAttachments,
  };
}
