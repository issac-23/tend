import { describe, it, expect } from 'vitest';
import Dexie from 'dexie';
import { TendDB } from '../db';

describe('db v4 migration', () => {
  it('adds the todos table and keeps habit, entry and tap data', async () => {
    const name = `migrate-${Math.random()}`;
    const old = new Dexie(name);
    old.version(3).stores({
      habits: '++id, order, archivedAt',
      entries: '++id, habitId, date, [habitId+date]',
      taps: '++id, habitId, date, ts, [habitId+date]',
    });
    await old.table('habits').add({ name: 'water', emoji: 'x', target: 8, unit: '', order: 0, createdAt: '2026-01-01T00:00:00.000Z' });
    await old.table('entries').add({ habitId: 1, date: '2026-01-01', value: 3, createdAt: '2026-01-01T00:00:00.000Z' });
    await old.table('taps').add({ habitId: 1, date: '2026-01-01', delta: 3, value: 3, ts: '2026-01-01T00:00:00.000Z' });
    old.close();

    const db = new TendDB(name);
    expect(await db.habits.count()).toBe(1);
    expect(await db.entries.count()).toBe(1);
    expect(await db.taps.count()).toBe(1);
    expect(await db.todos.count()).toBe(0);
    await db.todos.put({
      id: 'a',
      title: 't',
      category: 'life',
      status: 'todo',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      deletedAt: null,
      dirty: 1,
    });
    expect(await db.todos.where('dirty').equals(1).count()).toBe(1);
    db.close();
  });
});

describe('db v5 migration', () => {
  it('adds the habitDays table and keeps every v4 row', async () => {
    const name = `migrate-${Math.random()}`;
    const old = new Dexie(name);
    old.version(4).stores({
      habits: '++id, order, archivedAt',
      entries: '++id, habitId, date, [habitId+date]',
      taps: '++id, habitId, date, ts, [habitId+date]',
      todos: 'id, status, category, dirty',
    });
    const names = ['habits', 'entries', 'taps', 'todos'];
    const now = '2026-01-01T00:00:00.000Z';
    await old.table('habits').add({ name: 'water', emoji: 'x', target: 8, unit: '', order: 0, createdAt: now });
    await old.table('entries').add({ habitId: 1, date: '2026-01-01', value: 3, note: 'n', createdAt: now });
    await old.table('taps').add({ habitId: 1, date: '2026-01-01', delta: 3, value: 3, ts: now });
    await old.table('todos').add({ id: 'a', title: 't', category: 'life', status: 'todo', createdAt: now, updatedAt: now, deletedAt: null, dirty: 1 });
    const before = await Promise.all(names.map((t) => old.table(t).toArray()));
    old.close();

    const db = new TendDB(name);
    expect(await Promise.all(names.map((t) => db.table(t).toArray()))).toEqual(before);
    await db.habitDays.put({ habitId: 1, date: '2026-01-01', value: 3, updatedAt: now });
    expect(await db.habitDays.get([1, '2026-01-01'])).toMatchObject({ value: 3 });
    db.close();
  });
});
