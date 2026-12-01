import { describe, expect, it, vi } from 'vitest';
import { disablePush, enablePush, keyToBytes, type PushDeps } from '../lib/push';

function makeDeps(over: {
  permission?: NotificationPermission;
  publicKey?: string | null;
  postStatus?: number;
  existing?: boolean;
  throwFetch?: Error;
} = {}) {
  const subscribe = vi.fn(async () => ({ toJSON: () => ({ endpoint: 'https://push.example/1', keys: { p256dh: 'p', auth: 'a' } }) }));
  const unsubscribe = vi.fn(async () => true);
  const existing = over.existing ? { endpoint: 'https://push.example/1', unsubscribe, toJSON: () => ({ endpoint: 'https://push.example/1', keys: {} }) } : null;
  const calls: { url: string; init?: RequestInit }[] = [];
  const deps: PushDeps = {
    requestPermission: async () => over.permission ?? 'granted',
    getRegistration: async () => ({ pushManager: { getSubscription: async () => existing, subscribe } }) as unknown as ServiceWorkerRegistration,
    fetchFn: (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (over.throwFetch) throw over.throwFetch;
      if (!init?.method || init.method === 'GET') return Response.json({ key: over.publicKey === undefined ? 'AQAB' : over.publicKey });
      return new Response('{}', { status: over.postStatus ?? 200 });
    }) as typeof fetch,
  };
  return { deps, subscribe, unsubscribe, calls };
}

describe('enablePush', () => {
  it('subscribes and registers with the device key', async () => {
    const { deps, subscribe, calls } = makeDeps();
    expect(await enablePush('k', deps)).toBe('ok');
    expect(subscribe).toHaveBeenCalledOnce();
    const post = calls.find((c) => c.init?.method === 'POST');
    expect((post?.init?.headers as Record<string, string>).Authorization).toBe('Bearer k');
    expect(JSON.parse(post?.init?.body as string).subscription.endpoint).toBe('https://push.example/1');
  });
  it('reuses an existing subscription', async () => {
    const { deps, subscribe } = makeDeps({ existing: true });
    expect(await enablePush('k', deps)).toBe('ok');
    expect(subscribe).not.toHaveBeenCalled();
  });
  it('reports each failure', async () => {
    expect(await enablePush('', makeDeps().deps)).toBe('no-key');
    expect(await enablePush('k', makeDeps({ permission: 'denied' }).deps)).toBe('denied');
    expect(await enablePush('k', makeDeps({ publicKey: null }).deps)).toBe('not-configured');
    expect(await enablePush('k', makeDeps({ postStatus: 401 }).deps)).toBe('wrong-key');
    expect(await enablePush('k', makeDeps({ postStatus: 500 }).deps)).toBe('error');
    expect(await enablePush('k', makeDeps({ throwFetch: new TypeError('Failed to fetch') }).deps)).toBe('offline');
  });
});

describe('disablePush', () => {
  it('unsubscribes and tells the server', async () => {
    const { deps, unsubscribe, calls } = makeDeps({ existing: true });
    await disablePush('k', deps);
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(calls[0].init?.method).toBe('DELETE');
  });
  it('does nothing when there is no subscription', async () => {
    const { deps, calls } = makeDeps();
    await disablePush('k', deps);
    expect(calls).toHaveLength(0);
  });
});

describe('keyToBytes', () => {
  it('decodes url-safe base64', () => {
    expect([...keyToBytes('AQAB')]).toEqual([1, 0, 1]);
    expect([...keyToBytes('_-8')]).toEqual([255, 239]);
  });
});
