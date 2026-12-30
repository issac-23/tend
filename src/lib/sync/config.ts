// Every tunable number for sync lives here.

/** Path of the same-origin sync endpoint. */
export const SYNC_URL = '/api/tasks';
/** Path of the weekly-summary endpoint. */
export const WEEKLY_URL = '/api/weekly';
/** Path of the shared-habits endpoint. */
export const HABITS_URL = '/api/habits';
/** Days of habit history shared, today included. Must stay under the API's HABIT_DAYS_KEPT. */
export const HABIT_SYNC_DAYS = 31;
/** The API's MAX_HABITS and MAX_HABIT_* limits (api/_lib/config.ts). */
export const HABIT_LIMITS = { habits: 100, name: 200, emoji: 40, unit: 50, value: 1_000_000 };
/** Largest summary the API takes, in bytes (api/_lib/config.ts MAX_SUMMARY_BYTES). */
export const WEEKLY_MAX_SUMMARY_BYTES = 20 * 1024;
/** Wait after a habit change before uploading, so a burst of taps is one request. */
export const WEEKLY_DEBOUNCE_MS = 3000;
/** Retry a failed (offline or server error) weekly upload after this long. */
export const WEEKLY_RETRY_MS = 60_000;
/** Longest the weekly upload waits for a habit sync; two requests that time out fit in it. */
export const HABIT_WAIT_MS = 30_000;
/** Weeks of sent-state remembered in this browser. */
export const WEEKLY_KEEP_SENT = 4;
/** Each request is aborted after this long. */
export const REQUEST_TIMEOUT_MS = 10_000;
/** How often to sync while the tab is visible. */
export const INTERVAL_MS = 30_000;
/**
 * How often that also asks for habits. An idle to-do check costs one database command, a habit
 * check about six: every 30 s all day would use up the free plan's 500,000 a month on its own.
 */
export const HABIT_INTERVAL_MS = 5 * 60_000;
/** Pull the whole list again this often, in case a change reached the server without a revision. */
export const FULL_SYNC_MS = 24 * 60 * 60 * 1000;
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
