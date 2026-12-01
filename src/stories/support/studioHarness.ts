import { defineComponent, h, onBeforeUnmount, onMounted, ref, type Component } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { appRoutes } from '@/router/routes'
import { useAppStore } from '@/stores/app'
import { useBeginnerGuideStore } from '@/stores/beginnerGuide'
import { useEditorStore } from '@/stores/editor'
import { useEditorPlaybackStore } from '@/stores/editorPlayback'
import { useModelStore } from '@/stores/model'
import { useSettingsStore } from '@/stores/settings'
import { useTaskStore } from '@/stores/task'
import { useToastStore } from '@/stores/toast'
import { useUpdateStore } from '@/stores/update'
import { useWorkbenchStore } from '@/stores/workbench'
import { useWorkflowStore } from '@/stores/workflow'
import { useWorkflowNodeStore } from '@/stores/workflowNodes'
import { usePluginMarketplace } from '@/features/plugin-marketplace/composable'
import { installDefaultMockHandlers, resetDefaultEditorSessions } from './defaultMockHandlers'
import { resetMockTauri, setStoryTutorialFrameMode, type MockTauriConfig } from './tauriMockController'
import {
  STORY_APP_PATHS,
  STORY_APP_PATHS_MAC,
  STORY_CORE_VERSIONS_LATEST,
  STORY_ENV_CUDA,
  STORY_ENV_MAC_MLX,
  STORY_MODEL_PREFERENCES,
  STORY_MODELS,
  STORY_PLUGIN_MARKETPLACE,
  STORY_PLUGIN_NODES,
  STORY_RUNTIME_CUDA,
  STORY_RUNTIME_MAC_MLX,
  STORY_STORAGE_SUMMARY,
  STORY_TASK_DONE_SINGLE,
  STORY_WORKFLOWS,
} from './fixtures'

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

export const storyRouter = createRouter({
  history: createMemoryHistory(),
  routes: appRoutes,
})

export type StudioStoreBundle = {
  app: ReturnType<typeof useAppStore>
  settings: ReturnType<typeof useSettingsStore>
  model: ReturnType<typeof useModelStore>
  task: ReturnType<typeof useTaskStore>
  workflow: ReturnType<typeof useWorkflowStore>
  workflowNodes: ReturnType<typeof useWorkflowNodeStore>
  workbench: ReturnType<typeof useWorkbenchStore>
  update: ReturnType<typeof useUpdateStore>
  beginnerGuide: ReturnType<typeof useBeginnerGuideStore>
  editor: ReturnType<typeof useEditorStore>
  editorPlayback: ReturnType<typeof useEditorPlaybackStore>
  toast: ReturnType<typeof useToastStore>
  pluginMarket: ReturnType<typeof usePluginMarketplace>
}

export function getStudioStores(): StudioStoreBundle {
  return {
    app: useAppStore(),
    settings: useSettingsStore(),
    model: useModelStore(),
    task: useTaskStore(),
    workflow: useWorkflowStore(),
    workflowNodes: useWorkflowNodeStore(),
    workbench: useWorkbenchStore(),
    update: useUpdateStore(),
    beginnerGuide: useBeginnerGuideStore(),
    editor: useEditorStore(),
    editorPlayback: useEditorPlaybackStore(),
    toast: useToastStore(),
    pluginMarket: usePluginMarketplace(),
  }
}

export function resetAllStudioStores(options: { platform?: 'windows' | 'macos' | 'linux' } = {}) {
  const isMac = options.platform === 'macos'
  const s = getStudioStores()

  // Settings
  s.settings.initialized = true
  s.settings.appPaths = clone(isMac ? STORY_APP_PATHS_MAC : STORY_APP_PATHS)
  s.settings.modelDir = s.settings.appPaths.modelsDir
  s.settings.outputDir = s.settings.appPaths.outputsDir
  s.settings.scaleFactor = 1
  s.settings.developerMode = false
  s.settings.startupOnboardingSeen = true
  s.settings.beginnerGuideInvitationSeen = true
  s.settings.beginnerGuideProgress = { status: 'completed', step: 0 }
  s.settings.defaultDevice = 'auto'
  s.settings.defaultFormat = 'wav'
  s.settings.downloadSource = 'modelscope'
  s.settings.downloadMethod = 'aria2c'
  s.settings.maxConcurrentSeparations = 1
  s.settings.clearInputAfterSubmit = false
  s.settings.taskSystemNotifications = true
  s.settings.wavBitDepth = 'FLOAT'
  s.settings.flacBitDepth = 'PCM_24'
  s.settings.mp3BitRate = '320k'
  s.settings.m4aBitRate = '320k'
  s.settings.m4aCodec = 'aac'
  s.settings.proxyMode = 'system'
  s.settings.proxyUrl = ''
  s.settings.proxyBypass = ''
  s.settings.updateChannel = 'stable'
  s.settings.updateSource = 'auto'
  s.settings.updateEndpointOverride = ''
  s.settings.pluginSource = 'auto'
  s.settings.pluginViewMode = 'list'
  s.settings.clearModelDirMigrationState()

  // App
  s.app.envInfo = clone(isMac ? STORY_ENV_MAC_MLX : STORY_ENV_CUDA)
  s.app.envLoading = false
  s.app.envError = null
  s.app.envCheckedOnce = true
  s.app.workerEvents = []
  s.app.workerEventConnectionStatus = 'connected'
  s.app.workerEventConnectionError = ''
  s.app.lastError = null
  s.app.runtimeInfo = clone(isMac ? STORY_RUNTIME_MAC_MLX : STORY_RUNTIME_CUDA)
  s.app.runtimeInfoLoading = false
  s.app.runtimeInfoError = ''
  s.app.runtimeInfoFailure = null
  s.app.runtimeInstallTaskId = ''
  s.app.runtimeInstallStatus = 'idle'
  s.app.runtimeInstallBackend = null
  s.app.runtimeInstallMessage = ''
  s.app.runtimeInstallActivationValidation = null
  s.app.runtimeInstallLogs = []
  s.app.runtimeGpuProbeTaskId = ''
  s.app.runtimeGpuProbeStatus = 'idle'
  s.app.runtimeGpuProbeStage = ''
  s.app.runtimeGpuProbeError = null
  s.app.runtimeGpuProbeReport = null
  s.app.runtimeMaintenanceTaskId = ''
  s.app.runtimeMaintenanceStatus = 'idle'
  s.app.runtimeMaintenanceMode = 'rollback'
  s.app.runtimeMaintenanceError = null
  s.app.runtimeCoreVersions = clone(STORY_CORE_VERSIONS_LATEST)
  s.app.runtimeCoreVersionsLoading = false
  s.app.runtimeCoreUpdateTaskId = ''
  s.app.runtimeCoreUpdateStatus = 'idle'
  s.app.runtimeCoreUpdateMessage = ''
  s.app.runtimeCoreUpdateError = null
  s.app.runtimeCoreUpdateMode = 'update'
  s.app.runtimeCoreUpdateStage = ''
  s.app.runtimeEnvSizes = { cuda: 4_820_000_000, cpu: 1_150_000_000 }
  s.app.runtimeRollbackBytes = 640_000_000
  s.app.runtimeEnvSizesLoading = false
  s.app.runtimeEnvSizesError = ''
  s.app.runtimeIncompleteBackends = []
  s.app.runtimeHardwareInventory = null
  s.app.runtimeHardwareInventoryLoading = false
  s.app.runtimeHardwareInventoryError = null
  s.app.buildInfoVersion = '0.0.12'
  s.app.buildInfoVariant = isMac ? 'mlx' : 'cuda'
  s.app.buildInfoUpdateSupported = true

  // Update
  s.update.status = 'idle'
  s.update.currentVersion = '0.0.12'
  s.update.latestVersion = '0.0.12'
  s.update.releaseNotes = ''
  s.update.releaseDate = ''
  s.update.updateMessage = ''
  s.update.manualInstallUrl = ''
  s.update.selectedSource = 'github'
  s.update.error = ''
  s.update.lastCheckedAt = new Date().toISOString()
  s.update.availableUpdate = null
  s.update.deferredVersion = ''
  s.update.deferredAt = ''
  s.update.downloadDownloadedBytes = 0
  s.update.downloadTotalBytes = 0
  s.update.downloadSpeedBytesPerSecond = 0
  s.update.downloadLogs = []
  s.update.installErrorVisible = false
  s.update.installFailed = false
  s.update.restartRequired = false
  s.update.integrity = null
  s.update.integrityChecking = false
  s.update.integrityError = ''
  s.update.repairing = false

  // Beginner Guide
  s.beginnerGuide.phase = 'closed'
  s.beginnerGuide.pauseReason = 'page'
  s.beginnerGuide.navigating = false
  s.beginnerGuide.parameterSteps = []
  s.beginnerGuide.setPlatform(isMac)

  // Models
  s.model.initialized = true
  s.model.models = clone(STORY_MODELS)
  s.model.categories = ['Vocal', 'Multi-Stem', 'Restoration', 'Instrumental', 'Dialogue', 'Custom', 'Legacy']
  s.model.categoriesCn = ['人声', '多轨', '修复', '伴奏', '对话', '自定义', '旧版模型']
  s.model.modelDir = s.settings.modelDir
  s.model.debugStatus = null
  s.model.selectedModel = STORY_MODELS[0]!.name
  s.model.selectedInfo = clone(STORY_MODELS[0]!)
  s.model.isLoading = false
  s.model.modelsLoaded = true
  s.model.detailLoading = false
  s.model.error = null
  s.model.search = ''
  s.model.supportedOnly = false
  s.model.category = ''
  s.model.modelSource = 'all'
  s.model.modelViewMode = 'list'
  s.model.downloadStates = {}
  s.model.downloadErrors = {}
  s.model.downloadTasks = {}
  s.model.downloadQueue = []
  s.model.deleteTasks = {}
  s.model.modelStorageSummary = clone(STORY_STORAGE_SUMMARY)
  s.model.storageLoading = false
  s.model.modelPreferences = clone(STORY_MODEL_PREFERENCES)
  s.model.modelInferenceOverrides = {}
  s.model.resetCustomImportState()
  s.model.resetResidualCleanupState()

  // Tasks
  s.task.initialized = true
  s.task.tasks = [clone(STORY_TASK_DONE_SINGLE)]
  s.task.activeTaskId = null
  s.task.focusedResultTaskId = null
  s.task.focusedTaskId = null
  s.task.inputFiles = []
  s.task.inputAudioTracks = {}
  s.task.inputTrackSelection = {}
  s.task.audioTrackProbeState = {}
  s.task.audioTrackProbeErrors = {}
  s.task.audioTrackSelectionSupported = true
  s.task.separateRunMode = 'model'
  s.task.ensembleEnabled = false
  s.task.ensembleModels = []
  s.task.ensembleStem = 'Vocals'
  s.task.ensembleModelStems = {}
  s.task.ensembleType = 'avg_wave'
  s.task.ensembleWeights = {}
  s.task.separateTemporaryOutputDir = ''
  s.task.separateOutputLayout = 'folders'
  s.task.separateOutputNamingTemplate = ''
  s.task.separateCustomStemOrder = []
  s.task.selectedStems = ['Vocals', 'Instrumental']
  s.task.selectedStemsCleared = false
  s.task.modelListViewMode = 'list'
  s.task.modelListSortMode = 'usage'
  s.task.parameterMode = 'model'
  s.task.customParameterIntent = {}
  s.task.ttaOverride = undefined

  // Workflows & Workbench
  s.workflow.initialized = true
  s.workflow.workflows = clone(STORY_WORKFLOWS)
  s.workflow.selectedWorkflowId = STORY_WORKFLOWS[0]!.id
  s.workflow.nodeEditorOpenWorkflowId = ''
  s.workflow.simpleEditorOpenWorkflowId = ''
  s.workflow.isSaving = false
  s.workflow.recoveryBackupPath = ''
  s.workflow.lastMutationError = null
  s.workflow.applyEditorSnapshot({ revision: 1, editors: [] })
  s.workflowNodes.declarations = clone(STORY_PLUGIN_NODES)
  s.workflowNodes.loading = false
  s.workflowNodes.error = ''
  s.workbench.sessions = {}
  s.workbench.remoteJobs = {}

  // Editor & Playback
  s.editor.clearSession()
  s.editor.loading = false
  s.editor.saving = false
  s.editor.exporting = false
  s.editor.exportCancelling = false
  s.editor.exportProgress = null
  s.editor.lastExport = null
  s.editor.lastError = null
  s.editor.pluginStateDirty = false
  s.editor.pluginStateError = null
  s.editor.pluginStateUnavailable = false
  s.editorPlayback.reset()

  // Toast
  s.toast.toasts = []

  // Plugin Marketplace singleton composable
  s.pluginMarket.snapshot.value = clone(STORY_PLUGIN_MARKETPLACE)
  s.pluginMarket.inventoryRequested.value = true
  s.pluginMarket.updates.value = {}
  s.pluginMarket.loading.value = false
  s.pluginMarket.catalogLoading.value = false
  s.pluginMarket.error.value = ''
  s.pluginMarket.activities.value = []
  s.pluginMarket.updateBatch.value = null
  s.pluginMarket.logRecords.value = []

  return s
}

export type StudioHarnessOptions = {
  route?: string
  mock?: MockTauriConfig
  shell?: 'none' | 'main' | 'standalone-editor' | 'standalone-workflow'
  tutorialFrame?: boolean
  setup?: (stores: StudioStoreBundle) => void | Promise<void>
}

export function createStudioHarness(targetComponent: Component, options: StudioHarnessOptions = {}) {
  return defineComponent({
    name: 'StudioStoryHarness',
    inheritAttrs: false,
    setup(_, { attrs }) {
      const ready = ref(false)

      onMounted(async () => {
        installDefaultMockHandlers()
        resetDefaultEditorSessions()
        resetMockTauri(options.mock)
        setStoryTutorialFrameMode(options.tutorialFrame === true)
        const stores = resetAllStudioStores({ platform: options.mock?.platform })

        if (options.route) {
          await storyRouter.push(options.route)
          await storyRouter.isReady()
        }
        if (options.setup) {
          await options.setup(stores)
        }
        ready.value = true
      })

      onBeforeUnmount(() => {
        setStoryTutorialFrameMode(false)
      })

      return () => {
        if (!ready.value) return h('div', { class: 'sb-story-hydrating' })

        const inner = h(targetComponent, attrs)
        const shellMode = options.shell ?? 'main'
        if (shellMode === 'none') return inner

        if (shellMode === 'standalone-editor') {
          return h('div', { class: 'app-shell app-shell--editor app-shell--native-titlebar' }, [
            h('div', { class: 'app-body' }, [
              h('main', { class: 'app-content' }, [inner]),
            ]),
          ])
        }

        if (shellMode === 'standalone-workflow') {
          return h('div', { class: 'app-shell app-shell--editor app-shell--workflow-node-editor' }, [
            h('div', { class: 'app-body' }, [
              h('main', { class: 'app-content' }, [inner]),
            ]),
          ])
        }

        // Standard main-content studio frame (matches real App.vue page geometry & dark typography rules)
        return h('div', { class: 'app-shell app-shell--native-titlebar sb-page-shell' }, [
          h('div', { class: 'app-backdrop' }),
          h('div', { class: 'app-body sb-page-shell__body' }, [
            h('main', { id: 'main-content', class: 'app-content' }, [inner]),
          ]),
        ])
      }
    },
  })
}

/** Utility for Storybook play functions to wait for an element rendered after async mount. */
export async function waitForElement<T extends Element = HTMLElement>(
  selectorOrFinder: string | (() => T | null),
  timeoutMs = 3000,
): Promise<T | null> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const el = typeof selectorOrFinder === 'string'
      ? document.querySelector<T>(selectorOrFinder)
      : selectorOrFinder()
    if (el) return el
    await new Promise(resolve => setTimeout(resolve, 40))
  }
  return null
}

/** Find a button/element by matching text substring (works across zh-CN / en by accepting multiple patterns). */
export function findByText(
  root: ParentNode,
  selector: string,
  patterns: readonly (string | RegExp)[],
): HTMLElement | null {
  const candidates = [...root.querySelectorAll<HTMLElement>(selector)]
  for (const el of candidates) {
    const text = (el.textContent || el.getAttribute('aria-label') || el.getAttribute('title') || '').trim()
    if (patterns.some(p => (typeof p === 'string' ? text.includes(p) : p.test(text)))) {
      return el
    }
  }
  return null
}
