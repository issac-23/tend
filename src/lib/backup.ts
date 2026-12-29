import type { Entry, Habit, TendDB } from '../db';
import { lastNDays } from './dates';
import { HABIT_SYNC_DAYS } from './sync/config';

export type Backup = { habits: Habit[]; entries: Entry[] };

/**
 * Replaces every habit and entry with the backup's. Habits get new ids; their entries follow.
 *
 * On the phone that shared a habit a restore is a deliberate change: the days sync covers
 * count as changed now and beat the server. Anywhere else, as after a reinstall, they keep
 * their own times, so an old file can't undo newer values on the server.
 */
export async function restoreBackup(db: TendDB, data: Backup, now: Date = new Date()) {
  const [firstShared] = lastNDays(HABIT_SYNC_DAYS, now);
  await db.transaction('rw', db.habits, db.entries, db.habitDays, async () => {
    const current = (await db.habits.toArray()).filter((h) => h.syncKey);
    // Having the key is not enough: importing the same file twice would bring it here too.
    // Nor is a row without updatedAt: an undo or a cleared day leaves one before any sync.
    const synced = new Set((await db.habitDays.toArray()).filter((d) => d.updatedAt).map((d) => d.habitId));
    const sharedHere = new Set(current.filter((h) => synced.has(h.id!)).map((h) => h.syncKey));

    // A backup from before keys existed: its habits keep the keys they have here now.
    const inFile = new Set(data.habits.map((h) => h.syncKey));
    const free = current.filter((h) => !inFile.has(h.syncKey));
    const habits = data.habits.map((h) => {
      const { id: _id, ...rest } = h;
      void _id;
      if (rest.syncKey) return rest;
      const match = free.findIndex((c) => c.createdAt === rest.createdAt && c.name === rest.name);
      return match < 0 ? rest : { ...rest, syncKey: free.splice(match, 1)[0].syncKey };
    });

    await db.habits.clear();
    await db.entries.clear();
    await db.habitDays.clear();
    const newIds = await db.habits.bulkAdd(habits, { allKeys: true });
    const idMap = new Map(data.habits.map((h, i) => [h.id, newIds[i]]));
    // An entry whose habit isn't in the file is kept, with a negative id so it can't land on a new habit.
    await db.entries.bulkAdd(data.entries.map((en) => { const { id: _id, ...rest } = en; void _id; return { ...rest, habitId: idMap.get(en.habitId) ?? -Math.abs(en.habitId) }; }));

    const winning = new Map(data.habits.flatMap((h, i) => (sharedHere.has(habits[i].syncKey) ? [[h.id, newIds[i]]] : [])));
    // The oldest updatedAt there is: it marks the habit as shared here and is older than any real change.
    const updatedAt = new Date(0).toISOString();
    await db.habitDays.bulkPut(
      data.entries
        .filter((en) => winning.has(en.habitId) && en.date >= firstShared)
        .map((en) => ({ habitId: winning.get(en.habitId)!, date: en.date, updatedAt, changedAt: now.toISOString() })),
    );
  });
}
