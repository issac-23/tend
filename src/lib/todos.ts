import type { TendDB, Todo, TodoCategory, TodoStatus } from '../db';
import { MAX_TITLE_LENGTH } from './sync/config';
import { notifyLocalChange } from './sync/events';

// Local changes to to-dos. Every change stamps updatedAt and marks the row
// dirty so the sync picks it up. Deletes are soft (deletedAt).

/** A stamp strictly newer than `prev`, so an edit always beats the copy it replaces. */
export function nextStamp(prev: string | undefined, now: Date = new Date()): string {
  const t = now.getTime();
  const p = prev ? Date.parse(prev) : -Infinity;
  return new Date(t > p ? t : p + 1).toISOString();
}

export function cleanTitle(raw: string): string {
  return raw.trim().slice(0, MAX_TITLE_LENGTH);
}

export async function addTodo(
  db: TendDB,
  title: string,
  category: TodoCategory,
  now: Date = new Date(),
): Promise<Todo | null> {
  const t = cleanTitle(title);
  if (!t) return null;
  const stamp = now.toISOString();
  const row: Todo = {
    id: crypto.randomUUID(),
    title: t,
    category,
    status: 'todo',
    createdAt: stamp,
    updatedAt: stamp,
    deletedAt: null,
    dirty: 1,
  };
  await db.todos.add(row);
  notifyLocalChange();
  return row;
}

type Patch = Partial<Pick<Todo, 'title' | 'category' | 'status' | 'deletedAt'>>;

async function patch(db: TendDB, id: string, change: Patch, now: Date = new Date()) {
  await db.transaction('rw', db.todos, async () => {
    const row = await db.todos.get(id);
    if (!row) return;
    await db.todos.put({ ...row, ...change, updatedAt: nextStamp(row.updatedAt, now), dirty: 1 });
  });
  notifyLocalChange();
}

export const setStatus = (db: TendDB, id: string, status: TodoStatus, now?: Date) =>
  patch(db, id, { status }, now);

export async function renameTodo(db: TendDB, id: string, title: string, now?: Date) {
  const t = cleanTitle(title);
  if (t) await patch(db, id, { title: t }, now);
}

export const setCategory = (db: TendDB, id: string, category: TodoCategory, now?: Date) =>
  patch(db, id, { category }, now);

export const deleteTodo = (db: TendDB, id: string, now: Date = new Date()) =>
  patch(db, id, { deletedAt: now.toISOString() }, now);

export const restoreTodo = (db: TendDB, id: string, now?: Date) =>
  patch(db, id, { deletedAt: null }, now);
