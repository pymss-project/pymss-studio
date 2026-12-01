import type { Meta, StoryObj } from '@storybook/vue3-vite'
import SeparateView from '@/views/SeparateView.vue'
import { createStudioHarness, findByText, waitForElement } from '../support/studioHarness'
import {
  STORY_AUDIO_TRACKS,
  STORY_MODELS,
  STORY_RUNTIME_MISSING,
  STORY_TASK_CANCELLED,
  STORY_TASK_DONE_SINGLE,
  STORY_TASK_DONE_WORKFLOW_BATCH,
  STORY_TASK_FAILED_OOM,
  STORY_TASK_QUEUED,
  STORY_TASK_RUNNING,
} from '../support/fixtures'

const meta: Meta = {
  title: 'Pages/Separate',
  parameters: {
    studioLayout: 'fullscreen',
  },
}

export default meta
type Story = StoryObj

export const ReadySingleModelList: Story = {
  render: () =>
    createStudioHarness(SeparateView, {
      route: '/',
      setup: ({ task, model }) => {
        model.selectedModel = STORY_MODELS[1]!.name
        model.selectedInfo = STORY_MODELS[1]!
        task.modelListViewMode = 'list'
        task.inputFiles = ['D:/Music/Midnight_City.flac', 'D:/Videos/Live_Concert_4K.mkv']
        task.inputAudioTracks = { 'D:/Videos/Live_Concert_4K.mkv': STORY_AUDIO_TRACKS }
        task.inputTrackSelection = { 'D:/Videos/Live_Concert_4K.mkv': [0, 1] }
        task.selectedStems = ['Lead Vocals', 'Backing Vocals', 'Instrumental', 'Drums']
      },
    }),
}

export const ReadySingleModelCardView: Story = {
  render: () =>
    createStudioHarness(SeparateView, {
      route: '/',
      setup: ({ task }) => {
        task.modelListViewMode = 'card'
        task.inputFiles = ['D:/Music/Midnight_City.flac']
        task.separateOutputLayout = 'flat'
      },
    }),
}

export const ReadyInputAndValidationWarnings: Story = {
  render: () =>
    createStudioHarness(SeparateView, {
      route: '/',
      setup: ({ task, model }) => {
        model.selectedModel = STORY_MODELS[4]!.name // not downloaded
        model.selectedInfo = STORY_MODELS[4]!
        task.inputFiles = ['D:/Videos/Broken_Container.mkv', 'D:/Videos/Probing_Stream.mp4']
        task.audioTrackProbeState = {
          'D:/Videos/Broken_Container.mkv': 'failed',
          'D:/Videos/Probing_Stream.mp4': 'loading',
        }
        task.audioTrackProbeErrors = {
          'D:/Videos/Broken_Container.mkv': 'ffprobe exited with code 1: invalid moov atom',
        }
        task.separateTemporaryOutputDir = 'invalid-relative-path/con'
        task.selectedStems = []
        task.selectedStemsCleared = true
      },
    }),
}

export const ReadyNoModelsPreparation: Story = {
  render: () =>
    createStudioHarness(SeparateView, {
      route: '/',
      setup: ({ model }) => {
        model.models = STORY_MODELS.map(m => ({ ...m, downloaded: false }))
        model.selectedModel = ''
        model.selectedInfo = null
      },
    }),
}

export const ReadyNoModelsRuntimeMissing: Story = {
  render: () =>
    createStudioHarness(SeparateView, {
      route: '/',
      mock: { overrides: { runtime_info: STORY_RUNTIME_MISSING } },
      setup: ({ app, model }) => {
        app.runtimeInfo = STORY_RUNTIME_MISSING
        model.models = STORY_MODELS.map(m => ({ ...m, downloaded: false }))
        model.selectedModel = ''
        model.selectedInfo = null
      },
    }),
}

export const ReadyEnsembleMode: Story = {
  render: () =>
    createStudioHarness(SeparateView, {
      route: '/',
      setup: ({ task }) => {
        task.separateRunMode = 'model'
        task.ensembleEnabled = true
        task.ensembleModels = ['BS-Roformer-Viperx-1297', 'MelBand-Roformer-Karaoke-Aufr33']
        task.ensembleStem = 'Vocals'
        task.ensembleModelStems = {
          'BS-Roformer-Viperx-1297': 'Vocals',
          'MelBand-Roformer-Karaoke-Aufr33': 'Lead Vocals',
        }
        task.ensembleWeights = {
          'BS-Roformer-Viperx-1297': 1.2,
          'MelBand-Roformer-Karaoke-Aufr33': 0.8,
        }
        task.inputFiles = ['D:/Music/Midnight_City.flac']
      },
    }),
}

export const TriggeredEnsembleConfigModal: Story = {
  render: ReadyEnsembleMode.render,
  play: async () => {
    const btn = await waitForElement(() => findByText(document, 'button', ['配置融合', 'Configure', '权重']))
    btn?.click()
  },
}

export const ReadyWorkflowMode: Story = {
  render: () =>
    createStudioHarness(SeparateView, {
      route: '/?mode=workflow',
      setup: ({ task }) => {
        task.separateRunMode = 'workflow'
        task.inputFiles = ['D:/Music/Midnight_City.flac']
      },
    }),
}

export const RunningSingleAndBatch: Story = {
  render: () =>
    createStudioHarness(SeparateView, {
      route: '/',
      setup: ({ task }) => {
        task.tasks = [STORY_TASK_RUNNING, STORY_TASK_QUEUED]
        task.activeTaskId = STORY_TASK_RUNNING.id
        task.focusedTaskId = STORY_TASK_RUNNING.id
      },
    }),
}

export const TerminalDoneWithAudioPreview: Story = {
  render: () =>
    createStudioHarness(SeparateView, {
      route: '/',
      setup: ({ task }) => {
        task.tasks = [STORY_TASK_DONE_SINGLE, ...STORY_TASK_DONE_WORKFLOW_BATCH]
        task.focusedTaskId = STORY_TASK_DONE_SINGLE.id
      },
    }),
}

export const TerminalFailedWithRecoveryActions: Story = {
  render: () =>
    createStudioHarness(SeparateView, {
      route: '/',
      setup: ({ task }) => {
        task.tasks = [STORY_TASK_FAILED_OOM]
        task.focusedTaskId = STORY_TASK_FAILED_OOM.id
      },
    }),
}

export const TerminalCancelledStage: Story = {
  render: () =>
    createStudioHarness(SeparateView, {
      route: '/',
      setup: ({ task }) => {
        task.tasks = [STORY_TASK_CANCELLED]
        task.focusedTaskId = STORY_TASK_CANCELLED.id
      },
    }),
}

export const TriggeredInferenceSettingsModal: Story = {
  render: () =>
    createStudioHarness(SeparateView, {
      route: '/',
      setup: ({ task }) => {
        task.parameterMode = 'custom'
        task.inputFiles = ['D:/Music/Midnight_City.flac']
      },
    }),
  play: async () => {
    const trigger = await waitForElement<HTMLButtonElement>('.rail-card__more')
    trigger?.click()
  },
}

export const TriggeredNamingRuleModal: Story = {
  render: () =>
    createStudioHarness(SeparateView, {
      route: '/',
      setup: ({ task }) => {
        task.separateOutputNamingTemplate = '{index}_{input}_{stem}'
        task.selectedStems = ['Vocals', 'Instrumental']
      },
    }),
  play: async () => {
    const trigger = await waitForElement<HTMLButtonElement>('.naming-summary')
    trigger?.click()
  },
}

export const TriggeredBatchQueueModal: Story = {
  render: () =>
    createStudioHarness(SeparateView, {
      route: '/',
      setup: ({ task }) => {
        task.tasks = [STORY_TASK_RUNNING, STORY_TASK_QUEUED, STORY_TASK_DONE_SINGLE, STORY_TASK_FAILED_OOM, STORY_TASK_CANCELLED]
        task.activeTaskId = STORY_TASK_RUNNING.id
        task.focusedTaskId = STORY_TASK_RUNNING.id
      },
    }),
  play: async () => {
    const trigger = await waitForElement<HTMLButtonElement>('[data-guide="task-queue"]')
    trigger?.click()
  },
}

export const TriggeredTaskLogModal: Story = {
  render: () =>
    createStudioHarness(SeparateView, {
      route: '/',
      setup: ({ task }) => {
        task.tasks = [STORY_TASK_FAILED_OOM]
        task.focusedTaskId = STORY_TASK_FAILED_OOM.id
      },
    }),
  play: async () => {
    const btn = await waitForElement(() => findByText(document, 'button', ['日志', 'Logs']))
    btn?.click()
  },
}
