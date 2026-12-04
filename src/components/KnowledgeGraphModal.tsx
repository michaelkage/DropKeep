import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Folder, Network, RotateCcw, Search, X, ZoomIn, ZoomOut } from 'lucide-react';
import type { FolderItem, Note } from '../types/note';
import { extractWikiLinks } from '../lib/heuristics';
import { useFocusTrap } from '../hooks/useFocusTrap';

interface KnowledgeGraphModalProps {
  open: boolean;
  notes: Note[];
  folders: FolderItem[];
  isVaultLocked: boolean;
  onClose: () => void;
  onSelectNote: (note: Note) => void;
}

interface GraphNode {
  id: string;
  note: Note;
  title: string;
  folder: string;
  degree: number;
  x: number;
  y: number;
}

interface GraphEdge {
  source: string;
  target: string;
}

const SVG_WIDTH = 860;
const SVG_HEIGHT = 540;

export const KnowledgeGraphModal: React.FC<KnowledgeGraphModalProps> = ({
  open,
  notes,
  folders,
  isVaultLocked,
  onClose,
  onSelectNote,
}) => {
  const [folderFilter, setFolderFilter] = useState<string>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [zoom, setZoom] = useState(1);
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  useFocusTrap(open, dialogRef);

  useEffect(() => {
    if (!open) {
      setHoveredNodeId(null);
      setZoom(1);
    }
  }, [open]);

  const folderOptions = useMemo(() => {
    const names = new Set(folders.filter((f) => !f.deletedAt).map((f) => f.name));
    return Array.from(names).sort((a, b) => a.localeCompare(b));
  }, [folders]);

  const { graphNodes, graphEdges } = useMemo(() => {
    const active = notes.filter((n) => !n.deletedAt);
    const filteredByFolder =
      folderFilter === 'ALL'
        ? active
        : active.filter((n) => n.folder === folderFilter);

    const byTitle = new Map<string, string>();
    for (const n of filteredByFolder) {
      const t = n.title.trim().toLowerCase();
      if (t && !byTitle.has(t)) byTitle.set(t, n.id);
    }

    const allowedIds = new Set(filteredByFolder.map((n) => n.id));
    const edgeSet = new Set<string>();
    const rawEdges: GraphEdge[] = [];
    const degreeMap = new Map<string, number>();

    const addEdge = (a: string, b: string) => {
      if (a === b || !allowedIds.has(a) || !allowedIds.has(b)) return;
      const key = a < b ? `${a}::${b}` : `${b}::${a}`;
      if (edgeSet.has(key)) return;
      edgeSet.add(key);
      rawEdges.push({ source: a, target: b });
      degreeMap.set(a, (degreeMap.get(a) || 0) + 1);
      degreeMap.set(b, (degreeMap.get(b) || 0) + 1);
    };

    for (const n of filteredByFolder) {
      for (const relId of n.relatedNoteIds || []) {
        addEdge(n.id, relId);
      }
      if (!(n.isEncrypted && isVaultLocked)) {
        for (const linkTitle of extractWikiLinks(n.content)) {
          const targetId = byTitle.get(linkTitle.toLowerCase());
          if (targetId) addEdge(n.id, targetId);
        }
      }
    }

    // Prioritize connected notes, cap at 80 for crisp legibility
    const sorted = [...filteredByFolder]
      .sort((a, b) => {
        const degDiff = (degreeMap.get(b.id) || 0) - (degreeMap.get(a.id) || 0);
        if (degDiff !== 0) return degDiff;
        return b.updatedAt - a.updatedAt;
      })
      .slice(0, 80);

    const cappedSet = new Set(sorted.map((n) => n.id));
    const finalEdges = rawEdges.filter(
      (e) => cappedSet.has(e.source) && cappedSet.has(e.target)
    );

    // Deterministic circular initialization + simple spring relaxation
    const count = Math.max(1, sorted.length);
    const cx = SVG_WIDTH / 2;
    const cy = SVG_HEIGHT / 2;
    const radius = Math.min(SVG_WIDTH, SVG_HEIGHT) * 0.36;

    const nodesArr: GraphNode[] = sorted.map((n, idx) => {
      const angle = (idx / count) * Math.PI * 2;
      const ringFactor = (degreeMap.get(n.id) || 0) > 0 ? 0.72 : 1;
      return {
        id: n.id,
        note: n,
        title: n.title?.trim() || 'Untitled Note',
        folder: n.folder || 'Inbox',
        degree: degreeMap.get(n.id) || 0,
        x: cx + Math.cos(angle) * radius * ringFactor,
        y: cy + Math.sin(angle) * radius * ringFactor,
      };
    });

    const nodeIndexMap = new Map(nodesArr.map((node, i) => [node.id, i]));

    // 45 deterministic relaxation iterations
    for (let iter = 0; iter < 45; iter++) {
      const dx = new Float64Array(nodesArr.length);
      const dy = new Float64Array(nodesArr.length);

      for (let i = 0; i < nodesArr.length; i++) {
        for (let j = i + 1; j < nodesArr.length; j++) {
          const vx = nodesArr[i].x - nodesArr[j].x;
          const vy = nodesArr[i].y - nodesArr[j].y;
          const distSq = Math.max(400, vx * vx + vy * vy);
          const force = 1600 / distSq;
          const invDist = 1 / Math.sqrt(distSq);
          const fx = vx * invDist * force;
          const fy = vy * invDist * force;
          dx[i] += fx;
          dy[i] += fy;
          dx[j] -= fx;
          dy[j] -= fy;
        }
      }

      for (const edge of finalEdges) {
        const ai = nodeIndexMap.get(edge.source);
        const bi = nodeIndexMap.get(edge.target);
        if (ai === undefined || bi === undefined) continue;
        const vx = nodesArr[bi].x - nodesArr[ai].x;
        const vy = nodesArr[bi].y - nodesArr[ai].y;
        const dist = Math.max(1, Math.hypot(vx, vy));
        const pull = (dist - 110) * 0.04;
        const fx = (vx / dist) * pull;
        const fy = (vy / dist) * pull;
        dx[ai] += fx;
        dy[ai] += fy;
        dx[bi] -= fx;
        dy[bi] -= fy;
      }

      for (let i = 0; i < nodesArr.length; i++) {
        // Gentle pull toward center
        dx[i] += (cx - nodesArr[i].x) * 0.018;
        dy[i] += (cy - nodesArr[i].y) * 0.018;
        nodesArr[i].x = Math.max(48, Math.min(SVG_WIDTH - 48, nodesArr[i].x + dx[i]));
        nodesArr[i].y = Math.max(44, Math.min(SVG_HEIGHT - 44, nodesArr[i].y + dy[i]));
      }
    }

    return { graphNodes: nodesArr, graphEdges: finalEdges };
  }, [notes, folderFilter, isVaultLocked]);

  if (!open) return null;

  const nodeLookup = new Map(graphNodes.map((n) => [n.id, n]));
  const queryLower = searchQuery.trim().toLowerCase();
  const hoveredNode = hoveredNodeId ? nodeLookup.get(hoveredNodeId) || null : null;

  const viewWidth = SVG_WIDTH / zoom;
  const viewHeight = SVG_HEIGHT / zoom;
  const viewX = (SVG_WIDTH - viewWidth) / 2;
  const viewY = (SVG_HEIGHT - viewHeight) / 2;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 backdrop-blur-sm p-4 no-print"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="knowledge-graph-title"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-5xl max-h-[90vh] flex flex-col rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-2xl overflow-hidden"
      >
        <div className="flex flex-wrap items-center justify-between gap-3 px-6 py-4 border-b border-slate-200 dark:border-slate-800">
          <div className="flex items-center gap-2.5">
            <Network className="w-5 h-5 text-blue-600 dark:text-blue-400" />
            <div>
              <h2
                id="knowledge-graph-title"
                className="font-display text-lg font-semibold text-slate-900 dark:text-slate-100"
              >
                Knowledge Graph
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                {graphNodes.length} notes · {graphEdges.length} wiki &amp; related links
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Highlight node..."
                aria-label="Highlight graph node"
                className="min-h-[34px] pl-8 pr-3 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs text-slate-800 dark:text-slate-100 focus:border-blue-500 focus:outline-none"
              />
            </div>

            <div className="inline-flex items-center gap-1.5">
              <Folder className="w-3.5 h-3.5 text-slate-400" />
              <select
                aria-label="Filter graph by folder"
                value={folderFilter}
                onChange={(e) => setFolderFilter(e.target.value)}
                className="min-h-[34px] max-w-[160px] rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2.5 text-xs text-slate-800 dark:text-slate-100"
              >
                <option value="ALL">All Folders</option>
                {folderOptions.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
            </div>

            <div className="inline-flex items-center rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950">
              <button
                type="button"
                onClick={() => setZoom((z) => Math.max(0.6, +(z - 0.2).toFixed(2)))}
                title="Zoom out"
                aria-label="Zoom out"
                className="min-w-[32px] min-h-[32px] flex items-center justify-center text-slate-600 dark:text-slate-300 hover:text-blue-600"
              >
                <ZoomOut className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setZoom(1)}
                title="Reset zoom"
                aria-label="Reset zoom"
                className="min-w-[32px] min-h-[32px] flex items-center justify-center text-slate-600 dark:text-slate-300 hover:text-blue-600 border-x border-slate-200 dark:border-slate-700"
              >
                <RotateCcw className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setZoom((z) => Math.min(2.2, +(z + 0.2).toFixed(2)))}
                title="Zoom in"
                aria-label="Zoom in"
                className="min-w-[32px] min-h-[32px] flex items-center justify-center text-slate-600 dark:text-slate-300 hover:text-blue-600"
              >
                <ZoomIn className="w-3.5 h-3.5" />
              </button>
            </div>

            <button
              type="button"
              onClick={onClose}
              aria-label="Close knowledge graph"
              className="min-w-[36px] min-h-[36px] flex items-center justify-center rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        <div className="relative flex-1 bg-slate-50 dark:bg-slate-950 overflow-hidden min-h-[400px]">
          {graphNodes.length === 0 ? (
            <div className="h-full min-h-[380px] flex items-center justify-center text-sm text-slate-500 dark:text-slate-400">
              No active notes in this scope to visualize.
            </div>
          ) : (
            <svg
              viewBox={`${viewX} ${viewY} ${viewWidth} ${viewHeight}`}
              className="w-full h-[520px] select-none"
            >
              {graphEdges.map((edge) => {
                const a = nodeLookup.get(edge.source);
                const b = nodeLookup.get(edge.target);
                if (!a || !b) return null;
                const active = hoveredNodeId === a.id || hoveredNodeId === b.id;
                return (
                  <line
                    key={`${edge.source}-${edge.target}`}
                    x1={a.x}
                    y1={a.y}
                    x2={b.x}
                    y2={b.y}
                    stroke={active ? '#2563eb' : '#94a3b8'}
                    strokeOpacity={active ? 0.9 : 0.35}
                    strokeWidth={active ? 2.2 : 1.2}
                  />
                );
              })}

              {graphNodes.map((node) => {
                const isMatch =
                  queryLower.length > 0 &&
                  (node.title.toLowerCase().includes(queryLower) ||
                    node.folder.toLowerCase().includes(queryLower));
                const isHovered = hoveredNodeId === node.id;
                const radius = Math.min(18, 8 + node.degree * 2.2);
                const dimmed = queryLower.length > 0 && !isMatch;

                return (
                  <g
                    key={node.id}
                    transform={`translate(${node.x}, ${node.y})`}
                    onMouseEnter={() => setHoveredNodeId(node.id)}
                    onMouseLeave={() => setHoveredNodeId(null)}
                    onClick={() => {
                      onSelectNote(node.note);
                      onClose();
                    }}
                    style={{ cursor: 'pointer', opacity: dimmed ? 0.3 : 1 }}
                  >
                    <circle
                      r={radius}
                      fill={
                        isHovered || isMatch
                          ? '#2563eb'
                          : node.degree > 0
                          ? '#3b82f6'
                          : '#64748b'
                      }
                      stroke="#ffffff"
                      strokeWidth={isHovered || isMatch ? 2.5 : 1.5}
                    />
                    <text
                      y={radius + 13}
                      textAnchor="middle"
                      className="fill-slate-700 dark:fill-slate-300 text-[10px] font-medium pointer-events-none"
                    >
                      {node.title.length > 22 ? `${node.title.slice(0, 20)}…` : node.title}
                    </text>
                  </g>
                );
              })}
            </svg>
          )}

          {hoveredNode && (
            <div className="pointer-events-none absolute bottom-4 left-4 rounded-xl border border-slate-200 dark:border-slate-700 bg-white/95 dark:bg-slate-900/95 px-3.5 py-2.5 shadow-lg text-xs max-w-xs">
              <p className="font-semibold text-slate-900 dark:text-slate-100 truncate">
                {hoveredNode.title}
              </p>
              <p className="text-slate-500 dark:text-slate-400 tabular-nums mt-0.5">
                {hoveredNode.folder} · {hoveredNode.degree}{' '}
                {hoveredNode.degree === 1 ? 'connection' : 'connections'} · Click to open
              </p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
