import type { SeparationJob, SeparationTask } from '../../stores/task.ts'

export type TaskStatus =
  | 'queued'
  | 'preparing'
  | 'validating_input'
  | 'downloading_model'
  | 'ensuring_model'
  | 'loading_model'
  | 'separating'
  | 'writing_output'
  | 'done'
  | 'failed'
  | 'cancelled'

export const TERMINAL_TASK_STATUSES = ['done', 'failed', 'cancelled'] as const satisfies readonly TaskStatus[]

// Queued work has not been handed to a Worker yet and can safely resume after
// an application restart. Only stages that require an active Worker are
// considered interrupted when persisted state is restored.
export const INTERRUPTIBLE_TASK_STATUSES = [
  'preparing',
  'validating_input',
  'downloading_model',
  'ensuring_model',
  'loading_model',
  'separating',
  'writing_output',
] as const satisfies readonly TaskStatus[]

const ACTIVE_STATUS_PRIORITY: readonly TaskStatus[] = [
  'writing_output',
  'separating',
  'loading_model',
  'ensuring_model',
  'downloading_model',
  'validating_input',
  'preparing',
]

export type TaskLifecycleItem = {
  id: string
  jobId?: string
  batchId?: string
  /** Explicit source order for tasks submitted together in a batch. */
  batchIndex?: number
  createdAt: number
  status: TaskStatus
}

export function isTerminalTaskStatus(status: TaskStatus) {
  return TERMINAL_TASK_STATUSES.includes(status as (typeof TERMINAL_TASK_STATUSES)[number])
}

export function jobProgress(items: readonly Pick<SeparationTask, 'status' | 'progress'>[]) {
  if (!items.length) return 0
  const total = items.reduce((sum, item) => {
    if (isTerminalTaskStatus(item.status)) return sum + 100
    if (item.status === 'queued') return sum
    return sum + Math.max(0, Math.min(99, Number(item.progress || 0)))
  }, 0)
  return Math.round(total / items.length)
}

export function formatTaskDuration(item: SeparationTask | SeparationJob, now: number) {
  const terminal = isTerminalTaskStatus(item.status)
  const startedAt = item.startedAt ?? item.createdAt
  const durationMs = terminal
    ? (typeof item.durationMs === 'number' && Number.isFinite(item.durationMs) && item.durationMs >= 0
        ? item.durationMs : (item.finishedAt ?? item.updatedAt) - startedAt)
    : item.status === 'queued' || ('batchStartedAt' in item && item.batchStartedAt && !item.startedAt) ? 0 : now - startedAt
  const seconds = Math.max(0, Math.round(durationMs / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  const rest = seconds % 60
  return `${minutes}m ${rest}s`
}

export function isInterruptedTaskStatus(status: TaskStatus) {
  return INTERRUPTIBLE_TASK_STATUSES.includes(status as (typeof INTERRUPTIBLE_TASK_STATUSES)[number])
}

// History saved by earlier releases recorded interruptions only through this message.
const LEGACY_INTERRUPTED_ERROR = '应用关闭或重启导致任务中断'

/**
 * Restore a persisted task's status. Active stages become failed interruptions; failed tasks keep
 * an interruption recorded earlier, including history that only carried the legacy message.
 */
export function restoreTaskInterruption(status: TaskStatus, record: { interrupted?: boolean; error?: string }) {
  if (isInterruptedTaskStatus(status)) return { status: 'failed' as const, interrupted: true, interruptedNow: true }
  const interrupted = status === 'failed' && (record.interrupted === true || record.error === LEGACY_INTERRUPTED_ERROR)
  return { status, interrupted, interruptedNow: false }
}

export function taskJobId(task: Pick<TaskLifecycleItem, 'id' | 'jobId' | 'batchId'>) {
  return task.jobId || task.batchId || task.id
}

function batchIndexOf(task: TaskLifecycleItem): number | undefined {
  if (typeof task.batchIndex === 'number'
    && Number.isSafeInteger(task.batchIndex)
    && task.batchIndex >= 0) return task.batchIndex
  return undefined
}

/** Order one job consistently for dispatch, progress and results without changing stored tasks. */
export function sortJobTasks<T extends TaskLifecycleItem>(tasks: readonly T[]): T[] {
  const indexed = tasks.every(task => batchIndexOf(task) !== undefined)
  return [...tasks].sort((left, right) =>
    (indexed ? left.batchIndex! - right.batchIndex! : 0) || left.createdAt - right.createdAt)
}

/** Resolves a job state without reporting queued work as running or partial failure as success. */
export function resolveJobStatus(items: readonly Pick<TaskLifecycleItem, 'status'>[]): TaskStatus {
  if (!items.length) return 'queued'

  for (const status of ACTIVE_STATUS_PRIORITY) {
    if (items.some(item => item.status === status)) return status
  }
  if (items.some(item => item.status === 'queued')) return 'queued'
  if (items.every(item => item.status === 'done')) return 'done'
  if (items.some(item => item.status === 'failed')) return 'failed'
  if (items.some(item => item.status === 'cancelled')) return 'cancelled'
  return 'done'
}

/** Selects queued jobs for available Worker slots; one batch occupies one slot. */
export function selectQueuedJobGroups<T extends TaskLifecycleItem>(
  tasks: readonly T[],
  maxConcurrentWorkers: number,
): T[][] {
  const limit = Math.max(1, Math.trunc(Number(maxConcurrentWorkers) || 1))
  const activeJobIds = new Set(
    tasks
      .filter(task => task.status !== 'queued' && !isTerminalTaskStatus(task.status))
      .map(taskJobId),
  )
  const available = limit - activeJobIds.size
  if (available <= 0) return []

  const groups = new Map<string, T[]>()
  ;[...tasks]
    .filter(task => task.status === 'queued' && !activeJobIds.has(taskJobId(task)))
    .sort((left, right) => left.createdAt - right.createdAt)
    .forEach((task) => {
      const id = taskJobId(task)
      const group = groups.get(id)
      if (group) group.push(task)
      else groups.set(id, [task])
    })

  return [...groups.values()].slice(0, available).map(group => sortJobTasks(group))
}
