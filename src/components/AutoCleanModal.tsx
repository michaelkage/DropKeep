import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronRight,
  GitCompare,
  HelpCircle,
  Lightbulb,
  Lock,
  Plus,
  RotateCcw,
  Sparkles,
  Wand2,
  X,
} from 'lucide-react';
import type {
  AiClarificationQuestion,
  AiSuggestedAddition,
  AutoCleanProposal,
  AutoCleanResolution,
  FolderItem,
  Note,
} from '../types/note';
import {
  applyClarificationAnswers,
  applySuggestedAdditions,
  filterEligibleNotesForClean,
  hasProposalChanges,
  type ClarificationAnswer,
} from '../lib/aiCleanHelpers';
import {
  cleanNotesWorkspaceChunked,
  formatAiErrorForUser,
  formatLivingNote,
} from '../lib/ai';
import { computeLineDiff } from '../lib/diff';
import { looksLikeSacredContent } from '../lib/heuristics';
import { useFocusTrap } from '../hooks/useFocusTrap';

interface AutoCleanModalProps {
  open: boolean;
  notes: Note[];
  folders: FolderItem[];
  activeFolderFilter?: string;
  initialSelectedNoteIds?: string[];
  proxyPin?: string;
  onClose: () => void;
  onApply: (resolutions: AutoCleanResolution[]) => void;
}

type ReviewTab = 'all' | 'questions' | 'suggestions' | 'changes';

const CATEGORY_LABELS: Record<AiSuggestedAddition['category'], string> = {
  'missing-detail': 'Missing detail',
  'next-step': 'Next step',
  reference: 'Reference',
  checklist: 'Checklist item',
  warning: 'Caveat / warning',
};

export const AutoCleanModal: React.FC<AutoCleanModalProps> = ({
  open,
  notes,
  folders,
  activeFolderFilter,
  initialSelectedNoteIds,
  proxyPin,
  onClose,
  onApply,
}) => {
  const hasInitialSelection = Boolean(initialSelectedNoteIds && initialSelectedNoteIds.length > 0);
  const [scope, setScope] = useState<'all' | 'folder' | 'selected'>(
    hasInitialSelection ? 'selected' : activeFolderFilter ? 'folder' : 'all'
  );
  const [includeArchived, setIncludeArchived] = useState(false);

  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<{
    done: number;
    total: number;
    batchIndex: number;
    batchCount: number;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [proposals, setProposals] = useState<AutoCleanProposal[] | null>(null);

  const [selectedNoteIds, setSelectedNoteIds] = useState<Set<string>>(new Set());
  const [answersByNote, setAnswersByNote] = useState<
    Record<string, Record<string, ClarificationAnswer>>
  >({});
  const [selectedAdditionsByNote, setSelectedAdditionsByNote] = useState<
    Record<string, Set<string>>
  >({});
  const [expandedDiffIds, setExpandedDiffIds] = useState<Set<string>>(new Set());
  const [reviewTab, setReviewTab] = useState<ReviewTab>('all');

  // M15 per-proposal inline AI refinement state
  const [refineInputs, setRefineInputs] = useState<Record<string, string>>({});
  const [refiningId, setRefiningId] = useState<string | null>(null);
  const [sacredConfirmed, setSacredConfirmed] = useState(false);

  const abortRef = useRef<AbortController | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  useFocusTrap(open, dialogRef);

  useEffect(() => {
    if (!open) {
      abortRef.current?.abort();
      abortRef.current = null;
      return;
    }
    const useSel = Boolean(initialSelectedNoteIds && initialSelectedNoteIds.length > 0);
    setScope(useSel ? 'selected' : activeFolderFilter ? 'folder' : 'all');
    setError(null);
    setProgress(null);
    setProposals(null);
    setReviewTab('all');
    setExpandedDiffIds(new Set());
    setRefineInputs({});
    setRefiningId(null);
    setSacredConfirmed(false);
  }, [open, activeFolderFilter, initialSelectedNoteIds]);

  const eligibility = useMemo(() => {
    if (scope === 'selected' && initialSelectedNoteIds && initialSelectedNoteIds.length > 0) {
      const selSet = new Set(initialSelectedNoteIds);
      return filterEligibleNotesForClean(
        notes.filter((n) => selSet.has(n.id)),
        { includeArchived: true }
      );
    }
    return filterEligibleNotesForClean(notes, {
      folderFilter: scope === 'folder' && activeFolderFilter ? activeFolderFilter : undefined,
      includeArchived,
    });
  }, [notes, scope, activeFolderFilter, includeArchived, initialSelectedNoteIds]);

  const sacredMatches = useMemo(
    () => eligibility.eligible.filter((n) => looksLikeSacredContent(n.content).isSacred),
    [eligibility.eligible]
  );

  const existingFolderNames = useMemo(
    () => folders.filter((f) => !f.deletedAt).map((f) => f.name),
    [folders]
  );

  const runBatchClean = async () => {
    if (eligibility.eligible.length === 0) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setRunning(true);
    setError(null);
    setProposals(null);
    setProgress({
      done: 0,
      total: eligibility.eligible.length,
      batchIndex: 0,
      batchCount: Math.ceil(eligibility.eligible.length / 5),
    });

    try {
      const result = await cleanNotesWorkspaceChunked({
        notes: eligibility.eligible,
        existingFolders: existingFolderNames,
        proxyPin,
        signal: controller.signal,
        onProgress: (done, total, batchIndex, batchCount) => {
          setProgress({ done, total, batchIndex, batchCount });
        },
      });

      const changed = result.filter(hasProposalChanges);
      setProposals(changed);
      setSelectedNoteIds(new Set(changed.map((p) => p.noteId)));

      const initialAnswers: Record<string, Record<string, ClarificationAnswer>> = {};
      const initialAdds: Record<string, Set<string>> = {};
      for (const p of changed) {
        if (p.clarificationQuestions.length > 0) {
          const noteAns: Record<string, ClarificationAnswer> = {};
          for (const q of p.clarificationQuestions) {
            const safeKeep = q.options.find((o) => o.action === 'keep');
            noteAns[q.id] = { optionId: safeKeep?.id || q.options[0]?.id };
          }
          initialAnswers[p.noteId] = noteAns;
        }
        initialAdds[p.noteId] = new Set();
      }
      setAnswersByNote(initialAnswers);
      setSelectedAdditionsByNote(initialAdds);

      const firstWithDiff = changed
        .filter((p) => p.cleanedContent !== p.originalContent)
        .slice(0, 2)
        .map((p) => p.noteId);
      setExpandedDiffIds(new Set(firstWithDiff));
    } catch (err) {
      if (controller.signal.aborted) {
        setError('Auto-clean paused before finishing.');
      } else {
        setError(formatAiErrorForUser(err, 'Failed to clean notes with Gemini.'));
      }
    } finally {
      setRunning(false);
    }
  };

  const handleRefineSingleProposal = async (proposal: AutoCleanProposal) => {
    const guidance = (refineInputs[proposal.noteId] || '').trim();
    if (!guidance) return;
    const origNote = notes.find((n) => n.id === proposal.noteId);
    if (!origNote || origNote.isLocked || origNote.isEncrypted) return;

    setRefiningId(proposal.noteId);
    setError(null);
    try {
      const result = await formatLivingNote({
        note: {
          ...origNote,
          title: proposal.cleanedTitle || origNote.title,
          content: proposal.cleanedContent || origNote.content,
          folder: proposal.suggestedFolder || origNote.folder,
          tags: proposal.suggestedTags || origNote.tags,
        },
        existingFolders: existingFolderNames,
        proxyPin,
        userGuidance: guidance,
      });

      setProposals((prev) =>
        prev
          ? prev.map((item) =>
              item.noteId === proposal.noteId
                ? {
                    ...item,
                    cleanedTitle: result.title || item.cleanedTitle,
                    cleanedContent: result.formattedContent || item.cleanedContent,
                    suggestedFolder: result.suggestedFolder || item.suggestedFolder,
                    suggestedTags:
                      result.suggestedTags && result.suggestedTags.length > 0
                        ? result.suggestedTags
                        : item.suggestedTags,
                    summary: result.summary || item.summary,
                    clarificationQuestions: result.clarificationQuestions || [],
                    suggestedAdditions: result.suggestedAdditions || [],
                  }
                : item
            )
          : prev
      );
      setRefineInputs((prev) => ({ ...prev, [proposal.noteId]: '' }));
      setExpandedDiffIds((prev) => new Set(prev).add(proposal.noteId));
      setSelectedNoteIds((prev) => new Set(prev).add(proposal.noteId));
    } catch (err) {
      setError(formatAiErrorForUser(err, 'Refinement failed for note.'));
    } finally {
      setRefiningId(null);
    }
  };

  const setQuestionAnswer = (
    noteId: string,
    questionId: string,
    answer: ClarificationAnswer
  ) => {
    setAnswersByNote((prev) => ({
      ...prev,
      [noteId]: {
        ...(prev[noteId] || {}),
        [questionId]: answer,
      },
    }));
    setSelectedNoteIds((prev) => new Set(prev).add(noteId));
  };

  const toggleSuggestion = (noteId: string, additionId: string) => {
    setSelectedAdditionsByNote((prev) => {
      const nextSet = new Set(prev[noteId] || []);
      if (nextSet.has(additionId)) nextSet.delete(additionId);
      else nextSet.add(additionId);
      return { ...prev, [noteId]: nextSet };
    });
    setSelectedNoteIds((prev) => new Set(prev).add(noteId));
  };

  const toggleAllSuggestionsForNote = (noteId: string, additions: AiSuggestedAddition[]) => {
    setSelectedAdditionsByNote((prev) => {
      const cur = prev[noteId] || new Set<string>();
      const allSelected = additions.every((a) => cur.has(a.id));
      return {
        ...prev,
        [noteId]: allSelected ? new Set() : new Set(additions.map((a) => a.id)),
      };
    });
    setSelectedNoteIds((prev) => new Set(prev).add(noteId));
  };

  const computeFinalContentForProposal = (p: AutoCleanProposal): string => {
    const afterQuestions = applyClarificationAnswers({
      baseContent: p.cleanedContent,
      questions: p.clarificationQuestions,
      answers: answersByNote[p.noteId] || {},
    });
    return applySuggestedAdditions({
      content: afterQuestions,
      additions: p.suggestedAdditions,
      selectedIds: selectedAdditionsByNote[p.noteId] || new Set<string>(),
    });
  };

  const counts = useMemo(() => {
    const list = proposals || [];
    return {
      all: list.length,
      questions: list.filter((p) => p.clarificationQuestions.length > 0).length,
      suggestions: list.filter((p) => p.suggestedAdditions.length > 0).length,
      changes: list.filter(
        (p) =>
          p.cleanedContent.trim() !== p.originalContent.trim() ||
          p.cleanedTitle.trim() !== p.originalTitle.trim() ||
          p.suggestedFolder !== p.originalFolder
      ).length,
    };
  }, [proposals]);

  const visibleProposals = useMemo(() => {
    if (!proposals) return [];
    if (reviewTab === 'questions') {
      return proposals.filter((p) => p.clarificationQuestions.length > 0);
    }
    if (reviewTab === 'suggestions') {
      return proposals.filter((p) => p.suggestedAdditions.length > 0);
    }
    if (reviewTab === 'changes') {
      return proposals.filter(
        (p) =>
          p.cleanedContent.trim() !== p.originalContent.trim() ||
          p.cleanedTitle.trim() !== p.originalTitle.trim() ||
          p.suggestedFolder !== p.originalFolder
      );
    }
    return proposals;
  }, [proposals, reviewTab]);

  const handleConfirmApply = () => {
    if (!proposals) return;
    const resolutions: AutoCleanResolution[] = proposals
      .filter((p) => selectedNoteIds.has(p.noteId))
      .map((p) => ({
        noteId: p.noteId,
        applyClean: true,
        finalTitle: p.cleanedTitle || p.originalTitle,
        finalContent: computeFinalContentForProposal(p),
        finalFolder: p.suggestedFolder || p.originalFolder,
        finalTags: p.suggestedTags,
      }));
    onApply(resolutions);
  };

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4 no-print"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="autoclean-modal-title"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-4xl max-h-[90vh] flex flex-col rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-2xl overflow-hidden"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200 dark:border-slate-800">
          <div className="flex items-center gap-2.5 min-w-0">
            <Wand2 className="w-5 h-5 text-blue-600 dark:text-blue-400 shrink-0" />
            <div className="min-w-0">
              <h2
                id="autoclean-modal-title"
                className="font-display text-lg font-semibold text-slate-900 dark:text-slate-100 truncate"
              >
                Auto-Structure &amp; Clean Notes
              </h2>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            className="min-w-[36px] min-h-[36px] flex items-center justify-center rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-6 space-y-5">
          {/* Setup Stage */}
          {!running && proposals === null && (
            <div className="space-y-5">
              <p className="text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
                Gemini cleans messy spacing, converts plain lists into checklists, adds headings,
                asks before deleting or altering ambiguous lines, and suggests useful additions to
                fill gaps — all reviewed before saving.
              </p>

              <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/50 p-4 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <span className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                    Scope
                  </span>
                  <div className="flex flex-wrap items-center gap-1 p-1 rounded-lg bg-slate-200/70 dark:bg-slate-800">
                    {hasInitialSelection && (
                      <button
                        type="button"
                        onClick={() => setScope('selected')}
                        className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors whitespace-nowrap ${
                          scope === 'selected'
                            ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-xs'
                            : 'text-slate-600 dark:text-slate-400'
                        }`}
                      >
                        Selected ({initialSelectedNoteIds!.length})
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setScope('all')}
                      className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors whitespace-nowrap ${
                        scope === 'all'
                          ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-xs'
                          : 'text-slate-600 dark:text-slate-400'
                      }`}
                    >
                      All Active Notes
                    </button>
                    {activeFolderFilter && (
                      <button
                        type="button"
                        onClick={() => setScope('folder')}
                        className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors whitespace-nowrap ${
                          scope === 'folder'
                            ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-xs'
                            : 'text-slate-600 dark:text-slate-400'
                        }`}
                      >
                        Folder: {activeFolderFilter}
                      </button>
                    )}
                  </div>
                </div>

                {scope !== 'selected' && (
                  <label className="flex items-center justify-between gap-3 pt-2 border-t border-slate-200/70 dark:border-slate-800 cursor-pointer">
                    <span className="text-xs font-medium text-slate-600 dark:text-slate-300">
                      Include archived notes
                    </span>
                    <input
                      type="checkbox"
                      checked={includeArchived}
                      onChange={(e) => setIncludeArchived(e.target.checked)}
                      className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                    />
                  </label>
                )}

                <div className="pt-2 border-t border-slate-200/70 dark:border-slate-800 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-600 dark:text-slate-300 tabular-nums">
                  <span>
                    <strong className="text-slate-900 dark:text-white">
                      {eligibility.eligible.length}
                    </strong>{' '}
                    unlocked {eligibility.eligible.length === 1 ? 'note' : 'notes'} ready to clean
                  </span>
                  {(eligibility.excludedLockedCount > 0 ||
                    eligibility.excludedEncryptedCount > 0) && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="inline-flex items-center gap-1 text-amber-700 dark:text-amber-300">
                        <Lock className="w-3.5 h-3.5 shrink-0" />
                        {eligibility.excludedLockedCount + eligibility.excludedEncryptedCount}{' '}
                        Sacred Locked / Encrypted protected &amp; skipped
                      </span>
                    </>
                  )}
                </div>

                {sacredMatches.length > 0 && (
                  <label className="mt-2 flex items-start gap-2.5 rounded-lg border border-amber-300 dark:border-amber-800 bg-amber-50/80 dark:bg-amber-950/35 p-3 text-xs text-amber-900 dark:text-amber-200 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={sacredConfirmed}
                      onChange={(e) => setSacredConfirmed(e.target.checked)}
                      className="mt-0.5 h-4 w-4 rounded border-amber-400 text-amber-600 focus:ring-amber-500"
                    />
                    <span>
                      I confirm sending {sacredMatches.length} unlocked{' '}
                      {sacredMatches.length === 1 ? 'note' : 'notes'} containing code, commands, or tokens to Gemini.
                    </span>
                  </label>
                )}
              </div>

              {error && (
                <div
                  role="alert"
                  className="rounded-xl border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 p-4 flex flex-wrap items-center justify-between gap-3 text-xs text-rose-800 dark:text-rose-200"
                >
                  <span className="flex items-center gap-2 flex-1 min-w-[200px]">
                    <AlertCircle className="w-4 h-4 shrink-0" />
                    {error}
                  </span>
                  <button
                    type="button"
                    onClick={() => void runBatchClean()}
                    className="min-h-[34px] px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white font-semibold inline-flex items-center gap-1.5"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    Retry
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Progress Stage */}
          {running && (
            <div className="py-10 space-y-4 max-w-md mx-auto text-center">
              <div className="w-9 h-9 border-2 border-blue-600 border-t-transparent rounded-full animate-spin mx-auto" />
              <div className="space-y-1">
                <p className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Structuring &amp; analyzing notes with Gemini...
                </p>
                {progress && (
                  <p className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                    Batch {Math.min(progress.batchIndex + 1, Math.max(progress.batchCount, 1))} of{' '}
                    {progress.batchCount} · {progress.done} / {progress.total} notes
                  </p>
                )}
              </div>
              {progress && progress.total > 0 && (
                <div className="w-full h-2 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
                  <div
                    className="h-full bg-blue-600 transition-all duration-300"
                    style={{
                      width: `${Math.round((progress.done / progress.total) * 100)}%`,
                    }}
                  />
                </div>
              )}
              <button
                type="button"
                onClick={() => abortRef.current?.abort()}
                className="min-h-[36px] px-3.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                Cancel
              </button>
            </div>
          )}

          {/* Review Stage */}
          {!running && proposals !== null && (
            <div className="space-y-4">
              {error && (
                <div
                  role="alert"
                  className="rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 p-3 flex items-center justify-between gap-2 text-xs text-amber-900 dark:text-amber-200"
                >
                  <span>{error}</span>
                  <button
                    type="button"
                    onClick={() => void runBatchClean()}
                    className="px-2.5 py-1 rounded-lg bg-amber-700 text-white font-semibold"
                  >
                    Retry All
                  </button>
                </div>
              )}

              {proposals.length === 0 ? (
                <div className="py-10 text-center space-y-2">
                  <p className="text-sm font-semibold text-slate-800 dark:text-slate-100">
                    All eligible notes are already cleanly structured.
                  </p>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Gemini found no formatting changes, ambiguous items, or missing details to suggest.
                  </p>
                </div>
              ) : (
                <>
                  {/* Filter Tabs & Batch Select Controls */}
                  <div className="flex flex-wrap items-center justify-between gap-3 pb-1 border-b border-slate-200 dark:border-slate-800">
                    <div className="flex flex-wrap items-center gap-1 p-1 rounded-lg bg-slate-100 dark:bg-slate-800">
                      {(
                        [
                          { id: 'all', label: `All (${counts.all})` },
                          { id: 'questions', label: `Needs Answer (${counts.questions})` },
                          { id: 'suggestions', label: `Suggestions (${counts.suggestions})` },
                          { id: 'changes', label: `Text Diffs (${counts.changes})` },
                        ] as const
                      ).map((tab) => (
                        <button
                          key={tab.id}
                          type="button"
                          onClick={() => setReviewTab(tab.id)}
                          className={`px-2.5 py-1 rounded-md text-xs font-medium transition-colors whitespace-nowrap tabular-nums ${
                            reviewTab === tab.id
                              ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-xs'
                              : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                          }`}
                        >
                          {tab.label}
                        </button>
                      ))}
                    </div>

                    <div className="flex items-center gap-2 text-xs">
                      <button
                        type="button"
                        onClick={() =>
                          setSelectedNoteIds(new Set(proposals.map((p) => p.noteId)))
                        }
                        className="text-blue-600 dark:text-blue-400 hover:underline font-medium"
                      >
                        Select all
                      </button>
                      <span className="text-slate-300 dark:text-slate-700">|</span>
                      <button
                        type="button"
                        onClick={() => setSelectedNoteIds(new Set())}
                        className="text-slate-500 dark:text-slate-400 hover:underline font-medium"
                      >
                        Clear
                      </button>
                    </div>
                  </div>

                  {/* Proposal List */}
                  <div className="space-y-4">
                    {visibleProposals.map((p) => {
                      const isSelected = selectedNoteIds.has(p.noteId);
                      const finalPreview = computeFinalContentForProposal(p);
                      const diffExpanded = expandedDiffIds.has(p.noteId);
                      const diffLines = diffExpanded
                        ? computeLineDiff(p.originalContent, finalPreview)
                        : [];
                      const noteAnswers = answersByNote[p.noteId] || {};
                      const noteSelectedAdds = selectedAdditionsByNote[p.noteId] || new Set<string>();
                      const isRefining = refiningId === p.noteId;

                      return (
                        <div
                          key={p.noteId}
                          className={`rounded-xl border transition-colors p-4 space-y-3 ${
                            isSelected
                              ? 'border-blue-300 dark:border-blue-800/80 bg-white dark:bg-slate-900'
                              : 'border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-950/40 opacity-80'
                          }`}
                        >
                          {/* Proposal Top Row */}
                          <div className="flex items-start gap-3">
                            <input
                              type="checkbox"
                              checked={isSelected}
                              onChange={() =>
                                setSelectedNoteIds((prev) => {
                                  const next = new Set(prev);
                                  if (next.has(p.noteId)) next.delete(p.noteId);
                                  else next.add(p.noteId);
                                  return next;
                                })
                              }
                              aria-label={`Apply changes to ${p.cleanedTitle || p.originalTitle || 'note'}`}
                              className="mt-1 h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                            />

                            <div className="flex-1 min-w-0 space-y-1">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
                                  {p.cleanedTitle || p.originalTitle || 'Untitled Note'}
                                </h3>
                                <button
                                  type="button"
                                  onClick={() =>
                                    setExpandedDiffIds((prev) => {
                                      const next = new Set(prev);
                                      if (next.has(p.noteId)) next.delete(p.noteId);
                                      else next.add(p.noteId);
                                      return next;
                                    })
                                  }
                                  className="inline-flex items-center gap-1 text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline whitespace-nowrap shrink-0"
                                >
                                  <GitCompare className="w-3.5 h-3.5" />
                                  {diffExpanded ? 'Hide diff' : 'Compare diff'}
                                  {diffExpanded ? (
                                    <ChevronDown className="w-3.5 h-3.5" />
                                  ) : (
                                    <ChevronRight className="w-3.5 h-3.5" />
                                  )}
                                </button>
                              </div>

                              {/* Clean unboxed metadata */}
                              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-500 dark:text-slate-400">
                                <span>
                                  {p.originalFolder === p.suggestedFolder
                                    ? p.suggestedFolder
                                    : `${p.originalFolder} → ${p.suggestedFolder}`}
                                </span>
                                {p.suggestedTags.length > 0 && (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <span>
                                      {p.suggestedTags.map((t) => `#${t}`).join(' ')}
                                    </span>
                                  </>
                                )}
                                {p.summary && (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <span className="text-slate-600 dark:text-slate-300">
                                      {p.summary}
                                    </span>
                                  </>
                                )}
                              </div>
                            </div>
                          </div>

                          {/* AI Questions Section */}
                          {p.clarificationQuestions.length > 0 && (
                            <div className="rounded-lg border border-amber-300 dark:border-amber-800/80 bg-amber-50/70 dark:bg-amber-950/30 p-3.5 space-y-3">
                              <div className="flex items-center gap-1.5 text-xs font-semibold text-amber-900 dark:text-amber-200">
                                <HelpCircle className="w-4 h-4 shrink-0" />
                                <span>
                                  AI wants to confirm before changing or deleting (
                                  {p.clarificationQuestions.length})
                                </span>
                              </div>

                              <div className="space-y-3">
                                {p.clarificationQuestions.map((q: AiClarificationQuestion) => {
                                  const ans = noteAnswers[q.id] || {};
                                  return (
                                    <div
                                      key={q.id}
                                      className="pt-2.5 first:pt-0 border-t first:border-t-0 border-amber-200/70 dark:border-amber-800/60 space-y-2"
                                    >
                                      <p className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                                        {q.question}
                                      </p>
                                      {q.reason && (
                                        <p className="text-xs text-slate-600 dark:text-slate-300">
                                          {q.reason}
                                        </p>
                                      )}
                                      {q.targetSnippet && (
                                        <pre className="whitespace-pre-wrap break-words rounded-md border border-amber-200/80 dark:border-amber-900 bg-white/80 dark:bg-slate-950/60 px-2.5 py-1.5 font-mono text-[11px] text-slate-700 dark:text-slate-300">
                                          {q.targetSnippet}
                                        </pre>
                                      )}

                                      <div className="flex flex-wrap gap-1.5">
                                        {q.options.map((opt) => {
                                          const active =
                                            !ans.customText && ans.optionId === opt.id;
                                          const isDestructive = opt.action === 'delete';
                                          return (
                                            <button
                                              key={opt.id}
                                              type="button"
                                              onClick={() =>
                                                setQuestionAnswer(p.noteId, q.id, {
                                                  optionId: opt.id,
                                                })
                                              }
                                              className={`min-h-[32px] px-2.5 py-1 rounded-lg border text-xs font-medium transition-colors whitespace-nowrap ${
                                                active
                                                  ? isDestructive
                                                    ? 'border-rose-600 bg-rose-600 text-white'
                                                    : 'border-blue-600 bg-blue-600 text-white'
                                                  : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:border-blue-400'
                                              }`}
                                            >
                                              {opt.label}
                                            </button>
                                          );
                                        })}
                                      </div>

                                      <input
                                        type="text"
                                        value={ans.customText || ''}
                                        onChange={(e) =>
                                          setQuestionAnswer(p.noteId, q.id, {
                                            optionId: ans.optionId,
                                            customText: e.target.value,
                                          })
                                        }
                                        placeholder="Or type exact replacement text for this snippet..."
                                        className="w-full min-h-[34px] rounded-lg border border-amber-200 dark:border-amber-800/80 bg-white dark:bg-slate-900 px-2.5 text-xs text-slate-800 dark:text-slate-100 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none"
                                      />
                                    </div>
                                  );
                                })}
                              </div>
                            </div>
                          )}

                          {/* Suggested Additions Section */}
                          {p.suggestedAdditions.length > 0 && (
                            <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-950/50 p-3.5 space-y-2.5">
                              <div className="flex items-center justify-between gap-2">
                                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-800 dark:text-slate-200">
                                  <Lightbulb className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400" />
                                  Suggested info to add ({p.suggestedAdditions.length})
                                </span>
                                <button
                                  type="button"
                                  onClick={() =>
                                    toggleAllSuggestionsForNote(p.noteId, p.suggestedAdditions)
                                  }
                                  className="text-[11px] font-medium text-blue-600 dark:text-blue-400 hover:underline"
                                >
                                  {p.suggestedAdditions.every((a) => noteSelectedAdds.has(a.id))
                                    ? 'Uncheck all'
                                    : 'Add all'}
                                </button>
                              </div>

                              <div className="space-y-2">
                                {p.suggestedAdditions.map((add) => {
                                  const checked = noteSelectedAdds.has(add.id);
                                  return (
                                    <label
                                      key={add.id}
                                      className={`flex items-start gap-2.5 rounded-lg border p-2.5 cursor-pointer transition-colors ${
                                        checked
                                          ? 'border-blue-300 dark:border-blue-800 bg-blue-50/40 dark:bg-blue-950/25'
                                          : 'border-slate-200/80 dark:border-slate-800 bg-white dark:bg-slate-900 hover:border-slate-300 dark:hover:border-slate-700'
                                      }`}
                                    >
                                      <input
                                        type="checkbox"
                                        checked={checked}
                                        onChange={() => toggleSuggestion(p.noteId, add.id)}
                                        className="mt-0.5 h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                                      />
                                      <div className="min-w-0 flex-1 space-y-1">
                                        <div className="flex flex-wrap items-center gap-1.5 text-xs">
                                          <Plus className="w-3 h-3 text-blue-600 dark:text-blue-400 shrink-0" />
                                          <span className="font-semibold text-slate-900 dark:text-slate-100">
                                            {add.title}
                                          </span>
                                          <span aria-hidden="true" className="text-slate-400">
                                            ·
                                          </span>
                                          <span className="text-slate-500 dark:text-slate-400">
                                            {CATEGORY_LABELS[add.category]}
                                          </span>
                                        </div>
                                        {add.reason && (
                                          <p className="text-[11px] text-slate-500 dark:text-slate-400">
                                            {add.reason}
                                          </p>
                                        )}
                                        <pre className="whitespace-pre-wrap break-words rounded bg-slate-100/80 dark:bg-slate-950 px-2 py-1 font-mono text-[11px] text-slate-700 dark:text-slate-200">
                                          {add.contentToAdd}
                                        </pre>
                                      </div>
                                    </label>
                                  );
                                })}
                              </div>
                            </div>
                          )}

                          {/* Live Line Diff */}
                          {diffExpanded && (
                            <div className="max-h-56 overflow-y-auto rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-2.5 font-mono text-[11px] space-y-0.5">
                              {diffLines.map((dl, dIdx) => (
                                <div
                                  key={dIdx}
                                  className={
                                    dl.type === 'added'
                                      ? 'bg-emerald-500/15 text-emerald-800 dark:text-emerald-300 px-1.5 rounded'
                                      : dl.type === 'removed'
                                      ? 'bg-rose-500/15 text-rose-800 dark:text-rose-300 px-1.5 rounded'
                                      : 'text-slate-500 dark:text-slate-400 px-1.5'
                                  }
                                >
                                  <span className="select-none mr-1.5 opacity-70">
                                    {dl.type === 'added'
                                      ? '+'
                                      : dl.type === 'removed'
                                      ? '-'
                                      : ' '}
                                  </span>
                                  <span>{dl.text || ' '}</span>
                                </div>
                              ))}
                            </div>
                          )}

                          {/* M15 Inline AI Refinement Prompt */}
                          <div className="flex items-center gap-2 pt-1">
                            <input
                              type="text"
                              value={refineInputs[p.noteId] || ''}
                              onChange={(e) =>
                                setRefineInputs((prev) => ({
                                  ...prev,
                                  [p.noteId]: e.target.value,
                                }))
                              }
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  e.preventDefault();
                                  void handleRefineSingleProposal(p);
                                }
                              }}
                              placeholder="Refine this proposal (e.g. make concise, keep bullet points, split into checklist)..."
                              className="flex-1 min-h-[34px] rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2.5 text-xs text-slate-800 dark:text-slate-100 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none"
                            />
                            <button
                              type="button"
                              disabled={isRefining || !(refineInputs[p.noteId] || '').trim()}
                              onClick={() => void handleRefineSingleProposal(p)}
                              className="min-h-[34px] px-3 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:border-blue-500 hover:text-blue-600 dark:hover:text-blue-400 disabled:opacity-40 whitespace-nowrap inline-flex items-center gap-1"
                            >
                              <Sparkles className="w-3 h-3" />
                              {isRefining ? 'Refining...' : 'Re-run AI'}
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-3 px-6 py-4 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60">
          <div className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
            {proposals === null
              ? `${eligibility.eligible.length} eligible notes`
              : `${selectedNoteIds.size} of ${proposals.length} notes selected`}
          </div>

          <div className="flex items-center gap-2.5">
            {proposals !== null && !running && (
              <button
                type="button"
                onClick={() => {
                  setProposals(null);
                  setError(null);
                }}
                className="min-h-[42px] px-3.5 py-2 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-white dark:hover:bg-slate-800 whitespace-nowrap"
              >
                Re-configure
              </button>
            )}

            <button
              type="button"
              onClick={onClose}
              className="min-h-[42px] px-4 py-2 rounded-lg border border-slate-200 dark:border-slate-700 text-sm font-medium text-slate-700 dark:text-slate-200 hover:bg-white dark:hover:bg-slate-800 whitespace-nowrap"
            >
              Cancel
            </button>

            {proposals === null ? (
              <button
                type="button"
                disabled={
                  running ||
                  eligibility.eligible.length === 0 ||
                  (sacredMatches.length > 0 && !sacredConfirmed)
                }
                onClick={() => void runBatchClean()}
                className="min-h-[42px] px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 disabled:opacity-40 text-white text-sm font-semibold inline-flex items-center gap-1.5 whitespace-nowrap"
              >
                <Sparkles className="w-4 h-4" />
                {running ? 'Cleaning...' : `Clean ${eligibility.eligible.length} Notes`}
              </button>
            ) : (
              <button
                type="button"
                disabled={selectedNoteIds.size === 0}
                onClick={handleConfirmApply}
                className="min-h-[42px] px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 disabled:opacity-40 text-white text-sm font-semibold inline-flex items-center gap-1.5 whitespace-nowrap"
              >
                <Check className="w-4 h-4" />
                Apply to {selectedNoteIds.size} {selectedNoteIds.size === 1 ? 'Note' : 'Notes'}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
