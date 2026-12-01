import type { Meta, StoryObj } from '@storybook/vue3-vite'
import ToolsView from '@/views/ToolsView.vue'
import { createStudioHarness } from '../support/studioHarness'
import { STORY_PLUGIN_MARKETPLACE } from '../support/fixtures'

const meta: Meta = {
  title: 'Pages/Tools',
  parameters: {
    studioLayout: 'fullscreen',
  },
}

export default meta
type Story = StoryObj

export const WorkspaceReady: Story = {
  render: () =>
    createStudioHarness(ToolsView, {
      route: '/tools',
    }),
}

export const CompactMobileSelector: Story = {
  parameters: {
    viewport: { defaultViewport: 'narrow640' },
  },
  render: WorkspaceReady.render,
}

export const NotPreparedToolFallback: Story = {
  render: () =>
    createStudioHarness(ToolsView, {
      route: '/tools?pluginView=pymss.asr/tool',
    }),
}

export const UnavailableToolFallbackWithErrorBanner: Story = {
  render: () =>
    createStudioHarness(ToolsView, {
      route: '/tools?pluginView=community.pitch-shift/tool',
      setup: ({ pluginMarket }) => {
        pluginMarket.error.value = 'One or more plugins failed binding verification on current runtime.'
      },
    }),
}

export const InventoryLoading: Story = {
  render: () =>
    createStudioHarness(ToolsView, {
      route: '/tools',
      mock: { overrides: { plugin_marketplace: () => new Promise(() => {}) } },
      setup: ({ pluginMarket }) => {
        pluginMarket.snapshot.value = null
        pluginMarket.loading.value = true
        pluginMarket.logRecords.value = [
          {
            schemaVersion: 1,
            id: 't-load',
            timestamp: new Date().toISOString(),
            source: 'worker',
            level: 'info',
            logger: 'worker.plugins',
            event: 'plugin.inventory',
            message: 'Scanning installed plugin views and verifying runtime bindings…',
            context: {},
          },
        ]
      },
    }),
}

export const EmptyNoInstalledToolsWithPreinstalledCTA: Story = {
  render: () =>
    createStudioHarness(ToolsView, {
      route: '/tools',
      setup: ({ pluginMarket }) => {
        pluginMarket.snapshot.value = {
          ...STORY_PLUGIN_MARKETPLACE,
          installed: [],
          preinstalledAvailable: ['pymss.convert', 'pymss.analyze'],
        }
      },
    }),
}
