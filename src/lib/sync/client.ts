import { REQUEST_TIMEOUT_MS, SYNC_URL } from './config';

export type FetchFn = typeof fetch;

export type Reply =
  | { kind: 'ok'; data: unknown }
  | { kind: 'unauthorized' }
  | { kind: 'offline' } // network failure or timeout
  | { kind: 'error'; status: number };

/** One request to a sync API endpoint with a timeout. Never throws. */
export async function request(
  url: string,
  method: 'GET' | 'POST' | 'PUT',
  key: string,
  body?: unknown,
  fetchFn: FetchFn = (...a) => fetch(...a),
): Promise<Reply> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetchFn(url, {
      method,
      headers: {
        Authorization: `Bearer ${key}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: 'no-store',
      signal: ctrl.signal,
    });
    if (res.status === 401) return { kind: 'unauthorized' };
    if (!res.ok) return { kind: 'error', status: res.status };
    try {
      return { kind: 'ok', data: await res.json() };
    } catch {
      return { kind: 'error', status: res.status };
    }
  } catch {
    return { kind: 'offline' };
  } finally {
    clearTimeout(timer);
  }
}

/** One request to the to-do endpoint (/api/tasks). `since` asks for only what changed after that revision. */
export function call(
  method: 'GET' | 'POST',
  key: string,
  body?: unknown,
  fetchFn?: FetchFn,
  since?: number,
): Promise<Reply> {
  return request(since === undefined ? SYNC_URL : `${SYNC_URL}?since=${since}`, method, key, body, fetchFn);
}

export type KeyTest = 'ok' | 'wrong-key' | 'offline' | 'error';

/** Settings "Test" button: a plain GET with the given key. */
export async function testKey(key: string, fetchFn?: FetchFn): Promise<KeyTest> {
  const r = await call('GET', key, undefined, fetchFn);
  if (r.kind === 'ok') return 'ok';
  if (r.kind === 'unauthorized') return 'wrong-key';
  return r.kind === 'offline' ? 'offline' : 'error';
}
