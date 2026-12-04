import type { Note } from '../../types/note';
import { normalizeFolderPath } from '../folders';
import { computeTextHash } from '../heuristics';

export function parseCsvRows(csvText: string): string[][] {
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

export async function parseCsvNotes(params: {
  csvText: string;
  existingHashes: Set<string>;
  defaultFolder?: string;
}): Promise<{ notes: Note[]; skippedDuplicates: number; folders: string[] }> {
  const { csvText, existingHashes, defaultFolder = 'Imported CSV' } = params;
  const rows = parseCsvRows(csvText);
  const notes: Note[] = [];
  const folders = new Set<string>();
  let skippedDuplicates = 0;

  if (rows.length < 2) {
    return { notes, skippedDuplicates, folders: [] };
  }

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
        : normalizeFolderPath(defaultFolder);
    folders.add(folder);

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
    notes.push({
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

  return { notes, skippedDuplicates, folders: Array.from(folders) };
}
