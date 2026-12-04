import React, { useMemo, useState } from 'react';
import {
  Archive,
  Bookmark,
  CalendarClock,
  ChevronDown,
  ChevronRight,
  DatabaseZap,
  Folder,
  FolderOpen,
  FolderPlus,
  Hash,
  Inbox,
  Layers,
  Network,
  Pencil,
  Sparkles,
  Trash2,
  Upload,
  Wand2,
  X,
} from 'lucide-react';
import type { FolderItem, Note, SavedSmartView } from '../types/note';
import {
  buildFolderTree,
  isFolderOrDescendant,
  type FolderSortMode,
  type FolderTreeNode,
} from '../lib/folders';

export type SidebarFilter =
  | { type: 'all' }
  | { type: 'upcoming' }
  | { type: 'folder'; folder: string }
  | { type: 'tag'; tag: string }
  | { type: 'archived' }
  | { type: 'trash' };

interface SidebarProps {
  openMobile: boolean;
  onCloseMobile: () => void;
  collapsedDesktop: boolean;
  filter: SidebarFilter;
  onSelectFilter: (f: SidebarFilter) => void;
  notes: Note[];
  folders: FolderItem[];
  folderSort: FolderSortMode;
  onChangeFolderSort: (mode: FolderSortMode) => void;
  onCreateFolder: (path: string) => void;
  onRenameFolder: (oldPath: string, newPath: string) => void;
  onReparentFolder?: (oldPath: string, newParentPath: string | null) => void;
  onDropNoteToFolder: (noteId: string, folderPath: string) => void;
  onDeleteFolder: (path: string) => void;
  onAutoSortInbox: () => void;
  autoSortingInbox: boolean;
  onOpenAutoClean: () => void;
  onOpenImportModal: () => void;
  importingNotes: boolean;
  backfillProgress: { done: number; total: number } | null;
  onTriggerBackfill: () => void;
  savedViews?: SavedSmartView[];
  onApplySavedView?: (view: SavedSmartView) => void;
  onDeleteSavedView?: (viewId: string) => void;
  onOpenGraph?: () => void;
}

export const Sidebar: React.FC<SidebarProps> = ({
  openMobile,
  onCloseMobile,
  collapsedDesktop,
  filter,
  onSelectFilter,
  notes,
  folders,
  folderSort,
  onChangeFolderSort,
  onCreateFolder,
  onRenameFolder,
  onReparentFolder,
  onDropNoteToFolder,
  onDeleteFolder,
  onAutoSortInbox,
  autoSortingInbox,
  onOpenAutoClean,
  onOpenImportModal,
  importingNotes,
  backfillProgress,
  onTriggerBackfill,
  savedViews = [],
  onApplySavedView,
  onDeleteSavedView,
  onOpenGraph,
}) => {
  const [creatingParent, setCreatingParent] = useState<string | null>(null);
  const [newFolderName, setNewFolderName] = useState('');
  const [renamingPath, setRenamingPath] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [dragOverPath, setDragOverPath] = useState<string | null>(null);
  const [draggingFolderPath, setDraggingFolderPath] = useState<string | null>(null);
  const [collapsedNodes, setCollapsedNodes] = useState<Set<string>>(new Set());

  const activeNotes = useMemo(
    () => notes.filter((n) => !n.deletedAt && !n.isArchived),
    [notes]
  );
  const upcomingCount = useMemo(
    () => activeNotes.filter((n) => typeof n.dueAt === 'number' && Number.isFinite(n.dueAt)).length,
    [activeNotes]
  );
  const overdueCount = useMemo(() => {
    const now = Date.now();
    return activeNotes.filter(
      (n) => typeof n.dueAt === 'number' && Number.isFinite(n.dueAt) && n.dueAt < now
    ).length;
  }, [activeNotes]);
  const archivedCount = useMemo(
    () => notes.filter((n) => !n.deletedAt && n.isArchived).length,
    [notes]
  );
  const trashedCount = useMemo(
    () => notes.filter((n) => Boolean(n.deletedAt)).length,
    [notes]
  );
  const inboxCount = useMemo(
    () => activeNotes.filter((n) => (n.folder || 'Inbox') === 'Inbox').length,
    [activeNotes]
  );
  const unindexedCount = useMemo(
    () =>
      activeNotes.filter(
        (n) =>
          !n.isEncrypted &&
          (!n.embedding || n.embedding.length === 0) &&
          (n.title.trim() || n.content.trim()).length >= 10
      ).length,
    [activeNotes]
  );

  const folderTree = useMemo(
    () => buildFolderTree(folders, activeNotes, folderSort),
    [folders, activeNotes, folderSort]
  );

  const topTags = useMemo(() => {
    const counts = new Map<string, number>();
    for (const n of activeNotes) {
      for (const t of n.tags) {
        counts.set(t, (counts.get(t) || 0) + 1);
      }
    }
    return Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 12);
  }, [activeNotes]);

  const handleAddFolder = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newFolderName.trim().replace(/^\/+|\/+$/g, '');
    if (!trimmed) return;
    const fullPath =
      creatingParent && creatingParent !== '__ROOT__'
        ? `${creatingParent}/${trimmed}`
        : trimmed;
    onCreateFolder(fullPath);
    setNewFolderName('');
    setCreatingParent(null);
    if (creatingParent && creatingParent !== '__ROOT__') {
      setCollapsedNodes((prev) => {
        const next = new Set(prev);
        next.delete(creatingParent);
        return next;
      });
    }
  };

  const handleCommitRename = (e: React.FormEvent) => {
    e.preventDefault();
    if (!renamingPath) return;
    const cleaned = renameValue.trim().replace(/^\/+|\/+$/g, '');
    if (cleaned && cleaned !== renamingPath) {
      onRenameFolder(renamingPath, cleaned);
    }
    setRenamingPath(null);
    setRenameValue('');
  };

  const toggleNodeCollapse = (path: string) => {
    setCollapsedNodes((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const canDropFolderOnTarget = (srcPath: string | null, targetPath: string): boolean => {
    if (!srcPath || !onReparentFolder) return false;
    if (srcPath === 'Inbox' || targetPath === 'Inbox') return false;
    if (isFolderOrDescendant(targetPath, srcPath)) return false;
    return true;
  };

  const navItemClass = (active: boolean) =>
    `w-full min-h-[40px] px-2.5 py-1.5 rounded-xl flex items-center justify-between gap-2 text-sm font-medium transition-colors ${
      active
        ? 'bg-blue-50 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300'
        : 'text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800/70'
    }`;

  const renderFolderNode = (node: FolderTreeNode): React.ReactNode => {
    const isActive = filter.type === 'folder' && filter.folder === node.path;
    const hasChildren = node.children.length > 0;
    const isCollapsed = collapsedNodes.has(node.path);
    const isInbox = node.path === 'Inbox';
    const isDragOver = dragOverPath === node.path;
    const Icon = isInbox ? Inbox : isActive ? FolderOpen : Folder;

    return (
      <div key={node.path}>
        {renamingPath === node.path ? (
          <form
            onSubmit={handleCommitRename}
            style={{ paddingLeft: `${12 + node.depth * 14}px` }}
            className="pr-1.5 py-1 flex items-center gap-1"
          >
            <input
              type="text"
              autoFocus
              value={renameValue}
              onChange={(e) => setRenameValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  setRenamingPath(null);
                  setRenameValue('');
                }
              }}
              aria-label={`Rename folder ${node.path}`}
              className="flex-1 min-w-0 min-h-[34px] rounded-lg border border-blue-500 bg-white dark:bg-slate-900 px-2 text-xs text-slate-800 dark:text-slate-100 focus:outline-none"
            />
            <button
              type="submit"
              className="min-h-[34px] px-2 rounded-lg bg-blue-600 text-white text-[11px] font-semibold"
            >
              Save
            </button>
          </form>
        ) : (
          <div
            draggable={!isInbox && renamingPath !== node.path && Boolean(onReparentFolder)}
            onDragStart={(e) => {
              if (isInbox || !onReparentFolder) return;
              e.stopPropagation();
              e.dataTransfer.setData('text/dropkeep-folder-path', node.path);
              e.dataTransfer.effectAllowed = 'move';
              setDraggingFolderPath(node.path);
            }}
            onDragEnd={() => {
              setDraggingFolderPath(null);
              setDragOverPath(null);
            }}
            onDragOver={(e) => {
              const hasNote = e.dataTransfer.types.includes('text/dropkeep-note-id');
              const hasFolder = e.dataTransfer.types.includes('text/dropkeep-folder-path');
              if (hasNote || (hasFolder && canDropFolderOnTarget(draggingFolderPath, node.path))) {
                e.preventDefault();
                setDragOverPath(node.path);
              }
            }}
            onDragLeave={() => {
              setDragOverPath((cur) => (cur === node.path ? null : cur));
            }}
            onDrop={(e) => {
              const folderSrc = e.dataTransfer.getData('text/dropkeep-folder-path');
              const noteId = e.dataTransfer.getData('text/dropkeep-note-id');
              setDragOverPath(null);
              setDraggingFolderPath(null);
              if (folderSrc && canDropFolderOnTarget(folderSrc, node.path)) {
                e.preventDefault();
                e.stopPropagation();
                onReparentFolder?.(folderSrc, node.path);
                return;
              }
              if (noteId) {
                e.preventDefault();
                e.stopPropagation();
                onDropNoteToFolder(noteId, node.path);
              }
            }}
            className={`group flex items-center gap-1 rounded-xl pr-1 transition-colors ${
              isDragOver
                ? 'bg-blue-100 dark:bg-blue-900/50 ring-1 ring-blue-500'
                : isActive
                ? 'bg-blue-50 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300'
                : 'text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800/70'
            }`}
            style={{ paddingLeft: `${8 + node.depth * 14}px` }}
          >
            {hasChildren ? (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  toggleNodeCollapse(node.path);
                }}
                aria-label={isCollapsed ? `Expand ${node.name}` : `Collapse ${node.name}`}
                className="w-6 h-8 flex items-center justify-center rounded text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 shrink-0"
              >
                {isCollapsed ? (
                  <ChevronRight className="w-3.5 h-3.5" />
                ) : (
                  <ChevronDown className="w-3.5 h-3.5" />
                )}
              </button>
            ) : (
              <span className="w-4 shrink-0" />
            )}

            <button
              type="button"
              onClick={() => {
                onSelectFilter({ type: 'folder', folder: node.path });
                onCloseMobile();
              }}
              className="flex-1 min-w-0 min-h-[38px] py-1 flex items-center gap-2 text-left text-sm font-medium"
            >
              <Icon className="w-4 h-4 shrink-0 opacity-85" />
              <span className="truncate">{node.name}</span>
            </button>

            <div className="flex items-center gap-0.5 shrink-0">
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setCreatingParent(node.path);
                  setNewFolderName('');
                }}
                title={`Add subfolder in ${node.name}`}
                className="w-6 h-7 flex items-center justify-center rounded-md opacity-0 group-hover:opacity-100 focus:opacity-100 text-slate-400 hover:text-blue-600 dark:hover:text-blue-400 hover:bg-white/60 dark:hover:bg-slate-900/60 transition-opacity"
              >
                <FolderPlus className="w-3.5 h-3.5" />
              </button>

              {!isInbox && (
                <>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setRenamingPath(node.path);
                      setRenameValue(node.path);
                    }}
                    title={`Rename / reparent ${node.path}`}
                    className="w-6 h-7 flex items-center justify-center rounded-md opacity-0 group-hover:opacity-100 focus:opacity-100 text-slate-400 hover:text-blue-600 dark:hover:text-blue-400 hover:bg-white/60 dark:hover:bg-slate-900/60 transition-opacity"
                  >
                    <Pencil className="w-3 h-3" />
                  </button>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onDeleteFolder(node.path);
                    }}
                    title={`Remove folder ${node.name}`}
                    className="w-6 h-7 flex items-center justify-center rounded-md opacity-0 group-hover:opacity-100 focus:opacity-100 text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 hover:bg-white/60 dark:hover:bg-slate-900/60 transition-opacity"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                </>
              )}

              <span className="min-w-[20px] text-right pr-1 text-xs tabular-nums text-slate-400">
                {node.totalCount}
              </span>
            </div>
          </div>
        )}

        {creatingParent === node.path && (
          <form
            onSubmit={handleAddFolder}
            style={{ paddingLeft: `${26 + node.depth * 14}px` }}
            className="pr-2 py-1.5 flex items-center gap-1.5"
          >
            <input
              type="text"
              autoFocus
              value={newFolderName}
              onChange={(e) => setNewFolderName(e.target.value)}
              placeholder={`Subfolder in ${node.name}`}
              className="flex-1 min-w-0 min-h-[34px] rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 text-xs text-slate-800 dark:text-slate-100 focus:border-blue-500 focus:outline-none"
            />
            <button
              type="submit"
              className="min-h-[34px] px-2.5 rounded-lg bg-blue-600 text-white text-xs font-semibold"
            >
              Add
            </button>
          </form>
        )}

        {hasChildren && !isCollapsed && (
          <div className="space-y-0.5">{node.children.map(renderFolderNode)}</div>
        )}
      </div>
    );
  };

  const content = (
    <div className="flex flex-col h-full">
      <div className="flex items-center justify-between px-4 py-3 lg:hidden border-b border-slate-200 dark:border-slate-800">
        <span className="font-display font-bold text-base text-slate-900 dark:text-white">
          DropKeep
        </span>
        <button
          type="button"
          onClick={onCloseMobile}
          aria-label="Close sidebar"
          className="min-w-[40px] min-h-[40px] flex items-center justify-center rounded-lg text-slate-500"
        >
          <X className="w-5 h-5" />
        </button>
      </div>

      <nav className="flex-1 overflow-y-auto p-3 space-y-1">
        <button
          type="button"
          onClick={() => {
            onSelectFilter({ type: 'all' });
            onCloseMobile();
          }}
          className={navItemClass(filter.type === 'all')}
        >
          <span className="flex items-center gap-2.5 truncate">
            <Layers className="w-4 h-4 shrink-0" />
            <span className="truncate">All Notes</span>
          </span>
          <span className="text-xs tabular-nums text-slate-400">{activeNotes.length}</span>
        </button>

        <button
          type="button"
          onClick={() => {
            onSelectFilter({ type: 'upcoming' });
            onCloseMobile();
          }}
          className={navItemClass(filter.type === 'upcoming')}
        >
          <span className="flex items-center gap-2.5 truncate">
            <CalendarClock
              className={`w-4 h-4 shrink-0 ${
                overdueCount > 0 ? 'text-rose-500 dark:text-rose-400' : ''
              }`}
            />
            <span className="truncate">Today &amp; Upcoming</span>
          </span>
          <span
            className={`text-xs tabular-nums ${
              overdueCount > 0 ? 'text-rose-600 dark:text-rose-400 font-semibold' : 'text-slate-400'
            }`}
          >
            {upcomingCount}
          </span>
        </button>

        {onOpenGraph && (
          <button
            type="button"
            onClick={() => {
              onOpenGraph();
              onCloseMobile();
            }}
            className={navItemClass(false)}
          >
            <span className="flex items-center gap-2.5 truncate">
              <Network className="w-4 h-4 shrink-0" />
              <span className="truncate">Knowledge Graph</span>
            </span>
          </button>
        )}

        {savedViews.length > 0 && onApplySavedView && (
          <div className="pt-3 pb-1 space-y-1">
            <div className="px-2 text-xs font-semibold text-slate-500 dark:text-slate-400">
              Saved Views
            </div>
            <div className="space-y-0.5">
              {savedViews.map((view) => (
                <div key={view.id} className="group flex items-center gap-1 rounded-xl pr-1 hover:bg-slate-100 dark:hover:bg-slate-800/70">
                  <button
                    type="button"
                    onClick={() => {
                      onApplySavedView(view);
                      onCloseMobile();
                    }}
                    className="flex-1 min-w-0 min-h-[36px] px-2.5 py-1 flex items-center gap-2 text-left text-xs font-medium text-slate-700 dark:text-slate-300"
                  >
                    <Bookmark className="w-3.5 h-3.5 shrink-0 text-blue-600 dark:text-blue-400" />
                    <span className="truncate">{view.name}</span>
                  </button>
                  {onDeleteSavedView && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onDeleteSavedView(view.id);
                      }}
                      aria-label={`Remove saved view ${view.name}`}
                      className="w-6 h-6 flex items-center justify-center rounded opacity-0 group-hover:opacity-100 focus:opacity-100 text-slate-400 hover:text-rose-600"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Folders Header + Sort Control */}
        <div className="pt-3 pb-1 px-2 flex items-center justify-between gap-2">
          <span className="text-xs font-semibold text-slate-500 dark:text-slate-400">
            Folders
          </span>
          <div className="flex items-center gap-1">
            <select
              aria-label="Sort folders"
              value={folderSort}
              onChange={(e) => onChangeFolderSort(e.target.value as FolderSortMode)}
              className="h-6 rounded bg-transparent text-[11px] font-medium text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200 focus:outline-none cursor-pointer"
            >
              <option value="alpha">A–Z</option>
              <option value="count">Most notes</option>
              <option value="recent">Recent</option>
            </select>
            <button
              type="button"
              onClick={() => {
                setCreatingParent((prev) => (prev === '__ROOT__' ? null : '__ROOT__'));
                setNewFolderName('');
              }}
              title="New root folder"
              className="p-1 rounded text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
            >
              <FolderPlus className="w-4 h-4" />
            </button>
          </div>
        </div>

        {draggingFolderPath && draggingFolderPath.includes('/') && onReparentFolder && (
          <div
            onDragOver={(e) => {
              if (e.dataTransfer.types.includes('text/dropkeep-folder-path')) {
                e.preventDefault();
                setDragOverPath('__TOP__');
              }
            }}
            onDragLeave={() => setDragOverPath((cur) => (cur === '__TOP__' ? null : cur))}
            onDrop={(e) => {
              const folderSrc = e.dataTransfer.getData('text/dropkeep-folder-path');
              setDragOverPath(null);
              setDraggingFolderPath(null);
              if (folderSrc) {
                e.preventDefault();
                onReparentFolder(folderSrc, null);
              }
            }}
            className={`mx-1 mb-1 rounded-lg border border-dashed px-2.5 py-1.5 text-[11px] font-medium text-center transition-colors ${
              dragOverPath === '__TOP__'
                ? 'border-blue-500 bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300'
                : 'border-slate-300 dark:border-slate-700 text-slate-500 dark:text-slate-400'
            }`}
          >
            Drop folder here to move to top level
          </div>
        )}

        {creatingParent === '__ROOT__' && (
          <form onSubmit={handleAddFolder} className="px-1 pb-2 flex items-center gap-1.5">
            <input
              type="text"
              autoFocus
              value={newFolderName}
              onChange={(e) => setNewFolderName(e.target.value)}
              placeholder="Folder or Parent/Sub"
              className="flex-1 min-w-0 min-h-[36px] rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 text-xs text-slate-800 dark:text-slate-100 focus:border-blue-500 focus:outline-none"
            />
            <button
              type="submit"
              className="min-h-[36px] px-2.5 rounded-lg bg-blue-600 text-white text-xs font-semibold"
            >
              Add
            </button>
          </form>
        )}

        <div className="space-y-0.5">{folderTree.map(renderFolderNode)}</div>

        {inboxCount > 0 && (
          <div className="pt-1.5 px-1">
            <button
              type="button"
              disabled={autoSortingInbox}
              onClick={onAutoSortInbox}
              className="w-full min-h-[36px] px-2.5 py-1.5 rounded-lg border border-blue-200/80 dark:border-blue-900/70 bg-blue-50/60 dark:bg-blue-950/30 hover:bg-blue-100/70 dark:hover:bg-blue-950/60 text-xs font-medium text-blue-700 dark:text-blue-300 flex items-center justify-center gap-1.5 transition-colors disabled:opacity-50"
            >
              <Sparkles className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">
                {autoSortingInbox
                  ? 'Auto-sorting Inbox...'
                  : `Auto-sort Inbox (${inboxCount})`}
              </span>
            </button>
          </div>
        )}

        {/* Tags */}
        {topTags.length > 0 && (
          <div className="pt-3 border-t border-slate-200/70 dark:border-slate-800 space-y-1">
            <div className="px-2 pb-1 text-xs font-semibold text-slate-500 dark:text-slate-400">
              Tags
            </div>
            <div className="space-y-0.5">
              {topTags.map(([tag, count]) => {
                const isActive = filter.type === 'tag' && filter.tag === tag;
                return (
                  <button
                    key={tag}
                    type="button"
                    onClick={() => {
                      onSelectFilter({ type: 'tag', tag });
                      onCloseMobile();
                    }}
                    className={navItemClass(isActive)}
                  >
                    <span className="flex items-center gap-2 truncate">
                      <Hash className="w-3.5 h-3.5 shrink-0 text-slate-400" />
                      <span className="truncate">{tag}</span>
                    </span>
                    <span className="text-xs tabular-nums text-slate-400">{count}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Archive & Trash */}
        <div className="pt-3 border-t border-slate-200/70 dark:border-slate-800 space-y-1">
          <button
            type="button"
            onClick={() => {
              onSelectFilter({ type: 'archived' });
              onCloseMobile();
            }}
            className={navItemClass(filter.type === 'archived')}
          >
            <span className="flex items-center gap-2.5 truncate">
              <Archive className="w-4 h-4 shrink-0" />
              <span className="truncate">Archived</span>
            </span>
            <span className="text-xs tabular-nums text-slate-400">{archivedCount}</span>
          </button>

          <button
            type="button"
            onClick={() => {
              onSelectFilter({ type: 'trash' });
              onCloseMobile();
            }}
            className={navItemClass(filter.type === 'trash')}
          >
            <span className="flex items-center gap-2.5 truncate">
              <Trash2 className="w-4 h-4 shrink-0" />
              <span className="truncate">Trash</span>
            </span>
            <span className="text-xs tabular-nums text-slate-400">{trashedCount}</span>
          </button>
        </div>
      </nav>

      {/* Bottom Workspace AI Clean, Importer & Semantic Index Backfill */}
      <div className="p-3 border-t border-slate-200 dark:border-slate-800 space-y-2">
        <button
          type="button"
          onClick={() => {
            onOpenAutoClean();
            onCloseMobile();
          }}
          className="w-full min-h-[40px] px-3 py-2 rounded-xl border border-blue-200 dark:border-blue-900/80 bg-blue-50/70 dark:bg-blue-950/35 hover:bg-blue-100/70 dark:hover:bg-blue-950/60 text-xs font-semibold text-blue-700 dark:text-blue-300 flex items-center justify-center gap-2 transition-colors"
        >
          <Wand2 className="w-4 h-4 shrink-0" />
          <span className="truncate">Auto-Clean All Notes</span>
        </button>

        <button
          type="button"
          disabled={importingNotes}
          onClick={onOpenImportModal}
          className="w-full min-h-[42px] px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-200 flex items-center justify-center gap-2 transition-colors"
        >
          <Upload className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" />
          <span className="truncate">
            {importingNotes ? 'Importing Notes...' : 'Import Notes (Keep, Apple, Bear, MD)'}
          </span>
        </button>

        {backfillProgress ? (
          <div className="px-2 py-1.5 text-xs text-slate-500 dark:text-slate-400 flex items-center justify-between tabular-nums">
            <span>Indexing embeddings</span>
            <span>
              {backfillProgress.done}/{backfillProgress.total}
            </span>
          </div>
        ) : unindexedCount > 0 ? (
          <button
            type="button"
            onClick={onTriggerBackfill}
            className="w-full min-h-[36px] px-3 py-1.5 rounded-lg text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center justify-center gap-1.5 transition-colors"
          >
            <DatabaseZap className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400" />
            <span className="tabular-nums">Index {unindexedCount} notes for AI search</span>
          </button>
        ) : null}
      </div>
    </div>
  );

  return (
    <>
      <aside
        className={`no-print hidden lg:block shrink-0 border-r border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 transition-[width] duration-200 overflow-hidden ${
          collapsedDesktop ? 'w-0 border-r-0' : 'w-68'
        }`}
      >
        <div className="w-68 h-[calc(100vh-64px)] sticky top-16">{content}</div>
      </aside>

      {openMobile && (
        <div
          className="no-print fixed inset-0 z-50 lg:hidden bg-black/50 backdrop-blur-xs"
          onClick={onCloseMobile}
        >
          <aside
            onClick={(e) => e.stopPropagation()}
            className="w-76 max-w-[85vw] h-full bg-white dark:bg-slate-950 border-r border-slate-200 dark:border-slate-800 shadow-2xl"
          >
            {content}
          </aside>
        </div>
      )}
    </>
  );
};
