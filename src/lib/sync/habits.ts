import { isActive, type Entry, type Habit, type HabitDay, type TendDB } from '../../db';
import { lastNDays } from '../dates';
import { nextStamp } from '../todos';
import { request, type FetchFn } from './client';
import { HABITS_URL, HABIT_LIMITS, HABIT_SYNC_DAYS, MAX_BATCH, MAX_ROUNDS } from './config';
import { notifyLocalChange } from './events';
import type { SyncOutcome } from './sync';

// Shares the active habits and their last days with the laptop through /api/habits.
// Nothing that writes entries knows about this: each cycle compares the local days
// with the habitDays table (what this device last agreed on or sent) to find what
// changed here, and with the server's copy to find what changed there.

export type HabitOutcome = SyncOutcome['status'] | 'off';

const SHARE_KEY = 'tend:share-habits';

/** The Settings switch, off by default and kept in this browser only. */
export function habitsShared(): boolean {
  try {
    return localStorage.getItem(SHARE_KEY) === '1';
  } catch {
    return false;
  }
}

export function setHabitsShared(on: boolean) {
  try {
    if (on) localStorage.setItem(SHARE_KEY, '1');
    else localStorage.removeItem(SHARE_KEY);
  } catch {
    // storage blocked: stays off
  }
  notifyLocalChange();
}

type SharedHabit = Pick<Habit, 'name' | 'emoji' | 'target' | 'unit' | 'order'> & { key: string };
type SharedDay = { key: string; date: string; value: number; updatedAt: string };
type HabitList = { at: string; list: SharedHabit[] };
type ServerState = { habits: HabitList | null; days: SharedDay[]; serverTime: string };

const isStamp = (x: unknown) => typeof x === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(x);
const validValue = (x: unknown) => typeof x === 'number' && x >= 0 && x <= HABIT_LIMITS.value;

function isDay(x: unknown): x is SharedDay {
  if (!x || typeof x !== 'object') return false;
  const d = x as Record<string, unknown>;
  return typeof d.key === 'string' && typeof d.date === 'string' && validValue(d.value) && isStamp(d.updatedAt);
}

function readState(data: unknown): ServerState | null {
  const d = data as { habits?: HabitList | null; days?: unknown; serverTime?: unknown } | null;
  if (!d || !Array.isArray(d.days) || typeof d.serverTime !== 'string' || !isStamp(d.serverTime)) return null;
  const habits = d.habits && isStamp(d.habits.at) && Array.isArray(d.habits.list) ? d.habits : null;
  return { habits, days: d.days.filter(isDay), serverTime: d.serverTime };
}

// Cut to what the API takes: one long name must not make it refuse everything.
const shared = (h: Habit, order: number): SharedHabit => ({
  key: h.syncKey!,
  name: h.name.slice(0, HABIT_LIMITS.name),
  emoji: h.emoji.slice(0, HABIT_LIMITS.emoji),
  target: Math.min(h.target, HABIT_LIMITS.value),
  unit: h.unit.slice(0, HABIT_LIMITS.unit),
  order,
});

const sameList = (a: SharedHabit[], b: SharedHabit[]) =>
  a.length === b.length && a.every((h, i) => (Object.keys(h) as (keyof SharedHabit)[]).every((k) => h[k] === b[i][k]));

/** When the local value of a day changed: never ahead of `now`, always after the copy it replaces. */
function changedAt(entry: Entry | undefined, lastTap: string | undefined, base: HabitDay | undefined, now: Date) {
  const ms = Date.parse(entry?.updatedAt || lastTap || '');
  // Older than the last agreed copy: not this change, but one before it (the tap that made it was undone or cleared).
  const known = ms > (base ? Date.parse(base.updatedAt) : 0);
  return nextStamp(base?.updatedAt, known && ms < now.getTime() ? new Date(ms) : now);
}

async function applyRemote(db: TendDB, habitId: number, remote: SharedDay, entry: Entry | undefined) {
  const { date, value, updatedAt } = remote;
  await db.taps.add({ habitId, date, delta: value - (entry?.value ?? 0), value, ts: updatedAt });
  if (!entry) await db.entries.add({ habitId, date, value, createdAt: updatedAt, updatedAt });
  else if (value === 0 && !entry.note) await db.entries.delete(entry.id!);
  else await db.entries.update(entry.id!, { value, updatedAt });
}

/**
 * Compares this device with the server's state in one transaction: applies what is
 * newer there and returns what is still owed to the server.
 *
 * An owed day goes into habitDays here, before it is sent. So a value changed back
 * while the request is running, or after its reply got lost, still counts as a change,
 * and a day that never arrived is found again because the server lacks it.
 */
export async function reconcile(db: TendDB, server: ServerState, clock: Date) {
  const now = new Date(Math.min(clock.getTime(), Date.parse(server.serverTime)));
  const dates = lastNDays(HABIT_SYNC_DAYS, clock);
  const remotes = new Map(server.days.map((d) => [`${d.date}|${d.key}`, d]));

  return db.transaction('rw', db.habits, db.entries, db.taps, db.habitDays, async () => {
    const habits = (await db.habits.filter(isActive).sortBy('order')).slice(0, HABIT_LIMITS.habits);
    for (const h of habits) {
      if (h.syncKey) continue;
      h.syncKey = crypto.randomUUID();
      await db.habits.update(h.id!, { syncKey: h.syncKey });
    }

    await db.habitDays.where('date').below(dates[0]).delete();
    const bases = new Map((await db.habitDays.toArray()).map((b) => [`${b.date}|${b.habitId}`, b]));
    const entries = new Map<string, Entry>();
    for (const e of await db.entries.where('date').between(dates[0], dates[dates.length - 1], true, true).toArray()) {
      const id = `${e.date}|${e.habitId}`;
      if (!entries.has(id)) entries.set(id, e);
    }
    // Read up front: awaiting inside the loop without a database call can end the transaction.
    const lastTaps = new Map<string, string>();
    for (const t of await db.taps.where('date').between(dates[0], dates[dates.length - 1], true, true).toArray()) {
      const id = `${t.date}|${t.habitId}`;
      if (t.ts > (lastTaps.get(id) ?? '')) lastTaps.set(id, t.ts);
    }

    const owed: SharedDay[] = [];
    const agreed: HabitDay[] = [];
    for (const h of habits) {
      const habitId = h.id!;
      const key = h.syncKey!;
      for (const date of dates) {
        const id = `${date}|${habitId}`;
        const entry = entries.get(id);
        const base = bases.get(id);
        const remote = remotes.get(`${date}|${key}`);
        const value = entry?.value ?? 0;
        if (!validValue(value)) continue; // the API would refuse the whole batch

        const changed = value !== (base?.value ?? 0);
        const mine = changed ? changedAt(entry, lastTaps.get(id), base, now) : base?.updatedAt;
        let settled: SharedDay;
        if (remote && (remote.value === value || !mine || remote.updatedAt > mine)) {
          if (remote.value !== value) await applyRemote(db, habitId, remote, entry);
          settled = remote;
        } else if (mine && (remote || changed || value > 0)) {
          settled = { key, date, value, updatedAt: remote ? nextStamp(remote.updatedAt, new Date(mine)) : mine };
          owed.push(settled);
        } else continue;

        if (settled.value !== base?.value || settled.updatedAt !== base.updatedAt) {
          agreed.push({ habitId, date, value: settled.value, updatedAt: settled.updatedAt });
        }
      }
    }
    if (agreed.length > 0) await db.habitDays.bulkPut(agreed);

    const list = habits.map(shared);
    // No habits at all means the first-open defaults are not in yet, not that the list was emptied.
    const listOwed = (await db.habits.count()) > 0 && !(server.habits && sameList(list, server.habits.list));
    return { habits: listOwed ? { at: nextStamp(server.habits?.at, now), list } : undefined, days: owed };
  });
}

/** One cycle: read the server, settle the differences, send what is owed until nothing is. */
export async function syncHabits(
  db: TendDB,
  opts: { key: string; fetchFn?: FetchFn; now?: () => Date },
): Promise<HabitOutcome> {
  if (!opts.key) return 'no-key';
  if (!habitsShared()) return 'off';
  const now = opts.now ?? (() => new Date());

  let reply = await request(HABITS_URL, 'GET', opts.key, undefined, opts.fetchFn);
  for (let round = 0; ; round++) {
    if (reply.kind !== 'ok') return reply.kind;
    if (!habitsShared()) return 'off'; // switched off during the request
    const server = readState(reply.data);
    if (!server) return 'error';
    const owed = await reconcile(db, server, now());
    if (!owed.habits && owed.days.length === 0) return 'ok';
    if (round === MAX_ROUNDS) return 'error'; // the server keeps skipping something; try again next cycle
    reply = await request(HABITS_URL, 'POST', opts.key, { ...owed, days: owed.days.slice(0, MAX_BATCH) }, opts.fetchFn);
  }
}
