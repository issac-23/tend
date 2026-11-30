// The device key lives only in this browser's localStorage. It is never
// exported with backups and never leaves the device except as the Bearer header.

const KEY = 'tend:drift-sync-key';
const listeners = new Set<() => void>();

export function getSyncKey(): string {
  try {
    return localStorage.getItem(KEY) ?? '';
  } catch {
    return '';
  }
}

export function setSyncKey(key: string) {
  try {
    const trimmed = key.trim();
    if (trimmed) localStorage.setItem(KEY, trimmed);
    else localStorage.removeItem(KEY);
  } catch {
    // storage blocked: nothing to do
  }
  listeners.forEach((l) => l());
}

export function clearSyncKey() {
  setSyncKey('');
}

export function onSyncKeyChange(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function maskKey(key: string): string {
  if (!key) return '';
  return key.length <= 8 ? '••••••••' : `••••••••${key.slice(-4)}`;
}
