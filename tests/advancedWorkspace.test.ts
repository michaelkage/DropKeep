import { describe, expect, it } from 'vitest';
import type { Note } from '../src/types/note';
import {
  checklistToText,
  computeNoteBacklinks,
  duplicateNote,
  extractInternalLinkTitles,
  findChecklistDuplicate,
  findTextMatches,
  getCloudSyncNotes,
  getNextReminderAt,
  indentChecklistLine,
  mergeNotes,
  replaceText,
  shouldAutoPurge,
  textToChecklist,
} from '../src/lib/advancedWorkspace';

const note = (overrides: Partial<Note> = {}): Note => ({
  id: 'n1', title: 'Planning', content: 'Plan the launch', folder: 'Work', tags: ['work'],
  color: 'default', isPinned: false, isArchived: false, isLocked: false,
  attachments: [], relatedNoteIds: [], history: [], dueAt: null,
  createdAt: 100, updatedAt: 100, deletedAt: null, ...overrides,
});

describe('advanced workspace primitives', () => {
  it('converts plain text to checklist and back without dropping blank lines', () => {
    const raw = 'First\\n\\n  Second\\n- [x] Third';
    expect(textToChecklist(raw)).toBe('- [ ] First\\n\\n  - [ ] Second\\n- [x] Third');
    expect(checklistToText(textToChecklist(raw))).toBe('First\\n\\n  Second\\n✓ Third');
  });

  it('detects duplicate checklist items case-insensitively and ignores whitespace', () => {
    expect(findChecklistDuplicate('- [ ] Buy milk', '  BUY   milk ')).toBe('Buy milk');
    expect(findChecklistDuplicate('- [ ] Buy bread', 'Buy milk')).toBeNull();
  });

  it('indents and outdents checklist lines safely', () => {
    expect(indentChecklistLine('- [ ] Parent\\n- [ ] Child', 1, 1)).toBe('- [ ] Parent\\n  - [ ] Child');
    expect(indentChecklistLine('  - [ ] Child', 0, -1)).toBe('- [ ] Child');
  });

  it('finds and replaces all text without offset corruption', () => {
    expect(findTextMatches('cat CAT scatter', 'cat')).toHaveLength(2);
    expect(replaceText('cat CAT', 'cat', 'dog')).toEqual({ content: 'dog dog', count: 2 });
  });

  it('extracts wiki links and @mentions', () => {
    expect(extractInternalLinkTitles('See [[Project Plan]] and @Meeting Notes')).toEqual(['Project Plan', 'Meeting Notes']);
  });

  it('computes backlinks from explicit ids and title links', () => {
    const target = note({ id: 'target', title: 'Project Plan' });
    const source = note({ id: 'source', content: 'See [[Project Plan]]' });
    const explicit = note({ id: 'explicit', relatedNoteIds: ['target'] });
    expect(computeNoteBacklinks(target, [target, source, explicit]).map((item) => item.id)).toEqual(['source', 'explicit']);
  });

  it('keeps local-only notes out of cloud sync', () => {
    expect(getCloudSyncNotes([note(), note({ id: 'local', isLocalOnly: true })]).map((item) => item.id)).toEqual(['n1']);
  });

  it('duplicates without inheriting identity, lock state, history or links', () => {
    const copy = duplicateNote(note({ isLocked: true, isEncrypted: true, relatedNoteIds: ['n2'], history: [{ id: 'v1', title: '', content: 'x', timestamp: 1, reason: 'manual' }] }), 500);
    expect(copy.id).not.toBe('n1');
    expect(copy.isLocked).toBe(false);
    expect(copy.relatedNoteIds).toEqual([]);
    expect(copy.history).toEqual([]);
    expect(copy.createdAt).toBe(500);
  });

  it('merges notes while retaining attachment references and local-only classification', () => {
    const merged = mergeNotes([note(), note({ id: 'n2', isLocalOnly: true, content: 'Second' })], 600);
    expect(merged.content).toContain('Second');
    expect(merged.isLocalOnly).toBe(true);
  });

  it('advances recurring reminders and clamps trash purge', () => {
    const friday = new Date('2026-12-04T10:00:00').getTime();
    expect(new Date(getNextReminderAt(friday, 'weekdays')!).getDay()).toBe(1);
    expect(shouldAutoPurge(note({ deletedAt: 0 }), 7 * 86400000, 7)).toBe(true);
  });
});
