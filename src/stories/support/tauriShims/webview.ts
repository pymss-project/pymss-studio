import { getMockWindowLabel, listenMockTauriEvent } from '../tauriMockController'

export type DragDropEvent =
  | { type: 'enter'; paths: string[]; position: { x: number; y: number } }
  | { type: 'over'; position: { x: number; y: number } }
  | { type: 'drop'; paths: string[]; position: { x: number; y: number } }
  | { type: 'leave' }

export class Webview {
  readonly label: string

  constructor(label?: string) {
    this.label = label ?? getMockWindowLabel()
  }

  async setZoom(_scaleFactor: number): Promise<void> {}

  async onDragDropEvent(handler: (event: { payload: DragDropEvent }) => void): Promise<() => void> {
    return listenMockTauriEvent<DragDropEvent>('storybook://drag-drop', (event) => {
      handler({ payload: event.payload })
    })
  }
}

export function getCurrentWebview(): Webview {
  return new Webview(getMockWindowLabel())
}
