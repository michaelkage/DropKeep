import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AppSettings,
  FolderItem,
  Note,
  OfflineAiTask,
  QuarantinedRecord,
  SyncConflictRecord,
  SyncOutboxItem,
} from '../types/note';
import {
  DEFAULT_FOLDERS,
  DEFAULT_SETTINGS,
  loadFolders,
  loadNoteHistory,
  loadNotes,
  loadOfflineAiQueue,
  loadPurgedIds,
  loadQuarantinedRecords,
  loadSettings,
  loadSyncConflicts,
  loadSyncOutbox,
  saveFolders,
  saveNotes,
  saveOfflineAiQueue,
  savePurgedIds,
  saveQuarantinedRecords,
  saveSettings,
  saveSyncConflicts,
  saveSyncOutbox,
  getActiveStorageProfile,
  setActiveStorageProfile,
  ACTIVE_STORAGE_PROFILE_STORAGE_KEY,
} from '../lib/storage';

const SYNC_CHANNEL_NAME = 'dropkeep-workspace-sync';
const NOTES_SAVE_DEBOUNCE_MS = 350;

export function useWorkspaceStore() {
  const [notes, setNotes] = useState<Note[]>([]);
  const [folders, setFolders] = useState<FolderItem[]>(DEFAULT_FOLDERS);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [purgedIds, setPurgedIds] = useState<Record<string, number>>({});
  const [syncOutbox, setSyncOutbox] = useState<SyncOutboxItem[]>([]);
  const [syncConflicts, setSyncConflicts] = useState<SyncConflictRecord[]>([]);
  const [offlineAiQueue, setOfflineAiQueue] = useState<OfflineAiTask[]>([]);
  const [quarantinedRecords, setQuarantinedRecords] = useState<QuarantinedRecord[]>([]);
  const [hydrated, setHydrated] = useState(false);

  const notesRef = useRef(notes);
  const foldersRef = useRef(folders);
  const settingsRef = useRef(settings);
  const purgedRef = useRef(purgedIds);
  const outboxRef = useRef(syncOutbox);
  const offlineAiQueueRef = useRef(offlineAiQueue);

  const tabIdRef = useRef(`tab-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  const broadcastRef = useRef<BroadcastChannel | null>(null);
  const suppressBroadcastRef = useRef(false);
  const pendingNotesTimerRef = useRef<number | null>(null);
  const pendingNotesDirtyRef = useRef(false);

  notesRef.current = notes;
  foldersRef.current = folders;
  settingsRef.current = settings;
  purgedRef.current = purgedIds;
  outboxRef.current = syncOutbox;
  offlineAiQueueRef.current = offlineAiQueue;

  const postSyncEvent = useCallback((type: 'notes-updated' | 'folders-updated' | 'settings-updated') => {
    if (suppressBroadcastRef.current) return;
    try {
      broadcastRef.current?.postMessage({
        type,
        tabId: tabIdRef.current,
        profileId: getActiveStorageProfile(),
        updatedAt: Date.now(),
      });
    } catch {
      // Ignore closed channel errors
    }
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

  useEffect(() => {
    let active = true;
    (async () => {
      const [
        loadedNotes,
        loadedFolders,
        loadedSettings,
        loadedPurged,
        loadedOutbox,
        loadedConflicts,
        loadedOfflineAi,
        loadedQuarantine,
      ] = await Promise.all([
        loadNotes(),
        loadFolders(),
        loadSettings(),
        loadPurgedIds(),
        loadSyncOutbox(),
        loadSyncConflicts(),
        loadOfflineAiQueue(),
        loadQuarantinedRecords(),
      ]);
      if (!active) return;
      setNotes(loadedNotes);
      setFolders(loadedFolders);
      setSettings(loadedSettings);
      setPurgedIds(loadedPurged);
      setSyncOutbox(loadedOutbox);
      setSyncConflicts(loadedConflicts);
      setOfflineAiQueue(loadedOfflineAi);
      setQuarantinedRecords(loadedQuarantine);
      applyTheme(loadedSettings.theme);
      setHydrated(true);
    })();
    return () => {
      active = false;
    };
  }, [applyTheme]);

  // Cross-tab synchronization via BroadcastChannel
  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return;
    const channel = new BroadcastChannel(SYNC_CHANNEL_NAME);
    broadcastRef.current = channel;

    channel.onmessage = async (event: MessageEvent) => {
      const payload = event.data as { type?: string; tabId?: string; profileId?: string } | null;
      if (
        !payload ||
        payload.tabId === tabIdRef.current ||
        (payload.profileId && payload.profileId !== getActiveStorageProfile())
      ) return;
      suppressBroadcastRef.current = true;
      try {
        if (payload.type === 'notes-updated') {
          const freshNotes = await loadNotes();
          setNotes(freshNotes);
        } else if (payload.type === 'folders-updated') {
          const freshFolders = await loadFolders();
          setFolders(freshFolders);
        } else if (payload.type === 'settings-updated') {
          const freshSettings = await loadSettings();
          setSettings(freshSettings);
        }
      } finally {
        window.setTimeout(() => {
          suppressBroadcastRef.current = false;
        }, 50);
      }
    };

    return () => {
      channel.close();
      if (broadcastRef.current === channel) {
        broadcastRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    applyTheme(settings.theme);
    if (settings.theme !== 'system') return;
    const mql = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => applyTheme('system');
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, [settings.theme, applyTheme]);

  const flushPendingNotesSave = useCallback(async () => {
    if (pendingNotesTimerRef.current !== null) {
      window.clearTimeout(pendingNotesTimerRef.current);
      pendingNotesTimerRef.current = null;
    }
    if (!pendingNotesDirtyRef.current) return;
    pendingNotesDirtyRef.current = false;
    await saveNotes(notesRef.current);
    postSyncEvent('notes-updated');
  }, [postSyncEvent]);

  /**
   * Flushes the current profile before switching namespaces, then clears every
   * in-memory workspace collection before hydrating the destination profile.
   * Provider identity must be converted to a stable provider:subject profile ID.
   */
  const switchStorageProfile = useCallback(async (profileId: string) => {
    if (profileId === getActiveStorageProfile()) return;

    await flushPendingNotesSave();
    await Promise.all([
      saveFolders(foldersRef.current),
      saveSettings(settingsRef.current),
      savePurgedIds(purgedRef.current),
      saveSyncOutbox(outboxRef.current),
      saveSyncConflicts(syncConflicts),
      saveOfflineAiQueue(offlineAiQueueRef.current),
      saveQuarantinedRecords(quarantinedRecords),
    ]);

    pendingNotesDirtyRef.current = false;
    if (pendingNotesTimerRef.current !== null) {
      window.clearTimeout(pendingNotesTimerRef.current);
      pendingNotesTimerRef.current = null;
    }

    setHydrated(false);
    setNotes([]);
    setFolders(DEFAULT_FOLDERS);
    setSettings(DEFAULT_SETTINGS);
    setPurgedIds({});
    setSyncOutbox([]);
    setSyncConflicts([]);
    setOfflineAiQueue([]);
    setQuarantinedRecords([]);

    setActiveStorageProfile(profileId);

    const [
      loadedNotes,
      loadedFolders,
      loadedSettings,
      loadedPurged,
      loadedOutbox,
      loadedConflicts,
      loadedOfflineAi,
      loadedQuarantine,
    ] = await Promise.all([
      loadNotes(),
      loadFolders(),
      loadSettings(),
      loadPurgedIds(),
      loadSyncOutbox(),
      loadSyncConflicts(),
      loadOfflineAiQueue(),
      loadQuarantinedRecords(),
    ]);

    setNotes(loadedNotes);
    setFolders(loadedFolders);
    setSettings(loadedSettings);
    setPurgedIds(loadedPurged);
    setSyncOutbox(loadedOutbox);
    setSyncConflicts(loadedConflicts);
    setOfflineAiQueue(loadedOfflineAi);
    setQuarantinedRecords(loadedQuarantine);
    applyTheme(loadedSettings.theme);
    setHydrated(true);
  }, [
    applyTheme,
    flushPendingNotesSave,
    quarantinedRecords,
    syncConflicts,
  ]);

  // Keep other open tabs on the same profile without ever merging their state.
  useEffect(() => {
    const onStorageProfileChange = (event: StorageEvent) => {
      if (
        event.key !== ACTIVE_STORAGE_PROFILE_STORAGE_KEY ||
        !event.newValue ||
        event.newValue === getActiveStorageProfile()
      ) return;
      void switchStorageProfile(event.newValue);
    };
    window.addEventListener('storage', onStorageProfileChange);
    return () => window.removeEventListener('storage', onStorageProfileChange);
  }, [switchStorageProfile]);

  useEffect(() => {
    if (!hydrated) return;
    pendingNotesDirtyRef.current = true;
    if (pendingNotesTimerRef.current !== null) {
      window.clearTimeout(pendingNotesTimerRef.current);
    }
    pendingNotesTimerRef.current = window.setTimeout(() => {
      pendingNotesTimerRef.current = null;
      if (!pendingNotesDirtyRef.current) return;
      pendingNotesDirtyRef.current = false;
      void saveNotes(notesRef.current).then(() => postSyncEvent('notes-updated'));
    }, NOTES_SAVE_DEBOUNCE_MS);
  }, [notes, hydrated, postSyncEvent]);

  useEffect(() => {
    if (!hydrated) return;
    const onBeforeUnload = () => {
      if (pendingNotesDirtyRef.current) {
        void flushPendingNotesSave();
      }
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden' && pendingNotesDirtyRef.current) {
        void flushPendingNotesSave();
      }
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    window.addEventListener('pagehide', onBeforeUnload);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      window.removeEventListener('pagehide', onBeforeUnload);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      if (pendingNotesDirtyRef.current) {
        void flushPendingNotesSave();
      }
    };
  }, [hydrated, flushPendingNotesSave]);

  useEffect(() => {
    if (!hydrated) return;
    void saveFolders(folders).then(() => postSyncEvent('folders-updated'));
  }, [folders, hydrated, postSyncEvent]);

  useEffect(() => {
    if (!hydrated) return;
    void saveSettings(settings).then(() => postSyncEvent('settings-updated'));
  }, [settings, hydrated, postSyncEvent]);

  useEffect(() => {
    if (!hydrated) return;
    void savePurgedIds(purgedIds);
  }, [purgedIds, hydrated]);

  useEffect(() => {
    if (!hydrated) return;
    void saveSyncOutbox(syncOutbox);
  }, [syncOutbox, hydrated]);

  useEffect(() => {
    if (!hydrated) return;
    void saveSyncConflicts(syncConflicts);
  }, [syncConflicts, hydrated]);

  useEffect(() => {
    if (!hydrated) return;
    void saveOfflineAiQueue(offlineAiQueue);
  }, [offlineAiQueue, hydrated]);

  const appendQuarantinedRecords = useCallback(async (items: QuarantinedRecord[]) => {
    if (items.length === 0) return;
    setQuarantinedRecords((prev) => {
      const next = [...items, ...prev].slice(0, 100);
      void saveQuarantinedRecords(next);
      return next;
    });
  }, []);

  const clearQuarantinedRecords = useCallback(async () => {
    setQuarantinedRecords([]);
    await saveQuarantinedRecords([]);
  }, []);

  const hydrateNoteHistory = useCallback(async (noteId: string) => {
    const history = await loadNoteHistory(noteId);
    if (history.length > 0) {
      setNotes((prev) =>
        prev.map((n) => (n.id === noteId ? { ...n, history, historyCount: history.length } : n))
      );
    }
    return history;
  }, []);

  const enqueueOfflineAiTask = useCallback(
    (task: Omit<OfflineAiTask, 'id' | 'createdAt' | 'attempts'>) => {
      setOfflineAiQueue((prev) => {
        const duplicate = prev.some(
          (t) =>
            t.kind === task.kind &&
            t.noteId === task.noteId &&
            (t.attachmentId || '') === (task.attachmentId || '')
        );
        if (duplicate) return prev;
        return [
          ...prev,
          {
            ...task,
            id: `aiq-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            createdAt: Date.now(),
            attempts: 0,
          },
        ].slice(-200);
      });
    },
    []
  );

  return {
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
    flushPendingNotesSave,
    switchStorageProfile,
    storageProfileId: getActiveStorageProfile(),
    enqueueOfflineAiTask,
    hydrated,
    notesRef,
    foldersRef,
    settingsRef,
    purgedRef,
    outboxRef,
    offlineAiQueueRef,
  };
}
