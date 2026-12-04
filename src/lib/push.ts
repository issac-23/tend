// Server-sent reminders: subscribe this device to Web Push so /api/push-send can reach it
// while tend is closed. Uses the same device key as to-do sync.

export type PushState = 'unsupported' | 'blocked' | 'off' | 'on';
export type PushResult =
  | 'ok'
  | 'unsupported'
  | 'denied'
  | 'no-key'
  | 'wrong-key'
  | 'not-configured' // the server has no VAPID key yet
  | 'offline'
  | 'error';

const PUSH_URL = '/api/push';

export function pushSupported(): boolean {
  return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
}

export function keyToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const pad = '='.repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

export async function getPushState(): Promise<PushState> {
  if (!pushSupported()) return 'unsupported';
  if (Notification.permission === 'denied') return 'blocked';
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    return (await reg?.pushManager.getSubscription()) ? 'on' : 'off';
  } catch {
    return 'off';
  }
}

export interface PushDeps {
  fetchFn: typeof fetch;
  requestPermission: () => Promise<NotificationPermission>;
  getRegistration: () => Promise<ServiceWorkerRegistration>;
}

const realDeps = (): PushDeps => ({
  fetchFn: (...a) => fetch(...a),
  requestPermission: () => Notification.requestPermission(),
  getRegistration: () => navigator.serviceWorker.ready,
});

export async function enablePush(key: string, deps: PushDeps = realDeps()): Promise<PushResult> {
  if (!key) return 'no-key';
  try {
    if ((await deps.requestPermission()) !== 'granted') return 'denied';
    const pub = (await (await deps.fetchFn(PUSH_URL)).json()) as { key?: string | null };
    if (!pub.key) return 'not-configured';
    const reg = await deps.getRegistration();
    const sub =
      (await reg.pushManager.getSubscription()) ??
      (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyToBytes(pub.key) }));
    const res = await deps.fetchFn(PUSH_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ subscription: sub.toJSON() }),
    });
    if (res.status === 401) return 'wrong-key';
    return res.ok ? 'ok' : 'error';
  } catch (e) {
    return e instanceof TypeError ? 'offline' : 'error';
  }
}

export async function disablePush(key: string, deps: PushDeps = realDeps()): Promise<void> {
  try {
    const reg = await deps.getRegistration();
    const sub = await reg.pushManager.getSubscription();
    if (!sub) return;
    const endpoint = sub.endpoint;
    await sub.unsubscribe();
    if (key) {
      await deps
        .fetchFn(PUSH_URL, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ endpoint }),
        })
        .catch(() => {});
    }
  } catch {
    // nothing more to do; the server drops dead subscriptions on its next send
  }
}
