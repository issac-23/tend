import { useRef } from 'react';
import clsx from 'clsx';
import { Check, Ellipsis } from 'lucide-react';
import type { Todo } from '../db';
import { LONG_PRESS_MS, LONG_PRESS_SLOP_PX } from '../lib/sync/config';
import { CATEGORY_DOT, CATEGORY_RING } from '../lib/todoStyle';

type Props = {
  todo: Todo;
  onToggle: (todo: Todo) => void;
  onOpenMenu: (todo: Todo) => void;
};

export default function TodoRow({ todo, onToggle, onOpenMenu }: Props) {
  const done = todo.status === 'completed';
  const cancelled = todo.status === 'cancelled';
  const press = useRef<{ timer: number; x: number; y: number } | null>(null);

  function cancelPress() {
    if (press.current) window.clearTimeout(press.current.timer);
    press.current = null;
  }

  return (
    <li className="flex items-center gap-1 rounded-xl animate-fade-in">
      {/* The tick has a 44px touch target around a small ring. */}
      <button
        role="checkbox"
        aria-checked={done}
        aria-label={done ? `Mark "${todo.title}" as to-do` : `Mark "${todo.title}" as completed`}
        onClick={() => onToggle(todo)}
        className="w-11 h-11 shrink-0 flex items-center justify-center"
      >
        <span
          className={clsx(
            'w-[22px] h-[22px] rounded-full border-[1.5px] flex items-center justify-center transition-colors',
            CATEGORY_RING[todo.category],
            done && CATEGORY_DOT[todo.category],
          )}
        >
          {done && <Check size={13} strokeWidth={3} className="text-surface" />}
        </span>
      </button>

      <div
        className="flex-1 min-w-0 py-2.5 select-none [-webkit-touch-callout:none]"
        onPointerDown={(e) => {
          cancelPress();
          press.current = {
            x: e.clientX,
            y: e.clientY,
            timer: window.setTimeout(() => {
              press.current = null;
              onOpenMenu(todo);
            }, LONG_PRESS_MS),
          };
        }}
        onPointerMove={(e) => {
          const p = press.current;
          if (p && Math.hypot(e.clientX - p.x, e.clientY - p.y) > LONG_PRESS_SLOP_PX) cancelPress();
        }}
        onPointerUp={cancelPress}
        onPointerCancel={cancelPress}
        onPointerLeave={cancelPress}
        onContextMenu={(e) => {
          e.preventDefault();
          cancelPress();
          onOpenMenu(todo);
        }}
      >
        <span
          className={clsx(
            'block text-[15px] leading-snug [overflow-wrap:anywhere]',
            done && 'line-through decoration-muted/60 text-muted',
            cancelled && 'italic text-muted',
          )}
        >
          {todo.status === 'pending' && (
            <span className="mr-1.5 inline-block rounded-full bg-surface2 px-1.5 py-px align-[1px] text-[10px] text-muted">
              started
            </span>
          )}
          {todo.title}
        </span>
      </div>

      <button
        onClick={() => onOpenMenu(todo)}
        aria-label={`Actions for "${todo.title}"`}
        className="w-11 h-11 shrink-0 flex items-center justify-center text-muted active:text-text"
      >
        <Ellipsis size={18} />
      </button>
    </li>
  );
}
