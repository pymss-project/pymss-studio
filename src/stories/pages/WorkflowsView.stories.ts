import type { Meta, StoryObj } from '@storybook/vue3-vite'
import WorkflowsView from '@/views/WorkflowsView.vue'
import { createStudioHarness, findByText, waitForElement } from '../support/studioHarness'
import { STORY_WORKFLOWS } from '../support/fixtures'

const meta: Meta = {
  title: 'Pages/Workflows',
  parameters: {
    studioLayout: 'fullscreen',
  },
}

export default meta
type Story = StoryObj

export const OverviewSimpleWorkflow: Story = {
  render: () =>
    createStudioHarness(WorkflowsView, {
      route: '/workflows',
      setup: ({ workflow }) => {
        workflow.selectedWorkflowId = STORY_WORKFLOWS[0]!.id
      },
    }),
}

export const OverviewAdvancedComfyWorkflow: Story = {
  render: () =>
    createStudioHarness(WorkflowsView, {
      route: '/workflows',
      setup: ({ workflow }) => {
        workflow.selectedWorkflowId = STORY_WORKFLOWS[1]!.id
      },
    }),
}

export const OverviewMissingModelWarning: Story = {
  render: () =>
    createStudioHarness(WorkflowsView, {
      route: '/workflows',
      setup: ({ workflow }) => {
        workflow.selectedWorkflowId = STORY_WORKFLOWS[3]!.id
      },
    }),
}

export const OverviewInvalidWorkflowValidation: Story = {
  render: () =>
    createStudioHarness(WorkflowsView, {
      route: '/workflows',
      setup: ({ workflow }) => {
        workflow.selectedWorkflowId = STORY_WORKFLOWS[4]!.id
      },
    }),
}

export const EmptyLibraryState: Story = {
  render: () =>
    createStudioHarness(WorkflowsView, {
      route: '/workflows',
      setup: ({ workflow }) => {
        workflow.workflows = []
        workflow.selectedWorkflowId = ''
      },
    }),
}

export const ExternalEditorLockOverlay: Story = {
  render: () =>
    createStudioHarness(WorkflowsView, {
      route: '/workflows',
      setup: ({ workflow }) => {
        workflow.selectedWorkflowId = STORY_WORKFLOWS[0]!.id
        workflow.applyEditorSnapshot({
          revision: 2,
          editors: [{ label: 'workflow-simple-editor-1', workflowId: STORY_WORKFLOWS[0]!.id, kind: 'simple' }],
        })
      },
    }),
}

export const TriggeredCreateChooserModal: Story = {
  render: OverviewSimpleWorkflow.render,
  play: async () => {
    const btn = await waitForElement(() => findByText(document, 'button', ['新建工作流', 'New workflow', '新建']))
    btn?.click()
  },
}

export const TriggeredWorkflowSettingsModal: Story = {
  render: OverviewSimpleWorkflow.render,
  play: async () => {
    const btn = await waitForElement(() => findByText(document, 'button', ['工作流设置', '设置', 'Settings']))
    btn?.click()
  },
}

export const TriggeredPublicationInfoPopover: Story = {
  render: OverviewSimpleWorkflow.render,
  play: async () => {
    const btn = await waitForElement<HTMLButtonElement>('.wf-overview__publication')
    btn?.click()
  },
}

export const TriggeredExportWorkflowModal: Story = {
  render: OverviewAdvancedComfyWorkflow.render,
  play: async () => {
    const moreBtn = await waitForElement(() => findByText(document, '.wf-actionbar button', ['更多', 'More']))
    moreBtn?.click()
    await new Promise(r => setTimeout(r, 150))
    const exportItem = findByText(document, '.n-dropdown-option-body', ['导出', 'Export'])
    exportItem?.click()
  },
}
