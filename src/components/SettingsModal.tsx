import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Cloud,
  Copy,
  Download,
  FileArchive,
  GitCompare,
  HardDrive,
  KeyRound,
  Lock,
  LogOut,
  Monitor,
  Moon,
  Printer,
  RefreshCw,
  ShieldCheck,
  Sun,
  Terminal,
  Trash2,
  Unlock,
  X,
} from 'lucide-react';
import type {
  AppSettings,
  Note,
  QuarantinedRecord,
  StorageDiagnostics,
  SyncConflictRecord,
  SyncOutboxItem,
  VaultRecoveryBundle,
} from '../types/note';
import type { GoogleSessionUser } from '../lib/googleAuth';
import { clearPinSession, establishPinSession } from '../lib/ai';
import { isVaultSupported } from '../lib/cryptoVault';
import { computeLineDiff } from '../lib/diff';
import { formatBytes, formatRelativeTime } from '../lib/heuristics';
import { getStorageDiagnostics } from '../lib/storage';
import { useFocusTrap } from '../hooks/useFocusTrap';
import { PWAInstallButton } from './PWAInstallButton';
import { BookmarkletSetup } from './BookmarkletSetup';

interface SettingsModalProps {
  open: boolean;
  settings: AppSettings;
  notes: Note[];
  purgedIds: Record<string, number>;
  user: GoogleSessionUser | null;
  hasDriveToken: boolean;
  syncing: boolean;
  syncProgress?: { stage: string; completed: number; total: number } | null;
  isVaultLocked: boolean;
  syncConflicts: SyncConflictRecord[];
  syncOutbox: SyncOutboxItem[];
  quarantinedRecords?: QuarantinedRecord[];
  onClearQuarantine?: () => void;
  onClose: () => void;
  onUpdateSettings: (partial: Partial<AppSettings>) => void;
  onSignInGoogle: () => void;
  onSignOutGoogle: () => void;
  onSyncNow: () => void;
  onFlushOutbox: () => void;
  onResolveConflict: (conflict: SyncConflictRecord, strategy: 'local' | 'remote' | 'fork') => void;
  onDismissConflict: (conflictId: string) => void;
  onSetupVault: (passphrase: string) => Promise<void>;
  onUnlockVault: (passphrase: string) => Promise<boolean>;
  onRotateVaultPassphrase?: (currentPassphrase: string, newPassphrase: string) => Promise<boolean>;
  onGenerateRecoveryKit?: () => Promise<{ recoveryKey: string; bundle: VaultRecoveryBundle } | null>;
  onUnlockWithRecovery?: (bundleJson: string, recoveryKey: string) => Promise<boolean>;
  onLockVault: () => void;
  onDisableVault: () => Promise<void>;
  onPushBridge: () => Promise<void>;
  onPullBridge: () => Promise<void>;
  onExportBackup: () => void;
  onExportZip?: () => Promise<void> | void;
  onCleanupStorage?: () => Promise<void>;
  onNotify: (msg: string, tone?: 'info' | 'error') => void;
}

export const GoogleSignInButton: React.FC<{ onClick: () => void; label?: string }> = ({
  onClick,
  label = 'Sign in with Google',
}) => (
  <button
    type="button"
    onClick={onClick}
    className="inline-flex items-center justify-center gap-2.5 min-h-[44px] px-4 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-sm font-medium text-slate-800 dark:text-slate-100 shadow-xs transition-colors whitespace-nowrap"
  >
    <svg className="w-4 h-4 shrink-0" viewBox="0 0 48 48" aria-hidden="true">
      <path
        fill="#EA4335"
        d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
      />
      <path
        fill="#4285F4"
        d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
      />
      <path
        fill="#FBBC05"
        d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
      />
      <path
        fill="#34A853"
        d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
      />
    </svg>
    <span>{label}</span>
  </button>
);

export const SettingsModal: React.FC<SettingsModalProps> = ({
  open,
  settings,
  notes,
  purgedIds,
  user,
  hasDriveToken,
  syncing,
  syncProgress = null,
  isVaultLocked,
  syncConflicts,
  syncOutbox,
  quarantinedRecords = [],
  onClearQuarantine,
  onClose,
  onUpdateSettings,
  onSignInGoogle,
  onSignOutGoogle,
  onSyncNow,
  onFlushOutbox,
  onResolveConflict,
  onDismissConflict,
  onSetupVault,
  onUnlockVault,
  onRotateVaultPassphrase,
  onGenerateRecoveryKit,
  onUnlockWithRecovery,
  onLockVault,
  onDisableVault,
  onPushBridge,
  onPullBridge,
  onExportBackup,
  onExportZip,
  onCleanupStorage,
  onNotify,
}) => {
  const [vaultPassInput, setVaultPassInput] = useState('');
  const [currentPassRotate, setCurrentPassRotate] = useState('');
  const [newPassRotate, setNewPassRotate] = useState('');
  const [vaultBusy, setVaultBusy] = useState(false);
  const [pinBusy, setPinBusy] = useState(false);

  // Sync conflict diff preview state
  const [expandedConflictId, setExpandedConflictId] = useState<string | null>(null);

  // Vault recovery kit state
  const [generatedKit, setGeneratedKit] = useState<{
    recoveryKey: string;
    bundle: VaultRecoveryBundle;
  } | null>(null);
  const [copiedRecoveryKey, setCopiedRecoveryKey] = useState(false);
  const [recoveryMode, setRecoveryMode] = useState(false);
  const [recoveryBundleJson, setRecoveryBundleJson] = useState('');
  const [recoveryKeyInput, setRecoveryKeyInput] = useState('');

  // Storage diagnostics
  const [diagnostics, setDiagnostics] = useState<StorageDiagnostics | null>(null);
  const [cleaningStorage, setCleaningStorage] = useState(false);
  const [exportingZip, setExportingZip] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);

  useFocusTrap(open, dialogRef);

  useEffect(() => {
    if (!open) {
      setGeneratedKit(null);
      setRecoveryMode(false);
      setExpandedConflictId(null);
      setCurrentPassRotate('');
      setNewPassRotate('');
      return;
    }
    let active = true;
    void getStorageDiagnostics(notes, purgedIds).then((diag) => {
      if (active) setDiagnostics(diag);
    });
    return () => {
      active = false;
    };
  }, [open, notes, purgedIds]);

  if (!open) return null;

  const isVaultConfigured = Boolean(settings.vaultVerifier);
  const webCryptoOk = isVaultSupported();

  const handleVerifyPinSession = async () => {
    if (!settings.proxyPin.trim()) return;
    setPinBusy(true);
    try {
      const ok = await establishPinSession(settings.proxyPin.trim());
      if (ok) onNotify('Verified PIN & established HttpOnly proxy cookie session.');
      else onNotify('Access PIN rejected by server.', 'error');
    } finally {
      setPinBusy(false);
    }
  };

  const handleDownloadRecoveryBundle = () => {
    if (!generatedKit) return;
    const blob = new Blob([JSON.stringify(generatedKit.bundle, null, 2)], {
      type: 'application/json',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `dropkeep-recovery-kit-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    onNotify('Recovery Kit bundle (.json) downloaded.');
  };

  const handleRunCleanupStorage = async () => {
    if (!onCleanupStorage) return;
    setCleaningStorage(true);
    try {
      await onCleanupStorage();
      const updated = await getStorageDiagnostics(notes, purgedIds);
      setDiagnostics(updated);
    } finally {
      setCleaningStorage(false);
    }
  };

  const handleRunExportZip = async () => {
    if (!onExportZip) return;
    setExportingZip(true);
    try {
      await onExportZip();
    } finally {
      setExportingZip(false);
    }
  };

  const usagePct =
    diagnostics && diagnostics.usageBytes !== null && diagnostics.quotaBytes && diagnostics.quotaBytes > 0
      ? Math.min(100, Math.max(1, Math.round((diagnostics.usageBytes / diagnostics.quotaBytes) * 100)))
      : null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4 no-print"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-modal-title"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-2xl max-h-[88vh] flex flex-col rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-2xl overflow-hidden"
      >
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200 dark:border-slate-800">
          <h2
            id="settings-modal-title"
            className="font-display text-lg font-semibold text-slate-900 dark:text-slate-100"
          >
            DropKeep Settings
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close settings"
            className="min-w-[36px] min-h-[36px] flex items-center justify-center rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-6 space-y-6">
          {/* Google Drive Sync & Interactive Conflict Resolver */}
          <section className="space-y-3">
            <div className="flex items-center gap-2">
              <Cloud className="w-4 h-4 text-blue-600 dark:text-blue-400" />
              <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                Google Drive Sync
              </h3>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
              Syncs workspace JSON, companion embeddings, and encrypted/plain attachments into{' '}
              <span className="font-medium text-slate-700 dark:text-slate-200">DropKeep Sync</span>.
            </p>

            {user ? (
              <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/50 p-4 space-y-3">
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
                      {user.displayName || user.email}
                    </p>
                    <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                      {user.email}
                      {settings.lastSyncedAt
                        ? ` · Synced ${formatRelativeTime(settings.lastSyncedAt)}`
                        : ''}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={onSignOutGoogle}
                    className="min-h-[38px] px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-white dark:hover:bg-slate-800 inline-flex items-center gap-1.5 shrink-0"
                  >
                    <LogOut className="w-3.5 h-3.5" />
                    Sign out
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {hasDriveToken ? (
                    <button
                      type="button"
                      disabled={syncing}
                      onClick={onSyncNow}
                      className="min-h-[40px] px-3.5 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-xs font-semibold inline-flex items-center gap-1.5"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${syncing ? 'animate-spin' : ''}`} />
                      {syncing ? 'Syncing...' : 'Sync Now'}
                    </button>
                  ) : (
                    <GoogleSignInButton
                      onClick={onSignInGoogle}
                      label="Reconnect Drive Sync"
                    />
                  )}

                  {syncOutbox.length > 0 && hasDriveToken && (
                    <button
                      type="button"
                      onClick={onFlushOutbox}
                      className="min-h-[40px] px-3 py-1.5 rounded-lg border border-amber-300 dark:border-amber-800 text-xs font-medium text-amber-800 dark:text-amber-300 hover:bg-amber-50 dark:hover:bg-amber-950/30"
                    >
                      Retry Outbox ({syncOutbox.length})
                    </button>
                  )}
                </div>

                {syncing && syncProgress && (
                  <div className="space-y-1.5 pt-1">
                    <div className="flex items-center justify-between text-[11px] text-slate-600 dark:text-slate-300 tabular-nums">
                      <span>{syncProgress.stage}</span>
                      {syncProgress.total > 0 && (
                        <span>
                          {syncProgress.completed}/{syncProgress.total}
                        </span>
                      )}
                    </div>
                    {syncProgress.total > 0 && (
                      <div className="w-full h-1.5 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                        <div
                          className="h-full rounded-full bg-blue-600 transition-all duration-200"
                          style={{
                            width: `${Math.min(100, Math.round((syncProgress.completed / syncProgress.total) * 100))}%`,
                          }}
                        />
                      </div>
                    )}
                  </div>
                )}
              </div>
            ) : (
              <GoogleSignInButton onClick={onSignInGoogle} />
            )}

            {syncConflicts.length > 0 && (
              <div className="rounded-xl border border-amber-200 dark:border-amber-900/70 bg-amber-50/50 dark:bg-amber-950/20 p-3.5 space-y-2.5">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-amber-900 dark:text-amber-200">
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                  <span>Multi-Device Sync Conflicts ({syncConflicts.length})</span>
                </div>
                <p className="text-[11px] text-slate-600 dark:text-slate-400">
                  Review side-by-side differences or keep Local, Remote, or Fork Both copies cleanly.
                </p>
                <div className="space-y-2 max-h-72 overflow-y-auto">
                  {syncConflicts.map((c) => {
                    const expanded = expandedConflictId === c.id;
                    const localText =
                      c.winnerSide === 'local'
                        ? c.winnerContent ?? ''
                        : c.loserContent ?? c.loserContentPreview ?? '';
                    const remoteText =
                      c.winnerSide === 'remote'
                        ? c.winnerContent ?? ''
                        : c.loserContent ?? c.loserContentPreview ?? '';
                    const diffLines = expanded ? computeLineDiff(localText, remoteText) : [];

                    return (
                      <div
                        key={c.id}
                        className="rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-3 space-y-2 text-xs"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="min-w-0">
                            <p className="font-semibold text-slate-800 dark:text-slate-100 truncate">
                              {c.noteTitle}
                            </p>
                            <p className="text-[11px] text-slate-500 truncate">
                              Winner: {c.winnerSide || 'remote'} · Overwritten:{' '}
                              {c.loserContentPreview || '(empty)'}
                            </p>
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            <button
                              type="button"
                              onClick={() => setExpandedConflictId(expanded ? null : c.id)}
                              className="inline-flex items-center gap-1 text-[11px] font-medium text-blue-600 dark:text-blue-400 hover:underline"
                            >
                              <GitCompare className="w-3.5 h-3.5" />
                              {expanded ? 'Hide Diff' : 'Review Diff'}
                            </button>
                            <button
                              type="button"
                              onClick={() => onDismissConflict(c.id)}
                              className="text-[11px] font-medium text-slate-400 hover:text-slate-700"
                            >
                              Dismiss
                            </button>
                          </div>
                        </div>

                        {expanded && (
                          <div className="space-y-2.5 pt-1">
                            <div className="max-h-40 overflow-y-auto rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-2 font-mono text-[11px] space-y-0.5">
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
                                    {dl.type === 'added' ? 'R+' : dl.type === 'removed' ? 'L-' : '  '}
                                  </span>
                                  <span className="whitespace-pre-wrap break-words">{dl.text}</span>
                                </div>
                              ))}
                            </div>

                            <div className="flex flex-wrap items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => onResolveConflict(c, 'local')}
                                className="min-h-[32px] px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-[11px] font-semibold text-slate-700 dark:text-slate-200"
                              >
                                Keep Local
                              </button>
                              <button
                                type="button"
                                onClick={() => onResolveConflict(c, 'remote')}
                                className="min-h-[32px] px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-[11px] font-semibold text-slate-700 dark:text-slate-200"
                              >
                                Keep Remote
                              </button>
                              <button
                                type="button"
                                onClick={() => onResolveConflict(c, 'fork')}
                                className="min-h-[32px] px-2.5 py-1 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-[11px] font-semibold"
                              >
                                Fork Both Notes
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </section>

          {/* Sacred Vault Encryption & Recovery Kit */}
          <section className="space-y-3 pt-4 border-t border-slate-200 dark:border-slate-800">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <KeyRound className="w-4 h-4 text-amber-600 dark:text-amber-400" />
                <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Zero-Knowledge Sacred Vault (AES-GCM)
                </h3>
              </div>
              {isVaultConfigured && (
                <span className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                  {isVaultLocked ? 'Locked' : 'Unlocked'}
                </span>
              )}
            </div>

            <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
              Encrypts Sacred Locked note bodies and binary attachments client-side with PBKDF2 + AES-GCM 256-bit keys.
            </p>

            {!webCryptoOk ? (
              <p className="text-xs text-rose-600">
                WebCrypto requires HTTPS or localhost to enable Sacred Vault encryption.
              </p>
            ) : isVaultConfigured ? (
              <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 p-3.5 space-y-3">
                {isVaultLocked ? (
                  <>
                    <div className="flex gap-2">
                      <input
                        type="password"
                        value={vaultPassInput}
                        onChange={(e) => setVaultPassInput(e.target.value)}
                        placeholder="Enter Vault passphrase to unlock"
                        className="flex-1 min-h-[38px] rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 text-xs"
                      />
                      <button
                        type="button"
                        disabled={vaultBusy || !vaultPassInput}
                        onClick={async () => {
                          setVaultBusy(true);
                          try {
                            const ok = await onUnlockVault(vaultPassInput);
                            if (ok) setVaultPassInput('');
                          } finally {
                            setVaultBusy(false);
                          }
                        }}
                        className="min-h-[38px] px-3.5 rounded-lg bg-amber-600 hover:bg-amber-700 disabled:opacity-40 text-white text-xs font-semibold inline-flex items-center gap-1.5"
                      >
                        <Unlock className="w-3.5 h-3.5" />
                        Unlock
                      </button>
                    </div>

                    {onUnlockWithRecovery && (
                      <div className="pt-1 border-t border-slate-200 dark:border-slate-800">
                        <button
                          type="button"
                          onClick={() => setRecoveryMode((r) => !r)}
                          className="text-[11px] font-medium text-blue-600 dark:text-blue-400 hover:underline"
                        >
                          {recoveryMode ? 'Hide Recovery Kit unlock' : 'Forgot passphrase? Unlock using Recovery Kit'}
                        </button>

                        {recoveryMode && (
                          <div className="mt-2.5 space-y-2">
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-[11px] text-slate-500">
                                Upload or paste Recovery Bundle (.json)
                              </span>
                              <label className="text-[11px] font-medium text-blue-600 dark:text-blue-400 cursor-pointer hover:underline">
                                Load JSON file
                                <input
                                  type="file"
                                  accept=".json,application/json"
                                  className="hidden"
                                  onChange={async (e) => {
                                    const file = e.target.files?.[0];
                                    if (file) setRecoveryBundleJson(await file.text());
                                    e.target.value = '';
                                  }}
                                />
                              </label>
                            </div>
                            <textarea
                              rows={2}
                              value={recoveryBundleJson}
                              onChange={(e) => setRecoveryBundleJson(e.target.value)}
                              placeholder="Paste recovery-kit JSON contents..."
                              className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-2 font-mono text-[11px]"
                            />
                            <div className="flex gap-2">
                              <input
                                type="text"
                                value={recoveryKeyInput}
                                onChange={(e) => setRecoveryKeyInput(e.target.value)}
                                placeholder="DKRK-XXXX-XXXX-..."
                                className="flex-1 min-h-[36px] rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 font-mono text-xs"
                              />
                              <button
                                type="button"
                                disabled={vaultBusy || !recoveryBundleJson.trim() || !recoveryKeyInput.trim()}
                                onClick={async () => {
                                  setVaultBusy(true);
                                  try {
                                    const ok = await onUnlockWithRecovery(
                                      recoveryBundleJson,
                                      recoveryKeyInput
                                    );
                                    if (ok) {
                                      setRecoveryMode(false);
                                      setRecoveryBundleJson('');
                                      setRecoveryKeyInput('');
                                    }
                                  } finally {
                                    setVaultBusy(false);
                                  }
                                }}
                                className="min-h-[36px] px-3 rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 text-xs font-semibold disabled:opacity-40 whitespace-nowrap"
                              >
                                Recover Vault
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </>
                ) : (
                  <>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={onLockVault}
                        className="min-h-[38px] px-3.5 rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 text-xs font-semibold inline-flex items-center gap-1.5"
                      >
                        <Lock className="w-3.5 h-3.5" />
                        Lock Vault Session
                      </button>

                      {onGenerateRecoveryKit && (
                        <button
                          type="button"
                          onClick={async () => {
                            const kit = await onGenerateRecoveryKit();
                            if (kit) {
                              setGeneratedKit(kit);
                              setCopiedRecoveryKey(false);
                            }
                          }}
                          className="min-h-[38px] px-3 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
                        >
                          Generate Recovery Kit
                        </button>
                      )}

                      <button
                        type="button"
                        disabled={vaultBusy}
                        onClick={async () => {
                          setVaultBusy(true);
                          try {
                            await onDisableVault();
                          } finally {
                            setVaultBusy(false);
                          }
                        }}
                        className="min-h-[38px] px-3 rounded-lg border border-rose-200 dark:border-rose-900 text-xs font-medium text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/30"
                      >
                        Decrypt All &amp; Disable
                      </button>
                    </div>

                    {generatedKit && (
                      <div className="rounded-lg border border-amber-300 dark:border-amber-800 bg-amber-50/70 dark:bg-amber-950/30 p-3 space-y-2.5 text-xs">
                        <p className="font-semibold text-amber-900 dark:text-amber-200">
                          Save this one-time Recovery Key AND download the Bundle JSON offline:
                        </p>
                        <div className="flex items-center gap-2">
                          <code className="flex-1 rounded bg-white dark:bg-slate-950 px-2.5 py-1.5 font-mono text-[11px] text-slate-800 dark:text-slate-100 break-all border border-amber-200 dark:border-amber-900">
                            {generatedKit.recoveryKey}
                          </code>
                          <button
                            type="button"
                            onClick={async () => {
                              await navigator.clipboard.writeText(generatedKit.recoveryKey);
                              setCopiedRecoveryKey(true);
                            }}
                            className="min-h-[32px] px-2.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-xs font-medium inline-flex items-center gap-1"
                          >
                            {copiedRecoveryKey ? (
                              <Check className="w-3.5 h-3.5 text-emerald-600" />
                            ) : (
                              <Copy className="w-3.5 h-3.5" />
                            )}
                            Copy
                          </button>
                        </div>
                        <div className="flex flex-wrap gap-2">
                          <button
                            type="button"
                            onClick={handleDownloadRecoveryBundle}
                            className="min-h-[34px] px-3 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs font-semibold inline-flex items-center gap-1.5"
                          >
                            <Download className="w-3.5 h-3.5" />
                            Download Bundle (.json)
                          </button>
                          <button
                            type="button"
                            onClick={() => window.print()}
                            className="min-h-[34px] px-3 rounded-lg border border-amber-300 dark:border-amber-800 text-amber-900 dark:text-amber-200 text-xs font-medium inline-flex items-center gap-1.5"
                          >
                            <Printer className="w-3.5 h-3.5" />
                            Print Card
                          </button>
                        </div>
                      </div>
                    )}

                    <div className="pt-2 border-t border-slate-200 dark:border-slate-800 space-y-2.5">
                      <div className="flex items-center justify-between gap-3">
                        <label
                          htmlFor="vault-autolock-select"
                          className="text-xs font-medium text-slate-700 dark:text-slate-200"
                        >
                          Auto-Lock Inactivity Timer
                        </label>
                        <select
                          id="vault-autolock-select"
                          value={settings.autoLockMinutes ?? 15}
                          onChange={(e) =>
                            onUpdateSettings({
                              autoLockMinutes: Number(e.target.value) as 0 | 5 | 15 | 60,
                            })
                          }
                          className="min-h-[34px] rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 text-xs text-slate-800 dark:text-slate-100"
                        >
                          <option value={0}>Never auto-lock</option>
                          <option value={5}>5 minutes</option>
                          <option value={15}>15 minutes</option>
                          <option value={60}>60 minutes</option>
                        </select>
                      </div>

                      {onRotateVaultPassphrase && (
                        <div className="space-y-1.5 pt-1">
                          <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                            Rotate Vault Passphrase (re-encrypts all notes &amp; blobs)
                          </p>
                          <div className="flex flex-wrap gap-2">
                            <input
                              type="password"
                              value={currentPassRotate}
                              onChange={(e) => setCurrentPassRotate(e.target.value)}
                              placeholder="Current passphrase"
                              className="flex-1 min-w-[130px] min-h-[34px] rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 text-xs"
                            />
                            <input
                              type="password"
                              value={newPassRotate}
                              onChange={(e) => setNewPassRotate(e.target.value)}
                              placeholder="New passphrase (min 6 chars)"
                              className="flex-1 min-w-[150px] min-h-[34px] rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 text-xs"
                            />
                            <button
                              type="button"
                              disabled={
                                vaultBusy ||
                                !currentPassRotate ||
                                newPassRotate.trim().length < 6
                              }
                              onClick={async () => {
                                setVaultBusy(true);
                                try {
                                  const ok = await onRotateVaultPassphrase(
                                    currentPassRotate,
                                    newPassRotate
                                  );
                                  if (ok) {
                                    setCurrentPassRotate('');
                                    setNewPassRotate('');
                                  }
                                } finally {
                                  setVaultBusy(false);
                                }
                              }}
                              className="min-h-[34px] px-3 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40 whitespace-nowrap"
                            >
                              Rotate Passphrase
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  </>
                )}
              </div>
            ) : (
              <div className="flex gap-2">
                <input
                  type="password"
                  value={vaultPassInput}
                  onChange={(e) => setVaultPassInput(e.target.value)}
                  placeholder="Create a Vault passphrase (min 6 chars)"
                  className="flex-1 min-h-[40px] rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 text-xs"
                />
                <button
                  type="button"
                  disabled={vaultBusy || vaultPassInput.trim().length < 6}
                  onClick={async () => {
                    setVaultBusy(true);
                    try {
                      await onSetupVault(vaultPassInput);
                      setVaultPassInput('');
                    } finally {
                      setVaultBusy(false);
                    }
                  }}
                  className="min-h-[40px] px-3.5 rounded-lg bg-amber-600 hover:bg-amber-700 disabled:opacity-40 text-white text-xs font-semibold whitespace-nowrap"
                >
                  Enable Vault
                </button>
              </div>
            )}
          </section>

          {/* AI Structuring, Proxy PIN Session & CLI Localhost Bridge */}
          <section className="space-y-4 pt-4 border-t border-slate-200 dark:border-slate-800">
            <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
              AI Folder Routing, Proxy &amp; CLI Bridge
            </h3>

            <label className="flex items-start justify-between gap-4 cursor-pointer">
              <div>
                <p className="text-sm font-medium text-slate-800 dark:text-slate-100">
                  Auto-sort new captures into folders &amp; subfolders
                </p>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Defaults Quick Capture to Auto (AI) so Gemini files new drops into matching folders or subfolders without altering locked text.
                </p>
              </div>
              <input
                type="checkbox"
                checked={settings.autoSortOnCapture}
                onChange={(e) =>
                  onUpdateSettings({ autoSortOnCapture: e.target.checked })
                }
                className="mt-1 h-5 w-5 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
              />
            </label>

            <label className="flex items-start justify-between gap-4 cursor-pointer">
              <div>
                <p className="text-sm font-medium text-slate-800 dark:text-slate-100">
                  Auto-run structuring on append
                </p>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Automatically reorganize unlocked notes with Gemini whenever you quick-append text.
                </p>
              </div>
              <input
                type="checkbox"
                checked={settings.autoRunFormatOnAppend}
                onChange={(e) =>
                  onUpdateSettings({ autoRunFormatOnAppend: e.target.checked })
                }
                className="mt-1 h-5 w-5 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
              />
            </label>

            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 p-3.5 space-y-2.5">
              <div className="flex items-center gap-2 text-xs font-medium text-slate-700 dark:text-slate-200">
                <ShieldCheck className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                <span>Server-Side Gemini Proxy (`/api/gemini`)</span>
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Gemini requests are routed through the server proxy. If your deployment enforces{' '}
                <code className="font-mono">DROPKEEP_ACCESS_PIN</code>, verify your PIN for an HttpOnly session cookie.
              </p>
              <div className="flex gap-2">
                <input
                  type="password"
                  value={settings.proxyPin}
                  onChange={(e) => onUpdateSettings({ proxyPin: e.target.value })}
                  placeholder="Optional Access PIN (leave blank if none)"
                  className="flex-1 min-h-[38px] rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 text-sm text-slate-800 dark:text-slate-100"
                />
                <button
                  type="button"
                  disabled={pinBusy || !settings.proxyPin.trim()}
                  onClick={() => void handleVerifyPinSession()}
                  className="min-h-[38px] px-3 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40 whitespace-nowrap"
                >
                  Verify PIN
                </button>
                <button
                  type="button"
                  onClick={() => void clearPinSession().then(() => onNotify('Cleared PIN session cookie.'))}
                  className="min-h-[38px] px-2.5 rounded-lg text-xs text-slate-500 hover:text-slate-800 dark:hover:text-slate-200"
                >
                  Clear
                </button>
              </div>
            </div>

            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 p-3.5 space-y-2.5">
              <div className="flex items-center gap-2 text-xs font-medium text-slate-700 dark:text-slate-200">
                <Terminal className="w-4 h-4 text-slate-600 dark:text-slate-300" />
                <span>Localhost CLI Workspace Bridge (live auto-sync enabled)</span>
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Push browser notes to <code className="font-mono">.dropkeep/workspace.json</code> or pull external CLI / AI-agent edits immediately.
              </p>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => void onPushBridge()}
                  className="min-h-[36px] px-3 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  Push Browser → CLI Bridge
                </button>
                <button
                  type="button"
                  onClick={() => void onPullBridge()}
                  className="min-h-[36px] px-3 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  Pull CLI Bridge → Browser
                </button>
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1">
                Optional Custom Google OAuth Client ID (for self-hosted GIS refresh)
              </label>
              <input
                type="text"
                value={settings.customGisClientId}
                onChange={(e) => onUpdateSettings({ customGisClientId: e.target.value })}
                placeholder="Uses workspace default if blank"
                className="w-full min-h-[40px] rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 text-xs font-mono text-slate-800 dark:text-slate-100"
              />
            </div>
          </section>

          {/* Local Storage Diagnostics */}
          <section className="space-y-3 pt-4 border-t border-slate-200 dark:border-slate-800">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <HardDrive className="w-4 h-4 text-slate-600 dark:text-slate-300" />
                <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Local Storage Diagnostics
                </h3>
              </div>
              {diagnostics && onCleanupStorage && (diagnostics.orphanBlobKeys.length > 0 || diagnostics.expiredTombstoneCount > 0) && (
                <button
                  type="button"
                  disabled={cleaningStorage}
                  onClick={() => void handleRunCleanupStorage()}
                  className="min-h-[32px] px-2.5 rounded-lg border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 text-[11px] font-semibold text-amber-900 dark:text-amber-200 inline-flex items-center gap-1"
                >
                  <Trash2 className="w-3 h-3" />
                  {cleaningStorage
                    ? 'Cleaning...'
                    : `Clean ${diagnostics.orphanBlobKeys.length} Orphans & ${diagnostics.expiredTombstoneCount} Expired Tombstones`}
                </button>
              )}
            </div>

            {diagnostics ? (
              <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 p-3.5 space-y-2 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2 tabular-nums">
                  <span className="text-slate-700 dark:text-slate-200 font-medium">
                    {diagnostics.noteCount} notes · {diagnostics.blobCount} local files
                  </span>
                  <span className="text-slate-500 dark:text-slate-400">
                    {diagnostics.usageBytes !== null && diagnostics.quotaBytes !== null
                      ? `${formatBytes(diagnostics.usageBytes)} / ${formatBytes(diagnostics.quotaBytes)} (${usagePct ?? 0}%)`
                      : 'Browser quota estimate unavailable'}
                  </span>
                </div>
                {usagePct !== null && (
                  <div className="w-full h-1.5 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                    <div
                      className="h-full rounded-full bg-blue-600 dark:bg-blue-500"
                      style={{ width: `${usagePct}%` }}
                    />
                  </div>
                )}
                <p className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                  Orphan attachment blobs: {diagnostics.orphanBlobKeys.length} · Expired purge tombstones (&gt;90d): {diagnostics.expiredTombstoneCount}
                </p>
              </div>
            ) : (
              <p className="text-xs text-slate-400">Inspecting local IndexedDB storage...</p>
            )}

            <div className="flex items-center justify-between gap-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 px-3.5 py-2.5">
              <div>
                <label
                  htmlFor="trash-retention-select"
                  className="text-xs font-medium text-slate-800 dark:text-slate-100 block"
                >
                  Trash Auto-Purge Retention
                </label>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  Automatically permanently delete trashed notes after this window.
                </p>
              </div>
              <select
                id="trash-retention-select"
                value={settings.trashRetentionDays ?? 7}
                onChange={(e) =>
                  onUpdateSettings({
                    trashRetentionDays: Number(e.target.value) as 0 | 7 | 30 | 90,
                  })
                }
                className="min-h-[34px] rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 text-xs text-slate-800 dark:text-slate-100"
              >
                <option value={0}>Never auto-purge</option>
                <option value={7}>7 days</option>
                <option value={30}>30 days</option>
                <option value={90}>90 days</option>
              </select>
            </div>

            {quarantinedRecords.length > 0 && (
              <div className="rounded-xl border border-amber-200 dark:border-amber-900/70 bg-amber-50/50 dark:bg-amber-950/20 p-3.5 space-y-2 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-amber-900 dark:text-amber-200 tabular-nums">
                    Quarantined Schema Records ({quarantinedRecords.length})
                  </span>
                  {onClearQuarantine && (
                    <button
                      type="button"
                      onClick={onClearQuarantine}
                      className="text-[11px] font-medium text-amber-800 dark:text-amber-300 hover:underline"
                    >
                      Clear Quarantine Log
                    </button>
                  )}
                </div>
                <div className="space-y-1 max-h-32 overflow-y-auto">
                  {quarantinedRecords.slice(0, 5).map((q) => (
                    <div
                      key={q.id}
                      className="rounded-lg bg-white/80 dark:bg-slate-900 border border-amber-200/70 dark:border-amber-900/60 px-2.5 py-1.5 text-[11px]"
                    >
                      <span className="font-semibold text-slate-800 dark:text-slate-100">
                        {q.entity}: {q.reason}
                      </span>
                      <p className="font-mono text-slate-500 dark:text-slate-400 truncate">
                        {q.rawPreview}
                      </p>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </section>

          {/* Appearance, Reader Typography, Exports & App Install */}
          <section className="space-y-3 pt-4 border-t border-slate-200 dark:border-slate-800">
            <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
              Appearance, Reader &amp; Export
            </h3>
            <div className="grid grid-cols-3 gap-2">
              {(
                [
                  { id: 'light', label: 'Light', Icon: Sun },
                  { id: 'dark', label: 'Dark', Icon: Moon },
                  { id: 'system', label: 'System', Icon: Monitor },
                ] as const
              ).map(({ id, label, Icon }) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => onUpdateSettings({ theme: id })}
                  className={`min-h-[42px] rounded-lg border text-xs font-medium inline-flex items-center justify-center gap-1.5 transition-colors ${
                    settings.theme === id
                      ? 'border-blue-600 bg-blue-50 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300'
                      : 'border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800'
                  }`}
                >
                  <Icon className="w-4 h-4" />
                  {label}
                </button>
              ))}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
              <div className="space-y-1">
                <span className="block text-[11px] font-medium text-slate-500 dark:text-slate-400">
                  Editor Font Size
                </span>
                <div className="grid grid-cols-3 gap-1.5">
                  {(['compact', 'default', 'large'] as const).map((scale) => (
                    <button
                      key={scale}
                      type="button"
                      onClick={() => onUpdateSettings({ readerFontScale: scale })}
                      className={`min-h-[34px] rounded-lg border text-xs font-medium capitalize ${
                        (settings.readerFontScale || 'default') === scale
                          ? 'border-blue-600 bg-blue-50 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300'
                          : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                      }`}
                    >
                      {scale}
                    </button>
                  ))}
                </div>
              </div>
              <div className="space-y-1">
                <span className="block text-[11px] font-medium text-slate-500 dark:text-slate-400">
                  Editor Width
                </span>
                <div className="grid grid-cols-2 gap-1.5">
                  {(['comfortable', 'wide'] as const).map((measure) => (
                    <button
                      key={measure}
                      type="button"
                      onClick={() => onUpdateSettings({ readerMeasure: measure })}
                      className={`min-h-[34px] rounded-lg border text-xs font-medium capitalize ${
                        (settings.readerMeasure || 'comfortable') === measure
                          ? 'border-blue-600 bg-blue-50 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300'
                          : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                      }`}
                    >
                      {measure}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div className="pt-1 flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                onClick={onExportBackup}
                className="min-h-[42px] px-4 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-200 transition-colors"
              >
                Export JSON Backup
              </button>
              {onExportZip && (
                <button
                  type="button"
                  disabled={exportingZip}
                  onClick={() => void handleRunExportZip()}
                  className="min-h-[42px] px-4 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-200 inline-flex items-center gap-1.5 transition-colors disabled:opacity-50"
                >
                  <FileArchive className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                  {exportingZip ? 'Packaging ZIP...' : 'Export Workspace (.zip)'}
                </button>
              )}
              <BookmarkletSetup onNotify={onNotify} />
              <PWAInstallButton />
            </div>
          </section>
        </div>

        <div className="px-6 py-4 border-t border-slate-200 dark:border-slate-800 flex justify-end">
          <button
            type="button"
            onClick={onClose}
            className="min-h-[42px] px-5 py-2 rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 text-sm font-semibold"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
};
