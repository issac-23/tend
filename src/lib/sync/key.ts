// The device key lives only in this browser's localStorage. It is never
// exported with backups and never leaves the device except as the Bearer header.

import { notifyLocalChange } from './events';

const KEY = 'tend:drift-sync-key';
const SHARE_KEY = 'tend:share-habits';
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
    else {
      localStorage.removeItem(KEY);
      localStorage.removeItem(SHARE_KEY); // a later key must not start sharing habits by itself
    }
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

/** The Settings switch, off by default and kept in this browser only. */
export function habitsShared(): boolean {
  try {
    return localStorage.getItem(SHARE_KEY) === '1';
  } catch {
    return false;
  }
}

export function setHabitsShared(on: boolean) {
  try {
    if (on) localStorage.setItem(SHARE_KEY, '1');
    else localStorage.removeItem(SHARE_KEY);
  } catch {
    // storage blocked: stays off
  }
  notifyLocalChange();
}

export function maskKey(key: string): string {
  if (!key) return '';
  return key.length <= 8 ? '••••••••' : `••••••••${key.slice(-4)}`;
}
