import Dexie, { type Table } from 'dexie';

export type Habit = {
  id?: number;
  name: string;
  emoji: string;
  target: number;
  unit: string;
  order: number;
  createdAt: string;
  archivedAt?: string;
  onDeckAt?: string; // parked: kept around with its history but not actively tracked
  syncKey?: string; // name of this habit on the server, set on its first sync; ids change on import, this doesn't
};

export const isActive = (h: Habit) => !h.archivedAt && !h.onDeckAt;
export const isOnDeck = (h: Habit) => !h.archivedAt && !!h.onDeckAt;

export type Entry = {
  id?: number;
  habitId: number;
  date: string;
  value: number;
  note?: string;
  createdAt: string;
  updatedAt?: string;
};

// One row per user interaction (tap +/-, manual save). Powers the today log
// timeline. Distinct from `entries` which holds the daily aggregate.
export type Tap = {
  id?: number;
  habitId: number;
  date: string;
  delta: number;    // change applied (+1, -1, or net delta from a manual save)
  value: number;    // resulting value after this tap
  ts: string;       // ISO instant
};

// A to-do shared with drift (desktop) through /api/tasks. Fields match
// api/_lib/schema.ts; `dirty` is local only and is never sent.
export const TODO_CATEGORIES = ['school', 'emails', 'work', 'life'] as const;
export const TODO_STATUSES = ['todo', 'pending', 'completed', 'cancelled'] as const;
export type TodoCategory = (typeof TODO_CATEGORIES)[number];
export type TodoStatus = (typeof TODO_STATUSES)[number];

export type SyncedTask = {
  id: string;
  title: string;
  category: TodoCategory;
  status: TodoStatus;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
};

// IndexedDB can't index booleans, so dirty is 0 or 1.
export type Todo = SyncedTask & { dirty: 0 | 1 };

// What habit sync knows about a day (see lib/sync/habits.ts).
export type HabitDay = {
  habitId: number;
  date: string;
  value?: number; // value and stamp last agreed with the server, or sent to it
  updatedAt?: string;
  seen?: string; // the local change (its time on this device) that value stands for
  changedAt?: string; // a change that entries and taps can't show: a cleared day, a restored backup
};

export class TendDB extends Dexie {
  habits!: Table<Habit, number>;
  entries!: Table<Entry, number>;
  taps!: Table<Tap, number>;
  todos!: Table<Todo, string>;
  habitDays!: Table<HabitDay, [number, string]>;

  constructor(name = 'tend') {
    super(name);
    this.version(1).stores({
      habits: '++id, order, archivedAt',
      entries: '++id, habitId, date, [habitId+date]',
    });
    this.version(2).stores({
      habits: '++id, order, archivedAt',
      entries: '++id, habitId, date, [habitId+date]',
    }).upgrade(async (tx) => {
      const entries = await tx.table('entries').toArray();
      const groups = new Map<string, typeof entries>();
      for (const e of entries) {
        const k = `${e.habitId}|${e.date}`;
        const arr = groups.get(k) ?? [];
        arr.push(e);
        groups.set(k, arr);
      }
      for (const [, arr] of groups) {
        if (arr.length <= 1) continue;
        const winner = arr.reduce((acc, cur) => (cur.value > acc.value ? cur : acc), arr[0]);
        const losers = arr.filter((x) => x.id !== winner.id);
        await tx.table('entries').bulkDelete(losers.map((x) => x.id));
      }
    });
    // v3: per-tap timeline. Seed taps from existing entries so historical
    // data still shows something in the today log on first open.
    this.version(3).stores({
      habits: '++id, order, archivedAt',
      entries: '++id, habitId, date, [habitId+date]',
      taps: '++id, habitId, date, ts, [habitId+date]',
    }).upgrade(async (tx) => {
      const entries = await tx.table('entries').toArray();
      const seeded = entries
        .filter((e) => e.value > 0)
        .map((e) => ({
          habitId: e.habitId,
          date: e.date,
          delta: e.value,
          value: e.value,
          ts: e.updatedAt ?? e.createdAt,
        }));
      if (seeded.length) await tx.table('taps').bulkAdd(seeded);
    });
    // v4: to-dos synced with drift. New table only; habit data is untouched.
    this.version(4).stores({
      habits: '++id, order, archivedAt',
      entries: '++id, habitId, date, [habitId+date]',
      taps: '++id, habitId, date, ts, [habitId+date]',
      todos: 'id, status, category, dirty',
    });
    // v5: what habit sync last agreed with the server. New table only; existing data is untouched.
    this.version(5).stores({
      habitDays: '[habitId+date], date',
    });
  }
}

export const db = new TendDB();

export async function seedIfEmpty() {
  const count = await db.habits.count();
  if (count > 0) return;
  const now = new Date().toISOString();
  await db.habits.bulkAdd([
    { name: 'make bed', emoji: '🛏️', target: 1, unit: '', order: 0, createdAt: now },
    { name: 'water', emoji: '💧', target: 8, unit: 'glasses', order: 1, createdAt: now },
    { name: 'exercise', emoji: '💪', target: 1, unit: '', order: 2, createdAt: now },
    { name: 'read', emoji: '📚', target: 30, unit: 'min', order: 3, createdAt: now },
  ]);
}
