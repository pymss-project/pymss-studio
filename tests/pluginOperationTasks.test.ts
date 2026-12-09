import assert from 'node:assert/strict'
import test from 'node:test'

import {
  createOperationTasks,
  runningPluginTasks,
  TASK_OWNER_CLOSED,
  TaskCancelledError,
  WorkerRequestError,
  type TaskBackend,
  type WorkerEvent,
} from '../src/features/plugin-marketplace/operationTasks.ts'

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void; reject: (failure: unknown) => void }
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (failure: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}
const tick = () => new Promise(resolve => setImmediate(resolve))

function harness({ listening = Promise.resolve(), start }: {
  listening?: Promise<void>
  start?: (payload: Record<string, unknown>) => Promise<unknown>
} = {}) {
  const calls: { command: string; args: Record<string, unknown> }[] = []
  const busy: boolean[] = []
  let emitEvent: (event: WorkerEvent) => void = () => undefined
  let unlistened = 0
  const backend: TaskBackend = {
    invoke: async <T>(command: string, args: Record<string, unknown>) => {
      calls.push({ command, args })
      if (command === 'cancel_task') return true as T
      const payload = args.payload as Record<string, unknown>
      return (start ? await start(payload) : { taskId: payload.taskId }) as T
    },
    listen: async (handler) => {
      await listening
      emitEvent = handler
      return () => { unlistened += 1 }
    },
  }
  const tasks = createOperationTasks(backend, { prefix: 'test', onBusyChange: value => busy.push(value) })
  return {
    tasks, calls, busy,
    emit: (event: WorkerEvent) => emitEvent(event),
    get unlistened() { return unlistened },
    commands: () => calls.map(call => call.command),
  }
}

test('a task is busy at once and resolves with its terminal result', async () => {
  const host = harness()
  const progress: WorkerEvent[] = []
  const task = host.tasks.start({ kind: 'operation', payload: { operation: 'demo.gain' }, onEvent: event => progress.push(event) })
  assert.equal(host.tasks.busy, true)
  await tick()
  assert.deepEqual(host.calls[0], {
    command: 'start_operation_task',
    args: { payload: { operation: 'demo.gain', requestId: task.requestId, taskId: task.requestId } },
  })
  host.emit({ type: 'operation_progress', requestId: task.requestId, payload: { fraction: 0.5 } })
  host.emit({ type: 'operation_progress', requestId: 'another', payload: { fraction: 0.9 } })
  host.emit({ type: 'operation_result', requestId: task.requestId, payload: { outputs: {} } })
  assert.deepEqual(await task.result, { outputs: {} })
  assert.deepEqual(progress.map(event => event.payload.fraction), [0.5])
  assert.deepEqual(host.busy, [true, false])
})

test('package tasks use their own command and terminal event', async () => {
  const host = harness()
  const task = host.tasks.start({ kind: 'package', payload: { package: 'funasr', action: 'install' } })
  await tick()
  assert.equal(host.calls[0]?.command, 'manage_optional_runtime_package')
  host.emit({ type: 'operation_result', taskId: task.requestId, payload: {} })
  assert.equal(host.tasks.busy, true)
  host.emit({ type: 'optional_package_status', taskId: task.requestId, payload: { installed: true } })
  assert.deepEqual(await task.result, { installed: true })
})

test('worker errors and cancellations reject with typed errors', async () => {
  const host = harness()
  const failed = host.tasks.start({ kind: 'operation', payload: {} })
  const cancelled = host.tasks.start({ kind: 'operation', payload: {} })
  await tick()
  host.emit({ type: 'error', requestId: failed.requestId, payload: { code: 'OPERATION_SPEC_CHANGED', message: 'Changed' } })
  host.emit({ type: 'task_cancelled', requestId: cancelled.requestId, payload: { message: 'Stopped' } })
  const failure = await failed.result.catch(error => error)
  assert.ok(failure instanceof WorkerRequestError)
  assert.equal(failure.code, 'OPERATION_SPEC_CHANGED')
  assert.equal(failure.message, 'Changed')
  const stop = await cancelled.result.catch(error => error)
  assert.ok(stop instanceof TaskCancelledError)
  assert.equal(stop.code, 'TASK_CANCELLED')
  assert.equal(host.tasks.busy, false)
})

test('a cancellation requested before the start is acknowledged reaches the native task once', async () => {
  const started = deferred<unknown>()
  const host = harness({ start: () => started.promise })
  const task = host.tasks.start({ kind: 'operation', payload: {} })
  const first = task.cancel()
  const second = task.cancel()
  await tick()
  assert.deepEqual(host.commands(), ['start_operation_task'])
  started.resolve({ taskId: 'native-1' })
  assert.equal(await first, true)
  assert.equal(await second, true)
  assert.deepEqual(host.calls.filter(call => call.command === 'cancel_task').map(call => call.args), [{ taskId: 'native-1' }])
  host.emit({ type: 'task_cancelled', requestId: task.requestId, payload: {} })
  await assert.rejects(task.result, TaskCancelledError)
})

test('a start failure settles the task and declines a pending cancellation', async () => {
  const host = harness({ start: async () => { throw new Error('Runtime is not ready') } })
  const task = host.tasks.start({ kind: 'operation', payload: {} })
  const cancel = task.cancel()
  await assert.rejects(task.result, /Runtime is not ready/)
  assert.equal(await cancel, false)
  assert.deepEqual(host.commands(), ['start_operation_task'])
  assert.equal(host.tasks.busy, false)
})

test('tasks requested before the listener is ready start once it is', async () => {
  const listening = deferred<void>()
  const host = harness({ listening: listening.promise })
  const task = host.tasks.start({ kind: 'operation', payload: {} })
  await tick()
  assert.deepEqual(host.commands(), [])
  listening.resolve()
  await tick()
  assert.deepEqual(host.commands(), ['start_operation_task'])
  host.emit({ type: 'operation_result', requestId: task.requestId, payload: {} })
  await task.result
})

test('a failed listener rejects waiting tasks without starting them', async () => {
  const listening = deferred<void>()
  const host = harness({ listening: listening.promise })
  const task = host.tasks.start({ kind: 'operation', payload: {} })
  listening.reject(new Error('Event bridge unavailable'))
  await assert.rejects(task.result, /Event bridge unavailable/)
  assert.deepEqual(host.commands(), [])
})

test('closing the window cancels every task and waits until each has settled', async () => {
  const host = harness()
  const first = host.tasks.start({ kind: 'operation', payload: {} })
  const second = host.tasks.start({ kind: 'operation', payload: {} })
  void first.result.catch(() => undefined)
  void second.result.catch(() => undefined)
  await tick()
  let closed = false
  const closing = host.tasks.cancelAll().then(() => { closed = true })
  await tick()
  assert.equal(closed, false)
  host.emit({ type: 'task_cancelled', requestId: first.requestId, payload: {} })
  await tick()
  host.emit({ type: 'task_cancelled', requestId: second.requestId, payload: {} })
  await closing
  assert.equal(host.calls.filter(call => call.command === 'cancel_task').length, 2)
  assert.equal(host.tasks.busy, false)
})

test('disposal cancels running tasks, settles them as closed and releases the listener', async () => {
  const host = harness()
  const task = host.tasks.start({ kind: 'operation', payload: {} })
  await tick()
  host.tasks.dispose()
  await assert.rejects(task.result, new RegExp(TASK_OWNER_CLOSED))
  await tick()
  assert.deepEqual(host.commands(), ['start_operation_task', 'cancel_task'])
  assert.equal(host.unlistened, 1)
  assert.throws(() => host.tasks.start({ kind: 'operation', payload: {} }), new RegExp(TASK_OWNER_CLOSED))
})

test('disposal before the listener is ready never starts the task and still releases the listener', async () => {
  const listening = deferred<void>()
  const host = harness({ listening: listening.promise })
  const task = host.tasks.start({ kind: 'operation', payload: {} })
  host.tasks.dispose()
  await assert.rejects(task.result, new RegExp(TASK_OWNER_CLOSED))
  listening.resolve()
  await tick()
  assert.deepEqual(host.commands(), [])
  assert.equal(host.unlistened, 1)
})

test('the window-wide count covers every owner until each task settles', async () => {
  const form = harness()
  const page = harness()
  const before = runningPluginTasks.value
  const finished = form.tasks.start({ kind: 'operation', payload: {} })
  page.tasks.start({ kind: 'package', payload: {} })
  page.tasks.start({ kind: 'operation', payload: {} })
  assert.equal(runningPluginTasks.value, before + 3)
  await tick()
  form.emit({ type: 'operation_result', requestId: finished.requestId, payload: {} })
  form.emit({ type: 'operation_result', requestId: finished.requestId, payload: {} })
  await finished.result
  assert.equal(runningPluginTasks.value, before + 2)
  page.tasks.dispose()
  assert.equal(runningPluginTasks.value, before)
})
