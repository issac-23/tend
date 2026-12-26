// @vitest-environment node
import { createServer, request, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MAX_BODY_BYTES } from './config.js'
import { toNodeHandler } from './node.js'
import { KEY_A, makeDeps, makeTask } from './helpers.test-util.js'

let server: Server
let base: string

beforeAll(async () => {
  server = createServer(toNodeHandler(makeDeps()))
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => new Promise<void>((r) => server.close(() => r())))

const auth = { Authorization: `Bearer ${KEY_A}` }

describe('node adapter', () => {
  it('round-trips a POST then GET over real HTTP', async () => {
    const t = makeTask()
    const post = await fetch(base, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ tasks: [t] }),
    })
    expect(post.status).toBe(200)
    expect(post.headers.get('access-control-allow-origin')).toBeNull()
    const get = await fetch(base, { headers: auth })
    expect(((await get.json()) as { tasks: unknown }).tasks).toEqual([t])
  })

  it('returns 401 without a key', async () => {
    expect((await fetch(base)).status).toBe(401)
  })

  it('returns 413 for an oversized body', async () => {
    // Declare an oversized Content-Length but send no body. Sending the megabyte with fetch races the
    // server's early 413 + close: the unread bytes make the OS reset the socket, and the client can
    // see ECONNRESET before it reads the response.
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(
        base,
        { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json', 'Content-Length': MAX_BODY_BYTES + 10 } },
        (res) => {
          res.resume()
          resolve(res.statusCode ?? 0)
          req.destroy()
        },
      )
      req.on('error', reject)
      req.flushHeaders()
    })
    expect(status).toBe(413)
  })
})
