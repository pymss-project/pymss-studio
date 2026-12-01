import { emitMockTauriEvent, listenMockTauriEvent } from '../tauriMockController'

export type Event<T> = {
  event: string
  id: number
  payload: T
}

export type EventCallback<T> = (event: Event<T>) => void
export type UnlistenFn = () => void
export type Options = { target?: string | { kind: string; label?: string } }

export const TauriEvent = {
  WINDOW_RESIZED: 'tauri://resize',
  WINDOW_MOVED: 'tauri://move',
  WINDOW_CLOSE_REQUESTED: 'tauri://close-requested',
  WINDOW_DESTROYED: 'tauri://destroyed',
  WINDOW_FOCUS: 'tauri://focus',
  WINDOW_BLUR: 'tauri://blur',
  WINDOW_SCALE_FACTOR_CHANGED: 'tauri://scale-change',
  WINDOW_THEME_CHANGED: 'tauri://theme-changed',
  DRAG_ENTER: 'tauri://drag-enter',
  DRAG_OVER: 'tauri://drag-over',
  DRAG_DROP: 'tauri://drag-drop',
  DRAG_LEAVE: 'tauri://drag-leave',
} as const

export async function listen<T>(event: string, handler: EventCallback<T>, _options?: Options): Promise<UnlistenFn> {
  return listenMockTauriEvent<T>(event, handler)
}

export async function once<T>(event: string, handler: EventCallback<T>, _options?: Options): Promise<UnlistenFn> {
  let unlisten: UnlistenFn | undefined
  unlisten = listenMockTauriEvent<T>(event, (payload) => {
    unlisten?.()
    handler(payload)
  })
  return unlisten
}

export async function emit(event: string, payload?: unknown): Promise<void> {
  emitMockTauriEvent(event, payload)
}

export async function emitTo(_target: unknown, event: string, payload?: unknown): Promise<void> {
  emitMockTauriEvent(event, payload)
}
