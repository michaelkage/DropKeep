import type {
  AiClarificationOption,
  AiClarificationQuestion,
  AiSuggestedAddition,
  AutoCleanProposal,
  Note,
} from '../types/note';
import { isFolderOrDescendant } from './folders';

export interface ClarificationAnswer {
  optionId?: string;
  customText?: string;
}

export interface EligibleNotesResult {
  eligible: Note[];
  excludedLockedCount: number;
  excludedEncryptedCount: number;
}

export function filterEligibleNotesForClean(
  notes: Note[],
  options: { folderFilter?: string; includeArchived?: boolean } = {}
): EligibleNotesResult {
  const { folderFilter, includeArchived = false } = options;
  let excludedLockedCount = 0;
  let excludedEncryptedCount = 0;
  const eligible: Note[] = [];

  for (const n of notes) {
    if (n.deletedAt) continue;
    if (!includeArchived && n.isArchived) continue;
    if (folderFilter && !isFolderOrDescendant(n.folder || 'Inbox', folderFilter)) continue;

    if (n.isEncrypted) {
      excludedEncryptedCount += 1;
      continue;
    }
    if (n.isLocked) {
      excludedLockedCount += 1;
      continue;
    }
    if (!n.title.trim() && !n.content.trim()) continue;
    eligible.push(n);
  }

  return { eligible, excludedLockedCount, excludedEncryptedCount };
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function replaceSnippetOnce(source: string, snippet: string, replacement: string): string {
  if (!snippet) return source;
  const applySplice = (before: string, after: string) => {
    if (replacement === '' && before.endsWith('\n') && after.startsWith('\n')) {
      return collapseExtraBlankLines(`${before.slice(0, -1)}${after}`);
    }
    return collapseExtraBlankLines(`${before}${replacement}${after}`);
  };

  const exactIdx = source.indexOf(snippet);
  if (exactIdx !== -1) {
    return applySplice(source.slice(0, exactIdx), source.slice(exactIdx + snippet.length));
  }

  // Fallback: whitespace-normalized match
  const normalizedSnippet = snippet.trim();
  if (!normalizedSnippet) return source;
  const pattern = normalizedSnippet
    .split(/\s+/)
    .map(escapeRegExp)
    .join('\\s+');
  const rx = new RegExp(pattern);
  const match = rx.exec(source);
  if (match && match.index !== undefined) {
    return applySplice(
      source.slice(0, match.index),
      source.slice(match.index + match[0].length)
    );
  }

  return source;
}

function collapseExtraBlankLines(text: string): string {
  return text.replace(/\n{3,}/g, '\n\n').trim();
}

export function applyClarificationAnswers(params: {
  baseContent: string;
  questions: AiClarificationQuestion[];
  answers: Record<string, ClarificationAnswer>;
}): string {
  let out = params.baseContent || '';
  for (const q of params.questions || []) {
    const ans = params.answers[q.id];
    if (!ans) continue;

    if (typeof ans.customText === 'string' && ans.customText.trim() !== '') {
      if (q.targetSnippet && out.includes(q.targetSnippet)) {
        out = replaceSnippetOnce(out, q.targetSnippet, ans.customText.trim());
      } else {
        out = out.trim() ? `${out.trimEnd()}\n\n${ans.customText.trim()}` : ans.customText.trim();
      }
      continue;
    }

    const opt = q.options.find((o) => o.id === ans.optionId);
    if (!opt || opt.action === 'keep') continue;

    if (opt.action === 'delete') {
      out = replaceSnippetOnce(out, q.targetSnippet, '');
    } else if (opt.action === 'apply_change') {
      const nextText = opt.replacementText ?? '';
      out = replaceSnippetOnce(out, q.targetSnippet, nextText);
    }
  }
  return out;
}

export function applySuggestedAdditions(params: {
  content: string;
  additions: AiSuggestedAddition[];
  selectedIds: Set<string> | string[];
}): string {
  const selectedSet =
    params.selectedIds instanceof Set ? params.selectedIds : new Set(params.selectedIds);
  const chosen = (params.additions || []).filter(
    (a) => selectedSet.has(a.id) && a.contentToAdd.trim().length > 0
  );
  if (chosen.length === 0) return params.content;

  let next = (params.content || '').trimEnd();
  for (const add of chosen) {
    const block = add.contentToAdd.trim();
    if (!block) continue;
    if (next.includes(block)) continue;
    next = next ? `${next}\n\n${block}` : block;
  }
  return next;
}

export function normalizeClarificationQuestions(
  raw: unknown
): AiClarificationQuestion[] {
  if (!Array.isArray(raw)) return [];
  const out: AiClarificationQuestion[] = [];
  raw.forEach((item, idx) => {
    if (!item || typeof item !== 'object') return;
    const q = item as Partial<AiClarificationQuestion>;
    if (typeof q.question !== 'string' || !q.question.trim()) return;
    const rawOpts = Array.isArray(q.options) ? q.options : [];
    const options: AiClarificationOption[] = rawOpts
      .filter((o): o is NonNullable<typeof o> => Boolean(o && typeof o === 'object' && typeof o.label === 'string' && o.label.trim()))
      .map((o, oIdx): AiClarificationOption => ({
        id: typeof o.id === 'string' && o.id.trim() ? o.id.trim() : `opt-${idx}-${oIdx}`,
        label: o.label.trim(),
        action:
          o.action === 'delete' || o.action === 'apply_change' || o.action === 'keep'
            ? o.action
            : 'keep',
        replacementText: typeof o.replacementText === 'string' ? o.replacementText : undefined,
      }));

    if (options.length === 0) return;

    // Always ensure a safe "Keep as-is" choice exists so user is never forced to delete/alter
    if (!options.some((o) => o.action === 'keep')) {
      options.unshift({
        id: `keep-${idx}`,
        label: 'Keep original text',
        action: 'keep',
      });
    }

    out.push({
      id: typeof q.id === 'string' && q.id.trim() ? q.id.trim() : `q-${idx}`,
      kind: q.kind === 'delete' || q.kind === 'merge' ? q.kind : 'change',
      targetSnippet: typeof q.targetSnippet === 'string' ? q.targetSnippet : '',
      question: q.question.trim(),
      reason: typeof q.reason === 'string' ? q.reason.trim() : '',
      options,
      recommendedOptionId:
        typeof q.recommendedOptionId === 'string' && options.some((o) => o.id === q.recommendedOptionId)
          ? q.recommendedOptionId
          : undefined,
    });
  });
  return out;
}

export function normalizeSuggestedAdditions(
  raw: unknown
): AiSuggestedAddition[] {
  if (!Array.isArray(raw)) return [];
  const validCategories = new Set([
    'missing-detail',
    'next-step',
    'reference',
    'checklist',
    'warning',
  ]);
  const out: AiSuggestedAddition[] = [];
  raw.forEach((item, idx) => {
    if (!item || typeof item !== 'object') return;
    const a = item as Partial<AiSuggestedAddition>;
    if (typeof a.title !== 'string' || !a.title.trim()) return;
    if (typeof a.contentToAdd !== 'string' || !a.contentToAdd.trim()) return;
    out.push({
      id: typeof a.id === 'string' && a.id.trim() ? a.id.trim() : `add-${idx}`,
      category:
        typeof a.category === 'string' && validCategories.has(a.category)
          ? a.category
          : 'missing-detail',
      title: a.title.trim(),
      contentToAdd: a.contentToAdd.trim(),
      reason: typeof a.reason === 'string' ? a.reason.trim() : '',
    });
  });
  return out;
}

export function hasProposalChanges(p: AutoCleanProposal): boolean {
  const tagsChanged =
    p.suggestedTags.some((t) => !p.originalTags.includes(t.toLowerCase())) || false;
  return (
    p.cleanedTitle.trim() !== p.originalTitle.trim() ||
    p.cleanedContent.trim() !== p.originalContent.trim() ||
    p.suggestedFolder !== p.originalFolder ||
    tagsChanged ||
    p.clarificationQuestions.length > 0 ||
    p.suggestedAdditions.length > 0
  );
}
