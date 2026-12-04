import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AppSettings,
  FolderItem,
  Note,
  OfflineAiTask,
  SyncConflictRecord,
  SyncOutboxItem,
} from '../types/note';
import {
  DEFAULT_FOLDERS,
  DEFAULT_SETTINGS,
  loadFolders,
  loadNotes,
  loadOfflineAiQueue,
  loadPurgedIds,
  loadSettings,
  loadSyncConflicts,
  loadSyncOutbox,
  saveFolders,
  saveNotes,
  saveOfflineAiQueue,
  savePurgedIds,
  saveSettings,
  saveSyncConflicts,
  saveSyncOutbox,
} from '../lib/storage';

export function useWorkspaceStore() {
  const [notes, setNotes] = useState<Note[]>([]);
  const [folders, setFolders] = useState<FolderItem[]>(DEFAULT_FOLDERS);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [purgedIds, setPurgedIds] = useState<Record<string, number>>({});
  const [syncOutbox, setSyncOutbox] = useState<SyncOutboxItem[]>([]);
  const [syncConflicts, setSyncConflicts] = useState<SyncConflictRecord[]>([]);
  const [offlineAiQueue, setOfflineAiQueue] = useState<OfflineAiTask[]>([]);
  const [hydrated, setHydrated] = useState(false);

  const notesRef = useRef(notes);
  const foldersRef = useRef(folders);
  const settingsRef = useRef(settings);
  const purgedRef = useRef(purgedIds);
  const outboxRef = useRef(syncOutbox);
  const offlineAiQueueRef = useRef(offlineAiQueue);

  notesRef.current = notes;
  foldersRef.current = folders;
  settingsRef.current = settings;
  purgedRef.current = purgedIds;
  outboxRef.current = syncOutbox;
  offlineAiQueueRef.current = offlineAiQueue;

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
      ] = await Promise.all([
        loadNotes(),
        loadFolders(),
        loadSettings(),
        loadPurgedIds(),
        loadSyncOutbox(),
        loadSyncConflicts(),
        loadOfflineAiQueue(),
      ]);
      if (!active) return;
      setNotes(loadedNotes);
      setFolders(loadedFolders);
      setSettings(loadedSettings);
      setPurgedIds(loadedPurged);
      setSyncOutbox(loadedOutbox);
      setSyncConflicts(loadedConflicts);
      setOfflineAiQueue(loadedOfflineAi);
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
