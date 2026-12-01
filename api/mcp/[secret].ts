import { timingSafeEqual } from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { hgetall, isTask, redis, TASKS_KEY, type Task } from '../_lib/common';
import { handleRpc, type TaskStore } from '../_lib/mcp';

/**
 * Remote MCP connector for claude.ai (works from the phone app). The secret in the URL is the
 * credential: set DRIFT_MCP_SECRET and add https://<tend>/api/mcp/<secret> as a custom connector.
 */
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

function secretMatches(got: unknown): boolean {
  const want = process.env.DRIFT_MCP_SECRET;
  if (!want || want.length < 24 || typeof got !== 'string') return false;
  const a = Buffer.from(got);
  const b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (!secretMatches(req.query.secret)) return res.status(404).json({ error: 'not found' });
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
}
