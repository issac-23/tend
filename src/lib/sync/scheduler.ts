import type { TendDB } from '../../db';
import { DEBOUNCE_MS, FULL_SYNC_MS, HABIT_INTERVAL_MS, INTERVAL_MS } from './config';
import { onLocalChange } from './events';
import { syncHabits } from './habits';
import { getSyncKey, habitsShared, onSyncKeyChange } from './key';
import { createRunner } from './runner';
import { setStatus } from './status';
import { syncOnce, type SyncCursor } from './sync';

let current: Promise<void> = Promise.resolve();

/** Resolves when the running sync cycle, if any, is over. Never rejects. */
export const syncSettled = () => current;

/**
 * Starts syncing: on open, on `online`, when the tab becomes visible, after
 * local changes (debounced) and every INTERVAL_MS while visible. Habits follow the
 * to-dos in the same cycle when they are shared, but after a check that
 * got through the timer waits HABIT_INTERVAL_MS. Returns a stop function.
 */
export function startSync(db: TendDB): () => void {
  // shortcut: in memory, so every app open pulls the whole list once; save it when lists get long.
  let cursor: SyncCursor = { since: 0 };
  let cursorFrom = Date.now();
  let habitsDue = true; // set by everything but the timer
  let habitsAt = 0;

  const runner = createRunner(async () => {
    const key = getSyncKey();
    if (!key) {
      setStatus({ syncing: false, last: 'no-key' });
      return;
    }
    if (navigator.onLine === false) {
      setStatus({ syncing: false, last: 'offline', habits: 'offline' });
      return;
    }
    setStatus({ syncing: true });
    if (Date.now() - cursorFrom > FULL_SYNC_MS) {
      cursor = { since: 0 };
      cursorFrom = Date.now();
    }
    const out = await syncOnce(db, { key, cursor });
    setStatus(
      out.status === 'ok'
        ? { syncing: false, last: 'ok', lastSyncAt: Date.now() }
        : { syncing: false, last: out.status },
    );
    if (!habitsDue && Date.now() - habitsAt < HABIT_INTERVAL_MS) return;
    habitsDue = false;
    habitsAt = 0; // only an answer from the server starts the wait: a failed check is tried again on the next tick
    const habits = await syncHabits(db, { key });
    if (habits === 'ok' || habits === 'other-list') habitsAt = Date.now();
    setStatus({ habits });
  });

  const trigger = () => {
    habitsDue = true;
    current = runner.request();
  };
  let debounce: ReturnType<typeof setTimeout> | undefined;
  const onChange = () => {
    clearTimeout(debounce);
    debounce = setTimeout(trigger, DEBOUNCE_MS);
  };
  const onHabitChange = () => {
    if (habitsShared()) onChange();
  };
  const onVisible = () => {
    if (!document.hidden) trigger();
  };
  const tick = setInterval(() => {
    if (!document.hidden) current = runner.request();
  }, INTERVAL_MS);

  // Table hooks fire for every add, update and delete, bulk ones included.
  const tables = [db.habits, db.entries];
  for (const t of tables) {
    t.hook('creating', onHabitChange);
    t.hook('updating', onHabitChange);
    t.hook('deleting', onHabitChange);
  }
  const offChange = onLocalChange(onChange);
  const offKey = onSyncKeyChange(() => {
    cursor = { since: 0 };
    trigger();
  });
  window.addEventListener('online', trigger);
  document.addEventListener('visibilitychange', onVisible);
  trigger();

  return () => {
    clearTimeout(debounce);
    clearInterval(tick);
    for (const t of tables) {
      t.hook('creating').unsubscribe(onHabitChange);
      t.hook('updating').unsubscribe(onHabitChange);
      t.hook('deleting').unsubscribe(onHabitChange);
    }
    offChange();
    offKey();
    window.removeEventListener('online', trigger);
    document.removeEventListener('visibilitychange', onVisible);
  };
}
