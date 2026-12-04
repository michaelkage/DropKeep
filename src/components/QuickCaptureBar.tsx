import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  CalendarClock,
  FileUp,
  Link2,
  Lock,
  LockOpen,
  Mic,
  Paperclip,
  Pin,
  Send,
  Sparkles,
  Square,
  X,
} from 'lucide-react';
import type { DuplicateMatch, FolderItem, Note, NoteRecurrence } from '../types/note';
import {
  extractDueDateFromText,
  extractUrls,
  formatBytes,
  formatDueAt,
  looksLikeSacredContent,
} from '../lib/heuristics';
import { findTier1Duplicate, findTier2SemanticDuplicate } from '../lib/duplicateDetector';
import { generateEmbedding } from '../lib/ai';
import { useVoiceRecorder } from '../hooks/useVoiceRecorder';

export interface DraftAttachment {
  id: string;
  file: File;
  previewUrl?: string;
}

export const AUTO_FOLDER_VALUE = '__AUTO__';

function toLocalDateTimeValue(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatDuration(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

interface QuickCaptureBarProps {
  notes: Note[];
  folders: FolderItem[];
  activeFolderFilter: string | null;
  autoSortOnCapture: boolean;
  proxyPin?: string;
  focusSignal?: number;
  vaultActive?: boolean;
  miniMode?: boolean;
  sharedDraft: {
    title: string;
    content: string;
    files: File[];
    token: number;
  } | null;
  onCreateNote: (params: {
    title: string;
    content: string;
    folder: string;
    autoSort: boolean;
    isPinned: boolean;
    isLocked: boolean;
    dueAt?: number | null;
    recurrence?: NoteRecurrence;
    files: File[];
  }) => Promise<void>;
  onMergeIntoNote: (
    targetNoteId: string,
    payload: { title: string; content: string; files: File[] }
  ) => Promise<void>;
}

export const QuickCaptureBar: React.FC<QuickCaptureBarProps> = ({
  notes,
  folders,
  activeFolderFilter,
  autoSortOnCapture,
  proxyPin,
  focusSignal,
  vaultActive = false,
  miniMode = false,
  sharedDraft,
  onCreateNote,
  onMergeIntoNote,
}) => {
  const [expanded, setExpanded] = useState(miniMode);
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [folder, setFolder] = useState(
    autoSortOnCapture ? AUTO_FOLDER_VALUE : 'Inbox'
  );
  const [isPinned, setIsPinned] = useState(false);
  const [isLocked, setIsLocked] = useState(false);
  const [userToggledLock, setUserToggledLock] = useState(false);
  const [manualDueAt, setManualDueAt] = useState<number | null>(null);
  const [recurrence, setRecurrence] = useState<NoteRecurrence>('none');
  const [dueClearedManually, setDueClearedManually] = useState(false);
  const [showDatePicker, setShowDatePicker] = useState(false);
  const [draftFiles, setDraftFiles] = useState<DraftAttachment[]>([]);
  const [isDragging, setIsDragging] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const [dismissedIds, setDismissedIds] = useState<Set<string>>(new Set());
  const [semanticMatch, setSemanticMatch] = useState<DuplicateMatch | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const recorder = useVoiceRecorder();

  useEffect(() => {
    if (miniMode) {
      setExpanded(true);
      setTimeout(() => textareaRef.current?.focus(), 40);
    }
  }, [miniMode]);

  useEffect(() => {
    if (activeFolderFilter && activeFolderFilter !== 'ALL') {
      setFolder(activeFolderFilter);
    } else {
      setFolder(autoSortOnCapture ? AUTO_FOLDER_VALUE : 'Inbox');
    }
  }, [activeFolderFilter, autoSortOnCapture]);

  useEffect(() => {
    if (!focusSignal) return;
    setExpanded(true);
    setTimeout(() => textareaRef.current?.focus(), 40);
  }, [focusSignal]);

  // Consume Web Share Target incoming payload
  useEffect(() => {
    if (!sharedDraft) return;
    setExpanded(true);
    if (sharedDraft.title) setTitle(sharedDraft.title);
    if (sharedDraft.content) setContent(sharedDraft.content);
    if (sharedDraft.files.length > 0) {
      const mapped = sharedDraft.files.map((file) => ({
        id: `draft-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        file,
        previewUrl: file.type.startsWith('image/') ? URL.createObjectURL(file) : undefined,
      }));
      setDraftFiles((prev) => [...prev, ...mapped]);
    }
    setTimeout(() => textareaRef.current?.focus(), 60);
  }, [sharedDraft]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 260)}px`;
  }, [content, expanded]);

  const sortedFolderNames = useMemo(() => {
    return folders
      .filter((f) => !f.deletedAt)
      .map((f) => f.name)
      .sort((a, b) => {
        if (a === 'Inbox') return -1;
        if (b === 'Inbox') return 1;
        return a.localeCompare(b, undefined, { sensitivity: 'base' });
      });
  }, [folders]);

  const sacredCheck = useMemo(() => looksLikeSacredContent(content), [content]);
  const detectedUrls = useMemo(() => extractUrls(`${title}\n${content}`), [title, content]);

  const autoDetectedDue = useMemo(
    () => extractDueDateFromText(`${title}\n${content}`),
    [title, content]
  );

  const effectiveDueAt =
    manualDueAt !== null
      ? manualDueAt
      : !dueClearedManually && autoDetectedDue
      ? autoDetectedDue.dueAt
      : null;

  const tier1Match = useMemo(() => {
    return findTier1Duplicate(title, content, notes, dismissedIds);
  }, [title, content, notes, dismissedIds]);

  useEffect(() => {
    if (tier1Match) {
      setSemanticMatch(null);
      return;
    }
    const combined = `${title}\n${content}`.trim();
    if (combined.length < 24) {
      setSemanticMatch(null);
      return;
    }

    const hasEmbeddings = notes.some((n) => !n.deletedAt && !n.isArchived && n.embedding?.length);
    if (!hasEmbeddings) return;

    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const vec = await generateEmbedding(combined, proxyPin);
        if (cancelled) return;
        const match = findTier2SemanticDuplicate(vec, notes, dismissedIds, 0.78);
        setSemanticMatch(match);
      } catch {
        // Offline or unconfigured: silently rely on Tier 1
      }
    }, 700);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [title, content, notes, dismissedIds, tier1Match, proxyPin]);

  const activeDuplicate = tier1Match || semanticMatch;

  const appendFiles = (incoming: FileList | File[]) => {
    const arr = Array.from(incoming);
    if (arr.length === 0) return;
    setExpanded(true);
    const next: DraftAttachment[] = arr.map((file) => ({
      id: `draft-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      file,
      previewUrl: file.type.startsWith('image/') ? URL.createObjectURL(file) : undefined,
    }));
    setDraftFiles((prev) => [...prev, ...next]);
  };

  const removeDraftFile = (id: string) => {
    setDraftFiles((prev) => {
      const target = prev.find((f) => f.id === id);
      if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl);
      return prev.filter((f) => f.id !== id);
    });
  };

  const resetDraft = () => {
    draftFiles.forEach((f) => {
      if (f.previewUrl) URL.revokeObjectURL(f.previewUrl);
    });
    setTitle('');
    setContent('');
    setDraftFiles([]);
    setIsPinned(false);
    setIsLocked(false);
    setUserToggledLock(false);
    setManualDueAt(null);
    setRecurrence('none');
    setDueClearedManually(false);
    setShowDatePicker(false);
    setDismissedIds(new Set());
    setSemanticMatch(null);
    if (!miniMode) setExpanded(false);
    setFolder(
      activeFolderFilter && activeFolderFilter !== 'ALL'
        ? activeFolderFilter
        : autoSortOnCapture
        ? AUTO_FOLDER_VALUE
        : 'Inbox'
    );
  };

  const handleToggleVoice = async () => {
    if (recorder.isRecording) {
      const file = await recorder.stopRecording();
      if (file) appendFiles([file]);
    } else {
      setExpanded(true);
      await recorder.startRecording();
    }
  };

  const handleSave = async () => {
    if (!title.trim() && !content.trim() && draftFiles.length === 0) return;
    setSubmitting(true);
    try {
      const autoSort = folder === AUTO_FOLDER_VALUE;
      await onCreateNote({
        title: title.trim(),
        content: content.trim(),
        folder: autoSort ? 'Inbox' : folder,
        autoSort,
        isPinned,
        isLocked,
        dueAt: effectiveDueAt,
        recurrence: effectiveDueAt !== null ? recurrence : 'none',
        files: draftFiles.map((d) => d.file),
      });
      resetDraft();
    } finally {
      setSubmitting(false);
    }
  };

  const handleMerge = async () => {
    if (!activeDuplicate) return;
    setSubmitting(true);
    try {
      await onMergeIntoNote(activeDuplicate.note.id, {
        title: title.trim(),
        content: content.trim(),
        files: draftFiles.map((d) => d.file),
      });
      resetDraft();
    } finally {
      setSubmitting(false);
    }
  };

  const handlePaste = (e: React.ClipboardEvent) => {
    const items = e.clipboardData?.files;
    if (items && items.length > 0) {
      e.preventDefault();
      appendFiles(items);
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      appendFiles(e.dataTransfer.files);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      void handleSave();
    }
  };

  return (
    <section
      aria-label="Quick capture inbox"
      className={miniMode ? 'w-full' : 'w-full max-w-3xl mx-auto'}
    >
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setIsDragging(true);
        }}
        onDragLeave={() => setIsDragging(false)}
        onDrop={handleDrop}
        className={`rounded-2xl border transition-colors bg-white dark:bg-slate-900 shadow-sm ${
          isDragging
            ? 'border-blue-500 ring-2 ring-blue-500/20'
            : 'border-slate-200 dark:border-slate-800'
        }`}
      >
        {expanded && (
          <div className="flex items-center justify-between gap-2 px-4 pt-3 pb-1">
            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              onKeyDown={handleKeyDown}
              placeholder="Title (optional — or auto-generated when Auto-Sorted)"
              className="w-full bg-transparent text-base font-display font-semibold text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none"
            />
            <button
              type="button"
              onClick={() => setIsPinned((p) => !p)}
              title={isPinned ? 'Unpin note' : 'Pin note'}
              className={`min-w-[40px] min-h-[40px] flex items-center justify-center rounded-lg transition-colors ${
                isPinned
                  ? 'text-blue-600 bg-blue-50 dark:bg-blue-950/60 dark:text-blue-400'
                  : 'text-slate-400 hover:text-slate-700 dark:hover:text-slate-200'
              }`}
            >
              <Pin className="w-4 h-4" />
            </button>
          </div>
        )}

        <div className="px-4 py-3">
          <textarea
            ref={textareaRef}
            rows={miniMode ? 4 : expanded ? 2 : 1}
            value={content}
            onFocus={() => setExpanded(true)}
            onChange={(e) => {
              setContent(e.target.value);
              if (dueClearedManually && !e.target.value) setDueClearedManually(false);
            }}
            onPaste={handlePaste}
            onKeyDown={handleKeyDown}
            placeholder="Drop a thought, URL, code snippet, date ('tomorrow at 2pm'), or paste a file (press C)..."
            className={`w-full resize-none bg-transparent text-sm leading-relaxed text-slate-800 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none ${
              isLocked ? 'font-mono text-[13px]' : ''
            }`}
          />

          {recorder.error && (
            <p role="alert" className="mt-2 text-xs text-rose-600 dark:text-rose-400">
              {recorder.error}
            </p>
          )}

          {sacredCheck.isSacred && !isLocked && !userToggledLock && (
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 dark:border-amber-800/70 bg-amber-50/70 dark:bg-amber-950/30 px-3 py-2 text-xs text-amber-900 dark:text-amber-200">
              <span>{sacredCheck.reason} — keep exact formatting untouched by AI?</span>
              <button
                type="button"
                onClick={() => {
                  setIsLocked(true);
                  setUserToggledLock(true);
                }}
                className="font-medium text-amber-800 dark:text-amber-300 underline hover:no-underline whitespace-nowrap shrink-0"
              >
                Enable Lock Formatting
              </button>
            </div>
          )}

          {effectiveDueAt !== null && expanded && (
            <div className="mt-2 inline-flex items-center gap-2 rounded-lg border border-blue-200 dark:border-blue-800 bg-blue-50/70 dark:bg-blue-950/40 px-2.5 py-1 text-xs text-blue-800 dark:text-blue-200">
              <CalendarClock className="w-3.5 h-3.5 shrink-0" />
              <span>
                Reminder: {formatDueAt(effectiveDueAt).label}
                {recurrence !== 'none' ? ` · ${recurrence}` : ''}
              </span>
              <button
                type="button"
                aria-label="Clear reminder"
                onClick={() => {
                  setManualDueAt(null);
                  setRecurrence('none');
                  setDueClearedManually(true);
                  setShowDatePicker(false);
                }}
                className="p-0.5 text-blue-600 hover:text-rose-600 dark:text-blue-300"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {showDatePicker && expanded && (
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <input
                type="datetime-local"
                aria-label="Set reminder date and time"
                value={effectiveDueAt ? toLocalDateTimeValue(effectiveDueAt) : ''}
                onChange={(e) => {
                  const val = e.target.value;
                  if (!val) {
                    setManualDueAt(null);
                    setDueClearedManually(true);
                  } else {
                    const ms = new Date(val).getTime();
                    if (Number.isFinite(ms)) {
                      setManualDueAt(ms);
                      setDueClearedManually(false);
                    }
                  }
                }}
                className="min-h-[36px] rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-2.5 text-xs text-slate-800 dark:text-slate-100"
              />
              <select
                aria-label="Reminder recurrence"
                value={recurrence}
                onChange={(e) => setRecurrence(e.target.value as NoteRecurrence)}
                className="min-h-[36px] rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-2.5 text-xs text-slate-800 dark:text-slate-100"
              >
                <option value="none">Does not repeat</option>
                <option value="daily">Daily</option>
                <option value="weekdays">Weekdays (Mon-Fri)</option>
                <option value="weekly">Weekly</option>
                <option value="monthly">Monthly</option>
              </select>
              <button
                type="button"
                onClick={() => setShowDatePicker(false)}
                className="text-xs text-slate-500 hover:text-slate-800 dark:hover:text-slate-200"
              >
                Done
              </button>
            </div>
          )}

          {detectedUrls.length > 0 && expanded && (
            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-500 dark:text-slate-400">
              <span className="inline-flex items-center gap-1 text-slate-600 dark:text-slate-300 font-medium">
                <Link2 className="w-3.5 h-3.5" />
                {detectedUrls.length} link{detectedUrls.length > 1 ? 's' : ''} detected
              </span>
              <span className="truncate max-w-xs">{detectedUrls[0]}</span>
            </div>
          )}

          {draftFiles.length > 0 && (
            <div className="mt-3 flex flex-wrap gap-2">
              {draftFiles.map((item) => (
                <div
                  key={item.id}
                  className="flex items-center gap-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-2.5 py-1.5 text-xs"
                >
                  {item.previewUrl ? (
                    <img
                      src={item.previewUrl}
                      alt={item.file.name}
                      className="w-7 h-7 rounded object-cover"
                    />
                  ) : (
                    <FileUp className="w-4 h-4 text-slate-500" />
                  )}
                  <div className="max-w-[140px]">
                    <p className="truncate font-medium text-slate-800 dark:text-slate-100">
                      {item.file.name}
                    </p>
                    <p className="text-[11px] text-slate-400 tabular-nums">
                      {formatBytes(item.file.size)}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => removeDraftFile(item.id)}
                    aria-label="Remove file"
                    className="p-1 text-slate-400 hover:text-rose-600"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        {(expanded || content.length > 0 || draftFiles.length > 0) && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 dark:border-slate-800 px-3 py-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="min-h-[40px] px-2.5 py-1.5 rounded-lg inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0"
              >
                <Paperclip className="w-4 h-4" />
                Attach
              </button>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                className="hidden"
                onChange={(e) => {
                  if (e.target.files) appendFiles(e.target.files);
                  e.target.value = '';
                }}
              />

              {recorder.supported && (
                <button
                  type="button"
                  onClick={() => void handleToggleVoice()}
                  aria-pressed={recorder.isRecording}
                  title={recorder.isRecording ? 'Stop voice memo' : 'Record voice memo'}
                  className={`min-h-[40px] px-2.5 py-1.5 rounded-lg inline-flex items-center gap-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 tabular-nums ${
                    recorder.isRecording
                      ? 'bg-rose-600 hover:bg-rose-700 text-white'
                      : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                  }`}
                >
                  {recorder.isRecording ? (
                    <>
                      <Square className="w-3.5 h-3.5 fill-current" />
                      Stop ({formatDuration(recorder.elapsedSec)})
                    </>
                  ) : (
                    <>
                      <Mic className="w-3.5 h-3.5" />
                      Voice
                    </>
                  )}
                </button>
              )}

              <button
                type="button"
                onClick={() => setShowDatePicker((s) => !s)}
                aria-pressed={showDatePicker || effectiveDueAt !== null}
                title="Schedule reminder"
                className={`min-h-[40px] px-2.5 py-1.5 rounded-lg inline-flex items-center gap-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                  effectiveDueAt !== null
                    ? 'bg-blue-50 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300'
                    : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                }`}
              >
                <CalendarClock className="w-3.5 h-3.5" />
                Remind
              </button>

              <button
                type="button"
                onClick={() => {
                  setIsLocked((l) => !l);
                  setUserToggledLock(true);
                }}
                aria-pressed={isLocked}
                className={`min-h-[40px] px-2.5 py-1.5 rounded-lg inline-flex items-center gap-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                  isLocked
                    ? 'bg-amber-100 text-amber-900 dark:bg-amber-950/70 dark:text-amber-200 border border-amber-300 dark:border-amber-700'
                    : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                }`}
              >
                {isLocked ? <Lock className="w-3.5 h-3.5" /> : <LockOpen className="w-3.5 h-3.5" />}
                {isLocked && vaultActive ? 'Locked & Encrypted' : 'Lock (Sacred)'}
              </button>

              <select
                aria-label="Destination folder"
                value={folder}
                onChange={(e) => setFolder(e.target.value)}
                className="min-h-[40px] max-w-[190px] px-2.5 py-1.5 rounded-lg bg-slate-100 dark:bg-slate-800 text-xs font-medium text-slate-700 dark:text-slate-200 border border-transparent focus:border-blue-500 focus:outline-none"
              >
                <option value={AUTO_FOLDER_VALUE}>Auto-sort folder (AI)</option>
                {sortedFolderNames.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
            </div>

            <div className="flex items-center gap-2 ml-auto">
              <button
                type="button"
                onClick={resetDraft}
                className="min-h-[40px] px-3 py-1.5 rounded-lg text-xs font-medium text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 transition-colors"
              >
                Clear
              </button>
              <button
                type="button"
                disabled={submitting || (!title.trim() && !content.trim() && draftFiles.length === 0)}
                onClick={() => void handleSave()}
                className="min-h-[40px] px-4 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 disabled:opacity-40 text-white text-xs font-semibold inline-flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
              >
                <Send className="w-3.5 h-3.5" />
                {submitting ? 'Saving...' : 'Drop Note'}
              </button>
            </div>
          </div>
        )}
      </div>

      {activeDuplicate && !miniMode && (
        <div
          role="status"
          className="mt-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-xl border border-blue-200 dark:border-blue-800/80 bg-blue-50/80 dark:bg-blue-950/40 px-4 py-3 text-sm"
        >
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 font-medium text-slate-900 dark:text-slate-100">
              <Sparkles className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" />
              <span className="truncate">
                Similar note found: {activeDuplicate.note.title || 'Untitled Note'}
              </span>
            </div>
            <p className="text-xs text-slate-600 dark:text-slate-300 mt-0.5">
              {activeDuplicate.tier === 'exact-url'
                ? 'Matches an existing URL in your workspace'
                : activeDuplicate.tier === 'semantic'
                ? `Semantic match (${Math.round(activeDuplicate.score * 100)}% similarity)`
                : 'Shared topic keywords detected'}
              {' · '}
              {activeDuplicate.note.folder}
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={submitting}
              onClick={() => void handleMerge()}
              className="min-h-[40px] px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold transition-colors whitespace-nowrap"
            >
              Merge into existing note
            </button>
            <button
              type="button"
              onClick={() => {
                setDismissedIds((prev) => new Set(prev).add(activeDuplicate.note.id));
                setSemanticMatch(null);
              }}
              className="min-h-[40px] px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors whitespace-nowrap"
            >
              Keep separate
            </button>
          </div>
        </div>
      )}
    </section>
  );
};
