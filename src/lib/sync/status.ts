import { useSyncExternalStore } from 'react';
import type { SyncOutcome } from './sync';

export type SyncStatus = {
  syncing: boolean;
  lastSyncAt: number | null; // ms, last successful cycle
  last: SyncOutcome['status'] | null;
};

let state: SyncStatus = { syncing: false, lastSyncAt: null, last: null };
const listeners = new Set<() => void>();

export function setStatus(patch: Partial<SyncStatus>) {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
}

export function getStatus() {
  return state;
}

export function useSyncStatus(): SyncStatus {
  return useSyncExternalStore((fn) => {
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  }, getStatus);
}
