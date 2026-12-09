import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { readonly, ref } from 'vue'

/**
 * Lifecycle of plugin background tasks (Operations and optional runtime
 * packages) shared by native form tools and plugin pages.
 *
 * A task is registered as soon as it is requested, so callers see it as busy
 * immediately. Cancellation requested before the worker acknowledged the start
 * is applied once the native task id is known; the result settles exactly once
 * from the terminal worker event, a start failure, or disposal of the owner.
 */

export type WorkerEvent = {
  type: string
  requestId?: string
  taskId?: string
  payload: Record<string, unknown>
}

export type TaskBackend = {
  invoke: <T>(command: string, args: Record<string, unknown>) => Promise<T>
  listen: (handler: (event: WorkerEvent) => void) => Promise<() => void>
}

export type TaskKind = 'operation' | 'package'

const START_COMMANDS: Record<TaskKind, string> = {
  operation: 'start_operation_task',
  package: 'manage_optional_runtime_package',
}
const RESULT_EVENTS: Record<TaskKind, string> = {
  operation: 'operation_result',
  package: 'optional_package_status',
}

export const TASK_OWNER_CLOSED = 'PLUGIN_VIEW_CLOSED'

const runningCount = ref(0)
/** Plugin tasks still running in this window, across every tool and page that owns one. */
export const runningPluginTasks = readonly(runningCount)

export class TaskCancelledError extends Error {
  readonly code = 'TASK_CANCELLED'
  constructor(message = 'Task cancelled') {
    super(message)
    this.name = 'TaskCancelledError'
  }
}

export class WorkerRequestError extends Error {
  readonly data: Record<string, unknown>
  readonly code?: string
  constructor(message: string, data: Record<string, unknown>) {
    super(message)
    this.name = 'WorkerRequestError'
    this.data = data
    this.code = typeof data.code === 'string' ? data.code : undefined
  }
}

export type TaskHandle = {
  readonly requestId: string
  /** Resolves with the terminal event payload; rejects on failure, cancellation or disposal. */
  readonly result: Promise<Record<string, unknown>>
  /** Resolves true when the worker accepted the cancellation. */
  cancel: () => Promise<boolean>
}

export type StartTaskOptions = {
  kind: TaskKind
  payload: Record<string, unknown>
  /** Non-terminal events of this task, such as progress, stages and logs. */
  onEvent?: (event: WorkerEvent) => void
}

type TaskEntry = {
  requestId: string
  kind: TaskKind
  onEvent?: (event: WorkerEvent) => void
  nativeTaskId?: string
  cancelRequested: boolean
  acknowledged: Promise<boolean>
  acknowledge: (started: boolean) => void
  cancellation?: Promise<boolean>
  settled: Promise<void>
  resolve: (value: Record<string, unknown>) => void
  reject: (failure: Error) => void
}

export type OperationTasks = ReturnType<typeof createOperationTasks>

export function tauriTaskBackend(): TaskBackend {
  return {
    invoke: (command, args) => invoke(command, args),
    listen: handler => listen<WorkerEvent>('pymss://worker-event', ({ payload }) => handler(payload)),
  }
}

export function createOperationTasks(
  backend: TaskBackend,
  { prefix = 'plugin_task', onBusyChange }: { prefix?: string; onBusyChange?: (busy: boolean) => void } = {},
) {
  const tasks = new Map<string, TaskEntry>()
  let disposed = false
  let busy = false
  let sequence = 0
  let stopListening: (() => void) | undefined

  const ready = backend.listen(dispatch).then((unlisten) => {
    if (disposed) {
      unlisten()
      throw new Error(TASK_OWNER_CLOSED)
    }
    stopListening = unlisten
  })
  void ready.catch(() => undefined)

  function syncBusy() {
    const next = tasks.size > 0
    if (next === busy) return
    busy = next
    onBusyChange?.(next)
  }

  function settle(requestId: string, failure?: Error, value?: Record<string, unknown>) {
    const entry = tasks.get(requestId)
    if (!entry) return
    tasks.delete(requestId)
    runningCount.value -= 1
    syncBusy()
    if (failure) entry.reject(failure)
    else entry.resolve(value || {})
  }

  function dispatch(event: WorkerEvent) {
    const requestId = event.requestId || event.taskId || ''
    const entry = tasks.get(requestId)
    if (!entry) return
    if (event.type === RESULT_EVENTS[entry.kind]) {
      settle(requestId, undefined, event.payload || {})
    } else if (event.type === 'task_cancelled') {
      settle(requestId, new TaskCancelledError(String(event.payload?.message || event.type)))
    } else if (event.type === 'error') {
      const payload = event.payload || {}
      settle(requestId, new WorkerRequestError(String(payload.message || 'Worker operation failed'), payload))
    } else {
      entry.onEvent?.(event)
    }
  }

  async function cancelEntry(entry: TaskEntry) {
    entry.cancelRequested = true
    if (entry.cancellation) return await entry.cancellation
    const cancellation = (async () => {
      if (!entry.nativeTaskId && !await entry.acknowledged) return false
      return entry.nativeTaskId ? await backend.invoke<boolean>('cancel_task', { taskId: entry.nativeTaskId }) : false
    })()
    entry.cancellation = cancellation
    try {
      return await cancellation
    } catch (failure) {
      // A failed request may be retried; an accepted one is never sent twice.
      if (entry.cancellation === cancellation) entry.cancellation = undefined
      throw failure
    }
  }

  async function launch(entry: TaskEntry, payload: Record<string, unknown>) {
    try {
      await ready
      if (disposed) throw new Error(TASK_OWNER_CLOSED)
      const started = await backend.invoke<{ taskId?: string } | null>(START_COMMANDS[entry.kind], {
        payload: { ...payload, requestId: entry.requestId, taskId: entry.requestId },
      })
      entry.nativeTaskId = started?.taskId || entry.requestId
      entry.acknowledge(true)
      if (entry.cancelRequested) void cancelEntry(entry).catch(() => undefined)
    } catch (failure) {
      entry.acknowledge(false)
      settle(entry.requestId, failure instanceof Error ? failure : new Error(String(failure)))
    }
  }

  function start({ kind, payload, onEvent }: StartTaskOptions): TaskHandle {
    if (disposed) throw new Error(TASK_OWNER_CLOSED)
    const requestId = `${prefix}_${Date.now()}_${(sequence += 1)}_${Math.random().toString(36).slice(2, 8)}`
    let acknowledge!: (started: boolean) => void
    const acknowledged = new Promise<boolean>((resolve) => { acknowledge = resolve })
    let entry!: TaskEntry
    const result = new Promise<Record<string, unknown>>((resolve, reject) => {
      entry = { requestId, kind, onEvent, cancelRequested: false, acknowledged, acknowledge, settled: Promise.resolve(), resolve, reject }
    })
    entry.settled = result.then(() => undefined, () => undefined)
    tasks.set(requestId, entry)
    runningCount.value += 1
    syncBusy()
    void launch(entry, payload)
    return { requestId, result, cancel: () => cancelEntry(entry) }
  }

  /** Cancels every task and waits until each has settled; failures keep the tasks for a retry. */
  async function cancelAll() {
    for (const entry of [...tasks.values()]) {
      if (!await cancelEntry(entry)) settle(entry.requestId, new Error('Operation task is no longer running'))
      await entry.settled
    }
  }

  /** Releases the event listener; running tasks are cancelled and settled as closed. */
  function dispose() {
    if (disposed) return
    disposed = true
    stopListening?.()
    for (const entry of [...tasks.values()]) {
      void cancelEntry(entry).catch(() => undefined)
      settle(entry.requestId, new Error(TASK_OWNER_CLOSED))
    }
  }

  return {
    start,
    cancelAll,
    dispose,
    get busy() { return busy },
  }
}
