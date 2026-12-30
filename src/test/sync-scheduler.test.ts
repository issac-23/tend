import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TendDB } from '../db';
import { FULL_SYNC_MS, HABIT_INTERVAL_MS, INTERVAL_MS } from '../lib/sync/config';
import { clearSyncKey, setHabitsShared, setSyncKey } from '../lib/sync/key';
import { startSync, syncSettled } from '../lib/sync/scheduler';
import { getStatus } from '../lib/sync/status';
import { FakeApi } from './fakeApi';

describe('startSync cursor', () => {
  let api: FakeApi;
  let stop: () => void;
  // The cycle is over, so its reply and cursor are saved.
  const settled = () => vi.waitFor(() => expect(getStatus().syncing).toBe(false));
  const online = async () => {
    const before = api.sinces.length;
    window.dispatchEvent(new Event('online'));
    await vi.waitFor(() => expect(api.sinces.length).toBe(before + 1));
    await settled();
  };

  beforeEach(() => {
    api = new FakeApi();
    api.merge({ id: 'a', title: 'a', category: 'life', status: 'todo', createdAt: '2026-06-01T12:00:00.000Z', updatedAt: '2026-06-01T12:00:00.000Z', deletedAt: null });
    vi.stubGlobal('fetch', api.fetch);
    setSyncKey('test-key');
  });
  afterEach(() => {
    stop();
    clearSyncKey();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('is kept between cycles and starts over on a new key and once a day', async () => {
    stop = startSync(new TendDB(`scheduler-${Date.now()}`));
    await vi.waitFor(() => expect(api.sinces).toEqual(['0']));
    await settled();
    await online();
    expect(api.sinces.at(-1)).toBe('1');

    setSyncKey('test-key');
    await vi.waitFor(() => expect(api.sinces).toHaveLength(3));
    expect(api.sinces.at(-1)).toBe('0');
    await settled();
    await online();
    expect(api.sinces.at(-1)).toBe('1');

    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + FULL_SYNC_MS + 1000);
    await online();
    expect(api.sinces.at(-1)).toBe('0');
  });

  it('asks for habits on the timer only every HABIT_INTERVAL_MS, and at once for anything else or after a failure', async () => {
    let habits = 0;
    let up = true;
    vi.stubGlobal('fetch', ((url: string, init: RequestInit) => {
      if (url !== '/api/habits') return api.fetch(url, init);
      habits++;
      return Promise.resolve(up ? Response.json({ habits: null, days: [], serverTime: new Date().toISOString() }) : new Response('{}', { status: 500 }));
    }) as typeof fetch);
    const timers = vi.spyOn(globalThis, 'setInterval');
    setHabitsShared(true);
    stop = startSync(new TendDB(`scheduler-${Date.now()}`));
    const timer = timers.mock.calls.find(([, ms]) => ms === INTERVAL_MS)![0] as () => void;
    const tick = async () => {
      const before = api.sinces.length;
      timer();
      await vi.waitFor(() => expect(api.sinces.length).toBe(before + 1));
      await syncSettled();
    };
    await syncSettled();
    expect(habits).toBe(1);
    await tick();
    await tick();
    expect(habits).toBe(1);

    await online();
    await syncSettled();
    expect(habits).toBe(2);

    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + HABIT_INTERVAL_MS + 1000);
    up = false;
    await tick();
    expect(habits).toBe(3);
    await tick(); // the last one failed, so no wait
    expect(habits).toBe(4);
    setHabitsShared(false);
  });
});
