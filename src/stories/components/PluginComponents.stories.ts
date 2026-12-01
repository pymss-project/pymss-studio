import { defineComponent } from 'vue'
import type { Meta, StoryObj } from '@storybook/vue3-vite'
import PluginLogDialog from '@/features/plugin-marketplace/PluginLogDialog.vue'
import PluginTaskStatus from '@/features/plugin-marketplace/PluginTaskStatus.vue'
import PluginViewHost from '@/features/plugin-marketplace/PluginViewHost.vue'
import { createStudioHarness } from '../support/studioHarness'
import {
  STORY_PLUGIN_ACTIVITIES,
  STORY_PLUGIN_LOG_RECORDS,
  STORY_PLUGIN_MARKETPLACE,
} from '../support/fixtures'

const meta: Meta = {
  title: 'Components/Plugins',
}

export default meta
type Story = StoryObj

export const PluginTaskStatusAllStates: Story = {
  render: () =>
    createStudioHarness(
      defineComponent({
        components: { PluginTaskStatus },
        setup() {
          const now = Date.now()
          const tasks = [
            STORY_PLUGIN_ACTIVITIES[0]!, // running + quiet (>15s)
            {
              ...STORY_PLUGIN_ACTIVITIES[0]!,
              id: 'commit-phase',
              phase: 'activating' as const,
              updatedAt: now - 2000,
            },
            {
              ...STORY_PLUGIN_ACTIVITIES[0]!,
              id: 'cancelling-state',
              status: 'cancelling' as const,
              updatedAt: now - 1000,
            },
            STORY_PLUGIN_ACTIVITIES[1]!, // succeeded
            STORY_PLUGIN_ACTIVITIES[2]!, // failed
            {
              ...STORY_PLUGIN_ACTIVITIES[2]!,
              id: 'cancelled-state',
              status: 'cancelled' as const,
              error: '',
            },
          ]
          return { tasks }
        },
        template: `
          <div style="display: grid; gap: 12px; max-width: 640px;">
            <PluginTaskStatus v-for="task in tasks" :key="task.id" :task="task" />
          </div>
        `,
      }),
      { shell: 'none' },
    ),
}

export const PluginLogDialogMultiTask: Story = {
  render: () =>
    createStudioHarness(
      defineComponent({
        components: { PluginLogDialog },
        setup() {
          return {
            records: STORY_PLUGIN_LOG_RECORDS,
            task: STORY_PLUGIN_ACTIVITIES[0]!,
            tasks: STORY_PLUGIN_ACTIVITIES,
          }
        },
        template: '<PluginLogDialog :show="true" :records="records" :task="task" :tasks="tasks" />',
      }),
      { shell: 'none' },
    ),
}

export const PluginViewHostReadyAndError: Story = {
  render: () =>
    createStudioHarness(
      defineComponent({
        components: { PluginViewHost },
        setup() {
          const readyView = STORY_PLUGIN_MARKETPLACE.installed[0]!.contributions!.views![0]!
          const incompatibleView = {
            ...readyView,
            id: 'future-sdk',
            sdkVersion: 99,
            requiredCapabilities: ['quantum.dsp'],
          }
          return { readyView, incompatibleView, root: STORY_PLUGIN_MARKETPLACE.pluginsDir }
        },
        template: `
          <div style="display: grid; gap: 20px; max-width: 820px;">
            <div style="border: 1px solid var(--outline); border-radius: 12px; overflow: hidden;">
              <PluginViewHost plugin-name="pymss.convert" :plugins-root="root" :view="readyView" />
            </div>
            <PluginViewHost plugin-name="future.plugin" :plugins-root="root" :view="incompatibleView" />
          </div>
        `,
      }),
      { shell: 'none' },
    ),
}
