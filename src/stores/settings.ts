import { createLogger } from '@/utils/logger'
import { defineStore } from 'pinia'
import { computed, nextTick, ref, watch } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import {
  applyTheme,
  DEFAULT_THEME_ACCENT,
  DEFAULT_THEME_MODE,
  normalizeThemeAccent,
  type ThemeAccent,
  type ThemeMode,
} from '@/utils/theme'
import {
  applyScaleFactor,
  broadcastScaleFactor,
  DEFAULT_SCALE_FACTOR,
  listenForScaleFactor,
  normalizeScaleFactor,
  SCALE_FACTOR_MAX,
  SCALE_FACTOR_MIN,
  SCALE_FACTOR_STEP,
} from '@/utils/appZoom'
import i18n, { normalizeLocaleSetting, setLocale, type LocaleSetting } from '@/i18n'
import { isTauriRuntime, loadAppStore, saveAppStore } from '@/utils/appStore'
import { isMainTaskOwner } from '@/utils/taskOwner'
import { requestEditorExportPreference, type EditorExportPreference } from '@/features/editor/bootstrap'
import {
  DEFAULT_CONCURRENT_SEPARATIONS,
  MAX_CONCURRENT_SEPARATIONS,
  normalizeConcurrentSeparations,
} from '@/features/tasks/concurrency'
import type { EnvInfo } from '@/stores/app'
import { acceleratorLabel, availableAccelerators, isAcceleratorKind, workerDeviceForKind } from '@/utils/accelerators'
import { normalizeBeginnerGuideProgress, type BeginnerGuideProgress } from '@/features/onboarding/guide'

const studioLog = createLogger('ui.stores.settings')

type AppPathsPayload = {
  cliPath?: string
  cliPlatform?: 'windows' | 'macos' | 'linux' | null
  cliExtractAndRun?: boolean
  cliPathSupported?: boolean
  systemNotificationSupported?: boolean
  dataRoot: string
  settingsDir: string
  modelsDir: string
  outputsDir: string
  editorProjectsDir: string
  logsDir: string
  tempDir: string
}

export type ModelDirMigrationConflict = {
  sourcePath: string
  relativePath: string
  destinationPath: string
  existingSizeBytes: number
  incomingSizeBytes: number
  canOverwrite: boolean
  overwriteRequiredBytes: number
  diskAvailableBytes: number | null
}

export type PrepareModelDirChangePayload = {
  currentModelDir: string
  targetModelDir: string
  sameAsCurrent: boolean
  sourceDirExists: boolean
  targetDirExists: boolean
  targetDirEmpty: boolean
  fileCount: number
  totalBytes: number
  conflictCount: number
  minimumRequiredBytes: number
  canOverwrite: boolean
  diskAvailableBytes: number | null
  diskInsufficient: boolean
}

export type ModelDirMigrationResolution = 'overwrite' | 'skip' | 'abort'
export type ModelDirMigrationStatus = 'idle' | 'confirm' | 'running' | 'conflict' | 'ready_to_switch' | 'finalizing_cleanup' | 'success' | 'failed' | 'aborted'
export type ModelDirMigrationState = {
  status: ModelDirMigrationStatus
  taskId: string
  sourceModelDir: string
  targetModelDir: string
  previousModelDir: string
  totalFiles: number
  completedFiles: number
  totalBytes: number
  copiedBytes: number
  currentPath: string
  message: string
  skippedFiles: string[]
  overwrittenFiles: string[]
  cleanupFailedFiles: string[]
  ownershipUpdateFailed: boolean
  conflict: ModelDirMigrationConflict | null
  error: string
  preparation: PrepareModelDirChangePayload | null
  resolvingConflict: boolean
}

type StoredSettings = {
  themeMode?: ThemeMode
  themeAccent?: ThemeAccent
  scaleFactor?: number
  locale?: LocaleSetting
  animationsEnabled?: boolean
  developerMode?: boolean
  modelDir?: string
  outputDir?: string
  defaultDevice?: string
  defaultFormat?: string
  downloadSource?: string
  downloadMethod?: DownloadMethod
  maxConcurrentSeparations?: number
  clearInputAfterSubmit?: boolean
  taskSystemNotifications?: boolean
  wavBitDepth?: string
  flacBitDepth?: string
  mp3BitRate?: string
  m4aBitRate?: string
  m4aCodec?: string
  startupOnboardingSeen?: boolean
  pluginDefaultsPolicy?: 'auto' | 'review'
  startupOnboardingSeenVersion?: string
  beginnerGuideInvitationSeen?: boolean
  beginnerGuideProgress?: BeginnerGuideProgress
  proxyMode?: ProxyMode
  proxyUrl?: string
  proxyBypass?: string
  updateChannel?: UpdateChannel
  updateSource?: UpdateSource
  pluginSource?: 'auto' | 'github' | 'gitcode'
  pluginViewMode?: 'list' | 'card'
  updateEndpointOverride?: string
}

export type ProxyMode = 'system' | 'none' | 'custom'
export type DownloadMethod = 'aria2c' | 'urllib'
export type UpdateChannel = 'stable' | 'prerelease'
export type UpdateSource = 'auto' | 'github' | 'modelscope'

const DEFAULT_LOCALE: LocaleSetting = 'system'
const DEFAULT_DOWNLOAD_SOURCE = 'modelscope'
const DEFAULT_DOWNLOAD_METHOD: DownloadMethod = 'aria2c'
const DEFAULT_DEFAULT_DEVICE = 'auto'
const DEFAULT_DEFAULT_FORMAT = 'wav'
const DEFAULT_CLEAR_INPUT_AFTER_SUBMIT = true
const DEFAULT_PROXY_MODE: ProxyMode = 'system'
const DEFAULT_PROXY_URL = ''
const DEFAULT_UPDATE_CHANNEL: UpdateChannel = 'stable'

function displayModelDirPath(path: unknown): string {
  const value = String(path || '').trim()
  if (!value) return ''
  return value
    .replace(/^\\\\\?\\UNC\\/i, '\\\\')
    .replace(/^\\\\\?\\/, '')
    .replace(/^\/\/\?\/UNC\//i, '//')
    .replace(/^\/\/\?\//, '')
}

function normalizePrepareModelDirChangePayload(payload: PrepareModelDirChangePayload): PrepareModelDirChangePayload {
  return {
    ...payload,
    currentModelDir: displayModelDirPath(payload.currentModelDir),
    targetModelDir: displayModelDirPath(payload.targetModelDir),
  }
}

const DEFAULT_WAV_BIT_DEPTH = 'FLOAT'
const DEFAULT_FLAC_BIT_DEPTH = 'PCM_24'
const DEFAULT_MP3_BIT_RATE = '320k'
const DEFAULT_M4A_BIT_RATE = '512k'
const DEFAULT_M4A_CODEC = 'aac'

function normalizeMp3BitRate(value: unknown): string {
  const rate = String(value || '').trim().toLowerCase()
  return ['128k', '192k', '256k', '320k'].includes(rate) ? rate : DEFAULT_MP3_BIT_RATE
}

function normalizeM4aCodec(value: unknown): string {
  return String(value || '').trim().toLowerCase() === 'aac' ? 'aac' : DEFAULT_M4A_CODEC
}

function createEmptyModelDirMigrationState(): ModelDirMigrationState {
  return {
    status: 'idle',
    taskId: '',
    sourceModelDir: '',
    targetModelDir: '',
    previousModelDir: '',
    totalFiles: 0,
    completedFiles: 0,
    totalBytes: 0,
    copiedBytes: 0,
    currentPath: '',
    message: '',
    skippedFiles: [],
    overwrittenFiles: [],
    cleanupFailedFiles: [],
    ownershipUpdateFailed: false,
    conflict: null,
    error: '',
    preparation: null,
    resolvingConflict: false,
  }
}

function normalizeDownloadMethod(value: unknown): DownloadMethod {
  return value === 'urllib' ? 'urllib' : DEFAULT_DOWNLOAD_METHOD
}

function browserAppPaths(): AppPathsPayload {
  return {
    dataRoot: '',
    settingsDir: '',
    modelsDir: 'models',
    outputsDir: 'outputs',
    editorProjectsDir: 'editor-projects',
    logsDir: 'logs',
    tempDir: 'temp',
  }
}

export type AudioParams = {
  wavBitDepth: string
  flacBitDepth: string
  mp3BitRate: string
  m4aBitRate: string
  m4aCodec: string
}

/**
 * What the worker is told to run on: `auto`, `cpu`, or the device kind of an accelerator the runtime
 * reports (`cuda`, `xpu`, `npu`, `musa`, `mps`, `mlx`, ...). ROCm never appears here: a ROCm torch
 * build exposes its GPUs through the `cuda` device API. See getRuntimeDeviceConfig().
 */
export type RuntimeDeviceConfig = {
  device: string
  deviceIds: number[]
}

/** A pickable entry in the device dropdown. `type` is the UI kind, which does tell ROCm apart. */
export type DeviceOption = {
  label: string
  value: string
  type: string
  deviceIds?: number[]
}

/**
 * Keep a saved device choice while the runtime still provides its kind, even when the device is
 * momentarily unusable, so a driver hiccup does not silently reset the preference.
 */
function compatibleRuntimeDeviceSelection(selected: string, env?: EnvInfo | null): string {
  if (env?.torchAvailable !== true || !env.accelerators) return selected
  const kind = selected.split(':')[0]
  if (kind === 'auto' || kind === 'cpu') return selected
  // A ROCm build answers to both names: settings saved before ROCm had its own values used 'cuda'.
  const kinds = kind === 'cuda' || kind === 'rocm' ? ['cuda', 'rocm'] : [kind]
  return env.accelerators.some(accelerator => kinds.includes(accelerator.backend)) ? selected : 'auto'
}

export const useSettingsStore = defineStore('settings', () => {
  const initialized = ref(false)
  const appPaths = ref<AppPathsPayload | null>(null)
  const themeMode = ref<ThemeMode>(DEFAULT_THEME_MODE)
  const themeAccent = ref<ThemeAccent>(DEFAULT_THEME_ACCENT)
  const scaleFactor = ref(DEFAULT_SCALE_FACTOR)
  const locale = ref<LocaleSetting>(DEFAULT_LOCALE)
  const animationsEnabled = ref(true)
  const developerMode = ref(false)
  const modelDir = ref('')
  const outputDir = ref('')
  const defaultDevice = ref(DEFAULT_DEFAULT_DEVICE)
  const defaultFormat = ref(DEFAULT_DEFAULT_FORMAT)
  const downloadSource = ref(DEFAULT_DOWNLOAD_SOURCE)
  const downloadMethod = ref<DownloadMethod>(DEFAULT_DOWNLOAD_METHOD)
  const maxConcurrentSeparations = ref(DEFAULT_CONCURRENT_SEPARATIONS)
  const clearInputAfterSubmit = ref(DEFAULT_CLEAR_INPUT_AFTER_SUBMIT)
  const taskSystemNotifications = ref(false)
  const wavBitDepth = ref(DEFAULT_WAV_BIT_DEPTH)
  const flacBitDepth = ref(DEFAULT_FLAC_BIT_DEPTH)
  const mp3BitRate = ref(DEFAULT_MP3_BIT_RATE)
  const m4aBitRate = ref(DEFAULT_M4A_BIT_RATE)
  const m4aCodec = ref(DEFAULT_M4A_CODEC)
  const proxyMode = ref<ProxyMode>(DEFAULT_PROXY_MODE)
  const proxyUrl = ref(DEFAULT_PROXY_URL)
  const proxyBypass = ref('')
  const updateChannel = ref<UpdateChannel>(DEFAULT_UPDATE_CHANNEL)
  const updateSource = ref<UpdateSource>('auto')
  const pluginSource = ref<'auto' | 'github' | 'gitcode'>('auto')
  const pluginViewMode = ref<'list' | 'card'>('list')
  const updateEndpointOverride = ref('')
  const startupOnboardingSeen = ref(false)
  const pluginDefaultsPolicy = ref<'auto' | 'review'>('review')
  const beginnerGuideInvitationSeen = ref(false)
  const beginnerGuideProgress = ref(normalizeBeginnerGuideProgress(null))
  const modelDirMigrationState = ref<ModelDirMigrationState>(createEmptyModelDirMigrationState())

  const dataRoot = computed(() => appPaths.value?.dataRoot || '')
  const settingsDir = computed(() => appPaths.value?.settingsDir || '')
  const editorProjectsDir = computed(() => appPaths.value?.editorProjectsDir || '')
  const logsDir = computed(() => appPaths.value?.logsDir || '')
  const tempDir = computed(() => appPaths.value?.tempDir || '')
  const isModelDirMigrating = computed(() => ['running', 'conflict', 'ready_to_switch', 'finalizing_cleanup'].includes(modelDirMigrationState.value.status))
  const shouldShowStartupOnboarding = computed(() => initialized.value && !startupOnboardingSeen.value)

  const persistable = computed<StoredSettings>(() => ({
    themeMode: themeMode.value,
    themeAccent: themeAccent.value,
    scaleFactor: scaleFactor.value,
    locale: locale.value,
    animationsEnabled: animationsEnabled.value,
    developerMode: developerMode.value,
    modelDir: modelDir.value,
    outputDir: outputDir.value,
    defaultDevice: defaultDevice.value,
    defaultFormat: defaultFormat.value,
    downloadSource: downloadSource.value,
    downloadMethod: downloadMethod.value,
    maxConcurrentSeparations: maxConcurrentSeparations.value,
    clearInputAfterSubmit: clearInputAfterSubmit.value,
    taskSystemNotifications: taskSystemNotifications.value,
    wavBitDepth: wavBitDepth.value,
    flacBitDepth: flacBitDepth.value,
    mp3BitRate: normalizeMp3BitRate(mp3BitRate.value),
    m4aBitRate: m4aBitRate.value,
    m4aCodec: m4aCodec.value,
    startupOnboardingSeen: startupOnboardingSeen.value,
    pluginDefaultsPolicy: pluginDefaultsPolicy.value,
    beginnerGuideInvitationSeen: beginnerGuideInvitationSeen.value,
    beginnerGuideProgress: beginnerGuideProgress.value,
    proxyMode: proxyMode.value,
    proxyUrl: proxyUrl.value,
    proxyBypass: proxyBypass.value,
    updateChannel: updateChannel.value,
    updateSource: updateSource.value,
    pluginSource: pluginSource.value,
    pluginViewMode: pluginViewMode.value,
    updateEndpointOverride: updateEndpointOverride.value.trim() || undefined,
  }))

  let saveTimer: ReturnType<typeof setTimeout> | null = null
  let persistErrorReported = false
  let scaleApplyTimer: ReturnType<typeof setTimeout> | null = null

  // 防抖应用缩放：滑块位于它自身控制的 WebView 内，立即 setZoom 会在交互过程中
  // 改变滑块几何，导致指针位置重新映射、数值连跳两格。延迟到交互稳定后再缩放即可避免。
  function queueApplyScaleFactor(value: number) {
    if (scaleApplyTimer) clearTimeout(scaleApplyTimer)
    scaleApplyTimer = setTimeout(() => {
      scaleApplyTimer = null
      void applyScaleFactor(value)
        .then(() => broadcastScaleFactor(value))
        .catch((error) => studioLog.warn('Failed to apply scale factor', error))
    }, 140)
  }

  function queuePersist() {
    if (!initialized.value || !isMainTaskOwner()) return
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = setTimeout(() => {
      saveTimer = null
      void saveAppStore('app-settings', persistable.value).then(() => {
        persistErrorReported = false
      }).catch((error) => {
        if (persistErrorReported) return
        persistErrorReported = true
        studioLog.warn('Failed to persist app settings', error)
      })
    }, 80)
  }

  async function initialize() {
    if (initialized.value) return
    const [paths, stored] = await Promise.all([
      isTauriRuntime() ? invoke<AppPathsPayload>('get_app_paths') : Promise.resolve(browserAppPaths()),
      loadAppStore<StoredSettings>('app-settings'),
    ])

    appPaths.value = paths
    themeMode.value = stored?.themeMode || DEFAULT_THEME_MODE
    themeAccent.value = normalizeThemeAccent(stored?.themeAccent, DEFAULT_THEME_ACCENT)
    scaleFactor.value = normalizeScaleFactor(stored?.scaleFactor)
    locale.value = normalizeLocaleSetting(stored?.locale, DEFAULT_LOCALE)
    animationsEnabled.value = stored?.animationsEnabled ?? true
    developerMode.value = stored?.developerMode === true
    modelDir.value = (stored?.modelDir || paths.modelsDir).trim() || paths.modelsDir
    outputDir.value = (stored?.outputDir || paths.outputsDir).trim() || paths.outputsDir
    defaultDevice.value = stored?.defaultDevice || DEFAULT_DEFAULT_DEVICE
    defaultFormat.value = stored?.defaultFormat || DEFAULT_DEFAULT_FORMAT
    downloadSource.value = stored?.downloadSource || DEFAULT_DOWNLOAD_SOURCE
    downloadMethod.value = normalizeDownloadMethod(stored?.downloadMethod)
    maxConcurrentSeparations.value = normalizeConcurrentSeparations(stored?.maxConcurrentSeparations)
    clearInputAfterSubmit.value = stored?.clearInputAfterSubmit ?? DEFAULT_CLEAR_INPUT_AFTER_SUBMIT
    taskSystemNotifications.value = stored?.taskSystemNotifications === true
    wavBitDepth.value = stored?.wavBitDepth || DEFAULT_WAV_BIT_DEPTH
    flacBitDepth.value = stored?.flacBitDepth || DEFAULT_FLAC_BIT_DEPTH
    mp3BitRate.value = normalizeMp3BitRate(stored?.mp3BitRate)
    m4aBitRate.value = stored?.m4aBitRate || DEFAULT_M4A_BIT_RATE
    m4aCodec.value = normalizeM4aCodec(stored?.m4aCodec)
    proxyMode.value = (stored?.proxyMode && ['system', 'none', 'custom'].includes(stored.proxyMode))
      ? stored.proxyMode
      : DEFAULT_PROXY_MODE
    proxyUrl.value = stored?.proxyUrl || DEFAULT_PROXY_URL
    proxyBypass.value = stored?.proxyBypass || ''
    updateChannel.value = stored?.updateChannel === 'prerelease' ? 'prerelease' : DEFAULT_UPDATE_CHANNEL
    updateSource.value = stored?.updateSource === 'github' || stored?.updateSource === 'modelscope' ? stored.updateSource : 'auto'
    pluginSource.value = stored?.pluginSource === 'github' || stored?.pluginSource === 'gitcode' ? stored.pluginSource : 'auto'
    pluginViewMode.value = stored?.pluginViewMode === 'card' ? 'card' : 'list'
    updateEndpointOverride.value = String(stored?.updateEndpointOverride || '').trim()
    startupOnboardingSeen.value = stored?.startupOnboardingSeen === true
      || String(stored?.startupOnboardingSeenVersion || '').trim().length > 0
    pluginDefaultsPolicy.value = stored?.pluginDefaultsPolicy === 'auto' || stored?.pluginDefaultsPolicy === 'review'
      ? stored.pluginDefaultsPolicy : stored ? 'review' : 'auto'
    beginnerGuideInvitationSeen.value = stored?.beginnerGuideInvitationSeen === true
    beginnerGuideProgress.value = normalizeBeginnerGuideProgress(stored?.beginnerGuideProgress)
    const shouldPersistNormalizedSettings =
      !stored
      || typeof stored.startupOnboardingSeen !== 'boolean'
      || !['auto', 'review'].includes(stored.pluginDefaultsPolicy || '')
      || String(stored.startupOnboardingSeenVersion || '').trim().length > 0
      || (stored.mp3BitRate !== undefined && stored.mp3BitRate !== mp3BitRate.value)

    applyTheme(themeMode.value, themeAccent.value)
    await applyScaleFactor(scaleFactor.value).catch((error) => studioLog.warn('Failed to apply scale factor', error))
    if (isTauriRuntime()) {
      await listenForScaleFactor((value) => {
        void applyScaleFactor(value).catch((error) => studioLog.warn('Failed to apply scale factor', error))
      }).catch((error) => studioLog.warn('Failed to follow scale factor changes', error))
    }
    setLocale(locale.value)
    initialized.value = true
    if (shouldPersistNormalizedSettings) queuePersist()
    await syncProxyToBackend().catch((error) => studioLog.warn('Failed to sync proxy settings', error))
  }

  watch(themeMode, (value) => {
    applyTheme(value, themeAccent.value)
    queuePersist()
  })
  watch(themeAccent, (value) => {
    applyTheme(themeMode.value, value)
    queuePersist()
  })
  watch(scaleFactor, (value) => {
    const normalized = normalizeScaleFactor(value)
    if (normalized !== value) scaleFactor.value = normalized
    queueApplyScaleFactor(normalized)
    queuePersist()
  })
  watch(locale, (value) => {
    setLocale(value)
    queuePersist()
  })
  watch(animationsEnabled, () => {
    queuePersist()
  })
  watch(developerMode, async () => {
    if (!initialized.value || !isMainTaskOwner()) return
    try {
      await saveAppStore('app-settings', persistable.value)
    } catch (error) {
      studioLog.warn('Failed to persist app settings', error)
    }
  })
  watch(
    [
      modelDir,
      outputDir,
      defaultDevice,
      defaultFormat,
      downloadSource,
      downloadMethod,
      maxConcurrentSeparations,
      clearInputAfterSubmit,
      taskSystemNotifications,
      wavBitDepth,
      flacBitDepth,
      mp3BitRate,
      m4aBitRate,
      m4aCodec,
      proxyMode,
      proxyUrl,
      proxyBypass,
      updateChannel,
      updateSource,
      pluginSource,
      pluginViewMode,
      updateEndpointOverride,
      pluginDefaultsPolicy,
      beginnerGuideInvitationSeen,
      beginnerGuideProgress,
    ],
    () => queuePersist(),
    { deep: true },
  )

  watch(
    [proxyMode, proxyUrl, proxyBypass],
    () => {
      void syncProxyToBackend().catch((error) => studioLog.warn('Failed to sync proxy settings', error))
    },
  )

  async function syncProxyToBackend() {
    if (!initialized.value || !isTauriRuntime() || !isMainTaskOwner()) return
    await invoke('update_proxy_settings', {
      payload: {
        mode: proxyMode.value,
        url: proxyUrl.value,
        bypass: proxyBypass.value,
      },
    })
  }

  function deviceOptions(env?: EnvInfo | null): DeviceOption[] {
    const options: DeviceOption[] = [
      { label: 'Auto (优先使用可用显卡)', value: 'auto', type: 'auto' },
      { label: 'CPU', value: 'cpu', type: 'cpu', deviceIds: [0] },
    ]
    for (const accelerator of availableAccelerators(env)) {
      const label = acceleratorLabel(accelerator)
      // MPS and MLX address the whole Apple GPU and report no device ids.
      if (!accelerator.devices.length) {
        options.push({ label, value: accelerator.backend, type: accelerator.backend, deviceIds: [0] })
        continue
      }
      // Every card gets its own value; sharing one would pin inference to the first card.
      for (const device of accelerator.devices) {
        const memory = device.totalMemoryBytes
          ? ` · ${(device.totalMemoryBytes / 1024 / 1024 / 1024).toFixed(1)} GB`
          : ''
        options.push({
          label: device.name ? `${label} ${device.id}: ${device.name}${memory}` : `${label} ${device.id}`,
          value: `${accelerator.backend}:${device.id}`,
          type: accelerator.backend,
          deviceIds: [device.id],
        })
      }
    }
    return options
  }

  function getRuntimeDeviceConfig(env?: EnvInfo | null): RuntimeDeviceConfig {
    // A null live snapshot cannot confirm a saved GPU selection after switching interpreters.
    // Keep the preference for the next successful probe.
    if (env === null && defaultDevice.value !== 'cpu') return { device: 'auto', deviceIds: [0] }
    const selected = compatibleRuntimeDeviceSelection(defaultDevice.value, env)
    const [kind, rawId] = selected.split(':')
    if (kind === 'auto') return { device: env?.mlxAvailable ? 'mlx' : 'auto', deviceIds: [0] }
    if (kind === 'cpu' || kind === 'mps' || kind === 'mlx') return { device: kind, deviceIds: [0] }
    if (!isAcceleratorKind(kind, env)) return { device: 'auto', deviceIds: [0] }
    // A bare kind ('cuda', 'rocm', 'xpu') is what settings saved before per-device values.
    const id = rawId === undefined ? 0 : Number.parseInt(rawId, 10)
    return { device: workerDeviceForKind(kind), deviceIds: [Number.isFinite(id) && id >= 0 ? id : 0] }
  }

  function reconcileRuntimeDevice(env?: EnvInfo | null) {
    defaultDevice.value = compatibleRuntimeDeviceSelection(defaultDevice.value, env)
  }

  function getAudioParams(): Record<string, string | number> {
    return {
      wav_bit_depth: wavBitDepth.value,
      flac_bit_depth: flacBitDepth.value,
      mp3_bit_rate: normalizeMp3BitRate(mp3BitRate.value),
      m4a_bit_rate: m4aBitRate.value,
      m4a_codec: m4aCodec.value,
    }
  }

  async function pickModelDir() {
    return invoke<string | null>('pick_output_folder')
  }

  async function pickOutputDir() {
    const folder = await invoke<string | null>('pick_output_folder')
    if (folder) outputDir.value = folder
  }

  async function pickFolder() {
    return invoke<string | null>('pick_output_folder')
  }

  async function refreshModelDataAfterDirChange() {
    const { useModelStore } = await import('@/stores/model')
    const modelStore = useModelStore()
    try {
      await modelStore.loadModels()
    } catch (error) {
      studioLog.warn('Failed to refresh models after model directory change', error)
    }
    try {
      await modelStore.loadModelStorageSummary({ force: true })
    } catch (error) {
      studioLog.warn('Failed to refresh model storage after model directory change', error)
    }
    const selectedModelName = modelStore.selectedModel
    if (selectedModelName) {
      const nextSelected = modelStore.models.find((item) => item.name === selectedModelName) || null
      modelStore.selectedInfo = nextSelected
      if (nextSelected) {
        await modelStore.selectModel(selectedModelName).catch(() => {})
      }
    } else {
      modelStore.selectedInfo = null
    }
  }

  async function applyModelDirWithoutMigration(targetModelDir: string) {
    const previousModelDir = modelDir.value
    modelDir.value = displayModelDirPath(targetModelDir)
    try {
      await refreshModelDataAfterDirChange()
      return { targetModelDir }
    } catch (error) {
      modelDir.value = previousModelDir
      await refreshModelDataAfterDirChange().catch(() => {})
      throw error
    }
  }

  async function ensureModelDirectoryIdle() {
    const { useModelStore } = await import('@/stores/model')
    if (useModelStore().modelDirectoryBusy) throw new Error(i18n.global.t('settings.modelDirChangeBlocked'))
  }

  async function prepareModelDirChange(targetDir: string) {
    const payload = normalizePrepareModelDirChangePayload(await invoke<PrepareModelDirChangePayload>('prepare_model_dir_change', {
      payload: {
        currentModelDir: modelDir.value,
        targetModelDir: targetDir,
      },
    }))

    if (payload.sameAsCurrent) {
      return { outcome: 'noop' as const, payload }
    }

    // A config sync or download can start while the target directory is being checked.
    await ensureModelDirectoryIdle()
    if (payload.fileCount <= 0) {
      await applyModelDirWithoutMigration(payload.targetModelDir)
      return { outcome: 'switched' as const, payload }
    }

    modelDirMigrationState.value = {
      ...createEmptyModelDirMigrationState(),
      status: 'confirm',
      sourceModelDir: payload.currentModelDir,
      targetModelDir: payload.targetModelDir,
      previousModelDir: modelDir.value,
      totalFiles: payload.fileCount,
      totalBytes: payload.totalBytes,
      preparation: payload,
      message: '',
    }
    return { outcome: 'confirm' as const, payload }
  }

  function cancelModelDirChangeConfirmation() {
    modelDirMigrationState.value = createEmptyModelDirMigrationState()
  }

  async function confirmModelDirMigration() {
    await ensureModelDirectoryIdle()
    const preparation = modelDirMigrationState.value.preparation
    if (!preparation) {
      throw new Error('No model directory migration is pending confirmation')
    }
    const taskId = `model_dir_migration_${Date.now()}`
    modelDirMigrationState.value = {
      ...modelDirMigrationState.value,
      status: 'running',
      taskId,
      sourceModelDir: preparation.currentModelDir,
      targetModelDir: preparation.targetModelDir,
      previousModelDir: modelDir.value,
      totalFiles: preparation.fileCount,
      totalBytes: preparation.totalBytes,
      conflict: null,
      error: '',
      message: '正在复制模型目录',
      resolvingConflict: false,
    }
    try {
      await invoke('start_model_dir_migration', {
        payload: {
          taskId,
          currentModelDir: preparation.currentModelDir,
          targetModelDir: preparation.targetModelDir,
        },
      })
    } catch (error) {
      modelDirMigrationState.value = {
        ...modelDirMigrationState.value,
        status: 'confirm',
        taskId: '',
        message: '',
      }
      throw error
    }
  }

  async function resolveModelDirConflict(resolution: ModelDirMigrationResolution) {
    const taskId = modelDirMigrationState.value.taskId
    if (!taskId) {
      throw new Error('No model directory migration is waiting for conflict resolution')
    }
    modelDirMigrationState.value = {
      ...modelDirMigrationState.value,
      resolvingConflict: true,
    }
    const pendingState = modelDirMigrationState.value
    try {
      await invoke('respond_model_dir_migration_conflict', {
        payload: {
          taskId,
          resolution,
        },
      })
      if (modelDirMigrationState.value !== pendingState) return
      modelDirMigrationState.value = {
        ...modelDirMigrationState.value,
        status: 'running',
        conflict: null,
        resolvingConflict: false,
        message: resolution === 'overwrite'
          ? '已选择覆盖同名文件，正在继续复制'
          : resolution === 'skip'
            ? '已选择跳过同名文件，正在继续复制'
            : '正在终止模型目录迁移',
      }
    } catch (error) {
      if (modelDirMigrationState.value === pendingState) {
        modelDirMigrationState.value = { ...pendingState, resolvingConflict: false }
      }
      throw error
    }
  }

  async function finalizeModelDirSwitch(taskId: string, payload: any) {
    const previousModelDir = modelDirMigrationState.value.previousModelDir || modelDir.value
    const targetModelDir = displayModelDirPath(payload.targetModelDir || modelDirMigrationState.value.targetModelDir || '')
    modelDirMigrationState.value = {
      ...modelDirMigrationState.value,
      status: 'finalizing_cleanup',
      message: payload.message || '',
      currentPath: '',
      conflict: null,
      resolvingConflict: false,
      error: '',
    }
    modelDir.value = targetModelDir
    try {
      await saveAppStore('app-settings', persistable.value)
      await invoke('confirm_model_dir_migration_switch', {
        payload: { taskId },
      })
    } catch (error) {
      modelDir.value = previousModelDir
      await saveAppStore('app-settings', persistable.value).catch(() => {})
      await invoke('cancel_model_dir_migration', {
        payload: { taskId },
      }).catch(() => {})
      modelDirMigrationState.value = {
        ...modelDirMigrationState.value,
        status: 'failed',
        message: error instanceof Error ? error.message : String(error),
        error: error instanceof Error ? error.message : String(error),
        currentPath: '',
        resolvingConflict: false,
        conflict: null,
      }
    }
  }

  async function handleWorkerEvent(event: any) {
    const type = event?.type as string | undefined
    if (!type?.startsWith('model_dir_migration_')) return
    const payload = event?.payload || {}
    const taskId = String(event?.taskId || '')
    if (modelDirMigrationState.value.taskId && taskId && modelDirMigrationState.value.taskId !== taskId) return

    if (type === 'model_dir_migration_started') {
      modelDirMigrationState.value = {
        ...modelDirMigrationState.value,
        status: 'running',
        taskId,
        sourceModelDir: displayModelDirPath(payload.sourceModelDir || modelDirMigrationState.value.sourceModelDir),
        targetModelDir: displayModelDirPath(payload.targetModelDir || modelDirMigrationState.value.targetModelDir),
        totalFiles: Number(payload.totalFiles || modelDirMigrationState.value.totalFiles || 0),
        completedFiles: Number(payload.completedFiles || 0),
        totalBytes: Number(payload.totalBytes || modelDirMigrationState.value.totalBytes || 0),
        copiedBytes: Number(payload.copiedBytes || 0),
        currentPath: displayModelDirPath(payload.currentPath || ''),
        message: payload.message || '',
        conflict: null,
        error: '',
        resolvingConflict: false,
      }
      return
    }

    if (type === 'model_dir_migration_progress') {
      modelDirMigrationState.value = {
        ...modelDirMigrationState.value,
        status: 'running',
        taskId,
        completedFiles: Number(payload.completedFiles || 0),
        totalFiles: Number(payload.totalFiles || modelDirMigrationState.value.totalFiles || 0),
        totalBytes: Number(payload.totalBytes || modelDirMigrationState.value.totalBytes || 0),
        copiedBytes: Number(payload.copiedBytes || 0),
        currentPath: displayModelDirPath(payload.currentPath || ''),
        message: payload.message || '',
        skippedFiles: Array.isArray(payload.skippedFiles) ? payload.skippedFiles : modelDirMigrationState.value.skippedFiles,
        overwrittenFiles: Array.isArray(payload.overwrittenFiles) ? payload.overwrittenFiles : modelDirMigrationState.value.overwrittenFiles,
        conflict: null,
        resolvingConflict: false,
      }
      return
    }

    if (type === 'model_dir_migration_conflict') {
      modelDirMigrationState.value = {
        ...modelDirMigrationState.value,
        status: 'conflict',
        taskId,
        completedFiles: Number(payload.completedFiles || modelDirMigrationState.value.completedFiles || 0),
        totalFiles: Number(payload.totalFiles || modelDirMigrationState.value.totalFiles || 0),
        totalBytes: Number(payload.totalBytes || modelDirMigrationState.value.totalBytes || 0),
        copiedBytes: Number(payload.copiedBytes ?? modelDirMigrationState.value.copiedBytes),
        currentPath: displayModelDirPath(payload.currentPath || ''),
        message: payload.message || '',
        conflict: payload.conflict ? { ...payload.conflict, sourcePath: displayModelDirPath(payload.conflict.sourcePath), destinationPath: displayModelDirPath(payload.conflict.destinationPath) } : null,
        resolvingConflict: false,
      }
      return
    }

    if (type === 'model_dir_migration_ready_to_switch') {
      modelDirMigrationState.value = {
        ...modelDirMigrationState.value,
        status: 'ready_to_switch',
        taskId,
        completedFiles: Number(payload.completedFiles || modelDirMigrationState.value.totalFiles || 0),
        totalFiles: Number(payload.totalFiles || modelDirMigrationState.value.totalFiles || 0),
        totalBytes: Number(payload.totalBytes || modelDirMigrationState.value.totalBytes || 0),
        copiedBytes: Number(payload.copiedBytes ?? modelDirMigrationState.value.copiedBytes),
        currentPath: '',
        message: payload.message || '',
        skippedFiles: Array.isArray(payload.skippedFiles) ? payload.skippedFiles : modelDirMigrationState.value.skippedFiles,
        overwrittenFiles: Array.isArray(payload.overwrittenFiles) ? payload.overwrittenFiles : modelDirMigrationState.value.overwrittenFiles,
        conflict: null,
        resolvingConflict: false,
      }
      if (isMainTaskOwner()) await finalizeModelDirSwitch(taskId, payload)
      return
    }

    if (type === 'model_dir_migration_done') {
      modelDirMigrationState.value = {
        ...modelDirMigrationState.value,
        status: 'success',
        taskId,
        sourceModelDir: displayModelDirPath(payload.sourceModelDir || modelDirMigrationState.value.sourceModelDir),
        targetModelDir: displayModelDirPath(payload.targetModelDir || modelDirMigrationState.value.targetModelDir),
        completedFiles: Number(payload.completedFiles || modelDirMigrationState.value.completedFiles || 0),
        totalFiles: Number(payload.totalFiles || modelDirMigrationState.value.totalFiles || 0),
        totalBytes: Number(payload.totalBytes || modelDirMigrationState.value.totalBytes || 0),
        copiedBytes: Number(payload.copiedBytes ?? modelDirMigrationState.value.copiedBytes),
        currentPath: '',
        message: payload.message || '',
        skippedFiles: Array.isArray(payload.skippedFiles) ? payload.skippedFiles : [],
        overwrittenFiles: Array.isArray(payload.overwrittenFiles) ? payload.overwrittenFiles : [],
        cleanupFailedFiles: Array.isArray(payload.cleanupFailedFiles) ? payload.cleanupFailedFiles : [],
        ownershipUpdateFailed: payload.ownershipUpdateFailed === true,
        conflict: null,
        error: '',
        resolvingConflict: false,
      }
      modelDir.value = displayModelDirPath(payload.targetModelDir || modelDirMigrationState.value.targetModelDir)
      if (isMainTaskOwner()) {
        await refreshModelDataAfterDirChange()
      }
      return
    }

    if (type === 'model_dir_migration_failed') {
      modelDirMigrationState.value = {
        ...modelDirMigrationState.value,
        status: 'failed',
        taskId,
        currentPath: '',
        message: payload.message || '',
        error: payload.message || '',
        conflict: null,
        resolvingConflict: false,
      }
      return
    }

    if (type === 'model_dir_migration_aborted') {
      modelDirMigrationState.value = {
        ...modelDirMigrationState.value,
        status: 'aborted',
        taskId,
        currentPath: '',
        message: payload.message || '',
        error: '',
        conflict: null,
        resolvingConflict: false,
      }
    }
  }

  function clearModelDirMigrationState() {
    modelDirMigrationState.value = createEmptyModelDirMigrationState()
  }

  async function markStartupOnboardingCompleted() {
    if (beginnerGuideProgress.value.status === 'unseen') beginnerGuideProgress.value = { status: 'pending', step: 0 }
    startupOnboardingSeen.value = true
    if (isMainTaskOwner()) await saveAppStore('app-settings', persistable.value)
  }

  async function saveEditorExportPreference(preference: EditorExportPreference) {
    const targets = {
      wavBitDepth: { value: wavBitDepth, allowed: ['PCM_16', 'PCM_24', 'FLOAT'] },
      flacBitDepth: { value: flacBitDepth, allowed: ['PCM_16', 'PCM_24'] },
      mp3BitRate: { value: mp3BitRate, allowed: ['128k', '192k', '256k', '320k'] },
      m4aBitRate: { value: m4aBitRate, allowed: ['128k', '192k', '256k', '320k', '512k'] },
    }
    const entries = Object.entries(preference) as [keyof EditorExportPreference, string][]
    if (entries.some(([key, value]) => !targets[key]?.allowed.includes(value))) throw new Error('Invalid export quality')
    if (!initialized.value) throw new Error('Settings are not initialized')
    const owner = isMainTaskOwner()
    if (!owner) await requestEditorExportPreference(preference)
    for (const [key, value] of entries) targets[key].value.value = value
    if (!owner) return
    // Flush the main window's current settings before acknowledging the export.
    await nextTick()
    if (saveTimer) {
      clearTimeout(saveTimer)
      saveTimer = null
    }
    await saveAppStore('app-settings', persistable.value)
  }

  async function savePluginSourcePreference(value: 'auto' | 'github' | 'gitcode') {
    if (!initialized.value || !isMainTaskOwner()) throw new Error('Plugin source settings are unavailable')
    const previous = pluginSource.value
    pluginSource.value = value
    await nextTick()
    if (saveTimer) {
      clearTimeout(saveTimer)
      saveTimer = null
    }
    try {
      await saveAppStore('app-settings', persistable.value)
    } catch (error) {
      pluginSource.value = previous
      throw error
    }
  }

  return {
    initialized,
    appPaths,
    dataRoot,
    settingsDir,
    editorProjectsDir,
    logsDir,
    tempDir,
    isModelDirMigrating,
    shouldShowStartupOnboarding,
    themeMode,
    themeAccent,
    scaleFactor,
    locale,
    animationsEnabled,
    developerMode,
    modelDir,
    outputDir,
    defaultDevice,
    defaultFormat,
    downloadSource,
    downloadMethod,
    maxConcurrentSeparations,
    clearInputAfterSubmit,
    taskSystemNotifications,
    MAX_CONCURRENT_SEPARATIONS,
    SCALE_FACTOR_MIN,
    SCALE_FACTOR_MAX,
    SCALE_FACTOR_STEP,
    wavBitDepth,
    flacBitDepth,
    mp3BitRate,
    m4aBitRate,
    m4aCodec,
    proxyMode,
    proxyUrl,
    proxyBypass,
    syncProxyToBackend,
    updateChannel,
    updateSource,
    pluginSource,
    pluginViewMode,
    updateEndpointOverride,
    startupOnboardingSeen,
    pluginDefaultsPolicy,
    beginnerGuideInvitationSeen,
    beginnerGuideProgress,
    modelDirMigrationState,
    initialize,
    markStartupOnboardingCompleted,
    saveEditorExportPreference,
    savePluginSourcePreference,
    pickModelDir,
    pickOutputDir,
    pickFolder,
    prepareModelDirChange,
    cancelModelDirChangeConfirmation,
    confirmModelDirMigration,
    resolveModelDirConflict,
    clearModelDirMigrationState,
    handleWorkerEvent,
    deviceOptions,
    reconcileRuntimeDevice,
    getRuntimeDeviceConfig,
    getAudioParams,
  }
})
