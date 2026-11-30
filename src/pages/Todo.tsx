import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useLiveQuery } from 'dexie-react-hooks';
import clsx from 'clsx';
import { formatDistanceToNowStrict } from 'date-fns';
import { Plus } from 'lucide-react';
import { db, TODO_CATEGORIES, TODO_STATUSES, type Todo, type TodoCategory, type TodoStatus } from '../db';
import TodoRow from '../components/TodoRow';
import TodoSheet from '../components/TodoSheet';
import Toast from '../components/Toast';
import { JUST_NOW_MS, MAX_TITLE_LENGTH, STATUS_REFRESH_MS, TOAST_MS } from '../lib/sync/config';
import { getSyncKey } from '../lib/sync/key';
import { useSyncStatus } from '../lib/sync/status';
import { CATEGORY_DOT } from '../lib/todoStyle';
import { addTodo, deleteTodo, renameTodo, restoreTodo, setCategory, setStatus } from '../lib/todos';
import { success as hapticSuccess, tap as hapticTap } from '../lib/haptic';

const TAB_LABEL: Record<TodoStatus, string> = {
  todo: 'To-do',
  pending: 'Pending',
  completed: 'Completed',
  cancelled: 'Cancelled',
};

const EMPTY_COPY: Record<TodoStatus, string> = {
  pending: 'Nothing under way. Start something and it will show up here.',
  completed: 'No finished things yet. They will gather here.',
  cancelled: 'Nothing let go of. That is fine too.',
  todo: '',
};

function AddBox({ category }: { category: TodoCategory }) {
  const [value, setValue] = useState('');

  async function submit() {
    const title = value.trim();
    if (!title) return;
    setValue('');
    hapticTap();
    await addTodo(db, title, category);
  }

  return (
    <div className="flex items-center gap-1 mt-1">
      <input
        value={value}
        maxLength={MAX_TITLE_LENGTH}
        placeholder="add new item"
        enterKeyHint="done"
        aria-label={`Add new ${category} item`}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => e.key === 'Enter' && submit()}
        className="flex-1 min-w-0 bg-surface rounded-xl px-3 py-3 text-[15px] placeholder:text-muted/70 focus:outline-none focus:ring-1 focus:ring-white/30"
      />
      {value.trim() && (
        <button
          onClick={submit}
          aria-label={`Add to ${category}`}
          className="w-11 h-11 shrink-0 rounded-xl bg-white text-black flex items-center justify-center active:scale-95 transition-transform"
        >
          <Plus size={18} />
        </button>
      )}
    </div>
  );
}

function useNow(everyMs: number) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(id);
  }, [everyMs]);
  return now;
}

function SyncLine({ pending }: { pending: number }) {
  const s = useSyncStatus();
  const now = useNow(STATUS_REFRESH_MS);
  const hasKey = !!getSyncKey();
  const saved = pending > 0 ? `, ${pending} waiting` : '';

  let text: string;
  if (!hasKey) text = 'add your key in Settings to sync';
  else if (s.last === 'unauthorized') text = 'key not accepted, check Settings';
  else if (s.last === 'offline') text = `offline, changes saved${saved}`;
  else if (s.last === 'error') text = `couldn't reach sync, will retry${saved}`;
  else if (s.syncing && s.lastSyncAt === null) text = 'syncing...';
  else if (s.lastSyncAt !== null) {
    const ago = now - s.lastSyncAt < JUST_NOW_MS ? 'just now' : `${formatDistanceToNowStrict(s.lastSyncAt)} ago`;
    text = `synced ${ago}${saved}`;
  } else text = 'not synced yet';

  const inner = <span role="status">{text}</span>;
  return (
    <div className="text-[11px] text-muted mt-1">
      {!hasKey ? <Link to="/settings" className="underline underline-offset-2">{text}</Link> : inner}
    </div>
  );
}

export default function TodoPage() {
  const [tab, setTab] = useState<TodoStatus>('todo');
  const [menuId, setMenuId] = useState<string | null>(null);
  const [toast, setToast] = useState<{ label: string; undo?: () => void } | null>(null);

  const todos = useLiveQuery(() => db.todos.filter((t) => !t.deletedAt).toArray());
  const pending = useLiveQuery(() => db.todos.where('dirty').equals(1).count()) ?? 0;
  const dismiss = useCallback(() => setToast(null), []);

  const sorted = useMemo(
    () => (todos ?? []).slice().sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)),
    [todos],
  );
  const counts = useMemo(() => {
    const c: Record<TodoStatus, number> = { todo: 0, pending: 0, completed: 0, cancelled: 0 };
    for (const t of sorted) c[t.status]++;
    return c;
  }, [sorted]);

  if (!todos) return null;

  const inTab = sorted.filter((t) => t.status === tab);
  const menuTodo = menuId ? sorted.find((t) => t.id === menuId) ?? null : null;

  function toggle(t: Todo) {
    const done = t.status === 'completed';
    if (done) hapticTap();
    else hapticSuccess();
    void setStatus(db, t.id, done ? 'todo' : 'completed');
  }

  function act(fn: () => Promise<void> | void) {
    setMenuId(null);
    void fn();
  }

  function remove(t: Todo) {
    act(async () => {
      await deleteTodo(db, t.id);
      setToast({ label: 'Task deleted', undo: () => void restoreTodo(db, t.id) });
    });
  }

  return (
    <div className="px-4 pt-6 animate-fade-in">
      <h1 className="text-2xl font-medium">To-do</h1>
      <SyncLine pending={pending} />

      <div role="tablist" aria-label="Task lists" className="mt-4 flex gap-1 rounded-full bg-surface p-1">
        {TODO_STATUSES.map((s) => (
          <button
            key={s}
            role="tab"
            aria-selected={tab === s}
            onClick={() => setTab(s)}
            className={clsx(
              'flex-1 min-w-0 flex items-center justify-center gap-1 rounded-full py-2.5 text-xs transition-colors',
              tab === s ? 'bg-surface2 text-text' : 'text-muted',
            )}
          >
            <span className="truncate">{TAB_LABEL[s]}</span>
            <span className="text-[10px] tabular-nums opacity-70">{counts[s]}</span>
          </button>
        ))}
      </div>

      <div role="tabpanel" className="mt-3">
        {tab !== 'todo' && inTab.length === 0 ? (
          <p className="mx-4 mt-12 text-center text-sm text-muted italic leading-snug">{EMPTY_COPY[tab]}</p>
        ) : (
          TODO_CATEGORIES.map((cat) => {
            const rows = inTab.filter((t) => t.category === cat);
            if (rows.length === 0 && tab !== 'todo') return null;
            return (
              <section key={cat} aria-label={cat} className="mt-4">
                <h2 className="flex items-center gap-2 px-1 pb-1 text-[11px] font-semibold uppercase tracking-wider text-muted">
                  <span className={clsx('w-2 h-2 rounded-full', CATEGORY_DOT[cat])} />
                  {cat}
                  <span className="font-normal opacity-60 tabular-nums">{rows.length || ''}</span>
                </h2>
                <ul>
                  {rows.map((t) => (
                    <TodoRow key={t.id} todo={t} onToggle={toggle} onOpenMenu={(x) => setMenuId(x.id)} />
                  ))}
                </ul>
                {tab === 'todo' && rows.length === 0 && (
                  <p className="px-1 pb-1 text-[12px] italic text-muted/60">nothing here yet</p>
                )}
                {tab === 'todo' && <AddBox category={cat} />}
              </section>
            );
          })
        )}
      </div>

      {menuTodo && (
        <TodoSheet
          key={menuTodo.id}
          todo={menuTodo}
          onClose={() => setMenuId(null)}
          onStatus={(s) => act(() => setStatus(db, menuTodo.id, s))}
          onRename={(title) => act(() => renameTodo(db, menuTodo.id, title))}
          onCategory={(c) => act(() => setCategory(db, menuTodo.id, c))}
          onDelete={() => remove(menuTodo)}
        />
      )}

      {toast && (
        <Toast label={toast.label} actionLabel={toast.undo ? 'Undo' : undefined} onAction={toast.undo} onDismiss={dismiss} duration={TOAST_MS} />
      )}
    </div>
  );
}
