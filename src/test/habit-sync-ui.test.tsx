import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { handleHabits } from '../../api/_lib/habits-handler';
import { MemoryHabitStore } from '../../api/_lib/habits-store';
import { db } from '../db';
import HabitSheet from '../components/HabitSheet';
import Settings from '../pages/Settings';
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

  it('clearing a day keeps its time, so a later laptop tick wins over it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const at = (minutes: number) => vi.setSystemTime(Date.parse(now) + minutes * 60_000);
    at(0);
    const store = new MemoryHabitStore();
    const api = (method: string, body?: string) =>
      handleHabits(
        { method, headers: { authorization: 'Bearer k' }, body },
        { env: { DRIFT_SYNC_KEYS: 'k' }, getStore: () => store, now: () => Date.now() },
      );
    const fetchFn = (async (_url: string, init: RequestInit) => new Response((await api(init.method!, init.body as string)).body)) as unknown as typeof fetch;
    setSyncKey('k');
    setHabitsShared(true);
    const { id } = await open(2);
    expect(await syncHabits(db, { key: 'k', fetchFn })).toBe('ok');

    at(10);
    await click(host.querySelector<HTMLElement>('[aria-label="Clear entry"]')!);
    await vi.waitFor(async () => expect(await db.entries.count()).toBe(0));
    at(15);
    const key = (await db.habits.get(id))!.syncKey;
    await api('POST', JSON.stringify({ days: [{ key, date, value: 5, updatedAt: new Date().toISOString() }] }));
    at(20);
    expect(await syncHabits(db, { key: 'k', fetchFn })).toBe('ok');
    expect((await db.entries.toArray()).map((e) => e.value)).toEqual([5]);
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
