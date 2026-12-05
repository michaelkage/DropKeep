import JSZip from 'jszip';
import type { AppSettings, Attachment, FolderItem, Note, NoteColor } from '../types/note';
import { computeTextHash } from './heuristics';
import { normalizeFolderPath } from './folders';
import { saveAttachmentBlob } from './storage';
import { validateAndSanitizeNote, validateFolderItem } from './schemaMigration';
import { importGoogleTakeoutFiles } from './takeoutImporter';
import { parseMarkdownNote } from './parsers/markdownParser';
import { parseCsvNotes } from './parsers/csvParser';
import { parseEnexXml } from './parsers/enexParser';
import { parseAppleNotesHtml } from './parsers/appleNotesParser';
import { parseBearArchiveZip, parseBearMarkdownNote } from './parsers/bearParser';

export type ImportSourceFormat =
  | 'auto'
  | 'keep'
  | 'markdown'
  | 'evernote'
  | 'notion'
  | 'apple'
  | 'bear'
  | 'dropkeep';

export interface UnifiedImportSummary {
  formatDetected: string;
  importedNotes: Note[];
  skippedDuplicates: number;
  skippedTrashed: number;
  importedAttachments: number;
  newFolders: string[];
  workspaceRestore?: {
    folderRecords: FolderItem[];
    purgedNoteIds: Record<string, number>;
    settings: Partial<AppSettings>;
  };
}

export interface ImportPreviewSummary {
  formatDetected: string;
  totalNotes: number;
  duplicateNotes: number;
  trashedSkipped: number;
  attachmentCount: number;
  targetFolders: string[];
  sampleTitles: string[];
}

async function storeImportedAsset(params: {
  bytes: Uint8Array;
  fileName: string;
  mimeType: string;
  prefix: string;
  createdAt?: number;
  dryRun?: boolean;
}): Promise<Attachment> {
  const { bytes, fileName, mimeType, prefix, createdAt = Date.now(), dryRun = false } = params;
  const attId = `att-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const blobKey = `${prefix}-${attId}`;
  if (!dryRun) {
    const bufCopy = new Uint8Array(bytes.byteLength);
    bufCopy.set(bytes);
    const blob = new Blob([bufCopy.buffer], { type: mimeType });
    await saveAttachmentBlob(blobKey, blob);
  }
  return {
    id: attId,
    name: fileName,
    mimeType,
    size: bytes.byteLength,
    localBlobKey: blobKey,
    createdAt,
  };
}

export async function previewImportArchive(
  files: FileList | File[],
  existingNotes: Note[],
  sourceHint: ImportSourceFormat = 'auto'
): Promise<ImportPreviewSummary> {
  const summary = await importNotesFromAnyAppInternal(files, existingNotes, sourceHint, true);
  return {
    formatDetected: summary.formatDetected,
    totalNotes: summary.importedNotes.length,
    duplicateNotes: summary.skippedDuplicates,
    trashedSkipped: summary.skippedTrashed,
    attachmentCount: summary.importedAttachments,
    targetFolders: summary.newFolders,
    sampleTitles: summary.importedNotes
      .slice(0, 6)
      .map((n) => n.title?.trim() || n.content.trim().slice(0, 48) || 'Untitled Note'),
  };
}

export async function importNotesFromAnyApp(
  files: FileList | File[],
  existingNotes: Note[],
  sourceHint: ImportSourceFormat = 'auto'
): Promise<UnifiedImportSummary> {
  return importNotesFromAnyAppInternal(files, existingNotes, sourceHint, false);
}

async function importNotesFromAnyAppInternal(
  files: FileList | File[],
  existingNotes: Note[],
  sourceHint: ImportSourceFormat = 'auto',
  dryRun = false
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
  let workspaceRestore: UnifiedImportSummary['workspaceRestore'];

  const keepBatch: File[] = [];

  for (const file of fileArr) {
    const lower = file.name.toLowerCase();

    // 1. Evernote .enex XML
    if (sourceHint === 'evernote' || lower.endsWith('.enex')) {
      detectedFormats.add('Evernote (.enex)');
      const xmlText = await file.text();
      const res = await parseEnexXml({
        xmlText,
        existingHashes,
        onResource: async ({ bytes, mimeType, fileName, createdAt }): Promise<Attachment | null> =>
          storeImportedAsset({ bytes, fileName, mimeType, prefix: 'enex', createdAt, dryRun }),
      });
      importedNotes.push(...res.notes);
      skippedDuplicates += res.skippedDuplicates;
      importedAttachments += res.importedAttachments;
      res.folders.forEach((f) => newFolders.add(f));
      continue;
    }

    // 2. Bear .bear2bk archive
    if (sourceHint === 'bear' && lower.endsWith('.zip') || lower.endsWith('.bear2bk')) {
      detectedFormats.add('Bear (.bear2bk)');
      const res = await parseBearArchiveZip({
        file,
        existingHashes,
        onAsset: async ({ bytes, fileName, mimeType }) =>
          storeImportedAsset({ bytes, fileName, mimeType, prefix: 'bear', dryRun }),
      });
      importedNotes.push(...res.notes);
      skippedDuplicates += res.skippedDuplicates;
      importedAttachments += res.importedAttachments;
      res.folders.forEach((f) => newFolders.add(f));
      continue;
    }

    // 3. Apple Notes HTML
    if ((sourceHint === 'apple' && (lower.endsWith('.html') || lower.endsWith('.htm'))) || (sourceHint === 'auto' && (lower.endsWith('.html') || lower.endsWith('.htm')))) {
      const htmlText = await file.text();
      // Distinguish Google Keep Takeout HTML from Apple Notes HTML
      const looksLikeKeepHtml = /class=["'][^"']*note["'][\s\S]*class=["'][^"']*heading["']/i.test(htmlText) && /keep/i.test(file.name);
      if (looksLikeKeepHtml) {
        keepBatch.push(file);
        continue;
      }
      detectedFormats.add('Apple Notes (.html)');
      const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
      const res = await parseAppleNotesHtml({
        htmlText,
        relativePath: rel,
        existingHashes,
      });
      if (res.skippedDuplicate) skippedDuplicates += 1;
      else if (res.note) {
        importedNotes.push(res.note);
        newFolders.add(res.folder);
      }
      continue;
    }

    // 4. CSV (Notion / generic CSV tables)
    if ((sourceHint === 'notion' && lower.endsWith('.csv')) || lower.endsWith('.csv')) {
      detectedFormats.add('CSV / Notion Table');
      const csvText = await file.text();
      const res = await parseCsvNotes({
        csvText,
        existingHashes,
        defaultFolder: sourceHint === 'notion' ? 'Notion Import' : 'Imported CSV',
      });
      importedNotes.push(...res.notes);
      skippedDuplicates += res.skippedDuplicates;
      res.folders.forEach((f) => newFolders.add(f));
      continue;
    }

    // 5. Markdown / Bear Markdown / Plain Text
    if (lower.endsWith('.md') || lower.endsWith('.markdown') || lower.endsWith('.txt')) {
      const text = await file.text();
      const rel =
        (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
      if (sourceHint === 'bear' || /(?:^|\s)#[A-Za-z][A-Za-z0-9_-]*\/[A-Za-z0-9_-]+/.test(text)) {
        detectedFormats.add('Bear Markdown');
        const res = await parseBearMarkdownNote({
          rawText: text,
          relativePath: rel,
          existingHashes,
        });
        if (res.skippedDuplicate) skippedDuplicates += 1;
        else if (res.note) {
          importedNotes.push(res.note);
          newFolders.add(res.folder);
        }
        continue;
      }

      detectedFormats.add('Markdown / Text');
      const res = await parseMarkdownNote({
        rawText: text,
        relativePath: rel,
        existingHashes,
        defaultFolder: sourceHint === 'notion' ? 'Notion Import' : 'Markdown Import',
        cleanNotionIds: sourceHint === 'notion',
      });
      if (res.skippedDuplicate) skippedDuplicates += 1;
      else if (res.note) {
        importedNotes.push(res.note);
        newFolders.add(res.folder);
      }
      continue;
    }

    // 6. JSON (DropKeep Backup vs Google Keep JSON)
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
        const rawNotes = Array.isArray(parsed.notes) ? parsed.notes : [];
        for (const rawItem of rawNotes) {
          const check = validateAndSanitizeNote(rawItem);
          if (!check.ok) continue;
          const n = check.note;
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
          });
        }
        continue;
      }

      keepBatch.push(file);
      continue;
    }

    // 7. ZIP archive (DropKeep export, Apple Notes HTML zip, Bear archive, Notion/Markdown vault, or Keep Takeout)
    if (lower.endsWith('.zip')) {
      const zip = await JSZip.loadAsync(file);
      const entries = Object.values(zip.files).filter((e) => !e.dir);

      const dropkeepJsonEntry = entries.find((e) => e.name.toLowerCase() === 'dropkeep-workspace.json');
      if (dropkeepJsonEntry && sourceHint !== 'keep') {
        detectedFormats.add('DropKeep Workspace (.zip)');
        const snapshot = JSON.parse(await dropkeepJsonEntry.async('string')) as {
          kind?: string;
          version?: number;
          notes?: unknown[];
          folders?: string[];
          folderRecords?: unknown[];
          purgedNoteIds?: Record<string, unknown>;
          settings?: Record<string, unknown>;
        };
        const isFullBackup = snapshot.kind === 'full-backup' && (snapshot.version || 0) >= 3;

        if (isFullBackup && !dryRun) {
          const folderRecords = (snapshot.folderRecords || [])
            .map((raw) => validateFolderItem(raw))
            .filter((result): result is { ok: true; folder: FolderItem } => result.ok)
            .map((result) => result.folder);
          const purgedNoteIds: Record<string, number> = {};
          for (const [id, timestamp] of Object.entries(snapshot.purgedNoteIds || {})) {
            if (typeof timestamp === 'number' && Number.isFinite(timestamp) && timestamp > 0) {
              purgedNoteIds[id] = timestamp;
            }
          }

          const sourceSettings = snapshot.settings || {};
          const restoredSettings: Partial<AppSettings> = {};
          const boolKeys: Array<keyof AppSettings> = ['autoRunFormatOnAppend', 'autoSortOnCapture'];
          for (const key of boolKeys) {
            if (typeof sourceSettings[key] === 'boolean') {
              (restoredSettings as Record<string, unknown>)[key] = sourceSettings[key];
            }
          }
          const stringKeys: Array<keyof AppSettings> = [
            'customGisClientId', 'lastSyncedSnapshotHash', 'lastRemoteModifiedTime', 'vaultSalt',
          ];
          for (const key of stringKeys) {
            const value = sourceSettings[key];
            if (typeof value === 'string' && value.length <= 4096) {
              (restoredSettings as Record<string, unknown>)[key] = value;
            }
          }
          if (['alpha', 'count', 'recent'].includes(String(sourceSettings.folderSort))) {
            restoredSettings.folderSort = sourceSettings.folderSort as AppSettings['folderSort'];
          }
          if (['updated', 'created', 'title', 'folder'].includes(String(sourceSettings.noteSort))) {
            restoredSettings.noteSort = sourceSettings.noteSort as AppSettings['noteSort'];
          }
          if (['grid', 'list'].includes(String(sourceSettings.viewMode))) {
            restoredSettings.viewMode = sourceSettings.viewMode as AppSettings['viewMode'];
          }
          if (['light', 'dark', 'system'].includes(String(sourceSettings.theme))) {
            restoredSettings.theme = sourceSettings.theme as AppSettings['theme'];
          }
          if ([0, 5, 15, 60].includes(Number(sourceSettings.autoLockMinutes))) {
            restoredSettings.autoLockMinutes = Number(sourceSettings.autoLockMinutes) as AppSettings['autoLockMinutes'];
          }
          if ([0, 7, 30, 90].includes(Number(sourceSettings.trashRetentionDays))) {
            restoredSettings.trashRetentionDays = Number(sourceSettings.trashRetentionDays) as AppSettings['trashRetentionDays'];
          }
          if (['compact', 'default', 'large'].includes(String(sourceSettings.readerFontScale))) {
            restoredSettings.readerFontScale = sourceSettings.readerFontScale as AppSettings['readerFontScale'];
          }
          if (['comfortable', 'wide'].includes(String(sourceSettings.readerMeasure))) {
            restoredSettings.readerMeasure = sourceSettings.readerMeasure as AppSettings['readerMeasure'];
          }
          if (typeof sourceSettings.lastSyncedAt === 'number' && Number.isFinite(sourceSettings.lastSyncedAt)) {
            restoredSettings.lastSyncedAt = sourceSettings.lastSyncedAt;
          }
          const verifier = sourceSettings.vaultVerifier as AppSettings['vaultVerifier'];
          if (
            verifier && verifier.version === 1 &&
            typeof verifier.iv === 'string' && verifier.iv.length <= 128 &&
            typeof verifier.salt === 'string' && verifier.salt.length <= 128 &&
            typeof verifier.ciphertext === 'string' && verifier.ciphertext.length <= 4096
          ) {
            restoredSettings.vaultVerifier = verifier;
          }
          if (Array.isArray(sourceSettings.savedViews)) {
            restoredSettings.savedViews = sourceSettings.savedViews.slice(0, 100).flatMap((raw) => {
              if (!raw || typeof raw !== 'object') return [];
              const view = raw as Record<string, unknown>;
              if (
                typeof view.id !== 'string' || typeof view.name !== 'string' ||
                typeof view.query !== 'string' || typeof view.createdAt !== 'number'
              ) return [];
              const filterType = ['all', 'upcoming', 'folder', 'tag', 'archived', 'trash'].includes(String(view.filterType))
                ? (view.filterType as 'all' | 'upcoming' | 'folder' | 'tag' | 'archived' | 'trash')
                : undefined;
              const typeFilter = ['all', 'checklists', 'locked', 'attachments'].includes(String(view.typeFilter))
                ? (view.typeFilter as 'all' | 'checklists' | 'locked' | 'attachments')
                : undefined;
              return [{
                id: view.id.slice(0, 160),
                name: view.name.slice(0, 120),
                query: view.query.slice(0, 1000),
                ...(filterType ? { filterType } : {}),
                ...(typeof view.filterValue === 'string' ? { filterValue: view.filterValue.slice(0, 500) } : {}),
                ...(typeFilter ? { typeFilter } : {}),
                createdAt: view.createdAt,
              }];
            });
          }
          workspaceRestore = { folderRecords, purgedNoteIds, settings: restoredSettings };
        }

        for (const rawItem of snapshot.notes || []) {
          const check = validateAndSanitizeNote(rawItem);
          if (!check.ok) continue;
          const n = check.note;
          if (n.deletedAt && !isFullBackup) {
            skippedTrashed += 1;
            continue;
          }
          const hash = await computeTextHash(`dkzip|${n.id}|${n.title}|${n.content}`);
          if (existingIds.has(n.id) || existingHashes.has(hash)) {
            skippedDuplicates += 1;
            continue;
          }
          existingIds.add(n.id);
          existingHashes.add(hash);

          const restoredAttachments: Attachment[] = [];
          for (const att of n.attachments || []) {
            const safeName = att.name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-');
            const candidate = entries.find(
              (e) =>
                e.name === `attachments/${n.id}/${safeName}` ||
                e.name === `attachments/${n.id}/${att.name}`
            );
            if (candidate) {
              const bytes = await candidate.async('uint8array');
              const stored = await storeImportedAsset({
                bytes,
                fileName: att.name,
                mimeType: att.mimeType,
                prefix: 'dkzip',
                createdAt: att.createdAt,
                dryRun,
              });
              restoredAttachments.push({ ...att, localBlobKey: stored.localBlobKey });
              importedAttachments += 1;
            } else {
              restoredAttachments.push(att);
            }
          }

          const folder = normalizeFolderPath(n.folder || 'Inbox');
          newFolders.add(folder);
          importedNotes.push({
            ...n,
            folder,
            color: (n.color || 'default') as NoteColor,
            attachments: restoredAttachments,
          });
        }
        continue;
      }

      const hasKeepJson = entries.some(
        (e) =>
          e.name.toLowerCase().endsWith('.json') &&
          (e.name.toLowerCase().includes('keep/') || sourceHint === 'keep')
      );
      const htmlEntries = entries.filter((e) => /\.(html|htm)$/i.test(e.name));
      const mdEntries = entries.filter((e) => /\.(md|markdown|txt)$/i.test(e.name));
      const csvEntries = entries.filter((e) => /\.csv$/i.test(e.name));

      if (
        (sourceHint === 'apple' || (!hasKeepJson && htmlEntries.length > 0 && mdEntries.length === 0)) &&
        sourceHint !== 'keep'
      ) {
        detectedFormats.add('Apple Notes (.zip)');
        for (const entry of htmlEntries) {
          const htmlText = await entry.async('string');
          const res = await parseAppleNotesHtml({
            htmlText,
            relativePath: entry.name,
            existingHashes,
          });
          if (res.skippedDuplicate) skippedDuplicates += 1;
          else if (res.note) {
            importedNotes.push(res.note);
            newFolders.add(res.folder);
          }
        }
        continue;
      }

      if (
        (sourceHint === 'markdown' ||
          sourceHint === 'notion' ||
          (!hasKeepJson && (mdEntries.length > 0 || csvEntries.length > 0))) &&
        sourceHint !== 'keep'
      ) {
        detectedFormats.add(
          sourceHint === 'notion' ? 'Notion Export (.zip)' : 'Markdown Vault (.zip)'
        );
        for (const entry of mdEntries) {
          const text = await entry.async('string');
          const res = await parseMarkdownNote({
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
        for (const entry of csvEntries) {
          const text = await entry.async('string');
          const res = await parseCsvNotes({
            csvText: text,
            existingHashes,
            defaultFolder: sourceHint === 'notion' ? 'Notion Import' : 'Imported CSV',
          });
          importedNotes.push(...res.notes);
          skippedDuplicates += res.skippedDuplicates;
          res.folders.forEach((f) => newFolders.add(f));
        }
        continue;
      }

      keepBatch.push(file);
    }
  }

  if (keepBatch.length > 0) {
    detectedFormats.add('Google Keep (Takeout)');
    const keepResult = await importGoogleTakeoutFiles(keepBatch, existingNotes, { dryRun });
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
    ...(workspaceRestore ? { workspaceRestore } : {}),
  };
}
