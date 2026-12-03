import React from 'react';
import {
  Cloud,
  LogOut,
  Monitor,
  Moon,
  RefreshCw,
  ShieldCheck,
  Sun,
  X,
} from 'lucide-react';
import type { AppSettings } from '../types/note';
import type { GoogleSessionUser } from '../lib/googleAuth';
import { formatRelativeTime } from '../lib/heuristics';
import { PWAInstallButton } from './PWAInstallButton';

interface SettingsModalProps {
  open: boolean;
  settings: AppSettings;
  user: GoogleSessionUser | null;
  hasDriveToken: boolean;
  syncing: boolean;
  onClose: () => void;
  onUpdateSettings: (partial: Partial<AppSettings>) => void;
  onSignInGoogle: () => void;
  onSignOutGoogle: () => void;
  onSyncNow: () => void;
  onExportBackup: () => void;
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
  user,
  hasDriveToken,
  syncing,
  onClose,
  onUpdateSettings,
  onSignInGoogle,
  onSignOutGoogle,
  onSyncNow,
  onExportBackup,
}) => {
  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-modal-title"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-xl max-h-[88vh] flex flex-col rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-2xl overflow-hidden"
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
          {/* Google Drive Sync */}
          <section className="space-y-3">
            <div className="flex items-center gap-2">
              <Cloud className="w-4 h-4 text-blue-600 dark:text-blue-400" />
              <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                Google Drive Sync
              </h3>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
              Syncs your workspace JSON and attachment files into a dedicated{' '}
              <span className="font-medium text-slate-700 dark:text-slate-200">DropKeep Sync</span>{' '}
              folder using only app-created file access.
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
                </div>
              </div>
            ) : (
              <GoogleSignInButton onClick={onSignInGoogle} />
            )}
          </section>

          {/* AI Structuring & Auto Folder Sorting */}
          <section className="space-y-4 pt-4 border-t border-slate-200 dark:border-slate-800">
            <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
              AI Folder Routing &amp; Formatting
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
                <code className="font-mono">DROPKEEP_ACCESS_PIN</code>, enter your access PIN below.
              </p>
              <input
                type="password"
                value={settings.proxyPin}
                onChange={(e) => onUpdateSettings({ proxyPin: e.target.value })}
                placeholder="Optional Access PIN (leave blank if none)"
                className="w-full min-h-[40px] rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 text-sm text-slate-800 dark:text-slate-100"
              />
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

          {/* Appearance, Backup & App Install */}
          <section className="space-y-3 pt-4 border-t border-slate-200 dark:border-slate-800">
            <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
              Appearance, Backup &amp; Install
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

            <div className="pt-1 flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                onClick={onExportBackup}
                className="min-h-[42px] px-4 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-sm font-medium text-slate-700 dark:text-slate-200 transition-colors"
              >
                Export JSON Backup
              </button>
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
