import type { FolderItem, Note } from '../types/note';

export type FolderSortMode = 'alpha' | 'count' | 'recent';
export type NoteSortMode = 'updated' | 'created' | 'title' | 'folder';
export type NoteTypeFilter = 'all' | 'checklists' | 'locked' | 'attachments';

export interface FolderTreeNode {
  path: string;
  name: string;
  depth: number;
  directCount: number;
  totalCount: number;
  latestActivity: number;
  children: FolderTreeNode[];
}

export function normalizeFolderPath(raw: string): string {
  const cleaned = raw
    .split('/')
    .map((seg) => seg.trim())
    .filter(Boolean)
    .slice(0, 4) // Keep hierarchy clean (up to 4 levels)
    .join('/');
  return cleaned || 'Inbox';
}

export function getParentFolder(folderPath: string): string | null {
  const parts = normalizeFolderPath(folderPath).split('/');
  if (parts.length <= 1) return null;
  return parts.slice(0, -1).join('/');
}

export function getFolderLeafName(folderPath: string): string {
  const parts = normalizeFolderPath(folderPath).split('/');
  return parts[parts.length - 1] || folderPath;
}

export function getAncestorPaths(folderPath: string): string[] {
  const parts = normalizeFolderPath(folderPath).split('/');
  const out: string[] = [];
  for (let i = 1; i <= parts.length; i++) {
    out.push(parts.slice(0, i).join('/'));
  }
  return out;
}

export function isFolderOrDescendant(noteFolder: string, targetFolder: string): boolean {
  const n = normalizeFolderPath(noteFolder);
  const t = normalizeFolderPath(targetFolder);
  return n === t || n.startsWith(`${t}/`);
}

export function ensureFolderHierarchy(
  desiredPaths: string[],
  existingFolders: FolderItem[]
): FolderItem[] {
  const map = new Map<string, FolderItem>();
  for (const f of existingFolders) {
    map.set(normalizeFolderPath(f.name).toLowerCase(), f);
  }

  const additions: FolderItem[] = [];
  let offset = 0;
  const now = Date.now();

  for (const raw of desiredPaths) {
    for (const ancestor of getAncestorPaths(raw)) {
      const key = ancestor.toLowerCase();
      if (!map.has(key)) {
        const item: FolderItem = {
          id: `folder-${now}-${offset}-${Math.random().toString(36).slice(2, 6)}`,
          name: ancestor,
          createdAt: now + offset,
          updatedAt: now + offset,
        };
        offset += 1;
        map.set(key, item);
        additions.push(item);
      } else {
        const existing = map.get(key)!;
        if (existing.deletedAt) {
          existing.deletedAt = null;
          existing.updatedAt = now + offset;
        }
      }
    }
  }

  return additions.length > 0 ? [...existingFolders, ...additions] : existingFolders;
}

export function renameFolderHierarchy(params: {
  oldPath: string;
  newPath: string;
  folders: FolderItem[];
  notes: Note[];
}): { folders: FolderItem[]; notes: Note[]; renamedPath: string; movedNotesCount: number } {
  const oldNorm = normalizeFolderPath(params.oldPath);
  const newNorm = normalizeFolderPath(params.newPath);

  if (oldNorm === 'Inbox' || oldNorm === newNorm || isFolderOrDescendant(newNorm, oldNorm)) {
    return {
      folders: params.folders,
      notes: params.notes,
      renamedPath: oldNorm,
      movedNotesCount: 0,
    };
  }

  const now = Date.now();
  const remapPath = (p: string): string => {
    const norm = normalizeFolderPath(p);
    if (norm === oldNorm) return newNorm;
    if (norm.startsWith(`${oldNorm}/`)) {
      return normalizeFolderPath(`${newNorm}${norm.slice(oldNorm.length)}`);
    }
    return norm;
  };

  let movedNotesCount = 0;
  const updatedNotes = params.notes.map((n) => {
    const cur = normalizeFolderPath(n.folder || 'Inbox');
    if (isFolderOrDescendant(cur, oldNorm)) {
      movedNotesCount += 1;
      return { ...n, folder: remapPath(cur), updatedAt: now };
    }
    return n;
  });

  const remappedFolders = params.folders.map((f) => {
    const cur = normalizeFolderPath(f.name);
    if (!f.deletedAt && isFolderOrDescendant(cur, oldNorm)) {
      return { ...f, name: remapPath(cur), updatedAt: now };
    }
    return f;
  });

  // Deduplicate folders by lowercase normalized path after rename
  const dedupedMap = new Map<string, FolderItem>();
  for (const f of remappedFolders) {
    const key = normalizeFolderPath(f.name).toLowerCase();
    const existing = dedupedMap.get(key);
    if (!existing || f.updatedAt > existing.updatedAt) {
      dedupedMap.set(key, f);
    }
  }

  const finalFolders = ensureFolderHierarchy([newNorm], Array.from(dedupedMap.values()));

  return {
    folders: finalFolders,
    notes: updatedNotes,
    renamedPath: newNorm,
    movedNotesCount,
  };
}

export function buildFolderTree(
  folders: FolderItem[],
  activeNotes: Note[],
  sortMode: FolderSortMode = 'alpha'
): FolderTreeNode[] {
  const activeFolders = folders.filter((f) => !f.deletedAt);
  const allPaths = new Set<string>();

  for (const f of activeFolders) {
    for (const anc of getAncestorPaths(f.name)) {
      allPaths.add(anc);
    }
  }
  for (const n of activeNotes) {
    for (const anc of getAncestorPaths(n.folder || 'Inbox')) {
      allPaths.add(anc);
    }
  }

  const directCounts = new Map<string, number>();
  const latestMap = new Map<string, number>();

  for (const n of activeNotes) {
    const fPath = normalizeFolderPath(n.folder || 'Inbox');
    directCounts.set(fPath, (directCounts.get(fPath) || 0) + 1);
    for (const anc of getAncestorPaths(fPath)) {
      latestMap.set(anc, Math.max(latestMap.get(anc) || 0, n.updatedAt));
    }
  }

  const nodeMap = new Map<string, FolderTreeNode>();
  for (const path of allPaths) {
    nodeMap.set(path, {
      path,
      name: getFolderLeafName(path),
      depth: path.split('/').length - 1,
      directCount: directCounts.get(path) || 0,
      totalCount: 0,
      latestActivity: latestMap.get(path) || 0,
      children: [],
    });
  }

  const roots: FolderTreeNode[] = [];
  for (const node of nodeMap.values()) {
    const parentPath = getParentFolder(node.path);
    if (parentPath && nodeMap.has(parentPath)) {
      nodeMap.get(parentPath)!.children.push(node);
    } else {
      roots.push(node);
    }
  }

  const computeRollup = (node: FolderTreeNode): number => {
    let sum = node.directCount;
    for (const child of node.children) {
      sum += computeRollup(child);
    }
    node.totalCount = sum;
    return sum;
  };
  roots.forEach(computeRollup);

  const sortNodes = (nodes: FolderTreeNode[]) => {
    nodes.sort((a, b) => {
      if (a.path === 'Inbox') return -1;
      if (b.path === 'Inbox') return 1;
      if (sortMode === 'count') {
        if (b.totalCount !== a.totalCount) return b.totalCount - a.totalCount;
      } else if (sortMode === 'recent') {
        if (b.latestActivity !== a.latestActivity) return b.latestActivity - a.latestActivity;
      }
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    });
    nodes.forEach((n) => sortNodes(n.children));
  };

  sortNodes(roots);
  return roots;
}

export function getChecklistStats(content: string): { total: number; done: number } {
  if (!content) return { total: 0, done: 0 };
  let total = 0;
  let done = 0;
  for (const line of content.split('\n')) {
    const m = /^\s*-\s+\[([ xX])\]\s+/.exec(line);
    if (m) {
      total += 1;
      if (m[1].toLowerCase() === 'x') done += 1;
    }
  }
  return { total, done };
}
