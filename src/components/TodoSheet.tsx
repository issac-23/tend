import { useState } from 'react';
import clsx from 'clsx';
import { ArrowLeft, Clock, Pencil, Trash2, X } from 'lucide-react';
import { TODO_CATEGORIES, type Todo, type TodoCategory, type TodoStatus } from '../db';
import { MAX_TITLE_LENGTH } from '../lib/sync/config';
import { CATEGORY_DOT } from '../lib/todoStyle';

type Props = {
  todo: Todo;
  onClose: () => void;
  onStatus: (status: TodoStatus) => void;
  onRename: (title: string) => void;
  onCategory: (category: TodoCategory) => void;
  onDelete: () => void;
};

const actionCls =
  'w-full flex items-center gap-3 px-4 py-3.5 rounded-xl bg-surface2 text-sm text-left active:scale-[0.98] transition-transform';

// Bottom sheet with every move for one task: status, rename, category, delete.
export default function TodoSheet({ todo, onClose, onStatus, onRename, onCategory, onDelete }: Props) {
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState(todo.title);

  function saveRename() {
    const t = draft.trim();
    if (t && t !== todo.title) onRename(t);
    onClose();
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 animate-fade-in" onClick={onClose}>
      <div
        role="dialog"
        aria-label="Task actions"
        className="w-full max-w-md bg-surface rounded-t-3xl p-5 pb-8 safe-bottom"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3 mb-4">
          <p className="text-sm text-text/90 leading-snug line-clamp-3 [overflow-wrap:anywhere]">{todo.title}</p>
          <button onClick={onClose} className="text-muted p-1 shrink-0" aria-label="Close">
            <X size={20} />
          </button>
        </div>

        {renaming ? (
          <div className="flex gap-2">
            <input
              autoFocus
              value={draft}
              maxLength={MAX_TITLE_LENGTH}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && saveRename()}
              aria-label="Task title"
              className="flex-1 min-w-0 bg-surface2 rounded-xl px-3 py-3 text-sm focus:outline-none focus:ring-1 focus:ring-white/30"
            />
            <button
              onClick={saveRename}
              className="px-4 rounded-xl bg-white text-black text-sm font-medium active:scale-95 transition-transform"
            >
              Save
            </button>
          </div>
        ) : (
          <div className="space-y-2">
            {todo.status === 'todo' && (
              <button className={actionCls} onClick={() => onStatus('pending')}>
                <Clock size={16} className="text-muted" /> Mark as started
              </button>
            )}
            {todo.status !== 'todo' && (
              <button className={actionCls} onClick={() => onStatus('todo')}>
                <ArrowLeft size={16} className="text-muted" /> Back to to-do
              </button>
            )}
            {todo.status !== 'cancelled' && (
              <button className={actionCls} onClick={() => onStatus('cancelled')}>
                <X size={16} className="text-muted" /> Cancel it
              </button>
            )}
            <button className={actionCls} onClick={() => setRenaming(true)}>
              <Pencil size={16} className="text-muted" /> Rename
            </button>

            <div className="pt-1">
              <div className="text-[10px] uppercase tracking-wider text-muted mb-2">Category</div>
              <div className="grid grid-cols-4 gap-2">
                {TODO_CATEGORIES.map((c) => (
                  <button
                    key={c}
                    onClick={() => (c === todo.category ? onClose() : onCategory(c))}
                    aria-pressed={c === todo.category}
                    className={clsx(
                      'flex items-center justify-center gap-1.5 py-2.5 rounded-xl text-xs active:scale-95 transition-transform',
                      c === todo.category ? 'bg-white/15 text-text' : 'bg-surface2 text-muted',
                    )}
                  >
                    <span className={clsx('w-2 h-2 rounded-full', CATEGORY_DOT[c])} />
                    {c}
                  </button>
                ))}
              </div>
            </div>

            <button className={clsx(actionCls, 'text-red-400')} onClick={onDelete}>
              <Trash2 size={16} /> Delete
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
