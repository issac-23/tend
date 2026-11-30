import { useSyncExternalStore } from 'react';
import { addDays, parseISO } from 'date-fns';
import type { TendDB } from '../../db';
import { isActive } from '../../db';
import { buildWeekSummary } from '../ai';
import { dateKey, weekDays, weekStartKey } from '../dates';
import { request, type FetchFn } from './client';
import { WEEKLY_KEEP_SENT, WEEKLY_MAX_SUMMARY_BYTES, WEEKLY_URL } from './config';
import { getSyncKey, onSyncKeyChange } from './key';

// Uploads the week's habit summary to /api/weekly so the laptop can write a
// reflection note on Monday. Weeks run Monday to Sunday in the device's local
// time (the same weekStart() the rest of tend uses). What was already sent is
// remembered in this browser, so an unchanged week is not sent again.

export type WeeklyOutcome =
  | { status: 'ok'; sent: string[] } // weeks actually uploaded; empty when nothing had changed
  | { status: 'no-key' }
  | { status: 'unauthorized' }
  | { status: 'offline' }
  | { status: 'error'; httpStatus?: number };

type SentState = {
  /** Per week (Monday key): fingerprint of the summary last accepted, and when. */
  sent: Record<string, { h: string; at: number }>;
  /** The week during which the previous week was last re-uploaded. */
  prevDone: string;
};

const STORE_KEY = 'tend:weekly-sent';
const listeners = new Set<() => void>();
let cache: SentState | null = null;

function load(): SentState {
  if (cache) return cache;
  let state: SentState = { sent: {}, prevDone: '' };
  try {
    const raw = JSON.parse(localStorage.getItem(STORE_KEY) ?? 'null') as Partial<SentState> | null;
    if (raw && typeof raw === 'object') {
      state = {
        sent: raw.sent && typeof raw.sent === 'object' ? raw.sent : {},
        prevDone: typeof raw.prevDone === 'string' ? raw.prevDone : '',
      };
    }
  } catch {
    // storage blocked or corrupt: start empty, we just upload again
  }
  cache = state;
  return state;
}

function save(state: SentState) {
  const weeks = Object.keys(state.sent).sort().slice(-WEEKLY_KEEP_SENT);
  state.sent = Object.fromEntries(weeks.map((w) => [w, state.sent[w]]));
  cache = state;
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(state));
  } catch {
    // storage blocked: the in-memory copy still prevents repeats this session
  }
  listeners.forEach((l) => l());
}

/** Forget what was sent, e.g. when the key changes, so the next run uploads again. */
export function forgetSent() {
  save({ sent: {}, prevDone: '' });
}

/** Test hook: drop the in-memory copy so the next read goes to localStorage. */
export function resetWeeklyCache() {
  cache = null;
}

/** cyrb53: a quick 53-bit fingerprint, plenty to tell two summaries apart. */
function fingerprint(s: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/** Cut whole lines off the end until the text fits the API's size limit. */
export function fitSummary(summary: string, maxBytes: number = WEEKLY_MAX_SUMMARY_BYTES): string {
  const enc = new TextEncoder();
  if (enc.encode(summary).length <= maxBytes) return summary;
  const note = '\n(cut: too long to upload)';
  const lines = summary.split('\n');
  while (lines.length > 1 && enc.encode(lines.join('\n') + note).length > maxBytes) lines.pop();
  return lines.join('\n') + note;
}

/** Monday key of the week before the one starting on the given Monday key. */
export function previousWeekKey(mondayKey: string): string {
  return dateKey(addDays(parseISO(mondayKey), -7));
}

/**
 * Upload the current week and, once per new week, the previous week too (so its
 * final state is on the server even if the phone was last opened mid-week).
 * A week whose summary matches what was last accepted is skipped. Stops at the
 * first failure and leaves the "sent" record untouched for that week, so the
 * next run retries it.
 */
export async function uploadWeekly(
  db: TendDB,
  opts: { key: string; fetchFn?: FetchFn; now?: () => Date },
): Promise<WeeklyOutcome> {
  if (!opts.key) return { status: 'no-key' };
  const now = opts.now ?? (() => new Date());
  const at = now();
  const thisWeek = weekStartKey(at);
  const lastWeek = previousWeekKey(thisWeek);
  const today = dateKey(at);

  const [habits, entries] = await Promise.all([db.habits.filter(isActive).sortBy('order'), db.entries.toArray()]);
  const state = load();
  const sent: string[] = [];

  const weeks = state.prevDone === thisWeek ? [thisWeek] : [lastWeek, thisWeek];
  for (const week of weeks) {
    const summary = fitSummary(buildWeekSummary(habits, entries, { days: weekDays(week), through: today }));
    const h = fingerprint(summary);
    if (state.sent[week]?.h !== h) {
      const reply = await request(
        WEEKLY_URL,
        'PUT',
        opts.key,
        { weekStart: week, summary, updatedAt: now().toISOString() },
        opts.fetchFn,
      );
      if (reply.kind === 'unauthorized') return { status: 'unauthorized' };
      if (reply.kind === 'offline') return { status: 'offline' };
      if (reply.kind === 'error') return { status: 'error', httpStatus: reply.status };
      state.sent[week] = { h, at: now().getTime() };
      sent.push(week);
    }
    if (week === lastWeek) state.prevDone = thisWeek;
    save(state);
  }
  return { status: 'ok', sent };
}

/** Time of the latest accepted upload, or null with no key or nothing sent yet. */
export function useWeeklySentAt(): number | null {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      const off = onSyncKeyChange(fn);
      return () => {
        listeners.delete(fn);
        off();
      };
    },
    () => {
      if (!getSyncKey()) return null;
      const times = Object.values(load().sent).map((s) => s.at);
      return times.length ? Math.max(...times) : null;
    },
  );
}
