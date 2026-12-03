import type { DuplicateMatch, Note } from '../types/note';
import { extractUrls, normalizeUrlForMatch } from './heuristics';

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'your', 'about',
  'into', 'are', 'was', 'were', 'will', 'can', 'not', 'but', 'all', 'one', 'two',
  'just', 'like', 'more', 'some', 'when', 'what', 'how', 'why', 'out', 'use',
]);

function tokenize(text: string): Set<string> {
  const tokens = text
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w));
  return new Set(tokens);
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
  }
  return dot;
}

export function findTier1Duplicate(
  draftTitle: string,
  draftContent: string,
  notes: Note[],
  excludeIds: Set<string>
): DuplicateMatch | null {
  const combined = `${draftTitle}\n${draftContent}`.trim();
  if (combined.length < 6) return null;

  const activeNotes = notes.filter((n) => !n.deletedAt && !n.isArchived && !excludeIds.has(n.id));
  const draftUrls = extractUrls(combined).map(normalizeUrlForMatch);

  // 1. Exact URL match
  if (draftUrls.length > 0) {
    for (const note of activeNotes) {
      const noteUrls = new Set(extractUrls(`${note.title}\n${note.content}`).map(normalizeUrlForMatch));
      const matched = draftUrls.filter((u) => noteUrls.has(u));
      if (matched.length > 0) {
        return {
          note,
          score: 1,
          tier: 'exact-url',
          matchedUrls: matched,
        };
      }
    }
  }

  // 2. Token Jaccard similarity
  const draftTokens = tokenize(combined);
  if (draftTokens.size < 3) return null;

  let bestNote: Note | null = null;
  let bestScore = 0;

  for (const note of activeNotes) {
    const noteTokens = tokenize(`${note.title}\n${note.content}`);
    const score = jaccardSimilarity(draftTokens, noteTokens);
    if (score >= 0.36 && score > bestScore) {
      bestScore = score;
      bestNote = note;
    }
  }

  if (bestNote) {
    return {
      note: bestNote,
      score: bestScore,
      tier: 'lexical',
    };
  }

  return null;
}

export function findTier2SemanticDuplicate(
  draftEmbedding: number[],
  notes: Note[],
  excludeIds: Set<string>,
  threshold = 0.78
): DuplicateMatch | null {
  if (!draftEmbedding || draftEmbedding.length === 0) return null;
  const activeNotes = notes.filter(
    (n) =>
      !n.deletedAt &&
      !n.isArchived &&
      !excludeIds.has(n.id) &&
      Array.isArray(n.embedding) &&
      n.embedding.length === draftEmbedding.length
  );

  let bestNote: Note | null = null;
  let bestScore = 0;

  for (const note of activeNotes) {
    const sim = cosineSimilarity(draftEmbedding, note.embedding!);
    if (sim >= threshold && sim > bestScore) {
      bestScore = sim;
      bestNote = note;
    }
  }

  if (bestNote) {
    return {
      note: bestNote,
      score: bestScore,
      tier: 'semantic',
    };
  }

  return null;
}
