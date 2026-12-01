import type { Meta, StoryObj } from '@storybook/vue3-vite'
import ResultsView from '@/views/ResultsView.vue'
import { createStudioHarness, findByText, waitForElement } from '../support/studioHarness'
import {
  STORY_TASK_DONE_ADVANCED_NON_AUDIO,
  STORY_TASK_DONE_ENSEMBLE,
  STORY_TASK_DONE_SINGLE,
  STORY_TASK_DONE_WORKFLOW_BATCH,
} from '../support/fixtures'

const meta: Meta = {
  title: 'Pages/Results',
  parameters: {
    studioLayout: 'fullscreen',
  },
}

export default meta
type Story = StoryObj

export const PopulatedAndExpanded: Story = {
  render: () =>
    createStudioHarness(ResultsView, {
      route: '/results',
      setup: ({ task }) => {
        task.tasks = [
          STORY_TASK_DONE_SINGLE,
          STORY_TASK_DONE_ENSEMBLE,
          ...STORY_TASK_DONE_WORKFLOW_BATCH,
          STORY_TASK_DONE_ADVANCED_NON_AUDIO,
        ]
        task.focusedResultTaskId = STORY_TASK_DONE_WORKFLOW_BATCH[0]!.id
      },
    }),
}

export const EmptyNoResults: Story = {
  render: () =>
    createStudioHarness(ResultsView, {
      route: '/results',
      setup: ({ task }) => {
        task.tasks = []
      },
    }),
}

export const WithOrphanedEditorProjects: Story = {
  render: () =>
    createStudioHarness(ResultsView, {
      route: '/results',
      mock: {
        overrides: {
          list_orphaned_editor_projects: [
            { id: 'edit_orphan_1', name: 'Old Vocal Mix (Orphaned)', sourceTaskId: 'deleted-task-1', updatedAt: Date.now() - 86_400_000 },
            { id: 'edit_orphan_2', name: 'Live Take Draft', sourceTaskId: 'deleted-task-2', updatedAt: Date.now() - 172_800_000 },
          ],
        },
      },
      setup: ({ task }) => {
        task.tasks = [STORY_TASK_DONE_SINGLE, STORY_TASK_DONE_ENSEMBLE]
      },
    }),
}

export const BatchSelectionMode: Story = {
  render: PopulatedAndExpanded.render,
  play: async () => {
    const btn = await waitForElement(() => findByText(document, '[data-guide="result-management"] button', ['批量选择', 'Batch select', '批量']))
    btn?.click()
    await new Promise(r => setTimeout(r, 120))
    const rows = [...document.querySelectorAll<HTMLElement>('.result-row__main')]
    rows[0]?.click()
    rows[1]?.click()
  },
}

export const TriggeredRemoveConfirmDialog: Story = {
  render: () =>
    createStudioHarness(ResultsView, {
      route: '/results',
      setup: ({ task }) => {
        task.tasks = [STORY_TASK_DONE_SINGLE, STORY_TASK_DONE_ENSEMBLE]
      },
    }),
  play: async () => {
    const delBtn = await waitForElement(() => findByText(document, '.result-row button', ['移除', '删除', 'Remove', 'Delete']))
    delBtn?.click()
  },
}
