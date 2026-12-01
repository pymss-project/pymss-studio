import { notifyMockShellOpen } from '../tauriMockController'

export async function open(path: string, _openWith?: string): Promise<void> {
  notifyMockShellOpen(path)
}
