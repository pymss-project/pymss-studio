import { getMockDialogResult } from '../tauriMockController'

export async function open(_options?: Record<string, unknown>): Promise<string | string[] | null> {
  return getMockDialogResult()
}

export async function save(_options?: Record<string, unknown>): Promise<string | null> {
  const result = getMockDialogResult()
  return typeof result === 'string' ? result : Array.isArray(result) ? result[0] ?? null : null
}

export async function ask(_message: string, _options?: unknown): Promise<boolean> {
  return true
}

export async function confirm(_message: string, _options?: unknown): Promise<boolean> {
  return true
}

export async function message(_message: string, _options?: unknown): Promise<void> {}
