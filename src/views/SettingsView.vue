<script setup lang="ts">
import { vSliderA11y } from '@/directives/sliderAccessibility'
import RuntimeCorePlanDetails from '@/components/RuntimeCorePlanDetails.vue'
import RuntimeCliSettings from '@/components/RuntimeCliSettings.vue'
import ExternalRuntimeDialog, { type ExternalRuntimeTarget } from '@/components/ExternalRuntimeDialog.vue'
import TaskLogConsole from '@/components/TaskLogConsole.vue'
import InferenceParameterHelp from '@/components/InferenceParameterHelp.vue'
import { useBeginnerGuideStore } from '@/stores/beginnerGuide'
import { computed, h, nextTick, onMounted, ref, watch } from 'vue'
import { storeToRefs } from 'pinia'
import { useI18n } from 'vue-i18n'
import { useNumberInputAccessibility } from '@/composables/useNumberInputAccessibility'
import { useRoute, useRouter } from 'vue-router'
import { useDialog, useMessage } from 'naive-ui'
import { invoke } from '@tauri-apps/api/core'
import { open } from '@tauri-apps/plugin-shell'
import packageMeta from '../../package.json'
import appLogo from '@/assets/app-logo-symbol-canvas.png'
import { SYSTEM_LOCALE, setLocale, type LocaleSetting } from '@/i18n'
import { useSettingsStore } from '@/stores/settings'
import { useAppStore, type InstalledRuntime, type RuntimeBackend, type RuntimeCoreMode, type RuntimeCorePlan, type RuntimeInstallPlan, type RuntimeInstallOptions } from '@/stores/app'
import { knownRuntimeErrorSummary, runtimeErrorCode, runtimeErrorDetails, runtimeErrorSummary } from '@/utils/runtimeErrors'
import { focusUpdateTarget, useUpdateAvailability } from '@/composables/useUpdateAvailability'
import { useUpdateStore } from '@/stores/update'
import {
  detectRuntimePlatform,
  recommendedRuntimeBackend,
  runtimeAcceleratorReady,
  runtimeEnvironmentForBackend,
  runtimeManifestStatus,
  runtimeLoadError,
  runtimeBackendLabel as runtimeBackendName,
  runtimeSizeHint,
  runtimeGpuReportForEnvironment,
  runtimeGpuStatus,
  isKnownRuntimeBackend,
  rocmDeviceTargets, rocmDefaultDeviceIds, rocmProfileSelectable, rocmPreferredProfileId, rocmInstallAction, rocmStableDeviceIds, rocmSupportNotice,
  runtimeInstallPlanMatches, runtimeInstallOptionsFromPlan,
} from '@/utils/runtime'
import { useModelStore } from '@/stores/model'
import { useTaskStore } from '@/stores/task'
import { normalizeConcurrentSeparations } from '@/features/tasks/concurrency'
import { describeTaskReminder, prepareTaskNotifications, showTaskNotification } from '@/features/tasks/reminders'
import { formatByteCount, formatBytes } from '@/utils/format'
import { acceleratorSummary } from '@/utils/accelerators'
import { formatDateTime } from '@/utils/time'
import { DEFAULT_SCALE_FACTOR, normalizeScaleFactor } from '@/utils/appZoom'
import {
  applyTheme,
  getThemeAccentPreview,
  resolvedIsDark,
  runRippleViewTransition,
  THEME_ACCENTS,
  type ThemeAccent,
  type ThemeMode,
} from '@/utils/theme'
import {
  ColorPaletteOutline,
  FolderOpenOutline,
  TerminalOutline,
  SettingsOutline,
  SpeedometerOutline,
  SwapHorizontalOutline,
  LogoGithub,
  InformationCircleOutline,
  DocumentTextOutline,
  LinkOutline,
  OpenOutline,
  DownloadOutline,
  AlertCircleOutline,
  CheckmarkCircleOutline,
  TrashOutline,
  PlayOutline,
  HardwareChipOutline,
  CloudDownloadOutline,
  RefreshOutline,
  ChevronForwardOutline,
  CompassOutline,
  OptionsOutline,
  NotificationsOutline,
  AddOutline,
} from '@vicons/ionicons5'

const { t, locale: currentLocale } = useI18n()
const vNumberA11y = useNumberInputAccessibility()
const message = useMessage()
const dialog = useDialog()
const route = useRoute()
const router = useRouter()
const settings = useSettingsStore()
const beginnerGuide = useBeginnerGuideStore()
const showParameterHelp = ref(false)
const app = useAppStore()
const updates = useUpdateStore()
const availability = useUpdateAvailability(app, updates)
const modelStore = useModelStore()
const task = useTaskStore()
const systemNotificationSupported = computed(() => settings.appPaths?.systemNotificationSupported === true)
const canPreviewTaskNotification = computed(() => import.meta.env.DEV && systemNotificationSupported.value)
const preparingTaskNotifications = ref(false)

async function setTaskNotifications(enabled: boolean) {
  if (preparingTaskNotifications.value || !systemNotificationSupported.value) return
  if (!enabled) {
    settings.taskSystemNotifications = false
    return
  }
  preparingTaskNotifications.value = true
  try {
    await prepareTaskNotifications()
    settings.taskSystemNotifications = true
  } catch (error) {
    message.error(t('settings.taskNotificationSetupFailed', { detail: String(error) }))
  } finally {
    preparingTaskNotifications.value = false
  }
}

function previewTaskNotification() {
  const { title, body } = describeTaskReminder('model', { done: 3, failed: 0, cancelled: 0 })
  void prepareTaskNotifications()
    .then(() => showTaskNotification(`${t('settings.systemNotificationPreview')} · ${title}`, body))
    .catch(() => message.error(t('settings.taskNotificationUnavailable')))
}

type SettingsSection = 'updates' | 'about' | 'appearance' | 'runtime' | 'paths' | 'defaults'
type BuildInfo = {
  version: string
  gitCommit: string
  gitTag: string
  gitRef: string
  runId: string
  runAttempt: string
  repository: string
  repositoryOwner: string
  buildTime: string
  target: string
  variant: string
  updateSupported?: boolean
  official: boolean
}
const activeSection = ref<SettingsSection>('appearance')
watch(() => route.query.section, (section) => {
  if (typeof section === 'string' && ['updates', 'about', 'appearance', 'runtime', 'paths', 'defaults'].includes(section)) {
    if (beginnerGuide.phase === 'running' && beginnerGuide.currentStep.section && beginnerGuide.currentStep.section !== section) beginnerGuide.pause()
    activeSection.value = section as SettingsSection
  }
}, { immediate: true })
function selectSettingsSection(section: SettingsSection) {
  if (activeSection.value === section) return
  beginnerGuide.pause()
  activeSection.value = section
  if (typeof route.query.section === 'string') void router.replace({ query: { ...route.query, section } })
}
const buildInfo = ref<BuildInfo | null>(null)
const updateChecking = ref(false)
const appVersion = computed(() => buildInfo.value?.version || packageMeta.version || '0.0.0')
const repoUrl = 'https://github.com/pymss-project/pymss-studio'
const officialRepository = 'pymss-project/pymss-studio'
const officialRepositoryOwner = 'pymss-project'
const coreRepoUrl = 'https://github.com/pymss-project/pymss'
const licenseUrl = 'https://www.gnu.org/licenses/agpl-3.0.html'
const coreLicenseUrl = 'https://github.com/pymss-project/pymss/blob/main/LICENSE'
const desktopLicense = 'AGPL-3.0'
const coreLicense = 'MIT'
const {
  themeMode,
  themeAccent,
  scaleFactor,
  locale,
  animationsEnabled,
  developerMode,
  dataRoot,
  modelDir,
  outputDir,
  settingsDir,
  editorProjectsDir,
  logsDir,
  defaultDevice,
  downloadSource,
  downloadMethod,
  maxConcurrentSeparations,
  modelDirMigrationState,
  isModelDirMigrating,
  proxyMode,
  proxyUrl,
  proxyBypass,
  updateChannel,
  updateSource,
} = storeToRefs(settings)
const { downloadTasks } = storeToRefs(modelStore)
const { activeWorkerTasks } = storeToRefs(task)
const deviceOptions = computed(() => settings.deviceOptions(app.envInfo))
const themeAccentOptions = computed(() =>
  THEME_ACCENTS.map((accent) => ({
    value: accent,
    label: t(`settings.themeAccent${accent[0].toUpperCase()}${accent.slice(1)}`),
    preview: getThemeAccentPreview(accent, resolvedIsDark(themeMode.value)),
  })),
)
const languageOptions = computed(() => [
  { label: t('settings.languageSystem'), value: SYSTEM_LOCALE },
  { label: t('settings.languageSimplifiedChinese'), value: 'zh-CN' },
  { label: t('settings.languageEnglish'), value: 'en' },
])

type ProxyTestStatus = 'idle' | 'testing' | 'success' | 'error'
let proxyTestGeneration = 0
const proxyTestStatus = ref<ProxyTestStatus>('idle')
const proxyTestMessage = ref('')
const proxyTestSuggestion = ref('')
const proxyTestElapsed = ref(0)
const proxyTestLoading = computed(() => proxyTestStatus.value === 'testing')
const runtimeMirror = ref('auto')
const runtimeManualChecking = ref(false)
const runtimeDetecting = computed(() => app.runtimeInfoLoading || runtimeManualChecking.value)
const runtimeDeleting = ref<string | null>(null)
const runtimeActivating = ref<string | null>(null)
const externalRuntimeDialogVisible = ref(false)
const externalRuntimeRecheck = ref<ExternalRuntimeTarget | null>(null)
const externalRuntimeActivating = ref(false)
const externalRuntimeRemoving = ref(false)
const externalRuntimeCancelling = ref(false)
const externalRuntimeInstalling = computed(() => app.externalRuntimeStatus === 'running')
const showPendingRegistrationWarning = computed(() => app.externalRuntimeNeedsCheck
  && (app.externalRuntimeError?.code === 'EXTERNAL_RUNTIME_ACTIVATION_UNCONFIRMED' || app.externalRuntimeError?.code === 'TASK_CANCELLED'))
const runtimeLogDialogVisible = ref(false)
const runtimeLogPre = ref<HTMLElement | null>(null)
const runtimeGpuDialogVisible = ref(false)
const runtimeGpuIncludeFp16 = ref(false)
const runtimeGpuCancelling = ref(false)
const runtimeMaintenancePreparing = ref(false)
const runtimeGpuRunning = computed(() => app.runtimeGpuProbeStatus === 'running')
const runtimeGpuProgress = computed(() => ['inventory', 'mode', 'check'].includes(app.runtimeGpuProbeStage)
  ? t(`settings.runtimeGpuStage_${app.runtimeGpuProbeStage}`) : app.runtimeGpuProbeStage || t('settings.runtimeGpuChecking'))
const runtimeMaintenanceRunning = computed(() => app.runtimeMaintenanceStatus === 'running')
const runtimeGpuReport = computed(() => runtimeGpuReportForEnvironment(app.runtimeGpuProbeReport, runtimeEnvironmentForBackend(app.runtimeInfo, 'rocm')))
const runtimeRecoveryNeeded = computed(() => app.runtimeInfo?.recoveryRequired || app.runtimeInfo?.runtimeMaintenancePending
  || app.runtimeInfo?.recoveryError || app.runtimeMaintenanceError?.code === 'RUNTIME_RECOVERY_FAILED'
  || ['RUNTIME_RECOVERY_FAILED', 'RUNTIME_RECOVERY_REQUIRED'].includes(app.runtimeInfoFailure?.code || ''))

const rocmDialogVisible = ref(false)
const rocmProfileId = ref('')
const rocmManualTargets = ref<string[]>([])
const rocmAcceptPreview = ref(false)
const rocmForceRepair = ref(false)
const rocmPlan = ref<RuntimeInstallPlan | null>(null)
const rocmPlanLoading = ref(false)
const rocmActionError = ref('')
const rocmProfiles = computed(() => app.runtimeHardwareInventory?.profiles || [])
const rocmProfile = computed(() => rocmProfiles.value.find(profile => profile.id === rocmProfileId.value))
const rocmDevices = computed(() => (app.runtimeHardwareInventory?.devices || []).filter(device => device.vendor.toLowerCase() === 'amd'))
const rocmEnvironment = computed(() => runtimeEnvironmentForBackend(app.runtimeInfo, 'rocm'))
const rocmTargets = computed(() => app.runtimeInfo?.seedPreparationRequired && rocmProfileId.value === app.runtimeInfo.seedProfileId
  ? app.runtimeInfo.seedInstalledTargets || []
  : rocmProfile.value?.availableTargets.length ? rocmDeviceTargets(rocmDevices.value, app.selectedRocmDeviceIds, rocmManualTargets.value) : [])
const rocmIdentityUnconfirmed = computed(() => app.selectedRocmDeviceIds.some(id => !rocmStableDeviceIds([id]).length))
const rocmUnconfirmed = computed(() => rocmDevices.value.some(device => app.selectedRocmDeviceIds.includes(device.id)
  && (device.architectureConfidence !== 'confirmed' || !device.gfx)))
const rocmAction = computed(() => {
  if (app.runtimeInfo?.seedPreparationRequired && rocmProfileId.value === app.runtimeInfo.seedProfileId) return 'prepareSeed'
  if (!rocmProfile.value) return 'install'
  const action = rocmInstallAction(rocmEnvironment.value, rocmProfile.value, rocmTargets.value)
  return rocmForceRepair.value && action === 'useInstalled' ? 'install' : action
})
const rocmSelectionValid = computed(() => Boolean(rocmProfile.value && rocmProfileSelectable(rocmProfile.value)
  && (rocmAction.value === 'prepareSeed' || !rocmProfile.value.availableTargets.length || (rocmTargets.value.length && (!rocmUnconfirmed.value || rocmManualTargets.value.length)))
  && rocmTargets.value.every(target => rocmProfile.value!.availableTargets.includes(target))))
const rocmProfileOptions = computed(() => rocmProfiles.value.map(profile => ({
  value: profile.id, label: `${profile.id} · ${t(`settings.runtimeReleaseState_${profile.releaseState}`)}${profile.torchVersion ? ` · Torch ${profile.torchVersion}` : ''}`,
  disabled: !rocmProfileSelectable(profile),
})))
const rocmTargetOptions = computed(() => (rocmProfile.value?.availableTargets || []).map(target => ({ value: target, label: target })))
const rocmSupport = computed(() => rocmSupportNotice(rocmProfile.value, rocmDevices.value, app.selectedRocmDeviceIds, rocmManualTargets.value))
const rocmLockUnavailable = computed(() => rocmPlan.value?.resolutionStatus === 'lockMissing')
const rocmPlanReady = computed(() => Boolean(rocmPlan.value && rocmPlan.value.installationEnabled && !rocmLockUnavailable.value
  && (!rocmPlan.value.requiresPreviewAcceptance || rocmAcceptPreview.value)))
watch([rocmProfileId, rocmManualTargets, () => app.selectedRocmDeviceIds], () => {
  rocmPlan.value = null
  rocmAcceptPreview.value = false
  rocmActionError.value = ''
}, { deep: true })

async function openRocmInstaller(repair = false) {
  if (runtimeBusy.value) return
  rocmDialogVisible.value = true
  rocmForceRepair.value = repair
  rocmPlan.value = null
  rocmManualTargets.value = []
  rocmActionError.value = ''
  try {
    const inventory = await app.loadRuntimeHardwareInventory()
    app.selectedRocmDeviceIds = rocmDefaultDeviceIds(inventory.devices, app.selectedRocmDeviceIds)
    const installedProfile = app.runtimeInfo?.seedPreparationRequired ? app.runtimeInfo.seedProfileId : rocmEnvironment.value?.profileId
    const targets = rocmDeviceTargets(inventory.devices, app.selectedRocmDeviceIds)
    rocmProfileId.value = rocmPreferredProfileId(inventory.profiles, inventory.defaultProfileId, installedProfile, targets, rocmEnvironment.value?.torchVersion)
  } catch (error) { rocmActionError.value = runtimeErrorSummary(error, t) }
}

function rocmInstallOptions(): RuntimeInstallOptions {
  return { profileId: rocmProfileId.value, targets: rocmTargets.value,
    selectedDeviceIds: rocmStableDeviceIds(app.selectedRocmDeviceIds),
    action: rocmAction.value === 'useInstalled' ? 'install' : rocmAction.value }
}

async function prepareRocmPlan() {
  if (!rocmSelectionValid.value || rocmPlanLoading.value || runtimeBusy.value) return
  if (rocmAction.value === 'useInstalled') {
    rocmDialogVisible.value = false
    await activateInstalledRuntime({ backend: 'rocm', env: rocmEnvironment.value }, rocmStableDeviceIds(app.selectedRocmDeviceIds))
    return
  }
  const options = rocmInstallOptions()
  rocmPlanLoading.value = true
  rocmActionError.value = ''
  try {
    const plan = await app.runtimeInstallPlan('rocm', options)
    if (!runtimeInstallPlanMatches(plan, options)) throw { code: 'RUNTIME_UPDATE_PLAN_STALE', message: 'Runtime installation selection changed.' }
    rocmPlan.value = plan
  } catch (error) { rocmActionError.value = runtimeErrorSummary(error, t) }
  finally { rocmPlanLoading.value = false }
}

async function confirmRocmInstall() {
  const plan = rocmPlan.value
  if (!plan || !rocmPlanReady.value || runtimeBusy.value) return
  if (!runtimeInstallPlanMatches(plan, rocmInstallOptions())) {
    rocmPlan.value = null
    rocmActionError.value = t('settings.runtimeCorePlanInvalid')
    return
  }
  if (plan.requiresPreviousReplacement) {
    const confirmed = await confirmRuntimeAction(t('settings.runtimeReinstallTitle'), t('settings.runtimeReplacePreviousContent', {
      version: plan.previousProfile?.packages?.torch || plan.previousProfile?.id || t('common.unknown'),
    }), t('common.confirm'))
    if (!confirmed) return
  }
  try {
    const options = runtimeInstallOptionsFromPlan(plan)
    if (plan.requiresPreviewAcceptance) options.acceptPreview = rocmAcceptPreview.value && rocmProfile.value?.releaseState === 'preview'
    await app.installRuntime('rocm', runtimeMirror.value, currentLocale.value, options)
    rocmDialogVisible.value = false
  } catch (error) { rocmActionError.value = runtimeErrorSummary(error, t) }
}

watch(() => app.runtimeInstallLogs.at(-1), () => {
  if (runtimeLogDialogVisible.value && runtimeLogPre.value) {
    const target = runtimeLogPre.value
    if (target.scrollHeight - target.scrollTop - target.clientHeight > 48) return
    nextTick(() => {
      if (runtimeLogPre.value) {
        runtimeLogPre.value.scrollTop = runtimeLogPre.value.scrollHeight
      }
    })
  }
})
const runtimeInstalling = computed(() => app.runtimeInstallStatus === 'installing')
const runtimeCoreActionPending = ref(false)
const runtimeCoreUpdating = computed(() => app.runtimeCoreUpdateStatus === 'updating' || app.runtimeCoreUpdateStatus === 'preparing')
const runtimeCoreErrorSummary = computed(() => runtimeErrorSummary(app.runtimeCoreUpdateError || app.runtimeCoreUpdateMessage, t))
const runtimeCoreErrorDetails = computed(() => runtimeErrorDetails(app.runtimeCoreUpdateError || app.runtimeCoreUpdateMessage))
const runtimeCoreErrorLogPath = computed(() => {
  const diagnostics = app.runtimeCoreUpdateError?.diagnostics
  const path = diagnostics?.planLogPath ?? diagnostics?.logPath
  return typeof path === 'string' ? path : ''
})
// Runtime detection and install/switch/delete all access the runtime state, so only one may run at a time.
const runtimeOperationBusy = computed(() => app.runtimeHardwareInventoryLoading || runtimeDetecting.value || runtimeInstalling.value || runtimeCoreUpdating.value || runtimeCoreActionPending.value
  || runtimeGpuRunning.value || runtimeMaintenanceRunning.value || runtimeMaintenancePreparing.value
  || runtimeActivating.value !== null || runtimeDeleting.value !== null
  || externalRuntimeInstalling.value || externalRuntimeActivating.value || externalRuntimeRemoving.value)
// An environment check holds the runtime queue as well; the dialog explains its own.
const runtimeBusy = computed(() => runtimeOperationBusy.value || app.externalRuntimeProbing)
const runtimeProbeTimedOut = computed(() => app.runtimeInfo?.liveProbeError?.code === 'PYTHON_PROBE_TIMEOUT')
const runtimeCurrentError = computed(() => {
  if (runtimeProbeTimedOut.value) return t('settings.runtimeProbeTimedOutHint')
  const error = runtimeLoadError(app.runtimeInfo, app.envInfo)
  return error.toLowerCase().includes('winerror 1455') ? t('settings.runtimePageFileError') : error
})
const runtimeCurrentBackend = computed<RuntimeBackend | null>(() => {
  if (app.externalRuntimeNeedsCheck) return null
  const detected = String(app.runtimeInfo?.torchBackend || app.envInfo?.torchBackend || '')
  const recorded = String(app.runtimeInfo?.installedBackend || app.runtimeInfo?.installState?.backend || '')
  if (detected.toLowerCase().startsWith('error:') && !runtimeProbeTimedOut.value) return null
  // A registered environment is not one of the managed backends, whichever torch build it has.
  if (recorded === 'external') return null
  if (isKnownRuntimeBackend(recorded)) return recorded
  if (app.runtimeInstalledBackend && isKnownRuntimeBackend(app.runtimeInstalledBackend)) return app.runtimeInstalledBackend
  return isKnownRuntimeBackend(detected) ? detected : null
})
const runtimeCurrentLabel = computed(() => {
  if (runtimeProbeTimedOut.value) return t('settings.runtimeProbeTimedOut')
  if (runtimeCurrentError.value) return t('settings.runtimeLoadFailed')
  if (app.externalRuntimeActive) return t('settings.externalRuntime.name')
  return runtimeCurrentBackend.value ? runtimeBackendName(runtimeCurrentBackend.value) : t('settings.envNotChecked')
})
const installedRuntimes = computed(() => app.runtimeInfo?.installedEnvironments || [])
const latestPymssVersion = computed(() => app.runtimeCoreVersions?.packages?.pymss?.latestVersion || null)
const runtimeCoreVersionCheckReady = computed(() => (
  !app.runtimeCoreVersionsLoading
  && Boolean(latestPymssVersion.value)
))

type BackendCardState = 'active' | 'installed' | 'not_installed'

type RuntimeBackendCard = {
  backend: RuntimeBackend
  key: string
  label: string
  description: string
  offCatalog?: boolean
  env?: InstalledRuntime
  state: BackendCardState
  recommended: boolean
  manifestOutdated: boolean
  manifestNewer: boolean
  workflowGraphUnavailable: boolean
  health: string
  leftover: boolean
  leftoverLabel: string
  vendorMissing: boolean
  sizeHint: string
  diskLabel: string
  installing: boolean
  pymssVersion: string
  pymssCoreVersion: string
}

const runtimePlatform = computed(() => detectRuntimePlatform(app.runtimeInfo))
const runtimeRecommendedBackend = computed(() => recommendedRuntimeBackend(app.runtimeInfo))

const RUNTIME_BACKEND_DESC_KEYS: Record<RuntimeBackend, string> = {
  cpu: 'onboarding.runtimeCpu',
  cuda: 'onboarding.runtimeCuda',
  xpu: 'onboarding.runtimeXpu',
  rocm: 'onboarding.runtimeRocm',
  mlx: 'onboarding.runtimeMlx',
}

function runtimeBackendDescription(backend: RuntimeBackend | string) {
  if (backend === 'rocm' && app.runtimeInfo?.platform === 'linux') return t('onboarding.runtimeRocmLinux')
  const key = RUNTIME_BACKEND_DESC_KEYS[backend as RuntimeBackend]
  return key ? t(key) : ''
}

type BackendCardBase = { backend: RuntimeBackend; label: string; description: string; offCatalog: boolean }

const runtimeBackendCatalog = computed<BackendCardBase[]>(() => {
  const { isMac } = runtimePlatform.value
  const backends: RuntimeBackend[] = isMac ? ['mlx'] : ['cpu']
  if (!isMac) backends.push('cuda', 'xpu', 'rocm')
  return backends.map((backend) => ({
    backend,
    label: runtimeBackendName(backend),
    description: runtimeBackendDescription(backend),
    offCatalog: false,
  }))
})

const runtimeBackendCards = computed(() => {
  const catalog = [...runtimeBackendCatalog.value]
  // Keep environments that exist on disk but are not offered on this platform
  // (e.g. left over after moving the data root between machines) reachable.
  for (const entry of installedRuntimes.value) {
    const backend = String(entry.backend || '')
    if (!backend || backend === 'external' || catalog.some((item) => item.backend === backend)) continue
    catalog.push({
      backend: backend as RuntimeBackend,
      label: runtimeBackendName(backend),
      description: runtimeBackendDescription(backend),
      offCatalog: true,
    })
  }
  const cards: RuntimeBackendCard[] = []
  for (const item of catalog) {
    const matchingEnvs = installedRuntimes.value.filter((entry) => entry.backend === item.backend)
    const preferredEnv = runtimeEnvironmentForBackend(app.runtimeInfo, item.backend)
    const envs = preferredEnv
      ? [preferredEnv, ...matchingEnvs.filter((entry) => entry !== preferredEnv)]
      : matchingEnvs
    const displayEnvs = envs.length ? envs : [undefined]

    for (const env of displayEnvs) {
      const isActive = Boolean(env && runtimeCurrentBackend.value === item.backend && runtimeEnvironmentForBackend(app.runtimeInfo, item.backend) === env)
      const state: BackendCardState = isActive ? 'active' : env ? 'installed' : 'not_installed'
      const diskBytes = app.runtimeEnvSizes[String(item.backend)]
      const pymssVersion = env?.pymssVersion || env?.packageVersions?.pymss || ''
      const pymssCoreVersion = env?.pymssCoreVersion || env?.packageVersions?.['pymss-core'] || ''
      const manifestStatus = runtimeManifestStatus(env, app.runtimeInfo?.manifestVersion)
      const manifestOutdated = !env?.probeTimedOut && (manifestStatus === 'older' || manifestStatus === 'newer')
      const manifestNewer = manifestStatus === 'newer'
      const workflowGraphUnavailable = env?.pymssGraphAvailable === false
      const health = String(env?.health || 'unknown')
      const gpuBackend = item.backend === 'cuda' || item.backend === 'xpu' || item.backend === 'rocm' || item.backend === 'mlx'
      // A cancelled or failed install leaves its venv behind without an install state, so the
      // backend reads as not installed while still holding gigabytes. Surface it so the space
      // can be reclaimed instead of being stranded.
      const leftover = !env && app.runtimeIncompleteBackends.includes(String(item.backend))
      cards.push({
        ...item,
        key: `${item.backend}:${env?.pythonPath || 'none'}`,
        env,
        state,
        recommended: runtimeRecommendedBackend.value === item.backend,
        manifestOutdated,
        manifestNewer,
        workflowGraphUnavailable,
        health,
        leftover,
        leftoverLabel: leftover && diskBytes ? formatBytes(diskBytes) : '',
        // Only warn on GPU backends: it explains why a card is there without hiding it, and
        // detection missing a card must never stop someone installing what they need.
        // Off-catalog cards already carry their own "not for this platform" line; a second,
        // near-identical explanation on top of it is just noise.
        vendorMissing: gpuBackend
          && !item.offCatalog
          && runtimeRecommendedBackend.value !== null
          && runtimeRecommendedBackend.value !== item.backend,
        sizeHint: runtimeSizeHint(item.backend),
        // Absent means "not measured", and zero means the walk
        // could not read anything. Neither is a usable number, and formatBytes renders both as
        // an em dash, so only show the row when there is a real size to show.
        diskLabel: diskBytes ? formatBytes(diskBytes) : '',
        installing: runtimeInstalling.value && app.runtimeInstallBackend === item.backend,
        pymssVersion,
        pymssCoreVersion,
      })
    }
  }
  return cards
})

// Backends with nothing on disk, nothing in progress and no matching hardware are listed
// as compact rows so installed and recommended environments stay in view.
function isCompactRuntimeCard(card: RuntimeBackendCard) {
  return card.state === 'not_installed' && !card.recommended && !card.installing && !card.leftover
}
const runtimeFullCards = computed(() => runtimeBackendCards.value.filter(card => !isCompactRuntimeCard(card)))
const runtimeCompactCards = computed(() => runtimeBackendCards.value.filter(isCompactRuntimeCard))

function runtimeManifestHint(card: RuntimeBackendCard) {
  if (card.env?.coreUpdateSupported === false) {
    return t(card.manifestNewer ? 'settings.runtimeManifestNewerBundledHint' : 'settings.runtimeManifestOutdatedBundledHint')
  }
  return t(card.manifestNewer ? 'settings.runtimeManifestNewerHint' : 'settings.runtimeManifestOutdatedHint')
}

function runtimeCoreVersionLabel(card: { pymssVersion?: string; pymssCoreVersion?: string }) {
  return t('settings.runtimeCoreVersion', {
    pymss: card.pymssVersion || t('settings.runtimeCoreVersionUnknown'),
    core: card.pymssCoreVersion || t('settings.runtimeCoreVersionUnknown'),
  })
}

// Same naming as the cards ("NVIDIA CUDA", not "CUDA"), so a confirmation dialog never appears
// to be talking about something other than the card that opened it.
function runtimeBackendLabel(value: RuntimeBackend | string | null | undefined) {
  return value ? runtimeBackendName(value) : t('settings.envNotChecked')
}

const externalRuntimeDescription = computed(() =>
  t(app.runtimeIsWindows ? 'settings.externalRuntime.windowsRowDesc' : 'settings.externalRuntime.rowDesc'),
)
const registeredExternalRuntime = computed(() => app.pendingExternalRuntime || app.externalRuntime)
const externalRuntimeTarget = computed<ExternalRuntimeTarget | null>(() => {
  const env = app.externalRuntime
  return env?.pythonPath ? { pythonPath: env.pythonPath, initScript: env.initScript || '' } : null
})
const externalRuntimeAccelerators = computed(() => (
  (app.externalRuntimeActive && app.envInfo?.accelerators ? app.envInfo.accelerators : app.externalRuntime?.accelerators) || []
).filter(accelerator => accelerator.available))
let locatedRuntimeBackend = ''
function locateRuntimeBackend() {
  const backend = route.query.backend
  if (activeSection.value !== 'runtime' || app.runtimeInfoLoading || typeof backend !== 'string' || backend === locatedRuntimeBackend) return
  if (!runtimeBackendCatalog.value.some(item => item.backend === backend)) return
  const card = Array.from(document.querySelectorAll<HTMLElement>('[data-runtime-backend]'))
    .find(element => element.dataset.runtimeBackend === backend)
  if (card) {
    card.scrollIntoView({ block: 'nearest' })
    locatedRuntimeBackend = backend
  }
}

watch([() => route.query.backend, activeSection, () => app.runtimeInfoLoading], async () => {
  await nextTick()
  locateRuntimeBackend()
}, { immediate: true, flush: 'post' })

function confirmRuntimeAction(title: string, content: string | RuntimeCorePlan, positiveText: string) {
  const isUpdate = typeof content !== 'string' && (content.mode === 'update' || content.mode === 'sync')
  return new Promise<boolean>((resolve) => {
    dialog.create({
      title,
      type: isUpdate ? 'info' : 'warning',
      showIcon: !isUpdate,
      style: { borderRadius: '16px', width: 'min(440px, 92vw)' },
      content: typeof content === 'string' ? content : () => h(RuntimeCorePlanDetails, { plan: content }),
      positiveText,
      negativeText: t('common.cancel'),
      onPositiveClick: () => resolve(true),
      onNegativeClick: () => resolve(false),
      onClose: () => resolve(false),
      onMaskClick: () => resolve(false),
      onEsc: () => resolve(false),
    })
  })
}

async function installBackend(backend: RuntimeBackend) {
  if (!app.runtimeManagementSupported || runtimeBusy.value) return
  if (backend === 'rocm' && app.runtimeInfo?.platform !== 'linux') return openRocmInstaller(true)
  runtimeMaintenancePreparing.value = true
  try {
    const plan = backend === 'rocm' ? await app.runtimeInstallPlan(backend) : null
    if (plan && !plan.installationEnabled) {
      message.warning(t('settings.runtimeProfileUnavailable'))
      return
    }
    const target = runtimeBackendLabel(backend)
    const sizeHint = t('settings.runtimeInstallSizeHint', { size: runtimeSizeHint(backend) })
    const reinstall = installedRuntimes.value.some((entry) => entry.backend === backend)
    const switchHint = !runtimeCurrentBackend.value ? ` ${t('settings.runtimeInstallActivatesHint')}` : ''
    const confirmed = await confirmRuntimeAction(
      reinstall ? t('settings.runtimeReinstallTitle') : t('settings.runtimeInstallTitle'),
      reinstall
        ? `${t('settings.runtimeReinstallContent', { current: target, target })} ${sizeHint}${switchHint}${plan?.requiresPreviousReplacement ? ` ${t('settings.runtimeReplacePreviousContent', { version: plan.previousProfile?.packages?.torch || plan.previousProfile?.id || t('common.unknown') })}` : ''}`
        : `${t('settings.runtimeInstallContent', { backend: target })} ${sizeHint}${switchHint}${plan?.requiresPreviousReplacement ? ` ${t('settings.runtimeReplacePreviousContent', { version: plan.previousProfile?.packages?.torch || plan.previousProfile?.id || t('common.unknown') })}` : ''}`,
      t('common.confirm'),
    )
    if (!confirmed) return
    await app.installRuntime(backend, runtimeMirror.value, currentLocale.value, plan ? runtimeInstallOptionsFromPlan(plan) : {})
  } catch (error) {
    message.error(error instanceof Error ? error.message : String(error))
  } finally {
    runtimeMaintenancePreparing.value = false
  }
}

async function probeRuntimeGpu(includeFp16 = false) {
  if (runtimeBusy.value) return
  runtimeGpuIncludeFp16.value = includeFp16
  runtimeGpuDialogVisible.value = true
  try { await app.startRuntimeGpuProbe({ includeFp16 }) } catch (error) { message.error(runtimeErrorSummary(error, t)) }
}

async function cancelRuntimeGpuProbe() {
  runtimeGpuCancelling.value = true
  try { await app.cancelRuntimeGpuProbe() } catch (error) { message.error(runtimeErrorSummary(error, t)) }
  finally { runtimeGpuCancelling.value = false }
}

function runtimeGpuCheckLabel(id: string) {
  return ['allocation', 'stftIstft', 'conv', 'batchNorm', 'instanceNorm', 'sdpa', 'rnn'].includes(id)
    ? t(`settings.runtimeGpuOperator_${id}`) : id
}

async function restoreRuntimeEnvironment() {
  if (runtimeBusy.value) return
  runtimeMaintenancePreparing.value = true
  try {
    const previous = app.runtimeInfo?.previousRuntime
    const confirmed = await confirmRuntimeAction(t('settings.runtimeEnvironmentRollback'), t('settings.runtimeEnvironmentRollbackContent', {
      current: runtimeEnvironmentForBackend(app.runtimeInfo, 'rocm')?.torchVersion || t('common.unknown'),
      target: previous?.torchVersion || previous?.profileId || t('common.unknown'),
    }), t('settings.runtimeEnvironmentRollback'))
    if (confirmed) await app.rollbackRuntime()
  } catch (error) { message.error(runtimeErrorSummary(error, t)) }
  finally { runtimeMaintenancePreparing.value = false }
}

async function recoverRuntimeEnvironment() {
  if (runtimeBusy.value) return
  const confirmed = await confirmRuntimeAction(t('settings.runtimeRecover'), t('settings.runtimeRecoverContent'), t('settings.runtimeRecover'))
  if (!confirmed) return
  try { await app.recoverRuntime() } catch (error) { message.error(runtimeErrorSummary(error, t)) }
}

async function cancelRuntimeMaintenance() {
  try { await app.cancelRuntimeMaintenance() } catch (error) { message.error(runtimeErrorSummary(error, t)) }
}

async function retryRuntimeInstall() {
  const backend = app.runtimeInstallBackend as RuntimeBackend | null
  if (!backend) {
    message.error(t('settings.runtimeRetryUnavailable'))
    return
  }
  await installBackend(backend)
}

watch(() => app.runtimeInstallStatus, (status, previous) => {
  if (previous !== 'installing') return
  if (status === 'success') {
    if (app.runtimeInstallActivationValidation?.status === 'failed') message.warning(t('settings.runtimeRocmActivationFailed'))
    else message.success(t('settings.runtimeInstallSuccess'))
  }
  // Refresh on failure and cancellation too: an interrupted install leaves its venv behind,
  // and that leftover only becomes visible once sizes are re-measured.
  if (status === 'success' || status === 'error' || status === 'cancelled') {
    void app.loadRuntimeEnvSizes()
  }
})

async function refreshRuntimeStatus(showSuccess = false) {
  if (showSuccess) runtimeManualChecking.value = true
  const verifying = showSuccess && app.externalRuntimeNeedsCheck
  const info = verifying ? app.verifyExternalRuntime({ fromDetection: true })
    : showSuccess ? app.checkRuntimeInfo() : app.ensureRuntimeInfo()
  // Startup owns the detailed device probe. Page visits only refresh the overview;
  // explicit detection still checks the active interpreter and all its devices.
  const env = showSuccess ? app.checkEnv() : Promise.resolve()
  // Disk usage updates separately and does not hold the detection button open.
  void (showSuccess ? app.loadRuntimeEnvSizes() : app.ensureRuntimeEnvSizes())
  try {
    const results = await Promise.allSettled([info, env])
    const failed = results.find(result => result.status === 'rejected')
    if (failed?.status === 'rejected') throw failed.reason
    if (verifying && app.externalRuntimeNeedsCheck) {
      message.warning(t('settings.externalRuntime.errors.ACTIVATION_UNCONFIRMED'))
      return
    }
    if (!verifying) void refreshRuntimeCoreVersions(showSuccess)
    if (showSuccess) message.success(t('settings.runtimeDetectSuccess'))
  } catch (error) {
    if (showSuccess) message.error(error instanceof Error ? error.message : String(error))
  } finally {
    if (showSuccess) runtimeManualChecking.value = false
  }
}

async function refreshRuntimeCoreVersions(fresh = false) {
  if (!app.runtimeCoreUpdateSupported || runtimeInstalling.value || runtimeCoreUpdating.value
      || app.runtimeInfoLoading || app.externalRuntimeNeedsCheck) return
  try {
    if (fresh && app.runtimeInfoError) {
      await app.checkRuntimeInfo()
      if (!availability.value.supported) return
    }
    if (!app.runtimeInfo || app.runtimeInfoError) return
    await (fresh ? app.loadRuntimeCoreVersions() : app.ensureRuntimeCoreVersions())
  } catch {
    // The store exposes the failed check alongside the package version.
  }
}

// Reuse recent or in-flight reads when returning to this section.
watch(activeSection, (section) => {
  if (section === 'updates' && availability.value.supported) void refreshRuntimeCoreVersions()
  if (section === 'runtime') void refreshRuntimeStatus(false)
}, { immediate: true })

watch(
  () => app.runtimeInfoLoading ? null : app.runtimeInfo,
  info => {
    if (info && activeSection.value === 'runtime' && !runtimeManualChecking.value) void refreshRuntimeCoreVersions()
  },
)

const runtimeDiskTotalLabel = computed(() => {
  const values = Object.values(app.runtimeEnvSizes).filter((value) => value > 0)
  // A single environment already shows its own size on the card; a total only adds
  // information once more than one is installed.
  if (values.length < 2) return ''
  return formatBytes(values.reduce((sum, value) => sum + value, 0))
})

// Walking several multi-GB venvs takes visible time on a slow disk; say so rather than
// leaving the section silently size-less.
const runtimeDiskMeasuring = computed(() => app.runtimeEnvSizesLoading)
const runtimeRollbackSizeLabel = computed(() => app.runtimeRollbackBytes === null ? ''
  : app.runtimeRollbackBytes === 0 ? '0 B' : formatBytes(app.runtimeRollbackBytes))

async function cancelRuntimeInstall() {
  try {
    await app.cancelRuntimeInstall()
  } catch (error) {
    message.error(error instanceof Error ? error.message : String(error))
  }
}

async function deleteRuntime(card: { backend: RuntimeBackend; env?: InstalledRuntime }) {
  if (!app.runtimeManagementSupported || runtimeBusy.value) return
  const backend = card.backend
  const active = runtimeEnvironmentForBackend(app.runtimeInfo, backend)
  if (card.env && active === card.env && runtimeCurrentBackend.value === backend) {
    message.warning(t('settings.runtimeDeleteActiveError'))
    return
  }
  // Cleaning up an unfinished install discards nothing usable, so it must not be described
  // as losing an environment.
  const leftoverOnly = app.runtimeIncompleteBackends.includes(backend)
    && !installedRuntimes.value.some((entry) => entry.backend === backend)
  const confirmed = await confirmRuntimeAction(
    leftoverOnly ? t('settings.runtimeCleanLeftoverTitle') : t('settings.runtimeDeleteTitle'),
    leftoverOnly
      ? t('settings.runtimeCleanLeftoverContent', { backend: runtimeBackendLabel(backend) })
      : t('settings.runtimeDeleteContent', { backend: runtimeBackendLabel(backend) }),
    leftoverOnly ? t('settings.runtimeCleanLeftover') : t('settings.runtimeDelete'),
  )
  if (!confirmed) return
  runtimeDeleting.value = backend
  try {
    await app.deleteRuntime(backend, {
      pythonPath: card.env?.pythonPath,
    })
    await Promise.all([app.checkRuntimeInfo(), app.checkEnv(), app.loadRuntimeEnvSizes()])
  } catch (error) {
    message.error(error instanceof Error ? error.message : String(error))
  } finally {
    runtimeDeleting.value = null
  }
}

function openExternalRuntime(recheck: ExternalRuntimeTarget | null = null) {
  if (!recheck && showPendingRegistrationWarning.value) app.clearExternalRuntimeResult()
  externalRuntimeRecheck.value = recheck
  externalRuntimeDialogVisible.value = true
}

async function activateExternalRuntime() {
  if (runtimeBusy.value) return
  const confirmed = await confirmRuntimeAction(
    t('settings.runtimeSwitchTitle'),
    t('settings.externalRuntime.switchToContent', { current: runtimeCurrentLabel.value }),
    t('common.confirm'),
  )
  if (!confirmed) return
  externalRuntimeActivating.value = true
  try {
    await app.activateExternalRuntime()
    if (!app.externalRuntimeActive) {
      message.warning(t('settings.externalRuntime.errors.ACTIVATION_UNCONFIRMED'))
      return
    }
    message.success(t('settings.runtimeActivateSuccess'))
  } catch (error) {
    // The worker's description of an unusable environment is in the session log; checking it again shows the cause.
    message.error(knownRuntimeErrorSummary(runtimeErrorCode(error), t)
      ?? t('settings.externalRuntime.activateFailed', { reason: t('settings.externalRuntime.errors.UNAVAILABLE') }))
  } finally {
    externalRuntimeActivating.value = false
  }
}

async function cancelExternalRuntimeInstall() {
  externalRuntimeCancelling.value = true
  try {
    await app.cancelExternalRuntimeInstall()
  } catch (error) {
    message.error(error instanceof Error ? error.message : String(error))
  } finally {
    externalRuntimeCancelling.value = false
  }
}

async function updateExternalRuntime() {
  const target = externalRuntimeTarget.value
  if (!target || runtimeBusy.value) return
  const version = availability.value.version ? latestPymssVersion.value : null
  try {
    await app.installExternalRuntime(target.pythonPath, target.initScript, runtimeMirror.value, currentLocale.value, version ?? undefined)
  } catch {
    // The store records the failure, which the environment card reports.
  }
}

async function removeExternalRuntime() {
  if (runtimeBusy.value) return
  const confirmed = await confirmRuntimeAction(
    t('settings.externalRuntime.removeTitle'),
    t(app.externalRuntimeNeedsCheck ? 'settings.externalRuntime.removeContentPending'
      : app.externalRuntimeActive ? 'settings.externalRuntime.removeContentActive' : 'settings.externalRuntime.removeContent'),
    t('settings.externalRuntime.remove'),
  )
  if (!confirmed) return
  externalRuntimeRemoving.value = true
  try {
    await app.removeExternalRuntime()
    message.success(t('settings.externalRuntime.removed'))
  } catch (error) {
    message.error(error instanceof Error ? error.message : String(error))
  } finally {
    externalRuntimeRemoving.value = false
  }
}

async function activateInstalledRuntime(card: { backend: RuntimeBackend; env?: InstalledRuntime }, selectedDeviceIds?: string[]) {
  if (!app.runtimeManagementSupported) return
  const backend = card.backend
  const active = runtimeEnvironmentForBackend(app.runtimeInfo, backend)
  const sameEnvironment = runtimeCurrentBackend.value === backend && active === card.env
  const storedDevices = sameEnvironment ? app.runtimeInfo?.installState?.selectedDeviceIds ?? card.env?.selectedDeviceIds : card.env?.selectedDeviceIds
  const sameDevices = JSON.stringify(rocmStableDeviceIds(storedDevices || []))
    === JSON.stringify(rocmStableDeviceIds(selectedDeviceIds || []))
  if (runtimeBusy.value || (sameEnvironment && (selectedDeviceIds === undefined || (sameDevices && app.runtimeReadyForBackend(backend))))) return
  const confirmed = sameEnvironment || await confirmRuntimeAction(
    t('settings.runtimeSwitchTitle'),
    app.externalRuntimeActive
      ? t('settings.externalRuntime.switchFromContent', { target: runtimeBackendLabel(backend) })
      : t('settings.runtimeSwitchContent', {
        current: runtimeBackendLabel(runtimeCurrentBackend.value),
        target: runtimeBackendLabel(backend),
      }),
    t('common.confirm'),
  )
  if (!confirmed) return
  runtimeActivating.value = backend
  try {
    await app.activateRuntime(backend, {
      pythonPath: card.env?.pythonPath,
      ...(selectedDeviceIds ? { selectedDeviceIds } : {}),
    })
    message.success(t('settings.runtimeActivateSuccess'))
  } catch (error) {
    message.error(error instanceof Error ? error.message : String(error))
  } finally {
    runtimeActivating.value = null
  }
}

async function detectRuntime() {
  if (runtimeBusy.value) return
  await refreshRuntimeStatus(true)
}

async function runRuntimeCoreOperation(card: { backend: RuntimeBackend; env?: InstalledRuntime }, mode: RuntimeCoreMode) {
  if (!app.runtimeCoreUpdateSupported || runtimeBusy.value || runtimeCoreActionPending.value) return
  runtimeCoreActionPending.value = true
  try {
    const plan = await app.prepareRuntimeCoreUpdate(card.backend, runtimeMirror.value, currentLocale.value, {
      pythonPath: card.env?.pythonPath,
      mode,
    })
    const title = mode === 'rollback' ? 'settings.runtimeCoreRollback' : mode === 'update'
      ? 'settings.runtimeCoreUpdateTitle' : mode === 'repair'
        ? 'settings.runtimeDependencyRepairTitle' : 'settings.runtimeCoreSyncTitle'
    const confirmed = await confirmRuntimeAction(
      t(title),
      plan,
      t(mode === 'rollback' ? 'settings.runtimeCoreRollback' : mode === 'update' ? 'settings.runtimeCoreUpdate'
        : mode === 'repair' ? 'settings.runtimeDependencyRepair' : 'settings.runtimeCoreSync'),
    )
    if (!confirmed) {
      app.discardRuntimeCorePlan(plan.id)
      return
    }
    await app.updateRuntimeCore(plan.backend, plan.mirror, currentLocale.value, {
      pythonPath: plan.pythonPath,
      mode: plan.mode,
      planId: plan.id,
    })
  } catch (error) {
    if (app.runtimeCoreUpdateStatus !== 'cancelled') message.error(runtimeErrorSummary(error, t))
  } finally {
    runtimeCoreActionPending.value = false
  }
}

async function updateRuntimeCore(card: { backend: RuntimeBackend; env?: InstalledRuntime }) {
  await runRuntimeCoreOperation(card, 'update')
}

async function repairRuntimeDependencies(card: RuntimeBackendCard) {
  if (!app.runtimeManagementSupported) return
  await runRuntimeCoreOperation(card, 'repair')
}

const runtimeCoreCancelling = ref(false)
async function cancelRuntimeCoreUpdate() {
  if (runtimeCoreCancelling.value) return
  runtimeCoreCancelling.value = true
  try {
    await app.cancelRuntimeCoreUpdate()
  } catch (error) {
    message.error(error instanceof Error ? error.message : String(error))
  } finally {
    runtimeCoreCancelling.value = false
  }
}

const proxyModeOptions = computed(() => [
  { value: 'none' as const, label: t('settings.proxyModeNone') },
  { value: 'system' as const, label: t('settings.proxyModeSystem') },
  { value: 'custom' as const, label: t('settings.proxyModeCustom') },
])
const downloadMethodOptions = computed(() => [
  { value: 'aria2c' as const, label: t('settings.downloadMethodAria2c') },
  { value: 'urllib' as const, label: t('settings.downloadMethodUrllib') },
])

function buildProxyTestSuggestion(error: string, mode: string, code?: string): string {
  if (code === 'PROXY_AUTH_REQUIRED') return t('settings.proxySuggestionAuthRequired')
  const lower = error.toLowerCase()
  if (lower.includes('invalid_proxy_url')) {
    return t('settings.proxySuggestionBadScheme')
  }
  if (lower.includes('invalid_proxy_port')) {
    return t('settings.proxySuggestionBadScheme')
  }
  if (lower.includes('unsupported_proxy_scheme')) {
    return t('settings.proxySuggestionBadScheme')
  }
  if (lower.includes('unsupported proxy scheme')) {
    return t('settings.proxySuggestionBadScheme')
  }
  if (lower.includes('getaddrinfo') || lower.includes('name or service not known') || lower.includes('nodename nor servname')) {
    if (mode === 'none') {
      return t('settings.proxySuggestionDnsNone')
    }
    if (mode === 'system') {
      return t('settings.proxySuggestionDnsSystem')
    }
    return t('settings.proxySuggestionDnsCustom')
  }
  if (lower.includes('timed out') || lower.includes('timeout')) {
    return t('settings.proxySuggestionTimeout')
  }
  if (lower.includes('proxyerror') || lower.includes('407') || lower.includes('proxy')) {
    return t('settings.proxySuggestionProxyError')
  }
  if (lower.includes('connection refused') || lower.includes('connection reset')) {
    return mode === 'custom'
      ? t('settings.proxySuggestionRefusedCustom')
      : t('settings.proxySuggestionRefused')
  }
  return ''
}

async function testProxyConnection() {
  const request = ++proxyTestGeneration
  proxyTestStatus.value = 'testing'
  proxyTestMessage.value = t('settings.proxyTesting')
  proxyTestSuggestion.value = ''
  proxyTestElapsed.value = 0
  try {
    const result = await invoke<{
      ok: boolean
      status?: number
      ip?: string
      filesCount?: number
      code?: string
      error?: string
      elapsedMs: number
      mode: string
      proxy?: string
    }>('test_proxy_connection', {
      payload: {
        mode: proxyMode.value,
        url: proxyUrl.value,
        bypass: proxyBypass.value,
        source: downloadSource.value,
        timeout: 15,
      },
    })
    if (request !== proxyTestGeneration) return
    proxyTestElapsed.value = result.elapsedMs
    if (result.ok) {
      proxyTestStatus.value = 'success'
      proxyTestMessage.value = formatConnectionInfo(result)
      proxyTestSuggestion.value = ''
    } else {
      proxyTestStatus.value = 'error'
      const error = result.error || t('settings.proxyTestUnknownError')
      proxyTestMessage.value = error
      proxyTestSuggestion.value = buildProxyTestSuggestion(error, result.mode || proxyMode.value, result.code)
    }
  } catch (err) {
    if (request !== proxyTestGeneration) return
    proxyTestStatus.value = 'error'
    const error = err instanceof Error ? err.message : String(err)
    proxyTestMessage.value = error
    proxyTestSuggestion.value = buildProxyTestSuggestion(error, proxyMode.value)
  }
}

function formatConnectionInfo(info: {
  status?: number
  ip?: string
  filesCount?: number
  elapsedMs?: number
}): string {
  const parts: string[] = []
  if (info.status) parts.push(`HTTP ${info.status}`)
  if (info.ip) parts.push(info.ip)
  if (typeof info.filesCount === 'number' && info.filesCount > 0) {
    parts.push(t('settings.proxyTestFiles', { count: info.filesCount }))
  }
  if (info.elapsedMs) parts.push(`${info.elapsedMs}ms`)
  return parts.join('  ·  ')
}

function resetProxyTest() {
  ++proxyTestGeneration
  proxyTestStatus.value = 'idle'
  proxyTestMessage.value = ''
  proxyTestSuggestion.value = ''
  proxyTestElapsed.value = 0
}
watch([proxyMode, proxyUrl, proxyBypass, downloadSource], resetProxyTest, { flush: 'sync' })

const settingsSections = computed(() => [
  { key: 'appearance' as const, label: t('settings.appearance'), icon: ColorPaletteOutline, hint: t('settings.appearanceNavHint') },
  { key: 'runtime' as const, label: t('settings.runtime'), icon: TerminalOutline, hint: t('settings.runtimeDesc') },
  { key: 'paths' as const, label: t('settings.dataDir'), icon: FolderOpenOutline, hint: t('settings.pathsNavHint') },
  { key: 'defaults' as const, label: t('settings.defaults'), icon: SettingsOutline, hint: t('settings.defaultsNavHint') },
  { key: 'updates' as const, label: t('settings.update'), icon: CloudDownloadOutline, hint: t('settings.updatesNavHint') },
  { key: 'about' as const, label: t('settings.about'), icon: InformationCircleOutline, hint: t('settings.aboutNavHint') },
])
const pymssCoreVersion = computed(() => {
  if (!app.envInfo) return t('settings.envNotChecked')
  if (!app.envInfo.pymssAvailable) return t('common.notAvailable')
  return app.envInfo.pymssVersion || t('common.unknown')
})
const workerVersion = computed(() => app.envInfo?.workerVersion || t('common.unknown'))
const buildCommitShort = computed(() => buildInfo.value?.gitCommit ? buildInfo.value.gitCommit.slice(0, 7) : '')
const buildRunLabel = computed(() => {
  const info = buildInfo.value
  if (!info?.runId) return ''
  return info.runAttempt ? `#${info.runId}.${info.runAttempt}` : `#${info.runId}`
})
const buildFingerprint = computed(() => {
  const info = buildInfo.value
  if (!info) return t('common.unknown')
  const parts = [info.gitTag || info.gitRef, buildCommitShort.value, info.variant, buildRunLabel.value, info.repository].filter(Boolean)
  return parts.length ? parts.join(' · ') : t('settings.buildFingerprintUnavailable')
})

watch(() => app.runtimeCoreUpdateStatus, (status, previous) => {
  if (previous !== 'updating') return
  if (status === 'success') {
    const success = {
      update: 'settings.runtimeCoreUpdateSuccess',
      sync: 'settings.coreSyncSuccess',
      repair: 'settings.runtimeDependencyRepairSuccess',
      rollback: 'settings.coreRollbackSuccess',
    }
    message.success(t(success[app.runtimeCoreUpdateMode]))
  }
})
function isOfficialRepositoryBuild(info: BuildInfo) {
  return info.official
    && info.repository === officialRepository
    && info.repositoryOwner === officialRepositoryOwner
    && Boolean(info.gitCommit && info.runId)
}
const buildVerification = computed(() => {
  const info = buildInfo.value
  if (!info) {
    return {
      label: t('settings.buildStatusUnknown'),
      tone: 'unknown',
      description: t('settings.buildStatusUnknownDesc'),
    }
  }
  if (isOfficialRepositoryBuild(info)) {
    return {
      label: t('settings.buildStatusOfficial'),
      tone: 'official',
      description: t('settings.buildStatusOfficialDesc'),
    }
  }
  if (info.gitCommit && info.runId) {
    return {
      label: t('settings.buildStatusCi'),
      tone: 'development',
      description: t('settings.buildStatusCiDesc'),
    }
  }
  return {
    label: t('settings.buildStatusDevelopment'),
    tone: 'development',
    description: t('settings.buildStatusDevelopmentDesc'),
  }
})
const aboutVersionItems = computed(() => [
  { label: t('settings.softwareVersion'), value: appVersion.value, meta: 'Pymss Studio' },
  { label: t('settings.pymssCoreVersion'), value: pymssCoreVersion.value, meta: t('settings.coreRuntime') },
  { label: t('settings.workerVersion'), value: workerVersion.value, meta: t('settings.pythonWorker') },
])
const updateStatusLabel = computed(() => {
  if (updates.restartRequired) return t('settings.updateRestartRequiredTitle')
  if (!updateSupported.value) return t('settings.updateUnsupported')
  if (updates.status === 'failed' && updates.installFailed) return updates.failureTitle
  if (updates.status === 'checking') return t('settings.updateChecking')
  if (updates.status === 'downloading') return t('settings.updateDownloading')
  if (updates.status === 'downloaded') return t('settings.updateReady')
  if (updates.status === 'installing') return t('settings.updateInstalling')
  if (updates.status === 'failed') return t('settings.updateCheckFailed')
  if (updates.requiresManualInstall) return t('settings.updateManualInstallTitle')
  if (updates.hasUpdate) return t('settings.updateAvailable')
  return t(updates.lastCheckedAt ? 'settings.updateCurrent' : 'settings.updateIdle')
})
const updateBadgeTone = computed(() => {
  if (updates.restartRequired) return 'warning'
  if (!updateSupported.value) return 'default'
  if (updates.status === 'failed') return 'error'
  if (updates.status === 'downloaded' || (updates.status === 'idle' && updates.lastCheckedAt)) return 'success'
  return updates.hasUpdate || updates.isBusy ? 'info' : 'default'
})
const updateSupported = computed(() => {
  return buildInfo.value?.updateSupported === true || app.buildInfoUpdateSupported
})
const applicationMaintenanceVisible = computed(() => updateSupported.value && buildInfo.value?.target === 'macos-arm64')
const softwareUpdateHint = computed(() => {
  if (!updateSupported.value) return t('settings.updateUnsupportedHint')
  if (updates.status === 'downloaded') return t('settings.updateReadyHint')
  if (updates.requiresManualInstall) return updates.updateMessage || t('settings.updateManualInstallPrompt', { version: updates.latestVersion })
  if (updates.latestVersion && updateReleaseDateLabel.value) return t('settings.updateReleaseDate', { time: updateReleaseDateLabel.value })
  return t('settings.updateStatusHint')
})
const inlineUpdateError = ref('')
const inlineDownloadProgressLabel = computed(() => {
  if (updates.downloadTotalBytes <= 0) return formatBytes(updates.downloadDownloadedBytes)
  return `${formatBytes(updates.downloadDownloadedBytes)} / ${formatBytes(updates.downloadTotalBytes)}`
})
const inlineDownloadSpeedLabel = computed(() => (
  updates.downloadSpeedBytesPerSecond > 0 ? `${formatBytes(updates.downloadSpeedBytesPerSecond)}/s` : ''
))
const inlineUpdateNotice = computed(() => (
  inlineUpdateError.value || (updates.status === 'downloaded' ? updates.installationBlockedReason : '')
))
watch(() => updates.status, (status) => {
  if (status === 'checking' || status === 'downloading' || status === 'idle') inlineUpdateError.value = ''
})

async function startInlineUpdateDownload() {
  inlineUpdateError.value = ''
  try {
    await updates.downloadAndInstall()
  } catch (cause) {
    if (!updates.isInstallOverlayVisible) {
      inlineUpdateError.value = cause instanceof Error ? cause.message : String(cause)
    }
  }
}

async function startInlineUpdateRestart() {
  inlineUpdateError.value = ''
  try {
    await updates.restartToUpdate()
  } catch (cause) {
    inlineUpdateError.value = cause instanceof Error ? cause.message : String(cause)
  }
}

const updateLastCheckedLabel = computed(() => {
  return formatDateTime(updates.lastCheckedAt, currentLocale.value) || t('settings.updateNeverChecked')
})
const runtimeSummaryItems = computed(() => [
  { label: t('settings.runtimeCurrentLabel'), value: runtimeCurrentLabel.value, meta: t('settings.runtimeCurrentMeta') },
  { label: 'Torch', value: app.externalRuntimeNeedsCheck ? t('common.unknown') : app.runtimeInfo?.torchVersion || app.envInfo?.torchVersion || t('common.unknown'), meta: t('settings.runtimeTorchMeta') },
  { label: 'pymss', showUpdates: availability.value.core && !runtimeCoreUpdating.value && !externalRuntimeInstalling.value,
    value: app.externalRuntimeNeedsCheck ? t('common.unknown')
      : availability.value.env?.pymssVersion || availability.value.env?.packageVersions?.pymss || app.runtimeInfo?.pymssVersion || app.envInfo?.pymssVersion || t('common.unknown'),
    meta: t('settings.runtimePymssMeta') },
])
const updateReleaseDateLabel = computed(() => {
  return formatDateTime(updates.releaseDate, currentLocale.value)
})
const updateChannelOptions = computed(() => [
  { label: t('settings.updateChannelStable'), value: 'stable' },
  { label: t('settings.updateChannelPrerelease'), value: 'prerelease' },
])
const updateSourceOptions = computed(() => [
  { label: t('settings.updateSourceAuto'), value: 'auto' },
  { label: 'GitHub', value: 'github' },
  { label: t('settings.updateSourceModelscope'), value: 'modelscope' },
])
const updateSelectedSourceLabel = computed(() => updates.selectedSource === 'github' ? 'GitHub'
  : updates.selectedSource === 'modelscope' ? t('settings.updateSourceModelscope') : t('settings.updateSourceCustom'))
const aboutLinks = computed(() => [
  { label: t('settings.desktopRepository'), url: repoUrl, icon: LogoGithub },
  { label: t('settings.coreRepository'), url: coreRepoUrl, icon: LinkOutline },
  { label: t('settings.licenseLink'), url: licenseUrl, icon: DocumentTextOutline },
  { label: t('settings.coreLicenseLink'), url: coreLicenseUrl, icon: DocumentTextOutline },
])

async function loadBuildInfo() {
  try {
    buildInfo.value = await invoke<BuildInfo>('get_build_info')
    app.buildInfoVersion = buildInfo.value?.version || ''
    app.buildInfoVariant = buildInfo.value?.variant || ''
    app.buildInfoUpdateSupported = buildInfo.value?.updateSupported === true
  } catch {
    buildInfo.value = null
  }
}

async function checkForUpdates(manual = false) {
  if (updateChecking.value) return
  updateChecking.value = true
  try {
    await updates.checkForUpdates(manual)
  } catch {
    // The software panel displays the store's localized error and diagnostic detail.
  } finally {
    updateChecking.value = false
  }
}

const checkingUpdates = computed(() => updateChecking.value || updates.status === 'checking' || app.runtimeCoreVersionsLoading)
const checkTargets = computed(() => {
  // After activation, a failed environment read leaves no installed entry to compare yet.
  const coreAvailable = availability.value.supported || Boolean(
    (app.runtimeInfoError || app.runtimeInfoLoading) && app.runtimeCoreUpdateSupported && !app.externalRuntimeNeedsCheck,
  )
  return {
    visible: updateSupported.value || coreAvailable,
    software: updateSupported.value && !updates.isBusy && !updateChecking.value,
    core: coreAvailable && !runtimeBusy.value && !app.runtimeCoreVersionsLoading && !updates.isInstallingUpdate,
  }
})

const checkUpdatesLabel = computed(() => {
  if (checkingUpdates.value) return t('settings.updateChecking')
  const { software, core } = checkTargets.value
  if (software === core) return t('settings.checkForUpdates')
  return t(core ? 'settings.checkCoreOnly' : 'settings.checkSoftwareOnly')
})

function checkAllUpdates() {
  const { software, core } = checkTargets.value
  if (software) void checkForUpdates(true)
  if (core) void refreshRuntimeCoreVersions(true)
}

const updatePage = ref<HTMLElement | null>(null)
watch([() => route.hash, updatePage], ([hash, page]) => {
  if (page) focusUpdateTarget(hash)
}, { flush: 'post' })

function openCoreUpdates() {
  beginnerGuide.pause()
  void router.push({ path: '/settings', query: { section: 'updates' }, hash: '#core-update' })
}

const activeCoreCard = computed(() => runtimeBackendCards.value.find(card => card.env && card.env === availability.value.env))
const coreStatus = computed(() => {
  const { env, supported, external, version, sync } = availability.value
  if (runtimeCoreUpdating.value || externalRuntimeInstalling.value) return { title: t('settings.runtimeCoreUpdating'), tone: 'info' }
  if (runtimeDetecting.value || app.runtimeCoreVersionsLoading) return { title: t('settings.updateChecking'), tone: 'info' }
  if (app.runtimeInfoError) return { title: t('settings.runtimeRefreshFailed'), tone: 'error' }
  if (!env) return { title: t('settings.coreUnavailable'), tone: 'default', hint: t('settings.coreSelectRuntime') }
  if (!supported) return { title: t('settings.coreUnavailable'), tone: 'default', hint: t('settings.coreUpdateUnsupported') }
  if (!external && runtimeManifestStatus(env, app.runtimeInfo?.manifestVersion) === 'newer') {
    return { title: t('settings.coreRequiresStudio'), tone: 'warning', hint: t('settings.runtimeManifestNewerHint') }
  }
  if (version) return { title: t('settings.updateAvailable'), tone: 'info' }
  if (sync) return { title: t('settings.syncRequired'), tone: 'warning' }
  const result = app.runtimeCoreVersions?.packages?.pymss
  const installed = env.pymssVersion || env.packageVersions?.pymss
  if (!result || !installed || result.error || !result.latestVersion || result.currentVersion !== installed || result.updateAvailable !== false) {
    return { title: t('settings.updateCheckFailed'), tone: 'error' }
  }
  return { title: t('settings.updateCurrent'), tone: 'success', current: true }
})
const coreUpdateHint = computed(() => {
  if (coreStatus.value.hint) return coreStatus.value.hint
  if (!availability.value.env) return ''
  const details = [runtimeCurrentLabel.value]
  if (currentCorePymssCoreVersion.value) details.push(`pymss-core ${currentCorePymssCoreVersion.value}`)
  if (availability.value.sync && availability.value.version) details.push(t('settings.syncRequired'))
  return details.join(' · ')
})
const currentCorePymssVersion = computed(() => (
  availability.value.env?.pymssVersion || availability.value.env?.packageVersions?.pymss || t('settings.runtimeCoreVersionUnknown')
))
const currentCorePymssCoreVersion = computed(() => (
  availability.value.env?.pymssCoreVersion || availability.value.env?.packageVersions?.['pymss-core'] || ''
))
const updateOverview = computed(() => {
  const { software, core, version, combinedHint } = availability.value
  if (updates.restartRequired) return { title: t('settings.updateRestartRequiredTitle'), tone: 'warning' }
  if (updates.status === 'downloading') return { title: t('settings.updateDownloading'), tone: 'info' }
  if (runtimeCoreUpdating.value || externalRuntimeInstalling.value) return coreStatus.value
  if (checkingUpdates.value || runtimeDetecting.value) {
    return { title: t('settings.updateChecking'), tone: 'info' }
  }
  if (updates.status === 'downloaded') {
    return { title: t(core ? combinedHint : 'settings.updateReady'), tone: core ? 'info' : 'success' }
  }
  if (updates.status === 'failed' && updates.installFailed) return { title: updates.failureTitle, tone: 'error' }
  if (software && core) return { title: t(combinedHint), tone: 'info' }
  if (software && updates.requiresManualInstall) return { title: t('settings.updateManualInstallTitle'), tone: 'warning' }
  if (software && updates.status !== 'failed') return { title: t('settings.softwareUpdateHint'), tone: 'info' }
  if (core) return { title: t(version ? 'settings.coreUpdateHint' : 'settings.coreSyncHint'), tone: 'info' }
  if (updates.status === 'failed' || coreStatus.value.tone === 'error') return { title: t('settings.updateCheckFailed'), tone: 'error' }
  if (updateSupported.value && updates.status === 'idle' && updates.lastCheckedAt) {
    if (coreStatus.value.current) return { title: t('settings.updateAllCurrent'), tone: 'success' }
    return { title: t('settings.updateSoftwareCurrent'), tone: 'default' }
  }
  if (!updateSupported.value && !availability.value.supported) return { title: t('settings.updateCheckUnavailable'), tone: 'default' }
  return { title: t('settings.updateIdle'), tone: 'default' }
})
const updateOverviewIcon = computed(() => {
  if (updateOverview.value.tone === 'success') return CheckmarkCircleOutline
  if (updateOverview.value.tone === 'warning' || updateOverview.value.tone === 'error') return AlertCircleOutline
  return CloudDownloadOutline
})

async function changeUpdateChannel(value: 'stable' | 'prerelease') {
  if (value === updateChannel.value) return
  if (value === 'prerelease') {
    const confirmed = await confirmRuntimeAction(
      t('settings.updateChannelPrereleaseTitle'),
      t('settings.updateChannelPrereleaseContent'),
      t('settings.updateChannelPrereleaseConfirm'),
    )
    if (!confirmed) return
  }
  updateChannel.value = value
  updates.dismiss()
  if (updateSupported.value) await checkForUpdates(true)
}

async function repairApplication() {
  if (updates.isBusy || updates.installationBlockedReason || !updates.integrity?.repairSupported) return
  const confirmed = await confirmRuntimeAction(
    t('settings.applicationRepairTitle'),
    t('settings.applicationRepairContent', { version: appVersion.value }),
    t('settings.applicationRepairConfirm'),
  )
  if (!confirmed) return
  try {
    await updates.repairApplication()
  } catch (error) {
    if (!updates.installFailed) message.error(error instanceof Error ? error.message : String(error))
  }
}

async function changeUpdateSource(value: 'auto' | 'github' | 'modelscope') {
  if (value === updateSource.value || updates.isBusy) return
  updateSource.value = value
  updates.dismiss()
  if (updateSupported.value) await checkForUpdates(true)
}

const SCALE_FACTOR_PRESET_VALUES = [0.75, 0.9, 1, 1.1, 1.25, 1.5] as const
const scaleFactorPercent = computed(() => formatScaleFactorLabel(scaleFactor.value))
const scaleSliderIndex = computed({
  get: () => {
    const current = normalizeScaleFactor(scaleFactor.value)
    const exact = SCALE_FACTOR_PRESET_VALUES.findIndex((value) => isSameScaleFactor(value, current))
    if (exact !== -1) return exact
    let nearest = 0
    let minDiff = Number.POSITIVE_INFINITY
    SCALE_FACTOR_PRESET_VALUES.forEach((value, index) => {
      const diff = Math.abs(value - current)
      if (diff < minDiff) {
        minDiff = diff
        nearest = index
      }
    })
    return nearest
  },
  set: (index: number) => {
    const value = SCALE_FACTOR_PRESET_VALUES[index]
    if (value !== undefined) updateScaleFactor(value)
  },
})
const scaleSliderMarks = computed<Record<number, string>>(() =>
  SCALE_FACTOR_PRESET_VALUES.reduce<Record<number, string>>((marks, value, index) => {
    marks[index] = formatScaleFactorLabel(value)
    return marks
  }, {}),
)
const isDefaultScaleFactor = computed(() => isSameScaleFactor(scaleFactor.value, DEFAULT_SCALE_FACTOR))
const maxConcurrentSeparationsInput = computed({
  get: () => normalizeConcurrentSeparations(maxConcurrentSeparations.value),
  set: (value) => {
    maxConcurrentSeparations.value = normalizeConcurrentSeparations(value)
  },
})
const dataDirEntries = computed(() => [
  { key: 'settings.editorProjectsDir', value: editorProjectsDir.value, fallback: 'editor-projects' },
  { key: 'settings.settingsDir', value: settingsDir.value, fallback: 'settings' },
  { key: 'settings.logsDir', value: logsDir.value, fallback: 'logs' },
])
const hasActiveModelDirUsage = computed(() => {
  const hasRunningWorkerTask = activeWorkerTasks.value.length > 0
  const hasDownloadingModel = Object.values(downloadTasks.value).some((item) => ['preparing', 'downloading'].includes(item.status))
  return hasRunningWorkerTask || hasDownloadingModel || isModelDirMigrating.value
})
const currentResolvedLanguageLabel = computed(() =>
  currentLocale.value === 'en'
    ? t('settings.languageEnglish')
    : t('settings.languageSimplifiedChinese'),
)
const appearanceThemeAccentLabel = computed(() =>
  t(`settings.themeAccent${themeAccent.value[0].toUpperCase()}${themeAccent.value.slice(1)}`),
)
const modelDirMigrationVisible = computed(() => modelDirMigrationState.value.status !== 'idle' && modelDirMigrationState.value.status !== 'confirm')
const modelDirMigrationProgress = computed(() => {
  const state = modelDirMigrationState.value
  if (['ready_to_switch', 'finalizing_cleanup', 'success'].includes(state.status)) return 100
  if (state.totalBytes > 0) return Math.max(0, Math.min(99, Math.round((state.copiedBytes / state.totalBytes) * 100)))
  if (state.totalFiles > 0) return Math.max(0, Math.min(99, Math.round((state.completedFiles / state.totalFiles) * 100)))
  return 0
})
const modelDirMigrationHasConflict = computed(() => modelDirMigrationState.value.status === 'conflict' && !!modelDirMigrationState.value.conflict)
const modelDirMigrationHasResult = computed(() => ['success', 'failed', 'aborted'].includes(modelDirMigrationState.value.status))
const isCheckingModelDir = ref(false)
const languageSelectWrap = ref<HTMLElement | null>(null)

function dirName(path: string, fallback: string) {
  const normalized = (path || '').trim().replace(/[\\/]+$/, '')
  if (!normalized) return fallback
  const segments = normalized.split(/[\\/]+/).filter(Boolean)
  return segments.at(-1) || fallback
}

function getEventOrigin(event: MouseEvent) {
  const target = event.currentTarget as HTMLElement | null
  if (!target) return { x: window.innerWidth / 2, y: window.innerHeight / 2 }
  const rect = target.getBoundingClientRect()
  return {
    x: rect.left + rect.width / 2,
    y: rect.top + rect.height / 2,
  }
}

function getElementOrigin(element: HTMLElement | null) {
  if (!element) return null
  const rect = element.getBoundingClientRect()
  return {
    x: rect.left + rect.width / 2,
    y: rect.top + rect.height / 2,
  }
}

function formatScaleFactorLabel(value: number) {
  return `${Math.round(normalizeScaleFactor(value) * 100)}%`
}

function isSameScaleFactor(left: unknown, right: unknown) {
  return Math.abs(normalizeScaleFactor(left) - normalizeScaleFactor(right)) < 0.001
}

function updateScaleFactor(value: number) {
  scaleFactor.value = normalizeScaleFactor(value)
}

function resetScaleFactorToDefault() {
  updateScaleFactor(DEFAULT_SCALE_FACTOR)
}

async function selectThemeMode(mode: ThemeMode, event: MouseEvent) {
  if (themeMode.value === mode) return
  const origin = animationsEnabled.value ? getEventOrigin(event) : undefined
  await runRippleViewTransition(() => {
    themeMode.value = mode
    applyTheme(mode, themeAccent.value)
  }, origin)
}

async function selectThemeAccent(accent: ThemeAccent, event: MouseEvent) {
  if (themeAccent.value === accent) return
  const origin = animationsEnabled.value ? getEventOrigin(event) : undefined
  await runRippleViewTransition(() => {
    themeAccent.value = accent
    applyTheme(themeMode.value, accent)
  }, origin)
}

async function selectLocale(code: LocaleSetting) {
  if (locale.value === code) return
  const origin = animationsEnabled.value
    ? (getElementOrigin(languageSelectWrap.value) || {
        x: window.innerWidth / 2,
        y: window.innerHeight / 2,
      })
    : undefined
  await runRippleViewTransition(() => {
    locale.value = code
    setLocale(code)
  }, origin)
}

async function revealPath(path: string) {
  try {
    await task.revealPath(path)
  } catch (error) {
    message.error(error instanceof Error ? error.message : String(error))
  }
}

async function openRuntimeCoreLog() {
  const path = runtimeCoreErrorLogPath.value
  if (!path) return
  try {
    await invoke('open_runtime_core_log', { path })
  } catch (error) {
    message.error(t('settings.runtimeCoreLogOpenFailed', { reason: error instanceof Error ? error.message : String(error) }))
  }
}

async function changeModelDir() {
  if (hasActiveModelDirUsage.value) {
    message.warning(t('settings.modelDirChangeBlocked'))
    return
  }
  const folder = await settings.pickModelDir()
  if (!folder) return
  isCheckingModelDir.value = true
  try {
    const result = await settings.prepareModelDirChange(folder)
    if (result.outcome === 'noop') {
      message.info(t('settings.modelDirSamePath'))
      return
    }
    if (result.outcome === 'switched') {
      message.success(t('settings.modelDirChanged'))
    }
  } catch (error) {
    message.error(error instanceof Error ? error.message : String(error))
  } finally {
    isCheckingModelDir.value = false
  }
}

async function changeOutputDir() {
  try {
    await settings.pickOutputDir()
  } catch (error) {
    message.error(error instanceof Error ? error.message : String(error))
  }
}

async function openExternalUrl(url: string) {
  try {
    await open(url)
  } catch (error) {
    message.error(error instanceof Error ? error.message : String(error))
  }
}


function closeModelDirMigrationDialog() {
  if (modelDirMigrationState.value.status === 'confirm') {
    settings.cancelModelDirChangeConfirmation()
    return
  }
  if (modelDirMigrationHasResult.value) {
    settings.clearModelDirMigrationState()
  }
}

async function confirmModelDirMigration() {
  try {
    await settings.confirmModelDirMigration()
  } catch (error) {
    message.error(error instanceof Error ? error.message : String(error))
  }
}

async function resolveModelDirConflict(action: 'overwrite' | 'skip' | 'abort') {
  try {
    await settings.resolveModelDirConflict(action)
  } catch (error) {
    message.error(error instanceof Error ? error.message : String(error))
  }
}

onMounted(async () => {
  await loadBuildInfo()
  if (applicationMaintenanceVisible.value) void updates.checkIntegrity()
  if (updateSupported.value) {
    void checkForUpdates(false)
  }
})

</script>

<template>
  <div class="page page--settings">
    <div class="page-header-compact">
      <div class="page-header-compact__main">
        <h1>{{ t('settings.title') }}</h1>
        <p>{{ t('settings.subtitle') }}</p>
      </div>
    </div>

    <div class="settings-shell">
      <aside class="settings-sidebar" :aria-label="t('settings.settingsNavigation')">
        <button
          v-for="section in settingsSections"
          :key="section.key"
          type="button"
          class="settings-nav-item"
          :class="{ active: activeSection === section.key }"
          :aria-current="activeSection === section.key ? 'true' : undefined"
          @click="selectSettingsSection(section.key)"
        >
          <span class="settings-nav-item__icon"><n-icon :component="section.icon" size="18" /></span>
          <span class="settings-nav-item__copy">
            <strong>{{ section.label }}<span v-if="section.key === 'updates' && availability.count" class="settings-update-dot" aria-hidden="true"></span></strong>
            <small>{{ section.hint }}</small>
          </span>
        </button>
      </aside>

      <div class="settings-content">
        <section v-if="activeSection === 'about'" class="about-panel">
          <article class="about-hero">
            <div class="about-hero__main">
              <div class="about-logo-wrap">
                <img class="about-logo" :src="appLogo" alt="Pymss Studio" />
              </div>
              <div class="about-hero__copy">
                <span class="about-eyebrow">{{ t('settings.aboutEyebrow') }}</span>
                <h2 class="about-hero__title">Pymss Studio</h2>
              </div>
            </div>

            <div class="about-stats" :aria-label="t('settings.about')">
              <div v-for="item in aboutVersionItems" :key="item.label" class="about-stat">
                <span class="about-stat__label">{{ item.label }}</span>
                <strong class="about-stat__value">{{ item.value }}</strong>
                <small class="about-stat__meta">{{ item.meta }}</small>
              </div>
            </div>
          </article>

          <article class="about-build-card" :class="`about-build-card--${buildVerification.tone}`">
            <div class="about-build-card__head">
              <span>{{ t('settings.officialVerification') }}</span>
              <strong>{{ buildVerification.label }}</strong>
            </div>
            <p>{{ buildVerification.description }}</p>
            <div class="about-build-fingerprint">
              <span>{{ t('settings.buildFingerprint') }}</span>
              <code>{{ buildFingerprint }}</code>
            </div>
          </article>

          <article class="about-info-card about-guide-card" data-guide="guide-help">
            <div class="section-title section-title--plain">
              <span class="section-title__icon"><n-icon :component="CompassOutline" size="18" /></span>
              <span>{{ t('beginnerGuide.label') }}</span>
            </div>
            <div class="about-guide-card__actions">
              <n-button v-if="settings.beginnerGuideProgress.status === 'active'" type="primary" @click="beginnerGuide.start()">
                <template #icon><n-icon :component="ChevronForwardOutline" /></template>
                {{ t('beginnerGuide.resume') }}
              </n-button>
              <n-button type="primary" secondary @click="beginnerGuide.start(true)">
                <template #icon><n-icon :component="RefreshOutline" /></template>
                {{ t('beginnerGuide.restart') }}
              </n-button>
              <n-button secondary @click="showParameterHelp = true">
                <template #icon><n-icon :component="OptionsOutline" /></template>
                {{ t('parameterHelp.label') }}
              </n-button>
            </div>
          </article>

          <div class="about-detail-grid">
            <article class="about-info-card about-info-card--license">
              <div class="section-title section-title--plain">
                <span class="section-title__icon">
                  <n-icon :component="DocumentTextOutline" size="18" />
                </span>
                <span>{{ t('settings.license') }}</span>
              </div>
              <div class="license-stack">
                <div class="license-row">
                  <span>{{ t('settings.desktopLicense') }}</span>
                  <strong>{{ desktopLicense }}</strong>
                </div>
                <div class="license-row">
                  <span>{{ t('settings.coreLicense') }}</span>
                  <strong>{{ coreLicense }}</strong>
                </div>
              </div>
            </article>

            <article class="about-info-card about-info-card--links">
              <div class="section-title section-title--plain">
                <span class="section-title__icon">
                  <n-icon :component="LinkOutline" size="18" />
                </span>
                <span>{{ t('settings.relatedLinks') }}</span>
              </div>
              <div class="about-link-list">
                <button
                  v-for="link in aboutLinks"
                  :key="link.url"
                  type="button"
                  class="about-link-item"
                  @click="openExternalUrl(link.url)"
                >
                  <span class="about-link-item__icon"><n-icon :component="link.icon" size="18" /></span>
                  <span class="about-link-item__label">{{ link.label }}</span>
                  <n-icon class="about-link-item__open" :component="OpenOutline" size="16" />
                </button>
              </div>
            </article>
          </div>
        </section>

        <section v-else-if="activeSection === 'updates'" ref="updatePage" class="updates-page">
          <header id="update-summary" tabindex="-1" class="update-summary-bar" :class="`update-summary-bar--${updateOverview.tone}`">
            <div class="update-summary-bar__main">
              <span class="update-summary-bar__icon" aria-hidden="true">
                <n-icon :component="updateOverviewIcon" size="24" />
              </span>
              <div class="update-summary-bar__copy">
                <div class="update-summary-bar__title-row">
                  <h2>{{ updateOverview.title }}</h2>
                  <span v-if="availability.count > 0" class="update-count-pill">
                    {{ t('settings.updatePendingCount', { count: availability.count }) }}
                  </span>
                </div>
                <div class="update-summary-bar__meta">
                  <template v-if="updateSupported">
                    <span>{{ t('settings.updateLastChecked', { time: updateLastCheckedLabel }) }}</span>
                    <span aria-hidden="true">·</span>
                  </template>
                  <span>{{ t(updateChannel === 'prerelease' ? 'settings.updateChannelPrerelease' : 'settings.updateChannelStable') }}</span>
                  <template v-if="updates.selectedSource">
                    <span aria-hidden="true">·</span>
                    <span>{{ t('settings.updateSelectedSource', { source: updateSelectedSourceLabel }) }}</span>
                  </template>
                </div>
              </div>
            </div>
            <n-button
              v-if="checkTargets.visible"
              type="primary"
              secondary
              class="update-summary-bar__check"
              :loading="checkingUpdates"
              :disabled="!checkTargets.software && !checkTargets.core"
              @click="checkAllUpdates"
            >
              <template #icon><n-icon :component="RefreshOutline" /></template>
              {{ checkUpdatesLabel }}
            </n-button>
          </header>

          <article
            id="software-update"
            class="about-info-card update-module-card"
            :class="{ 'update-module-card--active': updates.hasUpdate || updates.status === 'failed' }"
            tabindex="-1"
            aria-labelledby="software-update-title"
          >
            <header class="update-module__title-line">
              <span class="section-title__icon update-module__icon" aria-hidden="true">
                <n-icon :component="CloudDownloadOutline" size="20" />
              </span>
              <h3 id="software-update-title">{{ t('settings.softwareUpdate') }}</h3>
              <span class="update-status-pill" :class="`update-status-pill--${updateBadgeTone}`">
                <span class="update-status-pill__dot" aria-hidden="true" />
                {{ updateStatusLabel }}
              </span>
            </header>
            <div class="update-version-strip">
              <div class="update-version">
                <span>{{ t('settings.updateCurrentVersionLabel') }}</span>
                <strong>{{ appVersion }}</strong>
              </div>
              <template v-if="updateSupported && updates.latestVersion">
                <span class="update-version-arrow" aria-hidden="true">→</span>
                <div class="update-version update-version--target">
                  <span>{{ t(updates.status === 'downloaded' ? 'settings.downloadedVersion' : 'settings.availableVersion') }}</span>
                  <strong>{{ updates.latestVersion }}</strong>
                </div>
              </template>
            </div>
            <p class="update-module__desc">
              <n-tag v-if="updates.updateIsPrerelease" type="warning" size="small" :bordered="false" round>
                {{ t('settings.updatePrereleaseBadge') }}
              </n-tag>
              {{ softwareUpdateHint }}
            </p>

            <div v-if="updateSupported && updates.status === 'downloading'" class="update-module__progress" role="status" aria-live="polite">
              <div class="update-module__progress-head">
                <span>{{ t('settings.updateDownloadProgress', { percent: updates.downloadProgressPercent }) }}</span>
                <span v-if="inlineDownloadSpeedLabel">{{ inlineDownloadSpeedLabel }}</span>
              </div>
              <n-progress
                type="line"
                :height="6"
                :border-radius="999"
                :show-indicator="false"
                :percentage="updates.downloadProgressPercent"
                processing
                :aria-label="updateStatusLabel"
                :aria-valuetext="`${updates.downloadProgressPercent}%`"
              />
              <div class="update-module__progress-foot">
                <span>{{ inlineDownloadProgressLabel }}</span>
              </div>
            </div>

            <n-alert v-if="inlineUpdateNotice" type="warning" :bordered="false" class="update-module__alert">
              {{ inlineUpdateNotice }}
            </n-alert>
            <n-alert v-if="updates.status === 'failed' && !updates.installFailed && updates.error" type="error" :bordered="false" class="update-module__alert">
              {{ updates.error }}
            </n-alert>
            <footer class="update-module__actions">
              <n-button v-if="!updateSupported" type="primary" secondary @click="openExternalUrl(repoUrl + '/releases/latest')">
                <template #icon><n-icon :component="OpenOutline" /></template>
                {{ t('settings.updateOpenGitHub') }}
              </n-button>
              <template v-else-if="updates.hasUpdate && updates.status !== 'checking'">
                <n-button text type="primary" @click="updates.dialogVisible = true">
                  {{ t(updates.status === 'downloaded' ? 'settings.updateRestartOptions' : 'settings.updateView') }}
                </n-button>
                <n-button v-if="updates.requiresManualInstall" type="warning" @click="openExternalUrl(updates.manualInstallUrl || repoUrl + '/releases/latest')">
                  <template #icon><n-icon :component="OpenOutline" /></template>
                  {{ t('settings.updateOpenRelease') }}
                </n-button>
                <n-button
                  v-else-if="updates.status === 'downloaded'"
                  type="primary"
                  :loading="updates.restarting"
                  :disabled="Boolean(updates.installationBlockedReason)"
                  @click="startInlineUpdateRestart"
                >
                  <template #icon><n-icon :component="RefreshOutline" /></template>
                  {{ t('settings.updateRestart') }}
                </n-button>
                <n-button v-else-if="updates.status !== 'downloading'" type="primary" :disabled="updates.isInstallingUpdate" @click="startInlineUpdateDownload">
                  <template #icon><n-icon :component="CloudDownloadOutline" /></template>
                  {{ t('settings.updateDownload') }}
                </n-button>
              </template>
              <n-button v-else secondary @click="openExternalUrl(repoUrl + '/releases')">
                <template #icon><n-icon :component="OpenOutline" /></template>
                {{ t('settings.updateReleaseHistory') }}
              </n-button>
            </footer>
          </article>

          <article
            id="core-update"
            class="about-info-card update-module-card"
            :class="{ 'update-module-card--active': availability.core }"
            tabindex="-1"
            aria-labelledby="core-update-title"
          >
            <header class="update-module__title-line">
              <span class="section-title__icon update-module__icon" aria-hidden="true">
                <n-icon :component="HardwareChipOutline" size="20" />
              </span>
              <h3 id="core-update-title">{{ t('settings.inferenceCore') }}</h3>
              <span class="update-status-pill" :class="`update-status-pill--${coreStatus.tone}`">
                <span class="update-status-pill__dot" aria-hidden="true" />
                {{ coreStatus.title }}
              </span>
            </header>
            <div class="update-version-strip">
              <div v-if="availability.env" class="update-version">
                <span>{{ t('settings.updateCurrentVersionLabel') }}</span>
                <strong>{{ currentCorePymssVersion }}</strong>
              </div>
              <div v-else class="update-version">
                <span>{{ t('settings.detectedBackend') }}</span>
                <strong>{{ runtimeCurrentLabel }}</strong>
              </div>
              <template v-if="availability.version && latestPymssVersion">
                <span class="update-version-arrow" aria-hidden="true">→</span>
                <div class="update-version update-version--target">
                  <span>{{ t('settings.availableVersion') }}</span>
                  <strong>{{ latestPymssVersion }}</strong>
                </div>
              </template>
            </div>
            <p v-if="availability.external && availability.core" class="update-module__desc">{{ t('settings.externalRuntime.updateScope') }}</p>
            <p v-if="coreUpdateHint" class="update-module__desc">{{ coreUpdateHint }}</p>

            <div v-if="runtimeCoreUpdating" class="update-module__core-progress" role="status" aria-live="polite">
              <n-spin size="small" />
              <span>
                {{ app.runtimeCoreUpdateStatus === 'preparing' ? t('settings.runtimeCorePreparing') : app.runtimeCoreUpdateMessage }}
              </span>
            </div>
            <n-alert v-if="app.runtimeCoreUpdateStatus === 'error'" type="error" :bordered="false" class="update-module__alert">
              {{ runtimeCoreErrorSummary }}
              <n-button v-if="runtimeCoreErrorLogPath" size="small" tertiary @click="openRuntimeCoreLog">
                {{ t('settings.runtimeOpenInstallLog') }}
              </n-button>
            </n-alert>
            <n-alert
              v-if="(availability.external || app.externalRuntimeNeedsCheck) && app.externalRuntimeStatus === 'error' && app.externalRuntimeError?.code !== 'TASK_CANCELLED'"
              type="error"
              :bordered="false"
              class="update-module__alert"
            >
              {{ showPendingRegistrationWarning ? t('settings.externalRuntime.errors.ACTIVATION_UNCONFIRMED')
                : knownRuntimeErrorSummary(app.externalRuntimeError?.code || '', t) ?? t('settings.externalRuntime.installFailed') }}
              <n-button v-if="app.externalRuntimeNeedsCheck" size="small" :disabled="runtimeBusy" @click="app.verifyExternalRuntime()">
                {{ t('settings.externalRuntime.recheck') }}
              </n-button>
              <n-button size="small" tertiary @click="openExternalRuntime()">{{ t('settings.externalRuntime.viewDetails') }}</n-button>
            </n-alert>
            <footer class="update-module__actions">
              <n-button
                v-if="availability.core && !(availability.sync && availability.version) && !runtimeCoreUpdating && !externalRuntimeInstalling"
                text type="primary"
                @click="selectSettingsSection('runtime')"
              >
                {{ t('settings.runtime') }}
              </n-button>
              <n-button
                v-if="runtimeCoreUpdating"
                secondary
                :loading="runtimeCoreCancelling"
                :disabled="app.runtimeCoreUpdateStage === 'activate'"
                @click="cancelRuntimeCoreUpdate"
              >
                {{ t('common.cancel') }}
              </n-button>
              <n-button v-else-if="externalRuntimeInstalling" secondary @click="openExternalRuntime()">
                {{ t('settings.externalRuntime.viewProgress') }}
              </n-button>
              <n-button
                v-else-if="availability.external && availability.core && !app.externalRuntimeNeedsCheck"
                type="primary"
                :disabled="runtimeBusy || app.runtimeCoreVersionsLoading"
                @click="updateExternalRuntime"
              >
                {{ t('settings.runtimeCoreUpdate') }}
              </n-button>
              <template v-else-if="activeCoreCard && availability.core">
                <n-button
                  v-if="availability.sync"
                  :type="availability.version ? 'default' : 'primary'"
                  :secondary="availability.version"
                  :disabled="runtimeBusy"
                  @click="runRuntimeCoreOperation(activeCoreCard, 'sync')"
                >
                  {{ t('settings.runtimeCoreSync') }}
                </n-button>
                <n-button
                  v-if="availability.version"
                  type="primary"
                  :disabled="runtimeBusy || app.runtimeCoreVersionsLoading"
                  @click="updateRuntimeCore(activeCoreCard)"
                >
                  {{ t('settings.runtimeCoreUpdate') }}
                </n-button>
              </template>
              <n-button v-else secondary @click="selectSettingsSection('runtime')">
                {{ t('settings.manageUpdateRuntime') }}
              </n-button>
            </footer>
          </article>

          <article class="about-info-card update-prefs-card" aria-labelledby="update-preferences-title">
            <div id="update-preferences-title" class="section-title section-title--plain">
              <span class="section-title__icon" aria-hidden="true">
                <n-icon :component="OptionsOutline" size="18" />
              </span>
              <span>{{ t('settings.updatePreferences') }}</span>
            </div>

            <div class="update-prefs-list">
              <div class="update-pref-row">
                <div class="update-pref-row__copy">
                  <strong>{{ t('settings.updateChannelLabel') }}</strong>
                  <p>{{ updateChannel === 'prerelease' ? t('settings.updateChannelPrereleaseHint') : t('settings.updateChannelStableHint') }}</p>
                </div>
                <div class="update-pref-row__control">
                  <AppSelect
                    :aria-label="t('settings.updateChannelLabel')"
                    :value="updateChannel"
                    :options="updateChannelOptions"
                    :disabled="updates.isBusy"
                    size="small"
                    class="update-pref-select"
                    @update:value="changeUpdateChannel"
                  />
                </div>
              </div>

              <div v-if="updateSupported" class="update-pref-row">
                <div class="update-pref-row__copy">
                  <strong>{{ t('settings.updateSourceLabel') }}</strong>
                  <p>{{ t('settings.updateSourceAutoHint') }}</p>
                </div>
                <div class="update-pref-row__control">
                  <AppSelect
                    :aria-label="t('settings.updateSourceLabel')"
                    :value="updateSource"
                    :options="updateSourceOptions"
                    :disabled="updates.isBusy"
                    size="small"
                    class="update-pref-select"
                    @update:value="changeUpdateSource"
                  />
                </div>
              </div>

              <div v-if="applicationMaintenanceVisible" class="update-pref-row update-pref-row--maintenance">
                <div class="update-pref-row__copy">
                  <strong>{{ t('settings.applicationIntegrityCheck') }}</strong>
                  <p v-if="updates.integrityError" class="update-pref-row__error">
                    {{ t('settings.applicationIntegrityFailed') }} {{ updates.integrityError }}
                  </p>
                  <template v-else-if="updates.integrity?.supported">
                    <p>{{ t(updates.integrity.valid ? 'settings.applicationIntegrityValid' : 'settings.applicationIntegrityInvalid') }}</p>
                    <details v-if="updates.integrity.detail" class="update-integrity-details">
                      <summary>{{ t('settings.applicationIntegrityDetails') }}</summary>
                      <p>{{ updates.integrity.detail }}</p>
                    </details>
                  </template>
                </div>
                <div class="update-pref-row__actions">
                  <n-button size="small" secondary :loading="updates.integrityChecking" :disabled="updates.isBusy" @click="updates.checkIntegrity()">
                    {{ t('settings.applicationIntegrityCheck') }}
                  </n-button>
                  <n-button
                    size="small"
                    secondary
                    :disabled="updates.isBusy || Boolean(updates.installationBlockedReason) || !updates.integrity?.repairSupported"
                    :title="updates.installationBlockedReason"
                    @click="repairApplication"
                  >
                    {{ t('settings.applicationRepair') }}
                  </n-button>
                </div>
              </div>
            </div>
          </article>
        </section>

        <!-- Appearance -->
        <section v-else-if="activeSection === 'appearance'" class="settings-section-panel">
        <n-card class="settings-card settings-card--compact settings-card--appearance" :bordered="true" size="small">
          <template #header>
            <div class="section-title">
              <span class="section-title__icon">
                <n-icon :component="ColorPaletteOutline" size="18" />
              </span>
              <span>{{ t('settings.appearance') }}</span>
            </div>
          </template>

          <div class="appearance-list">
            <p class="appearance-hint">{{ t('settings.appearanceHint') }}</p>

            <div class="setting-row">
              <div class="setting-row__label">
                <label class="setting-row__title">{{ t('settings.theme') }}</label>
              </div>
              <div class="setting-row__control">
                <div class="theme-switcher">
                  <button
                    type="button"
                    :class="{ active: themeMode === 'system' }"
                    :aria-pressed="themeMode === 'system'"
                    @click="selectThemeMode('system', $event)"
                  >
                    {{ t('settings.themeSystem') }}
                  </button>
                  <button
                    type="button"
                    :class="{ active: themeMode === 'dark' }"
                    :aria-pressed="themeMode === 'dark'"
                    @click="selectThemeMode('dark', $event)"
                  >
                    {{ t('settings.themeDark') }}
                  </button>
                  <button
                    type="button"
                    :class="{ active: themeMode === 'light' }"
                    :aria-pressed="themeMode === 'light'"
                    @click="selectThemeMode('light', $event)"
                  >
                    {{ t('settings.themeLight') }}
                  </button>
                </div>
              </div>
            </div>

            <div class="setting-row">
              <div class="setting-row__label">
                <label class="setting-row__title">{{ t('settings.themeColor') }}</label>
              </div>
              <div class="setting-row__control">
                <div class="accent-dots">
                  <button
                    v-for="accent in themeAccentOptions"
                    :key="accent.value"
                    type="button"
                    class="accent-dot"
                    :class="{ active: themeAccent === accent.value }"
                    :aria-pressed="themeAccent === accent.value"
                    :title="accent.label"
                    :aria-label="accent.label"
                    @click="selectThemeAccent(accent.value, $event)"
                  >
                    <span
                      class="accent-dot__fill"
                      :style="{ background: `linear-gradient(135deg, ${accent.preview[0]} 0 50%, ${accent.preview[1]} 50% 100%)` }"
                    />
                  </button>
                  <span class="accent-current">{{ appearanceThemeAccentLabel }}</span>
                </div>
              </div>
            </div>

            <div class="setting-row">
              <div class="setting-row__label">
                <label class="setting-row__title">{{ t('settings.language') }}</label>
                <p v-if="locale === SYSTEM_LOCALE" class="setting-row__hint">
                  {{ t('settings.languageFollowSystemHint', { locale: currentResolvedLanguageLabel }) }}
                </p>
              </div>
              <div class="setting-row__control">
                <div ref="languageSelectWrap" class="language-select-wrap">
                  <AppSelect :aria-label="t('settings.language')"
                    :value="locale"
                    :options="languageOptions"
                    :consistent-menu-width="false"
                    @update:value="selectLocale"
                  />
                </div>
              </div>
            </div>

            <div class="setting-row">
              <div class="setting-row__label">
                <label class="setting-row__title">{{ t('settings.scaleFactor') }}</label>
                <button
                  type="button"
                  class="scale-reset"
                  :disabled="isDefaultScaleFactor"
                  @click="resetScaleFactorToDefault"
                >
                  {{ t('settings.restoreDefaultScale') }}
                </button>
              </div>
              <div class="setting-row__control">
                <div class="scale-control">
                  <n-slider
                    v-model:value="scaleSliderIndex"
                    v-slider-a11y="{ label: t('settings.scaleFactor'), valueText: scaleFactorPercent }"
                    :min="0"
                    :max="5"
                    :step="1"
                    :marks="scaleSliderMarks"
                    :tooltip="false"
                  />
                  <span class="scale-value">{{ scaleFactorPercent }}</span>
                </div>
              </div>
            </div>

            <div class="setting-row">
              <div class="setting-row__label">
                <label class="setting-row__title">{{ t('settings.animations') }}</label>
                <p class="setting-row__hint">{{ t('settings.animationsHint') }}</p>
              </div>
              <div class="setting-row__control">
                <n-switch :aria-label="t('settings.animations')" v-model:value="animationsEnabled" />
              </div>
            </div>
          </div>
        </n-card>
        </section>

        <!-- Runtime -->
        <section v-else-if="activeSection === 'runtime'" class="settings-section-panel runtime-section">
          <article class="about-hero runtime-hero" data-guide="runtime-overview">
            <div class="about-hero__main">
              <div class="section-title__icon runtime-hero__icon">
                <n-icon :component="TerminalOutline" size="18" />
              </div>
              <div class="about-hero__copy">
                <span class="about-eyebrow">{{ t('settings.runtime') }}</span>
                <h2 class="about-hero__title">{{ !app.runtimeInfo && !app.envInfo && runtimeDetecting ? t('settings.runtimeChecking') : runtimeCurrentLabel }}</h2>
                <p v-if="runtimeCurrentError" class="runtime-hero__desc runtime-hero__desc--error">{{ runtimeCurrentError }}</p>
                <p v-else-if="app.runtimeInfo?.activationValidation?.status === 'failed'" class="runtime-hero__desc runtime-hero__desc--error">{{ t('settings.runtimeRocmActivationFailed') }}</p>
                <p v-else class="runtime-hero__desc">{{ t('settings.runtimeDesc') }}</p>
              </div>
              <n-button size="small" secondary :loading="runtimeDetecting" :disabled="runtimeBusy" @click="detectRuntime" style="margin-left: auto; align-self: center;">
                {{ t('settings.runtimeDetect') }}
              </n-button>
            </div>

            <div class="about-stats" :aria-label="t('settings.runtime')">
              <div v-for="item in runtimeSummaryItems" :key="item.label" class="about-stat">
                <span class="about-stat__label">{{ item.label }}</span>
                <n-skeleton v-if="!app.runtimeInfo && !app.envInfo && runtimeDetecting" text width="65%" :sharp="false" />
                <strong v-else :key="item.value" class="about-stat__value runtime-value">{{ item.value }}</strong>
                <button v-if="item.showUpdates" type="button" class="runtime-update-link" @click="openCoreUpdates">
                  {{ t(availability.version ? 'settings.updateAvailable' : 'settings.syncRequired') }}
                  <n-icon :component="ChevronForwardOutline" size="12" />
                </button>
                <small v-else class="about-stat__meta">{{ item.meta }}</small>
              </div>
            </div>
          </article>

          <!-- Runtime Environments -->
          <article class="about-info-card runtime-envs-card">
            <div class="runtime-envs-card__content">
            <n-alert v-if="!app.runtimeManagementSupported" type="info" :bordered="false">
              {{ t('settings.runtimeCoreUpdatePlatformHint') }}
            </n-alert>
            <div class="section-title section-title--plain">
              <span class="section-title__icon">
                <n-icon :component="HardwareChipOutline" size="18" />
              </span>
              <span>{{ t('settings.runtimeBackendsSection') }}</span>
            </div>
            <div class="runtime-read-status" role="status" aria-live="polite">
              <span :class="{ 'runtime-read-status--error': app.runtimeInfoError }">
                <n-spin v-if="app.runtimeInfoLoading" :size="12" />
                <n-icon v-else :component="app.runtimeInfoError ? AlertCircleOutline : CheckmarkCircleOutline" size="14" />
                {{ t(app.runtimeInfoLoading ? 'settings.runtimeChecking' : app.runtimeInfoError ? 'settings.runtimeRefreshFailed' : 'settings.runtimeInfoReady') }}
              </span>
              <span v-if="app.envLoading">
                <n-spin :size="12" />{{ t('settings.runtimeDevicesChecking') }}
              </span>
              <span v-if="runtimeDiskMeasuring">
                <n-spin :size="12" />{{ t('settings.runtimeDiskMeasuring') }}
              </span>
              <span v-else-if="app.runtimeEnvSizesError" class="runtime-read-status--error">
                <n-icon :component="AlertCircleOutline" size="14" />{{ t('settings.runtimeDiskMeasureFailed') }}
              </span>
            </div>
            <p v-if="app.runtimeInfoError" class="runtime-read-error">{{ app.runtimeInfoError }}</p>
            <n-alert v-if="app.runtimeInstallActivationValidation?.status === 'failed'" type="warning" :bordered="false">
              {{ t(app.runtimeInstallActivationValidation.reason === 'selectedDeviceMappingUnavailable' ? 'settings.runtimeRocmDeviceMappingUnavailable' : 'settings.runtimeRocmActivationFailed') }}
              <details><summary>{{ t('settings.runtimeErrorDetails') }}</summary><pre class="runtime-core-error-details">{{ JSON.stringify(app.runtimeInstallActivationValidation, null, 2) }}</pre></details>
            </n-alert>
            <Transition name="runtime-content" mode="out-in" @after-enter="locateRuntimeBackend">
            <div v-if="!app.runtimeInfo && app.runtimeInfoLoading" key="loading" class="runtime-envs-list" :aria-label="t('settings.runtimeChecking')" aria-busy="true">
              <div v-for="backend in runtimeBackendCatalog" :key="backend.backend" class="runtime-env-card runtime-env-card--skeleton">
                <strong class="runtime-env-card__backend">{{ backend.label }}</strong>
                <n-skeleton text width="70%" :sharp="false" />
                <n-skeleton text width="45%" :sharp="false" />
                <n-skeleton height="24px" width="96px" :sharp="false" />
              </div>
            </div>
            <div v-else key="ready" class="runtime-envs-list">
              <div
                v-for="card in runtimeFullCards"
                :key="card.key"
                class="runtime-env-card"
                :data-runtime-backend="card.backend"
                :class="{
                  'runtime-env-card--active': card.state === 'active',
                  'runtime-env-card--muted': card.state === 'not_installed',
                  'runtime-env-card--requested': route.query.backend === card.backend,
                }"
              >
                <div class="runtime-env-card__head">
                  <strong class="runtime-env-card__backend">{{ card.label }}</strong>
                  <n-tag v-if="card.state === 'active'" :bordered="false" size="small" type="success" round>
                    {{ t('settings.runtimeActive') }}
                  </n-tag>
                  <n-tag v-else-if="card.state === 'installed'" :bordered="false" size="small" type="info" round>
                    {{ t('settings.runtimeInstalled') }}
                  </n-tag>
                  <n-tag v-if="card.env?.probeTimedOut" :bordered="false" size="small" type="warning" round>
                    {{ t('settings.runtimeProbeTimedOut') }}
                  </n-tag>
                  <n-tag v-else-if="card.health === 'degraded'" :bordered="false" size="small" type="warning" round>
                    {{ t('settings.runtimeHealthDegraded') }}
                  </n-tag>
                  <n-tag v-else-if="card.health === 'broken'" :bordered="false" size="small" type="error" round>
                    {{ t('settings.runtimeHealthBroken') }}
                  </n-tag>
                  <n-tag v-if="card.recommended" :bordered="false" size="small" type="warning" round>
                    {{ t('settings.runtimeRecommended') }}
                  </n-tag>
                  <n-tag
                    v-if="card.manifestOutdated"
                    :bordered="false"
                    size="small"
                    type="warning"
                    round
                    :title="card.state === 'active' ? undefined : runtimeManifestHint(card)"
                  >
                    {{ t('settings.runtimeManifestOutdated') }}
                  </n-tag>
                  <n-tag v-if="card.workflowGraphUnavailable" :bordered="false" size="small" type="warning" round>
                    {{ t('settings.runtimeWorkflowSupportOutdated') }}
                  </n-tag>
                </div>

                <p v-if="card.description" class="runtime-env-card__desc">{{ card.description }}</p>
                <p v-if="card.offCatalog" class="runtime-env-card__desc">{{ t('settings.runtimeBackendUnsupported') }}</p>
                <p v-if="card.vendorMissing" class="runtime-env-card__desc">{{ t('settings.runtimeVendorNotDetected') }}</p>
                <p v-if="card.env?.probeTimedOut" class="runtime-env-card__desc">{{ t('settings.runtimeProbeTimedOutHint') }}</p>
                <p v-else-if="card.health === 'broken'" class="runtime-env-card__desc">{{ t('settings.runtimeHealthBrokenHint') }}</p>
                <p v-if="card.manifestOutdated && card.state === 'active'" class="runtime-env-card__desc">
                  {{ runtimeManifestHint(card) }}
                </p>
                <p v-if="card.workflowGraphUnavailable" class="runtime-env-card__desc">
                  {{ card.env?.coreUpdateSupported === false
                    ? t('settings.runtimeWorkflowSupportBundledHint')
                    : t('settings.runtimeWorkflowSupportHint') }}
                </p>

                <div v-if="card.env" class="runtime-env-card__meta">
                  <span v-if="card.backend === 'rocm'">{{ t('settings.runtimeProfile', { profile: card.env.profileId || t('common.unknown') }) }}</span>
                  <span v-if="card.backend === 'rocm' && card.env.installedTargets?.length">{{ t('settings.runtimeTargets', { targets: card.env.installedTargets.join(', ') }) }}</span>
                  <span v-if="card.backend === 'rocm' && !card.env.probeTimedOut">{{ t(card.health === 'broken' ? 'settings.runtimeDependenciesBroken' : 'settings.runtimeDependenciesInstalled') }}</span>
                  <span v-if="card.env.torchVersion">{{ t('settings.runtimeTorchVersion', { version: card.env.torchVersion }) }}</span>
                  <span>{{ runtimeCoreVersionLabel(card) }}</span>
                  <template v-if="!card.env.probeTimedOut">
                    <span v-if="card.backend === 'rocm'" class="runtime-env-card__accel" :class="{ 'runtime-env-card__accel--ok': runtimeGpuStatus(runtimeGpuReportForEnvironment(app.runtimeGpuProbeReport, card.env), card.env?.activationValidation) === 'available' }">{{ t(`settings.runtimeGpuStatus_${runtimeGpuStatus(runtimeGpuReportForEnvironment(app.runtimeGpuProbeReport, card.env), card.env?.activationValidation)}`) }}</span>
                    <span v-else-if="runtimeAcceleratorReady(card.env, card.backend)" class="runtime-env-card__accel runtime-env-card__accel--ok">{{ t('settings.runtimeAcceleratorAvailable') }}</span>
                    <span v-else-if="card.backend !== 'cpu'" class="runtime-env-card__accel">{{ t('settings.runtimeAcceleratorUnavailable') }}</span>
                  </template>
                  <span v-if="card.diskLabel">{{ t('settings.runtimeDiskUsage', { size: card.diskLabel }) }}</span>
                </div>
                <div v-else-if="card.state === 'not_installed'" class="runtime-env-card__meta">
                  <span>{{ t('settings.runtimeInstallSizeHint', { size: card.sizeHint }) }}</span>
                  <span v-if="card.leftoverLabel" class="runtime-env-card__accel">
                    {{ t('settings.runtimeLeftover', { size: card.leftoverLabel }) }}
                  </span>
                </div>

                <div class="runtime-env-card__actions">
                  <n-button v-if="card.backend === 'rocm' && app.runtimeInfo?.platform !== 'linux' && card.state !== 'not_installed'" size="tiny" secondary :disabled="runtimeBusy" @click="openRocmInstaller()">{{ t(app.runtimeInfo?.seedPreparationRequired ? 'settings.runtimePrepareSeed' : 'settings.runtimeRocmManage') }}</n-button>
                  <n-button v-if="card.backend === 'rocm' && card.state === 'active'" size="tiny" secondary :disabled="runtimeBusy || card.health === 'broken'" :loading="runtimeGpuRunning" @click="probeRuntimeGpu()">{{ t('settings.runtimeGpuCheck') }}</n-button>
                  <n-button v-if="card.backend === 'rocm' && card.state === 'active' && runtimeGpuReport" size="tiny" tertiary @click="runtimeGpuDialogVisible = true">{{ t('settings.runtimeGpuResults') }}</n-button>
                  <template v-if="card.backend === 'rocm' && card.env?.source !== 'bundled' && app.runtimeInfo?.environmentRollbackAvailable">
                    <n-button size="tiny" secondary :disabled="runtimeBusy" @click="restoreRuntimeEnvironment">{{ t('settings.runtimeEnvironmentRollback') }}</n-button>
                    <span v-if="runtimeRollbackSizeLabel" class="runtime-env-card__accel">{{ t('settings.runtimeRollbackDiskUsage', { size: runtimeRollbackSizeLabel }) }}</span>
                  </template>
                  <n-button
                    v-if="app.runtimeManagementSupported && card.state === 'not_installed'"
                    size="tiny"
                    secondary
                    type="primary"
                    :loading="card.installing"
                    :disabled="runtimeBusy || !app.runtimeInfo"
                    @click="card.backend === 'rocm' && app.runtimeInfo?.platform !== 'linux' ? openRocmInstaller() : installBackend(card.backend)"
                  >
                    <template #icon><n-icon :component="DownloadOutline" /></template>
                    {{ card.installing ? t('settings.runtimeInstalling') : t('settings.runtimeInstallBackend') }}
                  </n-button>
                  <n-button
                    v-if="app.runtimeManagementSupported && card.state === 'installed' && card.health !== 'broken'"
                    size="tiny"
                    secondary
                    type="primary"
                    :loading="runtimeActivating === card.backend"
                    :disabled="runtimeBusy"
                    @click="activateInstalledRuntime(card)"
                  >
                    <template #icon><n-icon :component="PlayOutline" /></template>
                    {{ t('settings.runtimeActivateShort') }}
                  </n-button>
                  <n-button
                    v-if="app.runtimeManagementSupported && card.state !== 'not_installed'"
                    size="tiny"
                    tertiary
                    :loading="card.installing"
                    :disabled="runtimeBusy"
                    @click="installBackend(card.backend)"
                  >
                    {{ card.installing ? t('settings.runtimeInstalling') : t('settings.runtimeRepair') }}
                  </n-button>
                  <n-button
                    v-if="app.runtimeManagementSupported && runtimeCoreVersionCheckReady
                      && card.state === 'active'
                      && !availability.version
                      && !card.manifestNewer
                      && card.env?.source !== 'bundled'
                      && card.env?.coreUpdateSupported !== false"
                    size="tiny"
                    secondary
                    :loading="runtimeCoreUpdating && app.runtimeCoreUpdateMode === 'repair'"
                    :disabled="runtimeBusy"
                    @click="repairRuntimeDependencies(card)"
                  >
                    <template #icon><n-icon :component="RefreshOutline" /></template>
                    {{ t('settings.runtimeDependencyRepair') }}
                  </n-button>
                  <n-button
                    v-if="app.runtimeCoreUpdateSupported && card.state === 'active' && card.env?.coreUpdateSupported !== false && app.runtimeInfo?.rollbackAvailable"
                    size="tiny" secondary :disabled="runtimeBusy"
                    @click="runRuntimeCoreOperation(card, 'rollback')"
                  >
                    {{ t('settings.runtimeCoreRollback') }}
                  </n-button>
                  <n-button
                    v-if="card.env?.logPath"
                    size="tiny"
                    tertiary
                    @click="revealPath(card.env.logPath)"
                  >
                    {{ t('settings.runtimeViewLog') }}
                  </n-button>
                  <n-button
                    v-if="app.runtimeManagementSupported && card.leftover"
                    size="tiny"
                    tertiary
                    type="error"
                    :loading="runtimeDeleting === card.backend"
                    :disabled="runtimeBusy"
                    @click="deleteRuntime(card)"
                  >
                    <template #icon><n-icon :component="TrashOutline" /></template>
                    {{ t('settings.runtimeCleanLeftover') }}
                  </n-button>
                  <n-button
                    v-if="app.runtimeManagementSupported && card.state === 'installed' && card.env?.source !== 'bundled'"
                    size="tiny"
                    tertiary
                    type="error"
                    :loading="runtimeDeleting === card.backend"
                    :disabled="runtimeBusy"
                    @click="deleteRuntime(card)"
                  >
                    <template #icon><n-icon :component="TrashOutline" /></template>
                    {{ t('settings.runtimeDelete') }}
                  </n-button>
                </div>

                <div v-if="card.installing" class="runtime-env-card__progress">
                  <n-spin size="small" />
                  <span class="runtime-env-card__progress-msg" :title="app.runtimeInstallMessage">{{ app.runtimeInstallMessage }}</span>
                  <div class="runtime-env-card__progress-actions">
                    <n-button size="tiny" tertiary @click="runtimeLogDialogVisible = true">
                      <template #icon><n-icon :component="DocumentTextOutline" /></template>
                      {{ t('settings.runtimeShowInstallLog') }}
                    </n-button>
                    <n-button size="tiny" tertiary @click="cancelRuntimeInstall">
                      {{ t('common.cancel') }}
                    </n-button>
                  </div>
                </div>
                <div v-if="card.backend === 'rocm' && runtimeGpuRunning" class="runtime-env-card__progress" role="status" aria-live="polite">
                  <n-spin size="small" /><span class="runtime-env-card__progress-msg">{{ runtimeGpuProgress }}</span>
                  <n-button size="tiny" tertiary :loading="runtimeGpuCancelling" @click="cancelRuntimeGpuProbe">{{ t('common.cancel') }}</n-button>
                </div>
                <div v-if="card.state === 'active' && runtimeCoreUpdating" class="runtime-env-card__progress">
                  <n-spin size="small" />
                  <span class="runtime-env-card__progress-msg">
                    {{ app.runtimeCoreUpdateStatus === 'preparing' ? t('settings.runtimeCorePreparing') : app.runtimeCoreUpdateMessage || t(app.runtimeCoreUpdateMode === 'repair'
                      ? 'settings.runtimeDependencyRepairing'
                      : 'settings.runtimeCoreUpdating') }}
                  </span>
                  <n-button size="tiny" tertiary :loading="runtimeCoreCancelling" :disabled="app.runtimeCoreUpdateStage === 'activate'" @click="cancelRuntimeCoreUpdate">
                    {{ t('common.cancel') }}
                  </n-button>
                </div>
              </div>
              <div
                v-if="app.externalRuntimeSupported && (app.externalRuntime || externalRuntimeInstalling || app.externalRuntimeNeedsCheck)"
                class="runtime-env-card"
                data-runtime-backend="external"
                :class="{ 'runtime-env-card--active': app.externalRuntimeActive && !app.externalRuntimeNeedsCheck }"
              >
                <div class="runtime-env-card__head">
                  <strong class="runtime-env-card__backend">{{ t('settings.externalRuntime.name') }}</strong>
                  <n-tag v-if="app.externalRuntimeActive && !app.externalRuntimeNeedsCheck" :bordered="false" size="small" type="success" round>
                    {{ t('settings.runtimeActive') }}
                  </n-tag>
                  <n-tag v-else-if="app.externalRuntime && !app.externalRuntimeNeedsCheck" :bordered="false" size="small" type="info" round>
                    {{ t('settings.externalRuntime.registered') }}
                  </n-tag>
                  <n-tag v-if="!app.externalRuntimeNeedsCheck && app.externalRuntime?.probeTimedOut" :bordered="false" size="small" type="warning" round>
                    {{ t('settings.runtimeProbeTimedOut') }}
                  </n-tag>
                  <n-tag v-else-if="!app.externalRuntimeNeedsCheck && app.externalRuntime?.health === 'broken'" :bordered="false" size="small" type="error" round>
                    {{ t('settings.runtimeHealthBroken') }}
                  </n-tag>
                  <n-tag v-else-if="!app.externalRuntimeNeedsCheck && app.externalRuntime?.health === 'degraded'" :bordered="false" size="small" type="warning" round>
                    {{ t('settings.runtimeHealthDegraded') }}
                  </n-tag>
                </div>

                <code class="runtime-env-card__path">{{ registeredExternalRuntime?.pythonPath || app.externalRuntimeRequest?.pythonPath }}</code>
                <p v-if="!app.externalRuntimeNeedsCheck && app.externalRuntime?.initScript" class="runtime-env-card__desc">
                  {{ t('settings.externalRuntime.initScriptLine', {
                    path: app.externalRuntime.initScript,
                    count: app.externalRuntime.environmentVariables?.length || 0,
                  }, app.externalRuntime.environmentVariables?.length || 0) }}
                </p>
                <p v-if="!app.externalRuntimeNeedsCheck && app.externalRuntime?.probeTimedOut" class="runtime-env-card__desc">{{ t('settings.runtimeProbeTimedOutHint') }}</p>
                <p v-else-if="!app.externalRuntimeNeedsCheck && app.externalRuntime?.health === 'broken'" class="runtime-env-card__desc">{{ t('settings.externalRuntime.brokenHint') }}</p>

                <div v-if="!app.externalRuntimeNeedsCheck && app.externalRuntime" class="runtime-env-card__meta">
                  <span v-if="app.externalRuntime.pythonVersion">{{ t('settings.externalRuntime.pythonVersion', { version: app.externalRuntime.pythonVersion }) }}</span>
                  <span v-if="app.externalRuntime.torchVersion">{{ t('settings.runtimeTorchVersion', { version: app.externalRuntime.torchVersion }) }}</span>
                  <span>{{ runtimeCoreVersionLabel({
                    pymssVersion: app.externalRuntime.pymssVersion || app.externalRuntime.packageVersions?.pymss || '',
                    pymssCoreVersion: app.externalRuntime.pymssCoreVersion || app.externalRuntime.packageVersions?.['pymss-core'] || '',
                  }) }}</span>
                  <template v-if="!app.externalRuntime.probeTimedOut">
                    <span v-for="accelerator in externalRuntimeAccelerators" :key="accelerator.backend" class="runtime-env-card__accel runtime-env-card__accel--ok">
                      {{ acceleratorSummary(accelerator) }}
                    </span>
                    <span v-if="!externalRuntimeAccelerators.length" class="runtime-env-card__accel">{{ t('settings.externalRuntime.cpuOnly') }}</span>
                  </template>
                </div>

                <div v-if="registeredExternalRuntime" class="runtime-env-card__actions">
                  <n-button
                    v-if="!app.externalRuntimeNeedsCheck && !app.externalRuntimeActive && app.externalRuntime?.health !== 'broken'"
                    size="tiny"
                    secondary
                    type="primary"
                    :loading="externalRuntimeActivating"
                    :disabled="runtimeBusy"
                    @click="activateExternalRuntime"
                  >
                    <template #icon><n-icon :component="PlayOutline" /></template>
                    {{ t('settings.runtimeActivateShort') }}
                  </n-button>
                  <n-button size="tiny" secondary :disabled="runtimeBusy" @click="app.externalRuntimeNeedsCheck ? app.verifyExternalRuntime() : openExternalRuntime(externalRuntimeTarget)">
                    <template #icon><n-icon :component="RefreshOutline" /></template>
                    {{ t('settings.externalRuntime.recheck') }}
                  </n-button>
                  <n-button v-if="registeredExternalRuntime.logPath" size="tiny" tertiary @click="revealPath(registeredExternalRuntime.logPath)">
                    {{ t('settings.runtimeViewLog') }}
                  </n-button>
                  <n-button
                    size="tiny"
                    tertiary
                    type="error"
                    :loading="externalRuntimeRemoving"
                    :disabled="runtimeBusy"
                    @click="removeExternalRuntime"
                  >
                    <template #icon><n-icon :component="TrashOutline" /></template>
                    {{ t('settings.externalRuntime.remove') }}
                  </n-button>
                </div>

                <div v-if="externalRuntimeInstalling" class="runtime-env-card__progress" role="status" aria-live="polite">
                  <n-spin size="small" />
                  <span class="runtime-env-card__progress-msg">
                    {{ app.externalRuntimeStage ? t(`settings.externalRuntime.stages.${app.externalRuntimeStage}`) : t('settings.externalRuntime.installing') }}
                  </span>
                  <div class="runtime-env-card__progress-actions">
                    <n-button size="tiny" tertiary @click="openExternalRuntime()">{{ t('settings.externalRuntime.viewProgress') }}</n-button>
                    <n-button
                      v-if="app.externalRuntimeTaskId && app.externalRuntimeStage !== 'activate'"
                      size="tiny"
                      tertiary
                      :loading="externalRuntimeCancelling"
                      @click="cancelExternalRuntimeInstall"
                    >
                      {{ t('common.cancel') }}
                    </n-button>
                  </div>
                </div>
              </div>
              <section v-if="runtimeCompactCards.length" class="runtime-env-compact" :aria-label="t('settings.runtimeAvailableSection')">
                <h4 class="runtime-env-compact__title">{{ t('settings.runtimeAvailableSection') }}</h4>
                <div
                  v-for="card in runtimeCompactCards"
                  :key="card.key"
                  class="runtime-env-row"
                  :class="{ 'runtime-env-row--requested': route.query.backend === card.backend }"
                  :data-runtime-backend="card.backend"
                >
                  <strong class="runtime-env-card__backend">{{ card.label }}</strong>
                  <span class="runtime-env-row__desc" :title="card.description">{{ card.description }}</span>
                  <span class="runtime-env-row__meta">
                    <template v-if="card.vendorMissing">{{ t('settings.runtimeVendorNotDetectedShort') }} · </template>{{ t('settings.runtimeInstallSizeShort', { size: card.sizeHint }) }}
                  </span>
                  <n-button
                    v-if="app.runtimeManagementSupported"
                    size="tiny"
                    secondary
                    type="primary"
                    :disabled="runtimeBusy || !app.runtimeInfo"
                    @click="card.backend === 'rocm' && app.runtimeInfo?.platform !== 'linux' ? openRocmInstaller() : installBackend(card.backend)"
                  >
                    <template #icon><n-icon :component="DownloadOutline" /></template>
                    {{ t('settings.runtimeInstallBackend') }}
                  </n-button>
                </div>
              </section>
              <section
                v-if="app.externalRuntimeSupported && !app.externalRuntime && !externalRuntimeInstalling && !app.externalRuntimeNeedsCheck"
                class="runtime-env-compact"
                :aria-label="t('settings.externalRuntime.section')"
              >
                <h4 class="runtime-env-compact__title">{{ t('settings.externalRuntime.section') }}</h4>
                <div class="runtime-env-row runtime-env-row--external" data-runtime-backend="external">
                  <strong class="runtime-env-card__backend">{{ t('settings.externalRuntime.name') }}</strong>
                  <span class="runtime-env-row__desc" :title="externalRuntimeDescription">{{ externalRuntimeDescription }}</span>
                  <n-button size="tiny" secondary type="primary" :disabled="runtimeBusy || !app.runtimeInfo" @click="openExternalRuntime()">
                    <template #icon><n-icon :component="AddOutline" /></template>
                    {{ t('settings.externalRuntime.add') }}
                  </n-button>
                </div>
              </section>
              <n-alert
                v-if="(app.externalRuntimeSupported || app.externalRuntimeNeedsCheck) && app.externalRuntimeStatus === 'error' && !externalRuntimeDialogVisible
                  && (app.externalRuntimeNeedsCheck || app.externalRuntimeError?.code !== 'TASK_CANCELLED')"
                type="error"
                :bordered="false"
                :key="app.externalRuntimeError?.code"
                :closable="!showPendingRegistrationWarning"
                @close="app.clearExternalRuntimeResult()"
              >
                <div class="runtime-install-error">
                  <div class="runtime-install-error__message">{{ t(showPendingRegistrationWarning ? 'settings.externalRuntime.errors.ACTIVATION_UNCONFIRMED' : 'settings.externalRuntime.installFailed') }}</div>
                  <div class="runtime-install-error__actions">
                    <n-button size="small" tertiary @click="openExternalRuntime()">{{ t('settings.externalRuntime.viewDetails') }}</n-button>
                  </div>
                </div>
              </n-alert>
            </div>
            </Transition>
            <n-alert v-if="runtimeRecoveryNeeded && app.runtimeManagementSupported" type="warning" :bordered="false">
              <p>{{ t('settings.runtimeRecoveryRequired') }}</p>
              <n-button size="small" :disabled="runtimeBusy" @click="recoverRuntimeEnvironment">{{ t('settings.runtimeRecover') }}</n-button>
            </n-alert>
            <n-alert v-if="runtimeMaintenanceRunning" type="info" :bordered="false" role="status" aria-live="polite">
              {{ t(app.runtimeMaintenanceMode === 'rollback' ? 'settings.runtimeEnvironmentRestoring' : 'settings.runtimeRecovering') }}
              <n-button v-if="app.runtimeMaintenanceMode === 'rollback'" size="tiny" tertiary @click="cancelRuntimeMaintenance">{{ t('common.cancel') }}</n-button>
            </n-alert>
            <n-alert v-if="app.runtimeMaintenanceStatus === 'error'" type="error" :bordered="false">
              {{ runtimeErrorSummary(app.runtimeMaintenanceError, t) }}
              <details class="runtime-error-details"><summary>{{ t('settings.runtimeErrorDetails') }}</summary><pre>{{ runtimeErrorDetails(app.runtimeMaintenanceError) }}</pre></details>
              <n-button size="small" :disabled="runtimeBusy" @click="recoverRuntimeEnvironment">{{ t('settings.runtimeRecover') }}</n-button>
            </n-alert>
            <n-alert v-if="app.runtimeMaintenanceStatus === 'success' || app.runtimeMaintenanceStatus === 'cancelled'" :type="app.runtimeMaintenanceStatus === 'success' ? 'success' : 'info'" :bordered="false">{{ t(app.runtimeMaintenanceStatus === 'success' ? 'settings.runtimeCoreOperationSuccess' : 'settings.runtimeCoreOperationCancelled') }}</n-alert>
            <n-alert v-if="app.runtimeCoreUpdateStatus === 'success' || app.runtimeCoreUpdateStatus === 'cancelled'" :type="app.runtimeCoreUpdateStatus === 'success' ? 'success' : 'info'" :bordered="false">
              {{ t(app.runtimeCoreUpdateStatus === 'success' ? 'settings.runtimeCoreOperationSuccess' : 'settings.runtimeCoreOperationCancelled') }}
            </n-alert>

            <p v-if="runtimeDiskTotalLabel" class="setting-row__hint runtime-disk-total">
              {{ t('settings.runtimeDiskTotal', { size: runtimeDiskTotalLabel }) }}
            </p>

            <div class="runtime-mirror-row">
              <label class="text-muted text-sm">{{ t('settings.runtimeMirrorLabel') }}</label>
              <AppSelect :aria-label="t('settings.runtimeMirrorLabel')" v-model:value="runtimeMirror" size="small" class="runtime-mirror-row__select" :options="[
                { label: t('onboarding.runtimeMirrorAuto'), value: 'auto' },
                { label: t('onboarding.runtimeMirrorUstc'), value: 'ustc' },
                { label: t('onboarding.runtimeMirrorTsinghua'), value: 'tsinghua' },
                { label: t('onboarding.runtimeMirrorAliyun'), value: 'aliyun' },
                { label: t('onboarding.runtimeMirrorTencent'), value: 'tencent' },
                { label: t('onboarding.runtimeMirrorPypi'), value: 'pypi' },
              ]" />
            </div>

            <n-alert v-if="app.runtimeInstallStatus === 'error'" type="error" :show-icon="true">
              <div class="runtime-install-error">
                <div class="runtime-install-error__message">{{ app.runtimeInstallMessage }}</div>
                <div class="runtime-install-error__actions">
                  <n-button
                    size="small"
                    tertiary
                    @click="runtimeLogDialogVisible = true"
                  >
                    <template #icon><n-icon :component="DocumentTextOutline" /></template>
                    {{ t('settings.runtimeShowInstallLog') }}
                  </n-button>
                  <n-button v-if="app.runtimeInfo?.logPath" size="small" tertiary @click="revealPath(app.runtimeInfo.logPath)">
                    {{ t('settings.runtimeOpenInstallLog') }}
                  </n-button>
                  <n-button size="small" secondary :disabled="runtimeBusy" @click="retryRuntimeInstall">
                    {{ t('settings.runtimeRetryInstall') }}
                  </n-button>
                </div>
              </div>
            </n-alert>

            <n-alert v-if="app.runtimeCoreUpdateStatus === 'error'" type="error" :show-icon="true">
              <div class="runtime-install-error">
                <div class="runtime-install-error__message">{{ runtimeCoreErrorSummary }}</div>
                <details class="runtime-error-details">
                  <summary>{{ t('settings.runtimeErrorDetails') }}</summary>
                  <pre>{{ runtimeCoreErrorDetails }}</pre>
                </details>
                <div v-if="runtimeCoreErrorLogPath || app.runtimeCoreUpdateError?.code === 'RUNTIME_MANIFEST_INCOMPATIBLE'" class="runtime-install-error__actions">
                  <n-button v-if="app.runtimeCoreUpdateError?.code === 'RUNTIME_MANIFEST_INCOMPATIBLE'" size="small" tertiary @click="selectSettingsSection('updates')">
                    {{ t('settings.runtimeCoreOpenAppUpdate') }}
                  </n-button>
                  <n-button v-if="runtimeCoreErrorLogPath" size="small" tertiary @click="openRuntimeCoreLog">
                    {{ t('settings.runtimeOpenInstallLog') }}
                  </n-button>
                </div>
              </div>
            </n-alert>

            <div v-if="!runtimeInstalling && app.runtimeInstallLogs.length" class="runtime-log-trigger">
              <n-button size="small" tertiary @click="runtimeLogDialogVisible = true">
                <template #icon><n-icon :component="DocumentTextOutline" /></template>
                {{ t('settings.runtimeShowInstallLog') }}
              </n-button>
            </div>
            </div>
          </article>

          <article v-if="settings.appPaths?.cliPath" class="about-info-card" aria-labelledby="runtime-cli-title">
            <h2 id="runtime-cli-title" class="section-title runtime-cli-title">
              <span class="section-title__icon" aria-hidden="true">
                <n-icon :component="TerminalOutline" size="18" />
              </span>
              {{ t('settings.cliLauncher') }}
            </h2>
            <RuntimeCliSettings :launcher="settings.appPaths.cliPath" :platform="settings.appPaths.cliPlatform"
              :extract-and-run="settings.appPaths.cliExtractAndRun" />
          </article>
        </section>

        <!-- Paths -->
        <section v-else-if="activeSection === 'paths'" class="settings-section-panel">
        <n-card class="settings-card settings-card--feature settings-card--paths" :bordered="true" size="small">
          <template #header>
            <div class="section-title">
              <span class="section-title__icon">
                <n-icon :component="FolderOpenOutline" size="18" />
              </span>
              <span>{{ t('settings.dataDir') }}</span>
            </div>
          </template>

          <div class="path-panel">
            <div class="path-panel__intro">{{ t('settings.pathsHint') }}</div>

            <div class="path-root-block">
              <div class="path-root-row">
                <code class="path-root" :title="dataRoot || t('common.notSet')">{{ dataRoot || t('common.notSet') }}</code>
                <n-button secondary size="small" :disabled="!dataRoot" @click="revealPath(dataRoot)">
                  {{ t('common.open') }}
                </n-button>
              </div>
            </div>

            <div class="path-primary-grid" data-guide="settings-paths">
              <div class="path-item path-item--primary">
                <div class="path-item__head">
                  <div class="path-item__head-copy">
                    <strong>{{ t('settings.modelDir') }}</strong>
                  </div>
                  <div class="path-item__actions">
                    <n-tag v-if="hasActiveModelDirUsage && !isModelDirMigrating" :bordered="false" size="small" type="warning">
                      {{ t('settings.modelDirInUse') }}
                    </n-tag>
                    <n-button
                      secondary
                      type="primary"
                      size="small"
                      :loading="isCheckingModelDir"
                      :disabled="hasActiveModelDirUsage || isCheckingModelDir"
                      @click="changeModelDir"
                    >
                      <template #icon><n-icon :component="SwapHorizontalOutline" /></template>
                      {{ t('settings.changeModelDir') }}
                    </n-button>
                  </div>
                </div>
                <code class="path-item__value" :title="modelDir || t('common.notSet')">{{ modelDir || t('common.notSet') }}</code>
              </div>

              <div class="path-item path-item--primary">
                <div class="path-item__head">
                  <div class="path-item__head-copy">
                    <strong>{{ t('settings.outputDir') }}</strong>
                  </div>
                  <div class="path-item__actions">
                    <n-button secondary type="primary" size="small" @click="changeOutputDir">
                      <template #icon><n-icon :component="FolderOpenOutline" /></template>
                      {{ t('settings.changeOutputDir') }}
                    </n-button>
                  </div>
                </div>
                <code class="path-item__value" :title="outputDir || t('common.notSet')">{{ outputDir || t('common.notSet') }}</code>
              </div>
            </div>

            <div class="path-grid">
              <div v-for="entry in dataDirEntries" :key="entry.key" class="path-subcard">
                <span>{{ t(entry.key) }}</span>
                <code class="path-field__value" :title="entry.value || entry.fallback">{{ dirName(entry.value, entry.fallback) }}</code>
              </div>
            </div>
          </div>
        </n-card>
        </section>

        <!-- Defaults & Execution -->
        <section v-else-if="activeSection === 'defaults'" class="settings-section-panel">
        <n-card class="settings-card" :bordered="true" size="small">
          <template #header>
            <div class="section-title">
              <span class="section-title__icon">
                <n-icon :component="SettingsOutline" size="18" />
              </span>
              <span>{{ t('settings.defaults') }}</span>
            </div>
          </template>

          <div class="settings-merged-layout">
            <section class="settings-group">
              <div class="setting-field" data-guide="settings-device">
                <label class="text-muted text-sm">{{ t('settings.defaultDevice') }}</label>
                <AppSelect :aria-label="t('settings.defaultDevice')"
                  v-model:value="defaultDevice"
                  :options="deviceOptions"
                />
              </div>
            </section>

            <section class="settings-group" data-guide="settings-downloads">
              <div class="setting-field">
                <label class="text-muted text-sm">{{ t('settings.downloadSource') }}</label>
                <AppSelect :aria-label="t('settings.downloadSource')"
                  v-model:value="downloadSource"
                  :options="[
                    { label: 'ModelScope', value: 'modelscope' },
                    { label: 'Hugging Face', value: 'huggingface' },
                    { label: 'HF Mirror', value: 'hf-mirror' },
                  ]"
                />
              </div>
              <div class="setting-field">
                <label class="text-muted text-sm">{{ t('settings.downloadMethod') }}</label>
                <AppSelect :aria-label="t('settings.downloadMethod')"
                  v-model:value="downloadMethod"
                  :options="downloadMethodOptions"
                />
                <p class="text-muted text-sm setting-field__hint">{{ t('settings.downloadMethodHint') }}</p>
              </div>
            </section>

            <section class="settings-group">
              <div class="setting-field">
                <label class="text-muted text-sm">{{ t('settings.proxyMode') }}</label>
                <AppSelect :aria-label="t('settings.proxyMode')"
                  v-model:value="proxyMode"
                  :options="proxyModeOptions"
                />
                <p class="text-muted text-sm setting-field__hint">{{ t('settings.proxyModeHint') }}</p>
              </div>
              <div v-if="proxyMode === 'custom'" class="proxy-custom-grid">
                <div class="setting-field">
                  <label class="text-muted text-sm">{{ t('settings.proxyUrl') }}</label>
                  <n-input
                    v-model:value="proxyUrl"
                    :placeholder="t('settings.proxyUrlPlaceholder')"
                    clearable
                    size="small"
                  />
                </div>
                <div class="setting-field">
                  <label class="text-muted text-sm">{{ t('settings.proxyBypass') }}</label>
                  <n-input
                    v-model:value="proxyBypass"
                    :placeholder="t('settings.proxyBypassPlaceholder')"
                    size="small"
                  />
                </div>
              </div>
              <div class="setting-field">
                <label class="text-muted text-sm">{{ t('settings.proxyTest') }}</label>
                <div class="proxy-test-row">
                  <n-button
                    size="small"
                    secondary
                    :loading="proxyTestLoading"
                    :disabled="proxyMode === 'custom' && !proxyUrl.trim()"
                    @click="testProxyConnection"
                  >
                    {{ t('settings.proxyTest') }}
                  </n-button>
                  <span v-if="proxyTestStatus === 'success'" class="proxy-test-info">
                    <n-icon :component="CheckmarkCircleOutline" size="14" color="var(--success)" />
                    <span class="proxy-test-info__text">{{ proxyTestMessage }}</span>
                  </span>
                  <n-tag
                    v-else-if="proxyTestStatus === 'error'"
                    size="small"
                    type="error"
                    round
                    :bordered="false"
                  >{{ t('settings.proxyTestFailed') }}</n-tag>
                  <n-tag
                    v-else-if="proxyTestStatus === 'testing'"
                    size="small"
                    :bordered="false"
                  >{{ t('settings.proxyTesting') }}</n-tag>
                </div>
                <div v-if="proxyTestStatus === 'error' && proxyTestMessage" class="proxy-test-error">
                  <div class="proxy-test-error__head">
                    <n-icon :component="AlertCircleOutline" size="14" color="var(--danger)" />
                    <span>{{ proxyTestMessage }}</span>
                  </div>
                  <p v-if="proxyTestSuggestion" class="proxy-test-error__tip">{{ proxyTestSuggestion }}</p>
                </div>
              </div>
            </section>

            <section class="settings-group settings-group--soft">
              <div class="settings-group__head">
                <span class="settings-group__icon">
                  <n-icon :component="SpeedometerOutline" size="16" />
                </span>
                <span>{{ t('settings.execution') }}</span>
              </div>
              <div class="setting-field">
                <label class="text-muted text-sm">{{ t('settings.maxConcurrentSeparations') }}</label>
                <n-input-number v-number-a11y="t('settings.maxConcurrentSeparations')"
                  v-model:value="maxConcurrentSeparationsInput"
                  :min="1"
                  :max="settings.MAX_CONCURRENT_SEPARATIONS"
                  :precision="0"
                  :step="1"
                  clearable
                  style="width: 100%;"
                />
                <p class="text-muted text-sm setting-field__hint">
                  {{ t('settings.maxConcurrentSeparationsHint') }}
                </p>
              </div>
            </section>

            <section class="settings-group settings-group--soft" aria-labelledby="task-reminders-title">
              <div class="settings-group__head" id="task-reminders-title">
                <span class="settings-group__icon">
                  <n-icon :component="NotificationsOutline" size="16" />
                </span>
                <span>{{ t('settings.taskReminders') }}</span>
              </div>
              <div class="setting-switch-row">
                <div class="setting-switch-row__copy">
                  <span class="text-muted text-sm">{{ t('settings.taskSystemNotifications') }}</span>
                  <p id="task-reminders-hint" class="text-muted text-sm setting-field__hint">
                    {{ systemNotificationSupported ? t('settings.taskRemindersHint') : t('settings.taskSystemNotificationsUnavailable') }}
                  </p>
                </div>
                <div class="task-reminder-row__actions">
                  <n-button v-if="canPreviewTaskNotification" size="small" ghost
                    :aria-label="t('settings.sendNotificationPreviewLabel')" @click="previewTaskNotification">
                    {{ t('settings.sendNotificationPreview') }}
                  </n-button>
                  <n-switch :value="systemNotificationSupported && settings.taskSystemNotifications"
                    :disabled="!systemNotificationSupported" :aria-disabled="!systemNotificationSupported"
                    :loading="preparingTaskNotifications"
                    :aria-label="t('settings.taskSystemNotifications')" aria-describedby="task-reminders-hint"
                    @update:value="setTaskNotifications" />
                </div>
              </div>
            </section>

            <section class="settings-group settings-group--soft">
              <div class="settings-group__head">
                <span class="settings-group__icon">
                  <n-icon :component="TerminalOutline" size="16" />
                </span>
                <span>{{ t('settings.developerMode') }}</span>
              </div>
              <div class="setting-field setting-field--switch">
                <div class="setting-switch-row">
                  <div class="setting-switch-row__copy">
                    <label class="text-muted text-sm">{{ t('settings.developerModeTitle') }}</label>
                    <p class="text-muted text-sm setting-field__hint">
                      {{ t('settings.developerModeHint') }}
                    </p>
                  </div>
                  <n-switch :aria-label="t('settings.developerModeTitle')" v-model:value="developerMode" />
                </div>
              </div>
            </section>
          </div>
        </n-card>
        </section>
      </div>
    </div>

    <ExternalRuntimeDialog
      v-model:show="externalRuntimeDialogVisible"
      :recheck="externalRuntimeRecheck"
      :mirror="runtimeMirror"
      :locale="currentLocale"
      :busy="runtimeOperationBusy && !externalRuntimeInstalling"
      @reveal="revealPath"
    />
    <n-modal :aria-label="t('settings.runtimeRocmManage')" v-model:show="rocmDialogVisible" preset="card" style="width:min(720px, 94vw)" :title="t('settings.runtimeRocmManage')" :mask-closable="!rocmPlanLoading" :closable="!rocmPlanLoading">
      <div class="rocm-environment-selection">
        <p class="text-muted text-sm">{{ t('settings.runtimeRocmSelectionHint') }}</p>
        <n-spin v-if="app.runtimeHardwareInventoryLoading" size="small" />
        <n-alert v-if="app.runtimeHardwareInventoryError" type="error">{{ runtimeErrorSummary(app.runtimeHardwareInventoryError, t) }}<n-button size="small" @click="openRocmInstaller(rocmForceRepair)">{{ t('onboarding.checkAgain') }}</n-button></n-alert>
        <n-checkbox-group v-model:value="app.selectedRocmDeviceIds" :disabled="rocmPlanLoading || runtimeInstalling">
          <n-space vertical>
            <n-checkbox v-for="device in rocmDevices" :key="device.id" :value="device.id"><span>{{ device.name }}</span><small class="rocm-device-detail">{{ device.architectureConfidence === 'confirmed' && device.gfx ? device.gfx : t('settings.runtimeRocmArchitectureUnknown') }}<template v-if="device.driverVersion"> · {{ device.driverVersion }}</template></small></n-checkbox>
          </n-space>
        </n-checkbox-group>
        <n-alert v-if="rocmIdentityUnconfirmed" type="warning">{{ t('settings.runtimeRocmDeviceIdentityUnknown') }}</n-alert>
        <p v-if="!app.runtimeHardwareInventoryLoading && !rocmDevices.length" class="text-muted text-sm">{{ t('settings.runtimeRocmNoDevices') }}</p>
        <label>{{ t('settings.runtimeRocmProfile') }}</label>
        <AppSelect :aria-label="t('settings.runtimeRocmProfile')" v-model:value="rocmProfileId" :to="true" :options="rocmProfileOptions" :placeholder="t('settings.runtimeRocmProfile')" :disabled="rocmPlanLoading || runtimeInstalling" />
        <template v-if="rocmProfile?.availableTargets.length && rocmAction !== 'prepareSeed'">
          <label>{{ t('settings.runtimeRocmManualTargets') }}</label>
          <AppSelect :aria-label="t('settings.runtimeRocmManualTargets')" v-model:value="rocmManualTargets" :to="true" multiple clearable :options="rocmTargetOptions" :placeholder="t('common.notSet')" :disabled="rocmPlanLoading || runtimeInstalling" />
          <p class="text-muted text-sm">{{ t('settings.runtimeRocmSelectedTargets', { targets: rocmTargets.join(', ') || t('common.unknown') }) }}</p>
          <n-alert v-if="rocmUnconfirmed && !rocmManualTargets.length" type="warning">{{ t('settings.runtimeRocmUnknownHint') }}</n-alert>
        </template>
        <n-alert v-if="rocmSupport.driver === 'outdated'" type="warning">{{ t('settings.runtimeRocmDriverOutdated', { release: rocmProfile?.minimumDriverRelease }) }}</n-alert>
        <p v-else-if="rocmSupport.driver === 'unknown' && rocmProfile?.minimumDriverRelease" class="text-muted text-sm">{{ t('settings.runtimeRocmDriverRequirement', { release: rocmProfile.minimumDriverRelease }) }}</p>
        <n-alert v-if="rocmSupport.unlistedTargets.length" type="warning">{{ t('settings.runtimeRocmUnlistedTargets', { targets: rocmSupport.unlistedTargets.join(', ') }) }}</n-alert>
        <n-alert v-if="rocmAction === 'useInstalled'" type="success">{{ t('settings.runtimeRocmAlreadyCovered') }}</n-alert>
        <n-alert v-if="rocmAction === 'prepareSeed'" type="info">{{ t('settings.runtimePrepareSeedHint') }}</n-alert>
        <div v-if="rocmPlan" class="rocm-plan-summary">
          <strong>{{ t(rocmPlan.action === 'prepareSeed' ? 'settings.runtimePrepareSeed' : `settings.runtimeRocmAction_${rocmPlan.action || 'install'}`) }} · {{ rocmPlan.profileId }}</strong>
          <p v-if="(rocmPlan.resolvedTargets || rocmPlan.targets || []).length">{{ t('settings.runtimeRocmResolvedTargets', { targets: (rocmPlan.resolvedTargets || rocmPlan.targets || []).join(', ') }) }}</p>
          <p v-if="rocmPlan.downloadBytes !== null && rocmPlan.downloadBytes !== undefined">{{ t('settings.runtimeInstallSizeHint', { size: rocmPlan.downloadBytes === 0 ? '0 B' : formatBytes(rocmPlan.downloadBytes) }) }}</p>
          <n-alert v-if="!rocmPlan.installationEnabled" type="warning">{{ t('settings.runtimeProfileUnavailable') }}</n-alert>
          <n-alert v-else-if="rocmLockUnavailable" type="warning">{{ t('settings.runtimeLockUnavailable') }}</n-alert>
          <n-checkbox v-if="rocmPlan.requiresPreviewAcceptance && !rocmLockUnavailable" v-model:checked="rocmAcceptPreview" :disabled="rocmProfile?.releaseState !== 'preview' || !rocmPlan.installationEnabled">{{ t('settings.runtimeRocmAcceptPreview') }}</n-checkbox>
        </div>
        <n-alert v-if="rocmActionError" type="error">{{ rocmActionError }}</n-alert>
      </div>
      <template #footer><n-space justify="end"><n-button :disabled="rocmPlanLoading" @click="rocmDialogVisible = false">{{ t('common.cancel') }}</n-button><n-button v-if="!rocmPlan" type="primary" :loading="rocmPlanLoading" :disabled="!rocmSelectionValid || runtimeBusy" @click="prepareRocmPlan">{{ t(rocmAction === 'useInstalled' ? 'settings.runtimeRocmUseInstalled' : 'settings.runtimeRocmReviewPlan') }}</n-button><n-button v-else type="primary" :disabled="!rocmPlanReady || runtimeBusy" @click="confirmRocmInstall">{{ t(rocmAction === 'prepareSeed' ? 'settings.runtimePrepareSeed' : 'common.confirm') }}</n-button></n-space></template>
    </n-modal>

    <n-modal :aria-label="t('settings.modelDirCheckingTitle')"
      :show="isCheckingModelDir"
      style="width:min(420px, 88vw)"
      preset="card"
      :title="t('settings.modelDirCheckingTitle')"
      :mask-closable="false"
      :closable="false"
    >
      <div class="checking-dialog">
        <n-spin size="large" />
        <p class="checking-dialog__text">{{ t('settings.modelDirCheckingHint') }}</p>
      </div>
    </n-modal>

    <n-modal :aria-label="t('settings.modelDirMigrationConfirmTitle')"
      :show="modelDirMigrationState.status === 'confirm'"
      style="width:min(720px, 92vw)"
      preset="card"
      :title="t('settings.modelDirMigrationConfirmTitle')"
      :mask-closable="false"
      :closable="false"
      @close="closeModelDirMigrationDialog"
    >
      <div class="migration-dialog">
        <p class="migration-dialog__lead">{{ t('settings.modelDirMigrationConfirmLead') }}</p>
        <div class="migration-summary-grid">
          <div class="migration-summary-card migration-summary-card--path">
            <span>{{ t('settings.modelDirMigrationSource') }}</span>
            <code :title="modelDirMigrationState.sourceModelDir">{{ modelDirMigrationState.sourceModelDir }}</code>
          </div>
          <div class="migration-summary-card migration-summary-card--path">
            <span>{{ t('settings.modelDirMigrationTarget') }}</span>
            <code :title="modelDirMigrationState.targetModelDir">{{ modelDirMigrationState.targetModelDir }}</code>
          </div>
          <div class="migration-summary-card">
            <span>{{ t('settings.modelDirMigrationFileCount') }}</span>
            <strong>{{ modelDirMigrationState.totalFiles }}</strong>
          </div>
          <div class="migration-summary-card">
            <span>{{ t('settings.modelDirMigrationTotalSize') }}</span>
            <strong>{{ formatByteCount(modelDirMigrationState.totalBytes) }}</strong>
          </div>
        </div>

        <n-alert v-if="modelDirMigrationState.preparation?.diskInsufficient" type="error" :show-icon="true" style="margin-top: 12px">
          {{ t('settings.modelDirMigrationDiskInsufficientHint', { available: formatByteCount(modelDirMigrationState.preparation?.diskAvailableBytes), needed: formatByteCount(modelDirMigrationState.preparation.minimumRequiredBytes) }) }}
        </n-alert>
        <n-alert v-else type="warning" :show-icon="true" style="margin-top: 12px">
          {{ t('settings.modelDirMigrationCloseWarning') }}
        </n-alert>
        <n-alert v-if="(modelDirMigrationState.preparation?.conflictCount || 0) > 0" type="info" :show-icon="true" style="margin-top: 8px">
          {{ t(modelDirMigrationState.preparation?.canOverwrite === false && !modelDirMigrationState.preparation.diskInsufficient
            ? 'settings.modelDirMigrationSkipRequired' : 'settings.modelDirMigrationConflictHint', { count: modelDirMigrationState.preparation?.conflictCount || 0 }) }}
        </n-alert>
      </div>
      <template #footer>
        <div class="migration-dialog__footer">
          <n-button @click="closeModelDirMigrationDialog">{{ t('common.cancel') }}</n-button>
          <n-button type="primary" :disabled="!!modelDirMigrationState.preparation?.diskInsufficient" @click="confirmModelDirMigration">{{ t('settings.modelDirMigrationStart') }}</n-button>
        </div>
      </template>
    </n-modal>

    <n-modal :aria-label="t('settings.modelDirMigrationTitle')"
      :show="modelDirMigrationVisible"
      style="width:min(760px, 92vw)"
      preset="card"
      :title="t('settings.modelDirMigrationTitle')"
      :mask-closable="false"
      :closable="modelDirMigrationHasResult"
      @close="closeModelDirMigrationDialog"
    >
      <div class="migration-dialog">
        <div class="migration-dialog__status">
          <div>
            <strong>{{ modelDirMigrationState.message || t('settings.modelDirMigrationPreparing') }}</strong>
            <p>{{ t('settings.modelDirMigrationProgressText', { completed: modelDirMigrationState.completedFiles, total: modelDirMigrationState.totalFiles }) }}</p>
          </div>
        </div>

        <n-progress :aria-label="t('settings.modelDirMigrationTitle')" :aria-valuetext="`${modelDirMigrationProgress}% · ${t('settings.modelDirMigrationProgressText', { completed: modelDirMigrationState.completedFiles, total: modelDirMigrationState.totalFiles })}`"
          type="line"
          :percentage="modelDirMigrationProgress"
          :show-indicator="true"
          :height="12"
          :border-radius="8"
          status="default"
        />

        <div class="migration-progress-meta">
          <span>{{ t('settings.modelDirMigrationByteProgress', { copied: formatByteCount(modelDirMigrationState.copiedBytes), total: formatByteCount(modelDirMigrationState.totalBytes) }) }}</span>
          <span>{{ t('settings.modelDirMigrationProgressText', { completed: modelDirMigrationState.completedFiles, total: modelDirMigrationState.totalFiles }) }}</span>
        </div>

        <div class="migration-summary-grid">
          <div class="migration-summary-card">
            <span>{{ t('settings.modelDirMigrationSource') }}</span>
            <code>{{ modelDirMigrationState.sourceModelDir }}</code>
          </div>
          <div class="migration-summary-card">
            <span>{{ t('settings.modelDirMigrationTarget') }}</span>
            <code>{{ modelDirMigrationState.targetModelDir }}</code>
          </div>
        </div>

        <div v-if="modelDirMigrationState.currentPath" class="migration-current-path">
          <span>{{ t('settings.modelDirMigrationCurrentFile') }}</span>
          <code>{{ modelDirMigrationState.currentPath }}</code>
        </div>

        <n-alert v-if="modelDirMigrationHasConflict && modelDirMigrationState.conflict" type="warning" :show-icon="true">
          <template #header>{{ t('settings.modelDirMigrationConflictTitle') }}</template>
          <div class="migration-conflict">
            <p>{{ t('settings.modelDirMigrationConflictPrompt') }}</p>
            <code>{{ modelDirMigrationState.conflict.destinationPath }}</code>
            <small>{{ t('settings.modelDirMigrationConflictApplyAll') }}</small>
            <p v-if="!modelDirMigrationState.conflict.canOverwrite">
              {{ t('settings.modelDirMigrationOverwriteUnavailable', {
                available: formatByteCount(modelDirMigrationState.conflict.diskAvailableBytes),
                needed: formatByteCount(modelDirMigrationState.conflict.overwriteRequiredBytes),
              }) }}
            </p>
          </div>
        </n-alert>

        <n-alert v-if="modelDirMigrationState.status === 'failed'" type="error" :show-icon="true">
          {{ modelDirMigrationState.error || t('settings.modelDirMigrationFailedHint') }}
        </n-alert>

        <n-alert v-if="modelDirMigrationState.status === 'aborted'" type="default" :show-icon="true">
          {{ t('settings.modelDirMigrationAbortedHint') }}
        </n-alert>

        <n-alert v-if="modelDirMigrationState.status === 'success' && modelDirMigrationState.cleanupFailedFiles.length" type="warning" :show-icon="true">
          {{ t('settings.modelDirMigrationCleanupFailedHint', { count: modelDirMigrationState.cleanupFailedFiles.length }) }}
        </n-alert>
        <n-alert v-if="modelDirMigrationState.ownershipUpdateFailed" type="warning">
          {{ t('settings.modelDirMigrationOwnershipWarning') }}
        </n-alert>
      </div>
      <template #footer>
        <div class="migration-dialog__footer">
          <template v-if="modelDirMigrationHasConflict">
            <n-button :loading="modelDirMigrationState.resolvingConflict" @click="resolveModelDirConflict('skip')">
              {{ t('settings.modelDirMigrationSkip') }}
            </n-button>
            <n-button type="warning" :disabled="!modelDirMigrationState.conflict?.canOverwrite" :loading="modelDirMigrationState.resolvingConflict" @click="resolveModelDirConflict('overwrite')">
              {{ t('settings.modelDirMigrationOverwrite') }}
            </n-button>
            <n-button type="error" secondary :loading="modelDirMigrationState.resolvingConflict" @click="resolveModelDirConflict('abort')">
              {{ t('settings.modelDirMigrationAbort') }}
            </n-button>
          </template>
          <template v-else-if="modelDirMigrationHasResult">
            <n-button type="primary" @click="closeModelDirMigrationDialog">{{ t('common.confirm') }}</n-button>
          </template>
          <template v-else>
            <n-button disabled>{{ t('settings.modelDirMigrationCloseBlocked') }}</n-button>
          </template>
        </div>
      </template>
    </n-modal>

    <n-modal :aria-label="t('settings.runtimeGpuResults')" v-model:show="runtimeGpuDialogVisible" style="width:min(760px, 92vw)" preset="card" :title="t('settings.runtimeGpuResults')">
      <div class="runtime-gpu-report" :aria-busy="runtimeGpuRunning">
        <p class="setting-row__hint">{{ t('settings.runtimeGpuScope') }}</p>
        <n-checkbox v-model:checked="runtimeGpuIncludeFp16" :disabled="runtimeGpuRunning" :aria-disabled="runtimeGpuRunning">{{ t('settings.runtimeGpuIncludeFp16') }}</n-checkbox>
        <div v-if="runtimeGpuRunning" class="runtime-env-card__progress" role="status" aria-live="polite">
          <n-spin size="small" /><span class="runtime-env-card__progress-msg">{{ runtimeGpuProgress }}</span>
        </div>
        <n-alert v-else-if="app.runtimeGpuProbeStatus === 'error'" type="error" :bordered="false">
          {{ runtimeErrorSummary(app.runtimeGpuProbeError, t) }}
          <details class="runtime-error-details"><summary>{{ t('settings.runtimeErrorDetails') }}</summary><pre>{{ runtimeErrorDetails(app.runtimeGpuProbeError) }}</pre></details>
        </n-alert>
        <n-alert v-else-if="app.runtimeGpuProbeStatus === 'cancelled'" type="info" :bordered="false">{{ t('settings.runtimeCoreOperationCancelled') }}</n-alert>
        <template v-if="runtimeGpuReport">
          <n-alert :type="runtimeGpuStatus(runtimeGpuReport) === 'available' ? 'success' : 'warning'" :bordered="false">{{ t(`settings.runtimeGpuStatus_${runtimeGpuStatus(runtimeGpuReport)}`) }}</n-alert>
          <p class="setting-row__hint">{{ t('settings.runtimeGpuCheckedAt', { date: formatDateTime(runtimeGpuReport.checkedAt) || runtimeGpuReport.checkedAt }) }}</p>
          <p v-if="!runtimeGpuReport.cacheReusable" class="setting-row__hint">{{ t('settings.runtimeGpuFreshCheck') }}</p>
          <p v-if="!runtimeGpuReport.deviceCapabilities.length">{{ t('settings.runtimeGpuNoDevices') }}</p>
          <p v-if="runtimeGpuReport.message" class="setting-row__hint">{{ runtimeGpuReport.message }}</p>
          <section v-for="device in runtimeGpuReport.deviceCapabilities" :key="device.index" class="runtime-gpu-device">
            <strong>{{ device.name }} · {{ device.gfx || device.rawArchitecture || t('common.unknown') }}</strong>
            <details v-for="mode in device.modes" :key="mode.mode" class="runtime-error-details">
              <summary>{{ mode.mode === 'miopen' ? 'MIOpen' : 'Native HIP' }} · {{ t(mode.basicAvailable ? 'settings.runtimeGpuModeAvailable' : 'settings.runtimeGpuModeUnavailable') }}</summary>
              <p v-if="mode.message && mode.status !== 'completed'" class="setting-row__hint">{{ mode.message }}</p>
              <ul class="runtime-gpu-checks">
                <li v-for="check in mode.checks" :key="`${check.id}:${check.precision || ''}`">
                  <span>{{ runtimeGpuCheckLabel(check.id) }}<template v-if="check.precision"> ({{ check.precision }})</template> · {{ t(`settings.runtimeGpuCheck_${check.status}`) }}</span>
                  <p v-if="check.message && check.status !== 'passed'">{{ check.message }}</p>
                  <details v-if="check.status !== 'passed' && (check.exceptionType || check.detail)" class="runtime-error-details">
                    <summary>{{ t('settings.runtimeErrorDetails') }}</summary>
                    <pre>{{ [check.exceptionType, check.detail].filter(Boolean).join('\n') }}</pre>
                  </details>
                </li>
              </ul>
            </details>
          </section>
        </template>
      </div>
      <template #footer>
        <div class="runtime-gpu-actions">
          <n-button v-if="runtimeGpuRunning" :loading="runtimeGpuCancelling" @click="cancelRuntimeGpuProbe">{{ t('common.cancel') }}</n-button>
          <n-button v-else :disabled="runtimeBusy" @click="probeRuntimeGpu(runtimeGpuIncludeFp16)">{{ t('settings.runtimeGpuCheck') }}</n-button>
          <n-button @click="runtimeGpuDialogVisible = false">{{ t('common.close') }}</n-button>
        </div>
      </template>
    </n-modal>

    <n-modal :aria-label="t('settings.runtimeInstallLogTitle')"
      v-model:show="runtimeLogDialogVisible"
      style="width:min(760px, 92vw)"
      preset="card"
      :title="t('settings.runtimeInstallLogTitle')"
    >
      <div class="runtime-log-dialog">
        <div v-if="runtimeInstalling" class="runtime-log-dialog__status">
          <n-spin size="small" />
          <span>{{ app.runtimeInstallMessage }}</span>
        </div>
        <n-alert v-else-if="app.runtimeInstallStatus === 'error'" type="error" :show-icon="true" style="margin-bottom: 8px">
          {{ app.runtimeInstallMessage }}
        </n-alert>
        <n-alert v-else-if="app.runtimeInstallStatus === 'success'" type="success" :show-icon="true" style="margin-bottom: 8px">
          {{ t('settings.runtimeInstallLogSuccess') }}
        </n-alert>
        <div v-if="app.runtimeInstallLogs.length" ref="runtimeLogPre" class="runtime-log-dialog__pre"><TaskLogConsole :lines="app.runtimeInstallLogs" embedded /></div>
        <div v-if="app.runtimeInfo?.logPath" class="runtime-log-dialog__path">
          <code>{{ app.runtimeInfo.logPath }}</code>
          <n-button size="tiny" tertiary @click="revealPath(app.runtimeInfo.logPath)">
            {{ t('settings.runtimeOpenInstallLog') }}
          </n-button>
        </div>
        <p v-if="!app.runtimeInstallLogs.length && !app.runtimeInfo?.logPath" class="runtime-log-dialog__empty">
          {{ t('settings.runtimeInstallLogEmpty') }}
        </p>
      </div>
    </n-modal>
    <InferenceParameterHelp v-model:show="showParameterHelp" :model-type="modelStore.models.find(entry => entry.name === modelStore.selectedModel)?.modelType" />
  </div>
</template>

<style scoped>
.rocm-environment-selection { display: grid; gap: 12px; max-height: min(65vh, 620px); overflow-y: auto; padding-right: 4px; }
.rocm-environment-selection p { margin: 0; }
.rocm-device-detail { display: block; color: var(--on-surface-muted); overflow-wrap: anywhere; }
.rocm-plan-summary { display: grid; gap: 8px; padding: 12px; background: var(--surface-2); border-radius: 8px; overflow-wrap: anywhere; }

.page--settings {
  max-width: var(--page-max-width-reading);
}

.page-header-compact {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
}

.page-header-compact__main {
  min-width: 0;
}

.settings-shell {
  display: grid;
  grid-template-columns: minmax(200px, 220px) minmax(0, 1fr);
  gap: 20px;
  align-items: start;
}

.settings-sidebar {
  position: sticky;
  top: 18px;
  display: grid;
  gap: 4px;
  padding: 8px;
  border: 1px solid color-mix(in srgb, var(--outline) 50%, transparent);
  border-radius: 16px;
  background: color-mix(in srgb, var(--surface-1) 78%, transparent);
}

.settings-update-dot {
  display: inline-block;
  width: 7px;
  height: 7px;
  margin-left: 6px;
  border-radius: 50%;
  background: var(--primary);
  vertical-align: middle;
}

.settings-nav-item {
  width: 100%;
  display: grid;
  grid-template-columns: 32px minmax(0, 1fr);
  gap: 10px;
  align-items: center;
  padding: 9px 10px;
  border: 1px solid transparent;
  border-radius: 12px;
  color: var(--on-surface-muted);
  background: transparent;
  cursor: pointer;
  text-align: left;
  transition: color 160ms ease, background 180ms ease, border-color 180ms ease;
}

.settings-nav-item:hover {
  color: var(--on-surface);
  background: color-mix(in srgb, var(--surface-3) 50%, transparent);
}

.settings-nav-item.active {
  color: color-mix(in srgb, var(--primary-strong) 86%, var(--on-surface));
  border-color: color-mix(in srgb, var(--primary-border) 38%, transparent);
  background: color-mix(in srgb, var(--primary-soft) 28%, var(--surface-2));
}

.settings-nav-item__icon {
  width: 32px;
  height: 32px;
  display: grid;
  place-items: center;
  border-radius: 10px;
  background: color-mix(in srgb, var(--surface-2) 65%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--outline) 32%, transparent);
}

.settings-nav-item.active .settings-nav-item__icon {
  background: color-mix(in srgb, var(--primary-soft) 48%, var(--surface-2));
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--primary-border) 42%, transparent);
}

.settings-nav-item__copy {
  display: grid;
  gap: 2px;
  min-width: 0;
}

.settings-nav-item__copy strong {
  color: inherit;
  font-size: 13px;
  font-weight: 700;
  line-height: 1.3;
}

.settings-nav-item__copy small {
  color: color-mix(in srgb, currentColor 70%, var(--on-surface-muted));
  font-size: 11px;
  line-height: 1.35;
}

.settings-content {
  min-width: 0;
  display: grid;
  gap: 16px;
}

.settings-section-panel {
  display: block;
  min-width: 0;
}

.settings-section-panel > :deep(.n-card) {
  width: 100%;
}

.about-panel {
  display: grid;
  gap: 16px;
}

.about-hero,
.about-info-card {
  border: 1px solid color-mix(in srgb, var(--outline) 48%, transparent);
  background: color-mix(in srgb, var(--surface-1) 82%, transparent);
  box-shadow: inset 0 1px 0 color-mix(in srgb, white 8%, transparent);
}

.about-hero {
  display: flex;
  flex-direction: column;
  gap: 16px;
  padding: 20px 22px;
  border-radius: 20px;
}

.about-hero__main {
  display: flex;
  align-items: center;
  gap: 18px;
  min-width: 0;
}

.about-logo-wrap {
  flex: 0 0 auto;
  width: 80px;
  height: 80px;
  display: grid;
  place-items: center;
  border-radius: 20px;
  background: color-mix(in srgb, var(--surface-2) 70%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--outline) 40%, transparent);
}

.about-logo {
  width: 62px;
  height: 62px;
  object-fit: contain;
}

.about-hero__copy {
  min-width: 0;
  flex: 1 1 auto;
}

.about-eyebrow {
  display: inline-flex;
  align-items: center;
  min-height: 22px;
  padding: 0 9px;
  border-radius: 999px;
  color: color-mix(in srgb, var(--primary-strong) 88%, var(--on-surface));
  background: color-mix(in srgb, var(--primary-soft) 42%, transparent);
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.02em;
  white-space: nowrap;
}

.about-hero__title {
  margin: 8px 0 4px;
  color: var(--on-surface);
  font-size: clamp(22px, 2.6vw, 28px);
  font-weight: 700;
  letter-spacing: -0.03em;
  line-height: 1.15;
  white-space: nowrap;
}

.about-hero__tagline {
  margin: 0;
  color: var(--on-surface-muted);
  font-size: 13px;
  line-height: 1.6;
}

.about-hero__tech {
  margin: 8px 0 0;
  color: color-mix(in srgb, var(--on-surface-muted) 92%, var(--on-surface));
  font-size: 12px;
  line-height: 1.65;
}

.about-stats {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
  width: 100%;
  min-width: 0;
}

.about-stat {
  display: grid;
  gap: 1px;
  min-width: 0;
  padding: 10px 12px;
  border-radius: 12px;
  background: color-mix(in srgb, var(--surface-2) 55%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--outline) 32%, transparent);
}

.about-stat__label {
  overflow: hidden;
  color: var(--on-surface-muted);
  font-size: clamp(10px, 1.1vw, 11px);
  font-weight: 600;
  line-height: 1.3;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.about-stat__value {
  overflow: hidden;
  color: var(--on-surface);
  font-size: clamp(14px, 1.6vw, 16px);
  font-weight: 700;
  line-height: 1.2;
  font-variant-numeric: tabular-nums;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.about-stat__meta {
  overflow: hidden;
  color: color-mix(in srgb, var(--on-surface-muted) 88%, var(--on-surface));
  font-size: clamp(9px, 1vw, 10px);
  font-weight: 600;
  line-height: 1.3;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.about-build-card {
  display: grid;
  gap: 10px;
  padding: 16px 18px;
  border: 1px solid color-mix(in srgb, var(--outline) 36%, transparent);
  border-radius: 16px;
  background: color-mix(in srgb, var(--surface-2) 38%, transparent);
}

.about-build-card--official {
  border-color: color-mix(in srgb, #22c55e 34%, var(--outline));
  background: color-mix(in srgb, #22c55e 8%, var(--surface-2));
}

.about-build-card--development {
  border-color: color-mix(in srgb, #f2c94c 38%, var(--outline));
  background: color-mix(in srgb, #f2c94c 8%, var(--surface-2));
}

.about-build-card__head,
.about-build-fingerprint {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  min-width: 0;
}

.about-build-card__head span,
.about-build-fingerprint span {
  color: var(--on-surface-muted);
  font-size: 12px;
  font-weight: 700;
}

.about-build-card__head strong {
  color: var(--on-surface);
  font-size: 14px;
  font-weight: 800;
}

.about-build-card p {
  margin: 0;
  color: var(--on-surface-muted);
  font-size: 13px;
  line-height: 1.6;
}

.about-build-fingerprint code {
  min-width: 0;
  overflow-wrap: anywhere;
  color: var(--on-surface);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
  font-weight: 700;
  text-align: right;
}

.updates-page {
  container: updates / inline-size;
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px;
  min-width: 0;
}

.update-summary-bar,
.update-prefs-card {
  grid-column: 1 / -1;
}

@container updates (width < 760px) {
  .update-module-card { grid-column: 1 / -1; }
}

.update-summary-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  min-height: 96px;
  padding: 18px 22px;
  border: 1px solid color-mix(in srgb, var(--summary-color) 22%, var(--outline));
  border-radius: 16px;
  --summary-color: var(--primary);
  background: linear-gradient(110deg, color-mix(in srgb, var(--summary-color) 8%, var(--surface-1)), color-mix(in srgb, var(--surface-1) 85%, transparent) 80%);
}

.update-summary-bar--success { --summary-color: var(--success); }
.update-summary-bar--warning { --summary-color: var(--warning); }
.update-summary-bar--error { --summary-color: var(--danger); }

.update-summary-bar__main {
  display: flex;
  align-items: center;
  gap: 14px;
  min-width: 0;
}

.update-summary-bar__icon {
  flex: 0 0 auto;
  width: 46px;
  height: 46px;
  display: grid;
  place-items: center;
  border-radius: 14px;
  color: var(--summary-color);
  background: color-mix(in srgb, var(--summary-color) 10%, var(--surface-1));
  border: 1px solid color-mix(in srgb, var(--summary-color) 18%, transparent);
}

.update-summary-bar__copy {
  display: grid;
  gap: 3px;
  min-width: 0;
}

.update-summary-bar__title-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  min-width: 0;
}

.update-summary-bar__title-row h2 {
  margin: 0;
  color: var(--on-surface);
  font-size: 18px;
  font-weight: 700;
  line-height: 1.35;
}

.update-count-pill {
  display: inline-flex;
  align-items: center;
  min-height: 20px;
  padding: 0 8px;
  border-radius: 999px;
  color: var(--primary-strong);
  background: color-mix(in srgb, var(--primary-soft) 72%, var(--surface-2));
  font-size: 11px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}

.update-summary-bar__meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 8px;
  color: var(--on-surface-muted);
  font-size: 12px;
  line-height: 1.45;
  font-variant-numeric: tabular-nums;
}

.update-summary-bar__check {
  flex: 0 0 auto;
}

.updates-page .update-module-card {
  scroll-margin-block: 12px;
  min-height: 238px;
  gap: 14px;
  padding: 20px;
  border-radius: 16px;
  transition: border-color 180ms ease;
}

.update-module-card--active {
  border-color: color-mix(in srgb, var(--primary) 26%, var(--outline));
}

.update-module-card:focus {
  outline: 2px solid transparent;
  outline-offset: 2px;
  animation: update-focus 1.8s ease-out;
}

@keyframes update-focus {
  0%, 55% { outline-color: var(--primary); }
  100% { outline-color: transparent; }
}

.update-module-card:focus-visible {
  outline-color: var(--primary);
}

.update-module__title-line {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
}

.update-module__title-line .update-module__icon {
  width: 36px;
  height: 36px;
  border-radius: 11px;
}

.update-module__title-line h3 {
  margin: 0 auto 0 0;
  color: var(--on-surface);
  font-size: 16px;
  font-weight: 600;
  line-height: 1.35;
}

.update-status-pill {
  display: inline-flex;
  max-width: 100%;
  align-items: center;
  gap: 6px;
  min-height: 22px;
  padding: 0 9px;
  border-radius: 999px;
  color: var(--on-surface-muted);
  background: color-mix(in srgb, var(--surface-2) 78%, transparent);
  border: 1px solid color-mix(in srgb, var(--outline) 48%, transparent);
  font-size: 11px;
  font-weight: 600;
  line-height: 1.4;
  overflow-wrap: anywhere;
}

.update-status-pill__dot {
  flex-shrink: 0;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
}

.update-status-pill--info {
  color: var(--primary-strong);
  background: color-mix(in srgb, var(--primary-soft) 62%, var(--surface-2));
  border-color: color-mix(in srgb, var(--primary-border) 48%, transparent);
}

.light-theme .update-status-pill--info {
  color: var(--primary);
}

.update-status-pill--success {
  color: var(--success);
  background: color-mix(in srgb, var(--success) 12%, var(--surface-2));
  border-color: color-mix(in srgb, var(--success) 26%, transparent);
}

.update-status-pill--warning {
  color: var(--warning);
  background: color-mix(in srgb, var(--warning) 13%, var(--surface-2));
  border-color: color-mix(in srgb, var(--warning) 28%, transparent);
}

.update-status-pill--error {
  color: var(--danger);
  background: color-mix(in srgb, var(--danger) 13%, var(--surface-2));
  border-color: color-mix(in srgb, var(--danger) 28%, transparent);
}

.update-version-strip {
  display: flex;
  align-items: center;
  gap: 16px;
  padding-top: 3px;
}

.update-version {
  min-width: 0;
  display: grid;
  gap: 4px;
  color: var(--on-surface-muted);
  font-size: 12px;
}

.update-version strong {
  color: var(--on-surface);
  font-size: 20px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  line-height: 1.25;
  overflow-wrap: anywhere;
}

.update-version--target strong {
  color: var(--primary-strong);
}

.update-version-arrow {
  margin-top: 20px;
  color: var(--on-surface-muted);
  font-size: 18px;
}

.update-module__desc {
  margin: 0;
  color: var(--on-surface-muted);
  font-size: 13px;
  line-height: 1.55;
  overflow-wrap: anywhere;
}

.update-module__actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 10px;
  margin-top: auto;
  padding-top: 14px;
  border-top: 1px solid color-mix(in srgb, var(--outline) 52%, transparent);
}

.update-module__actions > :first-child:not(:only-child) {
  margin-right: auto;
}

.update-module__progress {
  display: grid;
  gap: 7px;
  padding-top: 13px;
  border-top: 1px solid color-mix(in srgb, var(--outline) 48%, transparent);
  font-variant-numeric: tabular-nums;
}

.update-module__progress-head,
.update-module__progress-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  color: var(--on-surface-muted);
  font-size: 12px;
}

.update-module__progress-head span:first-child {
  color: var(--on-surface);
  font-weight: 600;
}

.update-module__core-progress {
  display: flex;
  align-items: center;
  gap: 10px;
  padding-top: 13px;
  border-top: 1px solid color-mix(in srgb, var(--outline) 48%, transparent);
  color: var(--on-surface-muted);
  font-size: 12px;
}

.update-module__alert {
  margin: 0;
}

.updates-page .update-prefs-card {
  gap: 10px;
  padding: 16px 20px;
  border-radius: 16px;
}

.update-prefs-list {
  display: grid;
}

.update-pref-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 20px;
  padding: 10px 0;
  min-width: 0;
}

.update-pref-row:first-child {
  padding-top: 4px;
}

.update-pref-row:last-child {
  padding-bottom: 0;
}

.update-pref-row + .update-pref-row {
  border-top: 1px solid color-mix(in srgb, var(--outline) 45%, transparent);
}

.update-pref-row__copy {
  display: grid;
  gap: 3px;
  min-width: 0;
  flex: 1 1 auto;
}

.update-pref-row__copy strong {
  color: var(--on-surface);
  font-size: 13px;
  font-weight: 600;
}

.update-pref-row__copy p {
  margin: 0;
  color: var(--on-surface-muted);
  font-size: 12px;
  line-height: 1.55;
  max-width: 62ch;
}

.update-pref-row__error {
  color: var(--danger) !important;
}

.update-pref-row__control {
  flex: 0 0 208px;
}

.update-pref-select {
  width: 100%;
}

.update-pref-row__actions {
  flex: 0 0 auto;
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.update-integrity-details {
  margin-top: 4px;
  font-size: 12px;
  color: var(--on-surface-muted);
}

.update-integrity-details summary {
  cursor: pointer;
}

@container updates (max-width: 520px) {
  .update-summary-bar,
  .update-pref-row {
    flex-direction: column;
    align-items: stretch;
  }

  .update-summary-bar__check,
  .update-pref-row__control {
    width: 100%;
    flex: none;
  }

  .updates-page .update-module-card { min-height: 0; }
}

.about-detail-grid {
  display: grid;
  grid-template-columns: minmax(220px, 280px) minmax(0, 1fr);
  gap: 16px;
  align-items: stretch;
}

.about-info-card {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
  padding: 18px 20px;
  border-radius: 18px;
}

.about-info-card__body {
  display: grid;
  gap: 10px;
  flex: 1;
}

.about-guide-card {
  flex-direction: row;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 16px;
}

.about-guide-card__actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
}

.about-info-card__body p {
  margin: 0;
  color: var(--on-surface-muted);
  font-size: 13px;
  line-height: 1.75;
}

.section-title--plain {
  justify-content: flex-start;
}

.license-stack {
  display: grid;
  gap: 8px;
  flex: 1;
  align-content: start;
}

.license-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-width: 0;
  padding: 11px 12px;
  border-radius: 12px;
  background: color-mix(in srgb, var(--surface-2) 48%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--outline) 28%, transparent);
}

.license-row span {
  color: var(--on-surface-muted);
  font-size: 12px;
  font-weight: 600;
}

.license-row strong {
  color: var(--on-surface);
  font-size: 13px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}

.about-link-list {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}

.about-link-item {
  display: grid;
  grid-template-columns: 32px minmax(0, 1fr) auto;
  gap: 10px;
  align-items: center;
  min-width: 0;
  min-height: 52px;
  padding: 10px 12px;
  border: 1px solid color-mix(in srgb, var(--outline) 36%, transparent);
  border-radius: 14px;
  color: var(--on-surface);
  background: color-mix(in srgb, var(--surface-2) 32%, transparent);
  cursor: pointer;
  text-align: left;
  transition: transform 160ms ease, border-color 180ms ease, background 180ms ease;
}

.about-link-item:hover {
  transform: translateY(-1px);
  border-color: color-mix(in srgb, var(--primary-border) 50%, var(--outline));
  background: color-mix(in srgb, var(--primary-soft) 16%, var(--surface-2));
}

.about-link-item__icon {
  width: 32px;
  height: 32px;
  display: grid;
  place-items: center;
  border-radius: 10px;
  color: var(--primary-strong);
  background: color-mix(in srgb, var(--primary-soft) 36%, transparent);
}

.about-link-item__label {
  overflow: hidden;
  font-size: 13px;
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.about-link-item__open {
  color: var(--on-surface-muted);
  opacity: 0.7;
}

.runtime-update-link {
  display: inline-flex;
  align-items: center;
  justify-self: start;
  gap: 2px;
  padding: 0;
  border: 0;
  background: none;
  color: #1766c5;
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}

:global(.dark-theme .runtime-update-link) {
  color: #78baff;
}

.runtime-update-link:hover,
.runtime-update-link:focus-visible {
  text-decoration: underline;
  text-underline-offset: 3px;
}

.runtime-hero__icon {
  flex: 0 0 auto;
}

.runtime-hero__desc {
  margin: 6px 0 0;
  color: var(--on-surface-muted);
  font-size: 13px;
  line-height: 1.6;
}

.runtime-hero__desc--error {
  color: var(--danger, #dc2626);
}

.runtime-detail-grid {
  align-items: start;
}

.runtime-installed-list {
  display: grid;
  gap: 8px;
}

.runtime-installed-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px;
  border-radius: 12px;
  background: color-mix(in srgb, var(--surface-2) 48%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--outline) 28%, transparent);
  color: var(--on-surface-muted);
  font-size: 12px;
}

.runtime-installed-item strong {
  color: var(--on-surface);
  font-size: 12px;
  font-weight: 700;
}

.runtime-section {
  display: grid;
  gap: 16px;
}

.runtime-cli-title {
  margin: 0;
}

.runtime-envs-card {
  position: relative;
}

.runtime-envs-card__content {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.runtime-envs-list {
  display: grid;
  gap: 10px;
}

.runtime-read-status {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 18px;
  min-height: 20px;
  color: var(--on-surface-muted);
  font-size: 12px;
}
.runtime-read-status > span { display: inline-flex; align-items: center; gap: 6px; }
.runtime-read-status--error, .runtime-read-error { color: var(--danger); }
.runtime-read-error { margin: 0; font-size: 12px; overflow-wrap: anywhere; }
.runtime-env-card--skeleton { min-height: 140px; align-content: start; gap: 12px; }
.runtime-content-enter-active, .runtime-content-leave-active { transition: opacity 160ms ease, transform 160ms ease; }
.runtime-content-enter-from, .runtime-content-leave-to { opacity: 0; transform: translateY(4px); }
.runtime-value { animation: runtime-value-in 180ms ease both; }
@keyframes runtime-value-in { from { opacity: 0; } to { opacity: 1; } }
@media (prefers-reduced-motion: reduce) {
  .runtime-content-enter-active, .runtime-content-leave-active { transition: none; }
  .runtime-value { animation: none; }
}

.runtime-env-card {
  display: grid;
  min-width: 0;
  gap: 8px;
  padding: 14px 16px;
  border-radius: 14px;
  border: 1px solid color-mix(in srgb, var(--outline) 42%, transparent);
  background: color-mix(in srgb, var(--surface-2) 32%, transparent);
  transition: border-color 180ms ease, background 180ms ease;
}

.runtime-env-card--active {
  border-color: color-mix(in srgb, var(--primary-border) 52%, var(--outline));
  background: color-mix(in srgb, var(--primary-soft) 12%, var(--surface-2) 28%);
}

.runtime-env-card--muted {
  background: color-mix(in srgb, var(--surface-2) 18%, transparent);
  border-style: dashed;
}

.runtime-env-card--requested {
  border-style: solid;
  border-color: var(--primary-border);
  box-shadow: inset 2px 0 0 var(--primary);
}

.runtime-env-compact {
  display: grid;
  gap: 6px;
  margin-top: 4px;
}

.runtime-env-compact__title {
  margin: 0 0 2px;
  color: var(--on-surface-muted);
  font-size: 12px;
  font-weight: 600;
}

.runtime-env-row {
  display: grid;
  grid-template-columns: 112px minmax(0, 1fr) auto auto;
  align-items: center;
  gap: 12px;
  min-width: 0;
  padding: 8px 12px 8px 16px;
  border-radius: 12px;
  border: 1px dashed color-mix(in srgb, var(--outline) 42%, transparent);
  background: color-mix(in srgb, var(--surface-2) 18%, transparent);
  transition: border-color 180ms ease;
}

.runtime-env-row--external {
  grid-template-columns: max-content minmax(0, 1fr) auto;
}

.runtime-env-row--external .runtime-env-row__desc {
  white-space: normal;
}

.runtime-env-row--requested {
  border-style: solid;
  border-color: var(--primary-border);
  box-shadow: inset 2px 0 0 var(--primary);
}

.runtime-env-row__desc,
.runtime-env-row__meta {
  min-width: 0;
  overflow: hidden;
  color: var(--on-surface-muted);
  font-size: 12px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

@media (max-width: 1100px) {
  .runtime-env-row { grid-template-columns: minmax(0, 1fr) auto; }
  .runtime-env-row__desc { display: none; }
  .runtime-env-row__meta { grid-column: 1; grid-row: 2; }
  .runtime-env-row :deep(.n-button) { grid-column: 2; grid-row: 1 / span 2; }
  .runtime-env-row--external { grid-template-columns: minmax(0, 1fr) auto; }
  .runtime-env-row--external .runtime-env-row__desc { display: block; grid-column: 1; grid-row: 2; }
}

.runtime-env-card__path {
  overflow-wrap: anywhere;
  color: var(--on-surface-muted);
  font-size: 12px;
}

.runtime-env-card__desc {
  margin: 0;
  color: var(--on-surface-muted);
  font-size: 12px;
  line-height: 1.55;
}

.runtime-env-card__locked {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 2px;
  padding: 8px 10px;
  border-radius: 10px;
  background: color-mix(in srgb, var(--surface-2) 58%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--outline) 26%, transparent);
  color: var(--on-surface-muted);
  font-size: 12px;
}

.runtime-env-card__progress {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  align-items: center;
  gap: 10px;
  min-width: 0;
  margin-top: 2px;
  padding: 8px 10px;
  border-radius: 10px;
  background: color-mix(in srgb, var(--surface-2) 52%, transparent);
  color: var(--on-surface-muted);
  font-size: 12px;
}

.runtime-env-card__progress-msg {
  min-width: 0;
  overflow: hidden;
  max-width: 100%;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.runtime-env-card__progress-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  min-width: 0;
}

.runtime-env-card__progress-actions :deep(.n-button) {
  flex: 0 0 auto;
}

.runtime-disk-total {
  margin: 0;
}

.runtime-mirror-row {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  padding-top: 2px;
}

.runtime-mirror-row__select {
  width: 220px;
}

.runtime-env-card__head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.runtime-env-card__backend {
  color: var(--on-surface);
  font-size: 14px;
  font-weight: 700;
  letter-spacing: 0.01em;
}

.runtime-env-card__meta {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  color: var(--on-surface-muted);
  font-size: 12px;
}

.runtime-env-card__accel {
  color: var(--on-surface-muted);
}

.runtime-env-card__accel--ok {
  color: var(--success, #22c55e);
}

.runtime-env-card__actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding-top: 4px;
}

.runtime-install-error {
  display: grid;
  gap: 8px;
  min-width: 0;
}

.runtime-install-error__message {
  line-height: 1.45;
  overflow-wrap: anywhere;
}

.runtime-install-error__actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.runtime-error-details {
  min-width: 0;

  summary {
    cursor: pointer;
  }

  pre {
    max-height: 240px;
    overflow: auto;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    font-size: 12px;
  }
}
.runtime-gpu-report { display: grid; gap: 12px; }
.runtime-gpu-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; }
.runtime-gpu-report p { margin: 0; }
.runtime-gpu-device { display: grid; gap: 8px; border-top: 1px solid var(--outline); padding-top: 12px; }
.runtime-gpu-checks { display: grid; gap: 8px; padding-left: 20px; overflow-wrap: anywhere; }
.runtime-gpu-checks p { color: var(--on-surface-muted); font-size: 12px; white-space: pre-wrap; }

.settings-card {
  border-color: color-mix(in srgb, var(--outline) 58%, transparent) !important;
  background:
    linear-gradient(180deg, rgba(255,255,255,0.025), transparent 42%),
    color-mix(in srgb, var(--surface-1) 72%, transparent) !important;
  box-shadow: inset 0 1px 0 rgba(255,255,255,0.04);
}

.settings-card :deep(.n-card__header) {
  padding: 18px 20px 12px;
  border-bottom: 1px solid color-mix(in srgb, var(--outline) 42%, transparent);
}

.settings-card :deep(.n-card__content) {
  padding: 4px 20px 18px;
}

.settings-card--compact :deep(.n-card__content) {
  padding-bottom: 20px;
}

.settings-card--feature {
  position: relative;
}

.settings-card--feature::after {
  display: none;
}

.section-title {
  display: flex;
  align-items: center;
  justify-content: flex-start;
  gap: 10px;
  font-size: 15px;
  font-weight: 600;
}

.section-title__icon {
  width: 28px;
  height: 28px;
  display: grid;
  place-items: center;
  border-radius: 10px;
  color: color-mix(in srgb, var(--primary-strong) 74%, var(--on-surface-muted));
  background: color-mix(in srgb, var(--primary-soft) 34%, var(--surface-2));
  box-shadow:
    inset 0 0 0 1px color-mix(in srgb, var(--primary-border) 36%, transparent);
}

.appearance-list {
  display: grid;
}

.appearance-hint {
  margin: 0 0 4px;
  color: var(--on-surface-muted);
  font-size: 12px;
  line-height: 1.7;
}

.setting-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 16px;
  padding: 13px 0;
}

.setting-row + .setting-row {
  border-top: 1px solid color-mix(in srgb, var(--outline) 50%, transparent);
}

.setting-row__label {
  display: grid;
  gap: 4px;
  min-width: 0;
}

.setting-row__title {
  color: var(--on-surface);
  font-size: 13px;
  font-weight: 600;
  line-height: 1.4;
}

.setting-row__hint {
  margin: 0;
  color: var(--on-surface-muted);
  font-size: 12px;
  line-height: 1.6;
}

.setting-row__control {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  min-width: 0;
}

.accent-dots {
  display: flex;
  align-items: center;
  gap: 8px;
}

.accent-dot {
  width: 26px;
  height: 26px;
  padding: 0;
  border-radius: 999px;
  border: 1px solid color-mix(in srgb, var(--outline) 72%, transparent);
  background: transparent;
  cursor: pointer;
  overflow: hidden;
  transition: transform 160ms ease, box-shadow 180ms ease, border-color 180ms ease;
}

.accent-dot__fill {
  display: block;
  width: 100%;
  height: 100%;
  border-radius: inherit;
}

.accent-dot:hover {
  transform: translateY(-2px);
  border-color: color-mix(in srgb, var(--primary-border) 70%, var(--outline));
}

.accent-dot.active {
  border-color: transparent;
  box-shadow:
    0 0 0 2px var(--surface-1),
    0 0 0 4px var(--primary);
}

.accent-current {
  margin-left: auto;
  color: var(--on-surface-muted);
  font-size: 12px;
  font-weight: 600;
  line-height: 1.2;
}

.language-select-wrap {
  width: 100%;
  max-width: 240px;
}

.scale-reset {
  justify-self: flex-start;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--primary-strong);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  transition: color 150ms ease, opacity 150ms ease;
}

.scale-reset:hover:not(:disabled) {
  color: color-mix(in srgb, var(--primary-strong) 80%, white 20%);
}

.scale-reset:disabled {
  color: var(--on-surface-muted);
  opacity: 0.5;
  cursor: not-allowed;
}

.scale-control {
  display: flex;
  align-items: center;
  gap: 14px;
  min-width: 280px;
}

.scale-control :deep(.n-slider) {
  flex: 1;
}

.scale-control :deep(.n-slider-mark) {
  font-size: 11px;
}

.scale-value {
  flex: 0 0 auto;
  color: var(--primary-strong);
  font-size: 12px;
  font-weight: 700;
  line-height: 1.2;
}

.setting-field {
  display: grid;
  gap: 10px;
}

.setting-field__hint {
  margin: 0;
  line-height: 1.6;
}

.proxy-test-row {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.proxy-custom-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
}

@media (max-width: 640px) {
  .proxy-custom-grid {
    grid-template-columns: 1fr;
  }
}

.proxy-test-info {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  max-width: 100%;
}

.proxy-test-info__text {
  font-size: 12px;
  color: var(--on-surface);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.proxy-test-error {
  margin-top: 8px;
  padding: 10px 12px;
  border-radius: 8px;
  background: color-mix(in srgb, var(--danger) 8%, transparent);
  border: 1px solid color-mix(in srgb, var(--danger) 28%, transparent);
}

.proxy-test-error__head {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 500;
  color: var(--danger);
  word-break: break-all;
}

.proxy-test-error__tip {
  margin: 6px 0 0;
  font-size: 12px;
  line-height: 1.55;
  color: var(--on-surface-muted);
}

.runtime-log-trigger {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.runtime-log-trigger__status {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--on-surface-muted);
  font-size: 12px;
}

.runtime-log-dialog {
  display: grid;
  gap: 8px;
}

.runtime-log-dialog__status {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 0;
  color: var(--on-surface-muted);
  font-size: 13px;
}

.runtime-log-dialog__pre {
  max-height: 420px;
  overflow: auto;
  margin: 0;
  padding: 12px 14px;
  border-radius: 10px;
  background: var(--surface-2);
  border: 1px solid color-mix(in srgb, var(--outline) 40%, transparent);
  color: var(--on-surface-muted);
  font: 11px/1.55 "JetBrains Mono", "Cascadia Code", Consolas, ui-monospace, monospace;
  white-space: pre-wrap;
  word-break: break-word;
}

.runtime-log-dialog__empty {
  margin: 0;
  padding: 24px 0;
  text-align: center;
  color: var(--on-surface-muted);
  font-size: 13px;
}

.runtime-stack {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.runtime-stack__section {
  width: 100%;
}

.setting-field--switch {
  gap: 0;
}

.setting-switch-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 18px;
}

.setting-switch-row__copy {
  display: grid;
  gap: 6px;
  min-width: 0;
}

.task-reminder-row__actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.settings-merged-layout {
  display: grid;
  grid-template-columns: minmax(0, 1.08fr) minmax(320px, 0.92fr);
  gap: 14px;
  align-items: start;
}

.settings-group {
  display: grid;
  gap: 10px;
}

.settings-group:nth-child(1) {
  grid-column: 1;
  grid-row: 1;
}

.settings-group:nth-child(2) {
  grid-column: 1;
  grid-row: 2;
}

.settings-group:nth-child(3) {
  grid-column: 2;
  grid-row: 1 / span 2;
}

.settings-group--soft {
  padding: 14px 0 0;
  border-top: 1px solid color-mix(in srgb, var(--outline) 42%, transparent);
  border-radius: 0;
  background: transparent;
  align-self: stretch;
  align-content: start;
}

.settings-group__head {
  display: flex;
  align-items: center;
  gap: 8px;
  color: color-mix(in srgb, var(--on-surface-muted) 88%, var(--on-surface) 12%);
  font-size: 12px;
  font-weight: 600;
}

.settings-group__icon {
  width: 24px;
  height: 24px;
  display: grid;
  place-items: center;
  border-radius: 8px;
  color: color-mix(in srgb, var(--primary-strong) 78%, var(--on-surface-muted));
  background: color-mix(in srgb, var(--primary-soft) 36%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--primary-border) 36%, transparent);
}

.path-panel {
  position: relative;
  z-index: 1;
  display: grid;
  gap: 14px;
}

.path-panel__intro {
  margin: 0;
  color: var(--on-surface-muted);
  font-size: 13px;
  line-height: 1.6;
}

.path-root-block {
  display: grid;
  gap: 8px;
}

.path-root-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 10px;
  align-items: center;
}

.path-root {
  display: flex;
  align-items: center;
  min-height: 40px;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  padding: 0 14px;
  border: 1px solid color-mix(in srgb, var(--outline) 56%, transparent);
  border-radius: 13px;
  color: color-mix(in srgb, var(--on-surface) 92%, black 8%);
  background: color-mix(in srgb, var(--surface) 26%, transparent);
  font-family: "JetBrains Mono", "Cascadia Code", Consolas, "MiSans", "PingFang SC", "Microsoft YaHei", ui-monospace, monospace;
  font-size: 13px;
  line-height: 1.45;
  letter-spacing: 0.01em;
}

.path-grid {
  display: grid;
  gap: 10px;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  margin-top: 2px;
  padding-top: 12px;
  border-top: 1px solid color-mix(in srgb, var(--outline) 48%, transparent);
}

.path-primary-grid {
  display: grid;
  gap: 12px;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 320px), 1fr));
}

.path-item {
  display: grid;
  gap: 12px;
  padding: 14px;
  border-radius: 16px;
  border: 1px solid color-mix(in srgb, var(--outline) 56%, transparent);
  background: color-mix(in srgb, var(--surface) 24%, transparent);
}

.path-item--primary {
  position: relative;
  overflow: hidden;
  border-color: color-mix(in srgb, var(--primary-border) 34%, var(--outline));
  background:
    linear-gradient(180deg, color-mix(in srgb, var(--primary-soft) 10%, transparent), transparent 58%),
    color-mix(in srgb, var(--surface) 26%, transparent);
  box-shadow:
    inset 0 1px 0 rgba(255,255,255,0.035);
}

.path-item--primary::before {
  display: none;
}

.path-item__head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.path-item__head-copy {
  min-width: min(100%, 128px);
  flex: 1 1 128px;
  display: grid;
  gap: 4px;
}

.path-item__head-copy strong {
  font-size: 13px;
  overflow-wrap: normal;
  word-break: normal;
}

.path-item__actions {
  min-width: 0;
  flex: 0 1 auto;
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  justify-content: flex-end;
}

.path-item__actions :deep(.n-button) {
  max-width: 100%;
}

.path-item__value {
  display: block;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  padding: 11px 12px;
  border-radius: 12px;
  border: 1px solid color-mix(in srgb, var(--outline) 62%, transparent);
  background: color-mix(in srgb, var(--surface-2) 52%, var(--surface-1));
  color: color-mix(in srgb, var(--on-surface) 88%, var(--on-surface-muted));
  font-family: "JetBrains Mono", "Cascadia Code", Consolas, "MiSans", "PingFang SC", "Microsoft YaHei", ui-monospace, monospace;
  font-size: 12px;
}

.path-subcard {
  display: grid;
  gap: 4px;
  padding: 8px 10px;
  border-radius: 10px;
  border: 1px solid color-mix(in srgb, var(--outline) 34%, transparent);
  background: color-mix(in srgb, var(--surface-2) 18%, transparent);
}

.path-grid span {
  color: color-mix(in srgb, var(--on-surface-muted) 94%, var(--on-surface) 6%);
  font-size: 11px;
  font-weight: 600;
}

.path-field__value {
  display: block;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  padding: 6px 0 0;
  border: 0;
  border-radius: 0;
  color: color-mix(in srgb, var(--on-surface) 82%, var(--on-surface-muted));
  background: transparent;
  font-family: "JetBrains Mono", "Cascadia Code", Consolas, "MiSans", "PingFang SC", "Microsoft YaHei", ui-monospace, monospace;
  font-size: 12px;
  line-height: 1.45;
  letter-spacing: 0.01em;
}

.theme-switcher {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 4px;
  margin: 0;
  padding: 4px;
  border: 1px solid color-mix(in srgb, var(--outline) 56%, transparent);
  border-radius: 12px;
  background: color-mix(in srgb, var(--surface) 34%, transparent);
}

.theme-switcher button {
  min-width: 0;
  border: 0;
  border-radius: 9px;
  padding: 8px 8px;
  color: var(--on-surface-muted);
  background: transparent;
  cursor: pointer;
  transition: 150ms ease;
}

.theme-switcher button:hover {
  color: var(--on-surface);
  background: color-mix(in srgb, var(--surface-3) 76%, transparent);
}

.theme-switcher button.active {
  color: color-mix(in srgb, var(--primary-strong) 86%, var(--on-surface));
  background: color-mix(in srgb, var(--primary-soft) 34%, var(--surface-3));
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--primary-border) 42%, transparent);
  font-weight: 600;
}

.checking-dialog {
  display: grid;
  justify-items: center;
  gap: 14px;
  padding: 10px 0 4px;
}

.checking-dialog__text {
  margin: 0;
  color: var(--on-surface-muted);
  font-size: 13px;
  line-height: 1.7;
  text-align: center;
}

.migration-dialog {
  display: grid;
  gap: 14px;
}

.migration-dialog__lead {
  margin: 0;
  color: var(--on-surface-muted);
  line-height: 1.7;
}

.migration-dialog__status {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.migration-dialog__status p {
  margin: 6px 0 0;
  color: var(--on-surface-muted);
  font-size: 12px;
}

.migration-dialog__footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  flex-wrap: wrap;
}

.migration-summary-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}

.migration-summary-card--path {
  grid-column: 1 / -1;
}

.migration-summary-card {
  display: grid;
  gap: 6px;
  padding: 12px;
  border-radius: 12px;
  border: 1px solid color-mix(in srgb, var(--outline) 82%, transparent);
  background: color-mix(in srgb, var(--surface-1) 96%, transparent);
}

.migration-summary-card span {
  color: var(--on-surface-muted);
  font-size: 12px;
}

.migration-summary-card strong,
.migration-summary-card code {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.migration-summary-card code,
.migration-current-path code,
.migration-conflict code {
  padding: 8px 10px;
  border-radius: 10px;
  border: 1px solid color-mix(in srgb, var(--outline) 72%, transparent);
  background: color-mix(in srgb, var(--surface-2) 76%, transparent);
  color: color-mix(in srgb, var(--on-surface) 86%, var(--on-surface-muted));
  font-family: "JetBrains Mono", "Cascadia Code", Consolas, "MiSans", "PingFang SC", "Microsoft YaHei", ui-monospace, monospace;
  font-size: 12px;
}

.migration-progress-meta {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  color: var(--on-surface-muted);
  font-size: 12px;
}

.migration-current-path {
  display: grid;
  gap: 6px;
}

.migration-current-path span {
  color: var(--on-surface-muted);
  font-size: 12px;
}

.migration-conflict {
  display: grid;
  gap: 8px;
}

.migration-conflict p,
.migration-conflict small {
  margin: 0;
}

.migration-conflict small {
  color: var(--on-surface-muted);
}

@media (max-width: 1200px) {
  .about-detail-grid {
    grid-template-columns: minmax(0, 1fr);
  }

  .about-link-list {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .path-root-row {
    grid-template-columns: minmax(0, 1fr);
  }

  .settings-merged-layout {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .settings-group:nth-child(1),
  .settings-group:nth-child(2),
  .settings-group:nth-child(3) {
    grid-column: auto;
    grid-row: auto;
  }

  .settings-group--soft {
    grid-column: 1 / -1;
  }

  .path-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .path-primary-grid {
    grid-template-columns: minmax(0, 1fr);
  }

  .migration-summary-grid {
    grid-template-columns: 1fr;
  }
}

@media (max-width: 840px) {
  .settings-shell {
    grid-template-columns: minmax(0, 1fr);
  }

  .settings-sidebar {
    position: static;
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .about-hero__main {
    flex-direction: row;
    align-items: center;
  }

  .about-stats {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }

  .settings-merged-layout {
    grid-template-columns: minmax(0, 1fr);
  }

  .settings-grid__top-item {
    display: block;
  }

  .settings-group--soft {
    grid-column: auto;
  }

  .path-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}

@media (max-width: 640px) {
  .settings-sidebar,
  .about-link-list {
    grid-template-columns: minmax(0, 1fr);
  }

  .about-hero {
    padding: 16px;
    border-radius: 16px;
  }

  .about-hero__main {
    flex-direction: column;
    align-items: flex-start;
  }

  .about-stats {
    grid-template-columns: minmax(0, 1fr);
  }

  .about-logo-wrap {
    width: 72px;
    height: 72px;
    border-radius: 18px;
  }

  .about-logo {
    width: 56px;
    height: 56px;
  }

  .about-hero__title {
    font-size: 24px;
  }

  .page-header-compact {
    flex-direction: column;
  }


  .setting-row {
    grid-template-columns: 1fr;
  }

  .setting-row__control {
    justify-content: flex-start;
  }

  .language-select-wrap {
    max-width: none;
  }

  .scale-control {
    width: 100%;
    min-width: 0;
  }

  .runtime-env-card__progress {
    grid-template-columns: auto minmax(0, 1fr);
  }

  .runtime-env-card__progress-actions {
    grid-column: 1 / -1;
    justify-content: flex-start;
    flex-wrap: wrap;
  }

  .path-item__head,
  .migration-dialog__status {
    flex-direction: column;
  }

  .path-item__actions {
    justify-content: flex-start;
  }

  .migration-progress-meta {
    flex-direction: column;
  }
}
</style>
