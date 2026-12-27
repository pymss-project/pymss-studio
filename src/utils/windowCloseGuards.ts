export type WindowCloseGuard = (retryOf?: WindowClosePersistenceError['operation']) => void | Promise<void>
export type WindowCloseRecovery = 'retry' | 'discard' | 'cancel'

export class WindowClosePersistenceError extends Error {
  readonly discardAndRelease?: () => Promise<void>
  readonly operation: 'save' | 'delete-recording' | 'empty-recording' | 'partial-recording'
  constructor(cause: unknown, discardAndRelease?: () => Promise<void>, operation: WindowClosePersistenceError['operation'] = 'save') {
    super(cause instanceof Error ? cause.message : String(cause))
    this.name = 'WindowClosePersistenceError'
    this.discardAndRelease = discardAndRelease
    this.operation = operation
  }
}

const windowCloseGuards = new Map<WindowCloseGuard, number>()
const windowCloseRecoveries = new Map<WindowCloseGuard, WindowCloseGuard>()

export function registerWindowCloseGuard(guard: WindowCloseGuard, priority = 0, onCancelled?: WindowCloseGuard) {
  windowCloseGuards.set(guard, priority)
  if (onCancelled) windowCloseRecoveries.set(guard, onCancelled)
  else windowCloseRecoveries.delete(guard)
  return () => {
    windowCloseRecoveries.delete(guard)
    windowCloseGuards.delete(guard)
  }
}

export async function runWindowCloseRecoveries() {
  const guards = [...windowCloseGuards.entries()]
    .sort((left, right) => right[1] - left[1])
  for (const [guard] of guards) {
    try { await windowCloseRecoveries.get(guard)?.() }
    catch (error) { console.error('[window-close] cancellation recovery failed', error) }
  }
}

export async function runWindowCloseGuards(
  recover?: (error: WindowClosePersistenceError) => Promise<WindowCloseRecovery>,
) {
  const guards = [...windowCloseGuards.entries()]
    .sort((left, right) => right[1] - left[1])
  try {
    for (const [guard] of guards) {
      let retryOf: WindowClosePersistenceError['operation'] | undefined
      for (;;) {
        try { await guard(retryOf); break }
        catch (error) {
          if (!(error instanceof WindowClosePersistenceError) || !recover) throw error
          const action = await recover(error)
          if (action === 'retry') {
            retryOf = error.operation
            continue
          }
          if (action !== 'discard') throw error
          await error.discardAndRelease?.()
          break
        }
      }
    }
  } catch (error) {
    await runWindowCloseRecoveries()
    throw error
  }
}
