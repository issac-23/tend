import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { TendDB } from '../db';
import { weekDays, weekStartKey } from '../lib/dates';
import { buildWeekSummary } from '../lib/ai';
import { setHabitsShared, setSyncKey } from '../lib/sync/key';
import { startSync } from '../lib/sync/scheduler';
import { fitSummary, forgetSent, previousWeekKey, resetWeeklyCache, uploadWeekly } from '../lib/sync/weekly';
import { startWeeklyUpload } from '../lib/sync/weekly-scheduler';
import { HABIT_WAIT_MS, WEEKLY_DEBOUNCE_MS, WEEKLY_RETRY_MS } from '../lib/sync/config';

const KEY = 'test-key';
let n = 0;
let db: TendDB;

// Local times. 2026-06-01 is a Monday.
const at = (y: number, m: number, d: number, h = 9, min = 0) => new Date(y, m - 1, d, h, min);
const WED = at(2026, 6, 3);
const SUN = at(2026, 6, 7, 23, 58);
const NEXT_MON = at(2026, 6, 8, 0, 3);

type Sent = { url: string; method?: string; headers: Record<string, string>; body: { weekStart: string; summary: string; updatedAt: string } };

function fakeFetch(plan: (call: number) => number | 'offline' = () => 200) {
  const calls: Sent[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    const i = calls.length;
    calls.push({
      url,
      method: init.method,
      headers: init.headers as Record<string, string>,
      body: JSON.parse(init.body as string),
    });
    const p = plan(i);
    if (p === 'offline') throw new TypeError('Failed to fetch');
    return new Response(JSON.stringify({ applied: true }), { status: p });
  }) as unknown as typeof fetch;
  return { calls, fn };
}

const upload = (when: Date, f: { fn: typeof fetch }) =>
  uploadWeekly(db, { key: KEY, fetchFn: f.fn, now: () => when });

async function logHabit(date: string, value = 1) {
  const id = (await db.habits.toArray())[0].id!;
  await db.entries.add({ habitId: id, date, value, createdAt: '' });
}

beforeEach(async () => {
  localStorage.clear();
  resetWeeklyCache();
  db = new TendDB(`weekly-test-${Date.now()}-${n++}`);
  await db.habits.add({ name: 'make bed', emoji: 'B', target: 1, unit: '', order: 0, createdAt: '' });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('week boundaries (Monday to Sunday, local time)', () => {
  it('maps every day of a week to its Monday', () => {
    expect(weekStartKey(at(2026, 6, 1, 0, 0))).toBe('2026-06-01');
    expect(weekStartKey(at(2026, 6, 3))).toBe('2026-06-01');
    expect(weekStartKey(at(2026, 6, 7, 23, 59))).toBe('2026-06-01');
    expect(weekStartKey(at(2026, 6, 8, 0, 0))).toBe('2026-06-08');
  });

  it('lists the seven days Monday to Sunday and finds the previous Monday across a month and year', () => {
    expect(weekDays('2026-06-01')).toEqual([
      '2026-06-01', '2026-06-02', '2026-06-03', '2026-06-04', '2026-06-05', '2026-06-06', '2026-06-07',
    ]);
    expect(previousWeekKey('2026-06-01')).toBe('2026-05-25');
    expect(previousWeekKey('2026-01-05')).toBe('2025-12-29');
  });

  it('the summary covers the calendar week and does not call future days missed', () => {
    const habit = { id: 1, name: 'bed', emoji: 'B', target: 1, unit: '', order: 0, createdAt: '' };
    const entries = [{ id: 1, habitId: 1, date: '2026-06-02', value: 1, createdAt: '' }];
    const out = buildWeekSummary([habit], entries, { days: weekDays('2026-06-01'), through: '2026-06-03' });
    expect(out).toContain('Week: 6/1/2026 – 6/7/2026');
    expect(out).toContain('1/7 days');
    expect(out).toContain('missed: Mon 6/1, Wed 6/3');
  });
});

describe('uploadWeekly', () => {
  it('sends nothing without a key', async () => {
    const f = fakeFetch();
    expect(await uploadWeekly(db, { key: '', fetchFn: f.fn, now: () => WED })).toEqual({ status: 'no-key' });
    expect(f.calls).toHaveLength(0);
  });

  it('on the first open sends last week, then this week, to /api/weekly with the key', async () => {
    const f = fakeFetch();
    await logHabit('2026-06-02');
    const out = await upload(WED, f);
    expect(out).toEqual({ status: 'ok', sent: ['2026-05-25', '2026-06-01'] });
    expect(f.calls.map((c) => c.body.weekStart)).toEqual(['2026-05-25', '2026-06-01']);
    for (const c of f.calls) {
      expect(c.url).toBe('/api/weekly');
      expect(c.method).toBe('PUT');
      expect(c.headers.Authorization).toBe(`Bearer ${KEY}`);
      expect(c.body.updatedAt).toBe(WED.toISOString());
    }
    expect(f.calls[1].body.summary).toContain('1/7 days');
    expect(f.calls[0].body.summary).toContain('0/7 days');
  });

  it('skips a week that has not changed since the last accepted upload', async () => {
    const f = fakeFetch();
    await upload(WED, f);
    f.calls.length = 0;

    expect(await upload(at(2026, 6, 3, 9, 30), f)).toEqual({ status: 'ok', sent: [] });
    expect(f.calls).toHaveLength(0);

    await logHabit('2026-06-03');
    expect(await upload(at(2026, 6, 3, 9, 31), f)).toEqual({ status: 'ok', sent: ['2026-06-01'] });
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0].body.summary).toContain('1/7 days');
  });

  it('remembers what was sent across reloads', async () => {
    const f = fakeFetch();
    await upload(WED, f);
    resetWeeklyCache();
    f.calls.length = 0;
    await upload(WED, f);
    expect(f.calls).toHaveLength(0);
  });

  it('re-uploads the previous week once, on the first open of a new week', async () => {
    const f = fakeFetch();
    await logHabit('2026-06-02');
    await upload(WED, f); // mid-week open: week of 6/1 sent as it stood on Wednesday
    f.calls.length = 0;

    await logHabit('2026-06-06'); // logged after the last upload, phone not opened since
    const out = await upload(NEXT_MON, f);
    expect(out).toEqual({ status: 'ok', sent: ['2026-06-01', '2026-06-08'] });
    const last = f.calls[0].body;
    expect(last.weekStart).toBe('2026-06-01');
    expect(last.summary).toContain('2/7 days');
    expect(last.summary).toContain('Sat 6/6');

    // Later the same week the previous week is not touched again, even if it were to differ.
    f.calls.length = 0;
    await logHabit('2026-06-08');
    await upload(at(2026, 6, 8, 10), f);
    expect(f.calls.map((c) => c.body.weekStart)).toEqual(['2026-06-08']);
  });

  it('counts an unchanged previous week as done without sending it', async () => {
    const f = fakeFetch();
    await upload(SUN, f); // Sunday night: the whole week is final
    f.calls.length = 0;
    const out = await upload(NEXT_MON, f);
    expect(out).toEqual({ status: 'ok', sent: ['2026-06-08'] });
    f.calls.length = 0;
    await upload(at(2026, 6, 8, 10), f);
    expect(f.calls).toHaveLength(0);
  });

  it('offline: records nothing, and the next run sends the same weeks again', async () => {
    const f = fakeFetch((i) => (i === 0 ? 'offline' : 200));
    expect(await upload(WED, f)).toEqual({ status: 'offline' });
    expect(f.calls).toHaveLength(1);

    const retry = await upload(at(2026, 6, 3, 9, 1), f);
    expect(retry).toEqual({ status: 'ok', sent: ['2026-05-25', '2026-06-01'] });
    expect(f.calls.map((c) => c.body.weekStart)).toEqual(['2026-05-25', '2026-05-25', '2026-06-01']);
  });

  it('a server error keeps the week pending, a rejected key stops and says so', async () => {
    const f = fakeFetch((i) => (i === 0 ? 500 : 401));
    expect(await upload(WED, f)).toEqual({ status: 'error', httpStatus: 500 });
    expect(await upload(WED, f)).toEqual({ status: 'unauthorized' });
    expect(f.calls).toHaveLength(2);
    const ok = fakeFetch();
    expect((await upload(WED, ok)).status).toBe('ok');
    expect(ok.calls).toHaveLength(2);
  });

  it('forgetSent makes the next run send everything again', async () => {
    const f = fakeFetch();
    await upload(WED, f);
    forgetSent();
    f.calls.length = 0;
    await upload(WED, f);
    expect(f.calls.map((c) => c.body.weekStart)).toEqual(['2026-05-25', '2026-06-01']);
  });
});

describe('fitSummary', () => {
  it('leaves a short summary alone and cuts a long one to whole lines within the limit', () => {
    expect(fitSummary('a\nb', 100)).toBe('a\nb');
    const long = Array.from({ length: 50 }, (_, i) => `line ${i}`).join('\n');
    const out = fitSummary(long, 120);
    expect(new TextEncoder().encode(out).length).toBeLessThanOrEqual(120);
    expect(out.startsWith('line 0\nline 1')).toBe(true);
    expect(out).toContain('cut');
  });
});

describe('startWeeklyUpload', () => {
  it('runs on open, retries after a failure, and stops retrying once it succeeds', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    setSyncKey(KEY);
    const outcomes = [{ status: 'offline' as const }, { status: 'error' as const }, { status: 'ok' as const, sent: [] }];
    const run = vi.fn(async () => outcomes[Math.min(run.mock.calls.length - 1, outcomes.length - 1)]);
    const stop = startWeeklyUpload(db, run);

    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(WEEKLY_RETRY_MS);
    expect(run).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(WEEKLY_RETRY_MS);
    expect(run).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(WEEKLY_RETRY_MS * 3);
    expect(run).toHaveBeenCalledTimes(3);
    stop();
  });

  it('does not retry an upload the server refused with a 4xx', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    setSyncKey(KEY);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const run = vi.fn(async () => ({ status: 'error' as const, httpStatus: 400 }));
    const stop = startWeeklyUpload(db, run);

    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(WEEKLY_RETRY_MS * 3);
    expect(run).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    stop();
    warn.mockRestore();
  });

  it('uploads when the tab becomes visible and after a debounced habit change', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    setSyncKey(KEY);
    const run = vi.fn(async () => ({ status: 'ok' as const, sent: [] }));
    const stop = startWeeklyUpload(db, run);
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);

    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(2);

    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(3);

    await logHabit('2026-06-02');
    await logHabit('2026-06-03'); // a burst is one upload
    await vi.advanceTimersByTimeAsync(WEEKLY_DEBOUNCE_MS - 1);
    expect(run).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(2);
    expect(run).toHaveBeenCalledTimes(4);
    stop();
  });

  it('does nothing without a key', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const run = vi.fn(async () => ({ status: 'ok' as const, sent: [] }));
    const stop = startWeeklyUpload(db, run);
    await vi.advanceTimersByTimeAsync(WEEKLY_RETRY_MS);
    expect(run).not.toHaveBeenCalled();
    stop();
  });
});

describe('with habit sync', () => {
  const last = previousWeekKey(weekStartKey(new Date()));
  let day: { key: string; date: string; value: number; updatedAt: string } | undefined;
  let habitsReply: () => Response | Promise<Response>;
  let puts: { weekStart: string; summary: string }[];
  let stops: (() => void)[];
  const open = () => (stops = [startSync(db), startWeeklyUpload(db)]); // in the order App does it
  const lastWeekSent = () => puts.filter((p) => p.weekStart === last).map((p) => p.summary);
  const lastWeekNow = async () =>
    buildWeekSummary(await db.habits.toArray(), await db.entries.toArray(), { days: weekDays(last), through: dateOf(new Date()) });
  const dateOf = (d: Date) => d.toLocaleDateString('en-CA');

  beforeEach(async () => {
    await db.habits.toCollection().modify({ syncKey: 'h' });
    puts = [];
    day = { key: 'h', date: last, value: 1, updatedAt: `${last}T12:00:00.000Z` };
    habitsReply = () => Response.json({ habits: null, days: day ? [day] : [], serverTime: new Date().toISOString() });
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (url.startsWith('/api/tasks')) return Response.json({ tasks: [], rejected: [], rev: 1, more: false });
      if (url === '/api/habits') return habitsReply();
      puts.push(JSON.parse(init.body as string));
      return Response.json({ applied: true });
    });
    setSyncKey(KEY);
    setHabitsShared(true);
  });
  afterEach(() => {
    stops.forEach((stop) => stop());
    vi.unstubAllGlobals();
  });

  it('sends last week with what the laptop ticked, on open', async () => {
    open();
    await vi.waitFor(() => expect(puts).toHaveLength(2));
    expect(await db.entries.count()).toBe(1);
    expect(lastWeekSent()).toEqual([await lastWeekNow()]);
  });

  it('and when the app was still open from the week before', async () => {
    day = undefined;
    open();
    await vi.waitFor(() => expect(puts).toHaveLength(2));
    puts = [];
    forgetSent(); // as a new week does
    day = { key: 'h', date: last, value: 1, updatedAt: new Date().toISOString() };
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.waitFor(() => expect(puts).toHaveLength(2));
    expect(await db.entries.count()).toBe(1);
    expect(lastWeekSent()).toEqual([await lastWeekNow()]);
  });

  it('a failed habit sync does not hold it back', async () => {
    habitsReply = () => new Response('{}', { status: 500 });
    open();
    await vi.waitFor(() => expect(puts).toHaveLength(2));
  });

  it('nor does one that hangs, and with sharing off it waits for nothing', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    habitsReply = () => new Promise(() => {});
    const run = vi.fn(async () => ({ status: 'ok' as const, sent: [] }));
    stops = [startSync(db), startWeeklyUpload(db, run)];
    await vi.advanceTimersByTimeAsync(HABIT_WAIT_MS - 1);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(1);

    setHabitsShared(false);
    stops.push(startWeeklyUpload(db, run));
    expect(run).toHaveBeenCalledTimes(2);
  });
});
