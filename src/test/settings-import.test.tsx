import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { db, type Entry, type Habit } from '../db';
import Settings from '../pages/Settings';

const now = '2026-05-13T12:00:00.000Z';
const habit = (name: string, order: number): Habit => ({ name, emoji: '', target: 1, unit: '', order, createdAt: now });
const entry = (habitId: number, date: string, value: number): Entry => ({ habitId, date, value, createdAt: now });

let root: Root;
let host: HTMLElement;
let alerts: string[];

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  alerts = [];
  vi.stubGlobal('alert', (m: string) => alerts.push(m));
  vi.stubGlobal('confirm', () => true);
  await db.delete();
  await db.open();
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  await act(async () => root.render(<Settings />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function importFile(data: unknown) {
  const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
  const file = new File([JSON.stringify(data)], 'backup.json', { type: 'application/json' });
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  await act(async () => {
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => expect(alerts).toHaveLength(1));
  });
}

// What the user sees: each habit's name with its own entries.
async function history() {
  const [habits, entries] = await Promise.all([db.habits.toArray(), db.entries.toArray()]);
  return Object.fromEntries(
    habits.map((h) => [h.name, entries.filter((e) => e.habitId === h.id).map((e) => [e.date, e.value])]),
  );
}

describe('importing a backup', () => {
  it('keeps entries on their own habit when the backup ids have gaps', async () => {
    await importFile({
      habits: [{ id: 2, ...habit('read', 0) }, { id: 3, ...habit('water', 1) }],
      entries: [{ id: 10, ...entry(2, '2026-05-12', 30) }, { id: 11, ...entry(3, '2026-05-12', 8) }],
    });
    expect(alerts).toEqual(['Imported.']);
    expect(await history()).toEqual({ read: [['2026-05-12', 30]], water: [['2026-05-12', 8]] });
  });

  it('keeps entries on their own habit when restoring over existing data', async () => {
    await act(async () => {
      const [read, water] = await db.habits.bulkAdd([habit('read', 0), habit('water', 1)], { allKeys: true });
      await db.entries.bulkAdd([entry(read, '2026-05-12', 30), entry(water, '2026-05-12', 8)]);
    });
    const backup = { habits: await db.habits.toArray(), entries: await db.entries.toArray() };

    await importFile(backup);
    expect(alerts).toEqual(['Imported.']);
    expect(await history()).toEqual({ read: [['2026-05-12', 30]], water: [['2026-05-12', 8]] });
  });

  it('leaves local taps and to-dos alone, and off the imported habits', async () => {
    let localId!: number;
    await act(async () => {
      localId = await db.habits.add(habit('local', 0));
      await db.taps.add({ habitId: localId, date: '2026-05-13', delta: 1, value: 1, ts: now });
      await db.todos.add({ id: 't1', title: 'email', category: 'emails', status: 'todo', createdAt: now, updatedAt: now, deletedAt: null, dirty: 1 });
    });
    const before = [await db.taps.toArray(), await db.todos.toArray()];

    await importFile({ habits: [{ id: localId, ...habit('read', 0) }], entries: [] });
    expect([await db.taps.toArray(), await db.todos.toArray()]).toEqual(before);
    expect((await db.habits.toArray()).map((h) => h.id)).not.toContain(localId);
  });

  it('keeps an entry whose habit is not in the backup, attached to nothing', async () => {
    // Habit 5 is given id 1 on a fresh database, the same number the stray entry carries.
    await importFile({ habits: [{ id: 5, ...habit('read', 0) }], entries: [entry(1, '2026-05-12', 30)] });
    expect((await db.habits.toArray()).map((h) => h.id)).toEqual([1]);
    expect(await db.entries.count()).toBe(1);
    expect(await history()).toEqual({ read: [] });
  });

  it('keeps every other habit and entry field', async () => {
    const h = { ...habit('read', 0), archivedAt: now, onDeckAt: now };
    const e = { ...entry(7, '2026-05-12', 30), note: 'good chapter', updatedAt: now };
    await importFile({ habits: [{ id: 7, ...h }], entries: [{ id: 70, ...e }] });
    const [savedHabit] = await db.habits.toArray();
    expect(savedHabit).toEqual({ ...h, id: savedHabit.id });
    expect(await db.entries.toArray()).toEqual([{ ...e, id: expect.any(Number), habitId: savedHabit.id }]);
  });

  it('leaves existing data alone when the file is not a backup', async () => {
    await act(async () => {
      const id = await db.habits.add(habit('read', 0));
      await db.entries.add(entry(id, '2026-05-12', 30));
    });
    await importFile({ habits: [] });
    expect(alerts).toEqual(['Could not import: bad format']);
    expect(await history()).toEqual({ read: [['2026-05-12', 30]] });
  });
});
