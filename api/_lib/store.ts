import { TASKS_PAGE_SIZE } from './config.js'
import type { Task } from './schema.js'
import { mergeTask, sortTasks } from './merge.js'

export interface SyncPage {
  tasks: Task[]
  /** Pass this as `since` next time. */
  rev: number
  /** True when more changes are waiting after `rev`. */
  more: boolean
}

export interface TaskStore {
  getAll(): Promise<Task[]>
  /**
   * Merge a batch atomically (see mergeTask) and return every stored task,
   * soft-deleted ones included. Concurrent calls must not lose updates.
   */
  merge(incoming: Task[]): Promise<Task[]>
  /**
   * Merge like `merge`, but return only one page of tasks changed after revision `since`
   * (0 for all). The stored copy of every incoming task and of `extraIds` is always included.
   */
  sync(incoming: Task[], since: number, extraIds: string[]): Promise<SyncPage>
}

export class MemoryTaskStore implements TaskStore {
  private tasks = new Map<string, Task>()
  private revs = new Map<string, number>()
  private rev = 0

  async getAll(): Promise<Task[]> {
    return sortTasks([...this.tasks.values()])
  }

  async merge(incoming: Task[]): Promise<Task[]> {
    // Yield first so concurrent callers really interleave. The read-merge-write
    // below has no await in it, so it is atomic on the event loop.
    await Promise.resolve()
    this.apply(incoming)
    return sortTasks([...this.tasks.values()])
  }

  async sync(incoming: Task[], since: number, extraIds: string[]): Promise<SyncPage> {
    await Promise.resolve()
    this.apply(incoming)
    const from = since > this.rev ? 0 : since
    const page = [...this.revs]
      .filter(([, rev]) => rev > from)
      .sort((a, b) => a[1] - b[1])
      .slice(0, TASKS_PAGE_SIZE)
    const ids = new Set([...page.map(([id]) => id), ...incoming.map((t) => t.id), ...extraIds])
    return {
      tasks: sortTasks([...ids].flatMap((id) => this.tasks.get(id) ?? [])),
      rev: page.at(-1)?.[1] ?? from,
      more: page.length === TASKS_PAGE_SIZE,
    }
  }

  private apply(incoming: Task[]) {
    for (const task of incoming) {
      const stored = this.tasks.get(task.id)
      const merged = mergeTask(stored, task)
      if (merged === stored) continue
      this.tasks.set(task.id, merged)
      this.revs.set(task.id, ++this.rev)
    }
  }
}
