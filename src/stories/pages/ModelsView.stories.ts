import type { Meta, StoryObj } from '@storybook/vue3-vite'
import ModelsView from '@/views/ModelsView.vue'
import { createStudioHarness, findByText, waitForElement } from '../support/studioHarness'
import {
  STORY_DELETE_TASK,
  STORY_DOWNLOAD_TASKS,
  STORY_MODEL_DEBUG_STATUS,
  STORY_MODELS,
  STORY_STORAGE_SUMMARY,
} from '../support/fixtures'

const meta: Meta = {
  title: 'Pages/Models',
  parameters: {
    studioLayout: 'fullscreen',
  },
}

export default meta
type Story = StoryObj

function seedRichModelCatalog(model: ReturnType<typeof import('@/stores/model').useModelStore>) {
  model.debugStatus = STORY_MODEL_DEBUG_STATUS
  model.downloadTasks = { ...STORY_DOWNLOAD_TASKS }
  model.downloadStates = {
    'SCNet-XL-Instrumental-v2': 'downloading',
    'MDX23C-8KFFT-InstVoc-HQ': 'error',
    'BandIt-Plus-DnR-Speech': 'paused',
  }
  model.downloadQueue = ['Experimental-Apollo-Restore-Debug']
  model.deleteTasks = { 'UVR-DeEcho-DeReverb-VR': STORY_DELETE_TASK }
  model.modelInferenceOverrides = {
    'BS-Roformer-Viperx-1297': { chunk_size: 352800, overlap_size: 88200 },
  }
}

export const CatalogListViewAllStates: Story = {
  render: () =>
    createStudioHarness(ModelsView, {
      route: '/models',
      setup: ({ model }) => {
        model.modelViewMode = 'list'
        seedRichModelCatalog(model)
      },
    }),
}

export const CatalogCardViewAllStates: Story = {
  render: () =>
    createStudioHarness(ModelsView, {
      route: '/models',
      setup: ({ model }) => {
        model.modelViewMode = 'card'
        seedRichModelCatalog(model)
      },
    }),
}

export const LoadingSkeleton: Story = {
  render: () =>
    createStudioHarness(ModelsView, {
      route: '/models',
      mock: { overrides: { list_models: () => new Promise(() => {}) } },
      setup: ({ model }) => {
        model.models = []
        model.modelsLoaded = false
        model.isLoading = true
      },
    }),
}

export const SearchFilterEmpty: Story = {
  render: () =>
    createStudioHarness(ModelsView, {
      route: '/models',
      setup: ({ model }) => {
        model.search = 'nonexistent-model-xyz'
      },
    }),
}

export const CustomModelsEmptySupported: Story = {
  render: () =>
    createStudioHarness(ModelsView, {
      route: '/models',
      setup: ({ model }) => {
        model.models = STORY_MODELS.filter(m => m.source !== 'user')
        model.modelSource = 'user'
      },
    }),
}

export const BatchSelectionMode: Story = {
  render: () =>
    createStudioHarness(ModelsView, {
      route: '/models',
      setup: ({ model }) => {
        model.modelViewMode = 'list'
      },
    }),
  play: async () => {
    const batchBtn = await waitForElement<HTMLButtonElement>('[data-guide="model-batch"]')
    batchBtn?.click()
    await new Promise(r => setTimeout(r, 120))
    const cards = [...document.querySelectorAll<HTMLElement>('.model-card')]
    cards[0]?.click()
    cards[4]?.click()
  },
}

export const TriggeredModelDetailModal: Story = {
  render: () =>
    createStudioHarness(ModelsView, {
      route: '/models',
      setup: ({ model }) => {
        seedRichModelCatalog(model)
      },
    }),
  play: async () => {
    const card = await waitForElement<HTMLElement>('.model-card')
    card?.click()
  },
}

export const TriggeredSingleParameterEditorModal: Story = {
  render: () =>
    createStudioHarness(ModelsView, {
      route: '/models?parameters=BS-Roformer-Viperx-1297',
      setup: ({ model }) => {
        model.modelInferenceOverrides = {
          'BS-Roformer-Viperx-1297': { chunk_size: 352800 },
        }
      },
    }),
}

export const TriggeredBatchParameterEditorModal: Story = {
  render: () =>
    createStudioHarness(ModelsView, {
      route: '/models',
    }),
  play: async () => {
    const batchBtn = await waitForElement<HTMLButtonElement>('[data-guide="model-batch"]')
    batchBtn?.click()
    await new Promise(r => setTimeout(r, 100))
    const cards = [...document.querySelectorAll<HTMLElement>('.model-card')]
    cards[0]?.click()
    cards[1]?.click()
    await new Promise(r => setTimeout(r, 120))
    const editBtn = findByText(document, 'button', ['批量修改参数', 'Batch Edit', '批量编辑', 'Edit parameters'])
    editBtn?.click()
  },
}

export const TriggeredStorageManagerDrawer: Story = {
  render: () =>
    createStudioHarness(ModelsView, {
      route: '/models',
      setup: ({ model }) => {
        model.modelStorageSummary = STORY_STORAGE_SUMMARY
      },
    }),
  play: async () => {
    const storageBtn = await waitForElement(() => findByText(document, '[data-guide="model-management"] button', ['空间管理', '存储管理', 'Storage']))
    storageBtn?.click()
  },
}

export const TriggeredCustomModelImportDialog: Story = {
  render: () =>
    createStudioHarness(ModelsView, {
      route: '/models',
    }),
  play: async () => {
    const btn = await waitForElement(() => findByText(document, 'button', ['导入自定义模型', 'Import Custom', '导入模型']))
    btn?.click()
  },
}

export const TriggeredDownloadDetailModal: Story = {
  render: () =>
    createStudioHarness(ModelsView, {
      route: '/models',
      setup: ({ model }) => {
        seedRichModelCatalog(model)
      },
    }),
  play: async () => {
    const detailBtn = await waitForElement(() => findByText(document, '.model-card button', ['详情', 'Details', '查看']))
    detailBtn?.click()
  },
}
