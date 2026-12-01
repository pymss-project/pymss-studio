import type { Meta, StoryObj } from '@storybook/vue3-vite'
import PluginsView from '@/views/PluginsView.vue'
import { createStudioHarness, findByText, waitForElement } from '../support/studioHarness'
import {
  STORY_PLUGIN_ACTIVITIES,
  STORY_PLUGIN_LOG_RECORDS,
  STORY_PLUGIN_MARKETPLACE,
  STORY_PLUGIN_UPDATE_BATCH,
  STORY_PLUGIN_UPDATES,
} from '../support/fixtures'

const meta: Meta = {
  title: 'Pages/Plugins',
  parameters: {
    studioLayout: 'fullscreen',
  },
}

export default meta
type Story = StoryObj

export const LibraryListViewAllStates: Story = {
  render: () =>
    createStudioHarness(PluginsView, {
      route: '/plugins',
      setup: ({ settings, pluginMarket }) => {
        settings.pluginViewMode = 'list'
        pluginMarket.updates.value = { ...STORY_PLUGIN_UPDATES }
      },
    }),
}

export const LibraryCardViewAllStates: Story = {
  render: () =>
    createStudioHarness(PluginsView, {
      route: '/plugins',
      setup: ({ settings, pluginMarket }) => {
        settings.pluginViewMode = 'card'
        pluginMarket.updates.value = { ...STORY_PLUGIN_UPDATES }
      },
    }),
}

export const AllWarningAndBatchBanners: Story = {
  render: () =>
    createStudioHarness(PluginsView, {
      route: '/plugins',
      setup: ({ pluginMarket }) => {
        pluginMarket.snapshot.value = {
          ...STORY_PLUGIN_MARKETPLACE,
          verificationError: 'Failed verifying community.pitch-shift: DLL dependency missing.',
          preinstalledAvailable: ['pymss.convert'],
          inventoryWarnings: ['Detected duplicate plugin folder in legacy directory.'],
          legacyPlugins: ['legacy_audio_trimmer_v0'],
          catalogError: 'Catalog mirror GitHub returned HTTP 503; showing cached catalog entries.',
          catalogSource: {
            supported: true,
            provider: 'github',
            preference: 'auto',
            gitAvailable: false,
            httpProviders: ['github'],
          },
        }
        pluginMarket.updates.value = { ...STORY_PLUGIN_UPDATES }
        pluginMarket.updateBatch.value = STORY_PLUGIN_UPDATE_BATCH
        pluginMarket.activities.value = [...STORY_PLUGIN_ACTIVITIES]
        pluginMarket.logRecords.value = [...STORY_PLUGIN_LOG_RECORDS]
      },
    }),
}

export const NoActiveRuntimeAndLoading: Story = {
  render: () =>
    createStudioHarness(PluginsView, {
      route: '/plugins',
      mock: {
        overrides: {
          plugin_marketplace: () => Promise.reject(new Error('No active runtime configured.')),
        },
      },
      setup: ({ pluginMarket }) => {
        pluginMarket.snapshot.value = null
        pluginMarket.loading.value = false
        pluginMarket.error.value = 'No active runtime configured.'
      },
    }),
}

export const CatalogLoadingSkeleton: Story = {
  render: () =>
    createStudioHarness(PluginsView, {
      route: '/plugins',
      setup: ({ pluginMarket }) => {
        pluginMarket.snapshot.value = { ...STORY_PLUGIN_MARKETPLACE, catalog: [] }
        pluginMarket.catalogLoading.value = true
      },
    }),
}

export const TriggeredInstallFromSourceModal: Story = {
  render: LibraryListViewAllStates.render,
  play: async () => {
    const btn = await waitForElement(() => findByText(document, 'button', ['从源安装', 'Install from source', '自定义安装']))
    btn?.click()
  },
}

export const TriggeredPluginLogDialog: Story = {
  render: AllWarningAndBatchBanners.render,
  play: async () => {
    const btn = await waitForElement(() => findByText(document, 'button', ['日志', 'Logs', '操作日志']))
    btn?.click()
  },
}

export const TriggeredBatchResultsModal: Story = {
  render: AllWarningAndBatchBanners.render,
  play: async () => {
    const btn = await waitForElement(() => findByText(document, '.n-alert button', ['查看结果', '结果', 'Results']))
    btn?.click()
  },
}

export const TriggeredPluginDetailModal: Story = {
  render: LibraryListViewAllStates.render,
  play: async () => {
    const btn = await waitForElement(() => findByText(document, 'button', ['详情', 'Details', '音频格式转换', 'pymss.convert']))
    btn?.click()
  },
}
