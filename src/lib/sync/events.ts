// Tells the sync that a local change was saved. Kept apart from the sync
// module so todos.ts doesn't depend on it.

const listeners = new Set<() => void>();

export function notifyLocalChange() {
  listeners.forEach((l) => l());
}

export function onLocalChange(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
