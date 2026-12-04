import { useCallback, useEffect, useRef, useState } from 'react';
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import type {
  AppSettings,
  FolderItem,
  Note,
  QuarantinedRecord,
  SyncConflictRecord,
  SyncOutboxItem,
} from '../types/note';
import {
  getCachedAccessToken,
  initGoogleAuth,
  refreshTokenWithGis,
  signInWithGoogleDrive,
  signOutGoogle,
  type GoogleSessionUser,
} from '../lib/googleAuth';
import {
  flushOutboxItems,
  mergeFoldersLWW,
  mergeNotesLWW,
  resolveSyncConflict,
  syncWorkspaceWithDrive,
} from '../lib/driveSync';
import { decryptVaultText } from '../lib/cryptoVault';
import { getAttachmentBlob, saveAttachmentBlob } from '../lib/storage';

interface UseDriveSyncParams {
  hydrated: boolean;
  notes: Note[];
  folders: FolderItem[];
  notesRef: MutableRefObject<Note[]>;
  foldersRef: MutableRefObject<FolderItem[]>;
  settingsRef: MutableRefObject<AppSettings>;
  purgedRef: MutableRefObject<Record<string, number>>;
  outboxRef: MutableRefObject<SyncOutboxItem[]>;
  vaultPassRef: MutableRefObject<string | null>;
  setNotes: Dispatch<SetStateAction<Note[]>>;
  setFolders: Dispatch<SetStateAction<FolderItem[]>>;
  setSettings: Dispatch<SetStateAction<AppSettings>>;
  setPurgedIds: Dispatch<SetStateAction<Record<string, number>>>;
  setSyncOutbox: Dispatch<SetStateAction<SyncOutboxItem[]>>;
  setSyncConflicts: Dispatch<SetStateAction<SyncConflictRecord[]>>;
  setDecryptedContents: Dispatch<SetStateAction<Record<string, string>>>;
  onQuarantineRecords?: (records: QuarantinedRecord[]) => void;
  onRequestConfirm: (state: {
    title: string;
    description: string;
    confirmLabel: string;
    onConfirm: () => void;
  } | null) => void;
  notify: (
    message: string,
    tone?: 'info' | 'error',
    action?: { label: string; onClick: () => void }
  ) => void;
}

export function useDriveSync({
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
  onQuarantineRecords,
  onRequestConfirm,
  notify,
}: UseDriveSyncParams) {
  const [googleUser, setGoogleUser] = useState<GoogleSessionUser | null>(null);
  const [driveToken, setDriveToken] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [syncProgress, setSyncProgress] = useState<{
    stage: string;
    completed: number;
    total: number;
  } | null>(null);

  const syncInFlightRef = useRef(false);
  const backoffTimerRef = useRef<number | null>(null);
  const syncFailuresRef = useRef(0);
  const ignoreSelfBridgeUntilRef = useRef(0);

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

  const registerBackgroundSync = useCallback(async () => {
    try {
      if ('serviceWorker' in navigator && 'SyncManager' in window) {
        const reg = await navigator.serviceWorker.ready;
        const syncMgr = (reg as ServiceWorkerRegistration & {
          sync?: { register: (tag: string) => Promise<void> };
        }).sync;
        await syncMgr?.register('dropkeep-sync');
      }
    } catch {
      // Optional
    }
  }, []);

  const flushOutboxNow = useCallback(async () => {
    const token = driveToken || getCachedAccessToken();
    if (!token || outboxRef.current.length === 0 || !navigator.onLine) return;
    try {
      const res = await flushOutboxItems({
        token,
        outbox: outboxRef.current,
        notes: notesRef.current.filter((note) => !note.isLocalOnly),
        getLocalBlob: getAttachmentBlob,
        vaultPassphrase: vaultPassRef.current,
        vaultSalt: settingsRef.current.vaultSalt,
      });
      setSyncOutbox(res.remaining);

      if (res.uploadedAttachments.length > 0) {
        const byAttId = new Map(res.uploadedAttachments.map((u) => [u.attachmentId, u.driveFileId]));
        setNotes((prev) =>
          prev.map((n) => ({
            ...n,
            attachments: (n.attachments || []).map((a) =>
              byAttId.has(a.id) ? { ...a, driveFileId: byAttId.get(a.id) } : a
            ),
          }))
        );
      }

      if (res.deletedCount > 0 || res.uploadedAttachments.length > 0) {
        notify(
          `Outbox flushed (${res.uploadedAttachments.length} attachments uploaded, ${res.deletedCount} Drive files removed).`
        );
      }
    } catch {
      // Retained in outbox with exponential backoff
    }
  }, [driveToken, notesRef, notify, outboxRef, setNotes, setSyncOutbox, settingsRef, vaultPassRef]);

  const runDriveSync = useCallback(
    async (silent = false) => {
      if (syncInFlightRef.current) return;
      if (!navigator.onLine) {
        await registerBackgroundSync();
        if (!silent) notify('Offline — changes queued safely for next connection.', 'info');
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
        if (outboxRef.current.length > 0) {
          const outboxRes = await flushOutboxItems({
            token,
            outbox: outboxRef.current,
            notes: notesRef.current.filter((note) => !note.isLocalOnly),
            getLocalBlob: getAttachmentBlob,
            vaultPassphrase: vaultPassRef.current,
            vaultSalt: settingsRef.current.vaultSalt,
          });
          setSyncOutbox(outboxRes.remaining);
        }

        const result = await syncWorkspaceWithDrive({
          token,
          localNotes: notesRef.current.filter((note) => !note.isLocalOnly),
          localFolders: foldersRef.current,
          localPurgedIds: purgedRef.current,
          lastSyncedAt: settingsRef.current.lastSyncedAt || 0,
          lastSyncedSnapshotHash: settingsRef.current.lastSyncedSnapshotHash,
          lastRemoteModifiedTime: settingsRef.current.lastRemoteModifiedTime,
          vaultPassphrase: vaultPassRef.current,
          vaultSalt: settingsRef.current.vaultSalt,
          getLocalBlob: getAttachmentBlob,
          saveLocalBlob: saveAttachmentBlob,
          onSyncProgress: (stage, completed, total) => setSyncProgress({ stage, completed, total }),
        });

        // Local-only notes remain in IndexedDB and never enter Drive merge payloads.
        const localOnlyNotes = notesRef.current.filter((note) => note.isLocalOnly);
        const localOnlyIds = new Set(localOnlyNotes.map((note) => note.id));
        setNotes([
          ...result.mergedNotes.filter((note) => !localOnlyIds.has(note.id)),
          ...localOnlyNotes,
        ]);
        setFolders(result.mergedFolders);
        setPurgedIds(result.mergedPurgedIds);
        if (result.quarantinedRecords.length > 0) {
          onQuarantineRecords?.(result.quarantinedRecords);
        }
        if (result.newOutboxItems.length > 0) {
          setSyncOutbox((prev) => [...prev, ...result.newOutboxItems]);
        }
        if (result.conflicts.length > 0) {
          setSyncConflicts((prev) => {
            const seen = new Set(prev.map((c) => c.id));
            const fresh = result.conflicts.filter((c) => !seen.has(c.id));
            return [...fresh, ...prev].slice(0, 50);
          });
        }
        setSettings((prev) => ({
          ...prev,
          lastSyncedAt: result.syncedAt,
          lastSyncedSnapshotHash: result.snapshotHash,
          ...(result.remoteModifiedTime ? { lastRemoteModifiedTime: result.remoteModifiedTime } : {}),
        }));
        syncFailuresRef.current = 0;

        if (vaultPassRef.current) {
          const updates: Record<string, string> = {};
          for (const n of result.mergedNotes) {
            if (n.isEncrypted && n.encryptedPayload) {
              try {
                updates[n.id] = await decryptVaultText(n.encryptedPayload, vaultPassRef.current);
              } catch {
                // Skip mismatched passphrase
              }
            }
          }
          if (Object.keys(updates).length > 0) {
            setDecryptedContents((prev) => ({ ...prev, ...updates }));
          }
        }

        if (!silent) {
          notify(
            result.conflicts.length > 0
              ? `Synced (${result.conflicts.length} conflict snapshot saved for review).`
              : result.skippedUpload
              ? 'Already up to date with Google Drive.'
              : 'Synced with Google Drive (DropKeep Sync).'
          );
        }
      } catch (err) {
        if (err instanceof Error && err.message === 'DRIVE_AUTH_EXPIRED') {
          setDriveToken(null);
          if (!silent) notify('Google Drive session expired — please reconnect.', 'error');
        } else {
          syncFailuresRef.current += 1;
          const jitter = Math.floor(Math.random() * 1000);
          const delayMs = Math.min(300_000, 2000 * Math.pow(2, syncFailuresRef.current) + jitter);
          if (backoffTimerRef.current) window.clearTimeout(backoffTimerRef.current);
          backoffTimerRef.current = window.setTimeout(() => void runDriveSync(true), delayMs);
          void registerBackgroundSync();
          if (!silent) {
            notify(err instanceof Error ? err.message : 'Drive sync failed; retry scheduled.', 'error');
          }
        }
      } finally {
        syncInFlightRef.current = false;
        setSyncing(false);
        setSyncProgress(null);
      }
    },
    [
      driveToken,
      foldersRef,
      googleUser,
      notesRef,
      notify,
      onQuarantineRecords,
      outboxRef,
      purgedRef,
      registerBackgroundSync,
      setDecryptedContents,
      setFolders,
      setNotes,
      setPurgedIds,
      setSettings,
      setSyncConflicts,
      setSyncOutbox,
      settingsRef,
      vaultPassRef,
    ]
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
    const onFocus = () => void runDriveSync(true);
    const onOnline = () => void runDriveSync(true);
    window.addEventListener('focus', onFocus);
    window.addEventListener('online', onOnline);
    const interval = window.setInterval(() => void runDriveSync(true), 60_000);

    const onSwMessage = (event: MessageEvent) => {
      if (event.data?.type === 'DROPKEEP_FLUSH_OUTBOX') {
        void runDriveSync(true);
      }
    };
    navigator.serviceWorker?.addEventListener('message', onSwMessage);

    return () => {
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('online', onOnline);
      window.clearInterval(interval);
      navigator.serviceWorker?.removeEventListener('message', onSwMessage);
      if (backoffTimerRef.current) window.clearTimeout(backoffTimerRef.current);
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
    onRequestConfirm({
      title: 'Sign out of Google Drive?',
      description:
        'Your local notes remain safe on this device, and cloud sync will pause until you sign back in.',
      confirmLabel: 'Sign out',
      onConfirm: async () => {
        onRequestConfirm(null);
        await signOutGoogle();
        setGoogleUser(null);
        setDriveToken(null);
        notify('Signed out of Google Drive.');
      },
    });
  };

  const handleResolveConflict = useCallback(
    (conflict: SyncConflictRecord, strategy: 'local' | 'remote' | 'fork') => {
      setNotes((prev) => {
        const res = resolveSyncConflict({ notes: prev, conflict, strategy });
        return res.notes;
      });
      setSyncConflicts((prev) => prev.filter((c) => c.id !== conflict.id));
      notify(
        strategy === 'fork'
          ? `Forked conflict copy for "${conflict.noteTitle}".`
          : `Resolved conflict keeping ${strategy} version.`
      );
    },
    [notify, setNotes, setSyncConflicts]
  );

  // Localhost CLI Workspace Bridge Push & Pull + Live SSE Listener
  const handlePushBridge = useCallback(async () => {
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'X-Requested-With': 'DropKeep',
      };
      if (settingsRef.current.proxyPin.trim()) {
        headers['X-DropKeep-Pin'] = settingsRef.current.proxyPin.trim();
      }
      ignoreSelfBridgeUntilRef.current = Date.now() + 1200;
      const res = await fetch('/api/bridge/workspace', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          notes: notesRef.current,
          folders: foldersRef.current,
          purgedNoteIds: purgedRef.current,
        }),
      });
      if (!res.ok) throw new Error(`Bridge push failed (${res.status})`);
      notify('Pushed browser workspace to CLI bridge (.dropkeep/workspace.json).');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'CLI bridge unavailable.', 'error');
    }
  }, [foldersRef, notesRef, notify, purgedRef, settingsRef]);

  const handlePullBridge = useCallback(
    async (silent = false) => {
      try {
        const headers: Record<string, string> = { 'X-Requested-With': 'DropKeep' };
        if (settingsRef.current.proxyPin.trim()) {
          headers['X-DropKeep-Pin'] = settingsRef.current.proxyPin.trim();
        }
        const res = await fetch('/api/bridge/workspace', { headers });
        if (!res.ok) throw new Error(`Bridge pull failed (${res.status})`);
        const data = (await res.json()) as {
          exists?: boolean;
          workspace?: {
            notes?: Note[];
            folders?: FolderItem[];
            purgedNoteIds?: Record<string, number>;
          } | null;
          notes?: Note[];
          folders?: FolderItem[];
          purgedNoteIds?: Record<string, number>;
        };
        if (data.exists === false || (!data.workspace && !Array.isArray(data.notes))) {
          if (!silent) {
            notify('No CLI workspace snapshot (.dropkeep/workspace.json) found on localhost bridge yet.');
          }
          return;
        }
        const ws = data.workspace ?? data;
        const mergedPurged = { ...purgedRef.current, ...(ws.purgedNoteIds || {}) };
        const lww = mergeNotesLWW(
          notesRef.current,
          Array.isArray(ws.notes) ? ws.notes : [],
          mergedPurged,
          settingsRef.current.lastSyncedAt || 0
        );
        const mergedFolders = mergeFoldersLWW(
          foldersRef.current,
          Array.isArray(ws.folders) ? ws.folders : []
        );
        setPurgedIds(mergedPurged);
        setNotes(lww.notes);
        setFolders(mergedFolders);
        if (!silent) {
          notify(`Pulled CLI bridge edits (${lww.notes.length} notes merged).`);
        } else {
          notify('Synced live edits from CLI workspace.');
        }
      } catch (err) {
        if (!silent) {
          notify(err instanceof Error ? err.message : 'CLI bridge pull failed.', 'error');
        }
      }
    },
    [foldersRef, notesRef, notify, purgedRef, setFolders, setNotes, setPurgedIds, settingsRef]
  );

  useEffect(() => {
    if (!hydrated || typeof EventSource === 'undefined') return;
    let es: EventSource | null = null;
    try {
      es = new EventSource('/api/bridge/events');
      es.addEventListener('workspace-updated', (event: MessageEvent) => {
        if (Date.now() < ignoreSelfBridgeUntilRef.current) return;
        try {
          const payload = JSON.parse(String(event.data || '{}')) as { source?: string };
          if (payload.source === 'browser-push') return;
        } catch {
          // Proceed with pull
        }
        void handlePullBridge(true);
      });
    } catch {
      // Ignore if running on static edge host without SSE
    }
    return () => {
      es?.close();
    };
  }, [hydrated, handlePullBridge]);

  return {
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
  };
}
