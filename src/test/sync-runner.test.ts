import { describe, it, expect } from 'vitest';
import { createRunner } from '../lib/sync/runner';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

describe('sync runner', () => {
  it('never runs two cycles at once, and folds requests made meanwhile into one follow-up', async () => {
    let active = 0;
    let maxActive = 0;
    let runs = 0;
    const gates: ReturnType<typeof deferred>[] = [];
    const runner = createRunner(async () => {
      runs++;
      active++;
      maxActive = Math.max(maxActive, active);
      const g = deferred();
      gates.push(g);
      await g.promise;
      active--;
    });

    const first = runner.request();
    runner.request();
    runner.request();
    runner.request();
    expect(runs).toBe(1);
    expect(runner.isRunning()).toBe(true);

    gates[0].resolve();
    await new Promise((r) => setTimeout(r, 0));
    expect(runs).toBe(2); // one follow-up for the three extra requests
    gates[1].resolve();
    await first;

    expect(maxActive).toBe(1);
    expect(runs).toBe(2);
    expect(runner.isRunning()).toBe(false);
  });

  it('runs again for a later request, and survives a failing cycle', async () => {
    let runs = 0;
    const runner = createRunner(async () => {
      runs++;
      if (runs === 1) throw new Error('boom');
    });
    const orig = console.warn;
    console.warn = () => {};
    await runner.request();
    await runner.request();
    console.warn = orig;
    expect(runs).toBe(2);
  });
});
