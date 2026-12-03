import JSZip from 'jszip';
import type { Attachment, FolderItem, Note, NoteColor } from '../types/note';
import { computeTextHash } from './heuristics';
import { normalizeFolderPath } from './folders';
import { saveAttachmentBlob } from './storage';
import { importGoogleTakeoutFiles } from './takeoutImporter';

export type ImportSourceFormat =
  | 'auto'
  | 'keep'
  | 'markdown'
  | 'evernote'
  | 'notion'
  | 'dropkeep';

export interface UnifiedImportSummary {
  formatDetected: string;
  importedNotes: Note[];
  skippedDuplicates: number;
  skippedTrashed: number;
  importedAttachments: number;
  newFolders: string[];
}

function parseFrontmatter(raw: string): {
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

function cleanNotionSuffix(name: string): string {
  // Notion appends a 32-hex ID before file extensions or folder names
  return name.replace(/\s+[0-9a-f]{32}(\.[^.]+)?$/i, '$1').trim();
}

function parseCsvRows(csvText: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < csvText.length; i++) {
    const ch = csvText[i];
    if (inQuotes) {
      if (ch === '"') {
        if (csvText[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && csvText[i + 1] === '\n') i += 1;
      row.push(field);
      if (row.some((c) => c.trim().length > 0)) rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.some((c) => c.trim().length > 0)) rows.push(row);
  }
  return rows;
}

function parseEvernoteDate(raw?: string | null): number {
  if (!raw) return Date.now();
  // Format: 20240512T143022Z
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z?$/.exec(raw.trim());
  if (!m) return Date.now();
  return Date.UTC(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4]),
    Number(m[5]),
    Number(m[6])
  );
}

function enmlToMarkdown(enmlXml: string): string {
  const doc = new DOMParser().parseFromString(enmlXml, 'text/xml');
  const root = doc.querySelector('en-note') || doc.documentElement;
  if (!root) return '';

  const lines: string[] = [];

  const walk = (node: Node, buf: string[]) => {
    if (node.nodeType === Node.TEXT_NODE) {
      buf.push(node.textContent || '');
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as Element;
    const tag = el.tagName.toLowerCase();

    if (tag === 'en-todo') {
      const checked = el.getAttribute('checked') === 'true';
      buf.push(checked ? '- [x] ' : '- [ ] ');
      return;
    }
    if (tag === 'br') {
      buf.push('\n');
      return;
    }
    if (tag === 'a') {
      const href = el.getAttribute('href') || '';
      const label = (el.textContent || '').trim();
      if (href && label && label !== href) {
        buf.push(`[${label}](${href})`);
      } else {
        buf.push(href || label);
      }
      return;
    }
    if (tag === 'li') {
      const inner: string[] = [];
      el.childNodes.forEach((c) => walk(c, inner));
      const text = inner.join('').trim();
      if (text) lines.push(text.startsWith('- [') ? text : `- ${text}`);
      return;
    }
    if (tag === 'h1' || tag === 'h2' || tag === 'h3') {
      const prefix = tag === 'h1' ? '# ' : tag === 'h2' ? '## ' : '### ';
      const text = (el.textContent || '').trim();
      if (text) lines.push(`${prefix}${text}`);
      return;
    }
    if (tag === 'div' || tag === 'p') {
      const inner: string[] = [];
      el.childNodes.forEach((c) => walk(c, inner));
      const text = inner.join('').trim();
      if (text) lines.push(text);
      return;
    }
    if (tag === 'en-media') {
      return;
    }
    el.childNodes.forEach((c) => walk(c, buf));
  };

  const rootBuf: string[] = [];
  root.childNodes.forEach((c) => walk(c, rootBuf));
  const tail = rootBuf.join('').trim();
  if (tail) lines.push(tail);

  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function base64ToBlob(base64: string, mimeType: string): Blob {
  const cleaned = base64.replace(/\s+/g, '');
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType });
}

async function importMarkdownEntry(params: {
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
    ? meta.tags.split(',').map((t) => t.trim().replace(/^#/, '').toLowerCase()).filter(Boolean)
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

export async function importNotesFromAnyApp(
  files: FileList | File[],
  existingNotes: Note[],
  sourceHint: ImportSourceFormat = 'auto'
): Promise<UnifiedImportSummary> {
  const fileArr = Array.from(files);
  const existingHashes = new Set(
    existingNotes.map((n) => n.takeoutSourceHash).filter((h): h is string => Boolean(h))
  );
  const existingIds = new Set(existingNotes.map((n) => n.id));

  const importedNotes: Note[] = [];
  const newFolders = new Set<string>();
  let skippedDuplicates = 0;
  let skippedTrashed = 0;
  let importedAttachments = 0;
  const detectedFormats = new Set<string>();

  const keepBatch: File[] = [];

  for (const file of fileArr) {
    const lower = file.name.toLowerCase();

    // 1. Evernote .enex XML
    if (sourceHint === 'evernote' || lower.endsWith('.enex')) {
      detectedFormats.add('Evernote (.enex)');
      const xmlText = await file.text();
      const doc = new DOMParser().parseFromString(xmlText, 'text/xml');
      const noteEls = Array.from(doc.querySelectorAll('note'));

      for (const noteEl of noteEls) {
        const title = (noteEl.querySelector('title')?.textContent || '').trim();
        const rawEnml = noteEl.querySelector('content')?.textContent || '';
        const content = enmlToMarkdown(rawEnml);
        const created = parseEvernoteDate(noteEl.querySelector('created')?.textContent);
        const updated = parseEvernoteDate(noteEl.querySelector('updated')?.textContent);
        const tags = Array.from(noteEl.querySelectorAll('tag'))
          .map((t) => (t.textContent || '').trim().toLowerCase().replace(/\s+/g, '-'))
          .filter(Boolean);

        const hash = await computeTextHash(`enex|${title}|${content}|${created}`);
        if (existingHashes.has(hash)) {
          skippedDuplicates += 1;
          continue;
        }
        existingHashes.add(hash);

        const attachments: Attachment[] = [];
        const resources = Array.from(noteEl.querySelectorAll('resource'));
        for (const resEl of resources) {
          const dataB64 = resEl.querySelector('data')?.textContent;
          if (!dataB64) continue;
          const mime =
            resEl.querySelector('mime')?.textContent?.trim() || 'application/octet-stream';
          const fileName =
            resEl.querySelector('resource-attributes > file-name')?.textContent?.trim() ||
            `evernote-attachment-${attachments.length + 1}`;
          try {
            const blob = base64ToBlob(dataB64, mime);
            const attId = `att-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
            const blobKey = `enex-${attId}`;
            await saveAttachmentBlob(blobKey, blob);
            attachments.push({
              id: attId,
              name: fileName,
              mimeType: mime,
              size: blob.size,
              localBlobKey: blobKey,
              createdAt: created,
            });
            importedAttachments += 1;
          } catch {
            // Skip malformed resource
          }
        }

        const folder = 'Evernote Import';
        newFolders.add(folder);
        importedNotes.push({
          id: `note-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          title,
          content,
          folder,
          tags,
          color: 'default',
          isPinned: false,
          isArchived: false,
          isLocked: false,
          attachments,
          relatedNoteIds: [],
          history: [],
          takeoutSourceHash: hash,
          createdAt: created,
          updatedAt: updated,
          deletedAt: null,
        });
      }
      continue;
    }

    // 2. CSV (Notion / generic CSV tables)
    if (sourceHint === 'notion' && lower.endsWith('.csv') || lower.endsWith('.csv')) {
      detectedFormats.add('CSV / Notion Table');
      const csvText = await file.text();
      const rows = parseCsvRows(csvText);
      if (rows.length >= 2) {
        const headers = rows[0].map((h) => h.trim().toLowerCase());
        const findCol = (candidates: string[]) =>
          headers.findIndex((h) => candidates.some((c) => h.includes(c)));

        const titleCol = findCol(['title', 'name', 'subject']);
        const contentCol = findCol(['content', 'body', 'notes', 'description', 'text']);
        const folderCol = findCol(['folder', 'category', 'collection', 'status']);
        const tagsCol = findCol(['tag', 'label']);
        const urlCol = findCol(['url', 'link']);

        for (let r = 1; r < rows.length; r++) {
          const cols = rows[r];
          const title = (titleCol >= 0 ? cols[titleCol] : cols[0] || '').trim();
          const bodyParts: string[] = [];
          if (contentCol >= 0 && cols[contentCol]?.trim()) {
            bodyParts.push(cols[contentCol].trim());
          } else {
            // Collect remaining non-header cells cleanly
            cols.forEach((val, idx) => {
              if (
                idx !== titleCol &&
                idx !== folderCol &&
                idx !== tagsCol &&
                idx !== urlCol &&
                val.trim()
              ) {
                bodyParts.push(`**${rows[0][idx]}**: ${val.trim()}`);
              }
            });
          }
          if (urlCol >= 0 && cols[urlCol]?.trim()) {
            bodyParts.push(cols[urlCol].trim());
          }
          const content = bodyParts.join('\n\n').trim();
          if (!title && !content) continue;

          const folder =
            folderCol >= 0 && cols[folderCol]?.trim()
              ? normalizeFolderPath(cols[folderCol].trim())
              : 'Imported CSV';
          newFolders.add(folder);

          const tags =
            tagsCol >= 0 && cols[tagsCol]?.trim()
              ? cols[tagsCol]
                  .split(/[,;]/)
                  .map((t) => t.trim().toLowerCase().replace(/\s+/g, '-'))
                  .filter(Boolean)
              : [];

          const hash = await computeTextHash(`csv|${folder}|${title}|${content}`);
          if (existingHashes.has(hash)) {
            skippedDuplicates += 1;
            continue;
          }
          existingHashes.add(hash);

          const now = Date.now();
          importedNotes.push({
            id: `note-${now}-${Math.random().toString(36).slice(2, 8)}`,
            title,
            content,
            folder,
            tags,
            color: 'default',
            isPinned: false,
            isArchived: false,
            isLocked: false,
            attachments: [],
            relatedNoteIds: [],
            history: [],
            takeoutSourceHash: hash,
            createdAt: now,
            updatedAt: now,
            deletedAt: null,
          });
        }
      }
      continue;
    }

    // 3. Markdown / Plain Text
    if (lower.endsWith('.md') || lower.endsWith('.markdown') || lower.endsWith('.txt')) {
      detectedFormats.add('Markdown / Text');
      const text = await file.text();
      const rel =
        (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
      const res = await importMarkdownEntry({
        rawText: text,
        relativePath: rel,
        existingHashes,
        defaultFolder: 'Markdown Import',
        cleanNotionIds: sourceHint === 'notion',
      });
      if (res.skippedDuplicate) skippedDuplicates += 1;
      else if (res.note) {
        importedNotes.push(res.note);
        newFolders.add(res.folder);
      }
      continue;
    }

    // 4. JSON (DropKeep Backup vs Google Keep JSON)
    if (lower.endsWith('.json')) {
      const text = await file.text();
      let parsed: Record<string, unknown> | null = null;
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        parsed = null;
      }

      if (
        parsed &&
        (parsed.app === 'DropKeep' || Array.isArray(parsed.notes)) &&
        sourceHint !== 'keep'
      ) {
        detectedFormats.add('DropKeep Backup JSON');
        const rawNotes = Array.isArray(parsed.notes) ? (parsed.notes as Note[]) : [];
        for (const n of rawNotes) {
          if (n.deletedAt) {
            skippedTrashed += 1;
            continue;
          }
          const hash = await computeTextHash(`dk|${n.id}|${n.title}|${n.content}`);
          if (existingIds.has(n.id) || existingHashes.has(hash)) {
            skippedDuplicates += 1;
            continue;
          }
          existingIds.add(n.id);
          existingHashes.add(hash);
          const folder = normalizeFolderPath(n.folder || 'Inbox');
          newFolders.add(folder);
          importedNotes.push({
            ...n,
            folder,
            color: (n.color || 'default') as NoteColor,
            attachments: n.attachments || [],
            relatedNoteIds: n.relatedNoteIds || [],
            history: n.history || [],
            tags: n.tags || [],
          });
        }
        continue;
      }

      keepBatch.push(file);
      continue;
    }

    // 5. ZIP archive (Inspect contents to distinguish Google Keep Takeout vs Obsidian/Notion Markdown vault)
    if (lower.endsWith('.zip')) {
      const zip = await JSZip.loadAsync(file);
      const entries = Object.values(zip.files).filter((e) => !e.dir);
      const hasKeepJson = entries.some(
        (e) =>
          e.name.toLowerCase().endsWith('.json') &&
          (e.name.toLowerCase().includes('keep/') || sourceHint === 'keep')
      );
      const mdEntries = entries.filter((e) =>
        /\.(md|markdown|txt)$/i.test(e.name)
      );

      if (
        (sourceHint === 'markdown' || sourceHint === 'notion' || (!hasKeepJson && mdEntries.length > 0)) &&
        sourceHint !== 'keep'
      ) {
        detectedFormats.add(sourceHint === 'notion' ? 'Notion Export (.zip)' : 'Markdown Vault (.zip)');
        for (const entry of mdEntries) {
          const text = await entry.async('string');
          const res = await importMarkdownEntry({
            rawText: text,
            relativePath: entry.name,
            existingHashes,
            defaultFolder: sourceHint === 'notion' ? 'Notion Import' : 'Markdown Import',
            cleanNotionIds: sourceHint === 'notion',
          });
          if (res.skippedDuplicate) skippedDuplicates += 1;
          else if (res.note) {
            importedNotes.push(res.note);
            newFolders.add(res.folder);
          }
        }
        continue;
      }

      // Default ZIP handling -> Google Keep Takeout
      keepBatch.push(file);
    }
  }

  if (keepBatch.length > 0) {
    detectedFormats.add('Google Keep (Takeout)');
    const keepResult = await importGoogleTakeoutFiles(keepBatch, existingNotes);
    importedNotes.push(...keepResult.importedNotes);
    skippedDuplicates += keepResult.skippedDuplicates;
    skippedTrashed += keepResult.skippedTrashed;
    importedAttachments += keepResult.importedAttachments;
    keepResult.newFolders.forEach((f) => newFolders.add(normalizeFolderPath(f)));
  }

  return {
    formatDetected: Array.from(detectedFormats).join(', ') || 'Notes Import',
    importedNotes,
    skippedDuplicates,
    skippedTrashed,
    importedAttachments,
    newFolders: Array.from(newFolders),
  };
}
