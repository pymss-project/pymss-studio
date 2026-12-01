import type { Meta, StoryObj } from '@storybook/vue3-vite'
import PluginWorkspaceView from '@/views/PluginWorkspaceView.vue'
import { createStudioHarness } from '../support/studioHarness'

const meta: Meta = {
  title: 'Pages/Plugin Workspace',
  parameters: {
    studioLayout: 'fullscreen',
  },
}

export default meta
type Story = StoryObj

export const ReadyToolWorkspace: Story = {
  render: () =>
    createStudioHarness(PluginWorkspaceView, {
      route: '/plugin-view/pymss.convert/tool',
    }),
}

export const MissingWorkspaceWarning: Story = {
  render: () =>
    createStudioHarness(PluginWorkspaceView, {
      route: '/plugin-view/nonexistent.plugin/missing',
    }),
}
