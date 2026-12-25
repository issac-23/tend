import type { TendDB } from '../../db';
import { DEBOUNCE_MS, FULL_SYNC_MS, INTERVAL_MS } from './config';
import { onLocalChange } from './events';
import { getSyncKey, onSyncKeyChange } from './key';
import { createRunner } from './runner';
import { setStatus } from './status';
import { syncOnce, type SyncCursor } from './sync';

/**
 * Starts syncing: on open, on `online`, when the tab becomes visible, after
 * local changes (debounced) and every INTERVAL_MS while visible. Returns a stop function.
 */
export function startSync(db: TendDB): () => void {
  // shortcut: in memory, so every app open pulls the whole list once; save it when lists get long.
  let cursor: SyncCursor = { since: 0 };
  let cursorFrom = Date.now();

  const runner = createRunner(async () => {
    const key = getSyncKey();
    if (!key) {
      setStatus({ syncing: false, last: 'no-key' });
      return;
    }
    if (navigator.onLine === false) {
      setStatus({ syncing: false, last: 'offline' });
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
  });

  const trigger = () => void runner.request();
  let debounce: ReturnType<typeof setTimeout> | undefined;
  const onChange = () => {
    clearTimeout(debounce);
    debounce = setTimeout(trigger, DEBOUNCE_MS);
  };
  const onVisible = () => {
    if (!document.hidden) trigger();
  };
  const tick = setInterval(() => {
    if (!document.hidden) trigger();
  }, INTERVAL_MS);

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
    offChange();
    offKey();
    window.removeEventListener('online', trigger);
    document.removeEventListener('visibilitychange', onVisible);
  };
}
