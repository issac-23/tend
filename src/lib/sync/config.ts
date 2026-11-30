// Every tunable number for to-do sync lives here.

/** Path of the same-origin sync endpoint. */
export const SYNC_URL = '/api/tasks';
/** Each request is aborted after this long. */
export const REQUEST_TIMEOUT_MS = 10_000;
/** How often to sync while the tab is visible. */
export const INTERVAL_MS = 30_000;
/** Wait after a local change before syncing, so a burst of edits is one request. */
export const DEBOUNCE_MS = 1500;
/** Most tasks the API takes in one POST (api/_lib/config.ts MAX_BATCH). */
export const MAX_BATCH = 1000;
/** Follow-up POSTs in one cycle when more than MAX_BATCH rows are dirty. */
export const MAX_ROUNDS = 5;
/** Matches the API's MAX_TITLE_LENGTH. */
export const MAX_TITLE_LENGTH = 500;
/** The sync line re-renders this often so "synced 2 min ago" stays fresh. */
export const STATUS_REFRESH_MS = 15_000;
/** Under this, the sync line says "just now". */
export const JUST_NOW_MS = 10_000;
/** How long a toast stays on the To-do page. */
export const TOAST_MS = 3500;
/** Long-press time on a task row to open its menu. */
export const LONG_PRESS_MS = 450;
/** Finger travel (px) that cancels a long-press. */
export const LONG_PRESS_SLOP_PX = 8;
