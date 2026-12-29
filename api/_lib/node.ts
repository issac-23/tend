import type { IncomingMessage, ServerResponse } from 'node:http'
import { MAX_BODY_BYTES } from './config.js'
import { handleTasks, type ApiRequest, type ApiResponse, type HandlerDeps } from './handler.js'
import { handleHabits, type HabitsHandlerDeps } from './habits-handler.js'
import { handleMcp, handleOauth, type McpDeps } from './mcp-handler.js'
import { handlePush, handlePushSend, type PushDeps } from './push-handler.js'
import { handleWeekly, type WeeklyHandlerDeps } from './weekly-handler.js'

/** Reads the body up to MAX_BODY_BYTES; resolves null when it is larger. */
function readBody(req: IncomingMessage): Promise<string | null> {
  const declared = Number(req.headers['content-length'])
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return Promise.resolve(null)

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    const onData = (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        req.off('data', onData)
        req.pause()
        resolve(null)
        return
      }
      chunks.push(chunk)
    }
    req.on('data', onData)
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/** Shared Vercel Node (req, res) adapter. Methods in bodyMethods have their body read, capped at MAX_BODY_BYTES. */
function adapt(handle: (req: ApiRequest) => Promise<ApiResponse>, bodyMethods: string[]) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    let body: string | undefined
    if (bodyMethods.includes(req.method ?? '')) {
      const read = await readBody(req).catch(() => null)
      if (read === null) {
        res.writeHead(413, { 'Content-Type': 'application/json', Connection: 'close' })
        res.end(JSON.stringify({ error: 'payload_too_large' }))
        return
      }
      body = read
    }
    const out = await handle({ method: req.method ?? 'GET', headers: req.headers, body, url: req.url })
    res.writeHead(out.status, out.headers)
    res.end(out.body)
  }
}

/** Adapts handleTasks to a Vercel Node function (req, res). */
export function toNodeHandler(deps: HandlerDeps) {
  return adapt((r) => handleTasks(r, deps), ['POST'])
}

/** Adapts handleWeekly to a Vercel Node function (req, res). */
export function toWeeklyNodeHandler(deps: WeeklyHandlerDeps) {
  return adapt((r) => handleWeekly(r, deps), ['PUT'])
}

/** Adapts handleHabits to a Vercel Node function (req, res). */
export function toHabitsNodeHandler(deps: HabitsHandlerDeps) {
  return adapt((r) => handleHabits(r, deps), ['POST'])
}

/** Adapts handleMcp to a Vercel Node function (req, res). */
export function toMcpNodeHandler(deps: McpDeps) {
  return adapt((r) => handleMcp(r, deps), ['POST'])
}

/** Adapts handleOauth to a Vercel Node function (req, res). Register and token bodies are read too. */
export function toOauthNodeHandler(deps: McpDeps) {
  return adapt((r) => handleOauth(r, deps), ['POST'])
}

/** Adapts handlePush to a Vercel Node function (req, res). */
export function toPushNodeHandler(deps: PushDeps) {
  return adapt((r) => handlePush(r, deps), ['POST', 'DELETE'])
}

/** Adapts handlePushSend to a Vercel Node function (req, res). */
export function toPushSendNodeHandler(deps: PushDeps) {
  return adapt((r) => handlePushSend(r, deps), ['POST'])
}
