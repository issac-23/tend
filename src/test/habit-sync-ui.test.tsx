import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { db } from '../db';
import HabitSheet from '../components/HabitSheet';
import Settings from '../pages/Settings';
import { habitsShared } from '../lib/sync/habits';
import { setSyncKey } from '../lib/sync/key';

const now = '2026-05-13T12:00:00.000Z';
const date = '2026-05-13';
let root: Root;
let host: HTMLElement;

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  localStorage.clear();
  await db.delete();
  await db.open();
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const render = (el: ReactElement) => act(async () => root.render(el));
const button = (text: string) => [...host.querySelectorAll('button')].find((b) => b.textContent === text)!;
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
});
