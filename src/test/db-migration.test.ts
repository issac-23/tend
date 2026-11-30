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
