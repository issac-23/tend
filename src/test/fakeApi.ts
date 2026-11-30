import type { SyncedTask } from '../db';

// In-memory stand-in for /api/tasks: the same merge rule as api/_lib/merge.ts
// and the same future-stamp rejection as api/_lib/handler.ts.
const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;

export class FakeApi {
  tasks = new Map<string, SyncedTask>();
  posts: SyncedTask[][] = [];
  offline = false;
  serverNow = () => Date.now();

  fetch: typeof fetch = async (_url, init) => {
    if (this.offline) throw new TypeError('network down');
    const method = init?.method ?? 'GET';
    const auth = new Headers(init?.headers).get('Authorization');
    if (auth !== 'Bearer test-key') return new Response('{}', { status: 401 });
    const serverTime = new Date(this.serverNow()).toISOString();
    if (method === 'GET') return Response.json({ tasks: [...this.tasks.values()], serverTime });
    const body = JSON.parse(String(init?.body)) as { tasks: SyncedTask[] };
    this.posts.push(body.tasks);
    const rejected: string[] = [];
    for (const t of body.tasks) {
      if (Date.parse(t.updatedAt) > this.serverNow() + MAX_FUTURE_SKEW_MS) {
        rejected.push(t.id);
        continue;
      }
      this.merge(t);
    }
    return Response.json({ tasks: [...this.tasks.values()], rejected, serverTime });
  };

  /** What drift does: the incoming copy wins only if strictly newer. */
  merge(t: SyncedTask) {
    const stored = this.tasks.get(t.id);
    if (!stored || t.updatedAt > stored.updatedAt) this.tasks.set(t.id, { ...t });
  }
}
