import { isActive, type Entry, type Habit, type HabitDay, type TendDB } from '../../db';
import { lastNDays } from '../dates';
import { nextStamp } from '../todos';
import { request, type FetchFn } from './client';
import { HABITS_URL, HABIT_LIMITS, HABIT_SYNC_DAYS, MAX_BATCH, MAX_ROUNDS } from './config';
import { getSyncKey, habitsShared } from './key';
import type { SyncOutcome } from './sync';

// Shares the active habits and their last days with the laptop through /api/habits.
// Nothing that writes entries knows about this: each cycle compares the local days
// with the habitDays table (what this device last agreed on or sent) to find what
// changed here, and with the server's copy to find what changed there.

export type HabitOutcome = SyncOutcome['status'] | 'off' | 'other-list';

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

const NO_TIME = new Date(0).toISOString();

const latest = (...stamps: (string | undefined)[]) => stamps.filter((s) => !!s).sort().at(-1);

/** The stamp for a local change: never ahead of `now`, always after the copy it replaces. */
function stampFor(last: string | undefined, base: HabitDay | undefined, now: Date) {
  const ms = Date.parse(last ?? '');
  // Already seen: the time of an earlier change, so this one left none.
  const known = last !== base?.seen && ms < now.getTime();
  return nextStamp(base?.updatedAt, known ? new Date(ms) : now);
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
 *
 * Returns null, touching nothing, when no habit here was ever shared but the server
 * has a list: after a reinstall the starter habits must not replace it unasked.
 */
export async function reconcile(db: TendDB, server: ServerState, clock: Date) {
  const now = new Date(Math.min(clock.getTime(), Date.parse(server.serverTime)));
  const dates = lastNDays(HABIT_SYNC_DAYS, clock);
  const remotes = new Map(server.days.map((d) => [`${d.date}|${d.key}`, d]));

  return db.transaction('rw', db.habits, db.entries, db.taps, db.habitDays, async () => {
    if (server.habits?.list.length && (await db.habits.filter((h) => !!h.syncKey).count()) === 0) return null;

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

        // A value changed and changed back is a change too: it must beat an older one from the laptop.
        // Without a time of its own a value counts as old, never as changed now.
        const undated = value > 0 ? entry?.createdAt || NO_TIME : undefined;
        const last = latest(entry?.updatedAt || lastTaps.get(id) || undated, base?.changedAt);
        const changed = value !== (base?.value ?? 0) || (!!last && last !== base?.seen);
        const mine = changed ? stampFor(last, base, now) : base?.updatedAt;
        let seen = last;
        let settled: SharedDay;
        if (remote && (!mine || remote.updatedAt > mine || (remote.updatedAt === mine && remote.value === value))) {
          if (remote.value !== value) {
            await applyRemote(db, habitId, remote, entry);
            const removed = remote.value === 0 && !entry?.note;
            seen = latest(remote.updatedAt, base?.changedAt, removed ? lastTaps.get(id) : undefined);
          }
          settled = remote;
        } else if (mine && (remote || base?.updatedAt || value > 0)) {
          settled = { key, date, value, updatedAt: remote ? nextStamp(remote.updatedAt, new Date(mine)) : mine };
          owed.push(settled);
        } else continue;

        if (settled.value !== base?.value || settled.updatedAt !== base.updatedAt || seen !== base.seen) {
          agreed.push({ ...base, habitId, date, value: settled.value, updatedAt: settled.updatedAt, seen });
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

/** Lets this device's habits replace the list on the server: with keys of their own the next cycle sends them. */
export async function claimHabitList(db: TendDB) {
  await db.habits.filter((h) => !h.syncKey).modify((h) => { h.syncKey = crypto.randomUUID(); });
}

/** One cycle: read the server, settle the differences, send what is owed until nothing is. */
export async function syncHabits(
  db: TendDB,
  opts: { key: string; fetchFn?: FetchFn; now?: () => Date },
): Promise<HabitOutcome> {
  if (!opts.key) return 'no-key';
  // Asked again around every request: the switch or the key may change while one is running.
  const allowed = () => habitsShared() && getSyncKey() === opts.key;
  if (!allowed()) return 'off';
  const now = opts.now ?? (() => new Date());

  let reply = await request(HABITS_URL, 'GET', opts.key, undefined, opts.fetchFn);
  for (let round = 0; ; round++) {
    if (reply.kind !== 'ok') return reply.kind;
    if (!allowed()) return 'off';
    const server = readState(reply.data);
    if (!server) return 'error';
    const owed = await reconcile(db, server, now());
    if (!owed) return 'other-list';
    if (!owed.habits && owed.days.length === 0) return 'ok';
    if (round === MAX_ROUNDS) return 'error'; // the server keeps skipping something; try again next cycle
    if (!allowed()) return 'off';
    reply = await request(HABITS_URL, 'POST', opts.key, { ...owed, days: owed.days.slice(0, MAX_BATCH) }, opts.fetchFn);
  }
}
