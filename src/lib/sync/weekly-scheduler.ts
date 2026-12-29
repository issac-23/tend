import type { TendDB } from '../../db';
import { HABIT_WAIT_MS, WEEKLY_DEBOUNCE_MS, WEEKLY_RETRY_MS } from './config';
import { getSyncKey, habitsShared, onSyncKeyChange } from './key';
import { createRunner } from './runner';
import { syncSettled } from './scheduler';
import { forgetSent, uploadWeekly, type WeeklyOutcome } from './weekly';

/**
 * Uploads the weekly summary: on open, when a habit or entry changes
 * (debounced), when the tab becomes visible, on `online`, and when the key
 * changes. A failed upload (offline or server error) is retried every
 * WEEKLY_RETRY_MS until it goes through. Does nothing without a key.
 * `run` is replaceable for tests. Returns a stop function.
 */
export function startWeeklyUpload(
  db: TendDB,
  run: () => Promise<WeeklyOutcome> = () => uploadWeekly(db, { key: getSyncKey() }),
): () => void {
  let retry: ReturnType<typeof setTimeout> | undefined;
  let debounce: ReturnType<typeof setTimeout> | undefined;
  let loggedRefusal = false;

  const runner = createRunner(async () => {
    clearTimeout(retry);
    if (!getSyncKey() || navigator.onLine === false) return;
    // A finished week is sent once, so the laptop's ticks must be in first. App starts the sync
    // before this, so its cycle for the same event is already running here.
    if (habitsShared()) await Promise.race([syncSettled(), new Promise((r) => setTimeout(r, HABIT_WAIT_MS))]);
    const out = await run();
    // Retry only what can heal by itself (offline, server errors). A 4xx would be
    // refused again, so log it once and wait for the next habit change instead.
    if (out.status === 'offline' || (out.status === 'error' && (out.httpStatus ?? 500) >= 500)) {
      retry = setTimeout(trigger, WEEKLY_RETRY_MS);
    } else if (out.status === 'error' && !loggedRefusal) {
      loggedRefusal = true;
      console.warn('tend weekly upload: the server refused the summary', out.httpStatus);
    }
    if (out.status === 'ok') loggedRefusal = false;
  });

  function trigger() {
    void runner.request();
  }
  const onChange = () => {
    clearTimeout(debounce);
    debounce = setTimeout(trigger, WEEKLY_DEBOUNCE_MS);
  };
  const onVisible = () => {
    if (!document.hidden) trigger();
  };
  const onKey = () => {
    forgetSent();
    trigger();
  };

  // Table hooks fire for every add, update and delete, bulk ones included.
  const tables = [db.habits, db.entries];
  for (const t of tables) {
    t.hook('creating', onChange);
    t.hook('updating', onChange);
    t.hook('deleting', onChange);
  }
  const offKey = onSyncKeyChange(onKey);
  window.addEventListener('online', trigger);
  document.addEventListener('visibilitychange', onVisible);
  trigger();

  return () => {
    clearTimeout(retry);
    clearTimeout(debounce);
    for (const t of tables) {
      t.hook('creating').unsubscribe(onChange);
      t.hook('updating').unsubscribe(onChange);
      t.hook('deleting').unsubscribe(onChange);
    }
    offKey();
    window.removeEventListener('online', trigger);
    document.removeEventListener('visibilitychange', onVisible);
  };
}
