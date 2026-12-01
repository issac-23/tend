// Runs one sync cycle at a time. A request that arrives while a cycle is
// running is folded into a single follow-up run, never a parallel one.

export function createRunner(run: () => Promise<void>) {
  let inFlight: Promise<void> | null = null;
  let again = false;

  function request(): Promise<void> {
    if (inFlight) {
      again = true;
      return inFlight;
    }
    inFlight = (async () => {
      try {
        do {
          again = false;
          try {
            await run();
          } catch (err) {
            console.warn('tend sync: cycle failed', err);
          }
        } while (again);
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  }

  return { request, isRunning: () => inFlight !== null };
}
