/** Every tunable number for the sync API lives here. */

/** Most tasks accepted in one POST. */
export const MAX_BATCH = 1000
/** Largest request body in bytes. 1000 ordinary tasks are roughly 350 KB. */
export const MAX_BODY_BYTES = 1024 * 1024
export const MAX_TITLE_LENGTH = 500
/** An updatedAt further ahead of the server clock than this is rejected. */
export const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000
/** Redis hash holding every task, keyed by task id. */
export const TASKS_HASH_KEY = 'drift:tasks'

/** Redis hash holding one weekly summary per week, keyed by the Monday (YYYY-MM-DD). */
export const WEEKLY_HASH_KEY = 'drift:weekly'
/** Only this many of the newest weeks are kept. */
export const MAX_WEEKS = 12
/** Largest summary text, in bytes. A normal week is well under 2 KB. */
export const MAX_SUMMARY_BYTES = 20 * 1024
/** Largest PUT /api/weekly body in bytes: the summary plus JSON escaping and the two other fields. */
export const MAX_WEEKLY_BODY_BYTES = 64 * 1024
/** A weekStart further ahead of the server's date than this is rejected, so a bad clock can't evict real weeks. */
export const MAX_WEEK_AHEAD_DAYS = 14
