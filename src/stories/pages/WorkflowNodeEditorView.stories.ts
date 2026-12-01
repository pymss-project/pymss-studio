import type { Meta, StoryObj } from '@storybook/vue3-vite'
import WorkflowNodeEditorView from '@/views/WorkflowNodeEditorView.vue'
import { createStudioHarness, findByText, waitForElement } from '../support/studioHarness'
import { STORY_WORKFLOWS } from '../support/fixtures'

const meta: Meta = {
  title: 'Pages/Workflow Node Editor',
  parameters: {
    studioLayout: 'fullscreen',
  },
}

export default meta
type Story = StoryObj

export const LiteGraphEditableCanvas: Story = {
  render: () =>
    createStudioHarness(WorkflowNodeEditorView, {
      route: `/workflow-node-editor?workflowId=${STORY_WORKFLOWS[1]!.id}`,
      mock: { windowLabel: 'workflow-node-editor-1' },
      shell: 'standalone-workflow',
    }),
}

export const MultiInputWithMissingPluginNode: Story = {
  render: () =>
    createStudioHarness(WorkflowNodeEditorView, {
      route: `/workflow-node-editor?workflowId=${STORY_WORKFLOWS[2]!.id}`,
      mock: { windowLabel: 'workflow-node-editor-1' },
      shell: 'standalone-workflow',
    }),
}

export const NewStarterGraph: Story = {
  render: () =>
    createStudioHarness(WorkflowNodeEditorView, {
      route: '/workflow-node-editor?new=1',
      mock: { windowLabel: 'workflow-node-editor-new' },
      shell: 'standalone-workflow',
    }),
}

export const FormatErrorNotAGraph: Story = {
  render: () =>
    createStudioHarness(WorkflowNodeEditorView, {
      route: `/workflow-node-editor?workflowId=${STORY_WORKFLOWS[0]!.id}`,
      mock: { windowLabel: 'workflow-node-editor-err' },
      shell: 'standalone-workflow',
    }),
}

export const TriggeredNodeSearchPalette: Story = {
  render: LiteGraphEditableCanvas.render,
  play: async () => {
    const btn = await waitForElement(() => findByText(document, 'button', ['添加节点', 'Add node', '节点']))
    btn?.click()
  },
}

export const TriggeredOutputSettingsModal: Story = {
  render: LiteGraphEditableCanvas.render,
  play: async () => {
    const btn = await waitForElement(() => findByText(document, 'button', ['输出设置', 'Output settings', '输出']))
    btn?.click()
  },
}
