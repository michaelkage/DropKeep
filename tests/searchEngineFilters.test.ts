import { describe, expect, it } from 'vitest';
import type { Note } from '../src/types/note';
import { parseSearchQuery, searchNotesHybrid } from '../src/lib/searchEngine';

const makeNote = (overrides: Partial<Note> = {}): Note => ({
  id: 'note-1',
  title: 'Project notes',
  content: 'Planning the next release',
  folder: 'Work',
  tags: [],
  color: 'default',
  isPinned: false,
  isArchived: false,
  isLocked: false,
  attachments: [],
  relatedNoteIds: [],
  history: [],
  createdAt: 1,
  updatedAt: 1,
  ...overrides,
});

describe('structured search filters', () => {
  it('parses the quick filter operators without treating them as search text', () => {
    const parsed = parseSearchQuery('release is:pinned is:local-only has:image has:audio has:url type:checklist');
    expect(parsed.terms).toEqual(['release']);
    expect(parsed.freeText).toBe('release');
    expect(parsed.isPinned).toBe(true);
    expect(parsed.isLocalOnly).toBe(true);
    expect(parsed.hasImage).toBe(true);
    expect(parsed.hasAudio).toBe(true);
    expect(parsed.hasUrl).toBe(true);
    expect(parsed.hasChecklist).toBe(true);
  });

  it('filters local-only notes independently from cloud notes', () => {
    const local = makeNote({ id: 'local', isLocalOnly: true });
    const cloud = makeNote({ id: 'cloud', isLocalOnly: false });
    expect(searchNotesHybrid({ notes: [local, cloud], rawQuery: 'is:local-only' }).map((hit) => hit.note.id)).toEqual(['local']);
  });

  it('filters URL, audio and image content by actual note and attachment metadata', () => {
    const url = makeNote({ id: 'url', content: 'https://example.com/docs' });
    const audio = makeNote({ id: 'audio', attachments: [{ id: 'a', name: 'memo.mp3', mimeType: 'audio/mpeg', size: 10, createdAt: 1 }] });
    const image = makeNote({ id: 'image', attachments: [{ id: 'i', name: 'photo.png', mimeType: 'image/png', size: 10, createdAt: 1 }] });
    const all = [url, audio, image];
    expect(searchNotesHybrid({ notes: all, rawQuery: 'has:url' }).map((hit) => hit.note.id)).toEqual(['url']);
    expect(searchNotesHybrid({ notes: all, rawQuery: 'has:audio' }).map((hit) => hit.note.id)).toEqual(['audio']);
    expect(searchNotesHybrid({ notes: all, rawQuery: 'has:image' }).map((hit) => hit.note.id)).toEqual(['image']);
  });

  it('requires a Markdown checklist item for the checklist filter', () => {
    const checklist = makeNote({ id: 'list', content: '- [ ] Ship the release' });
    const plain = makeNote({ id: 'plain', content: 'Ship the release' });
    expect(searchNotesHybrid({ notes: [checklist, plain], rawQuery: 'type:checklist' }).map((hit) => hit.note.id)).toEqual(['list']);
  });

  it('combines structured filters with free-text matching', () => {
    const matching = makeNote({ id: 'match', title: 'Release plan', isPinned: true });
    const unpinned = makeNote({ id: 'other', title: 'Release plan', isPinned: false });
    const unrelated = makeNote({ id: 'unrelated', title: 'Meeting notes', content: 'Discuss the venue', isPinned: true });
    expect(searchNotesHybrid({ notes: [matching, unpinned, unrelated], rawQuery: 'release is:pinned' }).map((hit) => hit.note.id)).toEqual(['match']);
  });
});
