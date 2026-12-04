import { describe, expect, it } from 'vitest';
import type { FolderItem, Note } from '../src/types/note';
import { mergeNotesLWW, mergePurgedIds } from '../src/lib/driveSync';
import {
  buildFolderTree,
  ensureFolderHierarchy,
  normalizeFolderPath,
  renameFolderHierarchy,
} from '../src/lib/folders';
import { extractUrls, looksLikeSacredContent } from '../src/lib/heuristics';
import { findTier1Duplicate } from '../src/lib/duplicateDetector';
import { computeLineDiff } from '../src/lib/diff';
import { parseSearchQuery, searchNotesHybrid } from '../src/lib/searchEngine';
import {
  FALLBACK_TEXT_MODEL,
  PRIMARY_TEXT_MODEL,
  parseGeminiError,
  withModelRetryAndFallback,
} from '../src/lib/geminiResilience';
import {
  applyClarificationAnswers,
  applySuggestedAdditions,
  filterEligibleNotesForClean,
  normalizeClarificationQuestions,
  normalizeSuggestedAdditions,
} from '../src/lib/aiCleanHelpers';

function makeNote(overrides: Partial<Note> = {}): Note {
  return {
    id: overrides.id || 'note-1',
    title: overrides.title ?? 'Sample Note',
    content: overrides.content ?? 'Body text',
    folder: overrides.folder ?? 'Inbox',
    tags: overrides.tags ?? [],
    color: overrides.color ?? 'default',
    isPinned: overrides.isPinned ?? false,
    isArchived: overrides.isArchived ?? false,
    isLocked: overrides.isLocked ?? false,
    attachments: overrides.attachments ?? [],
    relatedNoteIds: overrides.relatedNoteIds ?? [],
    history: overrides.history ?? [],
    createdAt: overrides.createdAt ?? 1_000,
    updatedAt: overrides.updatedAt ?? 2_000,
    deletedAt: overrides.deletedAt ?? null,
    ...overrides,
  };
}

describe('Core Sync, Tombstones & Conflicts', () => {
  it('merges notes using Last-Write-Wins and records concurrent edit conflicts in history', () => {
    const local = makeNote({
      id: 'n-conflict',
      title: 'Deploy checklist',
      content: 'Step 1: build\nStep 2: local edit',
      updatedAt: 5_000,
    });
    const remote = makeNote({
      id: 'n-conflict',
      title: 'Deploy checklist',
      content: 'Step 1: build\nStep 2: remote edit',
      updatedAt: 4_000,
    });

    const res = mergeNotesLWW([local], [remote], {}, 3_000);
    expect(res.notes).toHaveLength(1);
    expect(res.notes[0].content).toContain('local edit');
    expect(res.conflicts).toHaveLength(1);
    expect(res.conflicts[0].loserContentPreview).toContain('remote edit');
    expect(res.notes[0].history.some((h) => h.content.includes('remote edit'))).toBe(true);
  });

  it('prevents resurrected notes when purgedNoteIds tombstone is newer than updatedAt', () => {
    const purgedAt = 10_000;
    const staleNote = makeNote({ id: 'purged-1', updatedAt: 9_000 });
    const mergedPurged = mergePurgedIds({ 'purged-1': purgedAt }, {}, 20_000);

    const res = mergeNotesLWW([staleNote], [staleNote], mergedPurged, 0);
    expect(res.notes).toHaveLength(0);
  });

  it('prunes purgedNoteIds older than 90 days', () => {
    const now = 200 * 24 * 60 * 60 * 1000;
    const expired = 10 * 24 * 60 * 60 * 1000;
    const fresh = now - 5 * 24 * 60 * 60 * 1000;
    const merged = mergePurgedIds({ old: expired }, { recent: fresh }, now);
    expect(merged.old).toBeUndefined();
    expect(merged.recent).toBe(fresh);
  });
});

describe('Folders, Hierarchy & Rename', () => {
  it('normalizes nested paths and renames folder hierarchy cleanly', () => {
    expect(normalizeFolderPath(' /Work//Q4 / Sub/Deep/Extra ')).toBe('Work/Q4/Sub/Deep');

    const folders: FolderItem[] = ensureFolderHierarchy(['Work/Projects/Alpha', 'Personal'], []);
    const notes: Note[] = [
      makeNote({ id: 'a', folder: 'Work/Projects' }),
      makeNote({ id: 'b', folder: 'Work/Projects/Alpha' }),
      makeNote({ id: 'c', folder: 'Personal' }),
    ];

    const renamed = renameFolderHierarchy({
      oldPath: 'Work/Projects',
      newPath: 'Engineering/Active',
      folders,
      notes,
    });

    expect(renamed.movedNotesCount).toBe(2);
    expect(renamed.notes.find((n) => n.id === 'a')?.folder).toBe('Engineering/Active');
    expect(renamed.notes.find((n) => n.id === 'b')?.folder).toBe('Engineering/Active/Alpha');
    expect(renamed.notes.find((n) => n.id === 'c')?.folder).toBe('Personal');

    const tree = buildFolderTree(renamed.folders, renamed.notes, 'alpha');
    const engNode = tree.find((n) => n.path === 'Engineering');
    expect(engNode?.totalCount).toBe(2);
  });
});

describe('Heuristics, Sacred Detection, Diff & Hybrid Search', () => {
  it('flags code blocks, CLI commands, and secrets as Sacred content', () => {
    expect(looksLikeSacredContent('API_KEY="sk-proj-1234567890abcdef"').isSacred).toBe(true);
    expect(looksLikeSacredContent('```ts\nconst x = 1;\n```').isSacred).toBe(true);
    expect(looksLikeSacredContent('Buy milk and eggs tomorrow').isSacred).toBe(false);
    expect(extractUrls('Check https://dropkeep.app/docs for info')).toEqual([
      'https://dropkeep.app/docs',
    ]);
  });

  it('detects exact URL Tier 1 duplicates', () => {
    const existing = [
      makeNote({
        id: 'n-url',
        title: 'Bookmarks',
        content: 'Read https://www.example.com/architecture/',
      }),
    ];
    const dup = findTier1Duplicate('Link', 'https://example.com/architecture', existing, new Set());
    expect(dup?.note.id).toBe('n-url');
    expect(dup?.tier).toBe('exact-url');
  });

  it('computes accurate LCS line diff between versions', () => {
    const diff = computeLineDiff('alpha\nbeta\ngamma', 'alpha\nbeta-edited\ngamma\ndelta');
    expect(diff).toEqual([
      { type: 'equal', text: 'alpha' },
      { type: 'removed', text: 'beta' },
      { type: 'added', text: 'beta-edited' },
      { type: 'equal', text: 'gamma' },
      { type: 'added', text: 'delta' },
    ]);
  });

  it('parses search operators and ranks lexical + semantic hybrid hits', () => {
    const parsed = parseSearchQuery('folder:Work/Ops #infra is:locked "zero trust"');
    expect(parsed.folders).toEqual(['Work/Ops']);
    expect(parsed.tags).toEqual(['infra']);
    expect(parsed.isLocked).toBe(true);
    expect(parsed.phrases).toEqual(['zero trust']);

    const notes: Note[] = [
      makeNote({
        id: 'hit-1',
        title: 'Zero Trust Bastion SSH',
        content: 'Run ssh -i key.pem ubuntu@host',
        folder: 'Work/Ops',
        tags: ['infra', 'ssh'],
        isLocked: true,
        embedding: [1, 0, 0],
      }),
      makeNote({
        id: 'hit-2',
        title: 'Grocery List',
        content: 'Bananas and coffee',
        folder: 'Personal',
        isLocked: false,
        embedding: [0, 1, 0],
      }),
    ];

    const hits = searchNotesHybrid({
      notes,
      rawQuery: 'folder:Work/Ops is:locked "zero trust"',
      queryEmbedding: [0.95, 0.05, 0],
    });
    expect(hits).toHaveLength(1);
    expect(hits[0].note.id).toBe('hit-1');
    expect(hits[0].matchedIn).toContain('title');
    expect(hits[0].matchedIn).toContain('semantic');
  });
});

describe('Gemini 503 UNAVAILABLE Resilience, Retries & Model Fallback', () => {
  const err503Msg =
    '{"error":{"code":503,"message":"This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.","status":"UNAVAILABLE"}}';

  it('unwraps nested Gemini 503 UNAVAILABLE payloads cleanly', () => {
    const parsed = parseGeminiError(new Error(err503Msg));
    expect(parsed.httpStatus).toBe(503);
    expect(parsed.grpcStatus).toBe('UNAVAILABLE');
    expect(parsed.retryable).toBe(true);
    expect(parsed.shouldFallbackModel).toBe(true);
    expect(parsed.userMessage).toContain('high demand (503)');
    expect(parsed.userMessage).not.toContain('{"error"');
  });

  it('retries primary model and falls back to secondary model when primary stays 503 UNAVAILABLE', async () => {
    const calls: string[] = [];
    const { result, modelUsed, attempts } = await withModelRetryAndFallback({
      models: [PRIMARY_TEXT_MODEL, FALLBACK_TEXT_MODEL],
      maxAttemptsPerModel: 2,
      baseDelayMs: 5,
      sleep: async () => undefined,
      invoke: async (model) => {
        calls.push(model);
        if (model === PRIMARY_TEXT_MODEL) {
          throw new Error(err503Msg);
        }
        return 'ok-from-fallback';
      },
    });

    expect(result).toBe('ok-from-fallback');
    expect(modelUsed).toBe(FALLBACK_TEXT_MODEL);
    expect(attempts).toBe(3);
    expect(calls).toEqual([PRIMARY_TEXT_MODEL, PRIMARY_TEXT_MODEL, FALLBACK_TEXT_MODEL]);
  });

  it('fails fast on non-retryable 400 invalid argument errors', async () => {
    let calls = 0;
    const badReqErr = Object.assign(new Error('Invalid schema'), { status: 400 });
    await expect(
      withModelRetryAndFallback({
        models: [PRIMARY_TEXT_MODEL, FALLBACK_TEXT_MODEL],
        maxAttemptsPerModel: 3,
        sleep: async () => undefined,
        invoke: async () => {
          calls += 1;
          throw badReqErr;
        },
      })
    ).rejects.toThrow('Invalid schema');
    expect(calls).toBe(1);
  });
});

describe('Batch Auto-Clean Guardrails, Clarifications & Suggested Additions', () => {
  it('excludes locked, encrypted, trashed, and archived notes from batch auto-clean by default', () => {
    const notes: Note[] = [
      makeNote({ id: 'unlocked-1', folder: 'Work/API', content: 'clean me' }),
      makeNote({ id: 'locked-1', folder: 'Work/API', isLocked: true, content: 'SECRET_KEY=abc' }),
      makeNote({ id: 'encrypted-1', folder: 'Work/API', isEncrypted: true, content: 'cipher' }),
      makeNote({ id: 'archived-1', folder: 'Work/API', isArchived: true, content: 'old' }),
      makeNote({ id: 'trashed-1', folder: 'Work/API', deletedAt: 5000, content: 'trash' }),
      makeNote({ id: 'other-folder', folder: 'Personal', content: 'groceries' }),
    ];

    const allScope = filterEligibleNotesForClean(notes);
    expect(allScope.eligible.map((n) => n.id)).toEqual(['unlocked-1', 'other-folder']);
    expect(allScope.excludedLockedCount).toBe(1);
    expect(allScope.excludedEncryptedCount).toBe(1);

    const workScope = filterEligibleNotesForClean(notes, { folderFilter: 'Work' });
    expect(workScope.eligible.map((n) => n.id)).toEqual(['unlocked-1']);
  });

  it('keeps uncertain text intact unless user confirms delete/change and guarantees a safe keep option', () => {
    const normalized = normalizeClarificationQuestions([
      {
        id: 'q1',
        kind: 'delete',
        targetSnippet: 'staging token: old-123',
        question: 'Remove old staging token?',
        reason: 'Looks expired.',
        options: [{ id: 'del', label: 'Delete line', action: 'delete' }],
      },
      {
        id: 'q2',
        kind: 'change',
        targetSnippet: 'db_host=localhost',
        question: 'Replace localhost with production DNS?',
        reason: 'Unclear environment.',
        options: [
          {
            id: 'upd',
            label: 'Use prod host',
            action: 'apply_change',
            replacementText: 'db_host=prod.internal',
          },
        ],
      },
    ]);

    expect(normalized).toHaveLength(2);
    expect(normalized[0].options.some((o) => o.action === 'keep')).toBe(true);

    const base = 'Server config\nstaging token: old-123\ndb_host=localhost';

    // Default safe keep leaves content intact
    const kept = applyClarificationAnswers({
      baseContent: base,
      questions: normalized,
      answers: {
        q1: { optionId: normalized[0].options.find((o) => o.action === 'keep')!.id },
        q2: { optionId: normalized[1].options.find((o) => o.action === 'keep')!.id },
      },
    });
    expect(kept).toBe(base);

    // Explicit delete + apply change resolves cleanly
    const resolved = applyClarificationAnswers({
      baseContent: base,
      questions: normalized,
      answers: {
        q1: { optionId: 'del' },
        q2: { optionId: 'upd' },
      },
    });
    expect(resolved).toBe('Server config\ndb_host=prod.internal');
  });

  it('appends only user-selected suggested additions without duplicating existing lines', () => {
    const additions = normalizeSuggestedAdditions([
      {
        id: 'a1',
        category: 'checklist',
        title: 'Add rollback step',
        contentToAdd: '- [ ] Verify rollback script before deploy',
        reason: 'Prevents downtime',
      },
      {
        id: 'a2',
        category: 'missing-detail',
        title: 'Add port',
        contentToAdd: '- Port: `<port>`',
        reason: 'Missing port number',
      },
    ]);
    expect(additions).toHaveLength(2);

    const once = applySuggestedAdditions({
      content: '## Deploy Plan\n- [ ] Run migrations',
      additions,
      selectedIds: ['a1'],
    });
    expect(once).toContain('- [ ] Verify rollback script before deploy');
    expect(once).not.toContain('Port:');

    const idempotent = applySuggestedAdditions({
      content: once,
      additions,
      selectedIds: ['a1'],
    });
    expect(idempotent).toBe(once);
  });
});
