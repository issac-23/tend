import type { SyncedTask, TendDB, Todo } from '../../db';
import { TODO_CATEGORIES, TODO_STATUSES } from '../../db';
import { call, type FetchFn } from './client';
import { MAX_BATCH, MAX_ROUNDS } from './config';
import { nextStamp } from '../todos';

// Offline-first sync. Each cycle POSTs only the dirty rows (an empty list is
// fine and doubles as a pull): the reply holds what changed since the cursor plus
// the server's copy of every row sent, so one request both pushes and pulls. Long
// lists arrive in pages, and the cursor moves after each page is saved, so a
// dropped connection resumes where it stopped.

/** The server revision this device has seen; 0 asks for everything. */
export type SyncCursor = { since: number };

export type SyncOutcome =
  | { status: 'ok'; pushed: number; rejected: string[] }
  | { status: 'no-key' }
  | { status: 'unauthorized' }
  | { status: 'offline' }
  | { status: 'error' };

const isoRe = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function isTask(x: unknown): x is SyncedTask {
  if (!x || typeof x !== 'object') return false;
  const t = x as Record<string, unknown>;
  return (
    typeof t.id === 'string' &&
    typeof t.title === 'string' &&
    TODO_CATEGORIES.includes(t.category as never) &&
    TODO_STATUSES.includes(t.status as never) &&
    typeof t.createdAt === 'string' && isoRe.test(t.createdAt) &&
    typeof t.updatedAt === 'string' && isoRe.test(t.updatedAt) &&
    (t.deletedAt === null || (typeof t.deletedAt === 'string' && isoRe.test(t.deletedAt)))
  );
}

function strip(row: Todo): SyncedTask {
  return {
    id: row.id,
    title: row.title,
    category: row.category,
    status: row.status,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    deletedAt: row.deletedAt,
  };
}

function sameContent(a: SyncedTask, b: SyncedTask): boolean {
  return (
    a.title === b.title &&
    a.category === b.category &&
    a.status === b.status &&
    a.createdAt === b.createdAt &&
    a.deletedAt === b.deletedAt
  );
}

/**
 * Merge a server reply into Dexie in one transaction.
 *  - A remote task is taken only if strictly newer than the local copy; ties keep local.
 *  - A dirty flag is cleared only for a row that was sent, is unchanged since it
 *    was sent, was not rejected, and that the server now holds with the same content.
 *  - A rejected row stays dirty; if its stamp is ahead of the server clock it is
 *    re-stamped so the next cycle can be accepted.
 */
export async function applyReply(
  db: TendDB,
  sent: Map<string, string>,
  reply: { tasks: SyncedTask[]; rejected: string[]; serverTime?: string },
  now: Date = new Date(),
) {
  const rejected = new Set(reply.rejected);
  const remote = new Map(reply.tasks.map((t) => [t.id, t]));
  const serverMs = reply.serverTime ? Date.parse(reply.serverTime) : NaN;

  await db.transaction('rw', db.todos, async () => {
    // One bulk read and one bulk write: a lookup per row took about 0.1 ms each on every tick.
    // Reading the whole table is about four times cheaper per row than looking ids up,
    // but count() is slow on a long table, so a short reply skips it.
    const wholeTable = remote.size > 20 && remote.size * 4 > (await db.todos.count());
    const rows = wholeTable ? await db.todos.toArray() : await db.todos.bulkGet([...remote.keys()]);
    const stamps = new Map(rows.map((r) => [r?.id, r?.updatedAt]));
    const newer = [...remote.values()].filter((r) => {
      const stamp = stamps.get(r.id);
      return !stamp || r.updatedAt > stamp;
    });
    if (newer.length > 0) await db.todos.bulkPut(newer.map((r) => ({ ...r, dirty: 0 })));

    for (const [id, sentStamp] of sent) {
      const local = await db.todos.get(id);
      if (!local || !local.dirty || local.updatedAt !== sentStamp) continue; // edited again, or replaced by a newer remote
      if (rejected.has(id)) {
        console.warn('tend sync: the server rejected a to-do; keeping it for the next cycle', id);
        const ahead = Number.isFinite(serverMs) && Date.parse(local.updatedAt) > serverMs;
        if (ahead) {
          const base = new Date(Math.min(now.getTime(), serverMs));
          await db.todos.put({ ...local, updatedAt: nextStamp(remote.get(id)?.updatedAt, base) });
        }
        continue;
      }
      const server = remote.get(id);
      if (!server || server.updatedAt < sentStamp) continue; // not confirmed
      if (sameContent(local, server)) {
        await db.todos.put({ ...local, dirty: 0 });
      } else {
        // Same stamp, different content: the server kept another device's copy on the tie.
        // Re-stamp so the next push settles it instead of the two sides staying apart.
        await db.todos.put({ ...local, updatedAt: nextStamp(server.updatedAt, now) });
      }
    }
  });
}

export async function syncOnce(
  db: TendDB,
  opts: { key: string; fetchFn?: FetchFn; now?: () => Date; cursor?: SyncCursor },
): Promise<SyncOutcome> {
  if (!opts.key) return { status: 'no-key' };
  const now = opts.now ?? (() => new Date());
  const cursor = opts.cursor ?? { since: 0 };
  let pushed = 0;
  const rejectedAll: string[] = [];

  let pushRounds = 0;
  let push = true;

  for (;;) {
    // Rounds that only fetch the next page send nothing.
    const dirty: Todo[] = push ? await db.todos.where('dirty').equals(1).limit(MAX_BATCH).toArray() : [];
    const sent = new Map(dirty.map((r) => [r.id, r.updatedAt]));
    const reply = await call('POST', opts.key, { tasks: dirty.map(strip) }, opts.fetchFn, cursor.since);
    if (reply.kind === 'unauthorized') return { status: 'unauthorized' };
    if (reply.kind === 'offline') return { status: 'offline' };
    if (reply.kind === 'error') return { status: 'error' };

    const data = reply.data as { tasks?: unknown; rejected?: unknown; serverTime?: unknown; rev?: unknown; more?: unknown } | null;
    if (!data || !Array.isArray(data.tasks)) return { status: 'error' };
    const rejected = Array.isArray(data.rejected)
      ? data.rejected.filter((x): x is string => typeof x === 'string')
      : [];
    await applyReply(
      db,
      sent,
      {
        tasks: data.tasks.filter(isTask),
        rejected,
        serverTime: typeof data.serverTime === 'string' ? data.serverTime : undefined,
      },
      now(),
    );
    pushed += dirty.length;
    rejectedAll.push(...rejected);

    // Only once the page is saved. A server without revisions sends the full list and no `rev`.
    const before = cursor.since;
    if (typeof data.rev === 'number') cursor.since = data.rev;

    // Push again only if a full batch left more rows waiting and some were accepted.
    push = dirty.length === MAX_BATCH && rejected.length < dirty.length && ++pushRounds < MAX_ROUNDS;
    if (!push && !(data.more === true && cursor.since > before)) break;
  }
  return { status: 'ok', pushed, rejected: rejectedAll };
}
