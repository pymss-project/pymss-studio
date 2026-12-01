import { getMockAudioUrl, getMockPluginToolUrl, getMockPreviewChunk } from './mockMedia'

export type MockInvokeHandler = (args: Record<string, unknown>, command: string) => unknown | Promise<unknown>

export type MockTauriConfig = {
  windowLabel?: string
  isMaximized?: boolean
  tauriAvailable?: boolean
  locale?: string
  platform?: 'windows' | 'macos' | 'linux'
  overrides?: Record<string, MockInvokeHandler | unknown>
  appStores?: Record<string, unknown>
  dialogResult?: string | string[] | null
  onShellOpen?: (url: string) => void
  onInvoke?: (command: string, args: Record<string, unknown>) => void
}

type EventListenerEntry = {
  id: number
  event: string
  handler: (event: { event: string; id: number; payload: unknown }) => void
}

let nextId = 1
const listeners = new Map<number, EventListenerEntry>()
const callbacks = new Map<number, { handler?: (value: unknown) => void; once: boolean }>()
const memoryAppStores = new Map<string, unknown>()
let commandOverrides = new Map<string, MockInvokeHandler | unknown>()
let defaultHandlers = new Map<string, MockInvokeHandler>()

let currentWindowLabel = 'main'
let currentMaximized = false
let currentLocale = 'zh-CN'
let currentPlatform: 'windows' | 'macos' | 'linux' = 'windows'
let currentDialogResult: string | string[] | null = 'D:/PymssStudio/Models'
let currentOnShellOpen: ((url: string) => void) | undefined
let currentOnInvoke: ((command: string, args: Record<string, unknown>) => void) | undefined
let storyTutorialFrameMode = false

const clone = <T>(value: T): T => {
  if (value === undefined || value === null || typeof value !== 'object') return value
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return value
  return JSON.parse(JSON.stringify(value)) as T
}

export function setStoryTutorialFrameMode(enabled: boolean) {
  storyTutorialFrameMode = enabled
}

export function isStoryTutorialFrameMode(): boolean {
  return storyTutorialFrameMode
}

export function registerDefaultMockHandlers(handlers: Record<string, MockInvokeHandler>) {
  defaultHandlers = new Map(Object.entries(handlers))
}

export function getMockWindowLabel() {
  return currentWindowLabel
}

export function getMockWindowMaximized() {
  return currentMaximized
}

export function setMockWindowMaximized(value: boolean) {
  currentMaximized = value
}

export function getMockPlatform() {
  return currentPlatform
}

export function getMockLocale() {
  return currentLocale
}

export function setMockLocale(locale: string) {
  currentLocale = locale
}

export function getMockDialogResult() {
  return currentDialogResult
}

export function notifyMockShellOpen(url: string) {
  currentOnShellOpen?.(url)
}

export function setMockAppStore(name: string, data: unknown) {
  memoryAppStores.set(name, clone(data))
}

export function getMockAppStore(name: string): unknown {
  return memoryAppStores.has(name) ? clone(memoryAppStores.get(name)) : null
}

export function setMockCommandOverride(command: string, handlerOrValue: MockInvokeHandler | unknown) {
  commandOverrides.set(command, handlerOrValue)
}

export function removeMockCommandOverride(command: string) {
  commandOverrides.delete(command)
}

export function installWindowTauriInternals(available = true) {
  if (typeof window === 'undefined') return
  const win = window as unknown as Record<string, unknown>
  if (!available) {
    delete win.__TAURI_INTERNALS__
    delete win.__TAURI_EVENT_PLUGIN_INTERNALS__
    return
  }
  win.__TAURI_INTERNALS__ = {
    metadata: {
      currentWindow: { label: currentWindowLabel },
      currentWebview: { label: currentWindowLabel },
    },
    plugins: {},
    invoke: mockInvoke,
    convertFileSrc: mockConvertFileSrc,
    transformCallback: mockTransformCallback,
    unregisterCallback(id: number) {
      callbacks.delete(id)
    },
    runCallback(id: number, payload: unknown) {
      const entry = callbacks.get(id)
      entry?.handler?.(payload)
      if (entry?.once) callbacks.delete(id)
    },
  }
  win.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
    unregisterListener(_event: string, id: number) {
      listeners.delete(id)
    },
  }
}

export function resetMockTauri(config: MockTauriConfig = {}) {
  listeners.clear()
  callbacks.clear()
  memoryAppStores.clear()
  commandOverrides = new Map()
  storyTutorialFrameMode = false

  currentWindowLabel = config.windowLabel ?? 'main'
  currentMaximized = config.isMaximized ?? false
  if (config.locale) currentLocale = config.locale
  currentPlatform = config.platform ?? 'windows'
  currentDialogResult = config.dialogResult !== undefined ? config.dialogResult : 'D:/PymssStudio/Selected'
  currentOnShellOpen = config.onShellOpen
  currentOnInvoke = config.onInvoke

  if (config.appStores) {
    for (const [key, value] of Object.entries(config.appStores)) {
      memoryAppStores.set(key, clone(value))
    }
  }
  if (config.overrides) {
    for (const [key, value] of Object.entries(config.overrides)) {
      commandOverrides.set(key, value)
    }
  }

  installWindowTauriInternals(config.tauriAvailable !== false)
}

export function mockTransformCallback<T>(handler?: (value: T) => void, once = false): number {
  const id = nextId++
  callbacks.set(id, { handler: handler as ((value: unknown) => void) | undefined, once })
  return id
}

export function listenMockTauriEvent<T>(
  event: string,
  handler: (event: { event: string; id: number; payload: T }) => void,
): () => void {
  const id = nextId++
  listeners.set(id, {
    id,
    event,
    handler: handler as (event: { event: string; id: number; payload: unknown }) => void,
  })
  return () => {
    listeners.delete(id)
  }
}

export function emitMockTauriEvent(event: string, payload?: unknown) {
  for (const entry of [...listeners.values()]) {
    if (entry.event === event) {
      entry.handler({ event, id: entry.id, payload })
    }
  }
}

export function mockConvertFileSrc(path: string, protocol = 'asset'): string {
  const normalized = String(path || '')
  if (normalized.startsWith('blob:') || normalized.startsWith('data:') || normalized.startsWith('http')) {
    return normalized
  }
  if (protocol === 'pymss-plugin' || normalized.includes('Plugins/') || normalized.endsWith('.html')) {
    return getMockPluginToolUrl(normalized, currentLocale)
  }
  return getMockAudioUrl(normalized || 'default')
}

export async function mockInvoke<T>(command: string, rawArgs?: Record<string, unknown>): Promise<T> {
  const args = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as Record<string, unknown>
  currentOnInvoke?.(command, args)

  if (commandOverrides.has(command)) {
    const override = commandOverrides.get(command)
    if (typeof override === 'function') {
      return await (override as MockInvokeHandler)(args, command) as T
    }
    return clone(override) as T
  }

  // Core app store persistence
  if (command === 'load_app_store') {
    return getMockAppStore(String(args.name || '')) as T
  }
  if (command === 'save_app_store') {
    setMockAppStore(String(args.name || ''), args.data)
    return undefined as T
  }

  // Window commands
  if (command === 'is_current_window_maximized') return currentMaximized as T
  if (command === 'toggle_maximize_current_window') {
    currentMaximized = !currentMaximized
    return currentMaximized as T
  }
  if (
    command === 'minimize_current_window'
    || command === 'close_current_window'
    || command === 'start_drag_current_window'
    || command === 'confirm_managed_update_startup'
    || command === 'update_proxy_settings'
    || command === 'write_frontend_log'
    || command === 'debug_editor_playback'
    || command === 'publish_debug_window_state'
    || command === 'reveal_path'
    || command === 'save_text_file_dialog'
    || command === 'set_plugin_view_root'
    || command === 'prepare_task_notifications'
    || command === 'show_task_notification'
    || command === 'plugin:resources|close'
  ) {
    return undefined as T
  }

  // Editor audio preview chunk
  if (command === 'editor_preview_chunk') {
    return getMockPreviewChunk(
      String(args.path || ''),
      Number(args.sampleRate) || 48000,
      Number(args.channels) || 2,
      Number(args.index) || 0,
    ) as T
  }

  // Check registered domain default handlers
  const handler = defaultHandlers.get(command)
  if (handler) {
    return await handler(args, command) as T
  }

  // Safe fallback for any unhandled command so Storybook views never crash unexpectedly
  return null as T
}
