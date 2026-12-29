import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleHabits } from '../../api/_lib/habits-handler';
import { MemoryHabitStore } from '../../api/_lib/habits-store';
import { TendDB, type Habit } from '../db';
import { restoreBackup } from '../lib/backup';
import { adjustEntry, undoTap } from '../lib/entries';
import { claimHabitList, syncHabits } from '../lib/sync/habits';
import { DEBOUNCE_MS } from '../lib/sync/config';
import { clearSyncKey, habitsShared, setHabitsShared, setSyncKey } from '../lib/sync/key';
import { startSync } from '../lib/sync/scheduler';
import { getStatus } from '../lib/sync/status';

// The phone client against the real handler, with an in-memory store. `minute` is one clock for both sides.
const at = (minutes: number) => new Date(new Date(2026, 5, 1, 12, 0).getTime() + minutes * 60_000);
const iso = (minutes: number) => at(minutes).toISOString();
const TODAY = '2026-06-01';

let n = 0;
let db: TendDB;
let store: MemoryHabitStore;
let minute: number;
let calls: { method: string; body?: { habits?: unknown; days: { date: string; value: number; updatedAt: string }[] } }[];
/** Runs while a request is on its way back, once. */
let during: ((method: string) => Promise<void> | void) | null;

const api = async (method: string, key: string, body?: string) =>
  handleHabits(
    { method, headers: { authorization: `Bearer ${key}` }, body },
    { env: { DRIFT_SYNC_KEYS: 'phone,laptop' }, getStore: () => store, now: () => at(minute).getTime() },
  );
const phoneFetch = (async (url: string, init: RequestInit) => {
  expect(url).toBe('/api/habits');
  calls.push({ method: init.method!, body: init.body ? JSON.parse(String(init.body)) : undefined });
  const res = await api(init.method!, new Headers(init.headers).get('Authorization')!.slice(7), init.body as string);
  await during?.(init.method!);
  return new Response(res.body, { status: res.status });
}) as unknown as typeof fetch;

const sync = (fetchFn = phoneFetch) => syncHabits(db, { key: 'phone', fetchFn, now: () => at(minute) });
const server = async () => JSON.parse((await api('GET', 'laptop')).body) as { habits: { at: string; list: { key: string; name: string }[] } | null; days: { key: string; date: string; value: number; updatedAt: string }[] };
const posts = () => calls.filter((c) => c.method === 'POST');
const habit = async (name = 'water') => (await db.habits.where('order').aboveOrEqual(0).filter((h) => h.name === name).first())!;
const valueOf = async (h: Habit, date = TODAY) => (await db.entries.where({ habitId: h.id!, date }).first())?.value ?? 0;
const tap = async (delta: number, minutes = minute, date = TODAY) => adjustEntry(db, await habit(), date, delta, { clock: () => at(minutes) });

/** What the laptop does: post one value for the phone's habit with its own key. */
async function laptop(value: number, minutes = minute, date = TODAY) {
  const key = (await habit()).syncKey ?? (await server()).habits!.list[0].key;
  const res = await api('POST', 'laptop', JSON.stringify({ days: [{ key, date, value, updatedAt: iso(minutes) }] }));
  expect(res.status).toBe(200);
}

beforeEach(async () => {
  localStorage.clear();
  db = new TendDB(`habit-sync-${Date.now()}-${n++}`);
  store = new MemoryHabitStore();
  minute = 0;
  calls = [];
  during = null;
  setSyncKey('phone');
  setHabitsShared(true);
  await db.habits.bulkAdd([
    { name: 'water', emoji: 'W', target: 8, unit: 'glasses', order: 0, createdAt: iso(-9999) },
    { name: 'parked', emoji: 'P', target: 1, unit: '', order: 1, createdAt: iso(-9999), onDeckAt: iso(-9999) },
    { name: 'gone', emoji: 'G', target: 1, unit: '', order: 2, createdAt: iso(-9999), archivedAt: iso(-9999) },
    { name: 'bed', emoji: 'B', target: 1, unit: '', order: 3, createdAt: iso(-9999) },
  ]);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('first sync', () => {
  it('sends the active habits and the days that have an entry, and no zeros', async () => {
    await tap(3);
    await tap(1, 0, '2026-05-02'); // the 31st day
    await tap(1, 0, '2026-05-01'); // too old
    expect(await sync()).toBe('ok');

    const { habits, days } = await server();
    const [water, bed] = [await habit('water'), await habit('bed')];
    expect(habits!.list).toEqual([
      { key: water.syncKey, name: 'water', emoji: 'W', target: 8, unit: 'glasses', order: 0 },
      { key: bed.syncKey, name: 'bed', emoji: 'B', target: 1, unit: '', order: 1 },
    ]);
    expect(water.syncKey).not.toBe(bed.syncKey);
    expect(days).toEqual([
      { key: water.syncKey, date: '2026-05-02', value: 1, updatedAt: iso(0) },
      { key: water.syncKey, date: TODAY, value: 3, updatedAt: iso(0) },
    ]);
    expect((await habit('parked')).syncKey).toBeUndefined();

    calls = [];
    expect(await sync()).toBe('ok');
    expect(calls.map((c) => c.method)).toEqual(['GET']); // nothing left to send
  });

  it('keeps the local day over an older server value and takes a strictly newer one', async () => {
    await sync(); // names the habits
    await db.habitDays.clear();
    await tap(3, 0);
    await tap(2, 0, '2026-05-31');
    minute = 5;
    await laptop(7, -5);
    await laptop(6, 1, '2026-05-31');
    await sync();
    expect(await valueOf(await habit())).toBe(3);
    expect(await valueOf(await habit(), '2026-05-31')).toBe(6);
    expect((await server()).days.map((d) => d.value)).toEqual([6, 3]);
  });

  it('sends more days than one batch holds', async () => {
    const day = (i: number) => `2026-05-${String(2 + i).padStart(2, '0')}`;
    const ids = await db.habits.bulkAdd(
      Array.from({ length: 40 }, (_, i) => ({ name: `h${i}`, emoji: '', target: 1, unit: '', order: 10 + i, createdAt: iso(0) })),
      { allKeys: true },
    );
    await db.entries.bulkAdd(
      ids.flatMap((habitId) => Array.from({ length: 30 }, (_, i) => ({ habitId, date: day(i), value: 1, createdAt: iso(0), updatedAt: iso(0) }))),
    );
    expect(await sync()).toBe('ok');
    expect((await server()).days).toHaveLength(1200);
  });
});

describe('changes', () => {
  beforeEach(async () => {
    await tap(1);
    await sync();
    calls = [];
    minute = 10;
  });

  it('a local tick, then an untick to zero, reach the server', async () => {
    await tap(1);
    await sync();
    expect((await server()).days[0]).toMatchObject({ value: 2, updatedAt: iso(10) });
    minute = 20;
    await tap(-2); // deletes the entry
    minute = 30;
    await sync();
    expect((await server()).days[0]).toMatchObject({ value: 0, updatedAt: iso(20) });
    expect(await db.entries.count()).toBe(0);
  });

  it('a remote tick, change and untick are applied once each, with a tap for the log', async () => {
    const h = await habit();
    await laptop(4);
    await sync();
    expect(await valueOf(h)).toBe(4);
    expect(posts()).toHaveLength(0);
    expect((await db.taps.toArray()).at(-1)).toMatchObject({ habitId: h.id, date: TODAY, delta: 3, value: 4, ts: iso(10) });
    minute = 20;
    await laptop(0);
    await laptop(5, 20, '2026-05-30');
    await sync();
    await sync();
    expect(await valueOf(h)).toBe(0);
    expect(await valueOf(h, '2026-05-30')).toBe(5);
    expect(await db.entries.count()).toBe(1);
    expect((await db.taps.toArray()).map((t) => t.delta)).toEqual([1, 3, 5, -4]);
    expect(posts()).toHaveLength(0);
  });

  it('when both changed, the newer one wins on both sides', async () => {
    await tap(1, 11);
    await laptop(5, 12);
    minute = 13;
    await sync();
    expect(await valueOf(await habit())).toBe(5);

    await laptop(7, 14);
    await tap(1, 15);
    minute = 16;
    await sync();
    expect(await valueOf(await habit())).toBe(6);
    expect((await server()).days[0]).toMatchObject({ value: 6, updatedAt: iso(15) });
  });

  it('keeps the note when a remote value or untick is applied', async () => {
    const e = (await db.entries.toArray())[0];
    await db.entries.update(e.id!, { note: 'good', updatedAt: iso(5) });
    await laptop(3);
    await sync();
    expect(await db.entries.get(e.id!)).toMatchObject({ value: 3, note: 'good' });
    await laptop(0, 11);
    minute = 12;
    await sync();
    expect(await db.entries.get(e.id!)).toMatchObject({ value: 0, note: 'good' });
  });

  it('a note alone is not a change and does not beat a remote value', async () => {
    const h = await habit('bed');
    await db.entries.add({ habitId: h.id!, date: TODAY, value: 0, note: 'late', createdAt: iso(9) });
    await sync();
    expect(posts()).toHaveLength(0);
    await api('POST', 'laptop', JSON.stringify({ days: [{ key: h.syncKey, date: TODAY, value: 1, updatedAt: iso(8) }] }));
    await sync();
    expect((await db.entries.where({ habitId: h.id!, date: TODAY }).first())).toMatchObject({ value: 1, note: 'late' });
  });

  it('an untick still wins over a copy from a laptop whose clock runs ahead', async () => {
    await laptop(2, 13); // really minute 10
    await sync();
    minute = 11;
    await tap(-2);
    await sync();
    expect((await server()).days[0].value).toBe(0);
    expect(await valueOf(await habit())).toBe(0);
  });

  it('undoing the last tap counts as a change made now, not at the older tap that is left', async () => {
    await laptop(2, 10);
    await sync();
    minute = 20;
    const last = (await db.taps.toArray()).at(-1)!;
    await db.taps.update(last.id!, { delta: 2 });
    await undoTap(db, last.id!, () => at(20)); // the entry is gone, a tap from minute 0 remains
    await sync();
    expect(await valueOf(await habit())).toBe(0);
    expect((await server()).days[0]).toMatchObject({ value: 0, updatedAt: iso(20) });
  });

  it('an undo keeps its time, so a later laptop tick wins over it', async () => {
    minute = 20;
    await undoTap(db, (await db.taps.toArray())[0].id!, () => at(20));
    expect(await db.entries.count()).toBe(0);
    await laptop(4, 25);
    minute = 30;
    await sync();
    expect(await valueOf(await habit())).toBe(4);
    expect((await server()).days[0]).toMatchObject({ value: 4, updatedAt: iso(25) });
  });

  it('an undo beats an earlier laptop tick', async () => {
    await laptop(4, 15);
    minute = 20;
    await undoTap(db, (await db.taps.toArray())[0].id!, () => at(20));
    minute = 30;
    await sync();
    expect((await server()).days[0]).toMatchObject({ value: 0, updatedAt: iso(20) });
    expect(await valueOf(await habit())).toBe(0);
  });

  it.each([['before', 1], ['after', 0]])('a change and back beats an older laptop value that arrives %s the sync', async (_when, first) => {
    await tap(1, 20);
    await tap(-1, 21);
    minute = 30;
    if (!first) await sync();
    await laptop(5, 15);
    await sync();
    expect(await valueOf(await habit())).toBe(1);
    expect((await server()).days[0]).toMatchObject({ value: 1, updatedAt: iso(21) });
    calls = [];
    await sync();
    expect(posts()).toHaveLength(0); // settled
  });

  it('a tick and untick before the day was ever synced beat an older laptop value, and send no zero alone', async () => {
    await tap(1, 8, '2026-05-30');
    await tap(-1, 9, '2026-05-30');
    await sync();
    expect(posts()).toHaveLength(0);
    await laptop(1, 7, '2026-05-30');
    await sync();
    expect(await valueOf(await habit(), '2026-05-30')).toBe(0);
    expect((await server()).days[0]).toMatchObject({ value: 0, updatedAt: iso(9) });
  });

  it('a tap at the target changes nothing, so a laptop value from before it still wins', async () => {
    const h = await habit('bed');
    await adjustEntry(db, h, TODAY, 1, { clock: () => at(1) });
    await sync();
    await adjustEntry(db, h, TODAY, 1, { clock: () => at(20) });
    await api('POST', 'laptop', JSON.stringify({ days: [{ key: h.syncKey ?? (await habit('bed')).syncKey, date: TODAY, value: 0, updatedAt: iso(10) }] }));
    minute = 30;
    await sync();
    expect(await valueOf(h)).toBe(0);
  });

  it('a phone clock that runs ahead does not keep beating the laptop', async () => {
    await tap(1, 600);
    await sync();
    minute = 12;
    await laptop(5, 12);
    minute = 13;
    await sync();
    expect(await valueOf(await habit())).toBe(5);
  });

  it('a phone clock that runs ahead is held to the server time', async () => {
    await tap(1, 600);
    expect(await syncHabits(db, { key: 'phone', fetchFn: phoneFetch, now: () => at(600) })).toBe('ok');
    expect((await server()).days[0]).toMatchObject({ value: 2, updatedAt: iso(10) });
  });
});

describe('changes during a request', () => {
  const once = (method: string, fn: () => Promise<unknown>) => {
    during = async (m) => {
      if (m !== method) return;
      during = null;
      await fn();
    };
  };

  it.each(['GET', 'POST'])('a tick made during the %s is sent in the same cycle', async (method) => {
    await tap(1);
    once(method, () => tap(1));
    expect(await sync()).toBe('ok');
    expect(await valueOf(await habit())).toBe(2);
    expect((await server()).days[0].value).toBe(2);
  });

  it('an untick during the POST of that tick is not undone by the reply', async () => {
    await sync();
    minute = 1;
    await tap(1);
    minute = 2;
    once('POST', () => tap(-1));
    expect(await sync()).toBe('ok');
    expect(await valueOf(await habit())).toBe(0);
    expect((await server()).days[0].value).toBe(0);
  });

  it('nor when the reply was lost', async () => {
    await sync();
    await tap(1);
    during = (m) => {
      if (m === 'POST') throw new TypeError('network down');
    };
    expect(await sync()).toBe('offline');
    during = null;
    minute = 5;
    await tap(-1);
    expect(await sync()).toBe('ok');
    expect(await valueOf(await habit())).toBe(0);
    expect((await server()).days[0].value).toBe(0);
  });

  it('a POST that never arrived is sent again', async () => {
    await tap(1);
    const lost = (async (url: string, init: RequestInit) => {
      if (init.method === 'POST') throw new TypeError('network down');
      return phoneFetch(url, init);
    }) as typeof fetch;
    expect(await sync(lost)).toBe('offline');
    expect((await server()).days).toEqual([]);
    expect(await sync()).toBe('ok');
    expect((await server()).days[0].value).toBe(1);
  });

  it('a wiped server gets everything back', async () => {
    await tap(1);
    await sync();
    store = new MemoryHabitStore();
    expect(await sync()).toBe('ok');
    expect((await server()).days[0].value).toBe(1);
    expect((await server()).habits!.list).toHaveLength(2);
  });
});

describe('habit list and key', () => {
  it('a rename keeps the key, and an archived habit leaves the list but keeps its days', async () => {
    await tap(1);
    await sync();
    const before = await habit();
    minute = 1;
    await db.habits.update(before.id!, { name: 'tea' });
    await db.habits.update((await habit('bed')).id!, { archivedAt: iso(1) });
    await sync();
    const { habits, days } = await server();
    expect(habits!.list.map((h) => [h.key, h.name])).toEqual([[before.syncKey, 'tea']]);
    expect(days[0].key).toBe(before.syncKey);
  });

  it('a restored backup keeps its keys and wins over newer server values; days it lacks come back', async () => {
    await tap(1, 0, '2026-05-31');
    await tap(1);
    await tap(2, 0, '2026-05-29');
    await sync();
    const backup = { habits: await db.habits.toArray(), entries: await db.entries.toArray() };
    minute = 10;
    await tap(4);
    await laptop(0, 10, '2026-05-31');
    await laptop(6, 10, '2026-05-30');
    await sync();
    const oldId = (await habit()).id!;

    minute = 20;
    await restoreBackup(db, backup, at(20));
    await laptop(7, 15, '2026-05-29'); // before the restore
    minute = 30;
    await sync();
    const h = await habit();
    expect(h.id).not.toBe(oldId);
    const days = ['2026-05-29', '2026-05-30', '2026-05-31', TODAY];
    const local = () => Promise.all(days.map((d) => valueOf(h, d)));
    expect(await local()).toEqual([2, 6, 1, 1]);
    const { habits, days: kept } = await server();
    expect(habits!.list[0].key).toBe(h.syncKey);
    expect(h.syncKey).toBe(backup.habits[0].syncKey);
    expect(kept.map((d) => [d.value, d.updatedAt])).toEqual([[2, iso(20)], [6, iso(10)], [1, iso(20)], [1, iso(20)]]);

    // A change made after the restore still wins.
    await laptop(3, 25);
    await sync();
    expect(await local()).toEqual([2, 6, 1, 3]);
  });

  describe('restoring an older backup after a reinstall', () => {
    const backupThenReinstall = async () => {
      await tap(1);
      await sync();
      const backup = { habits: await db.habits.toArray(), entries: await db.entries.toArray() };
      minute = 10;
      await tap(7);
      await sync();
      db = new TendDB(`habit-sync-new-${n++}`);
      await db.habits.add({ name: 'starter', emoji: '', target: 1, unit: '', order: 0, createdAt: iso(11) });
      minute = 20;
      return backup;
    };
    const endsAtEight = async (key?: string) => {
      minute = 30;
      expect(await sync()).toBe('ok');
      expect(await valueOf(await habit())).toBe(8);
      const { habits, days } = await server();
      expect(habits!.list[0].key).toBe(key);
      expect(days).toMatchObject([{ key, value: 8, updatedAt: iso(10) }]);
    };

    it('takes the newer server value', async () => {
      const backup = await backupThenReinstall();
      await restoreBackup(db, backup, at(20));
      await endsAtEight(backup.habits[0].syncKey);
    });

    it("also after this phone's habits were chosen first", async () => {
      const backup = await backupThenReinstall();
      await sync();
      await claimHabitList(db);
      await sync();
      await restoreBackup(db, backup, at(20));
      await endsAtEight(backup.habits[0].syncKey);
    });

    it('also when the file is imported twice', async () => {
      const backup = await backupThenReinstall();
      await restoreBackup(db, backup, at(20));
      await restoreBackup(db, backup, at(21));
      await endsAtEight(backup.habits[0].syncKey);
    });

    it('also when a tap was undone between two imports', async () => {
      const backup = await backupThenReinstall();
      await restoreBackup(db, backup, at(20));
      await tap(1, 21, '2026-05-20');
      await undoTap(db, (await db.taps.toArray())[0].id!, () => at(22));
      await restoreBackup(db, backup, at(23));
      await endsAtEight(backup.habits[0].syncKey);
    });

    it.each([['createdAt', iso(0)], ['no time at all', '']])('also when an entry has %s only', async (_what, createdAt) => {
      const backup = await backupThenReinstall();
      backup.entries = backup.entries.map(({ updatedAt: _u, ...e }) => (void _u, { ...e, createdAt }));
      await restoreBackup(db, backup, at(20));
      await endsAtEight(backup.habits[0].syncKey);
    });

    it('sends a day the server lacks with the time it was changed', async () => {
      const backup = await backupThenReinstall();
      store = new MemoryHabitStore();
      await restoreBackup(db, backup, at(20));
      minute = 30;
      await sync();
      expect((await server()).days).toMatchObject([{ value: 1, updatedAt: iso(0) }]);
    });
  });

  it('a second restore on the same phone wins again', async () => {
    await tap(1);
    await sync();
    const backup = { habits: await db.habits.toArray(), entries: await db.entries.toArray() };
    minute = 10;
    await tap(7);
    await sync();
    await restoreBackup(db, backup, at(20));
    await restoreBackup(db, backup, at(21));
    minute = 30;
    await sync();
    expect((await server()).days).toMatchObject([{ value: 1, updatedAt: iso(21) }]);
  });

  it('a backup from before keys existed keeps the keys of the habits it matches', async () => {
    await tap(1);
    await tap(2, 0, '2026-05-31');
    const backup = { habits: await db.habits.toArray(), entries: await db.entries.where('date').equals('2026-05-31').toArray() };
    expect(backup.habits.some((h) => h.syncKey)).toBe(false);
    await sync();
    const before = await server();
    minute = 10;
    await laptop(5);
    await laptop(6, 10, '2026-05-31');

    await restoreBackup(db, backup, at(20));
    minute = 30;
    expect(await sync()).toBe('ok');
    const after = await server();
    // water and bed were created in the same instant, so the time alone could swap them.
    expect(after.habits!.list).toEqual(before.habits!.list);
    expect(after.days.map((d) => [d.key, d.value])).toEqual([[before.habits!.list[0].key, 2], [before.habits!.list[0].key, 5]]);
    expect([await valueOf(await habit(), '2026-05-31'), await valueOf(await habit())]).toEqual([2, 5]);
  });

  it('gives a key to one restored habit at most', async () => {
    await sync();
    const { syncKey, id: _id, ...bare } = await habit();
    void _id;
    await restoreBackup(db, { habits: [{ id: 1, ...bare }, { id: 2, ...bare }], entries: [] }, at(1));
    expect((await db.habits.toArray()).map((h) => h.syncKey)).toEqual([syncKey, undefined]);
    // Nor to a habit without one when the file already has it.
    await restoreBackup(db, { habits: [{ id: 1, ...bare }, { id: 2, ...bare, syncKey }], entries: [] }, at(2));
    expect((await db.habits.toArray()).map((h) => h.syncKey)).toEqual([undefined, syncKey]);
  });

  it('after a reinstall leaves the server list alone until this phone is chosen', async () => {
    await tap(3);
    await sync();
    const before = await server();
    db = new TendDB(`habit-sync-new-${n++}`);
    await db.habits.add({ name: 'starter', emoji: '', target: 1, unit: '', order: 0, createdAt: iso(1) });
    minute = 5;
    calls = [];
    expect(await sync()).toBe('other-list');
    expect(calls.map((c) => c.method)).toEqual(['GET']);
    expect(await server()).toMatchObject({ habits: before.habits, days: before.days });
    expect([await db.entries.count(), await db.habitDays.count()]).toEqual([0, 0]);
    expect((await habit('starter')).syncKey).toBeUndefined();

    await claimHabitList(db);
    expect(await sync()).toBe('ok');
    expect((await server()).habits!.list.map((h) => h.name)).toEqual(['starter']);
  });

  it('cuts what the API would refuse', async () => {
    const h = await habit();
    await db.habits.update(h.id!, { name: 'x'.repeat(500), target: 1e9 });
    await db.entries.add({ habitId: h.id!, date: TODAY, value: 1e9, createdAt: iso(0), updatedAt: iso(0) });
    await adjustEntry(db, h, '2026-05-31', 2, { clock: () => at(0) });
    expect(await sync()).toBe('ok');
    expect((await server()).habits!.list[0].name).toHaveLength(200);
    expect((await server()).days.map((d) => d.value)).toEqual([2]);
    expect(await sync()).toBe('ok');
    expect(posts()).toHaveLength(1);
  });
});

describe('the switch and failures', () => {
  it('off sends nothing and changes nothing, also when switched off mid-cycle', async () => {
    setHabitsShared(false);
    await tap(1);
    expect(await sync()).toBe('off');
    expect(calls).toEqual([]);
    expect((await habit()).syncKey).toBeUndefined();

    setHabitsShared(true);
    during = () => setHabitsShared(false);
    expect(await sync()).toBe('off');
    expect(calls.map((c) => c.method)).toEqual(['GET']);
    expect(await db.habitDays.count()).toBe(0);
  });

  it.each([
    ['the key is removed', () => clearSyncKey()],
    ['the key is replaced', () => setSyncKey('other')],
    ['the switch is turned off', () => setHabitsShared(false)],
  ])('sends nothing more once %s, even just before the POST', async (_what, act) => {
    await tap(1);
    during = act;
    await sync();
    expect(calls.map((c) => c.method)).toEqual(['GET']);

    setSyncKey('phone');
    setHabitsShared(true);
    calls = [];
    during = null;
    db.habitDays.hook('creating', () => act()); // while the reply is being worked on
    await sync();
    expect(calls.map((c) => c.method)).toEqual(['GET']);
  });

  it('removing the key turns the switch off', () => {
    clearSyncKey();
    setSyncKey('phone');
    expect(habitsShared()).toBe(false);
  });

  it('reports no key, a bad key, a server error and an unreadable reply', async () => {
    const answer = (status: number, body = '{}') => (async () => new Response(body, { status })) as unknown as typeof fetch;
    expect(await syncHabits(db, { key: '', fetchFn: phoneFetch })).toBe('no-key');
    expect(await sync(answer(401))).toBe('unauthorized');
    expect(await sync(answer(500))).toBe('error');
    expect(await sync(answer(200))).toBe('error');
    expect(calls).toEqual([]);
  });
});

describe('in the sync cycle', () => {
  let urls: string[];
  let stop: () => void;
  beforeEach(() => {
    urls = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      urls.push(url.split('?')[0]);
      if (url.startsWith('/api/tasks')) return Response.json({ tasks: [], rejected: [], rev: 1, more: false });
      const res = await handleHabits(
        { method: init.method!, headers: { authorization: 'Bearer phone' }, body: init.body as string },
        { env: { DRIFT_SYNC_KEYS: 'phone' }, getStore: () => store, now: () => Date.now() },
      );
      return new Response(res.body, { status: res.status });
    });
    setSyncKey('phone');
  });
  afterEach(() => {
    stop();
    clearSyncKey();
  });

  it('shares on open and shortly after an entry changes', async () => {
    stop = startSync(db);
    await vi.waitFor(() => expect(getStatus().habits).toBe('ok'));
    const h = await habit();
    expect((await store.merge(null, [], '')).habits?.list).toHaveLength(2);
    const date = new Date().toLocaleDateString('en-CA');
    await adjustEntry(db, h, date, 2);
    await vi.waitFor(async () => expect((await store.merge(null, [], '')).days).toMatchObject([{ key: h.syncKey, date, value: 2 }]), {
      timeout: DEBOUNCE_MS + 2000,
    });
  });

  it('does not call the habits endpoint, or sync at all on a habit change, with the switch off', async () => {
    setHabitsShared(false);
    stop = startSync(db);
    await vi.waitFor(() => expect(getStatus().habits).toBe('off'));
    const before = urls.length;
    await tap(1);
    await new Promise((r) => setTimeout(r, DEBOUNCE_MS + 200));
    expect(urls).toHaveLength(before);
    expect(urls).not.toContain('/api/habits');
  });
});
