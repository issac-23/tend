import type { SyncedTask } from '../db';

// In-memory stand-in for /api/tasks: the same merge rule as api/_lib/merge.ts
// and the same future-stamp rejection as api/_lib/handler.ts.
const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;

export class FakeApi {
  tasks = new Map<string, SyncedTask>();
  posts: SyncedTask[][] = [];
  offline = false;
  /** Revision that last changed each task, as the real store keeps them. */
  revs = new Map<string, number>();
  rev = 0;
  pageSize = 1000;
  /** False plays a server from before revisions: always the full list, no `rev`. */
  hasRevs = true;
  /** The `since` of each POST. */
  sinces: (string | null)[] = [];
  serverNow = () => Date.now();

  fetch: typeof fetch = async (url, init) => {
    if (this.offline) throw new TypeError('network down');
    const method = init?.method ?? 'GET';
    const auth = new Headers(init?.headers).get('Authorization');
    if (auth !== 'Bearer test-key') return new Response('{}', { status: 401 });
    const serverTime = new Date(this.serverNow()).toISOString();
    if (method === 'GET') return Response.json({ tasks: [...this.tasks.values()], serverTime });
    const body = JSON.parse(String(init?.body)) as { tasks: SyncedTask[] };
    this.posts.push(body.tasks);
    const since = new URL(String(url), 'http://localhost').searchParams.get('since');
    this.sinces.push(since);
    const rejected: string[] = [];
    for (const t of body.tasks) {
      if (Date.parse(t.updatedAt) > this.serverNow() + MAX_FUTURE_SKEW_MS) {
        rejected.push(t.id);
        continue;
      }
      this.merge(t);
    }
    if (since === null || !this.hasRevs) return Response.json({ tasks: [...this.tasks.values()], rejected, serverTime });
    const page = [...this.revs]
      .filter(([, rev]) => rev > Number(since))
      .sort((a, b) => a[1] - b[1])
      .slice(0, this.pageSize);
    const ids = new Set([...page.map(([id]) => id), ...body.tasks.map((t) => t.id)]);
    return Response.json({
      tasks: [...ids].flatMap((id) => this.tasks.get(id) ?? []),
      rejected,
      serverTime,
      rev: page.at(-1)?.[1] ?? Number(since),
      more: page.length === this.pageSize,
    });
  };

  /** What drift does: the incoming copy wins only if strictly newer. */
  merge(t: SyncedTask) {
    const stored = this.tasks.get(t.id);
    if (stored && t.updatedAt <= stored.updatedAt) return;
    this.tasks.set(t.id, { ...t });
    this.revs.set(t.id, ++this.rev);
  }
}
