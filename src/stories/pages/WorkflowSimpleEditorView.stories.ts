import type { Meta, StoryObj } from '@storybook/vue3-vite'
import WorkflowSimpleEditorView from '@/views/WorkflowSimpleEditorView.vue'
import { createStudioHarness, findByText, waitForElement } from '../support/studioHarness'
import {
  STORY_TASK_DONE_WORKFLOW_BATCH,
  STORY_WORKFLOW_NODE_LOGS,
  STORY_WORKFLOW_NODE_STATES,
  STORY_WORKFLOWS,
} from '../support/fixtures'

const meta: Meta = {
  title: 'Pages/Workflow Simple Editor',
  parameters: {
    studioLayout: 'fullscreen',
  },
}

export default meta
type Story = StoryObj

export const EditableCanvasStandaloneWindow: Story = {
  render: () =>
    createStudioHarness(WorkflowSimpleEditorView, {
      route: `/workflow-simple-editor?workflowId=${STORY_WORKFLOWS[0]!.id}`,
      mock: { windowLabel: 'workflow-simple-editor-1' },
      shell: 'standalone-workflow',
    }),
}

export const ExecutionProgressAndNodeLogs: Story = {
  render: () =>
    createStudioHarness(WorkflowSimpleEditorView, {
      route: `/workflow-simple-editor?workflowId=${STORY_WORKFLOWS[0]!.id}`,
      mock: { windowLabel: 'workflow-simple-editor-1' },
      shell: 'standalone-workflow',
      setup: ({ task, workbench }) => {
        const runningBatchTask = {
          ...STORY_TASK_DONE_WORKFLOW_BATCH[0]!,
          status: 'separating' as const,
          progress: 64,
          nodeStates: STORY_WORKFLOW_NODE_STATES,
          nodeLogs: STORY_WORKFLOW_NODE_LOGS,
          runConfig: {
            ...STORY_TASK_DONE_WORKFLOW_BATCH[0]!.runConfig!,
            workbench: {
              version: 1 as const,
              sourceUpdatedAt: STORY_WORKFLOWS[0]!.updatedAt,
              sourceDefinition: STORY_WORKFLOWS[0]!.definition,
              bindings: {
                inputs: { input: { files: ['D:/Music/Midnight_City.flac'] } },
                outputs: {},
                primaryInput: 'input',
                outputLayout: 'folders' as const,
              },
              inputs: { input: 'D:/Music/Midnight_City.flac' },
              outputs: {},
            },
          },
        }
        task.tasks = [runningBatchTask]
        const session = workbench.session(STORY_WORKFLOWS[0]!.id)
        session.selectedJobId = runningBatchTask.jobId || runningBatchTask.id
        session.viewMode = 'execution'
        session.bindings.inputs = { input: { files: ['D:/Music/Midnight_City.flac'] } }
      },
    }),
}

export const BlockedUnsupportedGraphWorkflow: Story = {
  render: () =>
    createStudioHarness(WorkflowSimpleEditorView, {
      route: `/workflow-simple-editor?workflowId=${STORY_WORKFLOWS[1]!.id}`,
      mock: { windowLabel: 'workflow-simple-editor-1' },
      shell: 'standalone-workflow',
    }),
}

export const TriggeredNodeTypeChooserModal: Story = {
  render: EditableCanvasStandaloneWindow.render,
  play: async () => {
    const addBtn = await waitForElement(() => findByText(document, 'button', ['添加节点', '添加步骤', 'Add step', 'Add node']))
    addBtn?.click()
  },
}

export const TriggeredWorkflowSettingsModal: Story = {
  render: EditableCanvasStandaloneWindow.render,
  play: async () => {
    const btn = await waitForElement(() => findByText(document, 'button', ['默认设置', '设置', 'Settings']))
    btn?.click()
  },
}
