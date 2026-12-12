import React, { useMemo } from 'react';
import type { Note } from '../types/note';

interface Props { notes: Note[]; onOpenNote: (note: Note) => void }

function dayLabel(timestamp: number): string {
  const date = new Date(timestamp);
  const today = new Date();
  const tomorrow = new Date();
  tomorrow.setDate(today.getDate() + 1);
  const sameDay = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  if (sameDay(date, today)) return 'Today';
  if (sameDay(date, tomorrow)) return 'Tomorrow';
  return new Intl.DateTimeFormat(undefined, { weekday: 'long', month: 'long', day: 'numeric' }).format(date);
}

export const AgendaView: React.FC<Props> = ({ notes, onOpenNote }) => {
  const groups = useMemo(() => {
    const sorted = notes.filter((note) => typeof note.dueAt === 'number').sort((a, b) => (a.dueAt || 0) - (b.dueAt || 0));
    const result = new Map<string, Note[]>();
    for (const note of sorted) {
      const key = new Date(note.dueAt!).toDateString();
      const group = result.get(key) || [];
      group.push(note);
      result.set(key, group);
    }
    return [...result.entries()];
  }, [notes]);

  if (!groups.length) return <div className="rounded-xl border border-dashed p-8 text-center text-sm text-slate-500">No reminders scheduled.</div>;

  return (
    <div className="mx-auto max-w-3xl space-y-6" aria-label="Reminder agenda">
      {groups.map(([key, items]) => (
        <section key={key} className="relative pl-5">
          <div className="absolute bottom-0 left-1 top-7 w-px bg-slate-200 dark:bg-slate-700" />
          <h2 className="mb-3 text-sm font-semibold text-slate-700 dark:text-slate-200">{dayLabel(items[0].dueAt!)}</h2>
          <div className="space-y-2">
            {items.map((note) => (
              <button key={note.id} type="button" onClick={() => onOpenNote(note)} className="relative flex w-full items-start gap-3 rounded-xl border border-slate-200 bg-white/70 p-3 text-left transition hover:border-blue-400 hover:shadow-sm dark:border-slate-700 dark:bg-slate-900/70">
                <span className="absolute -left-[21px] top-5 h-2.5 w-2.5 rounded-full border-2 border-blue-500 bg-white dark:bg-slate-950" />
                <time className="w-16 shrink-0 pt-0.5 text-xs tabular-nums text-slate-500">{new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(note.dueAt!)}</time>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium text-slate-800 dark:text-slate-100">{note.title.trim() || 'Untitled note'}</span>
                  <span className="mt-0.5 block truncate text-xs text-slate-500">{note.content.replace(/[#>*_]/g, '').split('\n').find((line) => line.trim()) || 'Reminder'}</span>
                </span>
                {note.recurrence && note.recurrence !== 'none' && <span className="rounded-full bg-blue-50 px-2 py-1 text-[10px] text-blue-700 dark:bg-blue-950 dark:text-blue-300">{note.recurrence}</span>}
              </button>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
};
