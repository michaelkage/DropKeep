import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronRight,
  Cloud,
  CloudOff,
  Folder as FolderIcon,
  FolderPlus,
  LayoutGrid,
  List as ListIcon,
  Menu,
  Moon,
  RefreshCw,
  Search,
  Settings as SettingsIcon,
  Sparkles,
  Sun,
  Trash2,
  X,
} from 'lucide-react';
import type {
  AppSettings,
  Attachment,
  FolderItem,
  Note,
  NoteVersion,
  SmartOrganizePlan,
} from './types/note';
import {
  consumePendingShareTarget,
  DEFAULT_FOLDERS,
  DEFAULT_SETTINGS,
  deleteAttachmentBlob,
  getAttachmentBlob,
  loadFolders,
  loadNotes,
  loadSettings,
  saveAttachmentBlob,
  saveFolders,
  saveNotes,
  saveSettings,
} from './lib/storage';
import {
  getCachedAccessToken,
  initGoogleAuth,
  refreshTokenWithGis,
  signInWithGoogleDrive,
  signOutGoogle,
  type GoogleSessionUser,
} from './lib/googleAuth';
import { syncWorkspaceWithDrive } from './lib/driveSync';
import {
  backfillEmbeddings,
  classifyNoteFolder,
  generateEmbedding,
  planSmartOrganization,
} from './lib/ai';
import { computeTextHash } from './lib/heuristics';
import {
  ensureFolderHierarchy,
  getAncestorPaths,
  getChecklistStats,
  getFolderLeafName,
  getParentFolder,
  isFolderOrDescendant,
  normalizeFolderPath,
  type NoteSortMode,
  type NoteTypeFilter,
} from './lib/folders';
import { importNotesFromAnyApp, type ImportSourceFormat } from './lib/noteImporters';
import { QuickCaptureBar } from './components/QuickCaptureBar';
import { NoteCard } from './components/NoteCard';
import { NoteEditorModal } from './components/NoteEditorModal';
import { SmartOrganizeModal } from './components/SmartOrganizeModal';
import { SettingsModal } from './components/SettingsModal';
import { ImportModal } from './components/ImportModal';
import { Sidebar, type SidebarFilter } from './components/Sidebar';
import { ConfirmModal } from './components/ConfirmModal';
import { PWAInstallButton } from './components/PWAInstallButton';
import { OfflineIndicator } from './components/OfflineIndicator';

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
  const [notes, setNotes] = useState<Note[]>([]);
  const [folders, setFolders] = useState<FolderItem[]>(DEFAULT_FOLDERS);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [hydrated, setHydrated] = useState(false);

  const [sidebarOpenMobile, setSidebarOpenMobile] = useState(false);
  const [sidebarCollapsedDesktop, setSidebarCollapsedDesktop] = useState(false);
  const [filter, setFilter] = useState<SidebarFilter>({ type: 'all' });
  const [typeFilter, setTypeFilter] = useState<NoteTypeFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');

  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);

  // Smart Organize state
  const [organizeOpen, setOrganizeOpen] = useState(false);
  const [organizeLoading, setOrganizeLoading] = useState(false);
  const [organizePlan, setOrganizePlan] = useState<SmartOrganizePlan | null>(null);
  const [organizeError, setOrganizeError] = useState<string | null>(null);

  // Auto-sorting Inbox state
  const [autoSortingInbox, setAutoSortingInbox] = useState(false);

  // Google Drive Auth & Sync state
  const [googleUser, setGoogleUser] = useState<GoogleSessionUser | null>(null);
  const [driveToken, setDriveToken] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);

  // Import & Backfill state
  const [importModalOpen, setImportModalOpen] = useState(false);
  const [importingNotes, setImportingNotes] = useState(false);
  const [backfillProgress, setBackfillProgress] = useState<{ done: number; total: number } | null>(
    null
  );
  const backfillAbortRef = useRef<AbortController | null>(null);

  // Focus signals for keyboard shortcuts
  const [captureFocusSignal, setCaptureFocusSignal] = useState(0);
  const searchInputRef = useRef<HTMLInputElement>(null);

  // Share Target handoff state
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

  const [toast, setToast] = useState<{ message: string; tone: 'info' | 'error' } | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const notify = useCallback((message: string, tone: 'info' | 'error' = 'info') => {
    setToast({ message, tone });
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 4000);
  }, []);

  const applyTheme = useCallback((theme: AppSettings['theme']) => {
    const prefersDark =
      typeof window !== 'undefined' &&
      window.matchMedia('(prefers-color-scheme: dark)').matches;
    const isDark = theme === 'dark' || (theme === 'system' && prefersDark);
    document.documentElement.classList.toggle('dark', isDark);
    try {
      localStorage.setItem('dropkeep-theme', theme);
    } catch {
      // Ignore storage restriction
    }
  }, []);

  // Initial IndexedDB hydration
  useEffect(() => {
    let active = true;
    (async () => {
      const [loadedNotes, loadedFolders, loadedSettings] = await Promise.all([
        loadNotes(),
        loadFolders(),
        loadSettings(),
      ]);
      if (!active) return;
      setNotes(loadedNotes);
      setFolders(loadedFolders);
      setSettings(loadedSettings);
      applyTheme(loadedSettings.theme);
      setHydrated(true);
    })();
    return () => {
      active = false;
    };
  }, [applyTheme]);

  useEffect(() => {
    applyTheme(settings.theme);
    if (settings.theme !== 'system') return;
    const mql = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => applyTheme('system');
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, [settings.theme, applyTheme]);

  // Persist IndexedDB changes
  useEffect(() => {
    if (!hydrated) return;
    void saveNotes(notes);
  }, [notes, hydrated]);

  useEffect(() => {
    if (!hydrated) return;
    void saveFolders(folders);
  }, [folders, hydrated]);

  useEffect(() => {
    if (!hydrated) return;
    void saveSettings(settings);
  }, [settings, hydrated]);

  // Global keyboard shortcuts ('/' search, 'c' quick capture, 'Escape' close)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isEditable =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);

      if (e.key === 'Escape') {
        if (confirmState) {
          setConfirmState(null);
        } else if (editingNoteId) {
          setEditingNoteId(null);
        } else if (organizeOpen) {
          setOrganizeOpen(false);
        } else if (importModalOpen) {
          setImportModalOpen(false);
        } else if (settingsOpen) {
          setSettingsOpen(false);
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
        setCaptureFocusSignal((n) => n + 1);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [confirmState, editingNoteId, organizeOpen, importModalOpen, settingsOpen, searchQuery]);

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

  // Google Auth initialization
  useEffect(() => {
    const unsub = initGoogleAuth(
      (user, token) => {
        setGoogleUser(user);
        setDriveToken(token);
      },
      () => {
        setGoogleUser(null);
        setDriveToken(null);
      }
    );
    return unsub;
  }, []);

  const notesRef = useRef(notes);
  const foldersRef = useRef(folders);
  const settingsRef = useRef(settings);
  notesRef.current = notes;
  foldersRef.current = folders;
  settingsRef.current = settings;

  const syncInFlightRef = useRef(false);

  const runDriveSync = useCallback(
    async (silent = false) => {
      if (syncInFlightRef.current) return;
      if (!navigator.onLine) {
        if (!silent) notify('Offline — changes are saved locally.', 'info');
        return;
      }

      let token = driveToken || getCachedAccessToken();
      if (!token && googleUser) {
        try {
          token = await refreshTokenWithGis(settingsRef.current.customGisClientId);
          setDriveToken(token);
        } catch {
          if (!silent) notify('Please reconnect Google Drive in Settings.', 'error');
          return;
        }
      }

      if (!token) {
        if (!silent) notify('Sign in with Google to sync to Drive.', 'info');
        return;
      }

      syncInFlightRef.current = true;
      setSyncing(true);
      try {
        const result = await syncWorkspaceWithDrive({
          token,
          localNotes: notesRef.current,
          localFolders: foldersRef.current,
          getLocalBlob: getAttachmentBlob,
          saveLocalBlob: saveAttachmentBlob,
        });
        setNotes(result.mergedNotes);
        setFolders(result.mergedFolders);
        setSettings((prev) => ({ ...prev, lastSyncedAt: result.syncedAt }));
        if (!silent) {
          notify('Synced with Google Drive (DropKeep Sync).');
        }
      } catch (err) {
        if (err instanceof Error && err.message === 'DRIVE_AUTH_EXPIRED') {
          setDriveToken(null);
          if (!silent) notify('Google Drive session expired — please reconnect.', 'error');
        } else if (!silent) {
          notify(err instanceof Error ? err.message : 'Drive sync failed.', 'error');
        }
      } finally {
        syncInFlightRef.current = false;
        setSyncing(false);
      }
    },
    [driveToken, googleUser, notify]
  );

  useEffect(() => {
    if (!hydrated || !driveToken) return;
    const timer = window.setTimeout(() => {
      void runDriveSync(true);
    }, 800);
    return () => window.clearTimeout(timer);
  }, [notes, folders, hydrated, driveToken, runDriveSync]);

  useEffect(() => {
    if (!driveToken) return;
    const onFocus = () => {
      void runDriveSync(true);
    };
    window.addEventListener('focus', onFocus);
    const interval = window.setInterval(() => {
      void runDriveSync(true);
    }, 60_000);
    return () => {
      window.removeEventListener('focus', onFocus);
      window.clearInterval(interval);
    };
  }, [driveToken, runDriveSync]);

  const handleSignInGoogle = async () => {
    try {
      const res = await signInWithGoogleDrive();
      setGoogleUser(res.user);
      setDriveToken(res.accessToken);
      notify(`Connected Google Drive as ${res.user.email}`);
      setTimeout(() => void runDriveSync(false), 150);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Google sign-in cancelled.', 'error');
    }
  };

  const handleSignOutGoogle = () => {
    setConfirmState({
      title: 'Sign out of Google Drive?',
      description:
        'Your local notes remain safe on this device, and cloud sync will pause until you sign back in.',
      confirmLabel: 'Sign out',
      onConfirm: async () => {
        setConfirmState(null);
        await signOutGoogle();
        setGoogleUser(null);
        setDriveToken(null);
        notify('Signed out of Google Drive.');
      },
    });
  };

  const indexNoteEmbeddingAsync = useCallback(
    async (noteId: string, title: string, content: string) => {
      const combined = `${title}\n${content}`.trim();
      if (combined.length < 10 || !navigator.onLine) return;
      try {
        const hash = await computeTextHash(combined);
        const vec = await generateEmbedding(combined, settingsRef.current.proxyPin);
        setNotes((prev) =>
          prev.map((n) =>
            n.id === noteId
              ? { ...n, embedding: vec, embeddingTextHash: hash }
              : n
          )
        );
      } catch {
        // Silent background failure when offline or unconfigured
      }
    },
    []
  );

  // Auto-sort helper for single note (never alters note.content!)
  const autoClassifyNoteAsync = useCallback(
    async (noteId: string, title: string, content: string, tags: string[]) => {
      if (!navigator.onLine || (!title.trim() && !content.trim())) return;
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
        notify(`Auto-sorted into ${targetFolder}`);
      } catch {
        // Keep note safely in Inbox if offline or AI error
      }
    },
    [notify]
  );

  // Create Note
  const handleCreateNote = async (params: {
    title: string;
    content: string;
    folder: string;
    autoSort: boolean;
    isPinned: boolean;
    isLocked: boolean;
    files: File[];
  }) => {
    const now = Date.now();
    const noteId = `note-${now}-${Math.random().toString(36).slice(2, 8)}`;
    const initialFolder = normalizeFolderPath(params.folder || 'Inbox');

    const attachments: Attachment[] = [];
    for (const file of params.files) {
      const attId = `att-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const blobKey = `local-${attId}`;
      await saveAttachmentBlob(blobKey, file);
      attachments.push({
        id: attId,
        name: file.name,
        mimeType: file.type || 'application/octet-stream',
        size: file.size,
        localBlobKey: blobKey,
        createdAt: now,
      });
    }

    const newNote: Note = {
      id: noteId,
      title: params.title,
      content: params.content,
      folder: initialFolder,
      tags: [],
      color: 'default',
      isPinned: params.isPinned,
      isArchived: false,
      isLocked: params.isLocked,
      attachments,
      relatedNoteIds: [],
      history: [],
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };

    setFolders((prev) => ensureFolderHierarchy([initialFolder], prev));
    setNotes((prev) => [newNote, ...prev]);

    if (params.autoSort && (params.title.trim() || params.content.trim())) {
      notify(params.isLocked ? 'Sacred note saved · auto-sorting folder...' : 'Note saved · auto-sorting folder...');
      void autoClassifyNoteAsync(noteId, newNote.title, newNote.content, []);
    } else {
      notify(params.isLocked ? 'Sacred note saved (text locked).' : 'Note saved.');
    }

    void indexNoteEmbeddingAsync(noteId, newNote.title, newNote.content);
  };

  // Batch Auto-Sort Inbox
  const handleAutoSortInbox = async () => {
    const inboxNotes = notes.filter(
      (n) => !n.deletedAt && !n.isArchived && (n.folder || 'Inbox') === 'Inbox'
    );
    if (inboxNotes.length === 0) return;
    if (!navigator.onLine) {
      notify('Connect to the internet to auto-sort Inbox notes.', 'error');
      return;
    }

    setAutoSortingInbox(true);
    let movedCount = 0;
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
        } catch {
          // Continue remaining notes
        }
        await new Promise((r) => setTimeout(r, 200));
      }
      notify(
        movedCount > 0
          ? `Auto-sorted ${movedCount} Inbox ${movedCount === 1 ? 'note' : 'notes'} into folders.`
          : 'Inbox notes reviewed; no moves needed.'
      );
    } finally {
      setAutoSortingInbox(false);
    }
  };

  // Merge Quick Capture draft into an existing note
  const handleMergeIntoNote = async (
    targetNoteId: string,
    payload: { title: string; content: string; files: File[] }
  ) => {
    const now = Date.now();
    const addedAttachments: Attachment[] = [];
    for (const file of payload.files) {
      const attId = `att-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const blobKey = `local-${attId}`;
      await saveAttachmentBlob(blobKey, file);
      addedAttachments.push({
        id: attId,
        name: file.name,
        mimeType: file.type || 'application/octet-stream',
        size: file.size,
        localBlobKey: blobKey,
        createdAt: now,
      });
    }

    let updatedTitle = '';
    let updatedContent = '';

    setNotes((prev) =>
      prev.map((n) => {
        if (n.id !== targetNoteId) return n;
        const snapshot = makeVersion(n, 'merge');
        const addition = [payload.title, payload.content].filter(Boolean).join('\n');
        const nextContent =
          n.content && addition
            ? `${n.content.trimEnd()}\n\n${addition}`
            : n.content || addition;
        updatedTitle = n.title || payload.title;
        updatedContent = nextContent;
        return {
          ...n,
          title: updatedTitle,
          content: nextContent,
          attachments: [...(n.attachments || []), ...addedAttachments],
          history: [snapshot, ...(n.history || [])].slice(0, 40),
          updatedAt: now,
        };
      })
    );

    notify('Merged into existing note (original saved in History).');
    void indexNoteEmbeddingAsync(targetNoteId, updatedTitle, updatedContent);
  };

  const handleSaveNote = (
    noteId: string,
    updates: Partial<Note>,
    historyReason?: NoteVersion['reason']
  ) => {
    const now = Date.now();
    let changedText = false;
    let nextTitle = '';
    let nextContent = '';

    const sanitizedUpdates =
      updates.folder !== undefined
        ? { ...updates, folder: normalizeFolderPath(updates.folder) }
        : updates;

    setNotes((prev) =>
      prev.map((n) => {
        if (n.id !== noteId) return n;
        const titleChanged =
          sanitizedUpdates.title !== undefined && sanitizedUpdates.title !== n.title;
        const contentChanged =
          sanitizedUpdates.content !== undefined && sanitizedUpdates.content !== n.content;
        changedText = titleChanged || contentChanged;

        const nextHistory =
          historyReason && changedText
            ? [makeVersion(n, historyReason), ...(n.history || [])].slice(0, 40)
            : n.history || [];

        nextTitle = sanitizedUpdates.title ?? n.title;
        nextContent = sanitizedUpdates.content ?? n.content;

        return {
          ...n,
          ...sanitizedUpdates,
          history: nextHistory,
          updatedAt: now,
        };
      })
    );

    if (sanitizedUpdates.folder) {
      setFolders((prev) => ensureFolderHierarchy([sanitizedUpdates.folder!], prev));
    }

    if (changedText) {
      void indexNoteEmbeddingAsync(noteId, nextTitle, nextContent);
    }
  };

  const handleRestoreVersion = (noteId: string, version: NoteVersion) => {
    const now = Date.now();
    setNotes((prev) =>
      prev.map((n) => {
        if (n.id !== noteId) return n;
        const snapshot = makeVersion(n, 'restore');
        return {
          ...n,
          title: version.title,
          content: version.content,
          history: [snapshot, ...(n.history || [])].slice(0, 40),
          updatedAt: now,
        };
      })
    );
    notify('Restored previous version.');
    void indexNoteEmbeddingAsync(noteId, version.title, version.content);
  };

  const handleTogglePin = (noteId: string) => {
    setNotes((prev) =>
      prev.map((n) =>
        n.id === noteId ? { ...n, isPinned: !n.isPinned, updatedAt: Date.now() } : n
      )
    );
  };

  const handleToggleLock = (noteId: string) => {
    setNotes((prev) =>
      prev.map((n) =>
        n.id === noteId ? { ...n, isLocked: !n.isLocked, updatedAt: Date.now() } : n
      )
    );
  };

  const handleToggleArchive = (noteId: string) => {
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
    setNotes((prev) =>
      prev.map((n) =>
        n.id === noteId
          ? { ...n, deletedAt: now, isPinned: false, updatedAt: now }
          : n
      )
    );
    notify('Moved note to Trash.');
  };

  const handleRestoreFromTrash = (noteId: string) => {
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
        for (const att of note.attachments || []) {
          if (att.localBlobKey) {
            await deleteAttachmentBlob(att.localBlobKey);
          }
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
        for (const n of trashed) {
          for (const att of n.attachments || []) {
            if (att.localBlobKey) await deleteAttachmentBlob(att.localBlobKey);
          }
        }
        setNotes((prev) => prev.filter((n) => !n.deletedAt));
        notify('Trash emptied.');
      },
    });
  };

  const handleToggleCheckbox = (noteId: string, lineIndex: number) => {
    const target = notes.find((n) => n.id === noteId);
    if (!target || target.isLocked) return;
    const lines = target.content.split('\n');
    const line = lines[lineIndex];
    if (!line) return;
    lines[lineIndex] = line.replace(
      /^(\s*-\s+\[)([ xX])(\]\s+.*)$/,
      (_, pre, state, post) => `${pre}${state.toLowerCase() === 'x' ? ' ' : 'x'}${post}`
    );
    handleSaveNote(noteId, { content: lines.join('\n') });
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
        notify(`Folder removed; notes moved to ${fallbackParent}.`);
      },
    });
  };

  const handleCopyNote = async (note: Note) => {
    const text = note.title.trim() ? `${note.title.trim()}\n\n${note.content}` : note.content;
    await navigator.clipboard.writeText(text);
    notify('Copied note to clipboard.');
  };

  const handleExportBackup = () => {
    const payload = {
      app: 'DropKeep',
      version: 1,
      exportedAt: new Date().toISOString(),
      folders,
      notes,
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

  // Backfill embeddings queue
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
        notify(`Indexed ${count} notes for semantic duplicate detection.`);
      }
    },
    [notify]
  );

  const handleImportFiles = async (files: FileList, format: ImportSourceFormat) => {
    setImportingNotes(true);
    try {
      const result = await importNotesFromAnyApp(files, notes, format);
      if (result.importedNotes.length === 0) {
        notify(
          result.skippedDuplicates > 0
            ? `No new notes added (${result.skippedDuplicates} duplicates skipped).`
            : 'No compatible notes found in the selected files.'
        );
        return;
      }

      const nextNotes = [...result.importedNotes, ...notes];
      setNotes(nextNotes);
      if (result.newFolders.length > 0) {
        setFolders((prev) => ensureFolderHierarchy(result.newFolders, prev));
      }

      notify(
        `Imported ${result.importedNotes.length} notes from ${result.formatDetected} (${result.importedAttachments} files, ${result.skippedDuplicates} duplicates skipped).`
      );

      void startBackfill(nextNotes);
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
        notes,
        folders: folderNames,
        proxyPin: settings.proxyPin,
      });
      setOrganizePlan(plan);
    } catch (err) {
      setOrganizeError(err instanceof Error ? err.message : 'Smart Organize failed.');
    } finally {
      setOrganizeLoading(false);
    }
  };

  const handleApplySmartOrganize = (selected: SmartOrganizePlan) => {
    const now = Date.now();
    const newFolderPaths: string[] = [];
    const lockedSet = new Set(notes.filter((n) => n.isLocked).map((n) => n.id));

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

  // Filtered & sorted notes
  const filteredNotes = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const matched = notes.filter((n) => {
      if (filter.type === 'trash') {
        if (!n.deletedAt) return false;
      } else if (filter.type === 'archived') {
        if (n.deletedAt || !n.isArchived) return false;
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

      if (!q) return true;
      return (
        n.title.toLowerCase().includes(q) ||
        n.content.toLowerCase().includes(q) ||
        n.folder.toLowerCase().includes(q) ||
        n.tags.some((t) => t.toLowerCase().includes(q))
      );
    });

    const sortMode = settings.noteSort || 'updated';
    return [...matched].sort((a, b) => {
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
  }, [notes, filter, typeFilter, searchQuery, settings.noteSort]);

  const pinnedNotes = useMemo(
    () =>
      filter.type === 'trash' || filter.type === 'archived'
        ? []
        : filteredNotes.filter((n) => n.isPinned),
    [filteredNotes, filter.type]
  );

  const regularNotes = useMemo(
    () =>
      filter.type === 'trash' || filter.type === 'archived'
        ? filteredNotes
        : filteredNotes.filter((n) => !n.isPinned),
    [filteredNotes, filter.type]
  );

  const editingNote = useMemo(
    () => (editingNoteId ? notes.find((n) => n.id === editingNoteId) || null : null),
    [notes, editingNoteId]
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
      : filter.type === 'folder'
      ? getFolderLeafName(filter.folder)
      : filter.type === 'tag'
      ? `#${filter.tag}`
      : filter.type === 'archived'
      ? 'Archived'
      : 'Trash';

  const containerClass =
    settings.viewMode === 'list'
      ? 'flex flex-col gap-2.5 max-w-4xl'
      : 'grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4 items-start';

  const [inlineSubfolderOpen, setInlineSubfolderOpen] = useState(false);
  const [inlineSubfolderName, setInlineSubfolderName] = useState('');

  return (
    <div className="min-h-screen flex flex-col bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100">
      {/* Top Bar */}
      <header className="sticky top-0 z-30 h-16 border-b border-slate-200 dark:border-slate-800 bg-white/90 dark:bg-slate-950/90 backdrop-blur-md px-3 sm:px-5 flex items-center justify-between gap-3">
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
            href="/"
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
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            ref={searchInputRef}
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search notes, folders, #tags ( / )"
            className="w-full min-h-[40px] pl-9 pr-8 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-100/70 dark:bg-slate-900 text-sm text-slate-800 dark:text-slate-100 placeholder:text-slate-400 focus:bg-white dark:focus:bg-slate-950 focus:border-blue-500 focus:outline-none transition-colors"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              aria-label="Clear search"
              className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-700"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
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
      <div className="flex-1 flex">
        <Sidebar
          openMobile={sidebarOpenMobile}
          onCloseMobile={() => setSidebarOpenMobile(false)}
          collapsedDesktop={sidebarCollapsedDesktop}
          filter={filter}
          onSelectFilter={setFilter}
          notes={notes}
          folders={folders}
          folderSort={settings.folderSort || 'alpha'}
          onChangeFolderSort={(mode) => setSettings((prev) => ({ ...prev, folderSort: mode }))}
          onCreateFolder={handleCreateFolder}
          onDeleteFolder={handleDeleteFolder}
          onAutoSortInbox={() => void handleAutoSortInbox()}
          autoSortingInbox={autoSortingInbox}
          onOpenImportModal={() => setImportModalOpen(true)}
          importingNotes={importingNotes}
          backfillProgress={backfillProgress}
          onTriggerBackfill={() => void startBackfill(notes)}
        />

        <main className="flex-1 min-w-0 px-4 sm:px-6 lg:px-8 py-6 space-y-6">
          {filter.type !== 'trash' && (
            <QuickCaptureBar
              notes={notes}
              folders={folders}
              activeFolderFilter={filter.type === 'folder' ? filter.folder : 'ALL'}
              autoSortOnCapture={settings.autoSortOnCapture}
              proxyPin={settings.proxyPin}
              focusSignal={captureFocusSignal}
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
                <h1 className="font-display text-lg font-semibold text-slate-900 dark:text-slate-100">
                  {viewTitle}
                </h1>
                <span className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                  {filteredNotes.length} {filteredNotes.length === 1 ? 'note' : 'notes'}
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {filter.type !== 'trash' && (
                  <>
                    {/* Type filter tabs */}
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

                    {/* Note sort dropdown */}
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

                    {/* Grid / List Toggle */}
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
                    : filter.type === 'trash'
                    ? 'Trash is empty'
                    : filter.type === 'archived'
                    ? 'No archived notes'
                    : 'Your DropKeep inbox is ready'}
                </p>
                <p className="text-sm text-slate-500 dark:text-slate-400">
                  {searchQuery || typeFilter !== 'all'
                    ? 'Try clearing your search or switching back to All.'
                    : filter.type === 'all' || filter.type === 'folder'
                    ? 'Drop a thought, URL, code snippet, or file in the capture bar above — Gemini will auto-sort it into folders and subfolders.'
                    : 'Notes you move here will appear in this view.'}
                </p>
              </div>
            ) : (
              <div className="space-y-8">
                {pinnedNotes.length > 0 && (
                  <section aria-label="Pinned notes" className="space-y-3">
                    <h2 className="text-xs font-semibold text-slate-500 dark:text-slate-400">
                      Pinned
                    </h2>
                    <div className={containerClass}>
                      {pinnedNotes.map((note) => (
                        <NoteCard
                          key={note.id}
                          note={note}
                          viewMode={settings.viewMode}
                          onOpen={(n) => setEditingNoteId(n.id)}
                          onTogglePin={handleTogglePin}
                          onToggleLock={handleToggleLock}
                          onToggleArchive={handleToggleArchive}
                          onMoveToTrash={handleMoveToTrash}
                          onRestoreFromTrash={handleRestoreFromTrash}
                          onPermanentDelete={handlePermanentDelete}
                          onToggleCheckbox={handleToggleCheckbox}
                          onSelectFolder={(f) => setFilter({ type: 'folder', folder: f })}
                          onSelectTag={(t) => setFilter({ type: 'tag', tag: t })}
                          onCopyNote={(n) => void handleCopyNote(n)}
                        />
                      ))}
                    </div>
                  </section>
                )}

                {regularNotes.length > 0 && (
                  <section aria-label="Notes" className="space-y-3">
                    {pinnedNotes.length > 0 && (
                      <h2 className="text-xs font-semibold text-slate-500 dark:text-slate-400">
                        Others
                      </h2>
                    )}
                    <div className={containerClass}>
                      {regularNotes.map((note) => (
                        <NoteCard
                          key={note.id}
                          note={note}
                          viewMode={settings.viewMode}
                          onOpen={(n) => setEditingNoteId(n.id)}
                          onTogglePin={handleTogglePin}
                          onToggleLock={handleToggleLock}
                          onToggleArchive={handleToggleArchive}
                          onMoveToTrash={handleMoveToTrash}
                          onRestoreFromTrash={handleRestoreFromTrash}
                          onPermanentDelete={handlePermanentDelete}
                          onToggleCheckbox={handleToggleCheckbox}
                          onSelectFolder={(f) => setFilter({ type: 'folder', folder: f })}
                          onSelectTag={(t) => setFilter({ type: 'tag', tag: t })}
                          onCopyNote={(n) => void handleCopyNote(n)}
                        />
                      ))}
                    </div>
                  </section>
                )}
              </div>
            )}
          </div>
        </main>
      </div>

      {editingNote && (
        <NoteEditorModal
          note={editingNote}
          allNotes={notes}
          folders={folders}
          autoRunFormatOnAppend={settings.autoRunFormatOnAppend}
          proxyPin={settings.proxyPin}
          onClose={() => setEditingNoteId(null)}
          onSave={handleSaveNote}
          onRestoreVersion={handleRestoreVersion}
          onToggleArchive={handleToggleArchive}
          onMoveToTrash={handleMoveToTrash}
          onSelectNote={(n) => setEditingNoteId(n.id)}
          onNotify={notify}
        />
      )}

      <SmartOrganizeModal
        open={organizeOpen}
        loading={organizeLoading}
        plan={organizePlan}
        notes={notes}
        error={organizeError}
        onClose={() => setOrganizeOpen(false)}
        onApply={handleApplySmartOrganize}
      />

      <SettingsModal
        open={settingsOpen}
        settings={settings}
        user={googleUser}
        hasDriveToken={Boolean(driveToken)}
        syncing={syncing}
        onClose={() => setSettingsOpen(false)}
        onUpdateSettings={(partial) => setSettings((prev) => ({ ...prev, ...partial }))}
        onSignInGoogle={() => void handleSignInGoogle()}
        onSignOutGoogle={handleSignOutGoogle}
        onSyncNow={() => void runDriveSync(false)}
        onExportBackup={handleExportBackup}
      />

      <ImportModal
        open={importModalOpen}
        importing={importingNotes}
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

      <OfflineIndicator />

      {toast && (
        <div
          role="status"
          className={`fixed bottom-4 right-4 z-50 max-w-sm rounded-xl border px-4 py-2.5 text-xs font-medium shadow-lg transition-transform ${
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
