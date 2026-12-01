import type { TodoCategory } from '../db';

// Same category colours as drift (see tailwind.config.js).
export const CATEGORY_DOT: Record<TodoCategory, string> = {
  school: 'bg-school',
  emails: 'bg-emails',
  work: 'bg-work',
  life: 'bg-life',
};

export const CATEGORY_RING: Record<TodoCategory, string> = {
  school: 'border-school',
  emails: 'border-emails',
  work: 'border-work',
  life: 'border-life',
};
