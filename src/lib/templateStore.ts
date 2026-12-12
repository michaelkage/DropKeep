import { get, set } from 'idb-keyval';
import type { Note } from '../types/note';

const TEMPLATE_KEY = 'dk:note-templates-v1';

export interface NoteTemplate {
  id: string;
  name: string;
  title: string;
  content: string;
  folder: string;
  tags: string[];
  createdAt: number;
}

export async function loadNoteTemplates(): Promise<NoteTemplate[]> {
  const value = await get<NoteTemplate[]>(TEMPLATE_KEY);
  return Array.isArray(value) ? value.filter((item) => item && typeof item.id === 'string') : [];
}

export async function saveNoteTemplate(note: Note, name: string): Promise<NoteTemplate> {
  const cleanName = name.trim().slice(0, 80);
  if (!cleanName) throw new Error('Template name is required.');
  const templates = await loadNoteTemplates();
  const template: NoteTemplate = {
    id: 'template-' + crypto.randomUUID(),
    name: cleanName,
    title: note.title,
    content: note.content,
    folder: note.folder,
    tags: [...note.tags],
    createdAt: Date.now(),
  };
  await set(TEMPLATE_KEY, [template, ...templates.filter((item) => item.name.toLocaleLowerCase() !== cleanName.toLocaleLowerCase())].slice(0, 100));
  return template;
}

export async function deleteNoteTemplate(id: string): Promise<void> {
  const templates = await loadNoteTemplates();
  await set(TEMPLATE_KEY, templates.filter((item) => item.id !== id));
}
