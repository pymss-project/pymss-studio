import type { SeparationJob, SeparationTask } from '../stores/task.ts'
import type { WorkflowEntry } from '../stores/workflow.ts'
import type { WorkflowWorkbenchSession } from '../stores/workbench.ts'
import type { WorkflowRuntimeBindings } from './workbench.ts'

export const WORKBENCH_REQUEST = 'pymss://workflow-workbench-request'
export const WORKBENCH_STATE = 'pymss://workflow-workbench-state'
type WorkbenchJobUpdate = Omit<SeparationJob, 'primary' | 'tasks'> & {
  tasks: Omit<SeparationTask, 'runConfig'>[]
}
export type WorkbenchState = { workflowKey: string; session?: WorkflowWorkbenchSession } & (
  | { jobs: SeparationJob[] }
  | { updates: WorkbenchJobUpdate[] }
)
export type WorkbenchAction = {
  action: 'attach' | 'run' | 'cancel' | 'retry' | 'remove-run' | 'remember' | 'detach'
  workflowKey: string
  entry?: WorkflowEntry
  bindings?: WorkflowRuntimeBindings
  session?: WorkflowWorkbenchSession
  jobId?: string
  taskId?: string
}
type Dispatch = WorkbenchAction | { action: 'check-run'; workflowKey: string }
type Request = Dispatch & { requestId?: string; windowLabel: string }
type RunReceipt = { workflowKey: string; requestId: string; reply?: Pick<Response, 'result' | 'error'> }

export class WorkbenchRunUnconfirmed extends Error {
  readonly workflowKey: string
  readonly requestId: string

  constructor(workflowKey: string, requestId: string) {
    super('workbench.runUnconfirmed')
    this.workflowKey = workflowKey
    this.requestId = requestId
  }
}
export type WorkbenchActionResult = { jobId?: string; taskId?: string; total?: number }
type Response = { requestId?: string; state?: WorkbenchState; result?: WorkbenchActionResult; error?: string }
type Transport = {
  listen: (event: string, handler: (payload: any) => void) => Promise<() => void>
  emitTo: (label: string, event: string, payload: unknown) => Promise<void>
}
type Host = {
  snapshot: (key: string, includeSession: boolean, changedIds?: ReadonlySet<string>) => WorkbenchState
  remember: (key: string, session: WorkflowWorkbenchSession) => void
  perform: (action: WorkbenchAction) => Promise<WorkbenchActionResult>
  watchTasks: (notify: (taskId?: string) => void, workflowKey: string) => () => void
}

/** The main window owns tasks; editor windows receive read-only job mirrors. */
export async function createWorkbenchBridge(options: {
  label: string
  transport: Transport
  host?: Host
  applyState?: (state: WorkbenchState) => void
  bindingFingerprint?: (key: string) => string
  timeoutMs?: number
}) {
  const { label, transport, host } = options
  const subscribers = new Map<string, { key: string; stop: () => void }>()
  const removers: (() => void)[] = []
  const pending = new Map<string, { resolve: (result: WorkbenchActionResult) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout>; bindingFingerprint?: string }>()
  let activeKey = ''
  let disposed = false
  let sequence = 0
  const clientId = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`
  function unsubscribe(target: string) {
    subscribers.get(target)?.stop()
    subscribers.delete(target)
  }
  async function send(windowLabel: string, response: Response) {
    try { await transport.emitTo(windowLabel, WORKBENCH_STATE, response) }
    catch { unsubscribe(windowLabel) }
  }
  try {
    if (host) {
      // Each editor serializes submissions. Keep only its latest receipt, never a job snapshot.
      const runs = new Map<string, RunReceipt>()
      const subscribe = (target: string, key: string) => {
        if (subscribers.get(target)?.key === key) return
        unsubscribe(target)
        let timer: ReturnType<typeof setTimeout> | undefined
        const changedIds = new Set<string>()
        let refreshList = false
        const stop = host.watchTasks(taskId => {
          if (taskId) changedIds.add(taskId)
          else refreshList = true
          if (timer) return
          timer = setTimeout(() => {
            timer = undefined
            const state = host.snapshot(key, false, refreshList ? undefined : changedIds)
            changedIds.clear()
            refreshList = false
            void send(target, { state })
          }, 100)
        }, key)
        subscribers.set(target, { key, stop: () => { stop(); clearTimeout(timer) } })
      }
      function detach(target: string) {
        unsubscribe(target)
        runs.delete(target)
      }
      const sendReceipt = async (target: string, receipt: RunReceipt) => {
        if (!receipt.reply) return // The original handler will answer when preparation finishes.
        const response: Response = { requestId: receipt.requestId, ...receipt.reply }
        try {
          response.state = host.snapshot(receipt.workflowKey, false)
        } catch {
          // A failed mirror refresh must not hide the result of an already queued job.
        }
        await send(target, response)
      }
      removers.push(await transport.listen(WORKBENCH_REQUEST, async (request: Request) => {
        if (disposed || !request.windowLabel || request.windowLabel === label) return
        if (request.action === 'detach') { detach(request.windowLabel); return }
        if (request.action === 'run' || request.action === 'check-run') {
          const { requestId, windowLabel, workflowKey } = request
          if (!requestId) return
          const previous = runs.get(windowLabel)
          if (previous?.requestId === requestId && previous.workflowKey === workflowKey) {
            if (!subscribers.has(windowLabel)) subscribe(windowLabel, workflowKey)
            return sendReceipt(windowLabel, previous)
          }
          if (request.action === 'check-run') {
            return send(windowLabel, { requestId, error: 'workbench.runUnknown' })
          }
          const receipt: RunReceipt = { requestId, workflowKey }
          runs.set(windowLabel, receipt)
          try {
            receipt.reply = { result: await host.perform(request) }
          } catch (error) {
            receipt.reply = { error: error instanceof Error ? error.message : String(error) }
          }
          if (!disposed && runs.get(windowLabel) === receipt) await sendReceipt(windowLabel, receipt)
          return
        }
        if (request.action === 'remember') {
          if (request.session) host.remember(request.workflowKey, request.session)
          return
        }
        try {
          const result = request.action === 'attach' ? {} : await host.perform(request)
          if (request.action === 'attach') subscribe(request.windowLabel, request.workflowKey)
          await send(request.windowLabel, { requestId: request.requestId, result, state: host.snapshot(request.workflowKey, request.action === 'attach') })
        } catch (error) {
          await send(request.windowLabel, { requestId: request.requestId, error: error instanceof Error ? error.message : String(error) })
        }
      }))
      for (const kind of ['node', 'simple']) {
        removers.push(await transport.listen(`pymss://workflow-${kind}-editor-closed`, (payload: { label?: string }) => {
          if (payload.label) detach(payload.label)
        }))
      }
    } else {
      removers.push(await transport.listen(WORKBENCH_STATE, (response: Response) => {
        if (disposed) return
        const waiting = response.requestId ? pending.get(response.requestId) : undefined
        if (response.requestId && !waiting) return
        if (response.state?.workflowKey === activeKey) {
          const changed = waiting?.bindingFingerprint !== undefined
            && waiting.bindingFingerprint !== options.bindingFingerprint?.(activeKey)
          options.applyState?.(changed ? { ...response.state, session: undefined } : response.state)
        }
        if (!waiting) return
        pending.delete(response.requestId!)
        clearTimeout(waiting.timer)
        if (response.error) waiting.reject(new Error(response.error))
        else waiting.resolve(response.result || {})
      }))
    }
  } catch (error) {
    removers.splice(0).forEach(remove => remove())
    throw error
  }
  async function dispatch(action: Dispatch, requestId = `${label}:${clientId}:${++sequence}`) {
    if (disposed) throw new Error('workbench.hostUnavailable')
    return new Promise<WorkbenchActionResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(requestId)
        reject(action.action === 'run' || action.action === 'check-run'
          ? new WorkbenchRunUnconfirmed(action.workflowKey, requestId)
          : new Error('workbench.hostUnavailable'))
      }, options.timeoutMs ?? 30000)
      pending.set(requestId, { resolve, reject, timer,
        ...(action.action === 'attach' ? { bindingFingerprint: options.bindingFingerprint?.(action.workflowKey) } : {}),
      })
      transport.emitTo('main', WORKBENCH_REQUEST, { ...action, requestId, windowLabel: label }).catch(error => {
        clearTimeout(timer)
        pending.delete(requestId)
        reject(action.action === 'check-run' ? new WorkbenchRunUnconfirmed(action.workflowKey, requestId) : error)
      })
    })
  }
  async function attach(workflowKey: string) {
    activeKey = workflowKey
    return dispatch({ action: 'attach', workflowKey })
  }
  function checkRun({ workflowKey, requestId }: WorkbenchRunUnconfirmed) {
    return dispatch({ action: 'check-run', workflowKey }, requestId)
  }
  async function request(action: WorkbenchAction) {
    if (action.action !== 'run') return dispatch(action)
    await attach(action.workflowKey)
    try {
      return await dispatch(action)
    } catch (error) {
      // Query once using the original ID. Never replay a possibly accepted run.
      if (error instanceof WorkbenchRunUnconfirmed) return checkRun(error)
      throw error
    }
  }
  function remember(workflowKey: string, session: WorkflowWorkbenchSession) {
    return transport.emitTo('main', WORKBENCH_REQUEST, { action: 'remember', workflowKey, session, windowLabel: label })
  }
  async function dispose() {
    if (disposed) return
    disposed = true
    for (const target of subscribers.keys()) unsubscribe(target)
    removers.splice(0).forEach(remove => remove())
    for (const waiting of pending.values()) { clearTimeout(waiting.timer); waiting.reject(new Error('workbench.hostUnavailable')) }
    pending.clear()
    if (!host) await transport.emitTo('main', WORKBENCH_REQUEST, { action: 'detach', workflowKey: activeKey, windowLabel: label }).catch(() => undefined)
  }
  return { request, checkRun, attach, remember, dispose }
}
