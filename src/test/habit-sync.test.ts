import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleHabits } from '../../api/_lib/habits-handler';
import { MemoryHabitStore } from '../../api/_lib/habits-store';
import { TendDB, type Habit } from '../db';
import { adjustEntry, undoTap } from '../lib/entries';
import { setHabitsShared, syncHabits } from '../lib/sync/habits';
import { DEBOUNCE_MS } from '../lib/sync/config';
import { clearSyncKey, setSyncKey } from '../lib/sync/key';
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
    await db.entries.add({ habitId: h.id!, date: TODAY, value: 0, note: 'late', createdAt: iso(9), updatedAt: iso(9) });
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

  it('survives an import that gives every habit a new id, without zeroing days the backup lacks', async () => {
    await tap(1, 0, '2026-05-31');
    await sync();
    const backup = { habits: await db.habits.toArray(), entries: await db.entries.toArray() };
    minute = 10;
    await tap(4);
    await sync();

    // What Settings does on import.
    const oldId = (await habit()).id!;
    await db.transaction('rw', db.habits, db.entries, async () => {
      await db.habits.clear();
      await db.entries.clear();
      const strip = <T extends { id?: number }>({ id: _id, ...rest }: T) => (void _id, rest);
      const ids = await db.habits.bulkAdd(backup.habits.map(strip) as Habit[], { allKeys: true });
      const idMap = new Map(backup.habits.map((h, i) => [h.id, ids[i]]));
      await db.entries.bulkAdd(backup.entries.map((e) => ({ ...strip(e), habitId: idMap.get(e.habitId)! })));
    });
    const h = await habit();
    expect(h.id).not.toBe(oldId);
    minute = 20;
    const list = (await server()).habits;
    await sync();
    expect((await server()).habits).toEqual(list);
    expect((await server()).days.map((d) => d.value)).toEqual([1, 4]);
    expect([await valueOf(h, '2026-05-31'), await valueOf(h)]).toEqual([1, 4]);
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
