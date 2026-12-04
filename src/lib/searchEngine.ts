import type { Note } from '../types/note';
import { cosineSimilarity } from './duplicateDetector';
import { isFolderOrDescendant } from './folders';

export interface ParsedSearchQuery {
  folders: string[];
  tags: string[];
  isLocked?: boolean;
  isPinned?: boolean;
  isEncrypted?: boolean;
  isLocalOnly?: boolean;
  hasFile?: boolean;
  hasUrl?: boolean;
  hasAudio?: boolean;
  hasImage?: boolean;
  hasChecklist?: boolean;
  beforeTs?: number;
  afterTs?: number;
  phrases: string[];
  terms: string[];
  freeText: string;
}

export interface SearchHit {
  note: Note;
  score: number;
  lexicalScore: number;
  semanticScore: number;
  matchedIn: Array<'title' | 'content' | 'tags' | 'folder' | 'attachment' | 'semantic'>;
}

function parseDateFilter(raw: string): number | undefined {
  const ts = Date.parse(raw);
  return Number.isFinite(ts) ? ts : undefined;
}

export function parseSearchQuery(rawQuery: string): ParsedSearchQuery {
  const parsed: ParsedSearchQuery = {
    folders: [],
    tags: [],
    phrases: [],
    terms: [],
    freeText: '',
  };

  if (!rawQuery || !rawQuery.trim()) return parsed;

  const tokenRegex = /"([^"]+)"|(\S+)/g;
  const freeTerms: string[] = [];
  let m: RegExpExecArray | null;

  while ((m = tokenRegex.exec(rawQuery)) !== null) {
    if (m[1]) {
      const phrase = m[1].trim().toLowerCase();
      if (phrase) {
        parsed.phrases.push(phrase);
        freeTerms.push(phrase);
      }
      continue;
    }

    const tok = m[2];
    const lower = tok.toLowerCase();

    if (lower.startsWith('folder:') && tok.length > 7) {
      parsed.folders.push(tok.slice(7).replace(/^["']|["']$/g, ''));
    } else if (lower.startsWith('tag:') && tok.length > 4) {
      parsed.tags.push(lower.slice(4).replace(/^#/, ''));
    } else if (lower.startsWith('#') && tok.length > 1) {
      parsed.tags.push(lower.slice(1));
    } else if (lower === 'is:locked') {
      parsed.isLocked = true;
    } else if (lower === 'is:unlocked') {
      parsed.isLocked = false;
    } else if (lower === 'is:pinned') {
      parsed.isPinned = true;
    } else if (lower === 'is:encrypted') {
      parsed.isEncrypted = true;
    } else if (lower === 'is:local' || lower === 'is:local-only') {
      parsed.isLocalOnly = true;
    } else if (lower === 'has:file' || lower === 'has:attachment') {
      parsed.hasFile = true;
    } else if (lower === 'has:url') {
      parsed.hasUrl = true;
    } else if (lower === 'has:audio') {
      parsed.hasAudio = true;
    } else if (lower === 'has:image') {
      parsed.hasImage = true;
    } else if (lower === 'type:checklist') {
      parsed.hasChecklist = true;
    } else if (lower.startsWith('before:') && tok.length > 7) {
      parsed.beforeTs = parseDateFilter(tok.slice(7));
    } else if (lower.startsWith('after:') && tok.length > 6) {
      parsed.afterTs = parseDateFilter(tok.slice(6));
    } else {
      parsed.terms.push(lower);
      freeTerms.push(lower);
    }
  }

  parsed.freeText = freeTerms.join(' ').trim();
  return parsed;
}

export function searchNotesHybrid(params: {
  notes: Note[];
  rawQuery: string;
  queryEmbedding?: number[] | null;
  semanticWeight?: number;
}): SearchHit[] {
  const { notes, rawQuery, queryEmbedding, semanticWeight = 0.45 } = params;
  const q = parseSearchQuery(rawQuery);
  const hasOperators =
    q.folders.length > 0 ||
    q.tags.length > 0 ||
    q.isLocked !== undefined ||
    q.isPinned !== undefined ||
    q.isEncrypted !== undefined ||
    q.isLocalOnly !== undefined ||
    q.hasFile !== undefined ||
    q.hasUrl !== undefined ||
    q.hasAudio !== undefined ||
    q.hasImage !== undefined ||
    q.hasChecklist !== undefined ||
    q.beforeTs !== undefined ||
    q.afterTs !== undefined;

  const hasTextTerms = q.phrases.length > 0 || q.terms.length > 0;
  const hasVector = Array.isArray(queryEmbedding) && queryEmbedding.length > 0;

  if (!hasOperators && !hasTextTerms && !hasVector) {
    return notes.map((note) => ({
      note,
      score: 1,
      lexicalScore: 1,
      semanticScore: 0,
      matchedIn: [],
    }));
  }

  const hits: SearchHit[] = [];

  for (const note of notes) {
    // 1. Apply hard structured filters
    if (
      q.folders.length > 0 &&
      !q.folders.some((f) => isFolderOrDescendant(note.folder || 'Inbox', f))
    ) {
      continue;
    }
    if (
      q.tags.length > 0 &&
      !q.tags.every((qt) => note.tags.some((t) => t.toLowerCase().includes(qt)))
    ) {
      continue;
    }
    if (q.isLocked !== undefined && note.isLocked !== q.isLocked) continue;
    if (q.isPinned !== undefined && note.isPinned !== q.isPinned) continue;
    if (q.isEncrypted !== undefined && Boolean(note.isEncrypted) !== q.isEncrypted) continue;
    if (q.isLocalOnly !== undefined && Boolean(note.isLocalOnly) !== q.isLocalOnly) continue;
    const attachments = note.attachments || [];
    if (q.hasFile && attachments.length === 0) continue;
    if (q.hasUrl && !/https?:\\/\\//i.test(`${note.title || ''}\\n${note.content || ''}`)) continue;
    if (q.hasAudio && !attachments.some((attachment) => attachment.mimeType.toLowerCase().startsWith('audio/'))) continue;
    if (q.hasImage && !attachments.some((attachment) => attachment.mimeType.toLowerCase().startsWith('image/'))) continue;
    if (q.hasChecklist && !/^- \\[([ xX])\\] /m.test(note.content || '')) continue;
    if (q.beforeTs !== undefined && note.updatedAt > q.beforeTs) continue;
    if (q.afterTs !== undefined && note.updatedAt < q.afterTs) continue;

    // 2. Field-weighted lexical scoring
    const titleL = (note.title || '').toLowerCase();
    const contentL = (note.content || '').toLowerCase();
    const folderL = (note.folder || 'Inbox').toLowerCase();
    const tagsL = note.tags.map((t) => t.toLowerCase()).join(' ');
    const attachmentTextL = (note.attachments || [])
      .map((a) => `${a.name} ${a.caption || ''} ${a.extractedText || ''}`)
      .join(' ')
      .toLowerCase();

    const matchedIn = new Set<SearchHit['matchedIn'][number]>();
    let lexicalScore = 0;

    if (hasTextTerms) {
      let matchedTermsCount = 0;
      const allNeedles = [...q.phrases, ...q.terms];

      for (const needle of allNeedles) {
        let termMatched = false;
        if (titleL.includes(needle)) {
          lexicalScore += titleL === needle ? 5.0 : 3.5;
          matchedIn.add('title');
          termMatched = true;
        }
        if (tagsL.includes(needle)) {
          lexicalScore += 2.5;
          matchedIn.add('tags');
          termMatched = true;
        }
        if (folderL.includes(needle)) {
          lexicalScore += 1.5;
          matchedIn.add('folder');
          termMatched = true;
        }
        if (contentL.includes(needle)) {
          lexicalScore += 1.2;
          matchedIn.add('content');
          termMatched = true;
        }
        if (attachmentTextL.includes(needle)) {
          lexicalScore += 1.4;
          matchedIn.add('attachment');
          termMatched = true;
        }
        if (termMatched) matchedTermsCount += 1;
      }

      // Normalize lexical score cleanly to 0..1+ range
      lexicalScore = lexicalScore / (allNeedles.length * 3.5);
      if (matchedTermsCount === 0 && !hasVector) {
        continue;
      }
    } else if (hasOperators) {
      lexicalScore = 0.6;
    }

    // 3. Semantic cosine similarity blend
    let semanticScore = 0;
    if (
      hasVector &&
      Array.isArray(note.embedding) &&
      note.embedding.length === queryEmbedding!.length
    ) {
      const sim = cosineSimilarity(queryEmbedding!, note.embedding);
      if (sim >= 0.42) {
        semanticScore = sim;
        matchedIn.add('semantic');
      }
    }

    if (hasTextTerms && lexicalScore === 0 && semanticScore < 0.56) {
      continue;
    }

    const combinedScore =
      lexicalScore * (1 - semanticWeight) + semanticScore * semanticWeight + (lexicalScore > 0 ? 0.15 : 0);

    hits.push({
      note,
      score: combinedScore,
      lexicalScore,
      semanticScore,
      matchedIn: Array.from(matchedIn),
    });
  }

  return hits.sort((a, b) => b.score - a.score || b.note.updatedAt - a.note.updatedAt);
}

export function findRelatedNotesByEmbedding(
  targetNote: Note,
  allNotes: Note[],
  limit = 4,
  minSim = 0.62
): Array<{ note: Note; similarity: number }> {
  if (!Array.isArray(targetNote.embedding) || targetNote.embedding.length === 0) {
    return [];
  }
  const existingRelated = new Set(targetNote.relatedNoteIds || []);
  const results: Array<{ note: Note; similarity: number }> = [];

  for (const candidate of allNotes) {
    if (
      candidate.id === targetNote.id ||
      candidate.deletedAt ||
      candidate.isArchived ||
      existingRelated.has(candidate.id) ||
      !Array.isArray(candidate.embedding) ||
      candidate.embedding.length !== targetNote.embedding.length
    ) {
      continue;
    }
    const sim = cosineSimilarity(targetNote.embedding, candidate.embedding);
    if (sim >= minSim) {
      results.push({ note: candidate, similarity: sim });
    }
  }

  return results.sort((a, b) => b.similarity - a.similarity).slice(0, limit);
}
