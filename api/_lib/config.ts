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
/** Redis sorted set: task id scored by the revision that last changed it. */
export const TASKS_INDEX_KEY = 'drift:tasks:index'
/** Redis counter: the newest revision. */
export const TASKS_REV_KEY = 'drift:tasks:rev'
/** Most changed tasks in one `?since=` reply; the client asks again for the rest. About 250 KB. */
export const TASKS_PAGE_SIZE = 1000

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

/** Redis hash with the shared habit list: `at` and `list` (JSON). */
export const HABITS_LIST_KEY = 'drift:habits'
/** Redis hash holding one value per habit and day, keyed by `date|habit key`. */
export const HABIT_DAYS_KEY = 'drift:habits:days'
/** Days older than this are removed. The phone shares its last 31. */
export const HABIT_DAYS_KEPT = 62
/** A day further ahead of the server's UTC date than this is skipped; a device east of UTC can be one day ahead. */
export const MAX_HABIT_DAYS_AHEAD = 1
export const MAX_HABITS = 100
export const MAX_HABIT_NAME_LENGTH = 200
export const MAX_HABIT_EMOJI_LENGTH = 40
export const MAX_HABIT_UNIT_LENGTH = 50
/** Largest target or day value. */
export const MAX_HABIT_VALUE = 1_000_000

/** Redis hash of Web Push subscriptions, keyed by endpoint URL. */
export const PUSH_SUBS_HASH_KEY = 'drift:push-subs'
/** Most subscriptions kept; one person has a few devices, so this only stops abuse. */
export const MAX_PUSH_SUBS = 20
/** Largest push subscription body in bytes. */
export const MAX_PUSH_BODY_BYTES = 4 * 1024
/** Local hours (0 to 23) a reminder may go out, unless REMIND_HOURS overrides. */
export const DEFAULT_REMIND_HOURS = [9, 13, 18]
export const DEFAULT_REMIND_TZ = 'America/New_York'
/** A sent hour-slot is remembered this long so overlapping scheduler runs send once. */
export const PUSH_SLOT_TTL_SEC = 2 * 60 * 60
/** Most task titles quoted in a reminder. */
export const PUSH_TITLES_SHOWN = 3
