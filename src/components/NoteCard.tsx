import React, { useState } from 'react';
import {
  Archive,
  ArchiveRestore,
  BellOff,
  CalendarClock,
  Check,
  CheckCircle2,
  Copy,
  KeyRound,
  Lock,
  LockOpen,
  Paperclip,
  Pin,
  RotateCcw,
  Trash2,
} from 'lucide-react';
import type { Attachment, Note, NoteColor, NoteRecurrence } from '../types/note';
import { formatDueAt, formatRelativeTime, splitHighlightMatches } from '../lib/heuristics';
import { getChecklistStats } from '../lib/folders';
import { MarkdownChecklistView } from './MarkdownChecklistView';
import { AttachmentItem } from './AttachmentPreview';

export const NOTE_COLOR_CLASSES: Record<NoteColor, string> = {
  default: 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800',
  amber: 'bg-amber-50/70 dark:bg-amber-950/25 border-amber-200/80 dark:border-amber-800/60',
  emerald: 'bg-emerald-50/70 dark:bg-emerald-950/25 border-emerald-200/80 dark:border-emerald-800/60',
  sky: 'bg-sky-50/70 dark:bg-sky-950/25 border-sky-200/80 dark:border-sky-800/60',
  violet: 'bg-violet-50/70 dark:bg-violet-950/25 border-violet-200/80 dark:border-violet-800/60',
  rose: 'bg-rose-50/70 dark:bg-rose-950/25 border-rose-200/80 dark:border-rose-800/60',
  slate: 'bg-slate-100/80 dark:bg-slate-800/60 border-slate-300/80 dark:border-slate-700',
};

const RECURRENCE_LABELS: Record<Exclude<NoteRecurrence, 'none'>, string> = {
  daily: 'Daily',
  weekdays: 'Weekdays',
  weekly: 'Weekly',
  monthly: 'Monthly',
};

interface NoteCardProps {
  note: Note;
  viewMode?: 'grid' | 'list';
  isVaultLocked?: boolean;
  onDecryptAttachmentBlob?: (attachment: Attachment) => Promise<Blob | undefined>;
  selectionMode?: boolean;
  selected?: boolean;
  onToggleSelect?: (noteId: string) => void;
  onOpen: (note: Note) => void;
  onTogglePin: (noteId: string) => void;
  onToggleLock: (noteId: string) => void;
  onToggleArchive: (noteId: string) => void;
  onMoveToTrash: (noteId: string) => void;
  onRestoreFromTrash: (noteId: string) => void;
  onPermanentDelete: (note: Note) => void;
  onToggleCheckbox: (noteId: string, lineIndex: number) => void;
  onSelectFolder?: (folderPath: string) => void;
  onSelectTag?: (tag: string) => void;
  onCopyNote?: (note: Note) => void;
  highlightTerms?: string[];
  onSnoozeReminder?: (noteId: string, preset: '15m' | '1h' | 'tomorrow9am') => void;
  onCompleteRecurring?: (noteId: string) => void;
  trashRetentionDays?: number;
}

const NoteCardInner: React.FC<NoteCardProps> = ({
  note,
  viewMode = 'grid',
  isVaultLocked = false,
  onDecryptAttachmentBlob,
  selectionMode = false,
  selected = false,
  onToggleSelect,
  onOpen,
  onTogglePin,
  onToggleLock,
  onToggleArchive,
  onMoveToTrash,
  onRestoreFromTrash,
  onPermanentDelete,
  onToggleCheckbox,
  onSelectFolder,
  onSelectTag,
  onCopyNote,
  highlightTerms,
  onSnoozeReminder,
  onCompleteRecurring,
  trashRetentionDays,
}) => {
  const [copied, setCopied] = useState(false);
  const isTrashed = Boolean(note.deletedAt);
  const isCipherLocked = Boolean(note.isEncrypted && isVaultLocked);
  const cardColors = NOTE_COLOR_CLASSES[note.color || 'default'];
  const imageAttachments = (note.attachments || []).filter((a) => a.mimeType.startsWith('image/'));
  const checklist = isCipherLocked ? { total: 0, done: 0 } : getChecklistStats(note.content);
  const hasDueAt = typeof note.dueAt === 'number' && Number.isFinite(note.dueAt);

  const trashDaysLeft =
    isTrashed && note.deletedAt && trashRetentionDays && trashRetentionDays > 0
      ? Math.max(
          0,
          Math.ceil(
            (note.deletedAt + trashRetentionDays * 86_400_000 - Date.now()) / 86_400_000
          )
        )
      : null;

  const handleCopyClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (isCipherLocked) return;
    onCopyNote?.(note);
    setCopied(true);
    setTimeout(() => setCopied(false), 1400);
  };

  const renderHighlightedTitle = (title: string) => {
    if (!highlightTerms || highlightTerms.length === 0) return title;
    const segments = splitHighlightMatches(title, highlightTerms);
    return segments.map((seg, idx) =>
      seg.matched ? (
        <mark
          key={idx}
          className="bg-yellow-200 dark:bg-yellow-700/60 text-slate-900 dark:text-yellow-100 rounded px-0.5"
        >
          {seg.text}
        </mark>
      ) : (
        <React.Fragment key={idx}>{seg.text}</React.Fragment>
      )
    );
  };

  return (
    <article
      draggable={!isTrashed}
      onDragStart={(e) => {
        if (isTrashed) return;
        e.dataTransfer.setData('text/dropkeep-note-id', note.id);
        e.dataTransfer.effectAllowed = 'move';
      }}
      onClick={() => {
        if (selectionMode && onToggleSelect) {
          onToggleSelect(note.id);
        } else {
          onOpen(note);
        }
      }}
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          if (selectionMode && onToggleSelect) onToggleSelect(note.id);
          else onOpen(note);
        }
      }}
      className={`group relative flex flex-col justify-between rounded-2xl border cursor-pointer transition-colors hover:border-slate-300 dark:hover:border-slate-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${
        selected ? 'ring-2 ring-blue-600 border-blue-500 dark:border-blue-500' : ''
      } ${viewMode === 'list' ? 'p-3.5' : 'p-4'} ${cardColors}`}
    >
      <div>
        {/* Title, Select Checkbox & Pin row */}
        <div className="flex items-start justify-between gap-2 mb-1.5">
          <div className="min-w-0 flex-1 flex items-start gap-2">
            {onToggleSelect && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleSelect(note.id);
                }}
                aria-label={selected ? 'Deselect note' : 'Select note'}
                className={`mt-0.5 w-5 h-5 rounded border flex items-center justify-center shrink-0 transition-opacity ${
                  selected
                    ? 'bg-blue-600 border-blue-600 text-white opacity-100'
                    : selectionMode
                    ? 'border-slate-400 dark:border-slate-600 opacity-100'
                    : 'border-slate-300 dark:border-slate-600 opacity-0 group-hover:opacity-100 focus:opacity-100'
                }`}
              >
                {selected && <Check className="w-3.5 h-3.5" />}
              </button>
            )}

            <div className="min-w-0 flex-1">
              {note.title ? (
                <h3 className="font-display text-[15px] font-semibold text-slate-900 dark:text-slate-100 leading-snug break-words">
                  {renderHighlightedTitle(note.title)}
                </h3>
              ) : (
                <span className="text-xs font-medium text-slate-400 dark:text-slate-500">
                  Quick Note
                </span>
              )}
            </div>
          </div>

          {!isTrashed && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onTogglePin(note.id);
              }}
              aria-label={note.isPinned ? 'Unpin note' : 'Pin note'}
              className={`min-w-[34px] min-h-[34px] -mr-1.5 -mt-1.5 flex items-center justify-center rounded-lg transition-opacity ${
                note.isPinned
                  ? 'text-blue-600 dark:text-blue-400 opacity-100'
                  : 'text-slate-400 opacity-100 sm:opacity-0 sm:group-hover:opacity-100 hover:text-slate-700 dark:hover:text-slate-200'
              }`}
            >
              <Pin className="w-4 h-4" />
            </button>
          )}
        </div>

        {note.isLocked && (
          <div className="mb-2 flex items-center gap-1.5 text-xs font-medium text-amber-700 dark:text-amber-300">
            {isCipherLocked ? (
              <KeyRound className="w-3.5 h-3.5 shrink-0" />
            ) : (
              <Lock className="w-3.5 h-3.5 shrink-0" />
            )}
            <span>
              {isCipherLocked ? 'Encrypted Sacred Vault' : 'Exact Text Locked'}
            </span>
          </div>
        )}

        {!isCipherLocked && imageAttachments.length > 0 && (
          <div className="mb-2.5 flex gap-2 overflow-x-auto pb-1">
            {imageAttachments.slice(0, 3).map((att) => (
              <AttachmentItem
                key={att.id}
                attachment={att}
                compact
                isVaultLocked={isVaultLocked}
                onDecryptBlob={onDecryptAttachmentBlob}
              />
            ))}
          </div>
        )}

        {isCipherLocked ? (
          <div className="rounded-xl border border-amber-200/80 dark:border-amber-900/70 bg-amber-50/50 dark:bg-amber-950/20 px-3 py-2.5 text-xs text-amber-900 dark:text-amber-200">
            Encrypted with AES-GCM. Open note or unlock Vault in Settings to view.
          </div>
        ) : (
          note.content && (
            <div className={viewMode === 'list' ? 'max-h-24 overflow-hidden' : 'max-h-56 overflow-hidden'}>
              {note.isLocked ? (
                <pre className="whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-slate-700 dark:text-slate-200">
                  {note.content.slice(0, viewMode === 'list' ? 240 : 420)}
                  {note.content.length > (viewMode === 'list' ? 240 : 420) ? '…' : ''}
                </pre>
              ) : (
                <MarkdownChecklistView
                  content={note.content}
                  compact
                  highlightTerms={highlightTerms}
                  onToggleCheckbox={(lineIdx) => onToggleCheckbox(note.id, lineIdx)}
                />
              )}
            </div>
          )
        )}
      </div>

      {/* Footer Metadata (Zero-pill discipline) + Hover Quick Actions */}
      <div className="mt-3 pt-2.5 border-t border-slate-200/60 dark:border-slate-800/80 flex items-center justify-between gap-2">
        <div className="min-w-0 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-slate-500 dark:text-slate-400">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onSelectFolder?.(note.folder || 'Inbox');
            }}
            className="truncate max-w-[140px] font-medium text-slate-600 dark:text-slate-300 hover:text-blue-600 dark:hover:text-blue-400 transition-colors"
          >
            {note.folder || 'Inbox'}
          </button>
          {checklist.total > 0 && (
            <>
              <span aria-hidden="true">·</span>
              <span className="tabular-nums">
                {checklist.done}/{checklist.total} done
              </span>
            </>
          )}
          {note.tags.length > 0 && (
            <>
              <span aria-hidden="true">·</span>
              <span className="inline-flex items-center gap-1.5 truncate max-w-[140px]">
                {note.tags.slice(0, 2).map((t) => (
                  <button
                    key={t}
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onSelectTag?.(t);
                    }}
                    className="hover:text-blue-600 dark:hover:text-blue-400 transition-colors"
                  >
                    #{t}
                  </button>
                ))}
              </span>
            </>
          )}
          {note.attachments.length > 0 && (
            <>
              <span aria-hidden="true">·</span>
              <span className="inline-flex items-center gap-0.5 tabular-nums">
                <Paperclip className="w-3 h-3" />
                {note.attachments.length}
              </span>
            </>
          )}
          {hasDueAt && (
            <>
              <span aria-hidden="true">·</span>
              <span
                className={`inline-flex items-center gap-1 tabular-nums font-medium ${
                  (note.dueAt as number) < Date.now()
                    ? 'text-rose-600 dark:text-rose-400'
                    : 'text-blue-600 dark:text-blue-400'
                }`}
              >
                <CalendarClock className="w-3 h-3" />
                {formatDueAt(note.dueAt as number).label}
                {note.recurrence && note.recurrence !== 'none'
                  ? ` (${RECURRENCE_LABELS[note.recurrence]})`
                  : ''}
              </span>
            </>
          )}
          {trashDaysLeft !== null && (
            <>
              <span aria-hidden="true">·</span>
              <span className="tabular-nums text-rose-600 dark:text-rose-400">
                Expires in {trashDaysLeft}d
              </span>
            </>
          )}
          <span aria-hidden="true">·</span>
          <span className="tabular-nums whitespace-nowrap">{formatRelativeTime(note.updatedAt)}</span>
        </div>

        <div
          onClick={(e) => e.stopPropagation()}
          className="flex items-center gap-0.5 opacity-100 sm:opacity-0 sm:group-hover:opacity-100 transition-opacity shrink-0"
        >
          {isTrashed ? (
            <>
              <button
                type="button"
                onClick={() => onRestoreFromTrash(note.id)}
                title="Restore note"
                className="min-w-[34px] min-h-[34px] flex items-center justify-center rounded-lg text-slate-500 hover:text-blue-600 dark:hover:text-blue-400 hover:bg-slate-200/60 dark:hover:bg-slate-800"
              >
                <RotateCcw className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => onPermanentDelete(note)}
                title="Delete permanently"
                className="min-w-[34px] min-h-[34px] flex items-center justify-center rounded-lg text-slate-500 hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40"
              >
                <Trash2 className="w-4 h-4" />
              </button>
            </>
          ) : (
            <>
              {hasDueAt && onSnoozeReminder && (
                <button
                  type="button"
                  onClick={() => onSnoozeReminder(note.id, '1h')}
                  title="Snooze reminder 1h"
                  className="min-w-[32px] min-h-[34px] flex items-center justify-center rounded-lg text-slate-400 hover:text-blue-600 dark:hover:text-blue-400 hover:bg-slate-200/60 dark:hover:bg-slate-800"
                >
                  <BellOff className="w-3.5 h-3.5" />
                </button>
              )}
              {hasDueAt && onCompleteRecurring && (
                <button
                  type="button"
                  onClick={() => onCompleteRecurring(note.id)}
                  title={
                    note.recurrence && note.recurrence !== 'none'
                      ? 'Complete & advance recurrence'
                      : 'Mark reminder done'
                  }
                  className="min-w-[32px] min-h-[34px] flex items-center justify-center rounded-lg text-slate-400 hover:text-emerald-600 dark:hover:text-emerald-400 hover:bg-slate-200/60 dark:hover:bg-slate-800"
                >
                  <CheckCircle2 className="w-3.5 h-3.5" />
                </button>
              )}
              {onCopyNote && !isCipherLocked && (
                <button
                  type="button"
                  onClick={handleCopyClick}
                  title="Copy note content"
                  className="min-w-[34px] min-h-[34px] flex items-center justify-center rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-200/60 dark:hover:bg-slate-800"
                >
                  {copied ? (
                    <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                  ) : (
                    <Copy className="w-3.5 h-3.5" />
                  )}
                </button>
              )}
              <button
                type="button"
                disabled={isCipherLocked}
                onClick={() => onToggleLock(note.id)}
                title={note.isLocked ? 'Unlock formatting' : 'Lock exact formatting'}
                className={`min-w-[34px] min-h-[34px] flex items-center justify-center rounded-lg transition-colors disabled:opacity-40 ${
                  note.isLocked
                    ? 'text-amber-600 dark:text-amber-400 hover:bg-amber-100/70 dark:hover:bg-amber-950/50'
                    : 'text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-200/60 dark:hover:bg-slate-800'
                }`}
              >
                {note.isLocked ? <Lock className="w-3.5 h-3.5" /> : <LockOpen className="w-3.5 h-3.5" />}
              </button>
              <button
                type="button"
                onClick={() => onToggleArchive(note.id)}
                title={note.isArchived ? 'Unarchive' : 'Archive'}
                className="min-w-[34px] min-h-[34px] flex items-center justify-center rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-200/60 dark:hover:bg-slate-800"
              >
                {note.isArchived ? (
                  <ArchiveRestore className="w-3.5 h-3.5" />
                ) : (
                  <Archive className="w-3.5 h-3.5" />
                )}
              </button>
              <button
                type="button"
                onClick={() => onMoveToTrash(note.id)}
                title="Move to Trash"
                className="min-w-[34px] min-h-[34px] flex items-center justify-center rounded-lg text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            </>
          )}
        </div>
      </div>
    </article>
  );
};

export const NoteCard = React.memo(NoteCardInner);
