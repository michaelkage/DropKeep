import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { Attachment, Note } from '../types/note';
import { NoteCard } from './NoteCard';

interface VirtualizedNoteGridProps {
  notes: Note[];
  viewMode: 'grid' | 'list';
  isVaultLocked: boolean;
  onDecryptAttachmentBlob?: (attachment: Attachment) => Promise<Blob | undefined>;
  selectionMode: boolean;
  selectedNoteIds: Set<string>;
  onToggleSelect: (noteId: string) => void;
  onOpenNote: (note: Note) => void;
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

const VIRTUALIZATION_THRESHOLD = 40;
const OVERSCAN_ROWS = 2;

function computeColumnCount(width: number, viewMode: 'grid' | 'list'): number {
  if (viewMode === 'list') return 1;
  if (width >= 1200) return 4;
  if (width >= 900) return 3;
  if (width >= 560) return 2;
  return 1;
}

export const VirtualizedNoteGrid: React.FC<VirtualizedNoteGridProps> = ({
  notes,
  viewMode,
  isVaultLocked,
  onDecryptAttachmentBlob,
  selectionMode,
  selectedNoteIds,
  onToggleSelect,
  onOpenNote,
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
  const containerRef = useRef<HTMLDivElement>(null);
  const [cols, setCols] = useState(() => (viewMode === 'list' ? 1 : 3));
  const [scrollWindow, setScrollWindow] = useState({ startRow: 0, endRow: 12 });

  const shouldVirtualize = notes.length > VIRTUALIZATION_THRESHOLD;
  const estRowHeight = viewMode === 'list' ? 148 : 280;
  const rowGap = viewMode === 'list' ? 10 : 16;
  const rowStride = estRowHeight + rowGap;

  const totalRows = Math.ceil(notes.length / Math.max(1, cols));

  useEffect(() => {
    if (!shouldVirtualize) return;
    const el = containerRef.current;
    if (!el) return;

    const updateCols = () => {
      const nextCols = computeColumnCount(el.clientWidth || window.innerWidth, viewMode);
      setCols((prev) => (prev === nextCols ? prev : nextCols));
    };

    updateCols();

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(updateCols);
      ro.observe(el);
    } else {
      window.addEventListener('resize', updateCols);
    }

    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', updateCols);
    };
  }, [shouldVirtualize, viewMode]);

  useEffect(() => {
    if (!shouldVirtualize) return;
    let rafId: number | null = null;

    const computeVisible = () => {
      rafId = null;
      const el = containerRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const viewportHeight = window.innerHeight || 800;
      const scrolledIntoContainer = Math.max(0, -rect.top);
      const visibleBottom = Math.max(0, viewportHeight - rect.top);

      const rawStart = Math.floor(scrolledIntoContainer / rowStride);
      const rawEnd = Math.ceil(visibleBottom / rowStride);

      const startRow = Math.max(0, rawStart - OVERSCAN_ROWS);
      const endRow = Math.min(totalRows, Math.max(startRow + 4, rawEnd + OVERSCAN_ROWS));

      setScrollWindow((prev) =>
        prev.startRow === startRow && prev.endRow === endRow
          ? prev
          : { startRow, endRow }
      );
    };

    const schedule = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(computeVisible);
    };

    computeVisible();
    window.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule, { passive: true });

    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      window.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
    };
  }, [shouldVirtualize, rowStride, totalRows]);

  const visibleNotes = useMemo(() => {
    if (!shouldVirtualize) return notes;
    const startIdx = scrollWindow.startRow * cols;
    const endIdx = Math.min(notes.length, scrollWindow.endRow * cols);
    return notes.slice(startIdx, endIdx);
  }, [notes, shouldVirtualize, scrollWindow, cols]);

  const topSpacerHeight = shouldVirtualize ? scrollWindow.startRow * rowStride : 0;
  const remainingRows = shouldVirtualize
    ? Math.max(0, totalRows - scrollWindow.endRow)
    : 0;
  const bottomSpacerHeight = remainingRows * rowStride;

  const gridClass =
    viewMode === 'list'
      ? 'flex flex-col gap-2.5 max-w-4xl'
      : 'grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4 items-start';

  const renderCard = (note: Note) => (
    <NoteCard
      key={note.id}
      note={note}
      viewMode={viewMode}
      isVaultLocked={isVaultLocked}
      onDecryptAttachmentBlob={onDecryptAttachmentBlob}
      selectionMode={selectionMode}
      selected={selectedNoteIds.has(note.id)}
      onToggleSelect={onToggleSelect}
      onOpen={onOpenNote}
      onTogglePin={onTogglePin}
      onToggleLock={onToggleLock}
      onToggleArchive={onToggleArchive}
      onMoveToTrash={onMoveToTrash}
      onRestoreFromTrash={onRestoreFromTrash}
      onPermanentDelete={onPermanentDelete}
      onToggleCheckbox={onToggleCheckbox}
      onSelectFolder={onSelectFolder}
      onSelectTag={onSelectTag}
      onCopyNote={onCopyNote}
      highlightTerms={highlightTerms}
      onSnoozeReminder={onSnoozeReminder}
      onCompleteRecurring={onCompleteRecurring}
      trashRetentionDays={trashRetentionDays}
    />
  );

  if (!shouldVirtualize) {
    return <div className={gridClass}>{notes.map(renderCard)}</div>;
  }

  return (
    <div ref={containerRef} data-virtualized="true">
      {topSpacerHeight > 0 && <div style={{ height: `${topSpacerHeight}px` }} aria-hidden="true" />}
      <div className={gridClass}>{visibleNotes.map(renderCard)}</div>
      {bottomSpacerHeight > 0 && (
        <div style={{ height: `${bottomSpacerHeight}px` }} aria-hidden="true" />
      )}
    </div>
  );
};
