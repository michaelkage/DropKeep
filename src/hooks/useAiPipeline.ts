import { useCallback, useEffect, useRef, useState } from 'react';
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import type {
  AppSettings,
  Attachment,
  FolderItem,
  Note,
  OfflineAiTask,
} from '../types/note';
import {
  backfillEmbeddings,
  classifyNoteFolder,
  extractAttachmentContent,
  generateEmbedding,
  isRetryableAiError,
  transcribeAudioMemo,
} from '../lib/ai';
import { ensureFolderHierarchy, normalizeFolderPath } from '../lib/folders';
import { computeTextHash } from '../lib/heuristics';
import { getAttachmentBlob } from '../lib/storage';

interface UseAiPipelineParams {
  hydrated: boolean;
  notesRef: MutableRefObject<Note[]>;
  foldersRef: MutableRefObject<FolderItem[]>;
  settingsRef: MutableRefObject<AppSettings>;
  offlineAiQueue: OfflineAiTask[];
  offlineAiQueueRef: MutableRefObject<OfflineAiTask[]>;
  enqueueOfflineAiTask: (task: Omit<OfflineAiTask, 'id' | 'createdAt' | 'attempts'>) => void;
  setOfflineAiQueue: Dispatch<SetStateAction<OfflineAiTask[]>>;
  setNotes: Dispatch<SetStateAction<Note[]>>;
  setFolders: Dispatch<SetStateAction<FolderItem[]>>;
  notify: (
    message: string,
    tone?: 'info' | 'error',
    action?: { label: string; onClick: () => void }
  ) => void;
}

export function useAiPipeline({
  hydrated,
  notesRef,
  foldersRef,
  settingsRef,
  offlineAiQueue,
  offlineAiQueueRef,
  enqueueOfflineAiTask,
  setOfflineAiQueue,
  setNotes,
  setFolders,
  notify,
}: UseAiPipelineParams) {
  const [autoSortingInbox, setAutoSortingInbox] = useState(false);
  const [backfillProgress, setBackfillProgress] = useState<{ done: number; total: number } | null>(
    null
  );
  const backfillAbortRef = useRef<AbortController | null>(null);
  const drainingQueueRef = useRef(false);

  const indexNoteEmbeddingAsync = useCallback(
    async (noteId: string, title: string, content: string, isEncrypted = false) => {
      if (isEncrypted) return;
      const combined = `${title}\n${content}`.trim();
      if (combined.length < 10) return;
      if (!navigator.onLine) {
        enqueueOfflineAiTask({ kind: 'embed', noteId });
        return;
      }
      try {
        const hash = await computeTextHash(combined);
        const vec = await generateEmbedding(combined, settingsRef.current.proxyPin);
        setNotes((prev) =>
          prev.map((n) => (n.id === noteId ? { ...n, embedding: vec, embeddingTextHash: hash } : n))
        );
      } catch (err) {
        if (isRetryableAiError(err)) {
          enqueueOfflineAiTask({ kind: 'embed', noteId });
        }
      }
    },
    [enqueueOfflineAiTask, setNotes, settingsRef]
  );

  const extractAttachmentOcrAsync = useCallback(
    async (noteId: string, att: Attachment, file: Blob) => {
      const targetNote = notesRef.current.find((n) => n.id === noteId);
      if (!targetNote || targetNote.isEncrypted || att.isEncrypted) return;
      if (!navigator.onLine) {
        enqueueOfflineAiTask({ kind: 'ocr', noteId, attachmentId: att.id });
        return;
      }

      try {
        const folderNames = foldersRef.current.filter((f) => !f.deletedAt).map((f) => f.name);
        const extracted = await extractAttachmentContent({
          file,
          name: att.name,
          mimeType: att.mimeType,
          existingFolders: folderNames,
          proxyPin: settingsRef.current.proxyPin,
        });
        if (!extracted || (!extracted.extractedText && !extracted.caption)) return;

        let updatedTitle = '';
        let updatedContent = '';
        let extraText = '';

        setNotes((prev) =>
          prev.map((n) => {
            if (n.id !== noteId) return n;
            const nextAtts = (n.attachments || []).map((a) =>
              a.id === att.id
                ? {
                    ...a,
                    extractedText: extracted.extractedText || a.extractedText,
                    caption: extracted.caption || a.caption,
                  }
                : a
            );
            updatedTitle = n.title;
            updatedContent = n.content;
            extraText = nextAtts
              .map((a) => `${a.caption || ''} ${a.extractedText || ''}`.trim())
              .filter(Boolean)
              .join('\n');
            return { ...n, attachments: nextAtts, updatedAt: Date.now() };
          })
        );

        if (extraText) {
          void indexNoteEmbeddingAsync(noteId, updatedTitle, `${updatedContent}\n${extraText}`);
        }
      } catch {
        // Non-fatal background OCR failure
      }
    },
    [enqueueOfflineAiTask, foldersRef, indexNoteEmbeddingAsync, notesRef, setNotes, settingsRef]
  );

  const transcribeAudioAttachmentAsync = useCallback(
    async (noteId: string, att: Attachment, file: Blob) => {
      const targetNote = notesRef.current.find((n) => n.id === noteId);
      if (!targetNote || targetNote.isEncrypted || att.isEncrypted) return;
      if (!navigator.onLine) {
        enqueueOfflineAiTask({ kind: 'transcribe', noteId, attachmentId: att.id });
        notify('Voice memo saved offline — transcription queued for when online.');
        return;
      }

      try {
        const res = await transcribeAudioMemo({
          file,
          name: att.name,
          mimeType: att.mimeType,
          proxyPin: settingsRef.current.proxyPin,
        });
        if (!res.transcript && !res.summary) return;

        let updatedTitle = '';
        let updatedContent = '';
        const sectionParts: string[] = [];
        if (res.summary) sectionParts.push(`### Voice Memo Summary\n${res.summary}`);
        if (res.transcript) sectionParts.push(`### Transcript (${att.name})\n${res.transcript}`);
        const block = sectionParts.join('\n\n');

        setNotes((prev) =>
          prev.map((n) => {
            if (n.id !== noteId) return n;
            const nextContent = n.content.trim()
              ? `${n.content.trimEnd()}\n\n${block}`
              : block;
            updatedTitle = n.title;
            updatedContent = nextContent;
            const nextAtts = (n.attachments || []).map((a) =>
              a.id === att.id
                ? {
                    ...a,
                    extractedText: res.transcript || a.extractedText,
                    caption: res.summary || a.caption,
                  }
                : a
            );
            return {
              ...n,
              content: nextContent,
              tags: Array.from(new Set([...(n.tags || []), ...(res.suggestedTags || [])])),
              attachments: nextAtts,
              updatedAt: Date.now(),
            };
          })
        );

        notify(`Transcribed voice memo "${att.name}".`);
        if (updatedContent) {
          void indexNoteEmbeddingAsync(noteId, updatedTitle, updatedContent);
        }
      } catch (err) {
        if (isRetryableAiError(err)) {
          enqueueOfflineAiTask({ kind: 'transcribe', noteId, attachmentId: att.id });
          notify('Audio transcription queued for retry (Gemini busy).');
        }
      }
    },
    [enqueueOfflineAiTask, indexNoteEmbeddingAsync, notesRef, notify, setNotes, settingsRef]
  );

  const autoClassifyNoteAsync = useCallback(
    async (noteId: string, title: string, content: string, tags: string[], silent = false) => {
      if (!title.trim() && !content.trim()) return;
      if (!navigator.onLine) {
        enqueueOfflineAiTask({ kind: 'auto-sort', noteId });
        if (!silent) notify('Saved to Inbox offline — auto-sort queued for when online.');
        return;
      }
      try {
        const existingFolderNames = foldersRef.current
          .filter((f) => !f.deletedAt)
          .map((f) => f.name);
        const result = await classifyNoteFolder({
          title,
          content,
          tags,
          existingFolders: existingFolderNames,
          proxyPin: settingsRef.current.proxyPin,
        });
        const targetFolder = normalizeFolderPath(result.suggestedFolder || 'Inbox');
        const suggestedTags = (result.suggestedTags || [])
          .map((t) => t.trim().toLowerCase())
          .filter(Boolean);

        setFolders((prev) => ensureFolderHierarchy([targetFolder], prev));
        setNotes((prev) =>
          prev.map((n) => {
            if (n.id !== noteId) return n;
            return {
              ...n,
              title: n.title.trim() ? n.title : result.suggestedTitle || n.title,
              folder: targetFolder,
              tags: Array.from(new Set([...n.tags, ...suggestedTags])),
              updatedAt: Date.now(),
            };
          })
        );
        if (!silent) notify(`Auto-sorted into ${targetFolder}`);
      } catch (err) {
        if (isRetryableAiError(err)) {
          enqueueOfflineAiTask({ kind: 'auto-sort', noteId });
          if (!silent) {
            notify(
              'Saved to Inbox (Gemini busy right now — queued for retry).',
              'info',
              {
                label: 'Retry Sort',
                onClick: () => void autoClassifyNoteAsync(noteId, title, content, tags),
              }
            );
          }
        }
      }
    },
    [enqueueOfflineAiTask, foldersRef, notify, setFolders, setNotes, settingsRef]
  );

  const drainOfflineAiQueue = useCallback(async () => {
    if (drainingQueueRef.current || !navigator.onLine || offlineAiQueueRef.current.length === 0) {
      return;
    }
    drainingQueueRef.current = true;
    const remaining: OfflineAiTask[] = [];
    let processedCount = 0;

    try {
      const snapshot = [...offlineAiQueueRef.current];
      for (const task of snapshot) {
        const note = notesRef.current.find((n) => n.id === task.noteId);
        if (!note || note.deletedAt || note.isEncrypted) continue;

        try {
          if (task.kind === 'auto-sort') {
            await autoClassifyNoteAsync(note.id, note.title, note.content, note.tags, true);
            processedCount += 1;
          } else if (task.kind === 'embed') {
            const extra = (note.attachments || [])
              .map((a) => `${a.caption || ''} ${a.extractedText || ''}`.trim())
              .filter(Boolean)
              .join('\n');
            await indexNoteEmbeddingAsync(
              note.id,
              note.title,
              `${note.content}\n${extra}`.trim(),
              note.isEncrypted
            );
            processedCount += 1;
          } else if (task.kind === 'ocr' && task.attachmentId) {
            const att = (note.attachments || []).find((a) => a.id === task.attachmentId);
            if (att?.localBlobKey && !att.isEncrypted) {
              const blob = await getAttachmentBlob(att.localBlobKey);
              if (blob) {
                await extractAttachmentOcrAsync(note.id, att, blob);
                processedCount += 1;
              }
            }
          } else if (task.kind === 'transcribe' && task.attachmentId) {
            const att = (note.attachments || []).find((a) => a.id === task.attachmentId);
            if (att?.localBlobKey && !att.isEncrypted) {
              const blob = await getAttachmentBlob(att.localBlobKey);
              if (blob) {
                await transcribeAudioAttachmentAsync(note.id, att, blob);
                processedCount += 1;
              }
            }
          }
        } catch (err) {
          if (task.attempts < 4) {
            remaining.push({
              ...task,
              attempts: task.attempts + 1,
              lastError: err instanceof Error ? err.message : 'Retry pending',
            });
          }
        }
      }

      setOfflineAiQueue(remaining);
      if (processedCount > 0) {
        notify(`Processed ${processedCount} queued offline AI ${processedCount === 1 ? 'task' : 'tasks'}.`);
      }
    } finally {
      drainingQueueRef.current = false;
    }
  }, [
    autoClassifyNoteAsync,
    extractAttachmentOcrAsync,
    indexNoteEmbeddingAsync,
    notesRef,
    notify,
    offlineAiQueueRef,
    setOfflineAiQueue,
    transcribeAudioAttachmentAsync,
  ]);

  useEffect(() => {
    if (!hydrated) return;
    if (navigator.onLine && offlineAiQueue.length > 0) {
      const timer = window.setTimeout(() => void drainOfflineAiQueue(), 1200);
      return () => window.clearTimeout(timer);
    }
  }, [hydrated, offlineAiQueue.length, drainOfflineAiQueue]);

  useEffect(() => {
    const onOnline = () => {
      void drainOfflineAiQueue();
    };
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [drainOfflineAiQueue]);

  const handleAutoSortInbox = useCallback(
    async (resolvedNotes: Note[]) => {
      const inboxNotes = resolvedNotes.filter(
        (n) => !n.deletedAt && !n.isArchived && !n.isEncrypted && (n.folder || 'Inbox') === 'Inbox'
      );
      if (inboxNotes.length === 0) return;
      if (!navigator.onLine) {
        inboxNotes.slice(0, 15).forEach((n) => enqueueOfflineAiTask({ kind: 'auto-sort', noteId: n.id }));
        notify('Offline — Inbox notes queued for auto-sort when back online.');
        return;
      }

      setAutoSortingInbox(true);
      let movedCount = 0;
      let transientErrors = 0;
      try {
        const batch = inboxNotes.slice(0, 15);
        for (const n of batch) {
          if (!n.title.trim() && !n.content.trim()) continue;
          try {
            const existingFolderNames = foldersRef.current
              .filter((f) => !f.deletedAt)
              .map((f) => f.name);
            const result = await classifyNoteFolder({
              title: n.title,
              content: n.content,
              tags: n.tags,
              existingFolders: existingFolderNames,
              proxyPin: settingsRef.current.proxyPin,
            });
            const targetFolder = normalizeFolderPath(result.suggestedFolder || 'Inbox');
            if (targetFolder !== 'Inbox' || (result.suggestedTags && result.suggestedTags.length > 0)) {
              const suggestedTags = (result.suggestedTags || [])
                .map((t) => t.trim().toLowerCase())
                .filter(Boolean);
              setFolders((prev) => ensureFolderHierarchy([targetFolder], prev));
              setNotes((prev) =>
                prev.map((item) =>
                  item.id === n.id
                    ? {
                        ...item,
                        title: item.title.trim() ? item.title : result.suggestedTitle || item.title,
                        folder: targetFolder,
                        tags: Array.from(new Set([...item.tags, ...suggestedTags])),
                        updatedAt: Date.now(),
                      }
                    : item
                )
              );
              movedCount += 1;
            }
          } catch (err) {
            if (isRetryableAiError(err)) {
              transientErrors += 1;
              await new Promise((r) => setTimeout(r, 1000));
            }
          }
          await new Promise((r) => setTimeout(r, 200));
        }
        if (transientErrors > 0) {
          notify(
            movedCount > 0
              ? `Sorted ${movedCount} notes (${transientErrors} skipped due to temporary AI high demand).`
              : `Gemini is temporarily busy (${transientErrors} skipped). Try again in a few seconds.`,
            'error',
            { label: 'Retry', onClick: () => void handleAutoSortInbox(resolvedNotes) }
          );
        } else {
          notify(
            movedCount > 0
              ? `Auto-sorted ${movedCount} Inbox ${movedCount === 1 ? 'note' : 'notes'} into folders.`
              : 'Inbox notes reviewed; no moves needed.'
          );
        }
      } finally {
        setAutoSortingInbox(false);
      }
    },
    [enqueueOfflineAiTask, foldersRef, notify, setFolders, setNotes, settingsRef]
  );

  const startBackfill = useCallback(
    async (targetNotes: Note[]) => {
      if (!navigator.onLine) {
        notify('Connect to the internet to index note embeddings.', 'error');
        return;
      }
      backfillAbortRef.current?.abort();
      const controller = new AbortController();
      backfillAbortRef.current = controller;

      const count = await backfillEmbeddings({
        notes: targetNotes,
        proxyPin: settingsRef.current.proxyPin,
        signal: controller.signal,
        onProgress: (done, total) => {
          if (total === 0 || done >= total) {
            setBackfillProgress(null);
          } else {
            setBackfillProgress({ done, total });
          }
        },
        onNoteEmbedded: (noteId, embedding, hash) => {
          setNotes((prev) =>
            prev.map((n) =>
              n.id === noteId ? { ...n, embedding, embeddingTextHash: hash } : n
            )
          );
        },
      });
      setBackfillProgress(null);
      if (count > 0) {
        notify(`Indexed ${count} notes for hybrid AI search.`);
      }
    },
    [notify, setNotes, settingsRef]
  );

  return {
    autoSortingInbox,
    backfillProgress,
    indexNoteEmbeddingAsync,
    extractAttachmentOcrAsync,
    transcribeAudioAttachmentAsync,
    autoClassifyNoteAsync,
    handleAutoSortInbox,
    startBackfill,
    drainOfflineAiQueue,
  };
}
