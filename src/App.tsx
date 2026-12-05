import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  Bookmark,
  CalendarClock,
  CheckSquare,
  ChevronRight,
  Cloud,
  CloudOff,
  Command,
  Folder as FolderIcon,
  FolderPlus,
  GitMerge,
  LayoutGrid,
  List as ListIcon,
  Lock,
  Menu,
  MinusCircle,
  Moon,
  Redo2,
  RefreshCw,
  Search,
  Settings as SettingsIcon,
  Sparkles,
  Sun,
  Tag,
  Trash2,
  Undo2,
  Wand2,
  X,
} from 'lucide-react';
import type {
  Attachment,
  AutoCleanResolution,
  FolderItem,
  Note,
  NoteRecurrence,
  NoteVersion,
  SavedSmartView,
  SmartOrganizePlan,
  SyncOutboxItem,
} from './types/note';
import {
  cleanupStorageOrphansAndTombstones,
  consumePendingShareTarget,
  deleteAttachmentBlob,
  deleteNotePartitions,
  getAttachmentBlob,
  loadNoteHistory,
  saveAttachmentBlob,
} from './lib/storage';
import {
  decryptVaultBlob,
  encryptVaultBlob,
  encryptVaultText,
} from './lib/cryptoVault';
import {
  formatAiErrorForUser,
  generateEmbedding,
  planSmartOrganization,
} from './lib/ai';
import {
  ensureFolderHierarchy,
  getAncestorPaths,
  getChecklistStats,
  getFolderLeafName,
  getParentFolder,
  isFolderOrDescendant,
  normalizeFolderPath,
  renameFolderHierarchy,
  type NoteSortMode,
  type NoteTypeFilter,
} from './lib/folders';
import { importNotesFromAnyApp, type ImportSourceFormat } from './lib/noteImporters';
import { buildStandaloneHtmlWorkspace, exportWorkspaceZipArchive } from './lib/workspaceExporter';
import { parseSearchQuery, searchNotesHybrid } from './lib/searchEngine';
import { useWorkspaceStore } from './hooks/useWorkspaceStore';
import { ENCRYPTED_PLACEHOLDER, useSacredVault } from './hooks/useSacredVault';
import { useDriveSync } from './hooks/useDriveSync';
import { useAiPipeline } from './hooks/useAiPipeline';
import { useKeyboardShortcuts } from './hooks/useKeyboardShortcuts';
import { useReminders } from './hooks/useReminders';
import { QuickCaptureBar } from './components/QuickCaptureBar';
import { VirtualizedNoteGrid } from './components/VirtualizedNoteGrid';
import { NoteEditorModal } from './components/NoteEditorModal';
import { SmartOrganizeModal } from './components/SmartOrganizeModal';
import { AutoCleanModal } from './components/AutoCleanModal';
import { SettingsModal } from './components/SettingsModal';
import { ImportModal } from './components/ImportModal';
import { KnowledgeGraphModal } from './components/KnowledgeGraphModal';
import { Sidebar, type SidebarFilter } from './components/Sidebar';
import { CommandPalette } from './components/CommandPalette';
import { ConfirmModal } from './components/ConfirmModal';
import { PWAInstallButton } from './components/PWAInstallButton';
import { OfflineIndicator } from './components/OfflineIndicator';
import { duplicateNote } from './lib/advancedWorkspace';
import { AgendaView } from './components/AgendaView';

function makeVersion(note: Note, reason: NoteVersion['reason']): NoteVersion {
  return {
    id: `ver-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    title: note.title,
    content: note.content,
    timestamp: Date.now(),
    reason,
  };
}

export default function App() {
  const isQuickCaptureWindow = useMemo(
    () =>
      typeof window !== 'undefined' &&
      new URLSearchParams(window.location.search).get('mode') === 'quick-capture',
    []
  );

  const {
    notes,
    setNotes,
    folders,
    setFolders,
    settings,
    setSettings,
    purgedIds,
    setPurgedIds,
    syncOutbox,
    setSyncOutbox,
    syncConflicts,
    setSyncConflicts,
    offlineAiQueue,
    setOfflineAiQueue,
    quarantinedRecords,
    appendQuarantinedRecords,
    clearQuarantinedRecords,
    hydrateNoteHistory,
    enqueueOfflineAiTask,
    hydrated,
    notesRef,
    foldersRef,
    settingsRef,
    purgedRef,
    outboxRef,
    offlineAiQueueRef,
  } = useWorkspaceStore();

  const [sidebarOpenMobile, setSidebarOpenMobile] = useState(false);
  const [sidebarCollapsedDesktop, setSidebarCollapsedDesktop] = useState(false);
  const [filter, setFilter] = useState<SidebarFilter>({ type: 'all' });
  const [typeFilter, setTypeFilter] = useState<NoteTypeFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [showSearchFilters, setShowSearchFilters] = useState(false);
  const [searchEmbeddingState, setSearchEmbeddingState] = useState<{
    query: string;
    vector: number[];
  } | null>(null);

  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [graphOpen, setGraphOpen] = useState(false);

  // Saved Views UI state
  const [saveViewOpen, setSaveViewOpen] = useState(false);
  const [saveViewName, setSaveViewName] = useState('');

  // Multi-step Undo/Redo stack (max 25 snapshots)
  const undoStackRef = useRef<Array<{ notes: Note[]; folders: FolderItem[]; label: string }>>([]);
  const redoStackRef = useRef<Array<{ notes: Note[]; folders: FolderItem[]; label: string }>>([]);
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);

  const pushUndoSnapshot = useCallback((label: string) => {
    undoStackRef.current = [
      ...undoStackRef.current.slice(-24),
      {
        notes: notesRef.current.map((n) => ({ ...n })),
        folders: foldersRef.current.map((f) => ({ ...f })),
        label,
      },
    ];
    redoStackRef.current = [];
    setCanUndo(true);
    setCanRedo(false);
  }, [foldersRef, notesRef]);

  // Multi-select batch actions state
  const [selectedNoteIds, setSelectedNoteIds] = useState<Set<string>>(new Set());
  const [batchFolderTarget, setBatchFolderTarget] = useState('Inbox');
  const [batchTagInput, setBatchTagInput] = useState('');

  // Smart Organize & Batch Auto-Clean state
  const [organizeOpen, setOrganizeOpen] = useState(false);
  const [organizeLoading, setOrganizeLoading] = useState(false);
  const [organizePlan, setOrganizePlan] = useState<SmartOrganizePlan | null>(null);
  const [organizeError, setOrganizeError] = useState<string | null>(null);
  const [autoCleanOpen, setAutoCleanOpen] = useState(false);
  const [autoCleanSelectedIds, setAutoCleanSelectedIds] = useState<string[] | undefined>(undefined);

  // Import state
  const [importModalOpen, setImportModalOpen] = useState(false);
  const [importingNotes, setImportingNotes] = useState(false);

  // Focus signals & search ref
  const [captureFocusSignal, setCaptureFocusSignal] = useState(0);
  const searchInputRef = useRef<HTMLInputElement>(null);

  // Share Target & Electron protocol prefill handoff state
  const [sharedDraft, setSharedDraft] = useState<{
    title: string;
    content: string;
    files: File[];
    token: number;
  } | null>(null);

  // Confirm Dialog state
  const [confirmState, setConfirmState] = useState<{
    title: string;
    description: string;
    confirmLabel: string;
    onConfirm: () => void;
  } | null>(null);

  const [toast, setToast] = useState<{
    message: string;
    tone: 'info' | 'error';
    actionLabel?: string;
    onAction?: () => void;
  } | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const notify = useCallback(
    (
      message: string,
      tone: 'info' | 'error' = 'info',
      action?: { label: string; onClick: () => void }
    ) => {
      setToast({
        message,
        tone,
        actionLabel: action?.label,
        onAction: action?.onClick,
      });
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = window.setTimeout(() => setToast(null), action ? 6500 : 4000);
    },
    []
  );

  const handleUndo = useCallback(() => {
    const snap = undoStackRef.current.pop();
    if (!snap) return;
    redoStackRef.current = [
      ...redoStackRef.current.slice(-24),
      {
        notes: notesRef.current.map((n) => ({ ...n })),
        folders: foldersRef.current.map((f) => ({ ...f })),
        label: snap.label,
      },
    ];
    setNotes(snap.notes);
    setFolders(snap.folders);
    setCanUndo(undoStackRef.current.length > 0);
    setCanRedo(true);
    notify(`Undid: ${snap.label}`);
  }, [foldersRef, notesRef, notify, setFolders, setNotes]);

  const handleRedo = useCallback(() => {
    const snap = redoStackRef.current.pop();
    if (!snap) return;
    undoStackRef.current = [
      ...undoStackRef.current.slice(-24),
      {
        notes: notesRef.current.map((n) => ({ ...n })),
        folders: foldersRef.current.map((f) => ({ ...f })),
        label: snap.label,
      },
    ];
    setNotes(snap.notes);
    setFolders(snap.folders);
    setCanUndo(true);
    setCanRedo(redoStackRef.current.length > 0);
    notify(`Redid: ${snap.label}`);
  }, [foldersRef, notesRef, notify, setFolders, setNotes]);

  // M1 + M5 + M14: Sacred Vault Hook
  const {
    vaultPassphrase,
    vaultPassRef,
    decryptedContents,
    setDecryptedContents,
    isVaultConfigured,
    isVaultLocked,
    resolvedNotes,
    encryptNoteAttachments,
    handleSetupVault,
    handleUnlockVault,
    handleRotateVaultPassphrase,
    handleUnlockWithRecovery,
    handleGenerateRecoveryKit,
    handleLockVault,
    handleDisableVault,
    decryptAttachmentForPreview,
  } = useSacredVault({
    notes,
    notesRef,
    setNotes,
    settings,
    setSettings,
    notify,
  });

  // M1 + M6 + M7 + M8: Google Drive Sync & CLI Bridge Hook
  const {
    googleUser,
    driveToken,
    syncing,
    syncProgress,
    runDriveSync,
    flushOutboxNow,
    handleSignInGoogle,
    handleSignOutGoogle,
    handleResolveConflict,
    handlePushBridge,
    handlePullBridge,
  } = useDriveSync({
    hydrated,
    notes,
    folders,
    notesRef,
    foldersRef,
    settingsRef,
    purgedRef,
    outboxRef,
    vaultPassRef,
    setNotes,
    setFolders,
    setSettings,
    setPurgedIds,
    setSyncOutbox,
    setSyncConflicts,
    setDecryptedContents,
    onQuarantineRecords: (items) => {
      void appendQuarantinedRecords(items);
    },
    onRequestConfirm: setConfirmState,
    notify,
  });

  // M1 + M7 + M9: Offline AI Queue, OCR, Voice Transcription, Embedding & Inbox Sort Hook
  const {
    autoSortingInbox,
    backfillProgress,
    indexNoteEmbeddingAsync,
    extractAttachmentOcrAsync,
    transcribeAudioAttachmentAsync,
    autoClassifyNoteAsync,
    handleAutoSortInbox,
    startBackfill,
  } = useAiPipeline({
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
  });

  // M1 + M10 + M11: Due Reminders, Snooze, Recurrence & Native/Web Notification Hook
  const { ensureNotificationPermission, snoozeNoteReminder, completeRecurringReminder } =
    useReminders({
      hydrated,
      notes,
      notesRef,
      setNotes,
      onOpenNote: (id) => setEditingNoteId(id),
      notify,
    });

  // M10: Auto-purge expired trashed notes on hydration or retention setting change
  const lastRetentionCheckRef = useRef<string>('');
  useEffect(() => {
    if (!hydrated) return;
    const days = settings.trashRetentionDays ?? 7;
    if (!days || days <= 0) return;
    const checkKey = `${days}`;
    if (lastRetentionCheckRef.current === checkKey && notesRef.current.every((n) => !n.deletedAt || n.deletedAt + days * 86_400_000 >= Date.now())) {
      return;
    }
    const now = Date.now();
    const cutoff = now - days * 86_400_000;
    const expired = notesRef.current.filter((n) => typeof n.deletedAt === 'number' && n.deletedAt < cutoff);
    lastRetentionCheckRef.current = checkKey;
    if (expired.length === 0) return;

    const expiredIds = new Set(expired.map((n) => n.id));
    void (async () => {
      const nextPurged: Record<string, number> = {};
      const outboxAdditions: SyncOutboxItem[] = [];
      for (const n of expired) {
        nextPurged[n.id] = now;
        for (const att of n.attachments || []) {
          if (att.localBlobKey) await deleteAttachmentBlob(att.localBlobKey);
          if (att.driveFileId) {
            outboxAdditions.push({
              id: `outbox-${now}-${Math.random().toString(36).slice(2, 6)}`,
              type: 'delete-drive-file',
              driveFileId: att.driveFileId,
              attempts: 0,
              nextRetryAt: now,
              createdAt: now,
            });
          }
        }
        await deleteNotePartitions(n.id);
      }
      setPurgedIds((prev) => ({ ...prev, ...nextPurged }));
      if (outboxAdditions.length > 0) {
        setSyncOutbox((prev) => [...prev, ...outboxAdditions]);
      }
      setNotes((prev) => prev.filter((n) => !expiredIds.has(n.id)));
      notify(`Auto-purged ${expired.length} expired ${expired.length === 1 ? 'note' : 'notes'} from Trash.`);
    })();
  }, [hydrated, settings.trashRetentionDays, notesRef, setNotes, setPurgedIds, setSyncOutbox, notify]);

  // M1 + M3 + M12: Keyboard Shortcuts & IPC Deep-Links
  useKeyboardShortcuts({
    paletteOpen,
    setPaletteOpen,
    confirmOpen: Boolean(confirmState),
    closeConfirm: () => setConfirmState(null),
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
    graphOpen,
    setGraphOpen,
    selectedCount: selectedNoteIds.size,
    clearSelection: () => setSelectedNoteIds(new Set()),
    searchQuery,
    setSearchQuery,
    searchInputRef,
    onFocusCapture: () => setCaptureFocusSignal((n) => n + 1),
    onOpenReminderNote: (noteId) => setEditingNoteId(noteId),
    onUndo: handleUndo,
    onRedo: handleRedo,
  });

  // M3: Listen for dropkeep:// protocol capture prefill payloads in Electron
  useEffect(() => {
    const unsub = window.electronAPI?.onQuickCaptureFocus((prefill) => {
      if (prefill && (prefill.title || prefill.text)) {
        setSharedDraft({
          title: prefill.title || '',
          content: prefill.text || '',
          files: [],
          token: Date.now(),
        });
      }
      setCaptureFocusSignal((n) => n + 1);
    });
    return () => unsub?.();
  }, []);

  // Web Share Target handoff
  const checkShareTarget = useCallback(async () => {
    const payload = await consumePendingShareTarget();
    if (!payload) return;
    const combinedText = [payload.text, payload.url]
      .filter((s) => s && s.trim().length > 0)
      .join('\n');
    const files = (payload.files || []).map(
      (f) => new File([f.data], f.name, { type: f.type })
    );
    setSharedDraft({
      title: payload.title || '',
      content: combinedText,
      files,
      token: Date.now(),
    });
    if (window.location.search.includes('shared=1')) {
      const url = new URL(window.location.href);
      url.searchParams.delete('shared');
      window.history.replaceState({}, '', url.pathname + url.search);
    }
    notify('Shared content loaded into Quick Capture.');
  }, [notify]);

  useEffect(() => {
    void checkShareTarget();
    const onFocus = () => {
      void checkShareTarget();
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [checkShareTarget]);

  // Browser bookmarklet capture handoff
  useEffect(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.get('capture') !== '1') return;

    const title = (url.searchParams.get('captureTitle') || '').slice(0, 500);
    const selectedText = (url.searchParams.get('captureText') || '').slice(0, 20_000);
    const rawPageUrl = (url.searchParams.get('captureUrl') || '').slice(0, 4_000);
    let safePageUrl = '';
    try {
      const parsedPageUrl = new URL(rawPageUrl);
      if (parsedPageUrl.protocol === 'http:' || parsedPageUrl.protocol === 'https:') {
        safePageUrl = parsedPageUrl.toString();
      }
    } catch {
      // Ignore invalid page URLs; selected text can still be captured.
    }
    const content = [selectedText.trim(), safePageUrl].filter(Boolean).join('\n\n');
    if (title || content) {
      setSharedDraft({ title, content, files: [], token: Date.now() });
      notify('Page capture loaded. Review it in Quick Capture before saving.');
    }

    ['capture', 'captureTitle', 'captureText', 'captureUrl'].forEach((key) => url.searchParams.delete(key));
    window.history.replaceState({}, '', url.pathname + url.search + url.hash);
  }, [notify]);

  // Create Note (M5 encrypted attachments + M9 audio transcription + M10 recurrence + M3 auto-close quick capture)
  const handleCreateNote = async (params: {
    title: string;
    content: string;
    folder: string;
    autoSort: boolean;
    isPinned: boolean;
    isLocked: boolean;
    dueAt?: number | null;
    recurrence?: NoteRecurrence;
    files: File[];
  }) => {
    const now = Date.now();
    const noteId = `note-${now}-${Math.random().toString(36).slice(2, 8)}`;
    const initialFolder = normalizeFolderPath(params.folder || 'Inbox');
    const shouldEncrypt = Boolean(params.isLocked && vaultPassphrase && settings.vaultSalt);

    const attachments: Attachment[] = [];
    const blobPairs: Array<{ att: Attachment; file: File }> = [];
    for (const file of params.files) {
      const attId = `att-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const blobKey = `local-${attId}`;
      const blobToStore =
        shouldEncrypt && vaultPassphrase
          ? await encryptVaultBlob(file, vaultPassphrase, settings.vaultSalt)
          : file;
      await saveAttachmentBlob(blobKey, blobToStore);
      const att: Attachment = {
        id: attId,
        name: file.name,
        mimeType: file.type || 'application/octet-stream',
        size: file.size,
        localBlobKey: blobKey,
        isEncrypted: shouldEncrypt,
        createdAt: now,
      };
      attachments.push(att);
      blobPairs.push({ att, file });
    }

    let storedContent = params.content;
    let encryptedPayload: Note['encryptedPayload'];

    if (shouldEncrypt && vaultPassphrase) {
      encryptedPayload = await encryptVaultText(
        params.content,
        vaultPassphrase,
        settings.vaultSalt
      );
      storedContent = ENCRYPTED_PLACEHOLDER;
      setDecryptedContents((prev) => ({ ...prev, [noteId]: params.content }));
    }

    if (params.dueAt) {
      void ensureNotificationPermission();
    }

    const newNote: Note = {
      id: noteId,
      title: params.title,
      content: storedContent,
      folder: initialFolder,
      tags: [],
      color: 'default',
      isPinned: params.isPinned,
      isArchived: false,
      isLocked: params.isLocked,
      isEncrypted: shouldEncrypt,
      encryptedPayload,
      dueAt: params.dueAt ?? null,
      recurrence: params.recurrence || 'none',
      attachments,
      relatedNoteIds: [],
      history: [],
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };

    setFolders((prev) => ensureFolderHierarchy([initialFolder], prev));
    setNotes((prev) => [newNote, ...prev]);

    if (!shouldEncrypt && params.autoSort && (params.title.trim() || params.content.trim())) {
      notify(params.isLocked ? 'Sacred note saved · auto-sorting folder...' : 'Note saved · auto-sorting folder...');
      void autoClassifyNoteAsync(noteId, newNote.title, params.content, []);
    } else {
      notify(
        shouldEncrypt
          ? 'Sacred note & attachments encrypted.'
          : params.isLocked
          ? 'Sacred note saved (text locked).'
          : 'Note saved.'
      );
    }

    if (!shouldEncrypt) {
      void indexNoteEmbeddingAsync(noteId, newNote.title, params.content);
      for (const pair of blobPairs) {
        if (pair.att.mimeType.startsWith('audio/')) {
          void transcribeAudioAttachmentAsync(noteId, pair.att, pair.file);
        } else {
          void extractAttachmentOcrAsync(noteId, pair.att, pair.file);
        }
      }
    }

    if (isQuickCaptureWindow && window.electronAPI?.isElectron) {
      window.setTimeout(() => {
        window.electronAPI?.closeQuickCapture();
      }, 550);
    }
  };

  // Merge Quick Capture draft into an existing note
  const handleMergeIntoNote = async (
    targetNoteId: string,
    payload: { title: string; content: string; files: File[] }
  ) => {
    const existingTarget = notesRef.current.find((n) => n.id === targetNoteId);
    if (existingTarget?.isEncrypted && !vaultPassphrase) {
      notify('Unlock your Sacred Vault before merging into an encrypted note.', 'error');
      return;
    }

    const now = Date.now();
    const shouldEncryptAtt = Boolean(
      existingTarget?.isLocked && vaultPassphrase && settings.vaultSalt
    );
    const addedAttachments: Attachment[] = [];
    const blobPairs: Array<{ att: Attachment; file: File }> = [];
    for (const file of payload.files) {
      const attId = `att-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const blobKey = `local-${attId}`;
      const blobToStore =
        shouldEncryptAtt && vaultPassphrase
          ? await encryptVaultBlob(file, vaultPassphrase, settings.vaultSalt)
          : file;
      await saveAttachmentBlob(blobKey, blobToStore);
      const att: Attachment = {
        id: attId,
        name: file.name,
        mimeType: file.type || 'application/octet-stream',
        size: file.size,
        localBlobKey: blobKey,
        isEncrypted: shouldEncryptAtt,
        createdAt: now,
      };
      addedAttachments.push(att);
      blobPairs.push({ att, file });
    }

    const currentPlain =
      (existingTarget?.isEncrypted ? decryptedContents[targetNoteId] : existingTarget?.content) || '';
    const addition = [payload.title, payload.content].filter(Boolean).join('\n');
    const nextPlain =
      currentPlain && addition
        ? `${currentPlain.trimEnd()}\n\n${addition}`
        : currentPlain || addition;
    const updatedTitle = existingTarget?.title || payload.title;

    let encryptedPayload = existingTarget?.encryptedPayload;
    let storedContent = nextPlain;
    if (existingTarget?.isEncrypted && vaultPassphrase && settings.vaultSalt) {
      encryptedPayload = await encryptVaultText(nextPlain, vaultPassphrase, settings.vaultSalt);
      storedContent = ENCRYPTED_PLACEHOLDER;
      setDecryptedContents((prev) => ({ ...prev, [targetNoteId]: nextPlain }));
    }

    pushUndoSnapshot('Merge into note');
    setNotes((prev) =>
      prev.map((n) => {
        if (n.id !== targetNoteId) return n;
        const snapshot = makeVersion({ ...n, content: currentPlain }, 'merge');
        return {
          ...n,
          title: updatedTitle,
          content: storedContent,
          encryptedPayload,
          attachments: [...(n.attachments || []), ...addedAttachments],
          history: [snapshot, ...(n.history || [])].slice(0, 40),
          updatedAt: now,
        };
      })
    );

    notify('Merged into existing note (original saved in History).', 'info', {
      label: 'Undo',
      onClick: handleUndo,
    });
    if (!existingTarget?.isEncrypted) {
      void indexNoteEmbeddingAsync(targetNoteId, updatedTitle, nextPlain);
      for (const pair of blobPairs) {
        if (pair.att.mimeType.startsWith('audio/')) {
          void transcribeAudioAttachmentAsync(targetNoteId, pair.att, pair.file);
        } else {
          void extractAttachmentOcrAsync(targetNoteId, pair.att, pair.file);
        }
      }
    }

    if (isQuickCaptureWindow && window.electronAPI?.isElectron) {
      window.setTimeout(() => {
        window.electronAPI?.closeQuickCapture();
      }, 550);
    }
  };

  const handleSaveNote = async (
    noteId: string,
    updates: Partial<Note>,
    historyReason?: NoteVersion['reason']
  ) => {
    const existing = notesRef.current.find((n) => n.id === noteId);
    if (!existing) return;

    const now = Date.now();
    const currentPlain = existing.isEncrypted
      ? (decryptedContents[noteId] ?? '')
      : existing.content;
    const nextPlain = updates.content !== undefined ? updates.content : currentPlain;
    const nextTitle = updates.title !== undefined ? updates.title : existing.title;
    const nextLocked = updates.isLocked !== undefined ? updates.isLocked : existing.isLocked;
    const sanitizedFolder =
      updates.folder !== undefined ? normalizeFolderPath(updates.folder) : existing.folder;

    let workingAttachments = updates.attachments ?? existing.attachments ?? [];

    // Enqueue Drive deletion if any synced attachments were removed
    if (updates.attachments) {
      const nextAttIds = new Set(updates.attachments.map((a) => a.id));
      const removedAtts = (existing.attachments || []).filter((a) => !nextAttIds.has(a.id));
      for (const rAtt of removedAtts) {
        if (rAtt.localBlobKey) void deleteAttachmentBlob(rAtt.localBlobKey);
        if (rAtt.driveFileId) {
          setSyncOutbox((prev) => [
            ...prev,
            {
              id: `outbox-${now}-${Math.random().toString(36).slice(2, 6)}`,
              type: 'delete-drive-file',
              driveFileId: rAtt.driveFileId,
              attempts: 0,
              nextRetryAt: now,
              createdAt: now,
            },
          ]);
        }
      }
    }

    const titleChanged = nextTitle !== existing.title;
    const contentChanged = nextPlain !== currentPlain;
    const nextHistory =
      historyReason && (titleChanged || contentChanged)
        ? [makeVersion({ ...existing, content: currentPlain }, historyReason), ...(existing.history || [])].slice(0, 40)
        : existing.history || [];

    // Re-encrypt note body & attachments if Vault is active & note isLocked
    let isEncrypted = Boolean(existing.isEncrypted);
    let encryptedPayload = existing.encryptedPayload;
    let storedContent = nextPlain;

    if (nextLocked && vaultPassphrase && settings.vaultSalt) {
      isEncrypted = true;
      encryptedPayload = await encryptVaultText(nextPlain, vaultPassphrase, settings.vaultSalt);
      storedContent = ENCRYPTED_PLACEHOLDER;
      setDecryptedContents((prev) => ({ ...prev, [noteId]: nextPlain }));
      if (workingAttachments.some((a) => !a.isEncrypted)) {
        workingAttachments = await encryptNoteAttachments(
          workingAttachments,
          vaultPassphrase,
          settings.vaultSalt
        );
      }
    } else if (!nextLocked && existing.isEncrypted) {
      isEncrypted = false;
      encryptedPayload = undefined;
      storedContent = nextPlain;
      if (vaultPassphrase && workingAttachments.some((a) => a.isEncrypted)) {
        workingAttachments = await Promise.all(
          workingAttachments.map(async (att) => {
            if (!att.isEncrypted || !att.localBlobKey) return { ...att, isEncrypted: false };
            const rawBlob = await getAttachmentBlob(att.localBlobKey);
            if (!rawBlob) return { ...att, isEncrypted: false };
            try {
              const plainBlob = await decryptVaultBlob(rawBlob, vaultPassphrase, att.mimeType);
              await saveAttachmentBlob(att.localBlobKey, plainBlob);
              return { ...att, isEncrypted: false };
            } catch {
              return att;
            }
          })
        );
      }
    }

    setNotes((prev) =>
      prev.map((n) =>
        n.id === noteId
          ? {
              ...n,
              ...updates,
              title: nextTitle,
              content: storedContent,
              folder: sanitizedFolder,
              attachments: workingAttachments,
              isLocked: nextLocked,
              isEncrypted,
              encryptedPayload,
              history: nextHistory,
              updatedAt: now,
            }
          : n
      )
    );

    if (updates.folder) {
      setFolders((prev) => ensureFolderHierarchy([sanitizedFolder], prev));
    }

    if ((titleChanged || contentChanged) && !isEncrypted) {
      void indexNoteEmbeddingAsync(noteId, nextTitle, nextPlain);
    }
  };

  const handleAttachFilesToNote = async (noteId: string, fileList: FileList | File[]) => {
    const existing = notesRef.current.find((n) => n.id === noteId);
    if (!existing) return;
    const shouldEncrypt = Boolean(existing.isLocked && vaultPassphrase && settings.vaultSalt);
    if (existing.isEncrypted && !vaultPassphrase) {
      notify('Unlock Sacred Vault before attaching files to an encrypted note.', 'error');
      return;
    }

    const added: Attachment[] = [];
    const blobPairs: Array<{ att: Attachment; file: File }> = [];
    for (const file of Array.from(fileList)) {
      const attId = `att-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const blobKey = `local-${attId}`;
      const blobToStore =
        shouldEncrypt && vaultPassphrase
          ? await encryptVaultBlob(file, vaultPassphrase, settings.vaultSalt)
          : file;
      await saveAttachmentBlob(blobKey, blobToStore);
      const att: Attachment = {
        id: attId,
        name: file.name,
        mimeType: file.type || 'application/octet-stream',
        size: file.size,
        localBlobKey: blobKey,
        isEncrypted: shouldEncrypt,
        createdAt: Date.now(),
      };
      added.push(att);
      blobPairs.push({ att, file });
    }
    const nextAtts = [...(existing.attachments || []), ...added];
    await handleSaveNote(noteId, { attachments: nextAtts });
    if (!existing.isEncrypted && !shouldEncrypt) {
      for (const pair of blobPairs) {
        if (pair.att.mimeType.startsWith('audio/')) {
          void transcribeAudioAttachmentAsync(noteId, pair.att, pair.file);
        } else {
          void extractAttachmentOcrAsync(noteId, pair.att, pair.file);
        }
      }
    }
  };

  const handleRestoreVersion = (noteId: string, version: NoteVersion) => {
    void handleSaveNote(
      noteId,
      { title: version.title, content: version.content },
      'restore'
    );
    notify('Restored previous version.');
  };

  const handleTogglePin = (noteId: string) => {
    setNotes((prev) =>
      prev.map((n) =>
        n.id === noteId ? { ...n, isPinned: !n.isPinned, updatedAt: Date.now() } : n
      )
    );
  };

  const handleToggleLock = async (noteId: string) => {
    const target = notesRef.current.find((n) => n.id === noteId);
    if (!target) return;
    if (target.isEncrypted && !vaultPassphrase) {
      notify('Unlock Sacred Vault in Settings before changing lock state.', 'error');
      return;
    }
    await handleSaveNote(noteId, { isLocked: !target.isLocked });
  };

  const handleToggleArchive = (noteId: string) => {
    const target = notesRef.current.find((n) => n.id === noteId);
    pushUndoSnapshot(target?.isArchived ? 'Unarchive note' : 'Archive note');
    setNotes((prev) =>
      prev.map((n) =>
        n.id === noteId
          ? { ...n, isArchived: !n.isArchived, isPinned: false, updatedAt: Date.now() }
          : n
      )
    );
  };

  const handleMoveToTrash = (noteId: string) => {
    const now = Date.now();
    pushUndoSnapshot('Move note to Trash');
    setNotes((prev) =>
      prev.map((n) =>
        n.id === noteId
          ? { ...n, deletedAt: now, isPinned: false, updatedAt: now }
          : n
      )
    );
    setSelectedNoteIds((prev) => {
      const next = new Set(prev);
      next.delete(noteId);
      return next;
    });
    notify('Moved note to Trash.', 'info', { label: 'Undo', onClick: handleUndo });
  };

  const handleRestoreFromTrash = (noteId: string) => {
    pushUndoSnapshot('Restore note from Trash');
    setNotes((prev) =>
      prev.map((n) =>
        n.id === noteId ? { ...n, deletedAt: null, updatedAt: Date.now() } : n
      )
    );
    notify('Note restored.');
  };

  const handlePermanentDelete = (note: Note) => {
    setConfirmState({
      title: 'Delete note permanently?',
      description: `Are you sure you want to permanently delete "${
        note.title || 'Untitled Note'
      }"? This cannot be undone.`,
      confirmLabel: 'Delete Permanently',
      onConfirm: async () => {
        setConfirmState(null);
        const now = Date.now();
        const outboxAdditions: SyncOutboxItem[] = [];
        for (const att of note.attachments || []) {
          if (att.localBlobKey) await deleteAttachmentBlob(att.localBlobKey);
          if (att.driveFileId) {
            outboxAdditions.push({
              id: `outbox-${now}-${Math.random().toString(36).slice(2, 6)}`,
              type: 'delete-drive-file',
              driveFileId: att.driveFileId,
              attempts: 0,
              nextRetryAt: now,
              createdAt: now,
            });
          }
        }
        await deleteNotePartitions(note.id);
        setPurgedIds((prev) => ({ ...prev, [note.id]: now }));
        if (outboxAdditions.length > 0) {
          setSyncOutbox((prev) => [...prev, ...outboxAdditions]);
        }
        setNotes((prev) => prev.filter((n) => n.id !== note.id));
        notify('Note permanently deleted.');
      },
    });
  };

  const handleEmptyTrash = () => {
    const trashed = notes.filter((n) => Boolean(n.deletedAt));
    if (trashed.length === 0) return;
    setConfirmState({
      title: `Empty Trash (${trashed.length} notes)?`,
      description: `All ${trashed.length} notes in Trash will be permanently removed from this device and cloud sync.`,
      confirmLabel: 'Empty Trash',
      onConfirm: async () => {
        setConfirmState(null);
        const now = Date.now();
        const nextPurged: Record<string, number> = {};
        const outboxAdditions: SyncOutboxItem[] = [];
        for (const n of trashed) {
          nextPurged[n.id] = now;
          for (const att of n.attachments || []) {
            if (att.localBlobKey) await deleteAttachmentBlob(att.localBlobKey);
            if (att.driveFileId) {
              outboxAdditions.push({
                id: `outbox-${now}-${Math.random().toString(36).slice(2, 6)}`,
                type: 'delete-drive-file',
                driveFileId: att.driveFileId,
                attempts: 0,
                nextRetryAt: now,
                createdAt: now,
              });
            }
          }
          await deleteNotePartitions(n.id);
        }
        setPurgedIds((prev) => ({ ...prev, ...nextPurged }));
        if (outboxAdditions.length > 0) {
          setSyncOutbox((prev) => [...prev, ...outboxAdditions]);
        }
        setNotes((prev) => prev.filter((n) => !n.deletedAt));
        notify('Trash emptied.');
      },
    });
  };

  const handleToggleCheckbox = (noteId: string, lineIndex: number) => {
    const target = resolvedNotes.find((n) => n.id === noteId);
    if (!target || target.isLocked || (target.isEncrypted && isVaultLocked)) return;
    const lines = target.content.split('\n');
    const line = lines[lineIndex];
    if (!line) return;
    lines[lineIndex] = line.replace(
      /^(\s*-\s+\[)([ xX])(\]\s+.*)$/,
      (_, pre, state, post) => `${pre}${state.toLowerCase() === 'x' ? ' ' : 'x'}${post}`
    );
    void handleSaveNote(noteId, { content: lines.join('\n') });
  };

  const handleCreateFolder = (rawPath: string) => {
    const normalized = normalizeFolderPath(rawPath);
    if (
      folders.some(
        (f) => normalizeFolderPath(f.name).toLowerCase() === normalized.toLowerCase() && !f.deletedAt
      )
    ) {
      setFilter({ type: 'folder', folder: normalized });
      return;
    }
    setFolders((prev) => ensureFolderHierarchy([normalized], prev));
    setFilter({ type: 'folder', folder: normalized });
    notify(`Created folder "${normalized}".`);
  };

  const handleRenameFolder = (oldPath: string, newPath: string) => {
    const result = renameFolderHierarchy({
      oldPath,
      newPath,
      folders,
      notes,
    });
    if (result.renamedPath === normalizeFolderPath(oldPath)) return;
    pushUndoSnapshot('Rename folder');
    setFolders(result.folders);
    setNotes(result.notes);
    if (filter.type === 'folder' && isFolderOrDescendant(filter.folder, oldPath)) {
      const normalizedOld = normalizeFolderPath(oldPath);
      const suffix = filter.folder.slice(normalizedOld.length);
      setFilter({ type: 'folder', folder: normalizeFolderPath(`${result.renamedPath}${suffix}`) });
    }
    notify(`Updated folder to "${result.renamedPath}" (${result.movedNotesCount} notes updated).`, 'info', {
      label: 'Undo',
      onClick: handleUndo,
    });
  };

  // M10: Drag-and-drop folder hierarchy reparenting
  const handleReparentFolder = (oldPath: string, newParentPath: string | null) => {
    const normalizedOld = normalizeFolderPath(oldPath);
    if (!normalizedOld || normalizedOld === 'Inbox') return;
    const leaf = getFolderLeafName(normalizedOld);
    const normalizedParent = newParentPath ? normalizeFolderPath(newParentPath) : '';
    if (normalizedParent && isFolderOrDescendant(normalizedParent, normalizedOld)) {
      notify('Cannot move a folder into itself or one of its subfolders.', 'error');
      return;
    }
    const targetPath = normalizedParent ? normalizeFolderPath(`${normalizedParent}/${leaf}`) : leaf;
    if (targetPath === normalizedOld) return;
    handleRenameFolder(normalizedOld, targetPath);
  };

  const handleDropNoteToFolder = (noteId: string, folderPath: string) => {
    const norm = normalizeFolderPath(folderPath);
    pushUndoSnapshot('Move note to folder');
    setFolders((prev) => ensureFolderHierarchy([norm], prev));
    setNotes((prev) =>
      prev.map((n) =>
        n.id === noteId ? { ...n, folder: norm, updatedAt: Date.now() } : n
      )
    );
    notify(`Moved note into ${norm}.`, 'info', { label: 'Undo', onClick: handleUndo });
  };

  const handleDeleteFolder = (folderPath: string) => {
    const normalized = normalizeFolderPath(folderPath);
    if (normalized === 'Inbox') return;
    const affectedCount = notes.filter(
      (n) => !n.deletedAt && isFolderOrDescendant(n.folder || 'Inbox', normalized)
    ).length;
    const fallbackParent = getParentFolder(normalized) || 'Inbox';

    setConfirmState({
      title: `Remove folder "${normalized}"?`,
      description:
        affectedCount > 0
          ? `${affectedCount} ${
              affectedCount === 1 ? 'note' : 'notes'
            } inside this folder (and its subfolders) will be moved safely to "${fallbackParent}".`
          : 'This folder and any empty subfolders will be removed.',
      confirmLabel: 'Remove Folder',
      onConfirm: () => {
        setConfirmState(null);
        pushUndoSnapshot('Remove folder');
        const now = Date.now();
        setFolders((prev) =>
          prev.map((f) =>
            isFolderOrDescendant(f.name, normalized)
              ? { ...f, deletedAt: now, updatedAt: now }
              : f
          )
        );
        setNotes((prev) =>
          prev.map((n) =>
            isFolderOrDescendant(n.folder || 'Inbox', normalized)
              ? { ...n, folder: fallbackParent, updatedAt: now }
              : n
          )
        );
        if (filter.type === 'folder' && isFolderOrDescendant(filter.folder, normalized)) {
          setFilter({ type: 'folder', folder: fallbackParent });
        }
        notify(`Folder removed; notes moved to ${fallbackParent}.`, 'info', {
          label: 'Undo',
          onClick: handleUndo,
        });
      },
    });
  };

  const handleDuplicateNote = (note: Note) => {
    if (note.isLocked || note.isEncrypted) {
      notify('Unlock encrypted notes before duplicating them.', 'error');
      return;
    }
    pushUndoSnapshot('Duplicate note');
    const copy = duplicateNote(note);
    setNotes((prev) => [...prev, copy]);
    setEditingNoteId(copy.id);
    notify('Note duplicated.');
  };

  const handleCopyNote = async (note: Note) => {
    const text = note.title.trim() ? `${note.title.trim()}\n\n${note.content}` : note.content;
    try {
      await navigator.clipboard.writeText(text);
      notify('Copied note to clipboard.');
    } catch {
      notify('Clipboard permission blocked.', 'error');
    }
  };

  const handleExportBackup = () => {
    const payload = {
      app: 'DropKeep',
      version: 1,
      exportedAt: new Date().toISOString(),
      folders,
      notes: notes.map((note) => note.isEncrypted ? { ...note, history: [] } : note),
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `dropkeep-backup-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    notify('Workspace JSON backup downloaded.');
  };

  // M13: Portable ZIP Archive Exporter
  const handleExportZip = async () => {
    try {
      const zipRes = await exportWorkspaceZipArchive({
        notes: resolvedNotes,
        folders: folders.map((folder) => folder.name),
        folderRecords: folders,
        settings,
        purgedNoteIds: purgedIds,
        includeTrash: true,
        readNoteHistory: loadNoteHistory,
      });
      const url = URL.createObjectURL(zipRes.blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `dropkeep-export-${new Date().toISOString().slice(0, 10)}.zip`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      notify(
        `Exported portable ZIP (${zipRes.exportedNotes} notes, ${zipRes.exportedAttachments} attachments).`
      );
    } catch (err) {
      notify(err instanceof Error ? err.message : 'ZIP export failed.', 'error');
    }
  };

  // M14: Storage orphan & stale tombstone cleanup
  const handleCleanupStorage = async () => {
    const res = await cleanupStorageOrphansAndTombstones({
      notes: notesRef.current,
      purgedIds: purgedRef.current,
    });
    setPurgedIds(res.nextPurgedIds);
    notify(
      res.removedOrphanCount + res.prunedTombstoneCount > 0
        ? `Cleaned ${res.removedOrphanCount} orphan blobs & ${res.prunedTombstoneCount} expired tombstones.`
        : 'Storage is already clean — no orphans found.'
    );
  };

  const handleImportFiles = async (files: FileList | File[], format: ImportSourceFormat) => {
    setImportingNotes(true);
    try {
      const result = await importNotesFromAnyApp(files, notes, format);
      const hasWorkspaceRestore = Boolean(result.workspaceRestore);
      if (result.importedNotes.length === 0 && !hasWorkspaceRestore) {
        notify(
          result.skippedDuplicates > 0
            ? `No new notes added (${result.skippedDuplicates} duplicates skipped).`
            : 'No compatible notes found in the selected files.'
        );
        return;
      }

      const nextNotes = result.importedNotes.length > 0
        ? [...result.importedNotes, ...notes]
        : notes;
      if (result.importedNotes.length > 0) {
        setNotes(nextNotes);
      }

      if (result.workspaceRestore) {
        const restore = result.workspaceRestore;
        if (restore.folderRecords.length > 0) {
          setFolders((prev) => {
            const byId = new Map(prev.map((folder) => [folder.id, folder]));
            for (const folder of restore.folderRecords) {
              byId.set(folder.id, folder);
            }
            return Array.from(byId.values());
          });
        } else if (result.newFolders.length > 0) {
          setFolders((prev) => ensureFolderHierarchy(result.newFolders, prev));
        }
        if (Object.keys(restore.purgedNoteIds).length > 0) {
          setPurgedIds((prev) => {
            const merged = { ...prev };
            for (const [id, timestamp] of Object.entries(restore.purgedNoteIds)) {
              merged[id] = Math.max(merged[id] || 0, timestamp);
            }
            return merged;
          });
        }
        if (Object.keys(restore.settings).length > 0) {
          setSettings((prev) => ({
            ...prev,
            ...restore.settings,
            // A portable archive must never replace this device's API access PIN.
            proxyPin: prev.proxyPin,
          }));
        }
      } else if (result.newFolders.length > 0) {
        setFolders((prev) => ensureFolderHierarchy(result.newFolders, prev));
      }

      notify(
        `Imported ${result.importedNotes.length} notes from ${result.formatDetected} (${result.importedAttachments} files, ${result.skippedDuplicates} duplicates skipped).`
      );

      if (result.importedNotes.length > 0) {
        void startBackfill(nextNotes);
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Failed to parse selected import files.', 'error');
    } finally {
      setImportingNotes(false);
    }
  };

  const handleOpenSmartOrganize = async () => {
    setOrganizeOpen(true);
    setOrganizeLoading(true);
    setOrganizeError(null);
    setOrganizePlan(null);
    try {
      const folderNames = folders.filter((f) => !f.deletedAt).map((f) => f.name);
      const plan = await planSmartOrganization({
        notes: resolvedNotes,
        folders: folderNames,
        proxyPin: settings.proxyPin,
      });
      setOrganizePlan(plan);
    } catch (err) {
      setOrganizeError(formatAiErrorForUser(err, 'Smart Organize failed.'));
    } finally {
      setOrganizeLoading(false);
    }
  };

  const handleApplySmartOrganize = (selected: SmartOrganizePlan) => {
    const now = Date.now();
    const newFolderPaths: string[] = [];
    const lockedSet = new Set(notes.filter((n) => n.isLocked).map((n) => n.id));
    pushUndoSnapshot('Apply Smart Organize');

    setNotes((prev) => {
      let updated = [...prev];

      for (const move of selected.folderMoves) {
        const targetPath = move.suggestedFolder
          ? normalizeFolderPath(move.suggestedFolder)
          : '';
        if (targetPath) newFolderPaths.push(targetPath);
        updated = updated.map((n) => {
          if (n.id !== move.noteId) return n;
          const mergedTags = Array.from(
            new Set([...n.tags, ...(move.suggestedTags || []).map((t) => t.toLowerCase())])
          );
          return {
            ...n,
            folder: targetPath || n.folder,
            tags: mergedTags,
            updatedAt: now,
          };
        });
      }

      const mergedSourceIds = new Set<string>();
      for (const merge of selected.mergeProposals) {
        if (lockedSet.has(merge.targetNoteId)) continue;
        if (merge.sourceNoteIds.some((id) => lockedSet.has(id))) continue;

        const sources = updated.filter((n) => merge.sourceNoteIds.includes(n.id));
        const extraAttachments = sources.flatMap((s) => s.attachments || []);
        const extraTags = sources.flatMap((s) => s.tags || []);

        updated = updated.map((n) => {
          if (n.id !== merge.targetNoteId) return n;
          const snapshot = makeVersion(n, 'smart-organize');
          return {
            ...n,
            title: merge.mergedTitle || n.title,
            content: merge.mergedContent || n.content,
            attachments: [...(n.attachments || []), ...extraAttachments],
            tags: Array.from(new Set([...n.tags, ...extraTags])),
            history: [snapshot, ...(n.history || [])].slice(0, 40),
            updatedAt: now,
          };
        });
        merge.sourceNoteIds.forEach((id) => mergedSourceIds.add(id));
      }

      if (mergedSourceIds.size > 0) {
        updated = updated.map((n) =>
          mergedSourceIds.has(n.id) ? { ...n, deletedAt: now, isPinned: false, updatedAt: now } : n
        );
      }

      for (const link of selected.linkProposals) {
        updated = updated.map((n) => {
          if (n.id === link.noteIdA) {
            return {
              ...n,
              relatedNoteIds: Array.from(new Set([...(n.relatedNoteIds || []), link.noteIdB])),
              updatedAt: now,
            };
          }
          if (n.id === link.noteIdB) {
            return {
              ...n,
              relatedNoteIds: Array.from(new Set([...(n.relatedNoteIds || []), link.noteIdA])),
              updatedAt: now,
            };
          }
          return n;
        });
      }

      return updated;
    });

    if (newFolderPaths.length > 0) {
      setFolders((prev) => ensureFolderHierarchy(newFolderPaths, prev));
    }

    setOrganizeOpen(false);
    notify('Applied selected Smart Organize improvements.');
  };

  const handleApplyAutoClean = (resolutions: AutoCleanResolution[]) => {
    if (resolutions.length === 0) {
      setAutoCleanOpen(false);
      setAutoCleanSelectedIds(undefined);
      return;
    }

    const now = Date.now();
    const resMap = new Map(resolutions.filter((r) => r.applyClean).map((r) => [r.noteId, r]));
    const newFolderPaths: string[] = [];
    let updatedCount = 0;
    pushUndoSnapshot('Apply Auto-Clean');

    setNotes((prev) =>
      prev.map((n) => {
        if (n.isLocked || n.isEncrypted) return n;
        const r = resMap.get(n.id);
        if (!r) return n;

        const targetFolder = normalizeFolderPath(r.finalFolder || n.folder || 'Inbox');
        if (targetFolder) newFolderPaths.push(targetFolder);

        const nextTags = Array.from(
          new Set([
            ...(n.tags || []).map((t) => t.toLowerCase()),
            ...(r.finalTags || []).map((t) => t.toLowerCase()),
          ])
        );

        const textChanged = r.finalTitle !== n.title || r.finalContent !== n.content;
        const metaChanged =
          targetFolder !== n.folder || nextTags.length !== (n.tags || []).length;

        if (!textChanged && !metaChanged) return n;

        updatedCount += 1;
        const nextHistory = textChanged
          ? [makeVersion(n, 'ai-clean'), ...(n.history || [])].slice(0, 40)
          : n.history || [];

        return {
          ...n,
          title: r.finalTitle,
          content: r.finalContent,
          folder: targetFolder,
          tags: nextTags,
          history: nextHistory,
          updatedAt: now,
        };
      })
    );

    if (newFolderPaths.length > 0) {
      setFolders((prev) => ensureFolderHierarchy(newFolderPaths, prev));
    }

    setAutoCleanOpen(false);
    setAutoCleanSelectedIds(undefined);
    setSelectedNoteIds(new Set());
    notify(
      updatedCount > 0
        ? `Auto-cleaned & updated ${updatedCount} ${
            updatedCount === 1 ? 'note' : 'notes'
          } (originals saved in History).`
        : 'No note changes needed.'
    );

    if (updatedCount > 0) {
      window.setTimeout(() => void startBackfill(notesRef.current), 400);
    }
  };

  // Debounced semantic search embedding for hybrid ranking
  const parsedQuery = useMemo(() => parseSearchQuery(searchQuery), [searchQuery]);
  useEffect(() => {
    const free = parsedQuery.freeText.trim();
    if (free.length < 3 || !navigator.onLine) {
      setSearchEmbeddingState(null);
      return;
    }
    const hasEmbeddings = resolvedNotes.some((n) => !n.deletedAt && n.embedding?.length);
    if (!hasEmbeddings) return;

    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const vec = await generateEmbedding(
          free,
          settingsRef.current.proxyPin,
          controller.signal
        );
        if (!controller.signal.aborted) {
          setSearchEmbeddingState({ query: searchQuery, vector: vec });
        }
      } catch {
        // Fallback silently to lexical search
      }
    }, 420);

    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [parsedQuery.freeText, searchQuery, resolvedNotes, settingsRef]);

  // Multi-select Batch Handlers (M10 upgrades)
  const toggleSelectNote = (noteId: string) => {
    setSelectedNoteIds((prev) => {
      const next = new Set(prev);
      if (next.has(noteId)) next.delete(noteId);
      else next.add(noteId);
      return next;
    });
  };

  const handleBatchMoveFolder = () => {
    if (selectedNoteIds.size === 0) return;
    pushUndoSnapshot('Batch move notes');
    const norm = normalizeFolderPath(batchFolderTarget);
    const now = Date.now();
    setFolders((prev) => ensureFolderHierarchy([norm], prev));
    setNotes((prev) =>
      prev.map((n) => (selectedNoteIds.has(n.id) ? { ...n, folder: norm, updatedAt: now } : n))
    );
    notify(`Moved ${selectedNoteIds.size} notes to ${norm}.`, 'info', {
      label: 'Undo',
      onClick: handleUndo,
    });
    setSelectedNoteIds(new Set());
  };

  const handleBatchAddTag = () => {
    const cleanTag = batchTagInput.trim().replace(/^#/, '').toLowerCase();
    if (!cleanTag || selectedNoteIds.size === 0) return;
    pushUndoSnapshot('Batch add tag');
    const now = Date.now();
    setNotes((prev) =>
      prev.map((n) =>
        selectedNoteIds.has(n.id)
          ? { ...n, tags: Array.from(new Set([...n.tags, cleanTag])), updatedAt: now }
          : n
      )
    );
    notify(`Tagged ${selectedNoteIds.size} notes with #${cleanTag}.`);
    setBatchTagInput('');
    setSelectedNoteIds(new Set());
  };

  const handleBatchRemoveTag = () => {
    const cleanTag = batchTagInput.trim().replace(/^#/, '').toLowerCase();
    if (!cleanTag || selectedNoteIds.size === 0) return;
    pushUndoSnapshot('Batch remove tag');
    const now = Date.now();
    setNotes((prev) =>
      prev.map((n) =>
        selectedNoteIds.has(n.id)
          ? { ...n, tags: n.tags.filter((t) => t.toLowerCase() !== cleanTag), updatedAt: now }
          : n
      )
    );
    notify(`Removed #${cleanTag} from ${selectedNoteIds.size} notes.`);
    setBatchTagInput('');
    setSelectedNoteIds(new Set());
  };

  const handleBatchAutoClean = () => {
    if (selectedNoteIds.size === 0) return;
    setAutoCleanSelectedIds(Array.from(selectedNoteIds));
    setAutoCleanOpen(true);
  };

  const handleBatchExportPdf = () => {
    const selected = notesRef.current.filter((note) => selectedNoteIds.has(note.id));
    if (!selected.length) return;
    const printWindow = window.open('', '_blank');
    if (!printWindow) {
      notify('Allow pop-ups to print selected notes as PDF.', 'error');
      return;
    }
    printWindow.document.open();
    printWindow.document.write(buildStandaloneHtmlWorkspace(selected));
    printWindow.document.close();
    printWindow.focus();
    window.setTimeout(() => printWindow.print(), 250);
  };

  const handleBatchExportMarkdown = async () => {
    const selected = notesRef.current.filter((note) => selectedNoteIds.has(note.id));
    if (!selected.length) return;
    try {
      const archive = await exportWorkspaceZipArchive({
        notes: selected,
        folders: Array.from(new Set(selected.map((note) => note.folder || 'Inbox'))),
        purgedNoteIds: {},
      });
      const url = URL.createObjectURL(archive.blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'dropkeep-selected-notes-' + new Date().toISOString().slice(0, 10) + '.zip';
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      notify('Exported ' + archive.exportedNotes + ' selected notes and ' + archive.exportedAttachments + ' attachments.');
    } catch (error) {
      notify(error instanceof Error ? error.message : 'Selected-note export failed.', 'error');
    }
  };

  const handleBatchMerge = () => {
    if (selectedNoteIds.size < 2) {
      notify('Select at least 2 notes to merge.', 'error');
      return;
    }
    const selected = notesRef.current.filter((n) => selectedNoteIds.has(n.id));
    if (selected.some((n) => n.isLocked || n.isEncrypted)) {
      notify(
        'Cannot merge Sacred Locked or encrypted notes. Deselect locked notes first.',
        'error'
      );
      return;
    }
    pushUndoSnapshot('Batch merge notes');
    const sorted = [...selected].sort(
      (a, b) => Number(b.isPinned) - Number(a.isPinned) || a.createdAt - b.createdAt
    );
    const target = sorted[0];
    const sources = sorted.slice(1);
    const sourceIds = new Set(sources.map((s) => s.id));
    const now = Date.now();

    const snapshot = makeVersion(target, 'merge');
    const mergedContent = [
      target.content.trim(),
      ...sources.map((s) =>
        [s.title.trim() ? `## ${s.title.trim()}` : '', s.content.trim()].filter(Boolean).join('\n')
      ),
    ]
      .filter(Boolean)
      .join('\n\n');
    const mergedTags = Array.from(
      new Set([...target.tags, ...sources.flatMap((s) => s.tags || [])])
    );
    const mergedAttachments = [
      ...(target.attachments || []),
      ...sources.flatMap((s) => s.attachments || []),
    ];
    const mergedRelated = Array.from(
      new Set([
        ...(target.relatedNoteIds || []),
        ...sources.flatMap((s) => s.relatedNoteIds || []),
      ])
    ).filter((id) => id !== target.id && !sourceIds.has(id));

    setNotes((prev) =>
      prev.map((n) => {
        if (n.id === target.id) {
          return {
            ...n,
            content: mergedContent,
            tags: mergedTags,
            attachments: mergedAttachments,
            relatedNoteIds: mergedRelated,
            history: [snapshot, ...(n.history || [])].slice(0, 40),
            updatedAt: now,
          };
        }
        if (sourceIds.has(n.id)) {
          return { ...n, deletedAt: now, isPinned: false, updatedAt: now };
        }
        return n;
      })
    );

    notify(`Merged ${sources.length} notes into "${target.title || 'Untitled Note'}" (History saved).`, 'info', {
      label: 'Undo',
      onClick: handleUndo,
    });
    setSelectedNoteIds(new Set());
  };

  const handleBatchArchive = () => {
    if (selectedNoteIds.size === 0) return;
    pushUndoSnapshot('Batch archive notes');
    const now = Date.now();
    setNotes((prev) =>
      prev.map((n) =>
        selectedNoteIds.has(n.id) ? { ...n, isArchived: true, isPinned: false, updatedAt: now } : n
      )
    );
    notify(`Archived ${selectedNoteIds.size} notes.`, 'info', {
      label: 'Undo',
      onClick: handleUndo,
    });
    setSelectedNoteIds(new Set());
  };

  const handleBatchLock = (locked: boolean) => {
    if (selectedNoteIds.size === 0) return;
    const ids = Array.from(selectedNoteIds);
    void Promise.all(
      ids.map((id) => {
        const target = notesRef.current.find((n) => n.id === id);
        if (!target || (target.isEncrypted && !vaultPassphrase)) return Promise.resolve();
        return handleSaveNote(id, { isLocked: locked });
      })
    );
    notify(`${locked ? 'Locked' : 'Unlocked'} ${ids.length} notes.`);
    setSelectedNoteIds(new Set());
  };

  const handleBatchTrash = () => {
    if (selectedNoteIds.size === 0) return;
    pushUndoSnapshot('Batch move to Trash');
    const now = Date.now();
    setNotes((prev) =>
      prev.map((n) =>
        selectedNoteIds.has(n.id) ? { ...n, deletedAt: now, isPinned: false, updatedAt: now } : n
      )
    );
    notify(`Moved ${selectedNoteIds.size} notes to Trash.`, 'info', {
      label: 'Undo',
      onClick: handleUndo,
    });
    setSelectedNoteIds(new Set());
  };

  // Immediate child subfolders when viewing a folder
  const directSubfolders = useMemo(() => {
    if (filter.type !== 'folder') return [];
    const current = normalizeFolderPath(filter.folder);
    const prefix = `${current}/`;
    const children = new Set<string>();
    for (const f of folders) {
      if (f.deletedAt) continue;
      const p = normalizeFolderPath(f.name);
      if (p.startsWith(prefix)) {
        const nextSeg = p.slice(prefix.length).split('/')[0];
        if (nextSeg) children.add(`${current}/${nextSeg}`);
      }
    }
    for (const n of notes) {
      if (n.deletedAt || n.isArchived) continue;
      const p = normalizeFolderPath(n.folder || 'Inbox');
      if (p.startsWith(prefix)) {
        const nextSeg = p.slice(prefix.length).split('/')[0];
        if (nextSeg) children.add(`${current}/${nextSeg}`);
      }
    }
    return Array.from(children).sort((a, b) => a.localeCompare(b));
  }, [filter, folders, notes]);

  // Scope + Hybrid Search + Sort (M11 upcoming included)
  const filteredNotes = useMemo(() => {
    const scopeMatched = resolvedNotes.filter((n) => {
      if (filter.type === 'trash') {
        if (!n.deletedAt) return false;
      } else if (filter.type === 'archived') {
        if (n.deletedAt || !n.isArchived) return false;
      } else if (filter.type === 'upcoming') {
        if (n.deletedAt || n.isArchived || typeof n.dueAt !== 'number') return false;
      } else if (filter.type === 'folder') {
        if (n.deletedAt || n.isArchived || !isFolderOrDescendant(n.folder || 'Inbox', filter.folder)) {
          return false;
        }
      } else if (filter.type === 'tag') {
        if (n.deletedAt || n.isArchived || !n.tags.includes(filter.tag)) {
          return false;
        }
      } else {
        if (n.deletedAt || n.isArchived) return false;
      }

      if (typeFilter === 'checklists' && getChecklistStats(n.content).total === 0) return false;
      if (typeFilter === 'locked' && !n.isLocked) return false;
      if (typeFilter === 'attachments' && (n.attachments || []).length === 0) return false;
      return true;
    });

    if (searchQuery.trim()) {
      const qVec =
        searchEmbeddingState && searchEmbeddingState.query === searchQuery
          ? searchEmbeddingState.vector
          : null;
      return searchNotesHybrid({
        notes: scopeMatched,
        rawQuery: searchQuery,
        queryEmbedding: qVec,
      }).map((hit) => hit.note);
    }

    if (filter.type === 'upcoming') {
      return [...scopeMatched].sort((a, b) => (a.dueAt ?? Infinity) - (b.dueAt ?? Infinity));
    }

    const sortMode = settings.noteSort || 'updated';
    return [...scopeMatched].sort((a, b) => {
      if (sortMode === 'created') return b.createdAt - a.createdAt;
      if (sortMode === 'title') {
        return (a.title || 'Untitled').localeCompare(b.title || 'Untitled', undefined, {
          sensitivity: 'base',
        });
      }
      if (sortMode === 'folder') {
        const cmp = (a.folder || 'Inbox').localeCompare(b.folder || 'Inbox');
        return cmp !== 0 ? cmp : b.updatedAt - a.updatedAt;
      }
      return b.updatedAt - a.updatedAt;
    });
  }, [resolvedNotes, filter, typeFilter, searchQuery, searchEmbeddingState, settings.noteSort]);

  const pinnedNotes = useMemo(
    () =>
      filter.type === 'trash' || filter.type === 'archived' || filter.type === 'upcoming'
        ? []
        : filteredNotes.filter((n) => n.isPinned),
    [filteredNotes, filter.type]
  );

  const regularNotes = useMemo(
    () =>
      filter.type === 'trash' || filter.type === 'archived' || filter.type === 'upcoming'
        ? filteredNotes
        : filteredNotes.filter((n) => !n.isPinned),
    [filteredNotes, filter.type]
  );

  const editingNote = useMemo(
    () => (editingNoteId ? resolvedNotes.find((n) => n.id === editingNoteId) || null : null),
    [resolvedNotes, editingNoteId]
  );

  const sortedFolderNames = useMemo(
    () =>
      folders
        .filter((f) => !f.deletedAt)
        .map((f) => f.name)
        .sort((a, b) => (a === 'Inbox' ? -1 : b === 'Inbox' ? 1 : a.localeCompare(b))),
    [folders]
  );

  const isDarkActive =
    settings.theme === 'dark' ||
    (settings.theme === 'system' &&
      typeof window !== 'undefined' &&
      window.matchMedia('(prefers-color-scheme: dark)').matches);

  const folderAncestors =
    filter.type === 'folder' ? getAncestorPaths(filter.folder) : [];

  const viewTitle =
    filter.type === 'all'
      ? 'All Notes'
      : filter.type === 'upcoming'
      ? 'Today & Upcoming'
      : filter.type === 'folder'
      ? getFolderLeafName(filter.folder)
      : filter.type === 'tag'
      ? `#${filter.tag}`
      : filter.type === 'archived'
      ? 'Archived'
      : 'Trash';

  const highlightTerms = useMemo(
    () => parsedQuery.freeText.trim().split(/\s+/).filter((t) => t.length >= 2),
    [parsedQuery.freeText]
  );

  const handleSaveCurrentView = (customName?: string) => {
    const rawName = (customName ?? saveViewName).trim();
    const fallbackName =
      searchQuery.trim() ||
      (filter.type === 'folder'
        ? `Folder: ${getFolderLeafName(filter.folder)}`
        : filter.type === 'tag'
        ? `#${filter.tag}`
        : `${viewTitle}${typeFilter !== 'all' ? ` (${typeFilter})` : ''}`);
    const name = rawName || fallbackName;
    const newView: SavedSmartView = {
      id: `view-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name,
      query: searchQuery.trim(),
      filterType: filter.type,
      filterValue:
        filter.type === 'folder' ? filter.folder : filter.type === 'tag' ? filter.tag : undefined,
      typeFilter,
      createdAt: Date.now(),
    };
    setSettings((prev) => ({
      ...prev,
      savedViews: [newView, ...(prev.savedViews || [])].slice(0, 20),
    }));
    setSaveViewOpen(false);
    setSaveViewName('');
    notify(`Saved view "${name}".`);
  };

  const handleApplySavedView = (view: SavedSmartView) => {
    if (view.filterType === 'folder' && view.filterValue) {
      setFilter({ type: 'folder', folder: view.filterValue });
    } else if (view.filterType === 'tag' && view.filterValue) {
      setFilter({ type: 'tag', tag: view.filterValue });
    } else if (
      view.filterType === 'upcoming' ||
      view.filterType === 'archived' ||
      view.filterType === 'trash'
    ) {
      setFilter({ type: view.filterType });
    } else {
      setFilter({ type: 'all' });
    }
    setTypeFilter(view.typeFilter || 'all');
    setSearchQuery(view.query || '');
  };

  const handleDeleteSavedView = (viewId: string) => {
    setSettings((prev) => ({
      ...prev,
      savedViews: (prev.savedViews || []).filter((v) => v.id !== viewId),
    }));
    notify('Removed saved view.');
  };

  const [inlineSubfolderOpen, setInlineSubfolderOpen] = useState(false);
  const [inlineSubfolderName, setInlineSubfolderName] = useState('');

  // M3: Dedicated Compact Electron Quick Capture Window Layout
  if (isQuickCaptureWindow) {
    return (
      <div className="min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 p-3 flex flex-col justify-between gap-3">
        <div className="space-y-3">
          <div className="flex items-center justify-between px-1">
            <div className="flex items-center gap-2">
              <span className="font-display text-sm font-bold tracking-tight">DropKeep Quick Capture</span>
              {vaultPassphrase && (
                <span className="text-[11px] font-medium px-1.5 py-0.5 rounded bg-emerald-100 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300">
                  Vault Unlocked
                </span>
              )}
            </div>
            <div className="flex items-center gap-1.5">
              <a
                href={import.meta.env.BASE_URL}
                className="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-800 text-[11px] font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                Open Full App
              </a>
              {window.electronAPI?.isElectron && (
                <button
                  type="button"
                  onClick={() => window.electronAPI?.closeQuickCapture()}
                  aria-label="Close Quick Capture"
                  className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-200 dark:hover:bg-slate-800"
                >
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>
          </div>

          <QuickCaptureBar
            notes={resolvedNotes.filter((n) => !(n.isEncrypted && isVaultLocked))}
            folders={folders}
            activeFolderFilter="ALL"
            autoSortOnCapture={settings.autoSortOnCapture}
            proxyPin={settings.proxyPin}
            focusSignal={captureFocusSignal}
            vaultActive={Boolean(vaultPassphrase)}
            miniMode
            sharedDraft={sharedDraft}
            onCreateNote={handleCreateNote}
            onMergeIntoNote={handleMergeIntoNote}
          />
        </div>

        {toast && (
          <div
            role="status"
            className={`rounded-xl border px-3 py-2 text-xs font-medium ${
              toast.tone === 'error'
                ? 'border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950 text-rose-900 dark:text-rose-200'
                : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-100'
            }`}
          >
            {toast.message}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="min-h-screen flex flex-col bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100">
      {/* Top Bar */}
      <header className="no-print sticky top-0 z-30 h-16 border-b border-slate-200 dark:border-slate-800 bg-white/90 dark:bg-slate-950/90 backdrop-blur-md px-3 sm:px-5 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => {
              if (window.innerWidth < 1024) setSidebarOpenMobile(true);
              else setSidebarCollapsedDesktop((c) => !c);
            }}
            aria-label="Toggle navigation"
            className="min-w-[44px] min-h-[44px] flex items-center justify-center rounded-xl text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
          >
            <Menu className="w-5 h-5" />
          </button>

          <a
            href={import.meta.env.BASE_URL}
            onClick={(e) => {
              e.preventDefault();
              setFilter({ type: 'all' });
            }}
            className="font-display text-lg font-bold tracking-tight text-slate-900 dark:text-white whitespace-nowrap shrink-0"
          >
            DropKeep
          </a>
        </div>

        <div className="relative flex-1 max-w-md">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-5 -translate-y-1/2 pointer-events-none" />
          <input
            ref={searchInputRef}
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search or folder:, tag:, is:locked ( / )"
            className="w-full min-h-[40px] pl-9 pr-20 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-100/70 dark:bg-slate-900 text-sm text-slate-800 dark:text-slate-100 placeholder:text-slate-400 focus:bg-white dark:focus:bg-slate-950 focus:border-blue-500 focus:outline-none transition-colors"
          />
          <div className="absolute right-2 top-1/2 -translate-y-1/2 flex items-center gap-1">
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label="Clear search"
                className="p-1 text-slate-400 hover:text-slate-700"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
            <button
              type="button"
              onClick={() => setShowSearchFilters((open) => !open)}
              aria-expanded={showSearchFilters}
              aria-label="Toggle search filters"
              className={`rounded-md px-1.5 py-1 text-[10px] font-semibold transition-colors ${showSearchFilters ? 'bg-blue-100 text-blue-700 dark:bg-blue-950 dark:text-blue-300' : 'text-slate-500 hover:bg-slate-200 dark:hover:bg-slate-800'}`}
            >
              Filters
            </button>
          </div>
          {showSearchFilters && (
            <div
              role="group"
              aria-label="Quick search filters"
              className="absolute left-0 right-0 top-full z-50 mt-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-3 shadow-xl"
            >
              <p className="mb-2 text-[10px] font-semibold uppercase tracking-wide text-slate-500">Filter notes</p>
              <div className="flex flex-wrap gap-1.5">
                {[
                  { query: 'is:pinned', label: 'Pinned' },
                  { query: 'is:locked', label: 'Locked' },
                  { query: 'is:encrypted', label: 'Encrypted' },
                  { query: 'is:local-only', label: 'Local-only' },
                  { query: 'has:file', label: 'Has file' },
                  { query: 'has:image', label: 'Has image' },
                  { query: 'has:audio', label: 'Has audio' },
                  { query: 'has:url', label: 'Has URL' },
                  { query: 'type:checklist', label: 'Checklist' },
                ].map((chip) => {
                  const active = searchQuery.split(/\s+/).includes(chip.query);
                  return (
                    <button
                      key={chip.query}
                      type="button"
                      aria-pressed={active}
                      onClick={() => {
                        const tokens = searchQuery.split(/\s+/).filter(Boolean);
                        setSearchQuery(active
                          ? tokens.filter((token) => token !== chip.query).join(' ')
                          : [...tokens, chip.query].join(' '));
                      }}
                      className={`rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors ${active ? 'border-blue-300 bg-blue-50 text-blue-700 dark:border-blue-800 dark:bg-blue-950/50 dark:text-blue-300' : 'border-slate-200 text-slate-600 hover:border-slate-400 dark:border-slate-700 dark:text-slate-300'}`}
                    >
                      {chip.label}
                    </button>
                  );
                })}
              </div>
              <p className="mt-2 text-[10px] text-slate-400">Combine filters with text, tags, folders and date operators.</p>
            </div>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {(canUndo || canRedo) && (
            <div className="hidden md:flex items-center gap-0.5 mr-0.5">
              <button
                type="button"
                disabled={!canUndo}
                onClick={handleUndo}
                title="Undo last action (Cmd/Ctrl + Z)"
                aria-label="Undo last action"
                className="min-w-[36px] min-h-[36px] flex items-center justify-center rounded-xl text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-35 transition-colors"
              >
                <Undo2 className="w-4 h-4" />
              </button>
              <button
                type="button"
                disabled={!canRedo}
                onClick={handleRedo}
                title="Redo action (Cmd/Ctrl + Shift + Z)"
                aria-label="Redo action"
                className="min-w-[36px] min-h-[36px] flex items-center justify-center rounded-xl text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-35 transition-colors"
              >
                <Redo2 className="w-4 h-4" />
              </button>
            </div>
          )}

          <button
            type="button"
            onClick={() => setPaletteOpen(true)}
            title="Command Palette (Cmd/Ctrl + K)"
            className="hidden sm:inline-flex min-h-[40px] px-2.5 py-1.5 rounded-xl border border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-500 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 items-center gap-1 transition-colors"
          >
            <Command className="w-3.5 h-3.5" />
            <span>K</span>
          </button>

          <PWAInstallButton compact />

          <button
            type="button"
            onClick={() => {
              if (driveToken) void runDriveSync(false);
              else setSettingsOpen(true);
            }}
            title={driveToken ? 'Sync with Google Drive' : 'Google Drive Sync'}
            className={`min-h-[40px] px-2.5 sm:px-3 py-1.5 rounded-xl border text-xs font-medium inline-flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0 ${
              driveToken
                ? 'border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'
                : 'border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
            }`}
          >
            {syncing ? (
              <RefreshCw className="w-4 h-4 animate-spin text-blue-600 dark:text-blue-400" />
            ) : driveToken ? (
              <Cloud className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
            ) : (
              <CloudOff className="w-4 h-4" />
            )}
            <span className="hidden md:inline">
              {syncing ? 'Syncing' : driveToken ? 'Synced' : 'Drive Sync'}
            </span>
          </button>

          <button
            type="button"
            onClick={() => void handleOpenSmartOrganize()}
            className="min-h-[40px] px-3 py-1.5 rounded-xl bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 text-xs font-semibold inline-flex items-center gap-1.5 hover:opacity-90 transition-opacity whitespace-nowrap shrink-0"
          >
            <Sparkles className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Smart Organize</span>
          </button>

          <button
            type="button"
            onClick={() =>
              setSettings((prev) => ({
                ...prev,
                theme: isDarkActive ? 'light' : 'dark',
              }))
            }
            aria-label="Toggle dark or light mode"
            className="min-w-[40px] min-h-[40px] flex items-center justify-center rounded-xl text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
          >
            {isDarkActive ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
          </button>

          <button
            type="button"
            onClick={() => setSettingsOpen(true)}
            aria-label="Open settings"
            className="min-w-[40px] min-h-[40px] flex items-center justify-center rounded-xl text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
          >
            <SettingsIcon className="w-4 h-4" />
          </button>
        </div>
      </header>

      {/* Main Workspace Layout */}
      <div className={editingNote ? 'flex-1 flex no-print' : 'flex-1 flex'}>
        <Sidebar
          openMobile={sidebarOpenMobile}
          onCloseMobile={() => setSidebarOpenMobile(false)}
          collapsedDesktop={sidebarCollapsedDesktop}
          filter={filter}
          onSelectFilter={setFilter}
          notes={resolvedNotes}
          folders={folders}
          folderSort={settings.folderSort || 'alpha'}
          onChangeFolderSort={(mode) => setSettings((prev) => ({ ...prev, folderSort: mode }))}
          onCreateFolder={handleCreateFolder}
          onRenameFolder={handleRenameFolder}
          onReparentFolder={handleReparentFolder}
          onDropNoteToFolder={handleDropNoteToFolder}
          onDeleteFolder={handleDeleteFolder}
          onAutoSortInbox={() => void handleAutoSortInbox(resolvedNotes)}
          autoSortingInbox={autoSortingInbox}
          onOpenAutoClean={() => {
            setAutoCleanSelectedIds(undefined);
            setAutoCleanOpen(true);
          }}
          onOpenImportModal={() => setImportModalOpen(true)}
          importingNotes={importingNotes}
          backfillProgress={backfillProgress}
          onTriggerBackfill={() => void startBackfill(resolvedNotes)}
          savedViews={settings.savedViews}
          onApplySavedView={handleApplySavedView}
          onDeleteSavedView={handleDeleteSavedView}
          onOpenGraph={() => setGraphOpen(true)}
        />

        <main className="flex-1 min-w-0 px-4 sm:px-6 lg:px-8 py-6 space-y-6 pb-24">
          {filter.type !== 'trash' && (
            <QuickCaptureBar
              notes={resolvedNotes.filter((n) => !(n.isEncrypted && isVaultLocked))}
              folders={folders}
              activeFolderFilter={filter.type === 'folder' ? filter.folder : 'ALL'}
              autoSortOnCapture={settings.autoSortOnCapture}
              proxyPin={settings.proxyPin}
              focusSignal={captureFocusSignal}
              vaultActive={Boolean(vaultPassphrase)}
              sharedDraft={sharedDraft}
              onCreateNote={handleCreateNote}
              onMergeIntoNote={handleMergeIntoNote}
            />
          )}

          <div className="max-w-7xl mx-auto space-y-5">
            {/* Breadcrumb & Subfolder Bar */}
            {filter.type === 'folder' && (
              <div className="space-y-2.5">
                <nav
                  aria-label="Folder breadcrumbs"
                  className="flex flex-wrap items-center gap-1 text-xs text-slate-500 dark:text-slate-400"
                >
                  <button
                    type="button"
                    onClick={() => setFilter({ type: 'all' })}
                    className="hover:text-slate-900 dark:hover:text-white transition-colors"
                  >
                    All Notes
                  </button>
                  {folderAncestors.map((anc, idx) => (
                    <React.Fragment key={anc}>
                      <ChevronRight className="w-3.5 h-3.5 opacity-60" />
                      <button
                        type="button"
                        onClick={() => setFilter({ type: 'folder', folder: anc })}
                        className={`transition-colors ${
                          idx === folderAncestors.length - 1
                            ? 'font-semibold text-slate-900 dark:text-slate-100'
                            : 'hover:text-slate-900 dark:hover:text-white'
                        }`}
                      >
                        {getFolderLeafName(anc)}
                      </button>
                    </React.Fragment>
                  ))}
                </nav>

                <div className="flex flex-wrap items-center gap-2">
                  {directSubfolders.map((subPath) => (
                    <button
                      key={subPath}
                      type="button"
                      onClick={() => setFilter({ type: 'folder', folder: subPath })}
                      className="min-h-[34px] px-3 py-1 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:border-blue-500 text-xs font-medium text-slate-700 dark:text-slate-200 inline-flex items-center gap-1.5 transition-colors"
                    >
                      <FolderIcon className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400" />
                      <span>{getFolderLeafName(subPath)}</span>
                    </button>
                  ))}

                  {inlineSubfolderOpen ? (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        const trimmed = inlineSubfolderName.trim().replace(/^\/+|\/+$/g, '');
                        if (trimmed) {
                          handleCreateFolder(`${filter.folder}/${trimmed}`);
                          setInlineSubfolderName('');
                          setInlineSubfolderOpen(false);
                        }
                      }}
                      className="inline-flex items-center gap-1.5"
                    >
                      <input
                        type="text"
                        autoFocus
                        value={inlineSubfolderName}
                        onChange={(e) => setInlineSubfolderName(e.target.value)}
                        placeholder="Subfolder name"
                        className="h-[34px] w-36 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 text-xs focus:border-blue-500 focus:outline-none"
                      />
                      <button
                        type="submit"
                        className="h-[34px] px-2.5 rounded-lg bg-blue-600 text-white text-xs font-semibold"
                      >
                        Create
                      </button>
                      <button
                        type="button"
                        onClick={() => setInlineSubfolderOpen(false)}
                        className="h-[34px] px-2 text-xs text-slate-500"
                      >
                        Cancel
                      </button>
                    </form>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setInlineSubfolderOpen(true)}
                      className="min-h-[34px] px-2.5 py-1 rounded-lg border border-dashed border-slate-300 dark:border-slate-700 text-xs font-medium text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white inline-flex items-center gap-1.5 transition-colors"
                    >
                      <FolderPlus className="w-3.5 h-3.5" />
                      <span>New subfolder</span>
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* Header & Workspace Sort/Filter Toolbar */}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-baseline gap-2.5">
                <h1 className="font-display text-lg font-semibold text-slate-900 dark:text-slate-100 inline-flex items-center gap-2">
                  {filter.type === 'upcoming' && (
                    <CalendarClock className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                  )}
                  {viewTitle}
                </h1>
                <span className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                  {filteredNotes.length} {filteredNotes.length === 1 ? 'note' : 'notes'}
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {filter.type !== 'trash' && (
                  <>
                    <div className="flex items-center gap-0.5 p-1 rounded-lg bg-slate-100 dark:bg-slate-900 border border-slate-200/60 dark:border-slate-800">
                      {(
                        [
                          { id: 'all', label: 'All' },
                          { id: 'checklists', label: 'Checklists' },
                          { id: 'locked', label: 'Locked' },
                          { id: 'attachments', label: 'Files' },
                        ] as const
                      ).map((tab) => (
                        <button
                          key={tab.id}
                          type="button"
                          onClick={() => setTypeFilter(tab.id)}
                          className={`px-2.5 py-1 rounded-md text-xs font-medium transition-colors whitespace-nowrap ${
                            typeFilter === tab.id
                              ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-white shadow-xs'
                              : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                          }`}
                        >
                          {tab.label}
                        </button>
                      ))}
                    </div>

                    {(searchQuery.trim() || typeFilter !== 'all' || filter.type !== 'all') && (
                      saveViewOpen ? (
                        <form
                          onSubmit={(e) => {
                            e.preventDefault();
                            handleSaveCurrentView();
                          }}
                          className="inline-flex items-center gap-1"
                        >
                          <input
                            type="text"
                            autoFocus
                            value={saveViewName}
                            onChange={(e) => setSaveViewName(e.target.value)}
                            placeholder="View name..."
                            className="h-[34px] w-32 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 text-xs focus:border-blue-500 focus:outline-none"
                          />
                          <button
                            type="submit"
                            className="h-[34px] px-2.5 rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 text-xs font-semibold"
                          >
                            Save
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setSaveViewOpen(false);
                              setSaveViewName('');
                            }}
                            className="h-[34px] px-1.5 text-xs text-slate-500"
                          >
                            Cancel
                          </button>
                        </form>
                      ) : (
                        <button
                          type="button"
                          onClick={() => {
                            setSaveViewName(
                              searchQuery.trim() ||
                                (filter.type === 'folder'
                                  ? getFolderLeafName(filter.folder)
                                  : filter.type === 'tag'
                                  ? `#${filter.tag}`
                                  : viewTitle)
                            );
                            setSaveViewOpen(true);
                          }}
                          className="min-h-[34px] px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-medium text-slate-600 dark:text-slate-300 inline-flex items-center gap-1.5 transition-colors whitespace-nowrap"
                        >
                          <Bookmark className="w-3.5 h-3.5" />
                          <span>Save view</span>
                        </button>
                      )
                    )}

                    <button
                      type="button"
                      onClick={() => {
                        setAutoCleanSelectedIds(undefined);
                        setAutoCleanOpen(true);
                      }}
                      className="min-h-[34px] px-3 py-1 rounded-lg border border-blue-200 dark:border-blue-900 bg-blue-50/70 dark:bg-blue-950/35 hover:bg-blue-100/70 dark:hover:bg-blue-950/60 text-xs font-semibold text-blue-700 dark:text-blue-300 inline-flex items-center gap-1.5 transition-colors whitespace-nowrap"
                    >
                      <Wand2 className="w-3.5 h-3.5" />
                      <span>Auto-Clean All</span>
                    </button>

                    <select
                      aria-label="Sort notes"
                      value={settings.noteSort || 'updated'}
                      onChange={(e) =>
                        setSettings((prev) => ({
                          ...prev,
                          noteSort: e.target.value as NoteSortMode,
                        }))
                      }
                      className="min-h-[34px] px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-xs font-medium text-slate-700 dark:text-slate-200 focus:outline-none"
                    >
                      <option value="updated">Sort: Updated</option>
                      <option value="created">Sort: Created</option>
                      <option value="title">Sort: Title A–Z</option>
                      <option value="folder">Sort: Folder</option>
                    </select>

                    <div className="flex items-center p-0.5 rounded-lg bg-slate-100 dark:bg-slate-900 border border-slate-200/60 dark:border-slate-800">
                      <button
                        type="button"
                        onClick={() => setSettings((prev) => ({ ...prev, viewMode: 'grid' }))}
                        title="Grid view"
                        aria-label="Grid view"
                        className={`p-1.5 rounded-md transition-colors ${
                          settings.viewMode !== 'list'
                            ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-white shadow-xs'
                            : 'text-slate-500 hover:text-slate-800 dark:hover:text-slate-200'
                        }`}
                      >
                        <LayoutGrid className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => setSettings((prev) => ({ ...prev, viewMode: 'list' }))}
                        title="List view"
                        aria-label="List view"
                        className={`p-1.5 rounded-md transition-colors ${
                          settings.viewMode === 'list'
                            ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-white shadow-xs'
                            : 'text-slate-500 hover:text-slate-800 dark:hover:text-slate-200'
                        }`}
                      >
                        <ListIcon className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </>
                )}

                {filter.type === 'trash' && filteredNotes.length > 0 && (
                  <button
                    type="button"
                    onClick={handleEmptyTrash}
                    className="min-h-[38px] px-3 py-1.5 rounded-lg border border-rose-200 dark:border-rose-900 text-xs font-semibold text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 inline-flex items-center gap-1.5"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    Empty Trash
                  </button>
                )}
              </div>
            </div>

            {filteredNotes.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-slate-300 dark:border-slate-800 py-14 px-6 text-center max-w-xl mx-auto space-y-2">
                <p className="font-display text-base font-semibold text-slate-800 dark:text-slate-200">
                  {searchQuery || typeFilter !== 'all'
                    ? 'No matching notes found'
                    : filter.type === 'upcoming'
                    ? 'No upcoming reminders scheduled'
                    : filter.type === 'trash'
                    ? 'Trash is empty'
                    : filter.type === 'archived'
                    ? 'No archived notes'
                    : 'Your DropKeep inbox is ready'}
                </p>
                <p className="text-sm text-slate-500 dark:text-slate-400">
                  {searchQuery || typeFilter !== 'all'
                    ? 'Try clearing your search or switching back to All.'
                    : filter.type === 'upcoming'
                    ? 'Add a due date in Quick Capture or any note editor (e.g., "tomorrow 9am") to see it here.'
                    : filter.type === 'all' || filter.type === 'folder'
                    ? 'Drop a thought, URL, code snippet, or file in the capture bar above — Gemini will auto-sort it into folders and subfolders.'
                    : 'Notes you move here will appear in this view.'}
                </p>
              </div>
            ) : filter.type === 'upcoming' ? (
              <AgendaView notes={filteredNotes} onOpenNote={(n) => setEditingNoteId(n.id)} />
            ) : (
              <div className="space-y-8">
                {pinnedNotes.length > 0 && (
                  <section aria-label="Pinned notes" className="space-y-3">
                    <h2 className="text-xs font-semibold text-slate-500 dark:text-slate-400">
                      Pinned
                    </h2>
                    <VirtualizedNoteGrid
                      notes={pinnedNotes}
                      viewMode={settings.viewMode}
                      isVaultLocked={isVaultLocked}
                      onDecryptAttachmentBlob={decryptAttachmentForPreview}
                      selectionMode={selectedNoteIds.size > 0}
                      selectedNoteIds={selectedNoteIds}
                      onToggleSelect={filter.type !== 'trash' ? toggleSelectNote : () => {}}
                      onOpenNote={(n) => setEditingNoteId(n.id)}
                      onTogglePin={handleTogglePin}
                      onToggleLock={(id) => void handleToggleLock(id)}
                      onToggleArchive={handleToggleArchive}
                      onMoveToTrash={handleMoveToTrash}
                      onRestoreFromTrash={handleRestoreFromTrash}
                      onPermanentDelete={handlePermanentDelete}
                      onToggleCheckbox={handleToggleCheckbox}
                      onSelectFolder={(f) => setFilter({ type: 'folder', folder: f })}
                      onSelectTag={(t) => setFilter({ type: 'tag', tag: t })}
                      onCopyNote={(n) => void handleCopyNote(n)}
                      highlightTerms={highlightTerms}
                      onSnoozeReminder={snoozeNoteReminder}
                      onCompleteRecurring={completeRecurringReminder}
                      trashRetentionDays={settings.trashRetentionDays ?? 7}
                    />
                  </section>
                )}

                {regularNotes.length > 0 && (
                  <section aria-label="Notes" className="space-y-3">
                    {pinnedNotes.length > 0 && (
                      <h2 className="text-xs font-semibold text-slate-500 dark:text-slate-400">
                        Others
                      </h2>
                    )}
                    <VirtualizedNoteGrid
                      notes={regularNotes}
                      viewMode={settings.viewMode}
                      isVaultLocked={isVaultLocked}
                      onDecryptAttachmentBlob={decryptAttachmentForPreview}
                      selectionMode={selectedNoteIds.size > 0}
                      selectedNoteIds={selectedNoteIds}
                      onToggleSelect={filter.type !== 'trash' ? toggleSelectNote : () => {}}
                      onOpenNote={(n) => setEditingNoteId(n.id)}
                      onTogglePin={handleTogglePin}
                      onToggleLock={(id) => void handleToggleLock(id)}
                      onToggleArchive={handleToggleArchive}
                      onMoveToTrash={handleMoveToTrash}
                      onRestoreFromTrash={handleRestoreFromTrash}
                      onPermanentDelete={handlePermanentDelete}
                      onToggleCheckbox={handleToggleCheckbox}
                      onSelectFolder={(f) => setFilter({ type: 'folder', folder: f })}
                      onSelectTag={(t) => setFilter({ type: 'tag', tag: t })}
                      onCopyNote={(n) => void handleCopyNote(n)}
                      highlightTerms={highlightTerms}
                      onSnoozeReminder={snoozeNoteReminder}
                      onCompleteRecurring={completeRecurringReminder}
                      trashRetentionDays={settings.trashRetentionDays ?? 7}
                    />
                  </section>
                )}
              </div>
            )}
          </div>
        </main>
      </div>

      {/* Multi-select Batch Action Bar (M10) */}
      {selectedNoteIds.size > 0 && (
        <div
          role="region"
          aria-label="Batch note actions"
          className="no-print fixed bottom-4 left-1/2 -translate-x-1/2 z-40 w-[96vw] max-w-4xl rounded-2xl border border-slate-300 dark:border-slate-700 bg-white/95 dark:bg-slate-900/95 backdrop-blur-md shadow-2xl px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2"
        >
          <div className="flex items-center gap-2 text-xs font-semibold text-slate-800 dark:text-slate-100">
            <CheckSquare className="w-4 h-4 text-blue-600 dark:text-blue-400" />
            <span className="tabular-nums">{selectedNoteIds.size} selected</span>
            <button
              type="button"
              onClick={() => setSelectedNoteIds(new Set(filteredNotes.map((n) => n.id)))}
              className="text-blue-600 dark:text-blue-400 hover:underline font-medium"
            >
              All
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <div className="flex items-center gap-1">
              <select
                aria-label="Batch destination folder"
                value={batchFolderTarget}
                onChange={(e) => setBatchFolderTarget(e.target.value)}
                className="h-8 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-2 text-xs"
              >
                {sortedFolderNames.map((f) => (
                  <option key={f} value={f}>
                    {f}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={handleBatchMoveFolder}
                className="h-8 px-2.5 rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 text-xs font-semibold"
              >
                Move
              </button>
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                handleBatchAddTag();
              }}
              className="flex items-center gap-1"
            >
              <input
                type="text"
                value={batchTagInput}
                onChange={(e) => setBatchTagInput(e.target.value)}
                placeholder="#tag"
                className="h-8 w-20 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-2 text-xs"
              />
              <button
                type="submit"
                title="Add tag to selected"
                className="h-8 px-2 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium inline-flex items-center gap-1 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <Tag className="w-3.5 h-3.5" />
                Tag
              </button>
              <button
                type="button"
                onClick={handleBatchRemoveTag}
                title="Remove tag from selected"
                className="h-8 px-2 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium inline-flex items-center gap-1 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <MinusCircle className="w-3.5 h-3.5" />
                Untag
              </button>
            </form>

            <button
              type="button"
              onClick={handleBatchAutoClean}
              title="Auto-Clean selected unlocked notes"
              className="h-8 px-2.5 rounded-lg border border-blue-200 dark:border-blue-800 bg-blue-50 dark:bg-blue-950/40 text-xs font-semibold text-blue-700 dark:text-blue-300 inline-flex items-center gap-1 hover:bg-blue-100 dark:hover:bg-blue-950/70"
            >
              <Wand2 className="w-3.5 h-3.5" />
              Clean
            </button>

            <button
              type="button"
              onClick={handleBatchExportPdf}
              title="Print selected notes or save them as PDF"
              className="h-8 px-2.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium inline-flex items-center gap-1 hover:bg-slate-100 dark:hover:bg-slate-800"
            >
              Export PDF
            </button>

            <button
              type="button"
              onClick={() => void handleBatchExportMarkdown()}
              title="Export selected notes as Markdown files"
              className="h-8 px-2.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium inline-flex items-center gap-1 hover:bg-slate-100 dark:hover:bg-slate-800"
            >
              Export .md
            </button>

            <button
              type="button"
              onClick={handleBatchMerge}
              title="Merge selected unlocked notes into one"
              className="h-8 px-2.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium inline-flex items-center gap-1 hover:bg-slate-100 dark:hover:bg-slate-800"
            >
              <GitMerge className="w-3.5 h-3.5" />
              Merge
            </button>

            <button
              type="button"
              onClick={() => handleBatchLock(true)}
              title="Lock selected notes"
              className="h-8 px-2.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium inline-flex items-center gap-1 hover:bg-slate-100 dark:hover:bg-slate-800"
            >
              <Lock className="w-3.5 h-3.5" />
              Lock
            </button>

            <button
              type="button"
              onClick={handleBatchArchive}
              title="Archive selected notes"
              className="h-8 px-2.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium inline-flex items-center gap-1 hover:bg-slate-100 dark:hover:bg-slate-800"
            >
              <Archive className="w-3.5 h-3.5" />
            </button>

            <button
              type="button"
              onClick={handleBatchTrash}
              title="Move selected to Trash"
              className="h-8 px-2.5 rounded-lg border border-rose-200 dark:border-rose-900 text-xs font-medium text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 inline-flex items-center gap-1"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>

            <button
              type="button"
              onClick={() => setSelectedNoteIds(new Set())}
              aria-label="Clear selection"
              className="h-8 px-2 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      {editingNote && (
        <NoteEditorModal
          note={editingNote}
          allNotes={resolvedNotes}
          folders={folders}
          autoRunFormatOnAppend={settings.autoRunFormatOnAppend}
          proxyPin={settings.proxyPin}
          isVaultLocked={isVaultLocked}
          readerFontScale={settings.readerFontScale}
          readerMeasure={settings.readerMeasure}
          onUnlockVault={handleUnlockVault}
          onDecryptAttachmentBlob={decryptAttachmentForPreview}
          onEnsureReminderPermission={ensureNotificationPermission}
          onLoadHistory={async (id) => {
            await hydrateNoteHistory(id);
          }}
          onTranscribeAttachment={async (nid, att) => {
            const blob = await decryptAttachmentForPreview(att);
            if (blob) {
              await transcribeAudioAttachmentAsync(nid, att, blob);
            } else {
              notify('Audio blob could not be read locally.', 'error');
            }
          }}
          onSnoozeReminder={snoozeNoteReminder}
          onCompleteRecurring={completeRecurringReminder}
          onClose={() => setEditingNoteId(null)}
          onSave={(id, updates, reason) => void handleSaveNote(id, updates, reason)}
          onDuplicateNote={handleDuplicateNote}
          onAttachFilesToNote={handleAttachFilesToNote}
          onRestoreVersion={handleRestoreVersion}
          onToggleArchive={handleToggleArchive}
          onMoveToTrash={handleMoveToTrash}
          onSelectNote={(n) => setEditingNoteId(n.id)}
          onNotify={notify}
        />
      )}

      <KnowledgeGraphModal
        open={graphOpen}
        notes={resolvedNotes}
        folders={folders}
        isVaultLocked={isVaultLocked}
        onClose={() => setGraphOpen(false)}
        onSelectNote={(n) => setEditingNoteId(n.id)}
      />

      <CommandPalette
        open={paletteOpen}
        notes={resolvedNotes}
        folders={folders}
        isDarkActive={isDarkActive}
        hasDriveToken={Boolean(driveToken)}
        isVaultConfigured={isVaultConfigured}
        isVaultLocked={isVaultLocked}
        onClose={() => setPaletteOpen(false)}
        onFocusCapture={() => setCaptureFocusSignal((n) => n + 1)}
        onOpenNote={(n) => setEditingNoteId(n.id)}
        onSelectFolder={(f) => setFilter({ type: 'folder', folder: f })}
        onSelectTag={(t) => setFilter({ type: 'tag', tag: t })}
        onViewUpcoming={() => setFilter({ type: 'upcoming' })}
        onAutoSortInbox={() => void handleAutoSortInbox(resolvedNotes)}
        onOpenSmartOrganize={() => void handleOpenSmartOrganize()}
        onOpenAutoClean={() => {
          setAutoCleanSelectedIds(undefined);
          setAutoCleanOpen(true);
        }}
        onOpenImportModal={() => setImportModalOpen(true)}
        onExportZip={() => void handleExportZip()}
        onSyncNow={() => void runDriveSync(false)}
        onToggleTheme={() =>
          setSettings((prev) => ({ ...prev, theme: isDarkActive ? 'light' : 'dark' }))
        }
        onLockVault={handleLockVault}
        onOpenSettings={() => setSettingsOpen(true)}
        onPushBridge={() => void handlePushBridge()}
        onOpenGraph={() => setGraphOpen(true)}
        savedViews={settings.savedViews}
        onApplySavedView={handleApplySavedView}
        onUndo={handleUndo}
        onRedo={handleRedo}
        canUndo={canUndo}
        canRedo={canRedo}
      />

      <SmartOrganizeModal
        open={organizeOpen}
        loading={organizeLoading}
        plan={organizePlan}
        notes={resolvedNotes}
        error={organizeError}
        onRetry={() => void handleOpenSmartOrganize()}
        onClose={() => setOrganizeOpen(false)}
        onApply={handleApplySmartOrganize}
      />

      <AutoCleanModal
        open={autoCleanOpen}
        notes={resolvedNotes}
        folders={folders}
        activeFolderFilter={filter.type === 'folder' ? filter.folder : undefined}
        initialSelectedNoteIds={autoCleanSelectedIds}
        proxyPin={settings.proxyPin}
        onClose={() => {
          setAutoCleanOpen(false);
          setAutoCleanSelectedIds(undefined);
        }}
        onApply={handleApplyAutoClean}
      />

      <SettingsModal
        open={settingsOpen}
        settings={settings}
        notes={notes}
        purgedIds={purgedIds}
        user={googleUser}
        hasDriveToken={Boolean(driveToken)}
        syncing={syncing}
        syncProgress={syncProgress}
        isVaultLocked={isVaultLocked}
        syncConflicts={syncConflicts}
        syncOutbox={syncOutbox}
        quarantinedRecords={quarantinedRecords}
        onClearQuarantine={() => void clearQuarantinedRecords()}
        onClose={() => setSettingsOpen(false)}
        onUpdateSettings={(partial) => setSettings((prev) => ({ ...prev, ...partial }))}
        onSignInGoogle={() => void handleSignInGoogle()}
        onSignOutGoogle={handleSignOutGoogle}
        onSyncNow={() => void runDriveSync(false)}
        onFlushOutbox={() => void flushOutboxNow()}
        onResolveConflict={handleResolveConflict}
        onDismissConflict={(id) =>
          setSyncConflicts((prev) => prev.filter((c) => c.id !== id))
        }
        onSetupVault={handleSetupVault}
        onUnlockVault={handleUnlockVault}
        onRotateVaultPassphrase={handleRotateVaultPassphrase}
        onGenerateRecoveryKit={handleGenerateRecoveryKit}
        onUnlockWithRecovery={handleUnlockWithRecovery}
        onLockVault={handleLockVault}
        onDisableVault={handleDisableVault}
        onPushBridge={handlePushBridge}
        onPullBridge={() => handlePullBridge(false)}
        onExportBackup={handleExportBackup}
        onExportZip={handleExportZip}
        onCleanupStorage={handleCleanupStorage}
        onNotify={notify}
      />

      <ImportModal
        open={importModalOpen}
        importing={importingNotes}
        existingNotes={notes}
        onClose={() => setImportModalOpen(false)}
        onImportFiles={(files, format) => void handleImportFiles(files, format)}
      />

      <ConfirmModal
        open={Boolean(confirmState)}
        title={confirmState?.title || ''}
        description={confirmState?.description || ''}
        confirmLabel={confirmState?.confirmLabel || 'Confirm'}
        onConfirm={() => confirmState?.onConfirm()}
        onCancel={() => setConfirmState(null)}
      />

      <div className="no-print">
        <OfflineIndicator />
      </div>

      <div role="status" aria-live="polite" className="sr-only">
        {toast?.message || ''}
      </div>

      {toast && (
        <div
          className={`no-print fixed bottom-4 right-4 z-50 max-w-sm rounded-xl border px-4 py-2.5 text-xs font-medium shadow-lg transition-transform flex items-center gap-3 ${
            toast.tone === 'error'
              ? 'border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950 text-rose-900 dark:text-rose-200'
              : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-100'
          }`}
        >
          <span className="flex-1">{toast.message}</span>
          {toast.actionLabel && toast.onAction && (
            <button
              type="button"
              onClick={() => {
                const fn = toast.onAction;
                setToast(null);
                fn?.();
              }}
              className="shrink-0 px-2.5 py-1 rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 font-semibold hover:opacity-90"
            >
              {toast.actionLabel}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
