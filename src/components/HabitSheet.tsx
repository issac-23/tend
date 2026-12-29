import { useEffect, useRef, useState } from 'react';
import { db, type Habit } from '../db';
import { markChanged } from '../lib/entries';
import { todayKey, prettyDate, isToday } from '../lib/dates';
import { X, Trash2, Pencil } from 'lucide-react';
import HabitDialog from './HabitDialog';

type Props = {
  habit: Habit | null;
  date?: string; // defaults to today
  onClose: () => void;
};

export default function HabitSheet({ habit, date, onClose }: Props) {
  const target = date ?? todayKey();
  const [value, setValue] = useState(0);
  const [loaded, setLoaded] = useState(0);
  const [note, setNote] = useState('');
  const [entryId, setEntryId] = useState<number | undefined>();
  const [editing, setEditing] = useState(false);
  // Until the sheet is opened again: a second tap on Save would add the change twice.
  const saved = useRef(false);

  useEffect(() => {
    saved.current = false;
    if (!habit) return;
    (async () => {
      const e = await db.entries.where({ habitId: habit.id!, date: target }).first();
      setValue(e?.value ?? 0);
      setLoaded(e?.value ?? 0);
      setNote(e?.note ?? '');
      setEntryId(e?.id);
    })();
  }, [habit, target]);

  if (!habit) return null;

  async function save() {
    if (!habit || saved.current) return;
    saved.current = true;
    const now = new Date().toISOString();
    await db.transaction('rw', db.habits, db.entries, db.taps, async () => {
      // Read again: sync may have added, changed or removed the entry while the sheet was open.
      const existing = await db.entries.where({ habitId: habit!.id!, date: target }).first();
      const prevValue = existing?.value ?? 0;
      // Saving only a note keeps a synced value, and doesn't make the value look newer.
      const touched = value !== loaded;
      // A change made here goes on top of what sync set meanwhile, up to the target, which the pencil may have changed.
      const goal = (await db.habits.get(habit!.id!))?.target ?? habit!.target;
      const added = Math.max(0, Math.min(prevValue + value - loaded, Math.max(prevValue, value, goal)));
      const nextValue = !touched ? prevValue : existing ? added : value;
      const stamp = nextValue !== prevValue ? { updatedAt: now } : {};
      if (existing) {
        await db.entries.update(existing.id!, {
          value: nextValue,
          note: note.trim() || undefined,
          ...stamp,
        });
      } else if (nextValue > 0 || note.trim()) {
        await db.entries.add({
          habitId: habit!.id!,
          date: target,
          value: nextValue,
          note: note.trim() || undefined,
          createdAt: now,
          ...stamp,
        });
      }
      const delta = nextValue - prevValue;
      if (delta !== 0) {
        await db.taps.add({
          habitId: habit!.id!,
          date: target,
          delta,
          value: nextValue,
          ts: now,
        });
      }
    }).catch((err) => {
      saved.current = false; // nothing was written, so Save may be tried again
      throw err;
    });
    onClose();
  }

  async function clearEntry() {
    if (!habit || !entryId) {
      onClose();
      return;
    }
    if (!confirm(`Clear ${isToday(target) ? "today's" : prettyDate(target) + "'s"} entry for "${habit.name}"?`)) return;
    const day = { habitId: habit.id!, date: target };
    await db.transaction('rw', db.entries, db.taps, db.habitDays, async () => {
      const existing = await db.entries.where(day).first();
      const lastTap = (await db.taps.where(day).sortBy('ts')).at(-1)?.ts;
      const known = (await db.habitDays.get([day.habitId, target]))?.changedAt ?? '';
      await db.entries.where(day).delete();
      await db.taps.where(day).delete();
      // Clearing just a note keeps the time the value got to 0, which an undo may have noted already.
      const changedAt = existing && (existing.value > 0 ? new Date().toISOString() : (existing.updatedAt ?? lastTap));
      if (changedAt && (existing.value > 0 || changedAt > known)) await markChanged(db, day.habitId, target, changedAt);
    });
    onClose();
  }

  const headerLabel = isToday(target) ? 'Today' : prettyDate(target);

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 animate-fade-in" onClick={onClose}>
      <div
        className="w-full max-w-md bg-surface rounded-t-3xl p-5 pb-8 safe-bottom"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between mb-4">
          <div className="flex items-center gap-3">
            <span className="text-2xl">{habit.emoji}</span>
            <div>
              <div className="text-base font-medium">{habit.name}</div>
              <div className="text-xs text-muted">Target: {habit.target}{habit.unit ? ` ${habit.unit}` : ''}</div>
            </div>
          </div>
          <div className="flex items-center gap-1">
            <button onClick={() => setEditing(true)} className="text-muted p-1" aria-label="Edit habit">
              <Pencil size={18} />
            </button>
            <button onClick={onClose} className="text-muted p-1" aria-label="Close">
              <X size={20} />
            </button>
          </div>
        </div>

        <div className="mb-4">
          <label className="text-xs text-muted uppercase tracking-wider">{headerLabel}</label>
          <div className="flex items-center gap-3 mt-2">
            <button
              onClick={() => setValue((v) => Math.max(0, v - 1))}
              className="w-10 h-10 rounded-full bg-surface2 text-lg"
            >−</button>
            <div className="flex-1 text-center text-3xl font-light tabular-nums">
              {value}<span className="text-muted text-base"> / {habit.target}</span>
            </div>
            <button
              onClick={() => setValue((v) => v + 1)}
              className="w-10 h-10 rounded-full bg-surface2 text-lg"
            >+</button>
          </div>
        </div>

        <div className="mb-5">
          <label className="text-xs text-muted uppercase tracking-wider">Note</label>
          <textarea
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="how did it go?"
            rows={3}
            className="w-full mt-2 bg-surface2 rounded-xl p-3 text-sm placeholder:text-muted focus:outline-none focus:ring-1 focus:ring-white/30 resize-none"
          />
        </div>

        <div className="flex gap-2">
          <button
            onClick={clearEntry}
            disabled={!entryId}
            className="px-3 py-3 rounded-xl bg-surface2 text-muted active:scale-95 transition-transform disabled:opacity-30"
            aria-label="Clear entry"
            title="Clear entry"
          >
            <Trash2 size={18} />
          </button>
          <button
            onClick={save}
            className="flex-1 py-3 rounded-xl bg-white text-black font-medium active:scale-95 transition-transform"
          >
            Save
          </button>
        </div>
        <p className="text-[10px] text-muted text-center mt-2">
          Trash clears just this entry. To delete the habit, tap the pencil → "Delete habit".
        </p>
      </div>
      {editing && <HabitDialog habit={habit} onClose={() => setEditing(false)} />}
    </div>
  );
}
