import {
  getMockWindowLabel,
  getMockWindowMaximized,
  listenMockTauriEvent,
  setMockWindowMaximized,
} from '../tauriMockController'

export type CloseRequestedEvent = {
  preventDefault: () => void
  isPreventDefault: () => boolean
}

export class Window {
  readonly label: string

  constructor(label?: string) {
    this.label = label ?? getMockWindowLabel()
  }

  async isMaximized(): Promise<boolean> {
    return getMockWindowMaximized()
  }

  async isMinimized(): Promise<boolean> {
    return false
  }

  async isFocused(): Promise<boolean> {
    return true
  }

  async isVisible(): Promise<boolean> {
    return true
  }

  async minimize(): Promise<void> {}

  async maximize(): Promise<void> {
    setMockWindowMaximized(true)
  }

  async unmaximize(): Promise<void> {
    setMockWindowMaximized(false)
  }

  async toggleMaximize(): Promise<void> {
    setMockWindowMaximized(!getMockWindowMaximized())
  }

  async startDragging(): Promise<void> {}

  async setTitle(_title: string): Promise<void> {}

  async show(): Promise<void> {}

  async setFocus(): Promise<void> {}

  async close(): Promise<void> {}

  async destroy(): Promise<void> {}

  async onResized(handler: (event: { payload: { width: number; height: number } }) => void): Promise<() => void> {
    return listenMockTauriEvent('tauri://resize', handler as (e: { event: string; id: number; payload: unknown }) => void)
  }

  async onCloseRequested(handler: (event: CloseRequestedEvent) => void): Promise<() => void> {
    return listenMockTauriEvent('tauri://close-requested', () => {
      let prevented = false
      handler({
        preventDefault: () => { prevented = true },
        isPreventDefault: () => prevented,
      })
    })
  }
}

export function getCurrentWindow(): Window {
  return new Window(getMockWindowLabel())
}

export async function getAllWindows(): Promise<Window[]> {
  return [getCurrentWindow()]
}
