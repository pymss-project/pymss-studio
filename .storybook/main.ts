import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { StorybookConfig } from '@storybook/vue3-vite'
import type { Plugin } from 'vite'

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const tauriMockPlugin: Plugin = {
  name: 'storybook-tauri-mock-boundary',
  enforce: 'pre',
  resolveId(source, importer) {
    const shimDir = resolve(projectRoot, 'src/stories/support/tauriShims')
    const normalizedImporter = importer?.replace(/\\/g, '/') || ''

    // Intercept all 7 @tauri-apps/* modules solely inside Storybook
    if (source === '@tauri-apps/api/core' || (source === './core.js' && normalizedImporter.includes('/@tauri-apps/api/'))) {
      return resolve(shimDir, 'core.ts')
    }
    if (source === '@tauri-apps/api/event') return resolve(shimDir, 'event.ts')
    if (source === '@tauri-apps/api/window') return resolve(shimDir, 'window.ts')
    if (source === '@tauri-apps/api/webview') return resolve(shimDir, 'webview.ts')
    if (source === '@tauri-apps/plugin-dialog') return resolve(shimDir, 'dialog.ts')
    if (source === '@tauri-apps/plugin-shell') return resolve(shimDir, 'shell.ts')
    if (source === '@tauri-apps/plugin-process') return resolve(shimDir, 'process.ts')

    // Option A: Storybook-only decoupled toggle for BeginnerGuide in-frame stories
    if (
      source === '@/features/onboarding/demoContext'
      || source.endsWith('/features/onboarding/demoContext')
      || source.endsWith('/features/onboarding/demoContext.ts')
    ) {
      return resolve(shimDir, 'demoContext.ts')
    }
    return null
  },
}

const config: StorybookConfig = {
  stories: ['../src/**/*.stories.@(ts|tsx)'],
  addons: [],
  framework: {
    name: '@storybook/vue3-vite',
    options: {
      docgen: 'vue-component-meta',
    },
  },
  async viteFinal(viteConfig) {
    viteConfig.plugins = [tauriMockPlugin, ...(viteConfig.plugins || [])]
    if (viteConfig.server) {
      delete viteConfig.server.port
      delete viteConfig.server.strictPort
    }
    if (viteConfig.optimizeDeps) {
      delete viteConfig.optimizeDeps.entries
    }
    return viteConfig
  },
}

export default config
