import type { VercelRequest, VercelResponse } from '@vercel/node';
import { hgetall, isTask, originOf, redis, redisKV, TASKS_KEY, type Task } from './_lib/common';
import { handleRpc, type TaskStore } from './_lib/mcp';
import { verifyAccess } from './_lib/oauth';

/** Remote MCP connector for claude.ai. Requires an OAuth access token (see api/oauth). */
const store: TaskStore = {
  async all() {
    const out: Task[] = [];
    for (const s of Object.values(await hgetall(TASKS_KEY))) {
      try {
        const t = JSON.parse(s);
        if (isTask(t)) out.push(t);
      } catch { /* skip */ }
    }
    return out;
  },
  async put(t) {
    await redis(['HSET', TASKS_KEY, t.id, JSON.stringify(t)]);
  },
};

export default async function handler(req: VercelRequest, res: VercelResponse) {
  try {
    const token = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
    if (!(await verifyAccess(redisKV, token))) {
      res.setHeader('WWW-Authenticate', `Bearer resource_metadata="${originOf(req)}/.well-known/oauth-protected-resource"`);
      return res.status(401).json({ error: 'unauthorized' });
    }
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return res.status(405).json({ error: 'POST only' });
    }
    const body: unknown = req.body;
    const batch = Array.isArray(body) ? body : [body];
    const replies = [];
    for (const m of batch) {
      if (typeof m !== 'object' || m === null) continue;
      const r = await handleRpc(m as never, store);
      if (r) replies.push(r);
    }
    if (replies.length === 0) return res.status(202).end();
    return res.status(200).json(Array.isArray(body) ? replies : replies[0]);
  } catch (e) {
    return res.status(500).json({ error: (e as Error).message });
  }
}
