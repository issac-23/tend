// Minimal stateless MCP (JSON-RPC 2.0 over HTTP, no SSE) exposing the task list as tools.
// Same tools as drift's local connector: add_task, list_tasks, set_task_status. No delete.
import { randomUUID } from 'node:crypto'
import { MAX_TITLE_LENGTH } from './config.js'
import { CATEGORIES, STATUSES, taskSchema, type Task } from './schema.js'
import type { TaskStore } from './store.js'

type Json = Record<string, unknown>
export interface RpcMessage {
  id?: string | number | null
  method?: string
  params?: Json
}

const TOOLS = [
  {
    name: 'add_task',
    description: 'Add a task to the to-do list. It syncs to the drift desktop app and the tend phone app.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'What needs doing' },
        category: { type: 'string', enum: CATEGORIES, description: 'Defaults to life' },
        status: { type: 'string', enum: STATUSES, description: 'Defaults to todo' },
      },
      required: ['title'],
    },
  },
  {
    name: 'list_tasks',
    description: 'List tasks, oldest first. Open tasks (todo, pending) unless a status is given.',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: STATUSES },
        category: { type: 'string', enum: CATEGORIES },
      },
    },
  },
  {
    name: 'set_task_status',
    description: "Change a task's status, e.g. mark it completed. Use list_tasks to find the id.",
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, status: { type: 'string', enum: STATUSES } },
      required: ['id', 'status'],
    },
  },
]

const text = (s: string, isError = false) => ({
  content: [{ type: 'text', text: s }],
  ...(isError ? { isError: true } : {}),
})
const line = (t: Task) => `${t.id} | ${t.category} | ${t.status} | ${t.title}`
const oneOf = <T extends readonly string[]>(list: T, v: unknown): v is T[number] =>
  typeof v === 'string' && (list as readonly string[]).includes(v)

async function callTool(name: string, args: Json, store: TaskStore, now: () => number) {
  if (name === 'add_task') {
    const title = typeof args.title === 'string' ? args.title.trim() : ''
    if (!title) return text('title must be a non-empty string', true)
    if (title.length > MAX_TITLE_LENGTH) return text(`title must be at most ${MAX_TITLE_LENGTH} characters`, true)
    const category = args.category ?? 'life'
    const status = args.status ?? 'todo'
    if (!oneOf(CATEGORIES, category)) return text(`category must be one of ${CATEGORIES.join(', ')}`, true)
    if (!oneOf(STATUSES, status)) return text(`status must be one of ${STATUSES.join(', ')}`, true)
    const stamp = new Date(now()).toISOString()
    const parsed = taskSchema.safeParse({
      id: randomUUID(),
      title,
      category,
      status,
      createdAt: stamp,
      updatedAt: stamp,
      deletedAt: null,
    })
    if (!parsed.success) return text('could not build a valid task', true)
    await store.merge([parsed.data])
    return text(`Added: ${line(parsed.data)}`)
  }

  if (name === 'list_tasks') {
    if (args.status !== undefined && !oneOf(STATUSES, args.status)) {
      return text(`status must be one of ${STATUSES.join(', ')}`, true)
    }
    if (args.category !== undefined && !oneOf(CATEGORIES, args.category)) {
      return text(`category must be one of ${CATEGORIES.join(', ')}`, true)
    }
    const tasks = (await store.getAll())
      .filter((t) => t.deletedAt === null)
      .filter((t) => (args.status ? t.status === args.status : t.status === 'todo' || t.status === 'pending'))
      .filter((t) => !args.category || t.category === args.category)
    return text(tasks.length ? tasks.map(line).join('\n') : 'No matching tasks.')
  }

  if (name === 'set_task_status') {
    if (typeof args.id !== 'string') return text('id must be a string', true)
    if (!oneOf(STATUSES, args.status)) return text(`status must be one of ${STATUSES.join(', ')}`, true)
    const id = args.id.toLowerCase()
    const task = (await store.getAll()).find((t) => t.id === id && t.deletedAt === null)
    if (!task) return text('No task with that id.', true)
    // Must be strictly newer than the stored copy or the merge keeps the old one.
    const updatedAt = new Date(Math.max(now(), Date.parse(task.updatedAt) + 1)).toISOString()
    const merged = await store.merge([{ ...task, status: args.status, updatedAt }])
    const final = merged.find((t) => t.id === id)
    if (final && final.status !== args.status) return text(`A newer change won: ${line(final)}`, true)
    return text(`Updated: ${final ? line(final) : id}`)
  }

  return text(`Unknown tool: ${name}`, true)
}

/** Returns the JSON-RPC response, or null when the message needs none (a notification). */
export async function handleRpc(msg: RpcMessage, store: TaskStore, now: () => number): Promise<Json | null> {
  if (msg.id === undefined) return null // notifications/initialized and friends
  const id = msg.id
  const ok = (result: unknown) => ({ jsonrpc: '2.0', id, result })
  const err = (code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } })

  switch (msg.method) {
    case 'initialize': {
      const wanted = typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : '2025-03-26'
      return ok({
        protocolVersion: wanted,
        capabilities: { tools: {} },
        serverInfo: { name: 'tend-tasks', version: '1.0.0' },
      })
    }
    case 'ping':
      return ok({})
    case 'tools/list':
      return ok({ tools: TOOLS })
    case 'tools/call': {
      const name = msg.params?.name
      const args = (msg.params?.arguments ?? {}) as Json
      if (typeof name !== 'string') return err(-32602, 'tool name required')
      try {
        return ok(await callTool(name, args, store, now))
      } catch {
        return ok(text('Storage error. Try again.', true))
      }
    }
    default:
      return err(-32601, `Method not found: ${msg.method}`)
  }
}
