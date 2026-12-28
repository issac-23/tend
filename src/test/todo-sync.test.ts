import { describe, it, expect, beforeEach, vi } from 'vitest';
import { TendDB, type SyncedTask, type Todo } from '../db';
import { applyReply, syncOnce } from '../lib/sync/sync';
import { addTodo, deleteTodo, setStatus, renameTodo, nextStamp } from '../lib/todos';
import { FakeApi } from './fakeApi';

const KEY = 'test-key';
let n = 0;
const newDb = () => new TendDB(`todo-test-${Date.now()}-${n++}`);
const iso = (ms: number) => new Date(ms).toISOString();
const T0 = Date.parse('2026-06-01T12:00:00.000Z');

function task(id: string, over: Partial<SyncedTask> = {}): SyncedTask {
  return {
    id,
    title: id,
    category: 'life',
    status: 'todo',
    createdAt: iso(T0),
    updatedAt: iso(T0),
    deletedAt: null,
    ...over,
  };
}
const row = (id: string, over: Partial<Todo> = {}): Todo => ({ ...task(id), dirty: 0, ...over });

let db: TendDB;
beforeEach(() => {
  db = newDb();
});

describe('applyReply merge rules', () => {
  it('takes a remote task that is strictly newer', async () => {
    await db.todos.put(row('a', { title: 'old' }));
    await applyReply(db, new Map(), { tasks: [task('a', { title: 'new', updatedAt: iso(T0 + 1) })], rejected: [] });
    expect((await db.todos.get('a'))!.title).toBe('new');
  });

  it('keeps local on a tie and when local is newer', async () => {
    await db.todos.put(row('a', { title: 'mine', dirty: 1 }));
    await db.todos.put(row('b', { title: 'mine', updatedAt: iso(T0 + 5), dirty: 1 }));
    await applyReply(db, new Map(), {
      tasks: [task('a', { title: 'theirs' }), task('b', { title: 'theirs', updatedAt: iso(T0 + 1) })],
      rejected: [],
    });
    expect((await db.todos.get('a'))!.title).toBe('mine');
    expect((await db.todos.get('b'))!.title).toBe('mine');
  });

  it('adds unknown remote tasks, clean', async () => {
    await applyReply(db, new Map(), { tasks: [task('z')], rejected: [] });
    expect(await db.todos.get('z')).toMatchObject({ id: 'z', dirty: 0 });
  });

  for (const length of [3, 30]) {
    it(`merges a ${length}-task reply into a 30-row table by the same rules`, async () => {
      await db.todos.bulkPut(Array.from({ length: 30 }, (_, i) => row(`r${i}`, { title: 'mine', dirty: 1 })));
      const tasks = Array.from({ length }, (_, i) => task(`r${i}`, { title: 'tie' }));
      tasks[1] = task('r1', { title: 'new', updatedAt: iso(T0 + 1) });
      await applyReply(db, new Map(), { tasks: [...tasks, task('z')], rejected: [] });
      expect(await db.todos.get('r1')).toMatchObject({ title: 'new', dirty: 0 });
      expect(await db.todos.get('r2')).toMatchObject({ title: 'mine', dirty: 1 });
      expect(await db.todos.count()).toBe(31);
    });
  }

  it('takes a remote delete only if newer, and a newer undelete', async () => {
    await db.todos.put(row('a'));
    await applyReply(db, new Map(), { tasks: [task('a', { updatedAt: iso(T0 + 1), deletedAt: iso(T0 + 1) })], rejected: [] });
    expect((await db.todos.get('a'))!.deletedAt).toBe(iso(T0 + 1));
    // an older "undelete" does not win
    await applyReply(db, new Map(), { tasks: [task('a', { updatedAt: iso(T0), deletedAt: null })], rejected: [] });
    expect((await db.todos.get('a'))!.deletedAt).not.toBeNull();
    await applyReply(db, new Map(), { tasks: [task('a', { updatedAt: iso(T0 + 2), deletedAt: null })], rejected: [] });
    expect((await db.todos.get('a'))!.deletedAt).toBeNull();
  });

  it('a local delete is a soft delete that stays in the table', async () => {
    const t = (await addTodo(db, 'x', 'work'))!;
    await deleteTodo(db, t.id);
    const r = (await db.todos.get(t.id))!;
    expect(r.deletedAt).not.toBeNull();
    expect(r.dirty).toBe(1);
  });

  describe('dirty flags', () => {
    it('clears only rows the server confirmed', async () => {
      await db.todos.bulkPut([
        row('ok', { dirty: 1 }),
        row('missing', { dirty: 1 }),
        row('behind', { dirty: 1, updatedAt: iso(T0 + 10) }),
      ]);
      const sent = new Map([
        ['ok', iso(T0)],
        ['missing', iso(T0)],
        ['behind', iso(T0 + 10)],
      ]);
      await applyReply(db, sent, {
        tasks: [task('ok'), task('behind', { updatedAt: iso(T0 + 3) })], // the server holds an older copy of "behind"
        rejected: [],
      });
      expect((await db.todos.get('ok'))!.dirty).toBe(0);
      expect((await db.todos.get('missing'))!.dirty).toBe(1);
      expect((await db.todos.get('behind'))!.dirty).toBe(1);
    });

    it('keeps the row dirty, and re-stamps it, when the server kept a different copy at the same stamp', async () => {
      await db.todos.put(row('a', { title: 'mine', dirty: 1 }));
      await applyReply(db, new Map([['a', iso(T0)]]), { tasks: [task('a', { title: 'drift' })], rejected: [] });
      const r = (await db.todos.get('a'))!;
      expect(r).toMatchObject({ title: 'mine', dirty: 1 });
      expect(r.updatedAt > iso(T0)).toBe(true);
    });

    it('keeps the flag when the row was edited after it was sent', async () => {
      await db.todos.put(row('a', { dirty: 1, updatedAt: iso(T0 + 7) }));
      await applyReply(db, new Map([['a', iso(T0)]]), { tasks: [task('a')], rejected: [] });
      expect((await db.todos.get('a'))!.dirty).toBe(1);
    });

    it('a remote copy that is newer replaces the local row and clears it', async () => {
      await db.todos.put(row('a', { dirty: 1 }));
      await applyReply(db, new Map([['a', iso(T0)]]), {
        tasks: [task('a', { title: 'drift', updatedAt: iso(T0 + 9) })],
        rejected: [],
      });
      expect(await db.todos.get('a')).toMatchObject({ title: 'drift', dirty: 0 });
    });
  });

  describe('rejected ids', () => {
    it('keeps them dirty and logs', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await db.todos.put(row('a', { dirty: 1 }));
      await applyReply(db, new Map([['a', iso(T0)]]), { tasks: [task('a')], rejected: ['a'], serverTime: iso(T0) });
      expect((await db.todos.get('a'))!.dirty).toBe(1);
      expect(warn).toHaveBeenCalled();
      warn.mockRestore();
    });

    it('re-stamps a row dated in the future so the next cycle can be accepted', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const future = iso(T0 + 3_600_000);
      await db.todos.put(row('a', { dirty: 1, updatedAt: future }));
      await applyReply(db, new Map([['a', future]]), { tasks: [], rejected: ['a'], serverTime: iso(T0) }, new Date(T0));
      const r = (await db.todos.get('a'))!;
      expect(r.dirty).toBe(1);
      expect(Date.parse(r.updatedAt)).toBeLessThanOrEqual(T0 + 1);
      vi.restoreAllMocks();
    });
  });
});

describe('local changes', () => {
  it('stamp updatedAt strictly newer and mark the row dirty', async () => {
    const t = (await addTodo(db, 'x', 'work', new Date(T0)))!;
    await db.todos.update(t.id, { dirty: 0 });
    await setStatus(db, t.id, 'completed', new Date(T0)); // same clock reading
    const r = (await db.todos.get(t.id))!;
    expect(r.updatedAt > t.updatedAt).toBe(true);
    expect(r).toMatchObject({ status: 'completed', dirty: 1 });
  });

  it('nextStamp beats a stamp from a clock that is ahead', () => {
    expect(nextStamp(iso(T0 + 1000), new Date(T0))).toBe(iso(T0 + 1001));
  });

  it('ignores empty titles', async () => {
    expect(await addTodo(db, '   ', 'work')).toBeNull();
  });
});

describe('two devices against a fake API', () => {
  async function runScenario(phoneFirst: boolean) {
    const api = new FakeApi();
    const phone = newDb();
    const sync = () => syncOnce(phone, { key: KEY, fetchFn: api.fetch });
    const at = (k: number) => iso(Date.now() + k);

    // shared starting point, synced to the phone
    api.merge(task('shared', { title: 'shared' }));
    api.merge(task('gone', { title: 'gone' }));
    expect((await sync()).status).toBe('ok');

    // phone edits while offline
    api.offline = true;
    const added = (await addTodo(phone, 'from phone', 'school'))!;
    await renameTodo(phone, 'shared', 'phone title');
    expect((await sync()).status).toBe('offline');
    expect(await phone.todos.where('dirty').equals(1).count()).toBe(2);

    // drift edits meanwhile: a new task, a delete of "gone", and a later edit of "shared"
    api.merge(task('from-drift', { title: 'from drift', createdAt: at(10), updatedAt: at(10) }));
    api.merge(task('gone', { updatedAt: at(20), deletedAt: at(20) }));
    const driftShared = { ...api.tasks.get('shared')!, title: 'drift title', updatedAt: at(60_000) };

    api.offline = false;
    if (phoneFirst) {
      await sync();
      api.merge(driftShared);
      await sync();
    } else {
      api.merge(driftShared);
      await sync();
    }
    await sync(); // a quiet cycle changes nothing
    return { api, phone, added };
  }

  for (const phoneFirst of [true, false]) {
    it(`converges (${phoneFirst ? 'phone syncs first' : 'drift edits first'})`, async () => {
      const { api, phone, added } = await runScenario(phoneFirst);
      const rows = await phone.todos.toArray();
      const local = new Map(rows.map((r) => [r.id, r]));
      expect([...local.keys()].sort()).toEqual([added.id, 'from-drift', 'gone', 'shared'].sort());
      for (const [id, remote] of api.tasks) {
        const { dirty, ...rest } = local.get(id)!;
        expect(dirty).toBe(0);
        expect(rest).toEqual(remote);
      }
      expect(local.get('from-drift')!.title).toBe('from drift');
      expect(local.get(added.id)!.title).toBe('from phone');
      expect(local.get('gone')!.deletedAt).not.toBeNull();
      // drift's later edit won "shared" in both orders
      expect(local.get('shared')!.title).toBe('drift title');
    });
  }

  it('drift and the phone end up with identical lists, whoever pushes first', async () => {
    for (const phoneFirst of [true, false]) {
      const api = new FakeApi();
      const phone = newDb();
      const drift = new Map<string, SyncedTask>();
      const driftSync = async (edits: SyncedTask[]) => {
        const res = await api.fetch('/api/tasks', {
          method: 'POST',
          headers: { Authorization: `Bearer ${KEY}` },
          body: JSON.stringify({ tasks: edits }),
        });
        const data = (await res.json()) as { tasks: SyncedTask[] };
        drift.clear();
        data.tasks.forEach((t) => drift.set(t.id, t));
      };
      const phoneSync = () => syncOnce(phone, { key: KEY, fetchFn: api.fetch });

      await driftSync([task('x', { title: 'x', updatedAt: iso(Date.now() - 60_000) })]);
      await phoneSync();
      const added = (await addTodo(phone, 'phone new', 'work'))!; // offline edit
      await renameTodo(phone, 'x', 'phone x');
      const driftEdits = [
        { ...drift.get('x')!, title: 'drift x', updatedAt: iso(Date.now() + 5_000) },
        task('d', { title: 'drift new', updatedAt: iso(Date.now()) }),
      ];
      if (phoneFirst) {
        await phoneSync();
        await driftSync(driftEdits);
        await phoneSync();
      } else {
        await driftSync(driftEdits);
        await phoneSync();
      }
      await driftSync([]); // drift pulls
      const phoneRows = Object.fromEntries((await phone.todos.toArray()).map((r) => [r.id, { ...r, dirty: undefined }]));
      expect(JSON.parse(JSON.stringify(phoneRows))).toEqual(Object.fromEntries(drift));
      expect(JSON.parse(JSON.stringify(phoneRows))).toEqual(Object.fromEntries(api.tasks));
      expect(phoneRows['x'].title).toBe('drift x');
      expect(phoneRows[added.id].title).toBe('phone new');
      expect(phoneRows['d'].title).toBe('drift new');
    }
  });

  it('a phone edit made after drift last touched a task wins on both sides', async () => {
    const api = new FakeApi();
    const phone = newDb();
    api.merge(task('t', { updatedAt: iso(Date.now() - 60_000) }));
    await syncOnce(phone, { key: KEY, fetchFn: api.fetch });
    await renameTodo(phone, 't', 'phone wins');
    await syncOnce(phone, { key: KEY, fetchFn: api.fetch });
    expect(api.tasks.get('t')!.title).toBe('phone wins');
    expect((await phone.todos.get('t'))!.dirty).toBe(0);
  });

  it('only sends dirty rows, and never the dirty flag', async () => {
    const api = new FakeApi();
    const phone = newDb();
    api.merge(task('old'));
    await addTodo(phone, 'new', 'work');
    await syncOnce(phone, { key: KEY, fetchFn: api.fetch });
    expect(api.posts[0]).toHaveLength(1);
    expect(Object.keys(api.posts[0][0]).sort()).toEqual([
      'category',
      'createdAt',
      'deletedAt',
      'id',
      'status',
      'title',
      'updatedAt',
    ]);
    await syncOnce(phone, { key: KEY, fetchFn: api.fetch });
    expect(api.posts[1]).toHaveLength(0);
  });

  it('rejects a future-dated task, re-stamps it, and the next cycle goes through', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const api = new FakeApi();
    const phone = newDb();
    // phone clock an hour ahead of the server
    const ahead = new Date(Date.now() + 3_600_000);
    const t = (await addTodo(phone, 'ahead', 'work', ahead))!;
    const first = await syncOnce(phone, { key: KEY, fetchFn: api.fetch, now: () => ahead });
    expect(first).toMatchObject({ status: 'ok', rejected: [t.id] });
    expect(api.tasks.size).toBe(0);
    expect((await phone.todos.get(t.id))!.dirty).toBe(1);
    await syncOnce(phone, { key: KEY, fetchFn: api.fetch, now: () => ahead });
    expect(api.tasks.has(t.id)).toBe(true);
    expect((await phone.todos.get(t.id))!.dirty).toBe(0);
    vi.restoreAllMocks();
  });

  it('reports a wrong key, no key and an offline phone without losing data', async () => {
    const api = new FakeApi();
    const phone = newDb();
    await addTodo(phone, 'x', 'work');
    expect(await syncOnce(phone, { key: 'nope', fetchFn: api.fetch })).toEqual({ status: 'unauthorized' });
    expect(await syncOnce(phone, { key: '', fetchFn: api.fetch })).toEqual({ status: 'no-key' });
    api.offline = true;
    expect(await syncOnce(phone, { key: KEY, fetchFn: api.fetch })).toEqual({ status: 'offline' });
    expect(await phone.todos.where('dirty').equals(1).count()).toBe(1);
  });
});

describe('delta sync', () => {
  const setup = (count = 0) => {
    const api = new FakeApi();
    const phone = newDb();
    for (let i = 0; i < count; i++) api.merge(task(`t${i}`));
    const cursor = { since: 0 };
    return { api, phone, cursor, sync: () => syncOnce(phone, { key: KEY, fetchFn: api.fetch, cursor }) };
  };

  it('asks only for what changed after the first pull', async () => {
    const { api, phone, cursor, sync } = setup(3);
    await sync();
    expect(cursor.since).toBe(3);
    api.merge(task('t1', { title: 'edited elsewhere', updatedAt: iso(T0 + 1) }));
    await sync();
    await sync();
    expect(api.sinces).toEqual(['0', '3', '4']);
    expect((await phone.todos.get('t1'))!.title).toBe('edited elsewhere');
    expect(await phone.todos.count()).toBe(3);
  });

  it('pulls every page, and resumes after a connection dropped between pages', async () => {
    const { api, phone, cursor, sync } = setup(25);
    api.pageSize = 2; // 13 pages, more than MAX_ROUNDS
    let calls = 0;
    const flaky: typeof fetch = (...a) => (++calls === 4 ? Promise.reject(new TypeError('dropped')) : api.fetch(...a));
    expect((await syncOnce(phone, { key: KEY, fetchFn: flaky, cursor })).status).toBe('offline');
    expect(await phone.todos.count()).toBe(6);
    expect((await sync()).status).toBe('ok');
    expect(await phone.todos.count()).toBe(25);
    expect(api.sinces[3]).toBe('6'); // not from the start
  });

  it('clears a dirty row when the reply to its first push was lost', async () => {
    const { api, phone, cursor, sync } = setup(1);
    await sync();
    const t = (await addTodo(phone, 'x', 'work'))!;
    const lost: typeof fetch = async (...a) => {
      await api.fetch(...a);
      throw new TypeError('dropped');
    };
    expect((await syncOnce(phone, { key: KEY, fetchFn: lost, cursor })).status).toBe('offline');
    expect((await phone.todos.get(t.id))!.dirty).toBe(1);
    await sync();
    expect((await phone.todos.get(t.id))!.dirty).toBe(0);
    expect(api.tasks.size).toBe(2);
  });

  it('works against a server without revisions', async () => {
    const { api, phone, cursor, sync } = setup(3);
    api.hasRevs = false;
    expect((await sync()).status).toBe('ok');
    expect(cursor.since).toBe(0);
    expect(await phone.todos.count()).toBe(3);
  });
});
