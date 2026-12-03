import JSZip from 'jszip';
import type { Attachment, Note, NoteColor } from '../types/note';
import { computeTextHash } from './heuristics';
import { saveAttachmentBlob } from './storage';

interface KeepListItem {
  text?: string;
  isChecked?: boolean;
}

interface KeepLabel {
  name?: string;
}

interface KeepAnnotation {
  url?: string;
  title?: string;
}

interface KeepAttachment {
  filePath?: string;
  mimetype?: string;
}

interface KeepJsonNote {
  title?: string;
  textContent?: string;
  listContent?: KeepListItem[];
  labels?: KeepLabel[];
  annotations?: KeepAnnotation[];
  attachments?: KeepAttachment[];
  isPinned?: boolean;
  isArchived?: boolean;
  isTrashed?: boolean;
  color?: string;
  createdTimestampUsec?: number;
  userEditedTimestampUsec?: number;
}

export interface TakeoutImportSummary {
  importedNotes: Note[];
  skippedDuplicates: number;
  skippedTrashed: number;
  importedAttachments: number;
  newFolders: string[];
}

function mapKeepColor(keepColor?: string): NoteColor {
  switch ((keepColor || '').toUpperCase()) {
    case 'YELLOW':
    case 'ORANGE':
    case 'BROWN':
      return 'amber';
    case 'GREEN':
    case 'TEAL':
      return 'emerald';
    case 'BLUE':
    case 'CERULEAN':
      return 'sky';
    case 'PURPLE':
      return 'violet';
    case 'PINK':
    case 'RED':
      return 'rose';
    case 'GRAY':
      return 'slate';
    default:
      return 'default';
  }
}

function buildContentFromKeep(raw: KeepJsonNote): string {
  const parts: string[] = [];

  if (raw.textContent && raw.textContent.trim()) {
    parts.push(raw.textContent.trim());
  }

  if (Array.isArray(raw.listContent) && raw.listContent.length > 0) {
    const checklist = raw.listContent
      .filter((item) => typeof item.text === 'string' && item.text.trim().length > 0)
      .map((item) => `${item.isChecked ? '- [x]' : '- [ ]'} ${item.text!.trim()}`)
      .join('\n');
    if (checklist) {
      parts.push(checklist);
    }
  }

  const combinedSoFar = parts.join('\n\n');
  if (Array.isArray(raw.annotations) && raw.annotations.length > 0) {
    const extraLinks = raw.annotations
      .filter((a) => a.url && !combinedSoFar.includes(a.url))
      .map((a) => (a.title ? `- [${a.title}](${a.url})` : `- ${a.url}`));
    if (extraLinks.length > 0) {
      parts.push(extraLinks.join('\n'));
    }
  }

  return parts.join('\n\n').trim();
}

export async function importGoogleTakeoutFiles(
  files: FileList | File[],
  existingNotes: Note[]
): Promise<TakeoutImportSummary> {
  const existingHashes = new Set(
    existingNotes.map((n) => n.takeoutSourceHash).filter((h): h is string => Boolean(h))
  );

  const importedNotes: Note[] = [];
  const discoveredFolders = new Set<string>();
  let skippedDuplicates = 0;
  let skippedTrashed = 0;
  let importedAttachments = 0;

  const fileArr = Array.from(files);

  const processKeepNote = async (
    jsonText: string,
    sourceName: string,
    zipArchive?: JSZip,
    jsonZipDir?: string
  ) => {
    let raw: KeepJsonNote;
    try {
      raw = JSON.parse(jsonText) as KeepJsonNote;
    } catch {
      return;
    }

    if (raw.isTrashed) {
      skippedTrashed += 1;
      return;
    }

    const title = (raw.title || '').trim();
    const content = buildContentFromKeep(raw);
    const createdMs = raw.createdTimestampUsec
      ? Math.round(raw.createdTimestampUsec / 1000)
      : Date.now();
    const updatedMs = raw.userEditedTimestampUsec
      ? Math.round(raw.userEditedTimestampUsec / 1000)
      : createdMs;

    const labels = Array.isArray(raw.labels)
      ? raw.labels.map((l) => (l.name || '').trim()).filter(Boolean)
      : [];
    const tags = labels.map((l) => l.toLowerCase().replace(/\s+/g, '-'));
    const folder = labels[0] || 'Keep Import';
    discoveredFolders.add(folder);

    const hashSeed = `${title}|${content}|${createdMs}|${labels.join(',')}`;
    const takeoutSourceHash = await computeTextHash(hashSeed);

    if (existingHashes.has(takeoutSourceHash)) {
      skippedDuplicates += 1;
      return;
    }
    existingHashes.add(takeoutSourceHash);

    const attachments: Attachment[] = [];
    if (zipArchive && Array.isArray(raw.attachments)) {
      const allZipEntries = Object.values(zipArchive.files).filter((f) => !f.dir);
      for (const att of raw.attachments) {
        if (!att.filePath) continue;
        const targetBase = att.filePath.split('/').pop()?.toLowerCase() || att.filePath.toLowerCase();
        const candidatePath = jsonZipDir ? `${jsonZipDir}${att.filePath}` : att.filePath;
        const matchedEntry =
          zipArchive.file(candidatePath) ||
          zipArchive.file(att.filePath) ||
          allZipEntries.find(
            (entry) =>
              entry.name.toLowerCase().endsWith(`/${targetBase}`) ||
              entry.name.toLowerCase() === targetBase
          );

        if (matchedEntry) {
          const blob = await matchedEntry.async('blob');
          const mimeType = att.mimetype || blob.type || 'application/octet-stream';
          const typedBlob = blob.type ? blob : new Blob([blob], { type: mimeType });
          const attId = `att-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
          const blobKey = `takeout-${attId}`;
          await saveAttachmentBlob(blobKey, typedBlob);
          attachments.push({
            id: attId,
            name: att.filePath.split('/').pop() || sourceName,
            mimeType,
            size: typedBlob.size,
            localBlobKey: blobKey,
            createdAt: createdMs,
          });
          importedAttachments += 1;
        }
      }
    }

    if (!title && !content && attachments.length === 0) {
      return;
    }

    importedNotes.push({
      id: `note-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      title,
      content,
      folder,
      tags,
      color: mapKeepColor(raw.color),
      isPinned: Boolean(raw.isPinned),
      isArchived: Boolean(raw.isArchived),
      isLocked: false,
      attachments,
      relatedNoteIds: [],
      history: [],
      takeoutSourceHash,
      createdAt: createdMs,
      updatedAt: updatedMs,
      deletedAt: null,
    });
  };

  for (const file of fileArr) {
    const lower = file.name.toLowerCase();
    if (lower.endsWith('.zip')) {
      const zip = await JSZip.loadAsync(file);
      const jsonEntries = Object.values(zip.files).filter(
        (entry) => !entry.dir && entry.name.toLowerCase().endsWith('.json')
      );
      for (const entry of jsonEntries) {
        // Skip metadata files that aren't Keep notes (e.g. archive_browser)
        if (entry.name.toLowerCase().includes('labels.json')) continue;
        const text = await entry.async('string');
        const dirIdx = entry.name.lastIndexOf('/');
        const dir = dirIdx >= 0 ? entry.name.slice(0, dirIdx + 1) : '';
        await processKeepNote(text, entry.name, zip, dir);
      }
    } else if (lower.endsWith('.json')) {
      const text = await file.text();
      await processKeepNote(text, file.name);
    }
  }

  return {
    importedNotes,
    skippedDuplicates,
    skippedTrashed,
    importedAttachments,
    newFolders: Array.from(discoveredFolders),
  };
}
