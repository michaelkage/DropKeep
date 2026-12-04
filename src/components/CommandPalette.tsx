import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Bookmark,
  CalendarClock,
  Command,
  CornerDownLeft,
  FileArchive,
  FileText,
  Folder,
  Hash,
  KeyRound,
  Lock,
  Moon,
  Network,
  Plus,
  Redo2,
  RefreshCw,
  Search,
  Sparkles,
  Sun,
  Terminal,
  Undo2,
  Upload,
  Wand2,
} from 'lucide-react';
import type { FolderItem, Note, SavedSmartView } from '../types/note';
import { formatDueAt } from '../lib/heuristics';
import { useFocusTrap } from '../hooks/useFocusTrap';

export interface PaletteItem {
  id: string;
  group: 'Actions' | 'Views' | 'Folders' | 'Tags' | 'Notes';
  label: string;
  subtitle?: string;
  keywords?: string;
  icon: React.ReactNode;
  onSelect: () => void;
}

interface CommandPaletteProps {
  open: boolean;
  notes: Note[];
  folders: FolderItem[];
  isDarkActive: boolean;
  hasDriveToken: boolean;
  isVaultConfigured: boolean;
  isVaultLocked: boolean;
  onClose: () => void;
  onFocusCapture: () => void;
  onOpenNote: (note: Note) => void;
  onSelectFolder: (path: string) => void;
  onSelectTag: (tag: string) => void;
  onViewUpcoming?: () => void;
  onAutoSortInbox: () => void;
  onOpenSmartOrganize: () => void;
  onOpenAutoClean: () => void;
  onOpenImportModal: () => void;
  onExportZip?: () => void;
  onSyncNow: () => void;
  onToggleTheme: () => void;
  onLockVault: () => void;
  onOpenSettings: () => void;
  onPushBridge: () => void;
  onOpenGraph?: () => void;
  savedViews?: SavedSmartView[];
  onApplySavedView?: (view: SavedSmartView) => void;
  onUndo?: () => void;
  onRedo?: () => void;
  canUndo?: boolean;
  canRedo?: boolean;
}

export const CommandPalette: React.FC<CommandPaletteProps> = ({
  open,
  notes,
  folders,
  isDarkActive,
  hasDriveToken,
  isVaultConfigured,
  isVaultLocked,
  onClose,
  onFocusCapture,
  onOpenNote,
  onSelectFolder,
  onSelectTag,
  onViewUpcoming,
  onAutoSortInbox,
  onOpenSmartOrganize,
  onOpenAutoClean,
  onOpenImportModal,
  onExportZip,
  onSyncNow,
  onToggleTheme,
  onLockVault,
  onOpenSettings,
  onPushBridge,
  onOpenGraph,
  savedViews = [],
  onApplySavedView,
  onUndo,
  onRedo,
  canUndo = false,
  canRedo = false,
}) => {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  useFocusTrap(open, dialogRef);

  useEffect(() => {
    if (!open) {
      setQuery('');
      setActiveIndex(0);
      return;
    }
    setTimeout(() => inputRef.current?.focus(), 20);
  }, [open]);

  const items = useMemo<PaletteItem[]>(() => {
    const out: PaletteItem[] = [
      {
        id: 'act-new',
        group: 'Actions',
        label: 'New Quick Capture',
        subtitle: 'Focus inbox bar',
        keywords: 'create add drop note',
        icon: <Plus className="w-4 h-4 text-blue-600 dark:text-blue-400" />,
        onSelect: () => {
          onClose();
          onFocusCapture();
        },
      },
      ...(onViewUpcoming
        ? [
            {
              id: 'act-upcoming',
              group: 'Actions' as const,
              label: 'Today & Upcoming Reminders',
              subtitle: 'View notes with scheduled due dates',
              keywords: 'reminders due schedule calendar today upcoming',
              icon: <CalendarClock className="w-4 h-4 text-blue-600 dark:text-blue-400" />,
              onSelect: () => {
                onClose();
                onViewUpcoming();
              },
            },
          ]
        : []),
      {
        id: 'act-organize',
        group: 'Actions',
        label: 'Run Smart Organize',
        subtitle: 'AI folder cleanup, merge & link proposals',
        keywords: 'ai gemini cluster organize',
        icon: <Sparkles className="w-4 h-4 text-blue-600 dark:text-blue-400" />,
        onSelect: () => {
          onClose();
          onOpenSmartOrganize();
        },
      },
      {
        id: 'act-clean-all',
        group: 'Actions',
        label: 'Auto-Structure & Clean All Notes',
        subtitle: 'Batch structure, clarify unsure edits, & suggest info',
        keywords: 'ai clean structure batch format suggest clarify',
        icon: <Wand2 className="w-4 h-4 text-blue-600 dark:text-blue-400" />,
        onSelect: () => {
          onClose();
          onOpenAutoClean();
        },
      },
      {
        id: 'act-autosort',
        group: 'Actions',
        label: 'Auto-sort Inbox notes',
        subtitle: 'Route Inbox drops into folders',
        keywords: 'inbox route sort',
        icon: <Folder className="w-4 h-4 text-slate-500" />,
        onSelect: () => {
          onClose();
          onAutoSortInbox();
        },
      },
      {
        id: 'act-import',
        group: 'Actions',
        label: 'Import Notes (Keep, Apple, Bear, MD, ENEX)',
        keywords: 'takeout obsidian notion evernote apple bear',
        icon: <Upload className="w-4 h-4 text-slate-500" />,
        onSelect: () => {
          onClose();
          onOpenImportModal();
        },
      },
      ...(onExportZip
        ? [
            {
              id: 'act-export-zip',
              group: 'Actions' as const,
              label: 'Export Workspace (.zip)',
              subtitle: 'Nested folders, Markdown frontmatter & attachments',
              keywords: 'backup download archive zip export',
              icon: <FileArchive className="w-4 h-4 text-slate-500" />,
              onSelect: () => {
                onClose();
                onExportZip();
              },
            },
          ]
        : []),
      {
        id: 'act-theme',
        group: 'Actions',
        label: isDarkActive ? 'Switch to Light Mode' : 'Switch to Dark Mode',
        keywords: 'theme appearance',
        icon: isDarkActive ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />,
        onSelect: () => {
          onToggleTheme();
          onClose();
        },
      },
      {
        id: 'act-sync',
        group: 'Actions',
        label: hasDriveToken ? 'Sync with Google Drive Now' : 'Configure Google Drive Sync',
        keywords: 'cloud drive backup',
        icon: <RefreshCw className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />,
        onSelect: () => {
          onClose();
          if (hasDriveToken) onSyncNow();
          else onOpenSettings();
        },
      },
      {
        id: 'act-bridge',
        group: 'Actions',
        label: 'Push Workspace to CLI Bridge',
        subtitle: 'Sync browser IndexedDB to localhost .dropkeep',
        keywords: 'cli terminal agent sync',
        icon: <Terminal className="w-4 h-4 text-slate-500" />,
        onSelect: () => {
          onClose();
          onPushBridge();
        },
      },
      ...(onOpenGraph
        ? [
            {
              id: 'act-graph',
              group: 'Actions' as const,
              label: 'Open Knowledge Graph',
              subtitle: 'Visualize Wiki-Links & related note connections',
              keywords: 'graph network backlinks links',
              icon: <Network className="w-4 h-4 text-blue-600 dark:text-blue-400" />,
              onSelect: () => {
                onClose();
                onOpenGraph();
              },
            },
          ]
        : []),
      ...(canUndo && onUndo
        ? [
            {
              id: 'act-undo',
              group: 'Actions' as const,
              label: 'Undo Last Action',
              subtitle: 'Revert last batch, folder, or status edit (Cmd+Z)',
              keywords: 'undo revert',
              icon: <Undo2 className="w-4 h-4 text-slate-500" />,
              onSelect: () => {
                onClose();
                onUndo();
              },
            },
          ]
        : []),
      ...(canRedo && onRedo
        ? [
            {
              id: 'act-redo',
              group: 'Actions' as const,
              label: 'Redo Action',
              subtitle: 'Re-apply reverted action (Cmd+Shift+Z)',
              keywords: 'redo',
              icon: <Redo2 className="w-4 h-4 text-slate-500" />,
              onSelect: () => {
                onClose();
                onRedo();
              },
            },
          ]
        : []),
    ];

    if (onApplySavedView) {
      for (const view of savedViews) {
        out.push({
          id: `view-${view.id}`,
          group: 'Views',
          label: view.name,
          subtitle: view.query ? `Query: ${view.query}` : 'Saved workspace view',
          keywords: `${view.query} ${view.filterValue || ''}`,
          icon: <Bookmark className="w-4 h-4 text-blue-600 dark:text-blue-400" />,
          onSelect: () => {
            onClose();
            onApplySavedView(view);
          },
        });
      }
    }

    if (isVaultConfigured) {
      out.push({
        id: 'act-vault',
        group: 'Actions',
        label: isVaultLocked ? 'Unlock Sacred Vault' : 'Lock Sacred Vault Session',
        subtitle: isVaultLocked ? 'Open Settings to enter passphrase' : 'Clear decrypted key from memory',
        keywords: 'encrypt security passphrase lock',
        icon: isVaultLocked ? (
          <KeyRound className="w-4 h-4 text-amber-600" />
        ) : (
          <Lock className="w-4 h-4 text-amber-600" />
        ),
        onSelect: () => {
          onClose();
          if (isVaultLocked) onOpenSettings();
          else onLockVault();
        },
      });
    }

    const activeFolders = folders
      .filter((f) => !f.deletedAt)
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const f of activeFolders) {
      out.push({
        id: `fld-${f.id}`,
        group: 'Folders',
        label: f.name,
        subtitle: 'Open folder',
        icon: <Folder className="w-4 h-4 text-slate-400" />,
        onSelect: () => {
          onSelectFolder(f.name);
          onClose();
        },
      });
    }

    const tagSet = new Set<string>();
    const activeNotes = notes.filter((n) => !n.deletedAt);
    for (const n of activeNotes) {
      for (const t of n.tags) tagSet.add(t);
    }
    for (const tag of Array.from(tagSet).sort().slice(0, 20)) {
      out.push({
        id: `tag-${tag}`,
        group: 'Tags',
        label: `#${tag}`,
        subtitle: 'Filter by tag',
        icon: <Hash className="w-4 h-4 text-slate-400" />,
        onSelect: () => {
          onSelectTag(tag);
          onClose();
        },
      });
    }

    for (const n of activeNotes.slice(0, 80)) {
      const dueStr =
        typeof n.dueAt === 'number' && Number.isFinite(n.dueAt)
          ? ` · Due ${formatDueAt(n.dueAt).label}`
          : '';
      out.push({
        id: `note-${n.id}`,
        group: 'Notes',
        label: n.title || 'Untitled Note',
        subtitle: `${n.folder}${n.isLocked ? ' · Locked' : ''}${dueStr}`,
        keywords: n.isEncrypted && isVaultLocked ? '' : n.content.slice(0, 200),
        icon: n.isLocked ? (
          <Lock className="w-4 h-4 text-amber-500" />
        ) : (
          <FileText className="w-4 h-4 text-slate-400" />
        ),
        onSelect: () => {
          onOpenNote(n);
          onClose();
        },
      });
    }

    return out;
  }, [
    notes,
    folders,
    isDarkActive,
    hasDriveToken,
    isVaultConfigured,
    isVaultLocked,
    onClose,
    onFocusCapture,
    onViewUpcoming,
    onOpenSmartOrganize,
    onOpenAutoClean,
    onAutoSortInbox,
    onOpenImportModal,
    onExportZip,
    onToggleTheme,
    onSyncNow,
    onOpenSettings,
    onPushBridge,
    onLockVault,
    onSelectFolder,
    onSelectTag,
    onOpenNote,
    onOpenGraph,
    savedViews,
    onApplySavedView,
    onUndo,
    onRedo,
    canUndo,
    canRedo,
  ]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items.slice(0, 14);
    const terms = q.split(/\s+/).filter(Boolean);
    return items
      .filter((item) => {
        const hay = `${item.label} ${item.subtitle || ''} ${item.keywords || ''} ${item.group}`.toLowerCase();
        return terms.every((t) => hay.includes(t));
      })
      .slice(0, 16);
  }, [items, query]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  if (!open) return null;

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex((i) => (filtered.length > 0 ? (i + 1) % filtered.length : 0));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((i) =>
        filtered.length > 0 ? (i - 1 + filtered.length) % filtered.length : 0
      );
    } else if (e.key === 'Enter' && filtered[activeIndex]) {
      e.preventDefault();
      filtered[activeIndex].onSelect();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    }
  };

  return (
    <div
      className="fixed inset-0 z-[65] flex items-start justify-center pt-[12vh] bg-black/50 backdrop-blur-xs p-4 no-print"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={handleKeyDown}
        className="w-full max-w-xl rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-2xl overflow-hidden"
      >
        <div className="flex items-center gap-3 px-4 py-3 border-b border-slate-200 dark:border-slate-800">
          <Search className="w-4 h-4 text-slate-400 shrink-0" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Type a command, note title, folder, or #tag..."
            className="flex-1 bg-transparent text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none"
          />
          <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-[10px] font-mono text-slate-500">
            <Command className="w-3 h-3" />K
          </span>
        </div>

        <div className="max-h-[54vh] overflow-y-auto p-2 space-y-0.5">
          {filtered.length === 0 ? (
            <div className="py-10 text-center text-xs text-slate-500 dark:text-slate-400">
              No matching commands, folders, or notes.
            </div>
          ) : (
            filtered.map((item, idx) => {
              const selected = idx === activeIndex;
              return (
                <button
                  key={item.id}
                  type="button"
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={item.onSelect}
                  className={`w-full px-3 py-2.5 rounded-xl flex items-center justify-between gap-3 text-left transition-colors ${
                    selected
                      ? 'bg-blue-50 dark:bg-blue-950/60 text-slate-900 dark:text-white'
                      : 'text-slate-700 dark:text-slate-200 hover:bg-slate-100/70 dark:hover:bg-slate-800/70'
                  }`}
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <span className="shrink-0">{item.icon}</span>
                    <div className="min-w-0">
                      <p className="text-xs font-semibold truncate">{item.label}</p>
                      {item.subtitle && (
                        <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                          {item.subtitle}
                        </p>
                      )}
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <span className="text-[10px] uppercase tracking-wider text-slate-400 font-medium">
                      {item.group}
                    </span>
                    {selected && <CornerDownLeft className="w-3.5 h-3.5 text-blue-500" />}
                  </div>
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
};
