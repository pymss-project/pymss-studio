import { mockConvertFileSrc, mockInvoke, mockTransformCallback } from '../tauriMockController'

export type InvokeArgs = Record<string, unknown> | number[] | ArrayBuffer | Uint8Array
export type InvokeOptions = { headers?: Headers | Record<string, string> }

export function invoke<T>(command: string, args?: InvokeArgs, _options?: InvokeOptions): Promise<T> {
  return mockInvoke<T>(command, (args && typeof args === 'object' ? args : {}) as Record<string, unknown>)
}

export function convertFileSrc(filePath: string, protocol = 'asset'): string {
  return mockConvertFileSrc(filePath, protocol)
}

export function transformCallback<T = unknown>(callback?: (response: T) => void, once = false): number {
  return mockTransformCallback<T>(callback, once)
}

export function isTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
}

export class Channel<T = unknown> {
  id: number
  onmessage: (response: T) => void

  constructor(onmessage?: (response: T) => void) {
    this.onmessage = onmessage ?? (() => {})
    this.id = transformCallback<T>((data) => this.onmessage(data))
  }

  toJSON(): string {
    return `__CHANNEL__:${this.id}`
  }
}

export class Resource {
  readonly rid: number
  constructor(rid: number) {
    this.rid = rid
  }
  async close(): Promise<void> {
    await invoke('plugin:resources|close', { rid: this.rid })
  }
}

export class PluginListener {
  readonly plugin: string
  readonly event: string
  readonly channelId: number

  constructor(plugin: string, event: string, channelId: number) {
    this.plugin = plugin
    this.event = event
    this.channelId = channelId
  }

  async unregister(): Promise<void> {
    await invoke(`plugin:${this.plugin}|remove_listener`, {
      event: this.event,
      channelId: this.channelId,
    })
  }
}

export async function addPluginListener<T>(
  plugin: string,
  event: string,
  cb: (payload: T) => void,
): Promise<PluginListener> {
  const id = transformCallback(cb)
  return new PluginListener(plugin, event, id)
}

export async function checkPermissions<T>(_plugin: string): Promise<T> {
  return {} as T
}

export async function requestPermissions<T>(_plugin: string): Promise<T> {
  return {} as T
}
