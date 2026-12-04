import { useEffect } from 'react';
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';

interface UseKeyboardShortcutsParams {
  paletteOpen: boolean;
  setPaletteOpen: Dispatch<SetStateAction<boolean>>;
  confirmOpen: boolean;
  closeConfirm: () => void;
  editingNoteId: string | null;
  setEditingNoteId: Dispatch<SetStateAction<string | null>>;
  organizeOpen: boolean;
  setOrganizeOpen: Dispatch<SetStateAction<boolean>>;
  autoCleanOpen: boolean;
  setAutoCleanOpen: Dispatch<SetStateAction<boolean>>;
  importModalOpen: boolean;
  setImportModalOpen: Dispatch<SetStateAction<boolean>>;
  settingsOpen: boolean;
  setSettingsOpen: Dispatch<SetStateAction<boolean>>;
  graphOpen?: boolean;
  setGraphOpen?: Dispatch<SetStateAction<boolean>>;
  selectedCount: number;
  clearSelection: () => void;
  searchQuery: string;
  setSearchQuery: Dispatch<SetStateAction<string>>;
  searchInputRef: MutableRefObject<HTMLInputElement | null>;
  onFocusCapture: () => void;
  onOpenReminderNote?: (noteId: string) => void;
  onUndo?: () => void;
  onRedo?: () => void;
}

export function useKeyboardShortcuts({
  paletteOpen,
  setPaletteOpen,
  confirmOpen,
  closeConfirm,
  editingNoteId,
  setEditingNoteId,
  organizeOpen,
  setOrganizeOpen,
  autoCleanOpen,
  setAutoCleanOpen,
  importModalOpen,
  setImportModalOpen,
  settingsOpen,
  setSettingsOpen,
  graphOpen = false,
  setGraphOpen,
  selectedCount,
  clearSelection,
  searchQuery,
  setSearchQuery,
  searchInputRef,
  onFocusCapture,
  onOpenReminderNote,
  onUndo,
  onRedo,
}: UseKeyboardShortcutsParams) {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen((p) => !p);
        return;
      }

      const target = e.target as HTMLElement | null;
      const isEditable =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);

      if ((e.metaKey || e.ctrlKey) && !e.altKey && !isEditable && !editingNoteId) {
        const key = e.key.toLowerCase();
        if (key === 'z' && e.shiftKey && onRedo) {
          e.preventDefault();
          onRedo();
          return;
        }
        if (key === 'y' && !e.shiftKey && onRedo) {
          e.preventDefault();
          onRedo();
          return;
        }
        if (key === 'z' && !e.shiftKey && onUndo) {
          e.preventDefault();
          onUndo();
          return;
        }
      }

      if (e.key === 'Escape') {
        if (paletteOpen) {
          setPaletteOpen(false);
        } else if (confirmOpen) {
          closeConfirm();
        } else if (editingNoteId) {
          setEditingNoteId(null);
        } else if (graphOpen && setGraphOpen) {
          setGraphOpen(false);
        } else if (autoCleanOpen) {
          setAutoCleanOpen(false);
        } else if (organizeOpen) {
          setOrganizeOpen(false);
        } else if (importModalOpen) {
          setImportModalOpen(false);
        } else if (settingsOpen) {
          setSettingsOpen(false);
        } else if (selectedCount > 0) {
          clearSelection();
        } else if (searchQuery) {
          setSearchQuery('');
        }
        return;
      }

      if (isEditable || e.metaKey || e.ctrlKey || e.altKey) return;

      if (e.key === '/') {
        e.preventDefault();
        searchInputRef.current?.focus();
      } else if (e.key.toLowerCase() === 'c') {
        e.preventDefault();
        onFocusCapture();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    paletteOpen,
    setPaletteOpen,
    confirmOpen,
    closeConfirm,
    editingNoteId,
    setEditingNoteId,
    graphOpen,
    setGraphOpen,
    autoCleanOpen,
    setAutoCleanOpen,
    organizeOpen,
    setOrganizeOpen,
    importModalOpen,
    setImportModalOpen,
    settingsOpen,
    setSettingsOpen,
    selectedCount,
    clearSelection,
    searchQuery,
    setSearchQuery,
    searchInputRef,
    onFocusCapture,
    onUndo,
    onRedo,
  ]);

  // Electron global shortcut & notification deep-link IPC listeners
  useEffect(() => {
    const unsubCapture = window.electronAPI?.onQuickCaptureFocus(() => {
      onFocusCapture();
    });
    const unsubReminder = window.electronAPI?.onOpenReminderNote((noteId) => {
      onOpenReminderNote?.(noteId);
    });
    const onSwMessage = (event: MessageEvent) => {
      if (event.data?.type === 'DROPKEEP_OPEN_REMINDER' && typeof event.data.noteId === 'string') {
        onOpenReminderNote?.(event.data.noteId);
      }
    };
    navigator.serviceWorker?.addEventListener('message', onSwMessage);

    return () => {
      unsubCapture?.();
      unsubReminder?.();
      navigator.serviceWorker?.removeEventListener('message', onSwMessage);
    };
  }, [onFocusCapture, onOpenReminderNote]);
}
