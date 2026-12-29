import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { handleHabits } from '../../api/_lib/habits-handler';
import { MemoryHabitStore } from '../../api/_lib/habits-store';
import { db } from '../db';
import HabitSheet from '../components/HabitSheet';
import Settings from '../pages/Settings';
import { adjustEntry, undoTap } from '../lib/entries';
import { syncHabits } from '../lib/sync/habits';
import { habitsShared, setHabitsShared, setSyncKey } from '../lib/sync/key';
import { setStatus } from '../lib/sync/status';

const now = '2026-05-13T12:00:00.000Z';
const date = '2026-05-13';
let root: Root;
let host: HTMLElement;

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('confirm', () => true);
  localStorage.clear();
  await db.delete();
  await db.open();
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  setStatus({ habits: null });
});

const render = (el: ReactElement) => act(async () => root.render(el));
const button = (text: string) => [...host.querySelectorAll('button')].find((b) => b.textContent === text)!;
const typeNote = (text: string) =>
  act(async () => {
    const area = host.querySelector('textarea')!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, text);
    area.dispatchEvent(new Event('input', { bubbles: true }));
  });
const click = (b: HTMLElement) => act(async () => b.click());

describe('the day sheet while sync changes the entry behind it', () => {
  const open = async (value?: number) => {
    const id = await db.habits.add({ name: 'water', emoji: '', target: 8, unit: '', order: 0, createdAt: now });
    if (value) await db.entries.add({ habitId: id, date, value, createdAt: now });
    const onClose = vi.fn();
    await render(<HabitSheet habit={(await db.habits.get(id))!} date={date} onClose={onClose} />);
    await vi.waitFor(() => expect(host.querySelector('.text-3xl')!.textContent).toBe(`${value ?? 0} / 8`));
    const save = async () => {
      await click(button('Save'));
      await vi.waitFor(() => expect(onClose).toHaveBeenCalled());
      return (await db.entries.toArray()).map((e) => e.value);
    };
    return { id, save };
  };

  it('saves into an entry that appeared meanwhile, and leaves its value when it was not touched here', async () => {
    const { id, save } = await open();
    await db.entries.add({ habitId: id, date, value: 3, createdAt: now });
    expect(await save()).toEqual([3]);
    expect(await db.taps.count()).toBe(0);
  });

  it('saves a changed value even if the entry was removed meanwhile', async () => {
    const { save } = await open(2);
    await db.entries.clear();
    await click(button('+'));
    expect(await save()).toEqual([3]);
  });

  it('adds a change made here to a value that changed meanwhile, up to the target', async () => {
    const { save } = await open(2);
    await db.entries.toCollection().modify({ value: 5 });
    await click(button('+'));
    expect(await save()).toEqual([6]);
    expect(await db.taps.toArray()).toMatchObject([{ delta: 1, value: 6 }]);
  });

  it.each([
    ['+', 7, [8]],
    ['−', 0, [0]],
  ])('%s on top of an outside change stays between 0 and the target', async (sign, outside, expected) => {
    const { save } = await open(5);
    await db.entries.toCollection().modify({ value: outside });
    await click(button(sign));
    await click(button(sign));
    expect(await save()).toEqual(expected);
  });

  it('a double tap on Save counts the change once', async () => {
    const { save } = await open(2);
    await click(button('+'));
    await act(async () => {
      button('Save').click();
      button('Save').click();
    });
    expect(await save()).toEqual([3]);
    expect(await db.taps.count()).toBe(1);
  });

  it('can save again after a save that failed, and after the sheet was opened again', async () => {
    const { id, save } = await open(2);
    await click(button('+'));
    const failed = vi.spyOn(db, 'transaction').mockRejectedValueOnce(new Error('full'));
    const unhandled = vi.fn();
    process.once('unhandledRejection', unhandled);
    await click(button('Save'));
    await vi.waitFor(() => expect(unhandled).toHaveBeenCalled());
    failed.mockRestore();
    expect(await save()).toEqual([3]);

    await render(<HabitSheet habit={null} date={date} onClose={() => {}} />);
    await render(<HabitSheet habit={(await db.habits.get(id))!} date={date} onClose={() => {}} />);
    await vi.waitFor(() => expect(host.querySelector('.text-3xl')!.textContent).toBe('3 / 8'));
    await click(button('+'));
    await click(button('Save'));
    await vi.waitFor(async () => expect((await db.entries.toArray())[0].value).toBe(4));
  });

  it('uses a target that was raised while the sheet was open', async () => {
    const { id, save } = await open(7);
    await db.habits.update(id, { target: 12 });
    await db.entries.toCollection().modify({ value: 9 });
    await click(button('+'));
    expect(await save()).toEqual([10]);
  });

  it('saves exactly the number shown, also above the target, when nothing changed meanwhile', async () => {
    const { save } = await open(8);
    await click(button('+'));
    await click(button('+'));
    expect(await save()).toEqual([10]);
  });

  it('saving only a note does not make the value look newer', async () => {
    const { id, save } = await open(2);
    await db.entries.toCollection().modify({ updatedAt: now });
    await typeNote('late');
    expect(await save()).toEqual([2]);
    expect((await db.entries.toArray())[0]).toMatchObject({ note: 'late', updatedAt: now });

    await db.entries.clear();
    await render(<></>);
    await render(<HabitSheet habit={(await db.habits.get(id))!} date={date} onClose={() => {}} />);
    await typeNote('only a note');
    await click(button('Save'));
    await vi.waitFor(async () => expect(await db.entries.count()).toBe(1));
    const [entry] = await db.entries.toArray();
    expect(entry).toMatchObject({ value: 0, note: 'only a note' });
    expect(entry.updatedAt).toBeUndefined();
  });

  describe('clearing', () => {
    const at = (minutes: number) => vi.setSystemTime(Date.parse(now) + minutes * 60_000);
    let server: MemoryHabitStore;
    const api = (method: string, body?: string) =>
      handleHabits(
        { method, headers: { authorization: 'Bearer k' }, body },
        { env: { DRIFT_SYNC_KEYS: 'k' }, getStore: () => server, now: () => Date.now() },
      );
    const fetchFn = (async (_url: string, init: RequestInit) => new Response((await api(init.method!, init.body as string)).body)) as unknown as typeof fetch;
    const sync = async () => expect(await syncHabits(db, { key: 'k', fetchFn })).toBe('ok');
    const laptop = async (id: number, value: number) => {
      const key = (await db.habits.get(id))!.syncKey;
      await api('POST', JSON.stringify({ days: [{ key, date, value, updatedAt: new Date().toISOString() }] }));
    };
    const clear = async () => {
      await click(host.querySelector<HTMLElement>('[aria-label="Clear entry"]')!);
      await vi.waitFor(async () => expect(await db.entries.count()).toBe(0));
    };
    /** Saves a note on the day without a value, opens the sheet again and clears it. */
    const noteThenClear = async (id: number, save: () => Promise<number[]>) => {
      await typeNote('nothing today');
      expect(await save()).toEqual([0]);
      await render(<></>);
      await render(<HabitSheet habit={(await db.habits.get(id))!} date={date} onClose={() => {}} />);
      await vi.waitFor(() => expect(host.querySelector('textarea')!.value).toBe('nothing today'));
      await clear();
    };

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      at(0);
      server = new MemoryHabitStore();
      setSyncKey('k');
      setHabitsShared(true);
    });

    it('a day keeps its time, so a later laptop tick wins over it', async () => {
      const { id } = await open(2);
      await sync();
      at(10);
      await clear();
      at(15);
      await laptop(id, 5);
      at(20);
      await sync();
      expect((await db.entries.toArray()).map((e) => e.value)).toEqual([5]);
    });

    it('a note keeps the time of an untick before it, so an older laptop tick stays out', async () => {
      const { id, save } = await open();
      await sync();
      at(5);
      await laptop(id, 1);
      const habit = (await db.habits.get(id))!;
      at(10);
      await adjustEntry(db, habit, date, 1);
      at(11);
      await adjustEntry(db, habit, date, -1);
      at(12);
      await noteThenClear(id, save);
      at(20);
      await sync();
      expect(await db.entries.count()).toBe(0);
      expect(JSON.parse((await api('GET')).body).days).toMatchObject([{ value: 0 }]);
    });

    it('a note does not replace the later time of an undo', async () => {
      const { id, save } = await open();
      await sync();
      const habit = (await db.habits.get(id))!;
      at(8);
      await adjustEntry(db, habit, date, 1);
      at(9);
      await adjustEntry(db, habit, date, -1);
      at(10);
      await laptop(id, 1);
      at(11);
      await adjustEntry(db, habit, date, 1);
      at(12);
      await undoTap(db, (await db.taps.toArray()).at(-1)!.id!);
      at(13);
      await noteThenClear(id, save);
      at(20);
      await sync();
      expect(await db.entries.count()).toBe(0);
    });
  });
});

describe('the Settings switch', () => {
  it('needs a key, starts off, and is remembered', async () => {
    await render(<Settings />);
    expect(host.textContent).not.toContain('Share habits with my laptop');
    await render(<></>);

    setSyncKey('k');
    await render(<Settings />);
    const toggle = () => host.querySelector<HTMLButtonElement>('[aria-labelledby="share-habits"]')!;
    expect(toggle().getAttribute('aria-pressed')).toBe('false');
    expect(habitsShared()).toBe(false);
    await click(toggle());
    expect(toggle().getAttribute('aria-pressed')).toBe('true');
    expect(habitsShared()).toBe(true);
    await click(toggle());
    expect(habitsShared()).toBe(false);
  });

  it('turns off with the key', async () => {
    setSyncKey('k');
    setHabitsShared(true);
    await render(<Settings />);
    await click(host.querySelector<HTMLElement>('[aria-label="Remove sync key"]')!);
    expect(habitsShared()).toBe(false);
  });

  it.each([[true], [false]])('the import question mentions days coming back only when sharing is on (%s)', async (on) => {
    setSyncKey('k');
    setHabitsShared(on);
    const asked: string[] = [];
    vi.stubGlobal('confirm', (m: string) => (asked.push(m), false));
    await render(<Settings />);
    const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, 'files', { value: [new File(['{"habits":[],"entries":[]}'], 'b.json')], configurable: true });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
      await vi.waitFor(() => expect(asked).toHaveLength(1));
    });
    expect(asked[0]).toContain('Replace current data with 0 habits and 0 entries?');
    expect(asked[0].includes('come back from the server')).toBe(on);
  });

  it('offers to replace a list it does not know, and does so only when asked', async () => {
    setSyncKey('k');
    setHabitsShared(true);
    await db.habits.add({ name: 'starter', emoji: '', target: 1, unit: '', order: 0, createdAt: now });
    setStatus({ habits: 'other-list' as never });
    await render(<Settings />);
    expect(host.textContent).toContain('The server already has a habit list');
    expect(host.textContent).toContain('turn sharing off on any other phone or browser');
    expect(host.textContent).not.toContain("Another device's");
    expect((await db.habits.toArray())[0].syncKey).toBeUndefined();
    await click(button("Use this phone's habits instead"));
    await vi.waitFor(async () => expect((await db.habits.toArray())[0].syncKey).toBeTruthy());
    expect(host.textContent).not.toContain('The server already has');
  });
});
