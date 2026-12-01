import type { Meta, StoryObj } from '@storybook/vue3-vite'
import DebugView from '@/views/DebugView.vue'
import { createStudioHarness, findByText, waitForElement, type StudioStoreBundle } from '../support/studioHarness'
import {
  STORY_DOWNLOAD_TASKS,
  STORY_ENV_BROKEN,
  STORY_LOG_RECORDS,
  STORY_ERROR_LOGS,
  STORY_TASK_DONE_SINGLE,
  STORY_TASK_FAILED_OOM,
  STORY_TASK_RUNNING,
} from '../support/fixtures'

const meta: Meta = {
  title: 'Pages/Debug',
  parameters: {
    studioLayout: 'fullscreen',
  },
}

export default meta
type Story = StoryObj

function seedDebugDeveloperState(stores: StudioStoreBundle) {
  stores.settings.developerMode = true
  stores.task.tasks = [STORY_TASK_RUNNING, STORY_TASK_DONE_SINGLE, STORY_TASK_FAILED_OOM]
  stores.model.downloadTasks = { ...STORY_DOWNLOAD_TASKS }
  stores.app.workerEvents = [
    {
      at: new Date().toISOString(),
      type: 'task_progress',
      taskId: STORY_TASK_RUNNING.id,
      payload: { stage: 'separating', done: 138, total: 222 },
    },
    {
      at: new Date().toISOString(),
      type: 'error',
      taskId: STORY_TASK_FAILED_OOM.id,
      payload: { message: 'CUDA out of memory', code: 'CUDA_OOM' },
    },
  ]
}

export const DeveloperModeLockedOverlay: Story = {
  render: () =>
    createStudioHarness(DebugView, {
      route: '/debug',
      setup: ({ settings }) => {
        settings.developerMode = false
      },
    }),
}

export const OverviewHealthy: Story = {
  render: () =>
    createStudioHarness(DebugView, {
      route: '/debug',
      setup: seedDebugDeveloperState,
    }),
}

export const OverviewWithIssuesAndFailures: Story = {
  render: () =>
    createStudioHarness(DebugView, {
      route: '/debug',
      mock: { overrides: { get_env_info: STORY_ENV_BROKEN } },
      setup: (stores) => {
        seedDebugDeveloperState(stores)
        stores.app.envInfo = STORY_ENV_BROKEN
        stores.app.setWorkerEventConnection('error', 'Worker event stream disconnected')
      },
    }),
}

export const ActivityTab: Story = {
  render: OverviewHealthy.render,
  play: async () => {
    const tab = await waitForElement(() => findByText(document, '.debug-navigation button', ['活动', 'Activity']))
    tab?.click()
  },
}

export const RuntimeTabWithCliDiagnostics: Story = {
  render: OverviewHealthy.render,
  play: async () => {
    const tab = await waitForElement(() => findByText(document, '.debug-navigation button', ['运行环境', '环境', 'Runtime']))
    tab?.click()
  },
}

export const LogsTabWithTracebacks: Story = {
  render: () =>
    createStudioHarness(DebugView, {
      route: '/debug',
      mock: {
        overrides: {
          debug_log_read: {
            lines: [...STORY_LOG_RECORDS, ...STORY_ERROR_LOGS].map(r => JSON.stringify(r)),
            truncated: true,
            totalLines: 1205,
          },
        },
      },
      setup: seedDebugDeveloperState,
    }),
  play: async () => {
    const tab = await waitForElement(() => findByText(document, '.debug-navigation button', ['日志', 'Logs']))
    tab?.click()
  },
}

async function openAdvancedDebugTab(labels: readonly string[]) {
  const trigger = await waitForElement(() => findByText(document, '.debug-navigation button', ['高级', 'Advanced', '更多']))
  trigger?.click()
  await new Promise(r => setTimeout(r, 150))
  const option = findByText(document, '.n-dropdown-option-body', labels)
  option?.click()
}

export const AdvancedModelsCatalogTab: Story = {
  render: OverviewHealthy.render,
  play: async () => openAdvancedDebugTab(['模型', 'Models']),
}

export const AdvancedEventsTab: Story = {
  render: OverviewHealthy.render,
  play: async () => openAdvancedDebugTab(['事件', 'Events']),
}

export const AdvancedRuntimeToolsTab: Story = {
  render: OverviewHealthy.render,
  play: async () => openAdvancedDebugTab(['运行时工具', '指针', 'Runtime tools', 'Runtime Tools']),
}

export const AdvancedPluginsTab: Story = {
  render: OverviewHealthy.render,
  play: async () => openAdvancedDebugTab(['插件', 'Plugins']),
}

export const AdvancedUpdatesTab: Story = {
  render: OverviewHealthy.render,
  play: async () => openAdvancedDebugTab(['更新', 'Updates']),
}

export const AdvancedEditorHostTab: Story = {
  render: OverviewHealthy.render,
  play: async () => openAdvancedDebugTab(['编辑器', '宿主', 'Editor host', 'Editor Host']),
}

export const AdvancedSystemTab: Story = {
  render: OverviewHealthy.render,
  play: async () => openAdvancedDebugTab(['系统', '网络', 'System']),
}
