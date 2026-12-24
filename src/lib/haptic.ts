// Tiny vibrate on user actions. Android Chrome / Firefox support
// navigator.vibrate; iOS Safari does not. Silently no-ops elsewhere.
//
// Must be called synchronously from a user-gesture event handler — browsers
// will ignore navigator.vibrate calls that come from inside async work.

function vibrate(pattern: number | number[]) {
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      navigator.vibrate(pattern);
    }
  } catch {
    // ignore
  }
}

export const tap = (ms = 35) => vibrate(ms);
export const success = () => vibrate([15, 60, 30]);
export const undo = () => vibrate([20, 40, 20]);
