import { useCallback, useEffect } from 'react';
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import type { Note } from '../types/note';
import { computeNextRecurrence, formatDueAt, getSnoozeTarget } from '../lib/heuristics';
import { isInsideReminderGeofence } from '../lib/geofence';

interface UseRemindersParams {
  hydrated: boolean;
  notes: Note[];
  notesRef: MutableRefObject<Note[]>;
  setNotes: Dispatch<SetStateAction<Note[]>>;
  onOpenNote: (noteId: string) => void;
  notify: (
    message: string,
    tone?: 'info' | 'error',
    action?: { label: string; onClick: () => void }
  ) => void;
}

export function useReminders({
  hydrated,
  notes,
  notesRef,
  setNotes,
  onOpenNote,
  notify,
}: UseRemindersParams) {
  const ensureNotificationPermission = useCallback(async () => {
    if (window.electronAPI?.isElectron) return true;
    if (typeof Notification === 'undefined') return false;
    if (Notification.permission === 'granted') return true;
    if (Notification.permission === 'denied') return false;
    try {
      const res = await Notification.requestPermission();
      return res === 'granted';
    } catch {
      return false;
    }
  }, []);

  const snoozeNoteReminder = useCallback(
    (noteId: string, preset: '15m' | '1h' | 'tomorrow9am') => {
      const nextDue = getSnoozeTarget(preset);
      const now = Date.now();
      setNotes((prev) =>
        prev.map((n) =>
          n.id === noteId ? { ...n, dueAt: nextDue, remindedAt: undefined, updatedAt: now } : n
        )
      );
      const { label } = formatDueAt(nextDue);
      notify(`Snoozed reminder to ${label}.`);
    },
    [notify, setNotes]
  );

  const completeRecurringReminder = useCallback(
    (noteId: string) => {
      const target = notesRef.current.find((n) => n.id === noteId);
      if (!target) return;
      const now = Date.now();
      const nextDue =
        target.recurrence && target.recurrence !== 'none'
          ? computeNextRecurrence(target.dueAt || now, target.recurrence, now)
          : null;

      setNotes((prev) =>
        prev.map((n) =>
          n.id === noteId ? { ...n, dueAt: nextDue, remindedAt: undefined, updatedAt: now } : n
        )
      );

      if (nextDue) {
        const { label } = formatDueAt(nextDue);
        notify(`Completed occurrence · next reminder set for ${label}.`);
      } else {
        notify('Reminder marked done.');
      }
    },
    [notesRef, notify, setNotes]
  );

  const checkDueReminders = useCallback(() => {
    const now = Date.now();
    const dueNotes = notesRef.current.filter(
      (n) =>
        !n.deletedAt &&
        !n.isArchived &&
        typeof n.dueAt === 'number' &&
        n.dueAt <= now &&
        (!n.remindedAt || n.remindedAt < n.dueAt)
    );

    if (dueNotes.length === 0) return;

    const triggeredIds = new Set(dueNotes.map((n) => n.id));
    setNotes((prev) =>
      prev.map((n) => (triggeredIds.has(n.id) ? { ...n, remindedAt: now } : n))
    );

    for (const note of dueNotes.slice(0, 3)) {
      const title = note.title.trim() || 'DropKeep Note Reminder';
      const body = note.isEncrypted
        ? 'Encrypted reminder due now'
        : (note.content || '').slice(0, 120) || 'Scheduled reminder due now';

      if (window.electronAPI?.isElectron) {
        window.electronAPI.showNotification({ title, body, noteId: note.id });
      } else if (
        typeof Notification !== 'undefined' &&
        Notification.permission === 'granted'
      ) {
        if (navigator.serviceWorker?.controller) {
          navigator.serviceWorker.controller.postMessage({
            type: 'DROPKEEP_SHOW_NOTIFICATION',
            title,
            body,
            noteId: note.id,
          });
        } else {
          try {
            const notif = new Notification(title, { body, tag: `dropkeep-due-${note.id}` });
            notif.onclick = () => {
              window.focus();
              onOpenNote(note.id);
            };
          } catch {
            // Fallback to toast below
          }
        }
      }

      notify(`Reminder due: ${title}`, 'info', {
        label: 'Snooze 1h',
        onClick: () => snoozeNoteReminder(note.id, '1h'),
      });
    }
  }, [notesRef, notify, onOpenNote, setNotes, snoozeNoteReminder]);

  const hasPendingLocationReminders = notes.some(
    (note) => !note.deletedAt && !note.isArchived && note.reminderLocation && !note.locationRemindedAt
  );

  useEffect(() => {
    if (!hydrated || !hasPendingLocationReminders || !navigator.geolocation) return;
    const watchId = navigator.geolocation.watchPosition(
      (position) => {
        const current = {
          latitude: position.coords.latitude,
          longitude: position.coords.longitude,
        };
        const candidates = notesRef.current.filter(
          (note) =>
            !note.deletedAt &&
            !note.isArchived &&
            note.reminderLocation &&
            !note.locationRemindedAt &&
            isInsideReminderGeofence(current, note.reminderLocation)
        );
        if (candidates.length === 0) return;
        const triggeredAt = Date.now();
        const triggeredIds = new Set(candidates.map((note) => note.id));
        setNotes((previous) =>
          previous.map((note) =>
            triggeredIds.has(note.id) ? { ...note, locationRemindedAt: triggeredAt, updatedAt: triggeredAt } : note
          )
        );
        for (const note of candidates) {
          const title = note.title.trim() || 'DropKeep Location Reminder';
          const label = note.reminderLocation?.label || 'your saved location';
          if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
            try {
              const notification = new Notification(title, {
                body: `You arrived near ${label}.`,
                tag: `dropkeep-location-${note.id}`,
              });
              notification.onclick = () => {
                window.focus();
                onOpenNote(note.id);
              };
            } catch {
              // Toast remains available when native notifications are blocked.
            }
          }
          notify(`Location reminder: ${title} · near ${label}`, 'info', {
            label: 'Open note',
            onClick: () => onOpenNote(note.id),
          });
        }
      },
      () => {
        // Permission and device errors are non-fatal; time-based reminders continue working.
      },
      { enableHighAccuracy: false, maximumAge: 15_000, timeout: 20_000 }
    );
    return () => navigator.geolocation.clearWatch(watchId);
  }, [hydrated, hasPendingLocationReminders, notesRef, notify, onOpenNote, setNotes]);

  useEffect(() => {
    if (!hydrated) return;
    checkDueReminders();
    const timer = window.setInterval(checkDueReminders, 25_000);
    return () => window.clearInterval(timer);
  }, [hydrated, notes, checkDueReminders]);

  return {
    ensureNotificationPermission,
    snoozeNoteReminder,
    completeRecurringReminder,
  };
}
