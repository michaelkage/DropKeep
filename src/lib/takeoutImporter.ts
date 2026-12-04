import JSZip from 'jszip';
import type { Attachment, Note } from '../types/note';
import { saveAttachmentBlob } from './storage';
import { parseKeepJsonNote } from './parsers/keepParser';

export interface TakeoutImportSummary {
  importedNotes: Note[];
  skippedDuplicates: number;
  skippedTrashed: number;
  importedAttachments: number;
  newFolders: string[];
}

export async function importGoogleTakeoutFiles(
  files: FileList | File[],
  existingNotes: Note[],
  options?: { dryRun?: boolean }
): Promise<TakeoutImportSummary> {
  const dryRun = Boolean(options?.dryRun);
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
    const res = await parseKeepJsonNote({
      jsonText,
      existingHashes,
      resolveAttachment: async (att, createdMs): Promise<Attachment | null> => {
        if (!zipArchive || !att.filePath) return null;
        const allZipEntries = Object.values(zipArchive.files).filter((f) => !f.dir);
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

        if (!matchedEntry) return null;
        const blob = await matchedEntry.async('blob');
        const mimeType = att.mimetype || blob.type || 'application/octet-stream';
        const typedBlob = blob.type ? blob : new Blob([blob], { type: mimeType });
        const attId = `att-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const blobKey = `takeout-${attId}`;
        if (!dryRun) {
          await saveAttachmentBlob(blobKey, typedBlob);
        }
        importedAttachments += 1;
        return {
          id: attId,
          name: att.filePath.split('/').pop() || sourceName,
          mimeType,
          size: typedBlob.size,
          localBlobKey: blobKey,
          createdAt: createdMs,
        };
      },
    });

    if (res.skippedTrashed) skippedTrashed += 1;
    else if (res.skippedDuplicate) skippedDuplicates += 1;
    else if (res.note) {
      importedNotes.push(res.note);
      if (res.folder) discoveredFolders.add(res.folder);
    }
  };

  for (const file of fileArr) {
    const lower = file.name.toLowerCase();
    if (lower.endsWith('.zip')) {
      const zip = await JSZip.loadAsync(file);
      const jsonEntries = Object.values(zip.files).filter(
        (entry) => !entry.dir && entry.name.toLowerCase().endsWith('.json')
      );
      for (const entry of jsonEntries) {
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
