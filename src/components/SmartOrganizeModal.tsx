import React, { useEffect, useRef, useState } from 'react';
import { Check, FolderInput, GitMerge, Link2, Lock, RotateCcw, Sparkles, X } from 'lucide-react';
import type { Note, SmartOrganizePlan } from '../types/note';
import { useFocusTrap } from '../hooks/useFocusTrap';

interface SmartOrganizeModalProps {
  open: boolean;
  loading: boolean;
  plan: SmartOrganizePlan | null;
  notes: Note[];
  error: string | null;
  onRetry?: () => void;
  onClose: () => void;
  onApply: (selected: SmartOrganizePlan) => void;
}

export const SmartOrganizeModal: React.FC<SmartOrganizeModalProps> = ({
  open,
  loading,
  plan,
  notes,
  error,
  onRetry,
  onClose,
  onApply,
}) => {
  const [selectedMoves, setSelectedMoves] = useState<Set<number>>(new Set());
  const [selectedMerges, setSelectedMerges] = useState<Set<number>>(new Set());
  const [selectedLinks, setSelectedLinks] = useState<Set<number>>(new Set());
  const dialogRef = useRef<HTMLDivElement>(null);

  useFocusTrap(open, dialogRef);

  useEffect(() => {
    if (!plan) return;
    setSelectedMoves(new Set(plan.folderMoves.map((_, i) => i)));
    setSelectedMerges(new Set(plan.mergeProposals.map((_, i) => i)));
    setSelectedLinks(new Set(plan.linkProposals.map((_, i) => i)));
  }, [plan]);

  if (!open) return null;

  const noteMap = new Map(notes.map((n) => [n.id, n]));
  const totalProposals =
    (plan?.folderMoves.length || 0) +
    (plan?.mergeProposals.length || 0) +
    (plan?.linkProposals.length || 0);
  const totalSelected = selectedMoves.size + selectedMerges.size + selectedLinks.size;

  const toggleIndex = (setFn: React.Dispatch<React.SetStateAction<Set<number>>>, idx: number) => {
    setFn((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  };

  const handleConfirm = () => {
    if (!plan) return;
    onApply({
      folderMoves: plan.folderMoves.filter((_, i) => selectedMoves.has(i)),
      mergeProposals: plan.mergeProposals.filter((_, i) => selectedMerges.has(i)),
      linkProposals: plan.linkProposals.filter((_, i) => selectedLinks.has(i)),
    });
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="smart-organize-title"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-3xl max-h-[88vh] flex flex-col rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-2xl overflow-hidden"
      >
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200 dark:border-slate-800">
          <div className="flex items-center gap-2.5">
            <Sparkles className="w-5 h-5 text-blue-600 dark:text-blue-400" />
            <h2
              id="smart-organize-title"
              className="font-display text-lg font-semibold text-slate-900 dark:text-slate-100"
            >
              Smart Organize Review
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="min-w-[36px] min-h-[36px] flex items-center justify-center rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-6 space-y-6">
          {loading && (
            <div className="py-12 text-center space-y-3">
              <div className="w-8 h-8 border-2 border-blue-600 border-t-transparent rounded-full animate-spin mx-auto" />
              <p className="text-sm font-medium text-slate-700 dark:text-slate-200">
                Scanning active notes with Gemini...
              </p>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Nothing will be moved, merged, or modified without your confirmation.
              </p>
            </div>
          )}

          {error && !loading && (
            <div className="rounded-xl border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 p-4 flex flex-wrap items-center justify-between gap-3 text-sm text-rose-800 dark:text-rose-200">
              <span className="flex-1 min-w-[200px]">{error}</span>
              {onRetry && (
                <button
                  type="button"
                  onClick={onRetry}
                  className="min-h-[34px] px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold inline-flex items-center gap-1.5 transition-colors"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  Retry Now
                </button>
              )}
            </div>
          )}

          {!loading && !error && plan && totalProposals === 0 && (
            <div className="py-10 text-center space-y-2">
              <p className="text-sm font-medium text-slate-800 dark:text-slate-100">
                Your workspace already looks tidy.
              </p>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Gemini found no folder moves, duplicate merges, or missing links to propose right now.
              </p>
            </div>
          )}

          {!loading && !error && plan && plan.folderMoves.length > 0 && (
            <section className="space-y-3">
              <h3 className="flex items-center gap-2 font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                <FolderInput className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                Folder &amp; Tag Assignments ({plan.folderMoves.length})
              </h3>
              <div className="space-y-2">
                {plan.folderMoves.map((move, idx) => {
                  const n = noteMap.get(move.noteId);
                  if (!n) return null;
                  const checked = selectedMoves.has(idx);
                  return (
                    <label
                      key={`${move.noteId}-${idx}`}
                      className="flex items-start gap-3 rounded-xl border border-slate-200 dark:border-slate-800 p-3.5 cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors"
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleIndex(setSelectedMoves, idx)}
                        className="mt-1 h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                      />
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                            {n.title || 'Untitled Note'}
                          </span>
                          {move.isLocked && (
                            <span className="inline-flex items-center gap-1 text-xs font-medium text-amber-700 dark:text-amber-300">
                              <Lock className="w-3 h-3" />
                              Folder only · Text untouched
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-slate-600 dark:text-slate-300">
                          {n.folder} → <strong className="text-slate-900 dark:text-white">{move.suggestedFolder}</strong>
                          {move.suggestedTags.length > 0 && (
                            <span> · Tags: {move.suggestedTags.map((t) => `#${t}`).join(' ')}</span>
                          )}
                        </p>
                        <p className="text-xs text-slate-500 dark:text-slate-400">{move.reason}</p>
                      </div>
                    </label>
                  );
                })}
              </div>
            </section>
          )}

          {!loading && !error && plan && plan.mergeProposals.length > 0 && (
            <section className="space-y-3">
              <h3 className="flex items-center gap-2 font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                <GitMerge className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                Unlocked Duplicate Merges ({plan.mergeProposals.length})
              </h3>
              <div className="space-y-3">
                {plan.mergeProposals.map((merge, idx) => {
                  const target = noteMap.get(merge.targetNoteId);
                  const sources = merge.sourceNoteIds
                    .map((id) => noteMap.get(id))
                    .filter((x): x is Note => Boolean(x));
                  if (!target || sources.length === 0) return null;
                  const checked = selectedMerges.has(idx);
                  return (
                    <label
                      key={`${merge.targetNoteId}-${idx}`}
                      className="flex items-start gap-3 rounded-xl border border-slate-200 dark:border-slate-800 p-3.5 cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors"
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleIndex(setSelectedMerges, idx)}
                        className="mt-1 h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                      />
                      <div className="min-w-0 flex-1 space-y-2">
                        <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                          Merge {sources.length + 1} notes into: {merge.mergedTitle || target.title}
                        </div>
                        <p className="text-xs text-slate-500 dark:text-slate-400">
                          Sources: {[target, ...sources].map((s) => s.title || 'Untitled').join(' + ')}
                        </p>
                        <p className="text-xs text-slate-600 dark:text-slate-300">{merge.reason}</p>
                        <pre className="max-h-36 overflow-y-auto whitespace-pre-wrap break-words rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 p-2.5 text-xs text-slate-700 dark:text-slate-200">
                          {merge.mergedContent}
                        </pre>
                      </div>
                    </label>
                  );
                })}
              </div>
            </section>
          )}

          {!loading && !error && plan && plan.linkProposals.length > 0 && (
            <section className="space-y-3">
              <h3 className="flex items-center gap-2 font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                <Link2 className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                Related Note Links ({plan.linkProposals.length})
              </h3>
              <div className="space-y-2">
                {plan.linkProposals.map((link, idx) => {
                  const a = noteMap.get(link.noteIdA);
                  const b = noteMap.get(link.noteIdB);
                  if (!a || !b) return null;
                  const checked = selectedLinks.has(idx);
                  return (
                    <label
                      key={`${link.noteIdA}-${link.noteIdB}-${idx}`}
                      className="flex items-start gap-3 rounded-xl border border-slate-200 dark:border-slate-800 p-3.5 cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors"
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleIndex(setSelectedLinks, idx)}
                        className="mt-1 h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                      />
                      <div className="min-w-0 flex-1 space-y-1">
                        <p className="text-sm font-medium text-slate-900 dark:text-slate-100">
                          {a.title || 'Untitled'} ↔ {b.title || 'Untitled'}
                        </p>
                        <p className="text-xs text-slate-500 dark:text-slate-400">{link.reason}</p>
                      </div>
                    </label>
                  );
                })}
              </div>
            </section>
          )}
        </div>

        <div className="flex items-center justify-between gap-3 px-6 py-4 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60">
          <span className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
            {totalSelected} selected
          </span>
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={onClose}
              className="min-h-[42px] px-4 py-2 rounded-lg border border-slate-200 dark:border-slate-700 text-sm font-medium text-slate-700 dark:text-slate-200 hover:bg-white dark:hover:bg-slate-800"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={loading || totalSelected === 0}
              onClick={handleConfirm}
              className="min-h-[42px] px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 disabled:opacity-40 text-white text-sm font-semibold inline-flex items-center gap-1.5"
            >
              <Check className="w-4 h-4" />
              Apply Selected Changes
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
