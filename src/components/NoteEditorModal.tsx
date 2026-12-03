import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  ArchiveRestore,
  Check,
  Copy,
  Download,
  Eye,
  FileText,
  FolderInput,
  History,
  Link2,
  Lock,
  LockOpen,
  Paperclip,
  Pin,
  Plus,
  RotateCcw,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import type { Attachment, FolderItem, Note, NoteColor, NoteVersion } from '../types/note';
import { formatRelativeTime } from '../lib/heuristics';
import { classifyNoteFolder, formatLivingNote } from '../lib/ai';
import { normalizeFolderPath } from '../lib/folders';
import { saveAttachmentBlob } from '../lib/storage';
import { MarkdownChecklistView } from './MarkdownChecklistView';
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

interface NoteEditorModalProps {
  note: Note;
  allNotes: Note[];
  folders: FolderItem[];
  autoRunFormatOnAppend: boolean;
  proxyPin?: string;
  onClose: () => void;
  onSave: (
    noteId: string,
    updates: Partial<Note>,
    historyReason?: NoteVersion['reason']
  ) => void;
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
  onClose,
  onSave,
  onRestoreVersion,
  onToggleArchive,
  onMoveToTrash,
  onSelectNote,
  onNotify,
}) => {
  const [title, setTitle] = useState(note.title);
  const [content, setContent] = useState(note.content);
  const [folder, setFolder] = useState(note.folder || 'Inbox');
  const [customFolderMode, setCustomFolderMode] = useState(false);
  const [tagsText, setTagsText] = useState(note.tags.join(', '));
  const [color, setColor] = useState<NoteColor>(note.color || 'default');
  const [isPinned, setIsPinned] = useState(note.isPinned);
  const [isLocked, setIsLocked] = useState(note.isLocked);
  const [attachments, setAttachments] = useState<Attachment[]>(note.attachments || []);

  const [viewMode, setViewMode] = useState<'interactive' | 'raw'>(
    note.isLocked ? 'raw' : 'interactive'
  );
  const [appendText, setAppendText] = useState('');
  const [showHistory, setShowHistory] = useState(false);
  const [formatting, setFormatting] = useState(false);
  const [classifying, setClassifying] = useState(false);
  const [copied, setCopied] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setTitle(note.title);
    setContent(note.content);
    setFolder(note.folder || 'Inbox');
    setCustomFolderMode(false);
    setTagsText(note.tags.join(', '));
    setColor(note.color || 'default');
    setIsPinned(note.isPinned);
    setIsLocked(note.isLocked);
    setAttachments(note.attachments || []);
    setViewMode(note.isLocked ? 'raw' : 'interactive');
    setShowHistory(false);
    setAppendText('');
  }, [note]);

  const sortedFolderNames = useMemo(() => {
    const set = new Set(folders.filter((f) => !f.deletedAt).map((f) => f.name));
    if (folder) set.add(folder);
    return Array.from(set).sort((a, b) => {
      if (a === 'Inbox') return -1;
      if (b === 'Inbox') return 1;
      return a.localeCompare(b, undefined, { sensitivity: 'base' });
    });
  }, [folders, folder]);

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

  const hasChanges =
    title !== note.title ||
    content !== note.content ||
    normalizedFolder !== note.folder ||
    tagsText !== note.tags.join(', ') ||
    color !== note.color ||
    isPinned !== note.isPinned ||
    isLocked !== note.isLocked ||
    attachments.length !== (note.attachments || []).length;

  const commitSave = (reason: NoteVersion['reason'] = 'manual') => {
    onSave(
      note.id,
      {
        title: title.trim(),
        content,
        folder: normalizedFolder,
        tags: parseTags(tagsText),
        color,
        isPinned,
        isLocked,
        attachments,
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
    if (isLocked) return;
    const lines = content.split('\n');
    const line = lines[lineIdx];
    if (!line) return;
    const updated = line.replace(/^(\s*-\s+\[)([ xX])(\]\s+.*)$/, (_, pre, state, post) => {
      return `${pre}${state.toLowerCase() === 'x' ? ' ' : 'x'}${post}`;
    });
    lines[lineIdx] = updated;
    const nextContent = lines.join('\n');
    setContent(nextContent);
    onSave(note.id, { content: nextContent }, undefined);
  };

  const runAiFormatting = async (sourceContent: string, reason: NoteVersion['reason'] = 'ai-format') => {
    if (isLocked) {
      onNotify('Exact Text Locked is enabled. Unlock the note to allow AI structuring.', 'error');
      return;
    }
    if (!sourceContent.trim()) return;
    setFormatting(true);
    try {
      const folderNames = folders.filter((f) => !f.deletedAt).map((f) => f.name);
      const draftNote: Note = {
        ...note,
        title,
        content: sourceContent,
        folder: normalizedFolder,
        tags: parseTags(tagsText),
        isLocked,
      };
      const result = await formatLivingNote({
        note: draftNote,
        existingFolders: folderNames,
        proxyPin,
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
      onNotify(result.summary || 'Note structured cleanly.');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'AI formatting failed.';
      onNotify(msg, 'error');
    } finally {
      setFormatting(false);
    }
  };

  const handleAutoClassifyFolder = async () => {
    if (!title.trim() && !content.trim()) return;
    setClassifying(true);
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

      // Notice: content is NEVER mutated here, so this is completely safe even when isLocked is true!
      onSave(note.id, {
        title: nextTitle,
        folder: nextFolder,
        tags: mergedTags,
      });
      onNotify(`Sorted into ${nextFolder}`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Auto-sort failed.', 'error');
    } finally {
      setClassifying(false);
    }
  };

  const handleAppend = async () => {
    if (!appendText.trim() || isLocked) return;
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

  const handleAttachFiles = async (fileList: FileList) => {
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

  const handleRemoveAttachment = (attId: string) => {
    const next = attachments.filter((a) => a.id !== attId);
    setAttachments(next);
    onSave(note.id, { attachments: next });
  };

  const handleCopyContent = async () => {
    const text = title.trim() ? `${title.trim()}\n\n${content}` : content;
    await navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
    onNotify('Copied note text to clipboard.');
  };

  const handleDownloadMarkdown = () => {
    const filename =
      (title.trim() || 'dropkeep-note')
        .toLowerCase()
        .replace(/[^a-z0-9-_]+/g, '-')
        .replace(/^-|-$/g, '') + '.md';
    const body = title.trim() ? `# ${title.trim()}\n\n${content}` : content;
    const blob = new Blob([body], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const relatedNotes = (note.relatedNoteIds || [])
    .map((id) => allNotes.find((n) => n.id === id && !n.deletedAt))
    .filter((n): n is Note => Boolean(n));

  const cardSurface = NOTE_COLOR_CLASSES[color || 'default'];

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/50 backdrop-blur-sm sm:p-4"
      onClick={handleClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Edit note"
        onClick={(e) => e.stopPropagation()}
        className={`relative flex flex-col w-full sm:max-w-3xl max-h-[94vh] sm:max-h-[88vh] rounded-t-3xl sm:rounded-2xl border shadow-2xl overflow-hidden ${cardSurface}`}
      >
        {/* Top Editor Toolbar */}
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 border-b border-slate-200/70 dark:border-slate-800 bg-white/70 dark:bg-slate-900/70 backdrop-blur-sm">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                const next = !isLocked;
                setIsLocked(next);
                if (next) setViewMode('raw');
              }}
              className={`min-h-[40px] px-3 py-1.5 rounded-lg inline-flex items-center gap-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                isLocked
                  ? 'bg-amber-100 text-amber-900 dark:bg-amber-950/70 dark:text-amber-200 border border-amber-300 dark:border-amber-700'
                  : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              {isLocked ? <Lock className="w-3.5 h-3.5" /> : <LockOpen className="w-3.5 h-3.5" />}
              {isLocked ? 'Exact Text Locked' : 'Lock Text'}
            </button>

            {!isLocked && (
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
            {!isLocked && (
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

            <button
              type="button"
              onClick={() => void handleCopyContent()}
              title="Copy note text"
              className="min-w-[38px] min-h-[38px] flex items-center justify-center rounded-lg text-slate-500 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800"
            >
              {copied ? <Check className="w-4 h-4 text-emerald-600" /> : <Copy className="w-4 h-4" />}
            </button>

            <button
              type="button"
              onClick={handleDownloadMarkdown}
              title="Download Markdown (.md)"
              className="min-w-[38px] min-h-[38px] flex items-center justify-center rounded-lg text-slate-500 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800"
            >
              <Download className="w-4 h-4" />
            </button>

            <button
              type="button"
              onClick={() => setShowHistory((h) => !h)}
              title="View Original / History"
              className={`min-h-[40px] px-2.5 py-1.5 rounded-lg inline-flex items-center gap-1 text-xs font-medium transition-colors whitespace-nowrap ${
                showHistory
                  ? 'bg-slate-200 dark:bg-slate-700 text-slate-900 dark:text-white'
                  : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              <History className="w-4 h-4" />
              <span className="tabular-nums text-[11px] opacity-80">
                {note.history?.length || 0}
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

        {/* Main Scrollable Body + Optional History Drawer */}
        <div className="flex-1 overflow-y-auto flex flex-col md:flex-row">
          <div className="flex-1 p-5 space-y-4 overflow-y-auto">
            {isLocked && (
              <div className="flex items-center justify-between gap-2 rounded-xl border border-amber-200 dark:border-amber-800/70 bg-amber-50/70 dark:bg-amber-950/30 px-3.5 py-2.5 text-xs text-amber-900 dark:text-amber-200">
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

            {viewMode === 'raw' || isLocked ? (
              <textarea
                value={content}
                onChange={(e) => setContent(e.target.value)}
                rows={11}
                placeholder="Write or paste anything..."
                className={`w-full min-h-[220px] resize-y rounded-xl border border-slate-200/80 dark:border-slate-700/80 bg-white/60 dark:bg-slate-950/40 p-3.5 text-sm leading-relaxed text-slate-800 dark:text-slate-100 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none ${
                  isLocked ? 'font-mono text-[13px]' : ''
                }`}
              />
            ) : (
              <div className="min-h-[180px] rounded-xl border border-slate-200/60 dark:border-slate-800 bg-white/50 dark:bg-slate-950/30 p-4">
                {content.trim() ? (
                  <MarkdownChecklistView
                    content={content}
                    onToggleCheckbox={handleToggleCheckbox}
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

            {!isLocked && (
              <div className="flex items-center gap-2 pt-1">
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
            )}

            {(attachments.length > 0 || !note.deletedAt) && (
              <div className="space-y-2 pt-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-slate-500 dark:text-slate-400">
                    Attachments ({attachments.length})
                  </span>
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="inline-flex items-center gap-1 text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline"
                  >
                    <Paperclip className="w-3.5 h-3.5" />
                    Add files
                  </button>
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
                {attachments.length > 0 && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {attachments.map((att) => (
                      <AttachmentItem
                        key={att.id}
                        attachment={att}
                        onRemove={handleRemoveAttachment}
                      />
                    ))}
                  </div>
                )}
              </div>
            )}

            {relatedNotes.length > 0 && (
              <div className="pt-2 space-y-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-500 dark:text-slate-400">
                  <Link2 className="w-3.5 h-3.5" />
                  Related Notes
                </span>
                <div className="flex flex-wrap gap-2">
                  {relatedNotes.map((rel) => (
                    <button
                      key={rel.id}
                      type="button"
                      onClick={() => {
                        if (hasChanges) commitSave('manual');
                        onSelectNote(rel);
                      }}
                      className="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white/80 dark:bg-slate-800/80 text-xs font-medium text-slate-700 dark:text-slate-200 hover:border-blue-500 transition-colors"
                    >
                      {rel.title || 'Untitled Note'} · {rel.folder}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Folder / Subfolder, Auto-Sort, Tags, Color Controls */}
            <div className="pt-3 border-t border-slate-200/70 dark:border-slate-800 grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-xs font-medium text-slate-500 dark:text-slate-400">
                    Folder / Subfolder
                  </label>
                  <div className="flex items-center gap-2">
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
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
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
          </div>

          {showHistory && (
            <aside className="w-full md:w-80 border-t md:border-t-0 md:border-l border-slate-200 dark:border-slate-800 bg-slate-50/90 dark:bg-slate-950/70 p-4 overflow-y-auto space-y-3">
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

              {(!note.history || note.history.length === 0) ? (
                <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                  Snapshots are saved automatically before every manual edit, merge, AI structure, or Smart Organize change.
                </p>
              ) : (
                <div className="space-y-2.5">
                  {note.history.map((ver) => (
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
                      <pre className="max-h-24 overflow-y-auto whitespace-pre-wrap break-words font-mono text-[11px] text-slate-600 dark:text-slate-300 bg-slate-50 dark:bg-slate-950 p-2 rounded-lg">
                        {ver.content || '(empty)'}
                      </pre>
                      <button
                        type="button"
                        onClick={() => onRestoreVersion(note.id, ver)}
                        className="w-full min-h-[36px] rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-semibold text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-950/40 inline-flex items-center justify-center gap-1.5 transition-colors"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        Restore this version
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </aside>
          )}
        </div>

        <div className="flex items-center justify-between gap-3 px-4 py-3 border-t border-slate-200/70 dark:border-slate-800 bg-white/80 dark:bg-slate-900/80 backdrop-blur-sm">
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
