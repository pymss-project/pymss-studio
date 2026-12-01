import { isStoryTutorialFrameMode, mockConvertFileSrc, mockInvoke, mockTransformCallback } from '../tauriMockController'

export interface TutorialAdapter {
  invoke: (command: string, args?: unknown) => Promise<unknown>
  callback: (handler?: (value: unknown) => void, once?: boolean) => number
  assetUrl: (path: string) => string
}

let adapter: TutorialAdapter | null = null

/**
 * Storybook-only shim for Option A: completely decoupled from demoRuntime.ts.
 * Always false unless a BeginnerGuide in-frame story explicitly turns on the toggle.
 */
export const isTutorialFrame = () => isStoryTutorialFrameMode()

export function installTutorialAdapter(value: TutorialAdapter) {
  adapter = value
}

export function tutorialAdapter(): TutorialAdapter {
  if (adapter) return adapter
  return {
    invoke: (command, args) => mockInvoke(command, (args && typeof args === 'object' ? args : {}) as Record<string, unknown>),
    callback: (handler, once) => mockTransformCallback(handler, once),
    assetUrl: (path) => mockConvertFileSrc(path),
  }
}
