import { describe, expect, it } from 'vitest';
import { handleRpc, type TaskStore } from '../../api/_lib/mcp';
import type { Task } from '../../api/_lib/common';

function memStore(): TaskStore & { rows: Map<string, Task> } {
  const rows = new Map<string, Task>();
  return { rows, all: async () => [...rows.values()], put: async (t) => void rows.set(t.id, t) };
}
const call = (store: TaskStore, name: string, args: object) =>
  handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, store) as Promise<{
    result: { content: { text: string }[]; isError?: boolean };
  }>;

describe('tend MCP tools', () => {
  it('handshake and tool list', async () => {
    const s = memStore();
    const init = (await handleRpc({ id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18' } }, s)) as { result: { protocolVersion: string } };
    expect(init.result.protocolVersion).toBe('2025-06-18');
    expect(await handleRpc({ method: 'notifications/initialized' }, s)).toBeNull();
    const list = (await handleRpc({ id: 2, method: 'tools/list' }, s)) as { result: { tools: { name: string }[] } };
    expect(list.result.tools.map((t) => t.name)).toEqual(['add_task', 'list_tasks', 'set_task_status']);
  });

  it('adds two life tasks, lists them, completes one', async () => {
    const s = memStore();
    await call(s, 'add_task', { title: '  putting milk ' });
    await call(s, 'add_task', { title: 'cleaning up gift', category: 'life' });
    const listed = (await call(s, 'list_tasks', { category: 'life' })).result.content[0].text.split('\n');
    expect(listed).toHaveLength(2);
    expect(listed[0]).toMatch(/\| life \| todo \| putting milk$/);
    const id = listed[0].split(' | ')[0];
    await call(s, 'set_task_status', { id, status: 'completed' });
    expect((await call(s, 'list_tasks', {})).result.content[0].text.split('\n')).toHaveLength(1);
    expect(s.rows.get(id)?.status).toBe('completed');
  });

  it('rejects bad input without writing', async () => {
    const s = memStore();
    for (const args of [{ title: '' }, { title: 'x', category: 'nope' }, { title: 'x'.repeat(501) }]) {
      expect((await call(s, 'add_task', args)).result.isError).toBe(true);
    }
    expect((await call(s, 'set_task_status', { id: 'missing', status: 'completed' })).result.isError).toBe(true);
    expect(s.rows.size).toBe(0);
  });

  it('unknown method is a JSON-RPC error', async () => {
    const r = (await handleRpc({ id: 3, method: 'nope' }, memStore())) as { error: { code: number } };
    expect(r.error.code).toBe(-32601);
  });
});
