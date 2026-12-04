import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  ArchiveRestore,
  Bold,
  CalendarClock,
  Check,
  ChevronDown,
  Code,
  Columns2,
  Copy,
  Download,
  Eye,
  FileText,
  FolderInput,
  GitCompare,
  Heading2,
  HelpCircle,
  Highlighter,
  History,
  Italic,
  KeyRound,
  Lightbulb,
  Link2,
  MapPin,
  ListChecks,
  ListTree,
  Lock,
  LockOpen,
  Mic,
  Paperclip,
  Pin,
  Plus,
  Printer,
  RotateCcw,
  Sparkles,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import type {
  AiClarificationOption,
  AiClarificationQuestion,
  AiSuggestedAddition,
  Attachment,
  FolderItem,
  Note,
  NoteColor,
  NoteRecurrence,
  NoteVersion,
} from '../types/note';
import {
  applyClarificationAnswers,
  applySuggestedAdditions,
} from '../lib/aiCleanHelpers';
import {
  computeBacklinks,
  formatDueAt,
  formatRelativeTime,
  looksLikeSacredContent,
} from '../lib/heuristics';
import {
  classifyNoteFolder,
  formatAiErrorForUser,
  formatLivingNote,
  isRetryableAiError,
} from '../lib/ai';
import { normalizeFolderPath } from '../lib/folders';
import { computeLineDiff } from '../lib/diff';
import { findRelatedNotesByEmbedding } from '../lib/searchEngine';
import { saveAttachmentBlob } from '../lib/storage';
import {
  buildMarkdownWithFrontmatter,
  buildStandaloneHtmlNote,
} from '../lib/workspaceExporter';
import { useFocusTrap } from '../hooks/useFocusTrap';
import { useVoiceRecorder } from '../hooks/useVoiceRecorder';
import { MarkdownChecklistView } from './MarkdownChecklistView';
import { AdvancedNoteTools } from './AdvancedNoteTools';
import { extractInternalLinkTitles } from '../lib/advancedWorkspace';
import { DrawingCanvas } from './DrawingCanvas';
import { AttachmentItem } from './AttachmentPreview';
import { NOTE_COLOR_CLASSES } from './NoteCard';

const COLOR_OPTIONS: Array<{ id: NoteColor; label: string; dot: string }> = [
  { id: 'default', label: 'Default', dot: 'bg-slate-200 dark:bg-slate-700' },
  { id: 'amber', label: 'Amber', dot: 'bg-amber-300 dark:bg-amber-700' },
  { id: 'emerald', label: 'Emerald', dot: 'bg-emerald-300 dark:bg-emerald-700' },
  { id: 'sky', label: 'Sky', dot: 'bg-sky-300 dark:bg-sky-700' },
  { id: 'violet', label: 'Violet', dot: 'bg-violet-300 dark:bg-violet-700' },
  { id: 'rose', label: 'Rose', dot: 'bg-rose-300 dark:bg-rose-700' },
  { id: 'slate', label: 'Slate', dot: 'bg-slate-400 dark:bg-slate-600' },
];

const SLASH_COMMANDS = [
  { id: 'todo', label: '/todo', hint: 'Action checkbox (- [ ] )', insert: '- [ ] ' },
  { id: 'h2', label: '/h2', hint: 'Section heading (## )', insert: '## ' },
  {
    id: 'code',
    label: '/code',
    hint: 'Code fence block',
    insert: '```\n\n```',
    cursorBack: 4,
  },
  {
    id: 'table',
    label: '/table',
    hint: '2-column Markdown table',
    insert: '| Item | Notes |\n| --- | --- |\n|  |  |',
  },
  {
    id: 'date',
    label: '/date',
    hint: "Insert today's ISO date",
    insert: () => new Date().toISOString().slice(0, 10),
  },
  { id: 'hr', label: '/hr', hint: 'Horizontal divider (---)', insert: '\n---\n' },
] as const;

const REFINE_CHIPS = [
  'Summarize attachments into tasks',
  'Make concise',
  'Extract key takeaways',
  'Turn into action plan',
];

function toLocalDateTimeValue(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

interface NoteEditorModalProps {
  note: Note;
  allNotes: Note[];
  folders: FolderItem[];
  autoRunFormatOnAppend: boolean;
  proxyPin?: string;
  isVaultLocked?: boolean;
  readerFontScale?: 'compact' | 'default' | 'large';
  readerMeasure?: 'comfortable' | 'wide';
  onUnlockVault?: (passphrase: string) => Promise<boolean>;
  onDecryptAttachmentBlob?: (attachment: Attachment) => Promise<Blob | undefined>;
  onEnsureReminderPermission?: () => Promise<boolean>;
  onLoadHistory?: (noteId: string) => Promise<void> | void;
  onTranscribeAttachment?: (noteId: string, attachment: Attachment) => Promise<void>;
  onSnoozeReminder?: (noteId: string, preset: '15m' | '1h' | 'tomorrow9am') => void;
  onCompleteRecurring?: (noteId: string) => void;
  onClose: () => void;
  onDuplicateNote: (note: Note) => void;
  onSave: (
    noteId: string,
    updates: Partial<Note>,
    historyReason?: NoteVersion['reason']
  ) => void;
  onAttachFilesToNote?: (noteId: string, files: FileList | File[]) => Promise<void>;
  onRestoreVersion: (noteId: string, version: NoteVersion) => void;
  onToggleArchive: (noteId: string) => void;
  onMoveToTrash: (noteId: string) => void;
  onSelectNote: (note: Note) => void;
  onNotify: (msg: string, tone?: 'info' | 'error') => void;
}

export const NoteEditorModal: React.FC<NoteEditorModalProps> = ({
  note,
  allNotes,
  folders,
  autoRunFormatOnAppend,
  proxyPin,
  isVaultLocked = false,
  readerFontScale = 'default',
  readerMeasure = 'comfortable',
  onUnlockVault,
  onDecryptAttachmentBlob,
  onEnsureReminderPermission,
  onLoadHistory,
  onTranscribeAttachment,
  onSnoozeReminder,
  onCompleteRecurring,
  onClose,
  onDuplicateNote,
  onSave,
  onAttachFilesToNote,
  onRestoreVersion,
  onToggleArchive,
  onMoveToTrash,
  onSelectNote,
  onNotify,
}) => {
  const isCipherLocked = Boolean(note.isEncrypted && isVaultLocked);

  const [title, setTitle] = useState(note.title);
  const [content, setContent] = useState(note.content);
  const [folder, setFolder] = useState(note.folder || 'Inbox');
  const [customFolderMode, setCustomFolderMode] = useState(false);
  const [tagsText, setTagsText] = useState(note.tags.join(', '));
  const [color, setColor] = useState<NoteColor>(note.color || 'default');
  const [background, setBackground] = useState(note.background || '');
  const [isPinned, setIsPinned] = useState(note.isPinned);
  const [isLocalOnly, setIsLocalOnly] = useState(Boolean(note.isLocalOnly));
  const [isLocked, setIsLocked] = useState(note.isLocked);
  const [dueAt, setDueAt] = useState<number | null>(note.dueAt ?? null);
  const [recurrence, setRecurrence] = useState<NoteRecurrence>(note.recurrence || 'none');
  const [reminderLocation, setReminderLocation] = useState(note.reminderLocation);
  const [locationRadius, setLocationRadius] = useState(note.reminderLocation?.radiusMeters ?? 250);
  const [locationBusy, setLocationBusy] = useState(false);
  const [attachments, setAttachments] = useState<Attachment[]>(note.attachments || []);
  const [relatedNoteIds, setRelatedNoteIds] = useState<string[]>(note.relatedNoteIds || []);

  const [viewMode, setViewMode] = useState<'interactive' | 'split' | 'raw'>(
    note.isLocked ? 'raw' : 'interactive'
  );
  const [appendText, setAppendText] = useState('');
  const [refinePrompt, setRefinePrompt] = useState('');
  const [showHistory, setShowHistory] = useState(false);
  const [showOutline, setShowOutline] = useState(false);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [diffVersionId, setDiffVersionId] = useState<string | null>(null);
  const [formatting, setFormatting] = useState(false);
  const [classifying, setClassifying] = useState(false);
  const [copied, setCopied] = useState(false);
  const [vaultPassInput, setVaultPassInput] = useState('');
  const [unlockingVault, setUnlockingVault] = useState(false);
  const [aiError, setAiError] = useState<{
    message: string;
    retryAction: 'format' | 'classify' | null;
  } | null>(null);
  const [sacredAiPending, setSacredAiPending] = useState<{
    reason: string;
    sourceContent: string;
    outputReason: NoteVersion['reason'];
    userGuidance?: string;
  } | null>(null);
  const [pendingQuestions, setPendingQuestions] = useState<AiClarificationQuestion[]>([]);
  const [pendingAdditions, setPendingAdditions] = useState<AiSuggestedAddition[]>([]);
  const [customReplies, setCustomReplies] = useState<Record<string, string>>({});

  // Wiki-link & slash-command popovers inside editor textarea
  const [wikiTrigger, setWikiTrigger] = useState<{ start: number; query: string; syntax?: 'wiki' | 'mention' } | null>(null);
  const [slashTrigger, setSlashTrigger] = useState<{ start: number; query: string } | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const editorTextareaRef = useRef<HTMLTextAreaElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  const recorder = useVoiceRecorder();
  useFocusTrap(true, dialogRef);

  useEffect(() => {
    setTitle(note.title);
    setContent(note.content);
    setFolder(note.folder || 'Inbox');
    setCustomFolderMode(false);
    setTagsText(note.tags.join(', '));
    setColor(note.color || 'default');
    setBackground(note.background || '');
    setIsPinned(note.isPinned);
    setIsLocalOnly(Boolean(note.isLocalOnly));
    setIsLocked(note.isLocked);
    setDueAt(note.dueAt ?? null);
    setRecurrence(note.recurrence || 'none');
    setReminderLocation(note.reminderLocation);
    setLocationRadius(note.reminderLocation?.radiusMeters ?? 250);
    setLocationBusy(false);
    setAttachments(note.attachments || []);
    setRelatedNoteIds(note.relatedNoteIds || []);
    setViewMode(note.isLocked ? 'raw' : 'interactive');
    setShowHistory(false);
    setShowOutline(false);
    setExportMenuOpen(false);
    setDiffVersionId(null);
    setAppendText('');
    setRefinePrompt('');
    setAiError(null);
    setSacredAiPending(null);
    setPendingQuestions([]);
    setPendingAdditions([]);
    setCustomReplies({});
    setWikiTrigger(null);
    setSlashTrigger(null);
  }, [note]);

  useEffect(() => {
    if (showHistory && (note.historyCount ?? 0) > (note.history?.length ?? 0)) {
      void onLoadHistory?.(note.id);
    }
  }, [showHistory, note.id, note.historyCount, note.history?.length, onLoadHistory]);

  const sortedFolderNames = useMemo(() => {
    const set = new Set(folders.filter((f) => !f.deletedAt).map((f) => f.name));
    if (folder) set.add(folder);
    return Array.from(set).sort((a, b) => {
      if (a === 'Inbox') return -1;
      if (b === 'Inbox') return 1;
      return a.localeCompare(b, undefined, { sensitivity: 'base' });
    });
  }, [folders, folder]);

  const headings = useMemo(() => {
    const out: Array<{ line: number; level: number; text: string }> = [];
    const lines = content.split('\n');
    lines.forEach((line, idx) => {
      const m = /^(#{1,3})\s+(.+)$/.exec(line);
      if (m) {
        out.push({ line: idx, level: m[1].length, text: m[2].trim() });
      }
    });
    return out;
  }, [content]);

  const parseTags = (raw: string) =>
    Array.from(
      new Set(
        raw
          .split(/[,\s]+/)
          .map((t) => t.replace(/^#/, '').trim().toLowerCase())
          .filter(Boolean)
      )
    );

  const normalizedFolder = normalizeFolderPath(folder);

  const syncWikiLinkIds = (textVal: string, currentIds: string[]): string[] => {
    const titles = extractInternalLinkTitles(textVal).map((t) => t.toLowerCase());
    if (titles.length === 0) return currentIds;
    const set = new Set(currentIds);
    for (const candidate of allNotes) {
      if (candidate.id === note.id || candidate.deletedAt) continue;
      if (candidate.title.trim() && titles.includes(candidate.title.trim().toLowerCase())) {
        set.add(candidate.id);
      }
    }
    return Array.from(set);
  };

  const hasChanges =
    !isCipherLocked &&
    (title !== note.title ||
      content !== note.content ||
      normalizedFolder !== note.folder ||
      tagsText !== note.tags.join(', ') ||
      color !== note.color ||
      background !== (note.background || '') ||
      isPinned !== note.isPinned ||
      isLocalOnly !== Boolean(note.isLocalOnly) ||
      isLocked !== note.isLocked ||
      (dueAt ?? null) !== (note.dueAt ?? null) ||
      recurrence !== (note.recurrence || 'none') ||
      JSON.stringify(reminderLocation || null) !== JSON.stringify(note.reminderLocation || null) ||
      (reminderLocation?.radiusMeters ?? locationRadius) !== (note.reminderLocation?.radiusMeters ?? locationRadius) ||
      attachments.length !== (note.attachments || []).length ||
      relatedNoteIds.length !== (note.relatedNoteIds || []).length);

  const commitSave = (reason: NoteVersion['reason'] = 'manual') => {
    if (isCipherLocked) return;
    const syncedRelated = syncWikiLinkIds(content, relatedNoteIds);
    onSave(
      note.id,
      {
        title: title.trim(),
        content,
        folder: normalizedFolder,
        tags: parseTags(tagsText),
        color,
        background: background || undefined,
        isPinned,
        isLocked,
        isLocalOnly,
        dueAt,
        recurrence: dueAt !== null ? recurrence : 'none',
        remindedAt: dueAt !== (note.dueAt ?? null) ? undefined : note.remindedAt,
        reminderLocation: reminderLocation ? { ...reminderLocation, radiusMeters: locationRadius } : undefined,
        locationRemindedAt: JSON.stringify(reminderLocation || null) !== JSON.stringify(note.reminderLocation || null) || locationRadius !== (note.reminderLocation?.radiusMeters ?? 250) ? undefined : note.locationRemindedAt,
        attachments,
        relatedNoteIds: syncedRelated,
      },
      reason
    );
  };

  const handleClose = () => {
    if (hasChanges) {
      commitSave('manual');
    }
    onClose();
  };

  const handleToggleCheckbox = (lineIdx: number) => {
    if (isLocked || isCipherLocked) return;
    const lines = content.split('\n');
    const line = lines[lineIdx];
    if (!line) return;
    lines[lineIdx] = line.replace(/^(\s*-\s+\[)([ xX])(\]\s+.*)$/, (_, pre, state, post) => {
      return `${pre}${state.toLowerCase() === 'x' ? ' ' : 'x'}${post}`;
    });
    const nextContent = lines.join('\n');
    setContent(nextContent);
    onSave(note.id, { content: nextContent }, undefined);
  };

  const handleMoveChecklistLine = (lineIdx: number, direction: 'up' | 'down') => {
    if (isLocked || isCipherLocked) return;
    const lines = content.split('\n');
    const targetIdx = direction === 'up' ? lineIdx - 1 : lineIdx + 1;
    if (targetIdx < 0 || targetIdx >= lines.length) return;
    const temp = lines[lineIdx];
    lines[lineIdx] = lines[targetIdx];
    lines[targetIdx] = temp;
    const nextContent = lines.join('\n');
    setContent(nextContent);
    onSave(note.id, { content: nextContent }, undefined);
  };

  const handleClearCompleted = () => {
    if (isLocked || isCipherLocked) return;
    const filtered = content
      .split('\n')
      .filter((line) => !/^\s*-\s+\[[xX]\]\s+/.test(line));
    const nextContent = filtered.join('\n');
    setContent(nextContent);
    onSave(note.id, { content: nextContent }, 'manual');
    onNotify('Cleared completed checklist items.');
  };

  const updateTextareaTriggers = (val: string, cursorPos: number | null) => {
    if (cursorPos === null || isLocked || isCipherLocked) {
      setWikiTrigger(null);
      setSlashTrigger(null);
      return;
    }
    const before = val.slice(0, cursorPos);
    const wikiMatch = /\[\[([^[\]\n]*)$/.exec(before);
    if (wikiMatch) {
      setWikiTrigger({
        start: cursorPos - wikiMatch[0].length,
        query: wikiMatch[1].toLowerCase(),
        syntax: 'wiki',
      });
      setSlashTrigger(null);
      return;
    }
    const mentionMatch = /(?:^|\s)@([^\n,;]*)$/.exec(before);
    if (mentionMatch) {
      const atOffset = mentionMatch[0].lastIndexOf('@');
      setWikiTrigger({
        start: cursorPos - mentionMatch[0].length + atOffset,
        query: mentionMatch[1].trim().toLowerCase(),
        syntax: 'mention',
      });
      setSlashTrigger(null);
      return;
    }
    setWikiTrigger(null);

    const lineStart = before.lastIndexOf('\n') + 1;
    const linePrefix = before.slice(lineStart);
    const slashMatch = /^\/([a-z0-9-]*)$/i.exec(linePrefix);
    if (slashMatch) {
      setSlashTrigger({
        start: lineStart,
        query: slashMatch[1].toLowerCase(),
      });
    } else {
      setSlashTrigger(null);
    }
  };

  const wikiCandidates = useMemo(() => {
    if (!wikiTrigger) return [];
    const q = wikiTrigger.query.trim();
    return allNotes
      .filter((n) => {
        if (n.id === note.id || n.deletedAt || n.isEncrypted) return false;
        const label = (n.title || '').trim();
        if (!label) return false;
        return q ? label.toLowerCase().includes(q) : true;
      })
      .slice(0, 6);
  }, [wikiTrigger, allNotes, note.id]);

  const slashCandidates = useMemo(() => {
    if (!slashTrigger) return [];
    const q = slashTrigger.query;
    return SLASH_COMMANDS.filter((cmd) => cmd.id.includes(q));
  }, [slashTrigger]);

  const applyWikiChoice = (target: Note) => {
    const el = editorTextareaRef.current;
    if (!wikiTrigger || !el) return;
    const pos = el.selectionStart ?? content.length;
    const linkTitle = target.title.trim() || 'Untitled Note';
    const insertion = wikiTrigger.syntax === 'mention' ? `@${linkTitle}` : `[[${linkTitle}]]`;
    const nextVal = content.slice(0, wikiTrigger.start) + insertion + content.slice(pos);
    const nextPos = wikiTrigger.start + insertion.length;
    const nextRelated = Array.from(new Set([...relatedNoteIds, target.id]));
    setContent(nextVal);
    setRelatedNoteIds(nextRelated);
    setWikiTrigger(null);
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(nextPos, nextPos);
    });
  };

  const applySlashCommand = (cmd: (typeof SLASH_COMMANDS)[number]) => {
    const el = editorTextareaRef.current;
    if (!slashTrigger || !el) return;
    const pos = el.selectionStart ?? content.length;
    const inserted = typeof cmd.insert === 'function' ? cmd.insert() : cmd.insert;
    const nextVal = content.slice(0, slashTrigger.start) + inserted + content.slice(pos);
    const backOffset = 'cursorBack' in cmd && typeof cmd.cursorBack === 'number' ? cmd.cursorBack : 0;
    const nextPos = slashTrigger.start + inserted.length - backOffset;
    setContent(nextVal);
    setSlashTrigger(null);
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(nextPos, nextPos);
    });
  };

  const insertInlineWrap = (left: string, right = left, placeholder = 'text') => {
    const el = editorTextareaRef.current;
    if (!el || isLocked || isCipherLocked) return;
    const start = el.selectionStart ?? content.length;
    const end = el.selectionEnd ?? content.length;
    const selected = content.slice(start, end) || placeholder;
    const nextVal = content.slice(0, start) + left + selected + right + content.slice(end);
    setContent(nextVal);
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(start + left.length, start + left.length + selected.length);
    });
  };

  const insertLinePrefix = (prefix: string) => {
    const el = editorTextareaRef.current;
    if (!el || isLocked || isCipherLocked) return;
    const pos = el.selectionStart ?? content.length;
    const lineStart = content.lastIndexOf('\n', Math.max(0, pos - 1)) + 1;
    const nextVal = content.slice(0, lineStart) + prefix + content.slice(lineStart);
    setContent(nextVal);
    const nextPos = pos + prefix.length;
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(nextPos, nextPos);
    });
  };

  const scrollToHeading = (lineIdx: number) => {
    const el = editorTextareaRef.current;
    if (!el) {
      setViewMode('raw');
      setTimeout(() => scrollToHeading(lineIdx), 30);
      return;
    }
    const lines = content.split('\n');
    let offset = 0;
    for (let idx = 0; idx < lineIdx && idx < lines.length; idx++) {
      offset += lines[idx].length + 1;
    }
    el.focus();
    el.setSelectionRange(offset, offset + (lines[lineIdx]?.length || 0));
  };

  const handleTextareaPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const files = e.clipboardData?.files;
    if (!files || files.length === 0) return;
    const mediaFiles = Array.from(files).filter((f) => f.size > 0);
    if (mediaFiles.length === 0) return;
    e.preventDefault();
    void handleAttachFiles(mediaFiles);
    const el = e.currentTarget;
    const pos = el.selectionStart ?? content.length;
    const snippets = mediaFiles
      .map((f) => (f.type.startsWith('image/') ? `![${f.name}](attachment)` : `[${f.name}](attachment)`))
      .join('\n');
    const nextVal = content.slice(0, pos) + snippets + content.slice(pos);
    setContent(nextVal);
  };

  // Checklist & list Enter continuation + Tab indent/outdent + formatting hotkeys + popover keyboard navigation
  const handleTextareaKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Escape') {
      if (wikiTrigger || slashTrigger) {
        e.preventDefault();
        setWikiTrigger(null);
        setSlashTrigger(null);
        return;
      }
    }
    if ((e.key === 'Tab' || e.key === 'Enter') && wikiTrigger && wikiCandidates.length > 0) {
      e.preventDefault();
      applyWikiChoice(wikiCandidates[0]);
      return;
    }
    if ((e.key === 'Tab' || e.key === 'Enter') && slashTrigger && slashCandidates.length > 0) {
      e.preventDefault();
      applySlashCommand(slashCandidates[0]);
      return;
    }

    if ((e.metaKey || e.ctrlKey) && !e.altKey && !isLocked && !isCipherLocked) {
      const lowerKey = e.key.toLowerCase();
      if (lowerKey === 'b') {
        e.preventDefault();
        insertInlineWrap('**', '**', 'bold');
        return;
      }
      if (lowerKey === 'i') {
        e.preventDefault();
        insertInlineWrap('*', '*', 'italic');
        return;
      }
      if (lowerKey === 'k') {
        e.preventDefault();
        insertInlineWrap('[', '](https://)', 'link text');
        return;
      }
    }

    if (e.key === 'Tab' && !isLocked && !isCipherLocked) {
      e.preventDefault();
      const el = e.currentTarget;
      const pos = el.selectionStart ?? 0;
      const before = content.slice(0, pos);
      const after = content.slice(pos);
      const lineStart = before.lastIndexOf('\n') + 1;
      const lineEndIdx = content.indexOf('\n', lineStart);
      const actualEnd = lineEndIdx === -1 ? content.length : lineEndIdx;
      const currentLine = content.slice(lineStart, actualEnd);
      if (e.shiftKey) {
        if (currentLine.startsWith('  ')) {
          const nextVal = content.slice(0, lineStart) + currentLine.slice(2) + content.slice(actualEnd);
          setContent(nextVal);
          const nextPos = Math.max(lineStart, pos - 2);
          requestAnimationFrame(() => el.setSelectionRange(nextPos, nextPos));
        }
      } else {
        const nextVal = before.slice(0, lineStart) + '  ' + before.slice(lineStart) + after;
        setContent(nextVal);
        const nextPos = pos + 2;
        requestAnimationFrame(() => el.setSelectionRange(nextPos, nextPos));
      }
      return;
    }

    if (e.key !== 'Enter' || e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) return;
    if (isLocked || isCipherLocked) return;

    const el = e.currentTarget;
    const pos = el.selectionStart;
    if (pos !== el.selectionEnd) return;

    const before = content.slice(0, pos);
    const after = content.slice(pos);
    const lineStart = before.lastIndexOf('\n') + 1;
    const currentLine = before.slice(lineStart);

    const chkMatch = /^(\s*)-\s+\[([ xX])\]\s+(.*)$/.exec(currentLine);
    if (chkMatch) {
      e.preventDefault();
      if (!chkMatch[3].trim()) {
        const nextVal = before.slice(0, lineStart) + after;
        setContent(nextVal);
        requestAnimationFrame(() => el.setSelectionRange(lineStart, lineStart));
      } else {
        const prefix = `\n${chkMatch[1]}- [ ] `;
        const nextVal = before + prefix + after;
        setContent(nextVal);
        const nextPos = pos + prefix.length;
        requestAnimationFrame(() => el.setSelectionRange(nextPos, nextPos));
      }
      return;
    }

    const bulletMatch = /^(\s*)([-*])\s+(.*)$/.exec(currentLine);
    if (bulletMatch) {
      e.preventDefault();
      if (!bulletMatch[3].trim()) {
        const nextVal = before.slice(0, lineStart) + after;
        setContent(nextVal);
        requestAnimationFrame(() => el.setSelectionRange(lineStart, lineStart));
      } else {
        const prefix = `\n${bulletMatch[1]}${bulletMatch[2]} `;
        const nextVal = before + prefix + after;
        setContent(nextVal);
        const nextPos = pos + prefix.length;
        requestAnimationFrame(() => el.setSelectionRange(nextPos, nextPos));
      }
    }
  };

  const runAiFormatting = async (
    sourceContent: string,
    reason: NoteVersion['reason'] = 'ai-format',
    userGuidance?: string,
    forceSacred = false
  ) => {
    if (isLocked || isCipherLocked) {
      onNotify('Exact Text Locked is enabled. Unlock the note to allow AI structuring.', 'error');
      return;
    }
    if (!sourceContent.trim()) return;

    if (!forceSacred) {
      const sacred = looksLikeSacredContent(sourceContent);
      if (sacred.isSacred) {
        setSacredAiPending({
          reason: sacred.reason,
          sourceContent,
          outputReason: reason,
          userGuidance,
        });
        return;
      }
    }
    setSacredAiPending(null);

    setFormatting(true);
    setAiError(null);
    try {
      const folderNames = folders.filter((f) => !f.deletedAt).map((f) => f.name);
      const draftNote: Note = {
        ...note,
        title,
        content: sourceContent,
        folder: normalizedFolder,
        tags: parseTags(tagsText),
        attachments,
        isLocked,
      };
      const result = await formatLivingNote({
        note: draftNote,
        existingFolders: folderNames,
        proxyPin,
        userGuidance,
      });

      const mergedTags = Array.from(
        new Set([...parseTags(tagsText), ...(result.suggestedTags || []).map((t) => t.toLowerCase())])
      );
      const nextTitle = result.title || title;
      const nextFolder = normalizeFolderPath(result.suggestedFolder || normalizedFolder);

      setTitle(nextTitle);
      setContent(result.formattedContent);
      setFolder(nextFolder);
      setTagsText(mergedTags.join(', '));
      setViewMode('interactive');
      setPendingQuestions(result.clarificationQuestions || []);
      setPendingAdditions(result.suggestedAdditions || []);
      setCustomReplies({});
      if (userGuidance) setRefinePrompt('');

      onSave(
        note.id,
        {
          title: nextTitle,
          content: result.formattedContent,
          folder: nextFolder,
          tags: mergedTags,
        },
        reason
      );

      const qCount = result.clarificationQuestions?.length || 0;
      const aCount = result.suggestedAdditions?.length || 0;
      if (qCount > 0 || aCount > 0) {
        onNotify(
          `Structured note — ${qCount} question(s) and ${aCount} suggested addition(s) ready to review.`
        );
      } else {
        onNotify(result.summary || 'Note structured cleanly.');
      }
    } catch (err) {
      const msg = formatAiErrorForUser(err, 'AI formatting failed.');
      if (isRetryableAiError(err)) {
        setAiError({ message: msg, retryAction: 'format' });
      }
      onNotify(msg, 'error');
    } finally {
      setFormatting(false);
    }
  };

  const handleResolveClarificationOption = (
    question: AiClarificationQuestion,
    option: AiClarificationOption
  ) => {
    const nextContent = applyClarificationAnswers({
      baseContent: content,
      questions: [question],
      answers: { [question.id]: { optionId: option.id } },
    });
    if (nextContent !== content) {
      setContent(nextContent);
      onSave(note.id, { content: nextContent }, 'ai-clean');
    }
    setPendingQuestions((prev) => prev.filter((q) => q.id !== question.id));
    onNotify(
      option.action === 'keep'
        ? 'Kept original text.'
        : option.action === 'delete'
        ? 'Removed confirmed section (backup saved in History).'
        : 'Applied confirmed change (backup saved in History).'
    );
  };

  const handleApplyCustomClarificationReply = async (question: AiClarificationQuestion) => {
    const reply = (customReplies[question.id] || '').trim();
    if (!reply) return;
    const guidance = `Regarding "${question.question}" on snippet "${question.targetSnippet}": ${reply}`;
    setPendingQuestions((prev) => prev.filter((q) => q.id !== question.id));
    await runAiFormatting(content, 'ai-clean', guidance);
  };

  const handleAddSuggestionToNote = (addition: AiSuggestedAddition) => {
    const nextContent = applySuggestedAdditions({
      content,
      additions: [addition],
      selectedIds: [addition.id],
    });
    if (nextContent !== content) {
      setContent(nextContent);
      onSave(note.id, { content: nextContent }, 'ai-clean');
    }
    setPendingAdditions((prev) => prev.filter((a) => a.id !== addition.id));
    onNotify(`Added "${addition.title}" to note.`);
  };

  const handleAddAllSuggestions = () => {
    if (pendingAdditions.length === 0) return;
    const nextContent = applySuggestedAdditions({
      content,
      additions: pendingAdditions,
      selectedIds: pendingAdditions.map((a) => a.id),
    });
    if (nextContent !== content) {
      setContent(nextContent);
      onSave(note.id, { content: nextContent }, 'ai-clean');
    }
    setPendingAdditions([]);
    onNotify('Added all suggested info to note.');
  };

  const handleAutoClassifyFolder = async () => {
    if (isCipherLocked || (!title.trim() && !content.trim())) return;
    setClassifying(true);
    setAiError(null);
    try {
      const result = await classifyNoteFolder({
        title,
        content,
        tags: parseTags(tagsText),
        existingFolders: sortedFolderNames,
        proxyPin,
      });
      const nextFolder = normalizeFolderPath(result.suggestedFolder || normalizedFolder);
      const mergedTags = Array.from(
        new Set([...parseTags(tagsText), ...(result.suggestedTags || []).map((t) => t.toLowerCase())])
      );
      const nextTitle = title.trim() ? title : result.suggestedTitle || title;

      setFolder(nextFolder);
      setCustomFolderMode(false);
      setTagsText(mergedTags.join(', '));
      if (!title.trim() && nextTitle) setTitle(nextTitle);

      onSave(note.id, {
        title: nextTitle,
        folder: nextFolder,
        tags: mergedTags,
      });
      onNotify(`Sorted into ${nextFolder}`);
    } catch (err) {
      const msg = formatAiErrorForUser(err, 'Auto-sort failed.');
      if (isRetryableAiError(err)) {
        setAiError({ message: msg, retryAction: 'classify' });
      }
      onNotify(msg, 'error');
    } finally {
      setClassifying(false);
    }
  };

  const handleAppend = async () => {
    if (!appendText.trim() || isLocked || isCipherLocked) return;
    const combined = content.trim()
      ? `${content.trim()}\n\n${appendText.trim()}`
      : appendText.trim();
    setContent(combined);
    setAppendText('');

    if (autoRunFormatOnAppend) {
      await runAiFormatting(combined, 'ai-format');
    } else {
      onSave(note.id, { content: combined }, 'manual');
    }
  };

  const handleAttachFiles = async (fileList: FileList | File[]) => {
    if (onAttachFilesToNote) {
      await onAttachFilesToNote(note.id, fileList);
      return;
    }
    const added: Attachment[] = [];
    for (const file of Array.from(fileList)) {
      const attId = `att-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const blobKey = `local-${attId}`;
      await saveAttachmentBlob(blobKey, file);
      added.push({
        id: attId,
        name: file.name,
        mimeType: file.type || 'application/octet-stream',
        size: file.size,
        localBlobKey: blobKey,
        createdAt: Date.now(),
      });
    }
    const next = [...attachments, ...added];
    setAttachments(next);
    onSave(note.id, { attachments: next });
  };

  const handleToggleVoiceRecord = async () => {
    if (recorder.isRecording) {
      const file = await recorder.stopRecording();
      if (file) {
        await handleAttachFiles([file]);
      }
    } else {
      await recorder.startRecording();
    }
  };

  const handleRemoveAttachment = (attId: string) => {
    const next = attachments.filter((a) => a.id !== attId);
    setAttachments(next);
    onSave(note.id, { attachments: next });
  };

  const handleCopyContent = async () => {
    const text = title.trim() ? `${title.trim()}\n\n${content}` : content;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
      onNotify('Copied note text to clipboard.');
    } catch {
      onNotify('Clipboard access blocked.', 'error');
    }
  };

  const draftSnapshotNote: Note = {
    ...note,
    title: title.trim(),
    content,
    folder: normalizedFolder,
    tags: parseTags(tagsText),
    dueAt,
    recurrence,
  };

  const handleDownloadMarkdown = () => {
    const filename =
      (title.trim() || 'dropkeep-note')
        .toLowerCase()
        .replace(/[^a-z0-9-_]+/g, '-')
        .replace(/^-|-$/g, '') + '.md';
    const body = buildMarkdownWithFrontmatter(draftSnapshotNote);
    const blob = new Blob([body], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    setExportMenuOpen(false);
  };

  const handleDownloadHtml = () => {
    const filename =
      (title.trim() || 'dropkeep-note')
        .toLowerCase()
        .replace(/[^a-z0-9-_]+/g, '-')
        .replace(/^-|-$/g, '') + '.html';
    const html = buildStandaloneHtmlNote(draftSnapshotNote);
    const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    setExportMenuOpen(false);
  };

  const handleCopyRichText = async () => {
    const html = buildStandaloneHtmlNote(draftSnapshotNote);
    const plain = title.trim() ? `${title.trim()}\n\n${content}` : content;
    try {
      if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
        await navigator.clipboard.write([
          new ClipboardItem({
            'text/html': new Blob([html], { type: 'text/html' }),
            'text/plain': new Blob([plain], { type: 'text/plain' }),
          }),
        ]);
      } else {
        await navigator.clipboard.writeText(plain);
      }
      onNotify('Copied rich HTML + plain text to clipboard.');
    } catch {
      await navigator.clipboard.writeText(plain).catch(() => {});
      onNotify('Copied plain text to clipboard.');
    } finally {
      setExportMenuOpen(false);
    }
  };

  const handleUnlockAttempt = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!onUnlockVault || !vaultPassInput) return;
    setUnlockingVault(true);
    try {
      const ok = await onUnlockVault(vaultPassInput);
      if (ok) {
        setVaultPassInput('');
      }
    } finally {
      setUnlockingVault(false);
    }
  };

  const relatedNotes = useMemo(
    () =>
      relatedNoteIds
        .map((id) => allNotes.find((n) => n.id === id && !n.deletedAt))
        .filter((n): n is Note => Boolean(n)),
    [relatedNoteIds, allNotes]
  );

  const backlinks = useMemo(
    () => computeBacklinks({ ...note, title }, allNotes),
    [note, title, allNotes]
  );

  const suggestedRelated = useMemo(
    () =>
      findRelatedNotesByEmbedding(
        { ...note, relatedNoteIds },
        allNotes,
        4,
        0.62
      ),
    [note, relatedNoteIds, allNotes]
  );

  const handleLinkSuggested = (targetId: string) => {
    const next = Array.from(new Set([...relatedNoteIds, targetId]));
    setRelatedNoteIds(next);
    onSave(note.id, { relatedNoteIds: next });
  };

  const handleUnlinkRelated = (targetId: string) => {
    const next = relatedNoteIds.filter((id) => id !== targetId);
    setRelatedNoteIds(next);
    onSave(note.id, { relatedNoteIds: next });
  };

  const cardSurface = NOTE_COLOR_CLASSES[color || 'default'];
  const modalMeasureClass =
    readerMeasure === 'wide' ? 'sm:max-w-5xl' : 'sm:max-w-3xl';
  const fontScaleClass =
    readerFontScale === 'compact'
      ? 'text-[13px]'
      : readerFontScale === 'large'
      ? 'text-base'
      : 'text-sm';

  return (
    <div
      className="printable-note-backdrop fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/50 backdrop-blur-sm sm:p-4"
      onClick={handleClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Edit note"
        onClick={(e) => e.stopPropagation()}
        style={background ? { backgroundColor: background } : undefined}
        className={`printable-note relative flex flex-col w-full ${modalMeasureClass} max-h-[94vh] sm:max-h-[89vh] rounded-t-3xl sm:rounded-2xl border shadow-2xl overflow-hidden ${cardSurface}`}
      >
        {/* Top Editor Toolbar */}
        <div className="no-print flex flex-wrap items-center justify-between gap-2 px-4 py-3 border-b border-slate-200/70 dark:border-slate-800 bg-white/70 dark:bg-slate-900/70 backdrop-blur-sm">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={isCipherLocked}
              onClick={() => {
                const next = !isLocked;
                setIsLocked(next);
                if (next) setViewMode('raw');
              }}
              className={`min-h-[40px] px-3 py-1.5 rounded-lg inline-flex items-center gap-1.5 text-xs font-medium transition-colors whitespace-nowrap disabled:opacity-40 ${
                isLocked
                  ? 'bg-amber-100 text-amber-900 dark:bg-amber-950/70 dark:text-amber-200 border border-amber-300 dark:border-amber-700'
                  : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              {isLocked ? <Lock className="w-3.5 h-3.5" /> : <LockOpen className="w-3.5 h-3.5" />}
              {isLocked ? 'Exact Text Locked' : 'Lock Text'}
            </button>

            {!isLocked && !isCipherLocked && (
              <div className="inline-flex items-center rounded-lg bg-slate-100 dark:bg-slate-800 p-0.5">
                <button
                  type="button"
                  onClick={() => setViewMode('interactive')}
                  className={`min-h-[34px] px-2.5 py-1 rounded-md text-xs font-medium inline-flex items-center gap-1 transition-colors ${
                    viewMode === 'interactive'
                      ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-sm'
                      : 'text-slate-600 dark:text-slate-400'
                  }`}
                >
                  <Eye className="w-3.5 h-3.5" />
                  View
                </button>
                <button
                  type="button"
                  onClick={() => setViewMode('split')}
                  className={`hidden md:inline-flex min-h-[34px] px-2.5 py-1 rounded-md text-xs font-medium items-center gap-1 transition-colors ${
                    viewMode === 'split'
                      ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-sm'
                      : 'text-slate-600 dark:text-slate-400'
                  }`}
                >
                  <Columns2 className="w-3.5 h-3.5" />
                  Split
                </button>
                <button
                  type="button"
                  onClick={() => setViewMode('raw')}
                  className={`min-h-[34px] px-2.5 py-1 rounded-md text-xs font-medium inline-flex items-center gap-1 transition-colors ${
                    viewMode === 'raw'
                      ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-sm'
                      : 'text-slate-600 dark:text-slate-400'
                  }`}
                >
                  <FileText className="w-3.5 h-3.5" />
                  Edit
                </button>
              </div>
            )}
          </div>

          <div className="flex items-center gap-1">
            {!isLocked && !isCipherLocked && (
              <button
                type="button"
                disabled={formatting || !content.trim()}
                onClick={() => void runAiFormatting(content, 'ai-format')}
                className="min-h-[40px] px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 disabled:opacity-40 text-white text-xs font-semibold inline-flex items-center gap-1.5 transition-colors whitespace-nowrap"
              >
                <Sparkles className="w-3.5 h-3.5" />
                {formatting ? 'Structuring...' : 'Auto-Structure & Clean'}
              </button>
            )}

            {!isCipherLocked && headings.length >= 2 && (
              <button
                type="button"
                onClick={() => setShowOutline((o) => !o)}
                title="Document Outline"
                aria-pressed={showOutline}
                className={`min-w-[38px] min-h-[38px] flex items-center justify-center rounded-lg transition-colors ${
                  showOutline
                    ? 'bg-slate-200 dark:bg-slate-700 text-slate-900 dark:text-white'
                    : 'text-slate-500 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800'
                }`}
              >
                <ListTree className="w-4 h-4" />
              </button>
            )}

            {!isCipherLocked && (
              <>
                <button
                  type="button"
                  disabled={isCipherLocked || isLocked}
                  onClick={() => onDuplicateNote(note)}
                  title="Duplicate note"
                  aria-label="Duplicate note"
                  className="min-w-[38px] min-h-[38px] flex items-center justify-center rounded-lg text-slate-500 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40"
                >
                  <Copy className="w-4 h-4" />
                </button>

                <button
                  type="button"
                  onClick={() => void handleCopyContent()}
                  title="Copy note text"
                  className="min-w-[38px] min-h-[38px] flex items-center justify-center rounded-lg text-slate-500 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  {copied ? <Check className="w-4 h-4 text-emerald-600" /> : <Copy className="w-4 h-4" />}
                </button>

                <div className="relative">
                  <button
                    type="button"
                    onClick={() => setExportMenuOpen((o) => !o)}
                    title="Export note"
                    aria-expanded={exportMenuOpen}
                    className="min-h-[38px] px-2 flex items-center gap-0.5 rounded-lg text-slate-500 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    <Download className="w-4 h-4" />
                    <ChevronDown className="w-3 h-3" />
                  </button>
                  {exportMenuOpen && (
                    <div className="absolute right-0 mt-1 w-48 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-lg py-1 z-30 text-xs">
                      <button
                        type="button"
                        onClick={handleDownloadMarkdown}
                        className="w-full px-3 py-2 text-left text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
                      >
                        Markdown (.md)
                      </button>
                      <button
                        type="button"
                        onClick={handleDownloadHtml}
                        className="w-full px-3 py-2 text-left text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
                      >
                        Standalone HTML (.html)
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleCopyRichText()}
                        className="w-full px-3 py-2 text-left text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
                      >
                        Copy Rich Text
                      </button>
                    </div>
                  )}
                </div>

                <button
                  type="button"
                  onClick={() => window.print()}
                  title="Print / Save PDF"
                  className="min-w-[38px] min-h-[38px] flex items-center justify-center rounded-lg text-slate-500 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  <Printer className="w-4 h-4" />
                </button>
              </>
            )}

            <button
              type="button"
              onClick={() => setShowHistory((h) => !h)}
              title="View Original / History & Diff"
              className={`min-h-[40px] px-2.5 py-1.5 rounded-lg inline-flex items-center gap-1 text-xs font-medium transition-colors whitespace-nowrap ${
                showHistory
                  ? 'bg-slate-200 dark:bg-slate-700 text-slate-900 dark:text-white'
                  : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              <History className="w-4 h-4" />
              <span className="tabular-nums text-[11px] opacity-80">
                {Math.max(note.history?.length || 0, note.historyCount || 0)}
              </span>
            </button>

            <button
              type="button"
              onClick={() => setIsPinned((p) => !p)}
              title={isPinned ? 'Unpin' : 'Pin'}
              className={`min-w-[38px] min-h-[38px] flex items-center justify-center rounded-lg transition-colors ${
                isPinned
                  ? 'text-blue-600 bg-blue-50 dark:bg-blue-950/60 dark:text-blue-400'
                  : 'text-slate-400 hover:text-slate-700 dark:hover:text-slate-200'
              }`}
            >
              <Pin className="w-4 h-4" />
            </button>

            <button
              type="button"
              onClick={handleClose}
              aria-label="Save and close"
              className="min-w-[38px] min-h-[38px] flex items-center justify-center rounded-lg text-slate-500 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Main Scrollable Body + Optional History/Diff Drawer */}
        <div className="flex-1 overflow-y-auto flex flex-col md:flex-row">
          <div className="flex-1 p-5 space-y-4 overflow-y-auto">
            {sacredAiPending && !isCipherLocked && (
              <div
                role="alert"
                className="no-print rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 px-3.5 py-3 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-900 dark:text-amber-200"
              >
                <span className="flex-1 min-w-[220px]">
                  {sacredAiPending.reason}. Sending code or credentials to AI may alter exact text or expose secrets.
                </span>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => {
                      setIsLocked(true);
                      setViewMode('raw');
                      setSacredAiPending(null);
                    }}
                    className="min-h-[32px] px-2.5 rounded-lg bg-amber-700 hover:bg-amber-800 text-white font-semibold"
                  >
                    Lock Text Instead
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      void runAiFormatting(
                        sacredAiPending.sourceContent,
                        sacredAiPending.outputReason,
                        sacredAiPending.userGuidance,
                        true
                      )
                    }
                    className="min-h-[32px] px-2.5 rounded-lg border border-amber-400 dark:border-amber-700 bg-white dark:bg-slate-900 text-amber-900 dark:text-amber-200 font-semibold"
                  >
                    Run AI Anyway
                  </button>
                  <button
                    type="button"
                    onClick={() => setSacredAiPending(null)}
                    aria-label="Cancel AI confirmation"
                    className="min-h-[32px] px-2 rounded-lg hover:bg-amber-200/50"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            )}

            {aiError && !isCipherLocked && (
              <div
                role="alert"
                className="no-print rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-900 dark:text-amber-200"
              >
                <span className="flex-1 min-w-[200px]">{aiError.message}</span>
                <div className="flex items-center gap-1.5">
                  {aiError.retryAction === 'format' && (
                    <button
                      type="button"
                      disabled={formatting}
                      onClick={() => void runAiFormatting(content, 'ai-format', undefined, true)}
                      className="h-7 px-2.5 rounded-lg bg-amber-700 hover:bg-amber-800 text-white font-semibold inline-flex items-center gap-1"
                    >
                      <RotateCcw className="w-3 h-3" />
                      Retry
                    </button>
                  )}
                  {aiError.retryAction === 'classify' && (
                    <button
                      type="button"
                      disabled={classifying}
                      onClick={() => void handleAutoClassifyFolder()}
                      className="h-7 px-2.5 rounded-lg bg-amber-700 hover:bg-amber-800 text-white font-semibold inline-flex items-center gap-1"
                    >
                      <RotateCcw className="w-3 h-3" />
                      Retry
                    </button>
                  )}
                  <button
                    type="button"
                    aria-label="Dismiss alert"
                    onClick={() => setAiError(null)}
                    className="h-7 w-7 inline-flex items-center justify-center rounded-lg hover:bg-amber-200/50 dark:hover:bg-amber-900/50"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            )}

            {isCipherLocked ? (
              <div className="rounded-2xl border border-amber-300 dark:border-amber-800 bg-amber-50/70 dark:bg-amber-950/30 p-6 space-y-4 text-center max-w-md mx-auto my-6">
                <div className="w-11 h-11 rounded-full bg-amber-100 dark:bg-amber-900/50 text-amber-700 dark:text-amber-300 flex items-center justify-center mx-auto">
                  <KeyRound className="w-5 h-5" />
                </div>
                <div className="space-y-1">
                  <h3 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100">
                    Encrypted Sacred Note
                  </h3>
                  <p className="text-xs text-slate-600 dark:text-slate-400">
                    Enter your Sacred Vault passphrase to decrypt and view or edit this note in memory.
                  </p>
                </div>
                <form onSubmit={(e) => void handleUnlockAttempt(e)} className="flex gap-2">
                  <input
                    type="password"
                    autoFocus
                    value={vaultPassInput}
                    onChange={(e) => setVaultPassInput(e.target.value)}
                    placeholder="Vault passphrase"
                    className="flex-1 min-h-[40px] rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 text-sm"
                  />
                  <button
                    type="submit"
                    disabled={unlockingVault || !vaultPassInput}
                    className="min-h-[40px] px-4 rounded-lg bg-amber-600 hover:bg-amber-700 disabled:opacity-40 text-white text-xs font-semibold"
                  >
                    {unlockingVault ? 'Unlocking...' : 'Unlock'}
                  </button>
                </form>
              </div>
            ) : (
              <>
                {isLocked && (
                  <div className="no-print flex items-center justify-between gap-2 rounded-xl border border-amber-200 dark:border-amber-800/70 bg-amber-50/70 dark:bg-amber-950/30 px-3.5 py-2.5 text-xs text-amber-900 dark:text-amber-200">
                    <span className="flex items-center gap-2 font-medium">
                      <Lock className="w-3.5 h-3.5 shrink-0" />
                      Sacred Protection Active — AI formatting and AI merges are blocked on this note.
                    </span>
                  </div>
                )}

                <input
                  type="text"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="Note title"
                  className="w-full bg-transparent font-display text-xl font-bold text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none"
                />

                {showOutline && headings.length >= 2 && (
                  <div className="no-print rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50/80 dark:bg-slate-950/60 p-3 space-y-1">
                    <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">
                      Outline
                    </p>
                    <div className="flex flex-wrap gap-x-4 gap-y-1">
                      {headings.map((h) => (
                        <button
                          key={`${h.line}-${h.text}`}
                          type="button"
                          onClick={() => scrollToHeading(h.line)}
                          className={`text-xs text-slate-700 dark:text-slate-200 hover:text-blue-600 dark:hover:text-blue-400 text-left ${
                            h.level > 1 ? 'pl-2' : 'font-semibold'
                          }`}
                        >
                          {h.text}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {(viewMode === 'raw' || viewMode === 'split') && !isLocked && (
                  <div className="no-print flex flex-wrap items-center gap-1 rounded-xl border border-slate-200/80 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 px-2 py-1">
                    <button
                      type="button"
                      onClick={() => insertInlineWrap('**', '**', 'bold')}
                      title="Bold (Cmd+B)"
                      aria-label="Bold"
                      className="min-w-[30px] min-h-[30px] flex items-center justify-center rounded-md text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-800"
                    >
                      <Bold className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => insertInlineWrap('*', '*', 'italic')}
                      title="Italic (Cmd+I)"
                      aria-label="Italic"
                      className="min-w-[30px] min-h-[30px] flex items-center justify-center rounded-md text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-800"
                    >
                      <Italic className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => insertInlineWrap('`', '`', 'code')}
                      title="Inline Code"
                      aria-label="Inline code"
                      className="min-w-[30px] min-h-[30px] flex items-center justify-center rounded-md text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-800"
                    >
                      <Code className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => insertInlineWrap('==', '==', 'highlight')}
                      title="Highlight (==text==)"
                      aria-label="Highlight text"
                      className="min-w-[30px] min-h-[30px] flex items-center justify-center rounded-md text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-800"
                    >
                      <Highlighter className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => insertInlineWrap('[', '](https://)', 'link text')}
                      title="Insert Link (Cmd+K)"
                      aria-label="Insert link"
                      className="min-w-[30px] min-h-[30px] flex items-center justify-center rounded-md text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-800"
                    >
                      <Link2 className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => insertLinePrefix('## ')}
                      title="Section Heading"
                      aria-label="Section heading"
                      className="min-w-[30px] min-h-[30px] flex items-center justify-center rounded-md text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-800"
                    >
                      <Heading2 className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => insertLinePrefix('- [ ] ')}
                      title="Checklist Item"
                      aria-label="Checklist item"
                      className="min-w-[30px] min-h-[30px] flex items-center justify-center rounded-md text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-800"
                    >
                      <ListChecks className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}

                {viewMode === 'split' && !isLocked ? (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3 relative">
                    <div className="relative">
                      <textarea
                        ref={editorTextareaRef}
                        value={content}
                        onChange={(e) => {
                          setContent(e.target.value);
                          updateTextareaTriggers(e.target.value, e.target.selectionStart);
                        }}
                        onClick={(e) =>
                          updateTextareaTriggers(content, e.currentTarget.selectionStart)
                        }
                        onKeyUp={(e) =>
                          updateTextareaTriggers(content, e.currentTarget.selectionStart)
                        }
                        onPaste={handleTextareaPaste}
                        onKeyDown={handleTextareaKeyDown}
                        rows={13}
                        placeholder="Markdown, [[Wiki-Links]], /commands, checklists..."
                        className={`w-full min-h-[260px] resize-y rounded-xl border border-slate-200/80 dark:border-slate-700/80 bg-white/70 dark:bg-slate-950/50 p-3.5 leading-relaxed text-slate-800 dark:text-slate-100 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none font-mono ${fontScaleClass}`}
                      />
                    </div>
                    <div className={`min-h-[260px] max-h-[420px] overflow-y-auto rounded-xl border border-slate-200/60 dark:border-slate-800 bg-white/50 dark:bg-slate-950/30 p-3.5 ${fontScaleClass}`}>
                      {content.trim() ? (
                        <MarkdownChecklistView
                          content={content}
                          onToggleCheckbox={handleToggleCheckbox}
                          onMoveChecklistLine={handleMoveChecklistLine}
                          onClearCompleted={handleClearCompleted}
                        />
                      ) : (
                        <p className="text-xs text-slate-400">Live preview appears here...</p>
                      )}
                    </div>
                  </div>
                ) : viewMode === 'raw' || isLocked ? (
                  <div className="relative">
                    <textarea
                      ref={editorTextareaRef}
                      value={content}
                      onChange={(e) => {
                        setContent(e.target.value);
                        updateTextareaTriggers(e.target.value, e.target.selectionStart);
                      }}
                      onClick={(e) =>
                        updateTextareaTriggers(content, e.currentTarget.selectionStart)
                      }
                      onKeyUp={(e) =>
                        updateTextareaTriggers(content, e.currentTarget.selectionStart)
                      }
                      onPaste={handleTextareaPaste}
                      onKeyDown={handleTextareaKeyDown}
                      rows={11}
                      placeholder="Write or paste anything... Type [[ to link a note or / on a new line for templates"
                      className={`w-full min-h-[220px] resize-y rounded-xl border border-slate-200/80 dark:border-slate-700/80 bg-white/60 dark:bg-slate-950/40 p-3.5 leading-relaxed text-slate-800 dark:text-slate-100 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none ${fontScaleClass} ${
                        isLocked ? 'font-mono text-[13px]' : ''
                      }`}
                    />
                  </div>
                ) : (
                  <div className={`min-h-[180px] rounded-xl border border-slate-200/60 dark:border-slate-800 bg-white/50 dark:bg-slate-950/30 p-4 ${fontScaleClass}`}>
                    {content.trim() ? (
                      <MarkdownChecklistView
                        content={content}
                        onToggleCheckbox={handleToggleCheckbox}
                        onMoveChecklistLine={handleMoveChecklistLine}
                        onClearCompleted={handleClearCompleted}
                      />
                    ) : (
                      <button
                        type="button"
                        onClick={() => setViewMode('raw')}
                        className="text-sm text-slate-400 hover:text-slate-600 dark:hover:text-slate-300"
                      >
                        Click to write note content...
                      </button>
                    )}
                  </div>
                )}

                <AdvancedNoteTools title={title} content={content} onContentChange={setContent} onApplyTemplate={(nextTitle, nextContent) => { setTitle(nextTitle); setContent(nextContent); }} onNavigateMatch={(start, end) => { const editor = editorTextareaRef.current; if (editor) { editor.focus(); editor.setSelectionRange(start, end); } }} localOnly={isLocalOnly} onLocalOnlyChange={setIsLocalOnly} background={background} onBackgroundChange={setBackground} disabled={isCipherLocked || isLocked} />
                <DrawingCanvas disabled={isCipherLocked} onSave={async (file) => {
                  if (!onAttachFilesToNote) { onNotify('Attachment support is unavailable in this view.', 'error'); return; }
                  await onAttachFilesToNote(note.id, [file]);
                  onNotify('Drawing attached to note.');
                }} />

                {/* Wiki-Links & Slash Command Popover Menus */}
                {wikiTrigger && wikiCandidates.length > 0 && (
                  <div className="no-print rounded-xl border border-blue-200 dark:border-blue-800 bg-white dark:bg-slate-900 shadow-lg p-1.5 space-y-0.5 max-w-sm">
                    <p className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wide text-slate-400">
                      Link Note (Tab / Enter)
                    </p>
                    {wikiCandidates.map((cand) => (
                      <button
                        key={cand.id}
                        type="button"
                        onMouseDown={(e) => {
                          e.preventDefault();
                          applyWikiChoice(cand);
                        }}
                        className="w-full px-2.5 py-1.5 rounded-lg text-left text-xs hover:bg-blue-50 dark:hover:bg-blue-950/50 flex items-center justify-between gap-2"
                      >
                        <span className="font-medium text-slate-800 dark:text-slate-100 truncate">
                          {cand.title}
                        </span>
                        <span className="text-[11px] text-slate-400 shrink-0">{cand.folder}</span>
                      </button>
                    ))}
                  </div>
                )}

                {slashTrigger && slashCandidates.length > 0 && (
                  <div className="no-print rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-lg p-1.5 space-y-0.5 max-w-sm">
                    <p className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wide text-slate-400">
                      Slash Commands (Tab / Enter)
                    </p>
                    {slashCandidates.map((cmd) => (
                      <button
                        key={cmd.id}
                        type="button"
                        onMouseDown={(e) => {
                          e.preventDefault();
                          applySlashCommand(cmd);
                        }}
                        className="w-full px-2.5 py-1.5 rounded-lg text-left text-xs hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center justify-between gap-3"
                      >
                        <span className="font-mono font-semibold text-blue-600 dark:text-blue-400">
                          {cmd.label}
                        </span>
                        <span className="text-[11px] text-slate-500 truncate">{cmd.hint}</span>
                      </button>
                    ))}
                  </div>
                )}

                {!isLocked && (
                  <div className="no-print space-y-2 pt-1">
                    <div className="flex items-center gap-2">
                      <input
                        type="text"
                        value={appendText}
                        onChange={(e) => setAppendText(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && !e.shiftKey) {
                            e.preventDefault();
                            void handleAppend();
                          }
                        }}
                        placeholder={
                          autoRunFormatOnAppend
                            ? 'Quick append (auto-structures with Gemini)...'
                            : 'Quick append a line, link, or checklist item...'
                        }
                        className="flex-1 min-h-[42px] rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3.5 text-sm text-slate-800 dark:text-slate-100 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none"
                      />
                      <button
                        type="button"
                        disabled={!appendText.trim() || formatting}
                        onClick={() => void handleAppend()}
                        className="min-h-[42px] px-3.5 rounded-xl bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-40 whitespace-nowrap shrink-0"
                      >
                        <Plus className="w-4 h-4" />
                        Append
                      </button>
                    </div>

                    {/* M15 Multi-turn Contextual AI Refinement Bar */}
                    {content.trim() && (
                      <div className="rounded-xl border border-blue-200/70 dark:border-blue-900/60 bg-blue-50/40 dark:bg-blue-950/20 p-2.5 space-y-2">
                        <div className="flex items-center gap-2">
                          <input
                            type="text"
                            value={refinePrompt}
                            onChange={(e) => setRefinePrompt(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' && refinePrompt.trim()) {
                                e.preventDefault();
                                void runAiFormatting(content, 'ai-format', refinePrompt.trim());
                              }
                            }}
                            placeholder="Refine with AI... (asks follow-up using note + attachment OCR context)"
                            className="flex-1 min-h-[34px] rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 text-xs text-slate-800 dark:text-slate-100 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none"
                          />
                          <button
                            type="button"
                            disabled={formatting || !refinePrompt.trim()}
                            onClick={() =>
                              void runAiFormatting(content, 'ai-format', refinePrompt.trim())
                            }
                            className="min-h-[34px] px-3 rounded-lg bg-blue-600 hover:bg-blue-700 disabled:opacity-40 text-white text-xs font-semibold inline-flex items-center gap-1 whitespace-nowrap"
                          >
                            <Sparkles className="w-3 h-3" />
                            Refine
                          </button>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {REFINE_CHIPS.map((chip) => (
                            <button
                              key={chip}
                              type="button"
                              disabled={formatting}
                              onClick={() => void runAiFormatting(content, 'ai-format', chip)}
                              className="px-2 py-0.5 rounded-md border border-blue-200/80 dark:border-blue-800 bg-white/80 dark:bg-slate-900 text-[11px] font-medium text-blue-700 dark:text-blue-300 hover:border-blue-500 disabled:opacity-40"
                            >
                              {chip}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {!isLocked && (pendingQuestions.length > 0 || pendingAdditions.length > 0) && (
                  <div className="no-print space-y-3 pt-1">
                    {pendingQuestions.length > 0 && (
                      <div className="rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50/80 dark:bg-amber-950/35 p-3.5 space-y-3">
                        <div className="flex items-center justify-between gap-2">
                          <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-amber-900 dark:text-amber-200">
                            <HelpCircle className="w-4 h-4 shrink-0" />
                            AI asks before deleting or changing ({pendingQuestions.length})
                          </span>
                          <button
                            type="button"
                            onClick={() => setPendingQuestions([])}
                            className="text-[11px] font-medium text-slate-500 hover:text-slate-800 dark:hover:text-slate-200"
                          >
                            Dismiss
                          </button>
                        </div>

                        <div className="space-y-3">
                          {pendingQuestions.map((q) => (
                            <div
                              key={q.id}
                              className="pt-2.5 first:pt-0 border-t first:border-t-0 border-amber-200/80 dark:border-amber-800/60 space-y-2"
                            >
                              <p className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                                {q.question}
                              </p>
                              {q.reason && (
                                <p className="text-xs text-slate-600 dark:text-slate-300">
                                  {q.reason}
                                </p>
                              )}
                              {q.targetSnippet && (
                                <pre className="whitespace-pre-wrap break-words rounded-md border border-amber-200 dark:border-amber-900 bg-white/80 dark:bg-slate-950/60 px-2.5 py-1.5 font-mono text-[11px] text-slate-700 dark:text-slate-200">
                                  {q.targetSnippet}
                                </pre>
                              )}
                              <div className="flex flex-wrap gap-1.5">
                                {q.options.map((opt) => (
                                  <button
                                    key={opt.id}
                                    type="button"
                                    onClick={() => handleResolveClarificationOption(q, opt)}
                                    className={`min-h-[32px] px-2.5 py-1 rounded-lg border text-xs font-medium transition-colors whitespace-nowrap ${
                                      opt.action === 'delete'
                                        ? 'border-rose-300 dark:border-rose-800 bg-white dark:bg-slate-900 text-rose-700 dark:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-950/50'
                                        : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:border-blue-500 hover:text-blue-600 dark:hover:text-blue-400'
                                    }`}
                                  >
                                    {opt.label}
                                  </button>
                                ))}
                              </div>
                              <div className="flex items-center gap-1.5">
                                <input
                                  type="text"
                                  value={customReplies[q.id] || ''}
                                  onChange={(e) =>
                                    setCustomReplies((prev) => ({
                                      ...prev,
                                      [q.id]: e.target.value,
                                    }))
                                  }
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter') {
                                      e.preventDefault();
                                      void handleApplyCustomClarificationReply(q);
                                    }
                                  }}
                                  placeholder="Or reply to AI with specific instructions..."
                                  className="flex-1 min-h-[34px] rounded-lg border border-amber-200 dark:border-amber-800 bg-white dark:bg-slate-900 px-2.5 text-xs text-slate-800 dark:text-slate-100 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none"
                                />
                                <button
                                  type="button"
                                  disabled={formatting || !(customReplies[q.id] || '').trim()}
                                  onClick={() => void handleApplyCustomClarificationReply(q)}
                                  className="min-h-[34px] px-3 rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 text-xs font-semibold disabled:opacity-40 whitespace-nowrap"
                                >
                                  Apply Reply
                                </button>
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {pendingAdditions.length > 0 && (
                      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-950/50 p-3.5 space-y-2.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-800 dark:text-slate-200">
                            <Lightbulb className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" />
                            Suggested info to add ({pendingAdditions.length})
                          </span>
                          <div className="flex items-center gap-2 text-[11px]">
                            <button
                              type="button"
                              onClick={handleAddAllSuggestions}
                              className="font-semibold text-blue-600 dark:text-blue-400 hover:underline"
                            >
                              Add all
                            </button>
                            <button
                              type="button"
                              onClick={() => setPendingAdditions([])}
                              className="font-medium text-slate-500 hover:text-slate-800 dark:hover:text-slate-200"
                            >
                              Dismiss
                            </button>
                          </div>
                        </div>

                        <div className="space-y-2">
                          {pendingAdditions.map((add) => (
                            <div
                              key={add.id}
                              className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-2.5 flex items-start justify-between gap-3"
                            >
                              <div className="min-w-0 flex-1 space-y-1">
                                <div className="flex flex-wrap items-center gap-1.5 text-xs">
                                  <span className="font-semibold text-slate-900 dark:text-slate-100">
                                    {add.title}
                                  </span>
                                  <span aria-hidden="true" className="text-slate-400">
                                    ·
                                  </span>
                                  <span className="text-slate-500 dark:text-slate-400">
                                    {add.category.replace('-', ' ')}
                                  </span>
                                </div>
                                {add.reason && (
                                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                                    {add.reason}
                                  </p>
                                )}
                                <pre className="whitespace-pre-wrap break-words rounded bg-slate-50 dark:bg-slate-950 px-2 py-1 font-mono text-[11px] text-slate-700 dark:text-slate-200">
                                  {add.contentToAdd}
                                </pre>
                              </div>
                              <div className="flex flex-col gap-1 shrink-0">
                                <button
                                  type="button"
                                  onClick={() => handleAddSuggestionToNote(add)}
                                  className="min-h-[32px] px-2.5 py-1 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold inline-flex items-center gap-1 whitespace-nowrap"
                                >
                                  <Plus className="w-3.5 h-3.5" />
                                  Add
                                </button>
                                <button
                                  type="button"
                                  onClick={() =>
                                    setPendingAdditions((prev) =>
                                      prev.filter((item) => item.id !== add.id)
                                    )
                                  }
                                  className="text-[11px] text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 text-center"
                                >
                                  Ignore
                                </button>
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {(attachments.length > 0 || !note.deletedAt) && (
                  <div className="space-y-2 pt-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-slate-500 dark:text-slate-400">
                        Attachments ({attachments.length})
                      </span>
                      <div className="no-print flex items-center gap-3">
                        {recorder.supported && (
                          <button
                            type="button"
                            onClick={() => void handleToggleVoiceRecord()}
                            className={`inline-flex items-center gap-1 text-xs font-medium tabular-nums ${
                              recorder.isRecording
                                ? 'text-rose-600 dark:text-rose-400 font-semibold'
                                : 'text-slate-600 dark:text-slate-300 hover:text-blue-600'
                            }`}
                          >
                            {recorder.isRecording ? (
                              <>
                                <Square className="w-3 h-3 fill-current" />
                                Stop ({recorder.elapsedSec}s)
                              </>
                            ) : (
                              <>
                                <Mic className="w-3.5 h-3.5" />
                                Record voice
                              </>
                            )}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => fileInputRef.current?.click()}
                          className="inline-flex items-center gap-1 text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline"
                        >
                          <Paperclip className="w-3.5 h-3.5" />
                          Add files
                        </button>
                      </div>
                      <input
                        ref={fileInputRef}
                        type="file"
                        multiple
                        className="hidden"
                        onChange={(e) => {
                          if (e.target.files) void handleAttachFiles(e.target.files);
                          e.target.value = '';
                        }}
                      />
                    </div>
                    {recorder.error && (
                      <p role="alert" className="text-xs text-rose-600 dark:text-rose-400">
                        {recorder.error}
                      </p>
                    )}
                    {attachments.length > 0 && (
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        {attachments.map((att) => (
                          <AttachmentItem
                            key={att.id}
                            attachment={att}
                            transcriptSegments={note.transcriptSegments}
                            isVaultLocked={isVaultLocked}
                            onDecryptBlob={onDecryptAttachmentBlob}
                            onTranscribeAudio={
                              onTranscribeAttachment
                                ? (item) => onTranscribeAttachment(note.id, item)
                                : undefined
                            }
                            onRemove={handleRemoveAttachment}
                          />
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {(relatedNotes.length > 0 || backlinks.length > 0 || suggestedRelated.length > 0) && (
                  <div className="no-print pt-2 space-y-2.5">
                    {relatedNotes.length > 0 && (
                      <div className="space-y-1.5">
                        <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-500 dark:text-slate-400">
                          <Link2 className="w-3.5 h-3.5" />
                          Linked Notes
                        </span>
                        <div className="flex flex-wrap gap-2">
                          {relatedNotes.map((rel) => (
                            <div
                              key={rel.id}
                              className="inline-flex items-center rounded-lg border border-slate-200 dark:border-slate-700 bg-white/80 dark:bg-slate-800/80 overflow-hidden"
                            >
                              <button
                                type="button"
                                onClick={() => {
                                  if (hasChanges) commitSave('manual');
                                  onSelectNote(rel);
                                }}
                                className="px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:text-blue-600 dark:hover:text-blue-400"
                              >
                                {rel.title || 'Untitled Note'} · {rel.folder}
                              </button>
                              <button
                                type="button"
                                onClick={() => handleUnlinkRelated(rel.id)}
                                title="Unlink note"
                                className="pr-2 pl-1 py-1.5 text-slate-400 hover:text-rose-500"
                              >
                                <X className="w-3 h-3" />
                              </button>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {backlinks.length > 0 && (
                      <div className="space-y-1.5">
                        <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-500 dark:text-slate-400">
                          <Link2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                          Backlinks ({backlinks.length})
                        </span>
                        <div className="flex flex-wrap gap-2">
                          {backlinks.map((bl) => (
                            <button
                              key={bl.id}
                              type="button"
                              onClick={() => {
                                if (hasChanges) commitSave('manual');
                                onSelectNote(bl);
                              }}
                              className="px-2.5 py-1.5 rounded-lg border border-emerald-200 dark:border-emerald-900 bg-emerald-50/40 dark:bg-emerald-950/25 text-xs font-medium text-emerald-800 dark:text-emerald-300 hover:border-emerald-400"
                            >
                              {bl.title || 'Untitled Note'} · {bl.folder}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}

                    {suggestedRelated.length > 0 && (
                      <div className="space-y-1.5">
                        <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-slate-500 dark:text-slate-400">
                          <Sparkles className="w-3 h-3 text-blue-600 dark:text-blue-400" />
                          Discover Related Notes (semantic similarity)
                        </span>
                        <div className="flex flex-wrap gap-2">
                          {suggestedRelated.map(({ note: candidate, similarity }) => (
                            <button
                              key={candidate.id}
                              type="button"
                              onClick={() => handleLinkSuggested(candidate.id)}
                              className="px-2.5 py-1 rounded-lg border border-dashed border-blue-300 dark:border-blue-800 bg-blue-50/40 dark:bg-blue-950/30 text-[11px] font-medium text-blue-700 dark:text-blue-300 hover:bg-blue-100/60 dark:hover:bg-blue-950/60 inline-flex items-center gap-1.5"
                            >
                              <Plus className="w-3 h-3" />
                              <span>{candidate.title || 'Untitled Note'}</span>
                              <span className="opacity-70 tabular-nums">
                                {Math.round(similarity * 100)}%
                              </span>
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* Folder / Subfolder, Auto-Sort, Tags, Reminder & Color Controls */}
                <div className="pt-3 border-t border-slate-200/70 dark:border-slate-800 grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label className="text-xs font-medium text-slate-500 dark:text-slate-400">
                        Folder / Subfolder
                      </label>
                      <div className="no-print flex items-center gap-2">
                        <button
                          type="button"
                          disabled={classifying}
                          onClick={() => void handleAutoClassifyFolder()}
                          className="inline-flex items-center gap-1 text-[11px] font-medium text-blue-600 dark:text-blue-400 hover:underline disabled:opacity-40"
                        >
                          <FolderInput className="w-3 h-3" />
                          {classifying ? 'Routing...' : 'Auto-sort'}
                        </button>
                        <button
                          type="button"
                          onClick={() => setCustomFolderMode((m) => !m)}
                          className="text-[11px] font-medium text-slate-500 hover:text-slate-800 dark:hover:text-slate-200"
                        >
                          {customFolderMode ? 'List' : 'New path'}
                        </button>
                      </div>
                    </div>
                    {customFolderMode ? (
                      <input
                        type="text"
                        value={folder}
                        onChange={(e) => setFolder(e.target.value)}
                        placeholder="e.g. Work/Projects"
                        className="w-full min-h-[40px] rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 text-sm text-slate-800 dark:text-slate-100"
                      />
                    ) : (
                      <select
                        value={folder}
                        onChange={(e) => setFolder(e.target.value)}
                        className="w-full min-h-[40px] rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 text-sm text-slate-800 dark:text-slate-100"
                      >
                        {sortedFolderNames.map((name) => (
                          <option key={name} value={name}>
                            {name}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-500 dark:text-slate-400 mb-1">
                      Tags (comma separated)
                    </label>
                    <input
                      type="text"
                      value={tagsText}
                      onChange={(e) => setTagsText(e.target.value)}
                      placeholder="ideas, links, tasks"
                      className="w-full min-h-[40px] rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 text-sm text-slate-800 dark:text-slate-100"
                    />
                  </div>

                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label className="text-xs font-medium text-slate-500 dark:text-slate-400 inline-flex items-center gap-1">
                        <CalendarClock className="w-3 h-3" />
                        Reminder
                      </label>
                      {dueAt !== null && (
                        <button
                          type="button"
                          onClick={() => {
                            setDueAt(null);
                            setRecurrence('none');
                          }}
                          className="no-print text-[11px] font-medium text-rose-500 hover:underline"
                        >
                          Clear
                        </button>
                      )}
                    </div>
                    <input
                      type="datetime-local"
                      value={dueAt ? toLocalDateTimeValue(dueAt) : ''}
                      onChange={(e) => {
                        const val = e.target.value;
                        if (!val) {
                          setDueAt(null);
                          setRecurrence('none');
                        } else {
                          const ms = new Date(val).getTime();
                          if (Number.isFinite(ms)) {
                            setDueAt(ms);
                            void onEnsureReminderPermission?.();
                          }
                        }
                      }}
                      className="w-full min-h-[40px] rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 text-xs text-slate-800 dark:text-slate-100"
                    />
                    <div className="mt-2 rounded-lg border border-slate-200 dark:border-slate-700 p-2.5 space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <div className="min-w-0">
                          <p className="text-xs font-medium text-slate-700 dark:text-slate-200 inline-flex items-center gap-1">
                            <MapPin className="w-3 h-3" /> Location reminder
                          </p>
                          <p className="text-[10px] text-slate-500 dark:text-slate-400">
                            Alert when this device enters the saved area
                          </p>
                        </div>
                        {reminderLocation ? (
                          <button
                            type="button"
                            onClick={() => setReminderLocation(undefined)}
                            className="text-[11px] font-medium text-rose-500 hover:underline"
                          >
                            Remove
                          </button>
                        ) : (
                          <button
                            type="button"
                            disabled={locationBusy || !navigator.geolocation}
                            onClick={() => {
                              if (!navigator.geolocation) {
                                onNotify('Location reminders are not supported by this browser.', 'error');
                                return;
                              }
                              setLocationBusy(true);
                              void onEnsureReminderPermission?.();
                              navigator.geolocation.getCurrentPosition(
                                (position) => {
                                  setReminderLocation({
                                    latitude: position.coords.latitude,
                                    longitude: position.coords.longitude,
                                    radiusMeters: locationRadius,
                                    label: 'saved location',
                                  });
                                  setLocationBusy(false);
                                  onNotify('Location saved. DropKeep will alert when this device enters the area.');
                                },
                                (error) => {
                                  setLocationBusy(false);
                                  onNotify(
                                    error.code === error.PERMISSION_DENIED
                                      ? 'Location permission was denied. Enable it in browser settings to use this reminder.'
                                      : 'Could not read your current location. Check device location services and try again.',
                                    'error'
                                  );
                                },
                                { enableHighAccuracy: false, timeout: 15000, maximumAge: 30000 }
                              );
                            }}
                            className="rounded-md bg-blue-600 px-2.5 py-1.5 text-[11px] font-semibold text-white disabled:opacity-50"
                          >
                            {locationBusy ? 'Getting location…' : 'Use current location'}
                          </button>
                        )}
                      </div>
                      {reminderLocation && (
                        <div className="flex items-center justify-between gap-2">
                          <p className="text-[10px] text-emerald-600 dark:text-emerald-400">
                            <MapPin className="inline w-3 h-3 mr-1" />
                            Saved · {reminderLocation.latitude.toFixed(4)}, {reminderLocation.longitude.toFixed(4)}
                          </p>
                          <select
                            aria-label="Location reminder radius"
                            value={locationRadius}
                            onChange={(event) => setLocationRadius(Number(event.target.value))}
                            className="h-7 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-1.5 text-[11px]"
                          >
                            <option value={100}>100 m</option>
                            <option value={250}>250 m</option>
                            <option value={500}>500 m</option>
                            <option value={1000}>1 km</option>
                            <option value={2000}>2 km</option>
                          </select>
                        </div>
                      )}
                    </div>
                    {dueAt !== null && (
                      <div className="mt-1.5 space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <p
                            className={`text-[11px] tabular-nums ${
                              dueAt < Date.now()
                                ? 'text-rose-600 dark:text-rose-400'
                                : 'text-blue-600 dark:text-blue-400'
                            }`}
                          >
                            {formatDueAt(dueAt).overdue ? 'Overdue: ' : 'Due: '}
                            {formatDueAt(dueAt).label}
                          </p>
                          <select
                            aria-label="Repeat reminder"
                            value={recurrence}
                            onChange={(e) => setRecurrence(e.target.value as NoteRecurrence)}
                            className="h-7 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-1.5 text-[11px] text-slate-700 dark:text-slate-200"
                          >
                            <option value="none">One-time</option>
                            <option value="daily">Daily</option>
                            <option value="weekdays">Weekdays</option>
                            <option value="weekly">Weekly</option>
                            <option value="monthly">Monthly</option>
                          </select>
                        </div>

                        {(onSnoozeReminder || onCompleteRecurring) && (
                          <div className="no-print flex flex-wrap items-center gap-1">
                            {onSnoozeReminder && (
                              <>
                                <button
                                  type="button"
                                  onClick={() => onSnoozeReminder(note.id, '15m')}
                                  className="px-2 py-0.5 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-[11px] text-slate-600 dark:text-slate-300 hover:border-blue-500"
                                >
                                  +15m
                                </button>
                                <button
                                  type="button"
                                  onClick={() => onSnoozeReminder(note.id, '1h')}
                                  className="px-2 py-0.5 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-[11px] text-slate-600 dark:text-slate-300 hover:border-blue-500"
                                >
                                  +1h
                                </button>
                                <button
                                  type="button"
                                  onClick={() => onSnoozeReminder(note.id, 'tomorrow9am')}
                                  className="px-2 py-0.5 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-[11px] text-slate-600 dark:text-slate-300 hover:border-blue-500"
                                >
                                  Tomorrow 9a
                                </button>
                              </>
                            )}
                            {onCompleteRecurring && (
                              <button
                                type="button"
                                onClick={() => onCompleteRecurring(note.id)}
                                className="px-2 py-0.5 rounded border border-emerald-300 dark:border-emerald-800 bg-emerald-50/70 dark:bg-emerald-950/40 text-[11px] font-medium text-emerald-700 dark:text-emerald-300 hover:bg-emerald-100"
                              >
                                {recurrence !== 'none' ? 'Done & Next' : 'Done'}
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>

                <div className="no-print flex flex-wrap items-center justify-between gap-3 pt-1">
                  <div className="flex items-center gap-2">
                    {COLOR_OPTIONS.map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        aria-label={`Set color ${c.label}`}
                        onClick={() => setColor(c.id)}
                        className={`w-7 h-7 rounded-full border transition-transform ${c.dot} ${
                          color === c.id
                            ? 'ring-2 ring-blue-600 ring-offset-2 dark:ring-offset-slate-900 scale-110'
                            : 'border-slate-300 dark:border-slate-600'
                        }`}
                      />
                    ))}
                  </div>

                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        onToggleArchive(note.id);
                        onClose();
                      }}
                      className="min-h-[40px] px-3 py-1.5 rounded-lg text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-200/60 dark:hover:bg-slate-800 inline-flex items-center gap-1.5"
                    >
                      {note.isArchived ? (
                        <>
                          <ArchiveRestore className="w-4 h-4" />
                          Unarchive
                        </>
                      ) : (
                        <>
                          <Archive className="w-4 h-4" />
                          Archive
                        </>
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        onMoveToTrash(note.id);
                        onClose();
                      }}
                      className="min-h-[40px] px-3 py-1.5 rounded-lg text-xs font-medium text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 inline-flex items-center gap-1.5"
                    >
                      <Trash2 className="w-4 h-4" />
                      Trash
                    </button>
                  </div>
                </div>
              </>
            )}
          </div>

          {showHistory && (
            <aside className="no-print w-full md:w-84 border-t md:border-t-0 md:border-l border-slate-200 dark:border-slate-800 bg-slate-50/90 dark:bg-slate-950/70 p-4 overflow-y-auto space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Original &amp; Version History
                </h3>
                <button
                  type="button"
                  onClick={() => setShowHistory(false)}
                  className="text-xs text-slate-500 hover:text-slate-800 dark:hover:text-slate-200"
                >
                  Close
                </button>
              </div>

              {!note.history || note.history.length === 0 ? (
                <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                  Snapshots are saved automatically before every manual edit, merge, AI structure, or Smart Organize change.
                </p>
              ) : (
                <div className="space-y-2.5">
                  {note.history.map((ver) => {
                    const showingDiff = diffVersionId === ver.id;
                    const diffLines = showingDiff ? computeLineDiff(ver.content, content) : [];
                    return (
                      <div
                        key={ver.id}
                        className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-3 space-y-2"
                      >
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <span className="font-semibold text-slate-700 dark:text-slate-200 capitalize">
                            {ver.reason.replace('-', ' ')}
                          </span>
                          <span className="text-slate-400 tabular-nums">
                            {formatRelativeTime(ver.timestamp)}
                          </span>
                        </div>
                        {ver.title && (
                          <p className="text-xs font-medium text-slate-800 dark:text-slate-200 truncate">
                            {ver.title}
                          </p>
                        )}

                        {!isCipherLocked && (
                          <button
                            type="button"
                            onClick={() => setDiffVersionId(showingDiff ? null : ver.id)}
                            className="inline-flex items-center gap-1 text-[11px] font-medium text-blue-600 dark:text-blue-400 hover:underline"
                          >
                            <GitCompare className="w-3 h-3" />
                            {showingDiff ? 'Show Raw Snapshot' : 'Compare Diff vs Current'}
                          </button>
                        )}

                        {showingDiff ? (
                          <div className="max-h-36 overflow-y-auto rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-2 font-mono text-[11px] space-y-0.5">
                            {diffLines.map((dl, dIdx) => (
                              <div
                                key={dIdx}
                                className={
                                  dl.type === 'added'
                                    ? 'bg-emerald-500/15 text-emerald-800 dark:text-emerald-300 px-1 rounded'
                                    : dl.type === 'removed'
                                    ? 'bg-rose-500/15 text-rose-800 dark:text-rose-300 px-1 rounded'
                                    : 'text-slate-500 dark:text-slate-400 px-1'
                                }
                              >
                                <span className="select-none mr-1.5 opacity-70">
                                  {dl.type === 'added' ? '+' : dl.type === 'removed' ? '-' : ' '}
                                </span>
                                <span className="whitespace-pre-wrap break-words">{dl.text}</span>
                              </div>
                            ))}
                          </div>
                        ) : (
                          <pre className="max-h-24 overflow-y-auto whitespace-pre-wrap break-words font-mono text-[11px] text-slate-600 dark:text-slate-300 bg-slate-50 dark:bg-slate-950 p-2 rounded-lg">
                            {ver.content || '(empty)'}
                          </pre>
                        )}

                        {!isCipherLocked && (
                          <button
                            type="button"
                            onClick={() => onRestoreVersion(note.id, ver)}
                            className="w-full min-h-[36px] rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-semibold text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-950/40 inline-flex items-center justify-center gap-1.5 transition-colors"
                          >
                            <RotateCcw className="w-3.5 h-3.5" />
                            Restore this version
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </aside>
          )}
        </div>

        <div className="no-print flex items-center justify-between gap-3 px-4 py-3 border-t border-slate-200/70 dark:border-slate-800 bg-white/80 dark:bg-slate-900/80 backdrop-blur-sm">
          <span className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
            Updated {formatRelativeTime(note.updatedAt)}
          </span>
          <button
            type="button"
            onClick={handleClose}
            className="min-h-[40px] px-4 py-2 rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 text-xs font-semibold hover:opacity-90 transition-opacity"
          >
            {hasChanges ? 'Save & Close' : 'Done'}
          </button>
        </div>
      </div>
    </div>
  );
};
