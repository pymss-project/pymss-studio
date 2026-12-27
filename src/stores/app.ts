import { createLogger } from '@/utils/logger'
import { workerLogRecord, type LogEntry } from '@/utils/logRecord'
import { defineStore } from 'pinia'
import { computed, ref, watch } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import { createRuntimeQueryQueue, createRuntimeReadCache } from '@/utils/runtimeQueries'
import { activeRuntimeEnvironment, rocmStableDeviceIds, runtimePathKey, runtimeToActivate, supportsRuntimeCoreUpdate, supportsRuntimeManagement } from '@/utils/runtime'
import { acceleratorSummary, availableAccelerators } from '@/utils/accelerators'
import { runtimeOperationError, type RuntimeOperationError } from '@/utils/runtimeErrors'
import { isTauriRuntime } from '@/utils/appStore'
import { registerWindowCloseGuard } from '@/utils/windowCloseGuards'
import { useSettingsStore } from '@/stores/settings'

const studioLog = createLogger('ui.stores.app')

export type EnvInfo = {
  pythonVersion?: string
  platform?: string
  workerVersion?: string
  pymssAvailable?: boolean
  /** Whether the active runtime's pymss exposes the user-model registry (2.0.15+). */
  customModelsSupported?: boolean
  pymssPath?: string | null
  pymssVersion?: string | null
  pymssError?: string
  torchAvailable?: boolean
  torchVersion?: string | null
  torchError?: string
  torchBackend?: 'cpu' | 'cuda' | 'rocm' | string
  hipVersion?: string | null
  cudaAvailable?: boolean
  cudaAvailableError?: string | null
  cudaDeviceCount?: number
  cudaDevices?: CudaDeviceInfo[]
  cudaDeviceCountError?: string | null
  cudaDeviceNamesError?: string | null
  mpsAvailable?: boolean
  xpuAvailable?: boolean
  xpuAvailableError?: string | null
  xpuDeviceCount?: number
  xpuDevices?: XpuDeviceInfo[]
  xpuDeviceCountError?: string | null
  xpuDeviceNamesError?: string | null
  mlxAvailable?: boolean
  accelerators?: AcceleratorInfo[]
  avAvailable?: boolean
  librosaAvailable?: boolean
}

export type RuntimeBackend = 'cpu' | 'cuda' | 'xpu' | 'rocm' | 'mlx'
export type RuntimeGpuProbeCheck = {
  id: string; status: 'passed' | 'failed' | 'unavailable' | 'timeout' | 'skipped'
  message?: string; precision?: string; requiredForBasic?: boolean; errorCode?: string
  exceptionType?: string; detail?: string
}
export type RuntimeGpuProbeMode = {
  mode: 'miopen' | 'nativeHip' | string; status: string; basicAvailable: boolean; checks: RuntimeGpuProbeCheck[]
  message?: string; errorCode?: string; failureStage?: string; exitCode?: number
}
export type RuntimeGpuDeviceCapability = {
  index: number; name: string; rawArchitecture?: string; gfx?: string; stableId?: string; driverVersion?: string
  basicAvailable: boolean; modes: RuntimeGpuProbeMode[]
  failureStage?: string; exitCode?: number
}
export type RuntimeGpuProbeReport = {
  probeVersion: string | number; profileId?: string; baseFingerprint?: string; targetFingerprint?: string
  checkedAt: string; cacheReusable: boolean; status: 'completed' | 'partial' | 'unavailable' | 'cancelled'
  message?: string; errorCode?: string
  fromCache?: boolean; matchesCurrentRuntime?: boolean
  deviceCapabilities: RuntimeGpuDeviceCapability[]
}
export type RuntimeInstallAction = 'install' | 'addTargets' | 'upgrade' | 'prepareSeed'
export type RuntimeInstallOptions = {
  profileId?: string; targets?: string[]; selectedDeviceIds?: string[]; action?: RuntimeInstallAction; acceptPreview?: boolean
  expectedProfileId?: string; expectedProfileRevision?: string | number
  expectedBaseFingerprint?: string; expectedTargetFingerprint?: string; replacePrevious?: boolean
}
export type RuntimeHardwareDevice = {
  id: string; vendor: string; name: string; hardwareId?: string; driverVersion?: string
  gfx?: string | null; architectureSource: 'native' | 'runtime' | 'manual' | 'unknown'
  architectureConfidence: 'confirmed' | 'hint' | 'unknown'; memoryBytes?: number | null; isDiscrete?: boolean | null
}
export type RuntimeHardwareProfile = {
  id: string; revision: string | number; releaseState: 'legacy' | 'disabled' | 'preview' | 'stable' | 'revoked'
  installationEnabled: boolean; validationStatus?: string; availableTargets: string[]; validatedTargets: string[]; torchVersion?: string
  officialTargets?: string[]; minimumDriverRelease?: string | null
  deviceDrivers?: Record<string, 'current' | 'outdated' | 'unknown'>
}
export type RuntimeHardwareInventory = {
  schemaVersion: number; platform: string; devices: RuntimeHardwareDevice[]; profiles: RuntimeHardwareProfile[]
  defaultProfileId?: string | null
  errors: Array<{ code?: string; message?: string } | string>; detectorStatus?: string
}
export type RuntimeInstallPlan = RuntimeInstallOptions & {
  backend: RuntimeBackend; profileRevision?: string | number; releaseState?: string
  installationEnabled: boolean; requiresPreviewAcceptance?: boolean
  validationStatus?: string; packages?: Record<string, string>; requiresPreviousReplacement?: boolean
  requestedTargets?: string[]; resolvedTargets?: string[]; installedTargets?: string[]; missingTargets?: string[]
  seedPreparationRequired?: boolean; downloadBytes?: number | null; resolutionStatus?: string
  environmentRollbackAvailable?: boolean; previousProfile?: { id?: string; packages?: Record<string, string> } | null
}
export type RuntimeActivationValidation = {
  status: 'passed' | 'failed' | 'notRun'; reason?: string; message?: string; exitCode?: number
  devices?: Array<{ index: number; name?: string; gfx?: string; status: 'passed' | 'failed' | 'targetMissing'; message?: string }>
}
export type RuntimeProfileState = {
  profileId?: string; profileRevision?: string | number; installedTargets?: string[]; baseFingerprint?: string; targetFingerprint?: string
  selectedDeviceIds?: string[]
  gpuProbeReport?: RuntimeGpuProbeReport | null
  activationValidation?: RuntimeActivationValidation | null
  seedPreparationRequired?: boolean
}
export type RuntimeCoreMode = 'update' | 'sync' | 'repair' | 'rollback'
export type RuntimeCorePlan = {
  id: string
  backend: RuntimeBackend
  pythonPath: string
  mode: RuntimeCoreMode
  channel: 'stable' | 'prerelease'
  mirror: string
  currentVersions: Record<string, string | null>
  targetVersions: Record<string, string>
  dependencyCount: number
}
type RuntimeDebugCommand = 'debug_runtime_override_active' | 'debug_runtime_write_file' | 'debug_runtime_restore_file'
export type RuntimeInfo = RuntimeProfileState & {
  environmentRollbackAvailable?: boolean
  seedProfileId?: string | null
  seedInstalledTargets?: string[]
  seedPreparationReason?: string | null
  runtimeMaintenancePending?: boolean
  recoveryRequired?: boolean
  recoveryError?: { code?: string; message?: string } | null
  previousRuntime?: { profileId?: string; torchVersion?: string; installedAt?: string } | null
  rollbackAvailable?: boolean
  manifestVersion?: string
  pythonVersion?: string
  platform?: string
  machine?: string
  bootstrapPython?: string
  runtimeEnvsDir?: string
  activeRuntimeFile?: string
  backend?: RuntimeBackend | null
  installedBackend?: RuntimeBackend | string | null
  installState?: RuntimeProfileState & {
    backend?: RuntimeBackend | string
    manifestVersion?: string
    installedAt?: string
    pythonVersion?: string
    torchVersion?: string | null
    torchBackend?: string | null
    pythonPath?: string
    overlayPath?: string
    logPath?: string
    packages?: Record<string, boolean>
    packageVersions?: Record<string, string | null>
    pymssVersion?: string | null
    pymssCoreVersion?: string | null
    pymssGraphAvailable?: boolean | null
  } | null
  installedEnvironments?: InstalledRuntime[]
  /** GPU vendors detected without torch ('nvidia' | 'amd' | 'intel'); empty when undetectable. */
  gpuVendors?: string[]
  /** An Intel GPU validated for PyTorch XPU, classed by its product name; null when there is none or it is unknown. */
  xpuGpu?: 'discrete' | 'integrated' | null
  statePath?: string
  logPath?: string
  torchVersion?: string | null
  torchBackend?: string
  acceleratorAvailable?: boolean
  packages?: Record<string, boolean>
  packageVersions?: Record<string, string | null>
  pymssVersion?: string | null
  pymssCoreVersion?: string | null
  /** Whether the pymss graph API required by advanced workflows is importable. */
  pymssGraphAvailable?: boolean | null
  liveProbeError?: { code: string; message: string } | null
  ready?: boolean
}

export type InstalledRuntime = RuntimeProfileState & {
  backend?: RuntimeBackend | string
  source?: 'managed' | 'bundled' | string
  health?: 'ready' | 'degraded' | 'broken' | 'unknown' | string
  probeTimedOut?: boolean
  manifestVersion?: string
  installedAt?: string
  pythonVersion?: string
  torchVersion?: string | null
  torchBackend?: string | null
  acceleratorAvailable?: boolean
  pythonPath?: string
  overlayPath?: string
  logPath?: string
  packages?: Record<string, boolean>
  packageVersions?: Record<string, string | null>
  pymssVersion?: string | null
  pymssCoreVersion?: string | null
  /** Whether the pymss graph API required by advanced workflows is importable. */
  pymssGraphAvailable?: boolean | null
  coreUpdateSupported?: boolean
  /** Registered external environments only. */
  initScript?: string | null
  environmentVariables?: string[]
  accelerators?: AcceleratorInfo[]
  registeredAt?: string
  updatedAt?: string
}

export type ExternalRuntimeCandidate = {
  pythonPath: string
  name: string
  kind: 'Python' | 'Conda' | 'venv' | 'uv'
  version: string
  hasTorch: boolean
}

/** Result of checking a Python environment before it is registered. */
export type ExternalRuntimeProbe = {
  pythonPath: string
  initScript?: string | null
  pythonVersion?: string
  torchVersion?: string | null
  torchBackend?: string
  torchError?: string | null
  pipAvailable?: boolean
  accelerators?: AcceleratorInfo[]
  packageVersions?: Record<string, string | null>
  environmentVariables?: string[]
  initScriptOutput?: string | null
  /** Unmet requirements: pythonVersion, torchMissing, torchError, torchVersion, pipMissing. */
  issues: string[]
  compatible: boolean
  error?: { code: string; message: string; detail?: string | null }
}

export type RuntimeCoreVersions = {
  channel?: 'stable' | 'prerelease'
  packages?: Record<string, {
    latestVersion?: string | null
    currentVersion?: string | null
    updateAvailable?: boolean
    error?: string
  }>
}

export type CudaDeviceInfo = {
  id: number
  name: string
  totalMemoryBytes?: number
  major?: number
  minor?: number
}

export type XpuDeviceInfo = {
  id: number
  name: string
  totalMemoryBytes?: number
}

/** One device of an accelerator. The name or memory size can be missing when the driver does not report it. */
export type AcceleratorDeviceInfo = {
  id: number
  name?: string
  totalMemoryBytes?: number
}

/**
 * An inference accelerator found in the active runtime. `backend` is the device kind Studio selects
 * (`cuda`, `rocm`, `xpu`, `npu`, `musa`, `mlx`, ...); `vendor` names the hardware behind it, which
 * differs from the backend when a vendor stack drives its GPUs through torch's CUDA API.
 * MPS and MLX are not indexed and report no devices.
 */
export type AcceleratorInfo = {
  backend: string
  vendor: string
  available: boolean
  devices: AcceleratorDeviceInfo[]
  error?: string
}

export type DiagnosticLevel = 'ok' | 'warn' | 'error'
export type DiagnosticItem = {
  key: string
  level: DiagnosticLevel
  label: string
  value: string
  detail?: string
}

export type WorkerEventConnectionStatus = 'idle' | 'connecting' | 'connected' | 'error'

function readSelectedRocmDeviceIds(): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem('pymss-studio.rocm-device-ids') || '[]')
    return Array.isArray(value) ? rocmStableDeviceIds(value.filter((id): id is string => typeof id === 'string')).slice(0, 16) : []
  } catch { return [] }
}

export const useAppStore = defineStore('app', () => {
  const settings = useSettingsStore()
  const envInfo = ref<EnvInfo | null>(null)
  const envLoading = ref(false)
  const envError = ref<string | null>(null)
  const envCheckedOnce = ref(false)
  let envRequestId: string | null = null
  const workerEvents = ref<any[]>([])
  const workerEventConnectionStatus = ref<WorkerEventConnectionStatus>('idle')
  const workerEventConnectionError = ref('')
  const lastError = ref<string | null>(null)
  const runtimeInfo = ref<RuntimeInfo | null>(null)
  const runtimeHardwareInventory = ref<RuntimeHardwareInventory | null>(null)
  const runtimeHardwareInventoryLoading = ref(false)
  const runtimeHardwareInventoryError = ref<RuntimeOperationError | null>(null)
  const selectedRocmDeviceIds = ref<string[]>(readSelectedRocmDeviceIds())
  watch(selectedRocmDeviceIds, (ids) => {
    try { localStorage.setItem('pymss-studio.rocm-device-ids', JSON.stringify(rocmStableDeviceIds(ids))) } catch { /* Storage is optional. */ }
  }, { deep: true })
  const runtimeInfoLoading = ref(false)
  const runtimeInfoError = ref('')
  const runtimeInfoFailure = ref<RuntimeOperationError | null>(null)
  const runtimeInstallTaskId = ref<string | null>(null)
  const runtimeInstallStatus = ref<'idle' | 'installing' | 'success' | 'error' | 'cancelled'>('idle')
  const runtimeInstallBackend = ref<string | null>(null)
  const runtimeInstallMessage = ref('')
  const runtimeInstallActivationValidation = ref<RuntimeActivationValidation | null>(null)
  const runtimeInstallLogs = ref<LogEntry[]>([])
  const runtimeGpuProbeTaskId = ref<string | null>(null)
  const runtimeGpuProbeStatus = ref<'idle' | 'running' | 'success' | 'error' | 'cancelled'>('idle')
  const runtimeGpuProbeStage = ref('')
  const runtimeGpuProbeError = ref<RuntimeOperationError | null>(null)
  const runtimeGpuProbeReport = ref<RuntimeGpuProbeReport | null>(null)
  const runtimeMaintenanceTaskId = ref<string | null>(null)
  const runtimeMaintenanceStatus = ref<'idle' | 'running' | 'success' | 'error' | 'cancelled'>('idle')
  const runtimeMaintenanceMode = ref<'rollback' | 'recover'>('recover')
  const runtimeMaintenanceError = ref<RuntimeOperationError | null>(null)
  const runtimeCoreVersions = ref<RuntimeCoreVersions | null>(null)
  const runtimeCoreVersionsLoading = ref(false)
  const runtimeCoreUpdateTaskId = ref<string | null>(null)
  const runtimeCoreUpdateStatus = ref<'idle' | 'preparing' | 'prepared' | 'updating' | 'success' | 'error' | 'cancelled'>('idle')
  const runtimeCoreUpdateMessage = ref('')
  const runtimeCoreUpdateError = ref<RuntimeOperationError | null>(null)
  const runtimeCoreUpdateMode = ref<RuntimeCoreMode>('update')
  const runtimeCoreUpdateStage = ref('')
  watch([
    () => runtimeInfo.value?.installedBackend || runtimeInfo.value?.installState?.backend,
    () => runtimePathKey(runtimeInfo.value?.installState?.pythonPath),
  ], () => {
    if (!['error', 'success', 'cancelled'].includes(runtimeCoreUpdateStatus.value)) return
    runtimeCoreUpdateStatus.value = 'idle'
    runtimeCoreUpdateError.value = null
    runtimeCoreUpdateMessage.value = ''
    runtimeCoreUpdateStage.value = ''
  })
  const corePlanWaiters = new Map<string, { resolve: (plan: RuntimeCorePlan) => void; reject: (error: Error) => void }>()
  let preparedRuntimeCorePlanId: string | null = null
  const externalRuntimeTaskId = ref<string | null>(null)
  const externalRuntimeStatus = ref<'idle' | 'running' | 'success' | 'error'>('idle')
  const externalRuntimeStage = ref('')
  const externalRuntimeMessage = ref('')
  const externalRuntimeError = ref<RuntimeOperationError | null>(null)
  type ExternalRuntimeRequest = { pythonPath: string; initScript: string; targetPymssVersion?: string }
  const externalRuntimeRequest = ref<ExternalRuntimeRequest | null>(null)
  // A failed or cancelled replacement does not supersede the last committed registration.
  const pendingExternalRuntime = ref<(ExternalRuntimeRequest & { logPath?: string; verificationError?: RuntimeOperationError }) | null>(null)
  const externalRuntimeNeedsCheck = computed(() => pendingExternalRuntime.value !== null)
  const externalRuntimeProbes = ref(0)
  const externalRuntimeProbing = computed(() => externalRuntimeProbes.value > 0)
  const runtimeEnvSizes = ref<Record<string, number>>({})
  const runtimeRollbackBytes = ref<number | null>(null)
  const runtimeEnvSizesLoading = ref(false)
  const runtimeEnvSizesError = ref('')
  // Backends whose venv exists but never finished installing — leftover disk usage the user
  // can reclaim.
  const runtimeIncompleteBackends = ref<string[]>([])
  const buildInfoVersion = ref('')
  const buildInfoVariant = ref('')
  const buildInfoUpdateSupported = ref(false)

  const diagnostics = computed<DiagnosticItem[]>(() => {
    const env = envInfo.value
    if (!env) return []
    const accelerator = availableAccelerators(env)[0]
    return [
      {
        key: 'python',
        level: env.pythonVersion ? 'ok' : 'error',
        label: 'Python',
        value: env.pythonVersion || 'Not detected',
        detail: env.platform,
      },
      {
        key: 'pymss',
        level: env.pymssAvailable ? 'ok' : 'error',
        label: 'pymss',
        value: env.pymssAvailable ? 'Available' : 'Unavailable',
        detail: env.pymssPath || env.pymssError,
      },
      {
        key: 'torch',
        level: env.torchAvailable ? 'ok' : 'error',
        label: 'Torch',
        value: env.torchVersion || 'Unavailable',
        detail: env.torchError,
      },
      {
        key: 'accelerator',
        level: accelerator ? 'ok' : 'warn',
        label: 'Accelerator',
        value: accelerator ? acceleratorSummary(accelerator) : 'CPU only',
        detail: accelerator ? undefined : 'No hardware accelerator detected. Separation still works, but can be slower.',
      },
      {
        key: 'av',
        level: env.avAvailable ? 'ok' : 'warn',
        label: 'PyAV',
        value: env.avAvailable ? 'Available' : 'Unavailable',
        detail: env.avAvailable ? undefined : 'Some audio formats may require extra codecs or PyAV.',
      },
    ]
  })

  const envReady = computed(() => {
    const env = envInfo.value
    return Boolean(env?.pythonVersion && env?.pymssAvailable && env?.torchAvailable)
  })

  const runtimeInstalledBackend = computed(() => {
    const info = runtimeInfo.value
    if (!info?.ready) return null
    const recorded = info.installedBackend || info.installState?.backend
    if (recorded === 'mlx' && info.packages?.mlx) return recorded
    if (recorded && recorded === info.torchBackend) return recorded
    if (info.packages?.mlx) return 'mlx'
    return info.torchBackend || null
  })

  const envIssueCount = computed(() => diagnostics.value.filter((item) => item.level !== 'ok').length)

  function runtimeReadyForBackend(backend: RuntimeBackend) {
    const info = runtimeInfo.value
    if (!info?.ready) return false
    if (backend === 'mlx') return Boolean(info.packages?.mlx)
    if (info.torchBackend !== backend) return false
    if (backend === 'cuda' || backend === 'rocm' || backend === 'xpu') return Boolean(info.acceleratorAvailable)
    return true
  }

  function recordWorkerEvent(event: any) {
    workerEvents.value.unshift(event)
    workerEvents.value = workerEvents.value.slice(0, 100)
  }

  function handleWorkerEvent(event: any) {
    const envCheckFailed = event?.type === 'error' && event?.payload?.code === 'ENV_CHECK_FAILED'
    if ((event?.type === 'env_info' || envCheckFailed) && (!envRequestId || event.requestId !== envRequestId)) return
    if (event?.type === 'env_info') {
      envInfo.value = event.payload
      envError.value = null
      envLoading.value = false
      envCheckedOnce.value = true
      envRequestId = null
    }
    if (event?.type === 'error') {
      lastError.value = event.payload?.message || 'Unknown error'
      if (event.payload?.logPath) {
        runtimeInfo.value = { ...(runtimeInfo.value || {}), logPath: event.payload.logPath }
      }
      if (event.payload?.backend && event.payload?.logPath && runtimeInstallBackend.value === event.payload.backend) {
        runtimeInstallMessage.value = event.payload.message || runtimeInstallMessage.value
      }
    }
    if (envCheckFailed) {
      envError.value = lastError.value
      envLoading.value = false
      envCheckedOnce.value = true
      envRequestId = null
    }
  }

  function clearWorkerEvents() {
    workerEvents.value = []
  }

  function setWorkerEventConnection(status: WorkerEventConnectionStatus, error = '') {
    workerEventConnectionStatus.value = status
    workerEventConnectionError.value = status === 'error' ? error : ''
  }

  async function checkEnv() {
    const requestId = crypto.randomUUID()
    envRequestId = requestId
    envLoading.value = true
    envError.value = null
    lastError.value = null
    try {
      const result: EnvInfo = isTauriRuntime()
        ? await runRuntimeQuery(() => invoke<EnvInfo>('get_env_info'))
        : { platform: navigator.platform }
      if (envRequestId === requestId) {
        envInfo.value = result
        envError.value = null
        envCheckedOnce.value = true
      }
      return result
    } catch (error) {
      if (envRequestId === requestId) {
        envError.value = error instanceof Error ? error.message : String(error)
        lastError.value = envError.value
      }
      throw error
    } finally {
      if (envRequestId === requestId) {
        envRequestId = null
        envLoading.value = false
      }
    }
  }

  async function checkEnvInBackground() {
    if (envLoading.value) return
    if (!isTauriRuntime()) {
      envCheckedOnce.value = true
      return
    }
    const requestId = crypto.randomUUID()
    envRequestId = requestId
    envLoading.value = true
    envError.value = null
    lastError.value = null
    try {
      await import('@/utils/events').then(({ registerWorkerEvents }) => registerWorkerEvents())
      if (envRequestId !== requestId) return
      await invoke('start_env_check', { requestId })
    } catch (error) {
      if (envRequestId === requestId) {
        envRequestId = null
        envLoading.value = false
        envError.value = error instanceof Error ? error.message : String(error)
        lastError.value = envError.value
      }
      throw error
    }
  }

  // Disk usage is a separate worker call: walking multi-GB venvs is too slow to fold into
  // runtime_info, which runs on startup and after every runtime operation.
  // Callers refresh right after an install or a delete, so a caller must never be handed the
  // result of a walk that started before the change it is refreshing for.
  // Queries and writes take the same worker-side lock. Each enqueue supplies a fresh
  // callback, and background writes keep their queue slot until a terminal event.
  const runRuntimeQuery = createRuntimeQueryQueue()
  const runtimeInfoCache = createRuntimeReadCache<RuntimeInfo>(2 * 60_000)
  const runtimeSizesCache = createRuntimeReadCache<Record<string, number>>(10 * 60_000)
  const runtimeVersionsCache = createRuntimeReadCache<RuntimeCoreVersions | null>(15 * 60_000)
  let runtimeVersionsRequest = 0

  function invalidateRuntimeReads() {
    runtimeInfoCache.invalidate()
    runtimeSizesCache.invalidate()
    runtimeVersionsCache.invalidate()
    runtimeVersionsRequest += 1
  }

  type RuntimeBackgroundOperation = {
    dispatched: boolean
    cancelled: boolean
    completed: boolean
    finishedEvent: string
    started: Promise<void>
    resolveStarted: () => void
    complete: () => void
  }
  const runtimeBackgroundOperations = new Map<string, RuntimeBackgroundOperation>()

  function startRuntimeBackground(command: string, taskId: string, payload: Record<string, unknown>, finishedEvent: string) {
    const preparingCore = command === 'start_runtime_core_update' && payload.prepareOnly === true
    if (!preparingCore) invalidateRuntimeReads()
    let resolveStarted!: () => void
    let rejectStarted!: (error: unknown) => void
    let resolveCompleted!: () => void
    const started = new Promise<void>((resolve, reject) => {
      resolveStarted = resolve
      rejectStarted = reject
    })
    const completed = new Promise<void>(resolve => { resolveCompleted = resolve })
    const operation: RuntimeBackgroundOperation = {
      dispatched: false,
      cancelled: false,
      completed: false,
      finishedEvent,
      started,
      resolveStarted,
      complete() {
        operation.completed = true
        resolveCompleted()
      },
    }
    runtimeBackgroundOperations.set(taskId, operation)
    void runRuntimeQuery(async () => {
      try {
        if (operation.cancelled) return
        // Onboarding can start before bootstrap has registered the event listener.
        // Subscribe before dispatch so even an immediate terminal event releases the queue.
        await import('@/utils/events').then(({ registerWorkerEvents }) => registerWorkerEvents())
        if (operation.cancelled) return
        const dispatch = async () => {
          operation.dispatched = true
          await invoke(command, { payload })
          resolveStarted()
          await completed
        }
        if (preparingCore) await dispatch()
        else await withRuntimeMutation(dispatch)
      } catch (error) {
        rejectStarted(error)
        throw error
      } finally {
        runtimeBackgroundOperations.delete(taskId)
      }
    }, { retryBusy: false }).catch(rejectStarted)
    // Preserve the public contract: acknowledge dispatch without waiting for installation.
    return started
  }

  async function cancelRuntimeBackground(command: string, taskId: string) {
    const operation = runtimeBackgroundOperations.get(taskId)
    if (operation && !operation.dispatched) {
      operation.cancelled = true
      handleRuntimeEvent({ type: 'task_cancelled', taskId })
      operation.resolveStarted()
      return true
    }
    if (operation) {
      // Cancellation must not race ahead of the start IPC registering its worker in Rust.
      try {
        await operation.started
      } catch {
        return false
      }
      if (operation.completed) return false
    }
    const cancelled = await invoke<boolean>(command, { taskId })
    if (cancelled && operation && !operation.completed) {
      // The acknowledged cancellation also releases the queue if its event was missed.
      handleRuntimeEvent({ type: 'task_cancelled', taskId })
    }
    return cancelled
  }

  async function measureRuntimeEnvSizes() {
    return runRuntimeQuery(async () => {
      if (!isTauriRuntime()) {
        runtimeEnvSizes.value = {}
        runtimeRollbackBytes.value = null
        runtimeIncompleteBackends.value = []
        return runtimeEnvSizes.value
      }
      const result = await invoke<{
        sizes?: Record<string, number>
        incompleteBackends?: string[]
        environmentRollbackBytes?: number | null
      }>('runtime_env_sizes')
      runtimeEnvSizes.value = result?.sizes || {}
      const rollbackBytes = result?.environmentRollbackBytes
      runtimeRollbackBytes.value = typeof rollbackBytes === 'number' && Number.isFinite(rollbackBytes) && rollbackBytes >= 0 ? rollbackBytes : null
      runtimeIncompleteBackends.value = result?.incompleteBackends || []
      return runtimeEnvSizes.value
    })
  }

  let runtimeEnvSizesWaiting = 0

  async function queryRuntimeEnvSizes() {
    runtimeEnvSizesWaiting += 1
    runtimeEnvSizesLoading.value = true
    runtimeEnvSizesError.value = ''
    try {
      const result = await measureRuntimeEnvSizes()
      runtimeEnvSizesError.value = ''
      return result
    } catch (error) {
      runtimeEnvSizesError.value = error instanceof Error ? error.message : String(error)
      throw error
    } finally {
      runtimeEnvSizesWaiting -= 1
      // Only the last caller clears the flag; queued callers are still measuring.
      if (runtimeEnvSizesWaiting === 0) runtimeEnvSizesLoading.value = false
    }
  }

  async function readRuntimeEnvSizes(fresh: boolean) {
    try {
      return await runtimeSizesCache.read(queryRuntimeEnvSizes, fresh)
    } catch {
      // Keep the last displayed size on failure, without marking it fresh.
      return runtimeEnvSizes.value
    }
  }

  const loadRuntimeEnvSizes = () => readRuntimeEnvSizes(true)
  const ensureRuntimeEnvSizes = () => readRuntimeEnvSizes(false)
  let runtimeInfoWaiting = 0

  async function queryRuntimeInfo(backend?: RuntimeBackend) {
    runtimeInfoWaiting += 1
    runtimeInfoLoading.value = true
    runtimeInfoError.value = ''
    runtimeInfoFailure.value = null
    try {
      return await runRuntimeQuery(async () => {
        if (!isTauriRuntime()) {
          const result: RuntimeInfo = { ready: false, backend: backend || null, platform: navigator.platform }
          runtimeInfo.value = result
          runtimeInfoError.value = ''
          return result
        }
        const result = await invoke<RuntimeInfo>('runtime_info', { payload: backend ? { backend } : {} })
        runtimeInfo.value = result
        runtimeInfoError.value = ''
        return result
      })
    } catch (error) {
      runtimeInfoError.value = error instanceof Error ? error.message : String(error)
      runtimeInfoFailure.value = runtimeOperationError(error)
      throw error
    } finally {
      runtimeInfoWaiting -= 1
      runtimeInfoLoading.value = runtimeInfoWaiting > 0
    }
  }

  function checkRuntimeInfo(backend?: RuntimeBackend) {
    if (backend) {
      runtimeInfoCache.invalidate()
      return queryRuntimeInfo(backend)
    }
    return runtimeInfoCache.read(() => queryRuntimeInfo(), true)
  }

  const ensureRuntimeInfo = () => runtimeInfoCache.read(() => queryRuntimeInfo())
  let runtimeVersionsWaiting = 0

  async function queryRuntimeCoreVersions() {
    const request = ++runtimeVersionsRequest
    const channel = settings.updateChannel
    runtimeVersionsWaiting += 1
    runtimeCoreVersionsLoading.value = true
    try {
      if (!isTauriRuntime()) {
        runtimeCoreVersions.value = null
        return runtimeCoreVersions.value
      }
      const info = runtimeInfo.value
      const active = activeRuntimeEnvironment(info)
      const result = await invoke<RuntimeCoreVersions>('runtime_core_versions', { payload: {
        channel,
        versions: {
          pymss: info?.pymssVersion || info?.installState?.pymssVersion || active?.pymssVersion || active?.packageVersions?.pymss,
          'pymss-core': info?.pymssCoreVersion || info?.installState?.pymssCoreVersion,
        },
      } })
      if (request === runtimeVersionsRequest && channel === settings.updateChannel) runtimeCoreVersions.value = result
      return result
    } catch (error) {
      // Report IPC failures through the same package result as worker lookup failures.
      if (request === runtimeVersionsRequest && channel === settings.updateChannel) {
        const message = error instanceof Error ? error.message : String(error)
        runtimeCoreVersions.value = { channel, packages: { pymss: { latestVersion: null, error: message } } }
      }
      throw error
    } finally {
      runtimeVersionsWaiting -= 1
      runtimeCoreVersionsLoading.value = runtimeVersionsWaiting > 0
    }
  }

  function readRuntimeCoreVersions(fresh: boolean) {
    // A previous interpreter's comparison must not populate the cache during activation.
    if (externalRuntimeStatus.value === 'running' || externalRuntimeNeedsCheck.value) return Promise.resolve(null)
    return runtimeVersionsCache.read(queryRuntimeCoreVersions, fresh)
  }
  const loadRuntimeCoreVersions = () => readRuntimeCoreVersions(true)
  const ensureRuntimeCoreVersions = () => readRuntimeCoreVersions(false)
  watch(() => settings.updateChannel, () => {
    runtimeVersionsRequest += 1
    runtimeVersionsCache.invalidate()
    runtimeCoreVersions.value = null
    if (runtimeCoreUpdateSupported.value && runtimeInfo.value) void loadRuntimeCoreVersions().catch(() => {})
  })

  const runtimeManagementSupported = computed(() => supportsRuntimeManagement({
    platform: runtimeInfo.value?.platform || envInfo.value?.platform,
  }))
  const runtimeCoreUpdateSupported = computed(() => supportsRuntimeCoreUpdate({
    platform: runtimeInfo.value?.platform || envInfo.value?.platform,
  }))
  const runtimeIsWindows = computed(() => {
    const platform = String(runtimeInfo.value?.platform || envInfo.value?.platform || '').toLowerCase()
    return platform ? ['win32', 'windows'].includes(platform)
      : typeof navigator !== 'undefined' && /^win/i.test(navigator.platform)
  })

  const externalRuntimeSupported = computed(() =>
    isTauriRuntime() && (runtimeManagementSupported.value || settings.developerMode),
  )
  const externalRuntime = computed(() => runtimeInfo.value?.installedEnvironments?.find(entry => entry.backend === 'external'))
  const externalRuntimeActive = computed(() =>
    !externalRuntimeNeedsCheck.value && runtimeInfo.value?.installedBackend === 'external',
  )

  async function discoverExternalRuntimes() {
    if (!externalRuntimeSupported.value || !runtimeIsWindows.value) return []
    const result = await runRuntimeQuery(() =>
      invoke<{ candidates: ExternalRuntimeCandidate[] }>('discover_external_runtimes'),
    )
    return result.candidates
  }

  async function probeExternalRuntime(pythonPath: string, initScript: string) {
    // A check keeps running after its dialog moves on, and the runtime queue waits for it.
    externalRuntimeProbes.value += 1
    try {
      return await runRuntimeQuery(() => invoke<ExternalRuntimeProbe>('probe_external_runtime', {
        payload: { pythonPath, ...(initScript ? { initScript } : {}) },
      }))
    } finally {
      externalRuntimeProbes.value -= 1
    }
  }

  async function installExternalRuntime(pythonPath: string, initScript: string, mirror = 'auto', locale = '', targetPymssVersion?: string) {
    const taskId = `external_runtime_${crypto.randomUUID()}`
    externalRuntimeTaskId.value = taskId
    externalRuntimeRequest.value = { pythonPath, initScript, targetPymssVersion }
    externalRuntimeStatus.value = 'running'
    externalRuntimeStage.value = ''
    externalRuntimeMessage.value = ''
    externalRuntimeError.value = null
    try {
      await startRuntimeBackground('start_external_runtime_install', taskId, {
        taskId, pythonPath, ...(initScript ? { initScript } : {}), mirror, locale, channel: settings.updateChannel,
        targetPymssVersion,
      }, 'external_runtime_installed')
    } catch (error) {
      if (externalRuntimeTaskId.value === taskId) {
        externalRuntimeStatus.value = 'error'
        externalRuntimeError.value = runtimeOperationError(error)
        externalRuntimeTaskId.value = null
      }
      throw error
    }
    return taskId
  }

  async function verifyExternalRuntime(options: { fromDetection?: boolean } = {}) {
    const request = pendingExternalRuntime.value
    if (!request || externalRuntimeTaskId.value) return
    externalRuntimeRequest.value = request
    externalRuntimeStatus.value = 'running'
    externalRuntimeStage.value = ''
    externalRuntimeMessage.value = ''
    try {
      const info = await checkRuntimeInfo()
      if (externalRuntimeRequest.value !== request) return
      const active = activeRuntimeEnvironment(info)
      if (info?.ready !== true || active?.backend !== 'external' || active.health === 'broken'
          || runtimePathKey(active.pythonPath) !== runtimePathKey(request.pythonPath)) {
        throw new Error('The registered interpreter is not the active, ready external environment.')
      }
      // Settings reports detection and direct activation itself. Only registration shows the install result.
      if (options.fromDetection) resetExternalRuntimeResult()
      else {
        pendingExternalRuntime.value = null
        externalRuntimeError.value = null
        externalRuntimeStatus.value = 'success'
      }
      if (info.pymssVersion || info.installState?.pymssVersion || active.pymssVersion || active.packageVersions?.pymss) {
        void ensureRuntimeCoreVersions().catch(error => studioLog.warn('Failed to check the external runtime version', error))
      }
    } catch (cause) {
      if (externalRuntimeRequest.value !== request) return
      externalRuntimeError.value = runtimeOperationError({
        code: 'EXTERNAL_RUNTIME_ACTIVATION_UNCONFIRMED',
        message: runtimeOperationError(cause).message,
      })
      request.verificationError = externalRuntimeError.value
      externalRuntimeStatus.value = 'error'
    }
  }

  async function cancelExternalRuntimeInstall() {
    // Activation replaces the registration and the active pointer together and is not interrupted.
    if (!externalRuntimeTaskId.value || externalRuntimeStage.value === 'activate') return false
    return cancelRuntimeBackground('cancel_runtime_install', externalRuntimeTaskId.value)
  }

  function clearExternalRuntimeResult() {
    if (externalRuntimeStatus.value === 'running') return
    const pending = pendingExternalRuntime.value
    if (!pending) return resetExternalRuntimeResult()
    // Dismissing a failed replacement must restore the last committed interpreter's warning.
    if (pending.verificationError && externalRuntimeRequest.value !== pending) {
      externalRuntimeRequest.value = pending
      externalRuntimeError.value = pending.verificationError
      externalRuntimeStage.value = ''
      externalRuntimeMessage.value = ''
    }
  }

  function resetExternalRuntimeResult() {
    pendingExternalRuntime.value = null
    externalRuntimeRequest.value = null
    externalRuntimeStatus.value = 'idle'
    externalRuntimeStage.value = ''
    externalRuntimeMessage.value = ''
    externalRuntimeError.value = null
  }

  async function activateExternalRuntime() {
    const initScript = externalRuntime.value?.initScript || ''
    const active = await mutateRuntime(() => invoke<{ pythonPath: string; logPath: string }>(
      'activate_runtime', { payload: { backend: 'external' } },
    ))
    // The worker has switched interpreters. A failed read must not restore the old update target.
    pendingExternalRuntime.value = { pythonPath: active.pythonPath, initScript, logPath: active.logPath }
    runtimeInfo.value = null
    envInfo.value = null
    runtimeCoreVersions.value = null
    runtimeGpuProbeReport.value = null
    await Promise.allSettled([verifyExternalRuntime({ fromDetection: true }), checkEnv(), refreshModelsAfterRuntimeChange()])
  }

  async function removeExternalRuntime() {
    const { wasActive } = await mutateRuntime(() => invoke<{ wasActive: boolean }>('remove_external_runtime'))
    // A failed refresh cannot be allowed to revive the removed interpreter or choose a stale fallback.
    runtimeInfo.value = null
    if (wasActive) {
      runtimeCoreVersions.value = null
      envInfo.value = null
    }
    resetExternalRuntimeResult()
    await Promise.allSettled([checkRuntimeInfo(), checkEnv(), refreshModelsAfterRuntimeChange()])
    // As at startup, a single installed environment takes over; several remain an explicit choice.
    const candidate = wasActive && runtimeManagementSupported.value ? runtimeToActivate(runtimeInfo.value) : undefined
    if (candidate?.backend && candidate.pythonPath) {
      try {
        await activateRuntime(candidate.backend as RuntimeBackend, { pythonPath: candidate.pythonPath }, { onlyIfNoActive: true })
      } catch (error) {
        studioLog.warn('Failed to activate the remaining runtime after removing a registered environment', error)
      }
    }
  }

  function requireRuntimeManagement() {
    if (!runtimeManagementSupported.value) throw new Error('Runtime management is only available on Windows and Linux.')
  }

  async function installRuntime(backend: RuntimeBackend, mirror = 'auto', locale = '', target: RuntimeInstallOptions = {}) {
    requireRuntimeManagement()
    const taskId = `runtime_install_${crypto.randomUUID()}`
    runtimeInstallTaskId.value = taskId
    runtimeInstallStatus.value = 'installing'
    runtimeInstallBackend.value = backend
    runtimeInstallMessage.value = ''
    runtimeInstallLogs.value = []
    runtimeInstallActivationValidation.value = null
    try {
      await startRuntimeBackground('start_runtime_install', taskId, { taskId, backend, mirror, locale, ...target,
        source: settings.downloadSource,
        ...(target.selectedDeviceIds ? { selectedDeviceIds: rocmStableDeviceIds(target.selectedDeviceIds) } : {}),
      }, 'runtime_install_finished')
    } catch (error) {
      runtimeInstallStatus.value = 'error'
      runtimeInstallMessage.value = error instanceof Error ? error.message : String(error)
      throw error
    }
    return taskId
  }

  async function runtimeInstallPlan(backend: RuntimeBackend, target: RuntimeInstallOptions = {}) {
    return runRuntimeQuery(() => invoke<RuntimeInstallPlan>('runtime_install_plan', { payload: { backend, ...target,
      ...(target.selectedDeviceIds ? { selectedDeviceIds: rocmStableDeviceIds(target.selectedDeviceIds) } : {}),
    } }))
  }

  async function loadRuntimeHardwareInventory() {
    runtimeHardwareInventoryLoading.value = true
    runtimeHardwareInventoryError.value = null
    try {
      const result = await runRuntimeQuery(() => invoke<RuntimeHardwareInventory>('runtime_hardware_inventory'))
      runtimeHardwareInventory.value = result
      return result
    } catch (error) {
      runtimeHardwareInventoryError.value = runtimeOperationError(error)
      throw error
    } finally { runtimeHardwareInventoryLoading.value = false }
  }

  async function startRuntimeGpuProbe(target: { deviceIds?: number[]; modes?: Array<'miopen' | 'nativeHip'>; includeFp16?: boolean } = {}) {
    const taskId = `runtime_gpu_probe_${crypto.randomUUID()}`
    runtimeGpuProbeTaskId.value = taskId
    runtimeGpuProbeStatus.value = 'running'
    runtimeGpuProbeStage.value = ''
    runtimeGpuProbeError.value = null
    runtimeGpuProbeReport.value = null
    try {
      await startRuntimeBackground('start_runtime_gpu_probe', taskId, { taskId, ...target }, 'runtime_gpu_probe_finished')
    } catch (error) {
      if (runtimeGpuProbeTaskId.value === taskId) {
        runtimeGpuProbeStatus.value = 'error'
        runtimeGpuProbeError.value = runtimeOperationError(error)
        runtimeGpuProbeTaskId.value = null
      }
      throw error
    }
    return taskId
  }

  async function cancelRuntimeGpuProbe() {
    if (!runtimeGpuProbeTaskId.value) return false
    return cancelRuntimeBackground('cancel_runtime_gpu_probe', runtimeGpuProbeTaskId.value)
  }

  async function rollbackRuntime() {
    requireRuntimeManagement()
    const taskId = `runtime_rollback_${crypto.randomUUID()}`
    runtimeMaintenanceTaskId.value = taskId
    runtimeMaintenanceMode.value = 'rollback'
    runtimeMaintenanceStatus.value = 'running'
    runtimeMaintenanceError.value = null
    try {
      await startRuntimeBackground('start_runtime_rollback', taskId, { taskId, backend: 'rocm' }, 'runtime_rollback_finished')
    } catch (error) {
      if (runtimeMaintenanceTaskId.value === taskId) {
        runtimeMaintenanceStatus.value = 'error'
        runtimeMaintenanceError.value = runtimeOperationError(error)
        runtimeMaintenanceTaskId.value = null
      }
      throw error
    }
    return taskId
  }

  async function cancelRuntimeMaintenance() {
    if (!runtimeMaintenanceTaskId.value || runtimeMaintenanceMode.value !== 'rollback') return false
    return cancelRuntimeBackground('cancel_runtime_install', runtimeMaintenanceTaskId.value)
  }

  async function recoverRuntime() {
    requireRuntimeManagement()
    runtimeMaintenanceMode.value = 'recover'
    runtimeMaintenanceStatus.value = 'running'
    runtimeMaintenanceError.value = null
    try {
      await mutateRuntime(() => invoke('recover_runtime', { payload: {} }))
      runtimeMaintenanceStatus.value = 'success'
      runtimeGpuProbeReport.value = null
      await Promise.allSettled([checkRuntimeInfo(), checkEnv(), loadRuntimeEnvSizes()])
    } catch (error) {
      runtimeMaintenanceStatus.value = 'error'
      runtimeMaintenanceError.value = runtimeOperationError(error)
      throw error
    }
  }

  async function updateRuntimeCore(
    backend: RuntimeBackend,
    mirror = 'auto',
    locale = '',
    target: { pythonPath?: string; repairDependencies?: boolean; planId?: string; mode?: RuntimeCoreMode; prepareOnly?: boolean } = {},
  ) {
    if (!runtimeCoreUpdateSupported.value) throw new Error('Runtime core updates are unavailable on this platform.')
    preparedRuntimeCorePlanId = null
    const taskId = `runtime_core_update_${crypto.randomUUID()}`
    runtimeCoreUpdateTaskId.value = taskId
    runtimeCoreUpdateStatus.value = 'updating'
    runtimeCoreUpdateMessage.value = ''
    runtimeCoreUpdateError.value = null
    runtimeCoreUpdateStage.value = ''
    runtimeCoreUpdateMode.value = target.mode || (target.repairDependencies ? 'repair' : 'update')
    if (target.prepareOnly) runtimeCoreUpdateStatus.value = 'preparing'
    try {
      await startRuntimeBackground('start_runtime_core_update', taskId, { taskId, backend, mirror, locale, channel: settings.updateChannel, ...target }, target.prepareOnly ? 'runtime_core_update_plan' : 'runtime_core_update_finished')
    } catch (error) {
      const failure = runtimeOperationError(error)
      if (runtimeCoreUpdateTaskId.value === taskId) {
        runtimeCoreUpdateStatus.value = 'error'
        runtimeCoreUpdateError.value = failure
        runtimeCoreUpdateMessage.value = failure.message
        runtimeCoreUpdateTaskId.value = null
      }
      throw error instanceof Error ? error : failure
    }
    return taskId
  }

  async function prepareRuntimeCoreUpdate(backend: RuntimeBackend, mirror: string, locale: string, target: { pythonPath?: string; mode: RuntimeCoreMode }) {
    // The waiter must be registered before dispatch: a cached plan may complete
    // before the start acknowledgement is delivered to the webview.
    const taskId = `runtime_core_update_${crypto.randomUUID()}`
    let resolvePlan!: (plan: RuntimeCorePlan) => void
    let rejectPlan!: (error: Error) => void
    const completion = new Promise<RuntimeCorePlan>((resolve, reject) => { resolvePlan = resolve; rejectPlan = reject })
    corePlanWaiters.set(taskId, { resolve: resolvePlan, reject: rejectPlan })
    if (!runtimeCoreUpdateSupported.value) {
      corePlanWaiters.delete(taskId)
      throw new Error('Runtime core updates are unavailable on this platform.')
    }
    preparedRuntimeCorePlanId = null
    runtimeCoreUpdateTaskId.value = taskId
    runtimeCoreUpdateStatus.value = 'preparing'
    runtimeCoreUpdateMode.value = target.mode
    runtimeCoreUpdateMessage.value = ''
    runtimeCoreUpdateError.value = null
    runtimeCoreUpdateStage.value = ''
    void startRuntimeBackground('start_runtime_core_update', taskId, {
      taskId, backend, mirror, locale, ...target, channel: settings.updateChannel, prepareOnly: true,
      targetPymssVersion: target.mode === 'update' ? runtimeCoreVersions.value?.packages?.pymss?.latestVersion : undefined,
    }, 'runtime_core_update_plan').catch(error => {
      const failure = runtimeOperationError(error)
      corePlanWaiters.delete(taskId)
      if (runtimeCoreUpdateTaskId.value === taskId) {
        runtimeCoreUpdateStatus.value = 'error'
        runtimeCoreUpdateError.value = failure
        runtimeCoreUpdateMessage.value = failure.message
        runtimeCoreUpdateTaskId.value = null
      }
      rejectPlan(failure)
    })
    return completion
  }

  function discardRuntimeCorePlan(planId: string) {
    if (runtimeCoreUpdateStatus.value !== 'prepared' || preparedRuntimeCorePlanId !== planId) return false
    preparedRuntimeCorePlanId = null
    runtimeCoreUpdateStatus.value = 'idle'
    return true
  }

  async function refreshModelsAfterRuntimeChange() {
    try {
      const { useModelStore } = await import('@/stores/model')
      await useModelStore().loadModels()
    } catch (error) {
      studioLog.warn('Failed to refresh models after a runtime change', error)
    }
  }

  async function activateRuntime(
    backend: RuntimeBackend,
    target: { pythonPath?: string; selectedDeviceIds?: string[] } = {},
    options: { refreshCoreVersions?: boolean; onlyIfNoActive?: boolean } = {},
  ) {
    requireRuntimeManagement()
    const payload = {
      backend,
      ...target,
      ...(target.selectedDeviceIds ? { selectedDeviceIds: rocmStableDeviceIds(target.selectedDeviceIds) } : {}),
      ...(options.onlyIfNoActive ? { onlyIfNoActive: true } : {}),
    }
    await mutateRuntime(() => invoke('activate_runtime', { payload }))
    envInfo.value = null
    if (externalRuntimeNeedsCheck.value && !options.onlyIfNoActive) {
      runtimeInfo.value = null
      resetExternalRuntimeResult()
    }
    runtimeGpuProbeReport.value = null
    // Version comparison needs the newly activated interpreter's metadata.
    const info = checkRuntimeInfo()
    const checks: Promise<unknown>[] = [info, checkEnv()]
    if (options.refreshCoreVersions !== false) checks.push(info.then(() => ensureRuntimeCoreVersions()))
    // Startup activation already preloads models after checking the active environment.
    if (!options.onlyIfNoActive) checks.push(refreshModelsAfterRuntimeChange())
    await Promise.all(checks)
  }

  function mutateRuntime<T>(mutation: () => Promise<T>): Promise<T> {
    invalidateRuntimeReads()
    return runRuntimeQuery(() => withRuntimeMutation(mutation), { retryBusy: false })
  }

  async function withRuntimeMutation<T>(mutation: () => Promise<T>): Promise<T> {
    // Invalidate probes before changing the interpreter or its configuration.
    envRequestId = null
    envLoading.value = true
    try {
      return await mutation()
    } finally {
      if (envRequestId === null) envLoading.value = false
    }
  }

  async function updateDebugRuntime<T>(command: RuntimeDebugCommand, payload: Record<string, unknown>): Promise<T> {
    if (!runtimeIsWindows.value) throw new Error('Runtime file editing is only available on Windows.')
    const result = await mutateRuntime(() => invoke<T>(command, { payload }))
    // A debug write may deliberately leave the interpreter unusable. Preserve the
    // successful file-write result while recording probe failures in diagnostics.
    await Promise.allSettled([checkRuntimeInfo(), checkEnv()])
    return result
  }

  async function cancelRuntimeInstall() {
    if (!runtimeInstallTaskId.value) return false
    return cancelRuntimeBackground('cancel_runtime_install', runtimeInstallTaskId.value)
  }

  async function cancelRuntimeCoreUpdate() {
    if (runtimeCoreUpdateStage.value === 'activate') return false
    if (!runtimeCoreUpdateTaskId.value) return false
    return cancelRuntimeBackground('cancel_runtime_core_update', runtimeCoreUpdateTaskId.value)
  }

  // Runtime installation is a background worker, not a separation task, so the
  // title bar's task counter does not cover it. Cancel it before the window exits
  // to avoid leaving pip/download processes behind.
  registerWindowCloseGuard(async () => {
    if (!isTauriRuntime()) return
    if (runtimeMaintenanceStatus.value === 'running') {
      if (runtimeMaintenanceMode.value === 'recover') throw new Error('Runtime recovery is in progress. Wait for the operation to finish.')
      await cancelRuntimeMaintenance()
    }
    if (runtimeGpuProbeStatus.value === 'running') await cancelRuntimeGpuProbe()
    if (runtimeInstallStatus.value === 'installing') await cancelRuntimeInstall()
    if (externalRuntimeStatus.value === 'running') {
      if (externalRuntimeStage.value === 'activate') throw new Error('The environment is being activated. Wait for the operation to finish.')
      await cancelExternalRuntimeInstall()
    }
    if (runtimeCoreUpdateStatus.value === 'updating' || runtimeCoreUpdateStatus.value === 'preparing') {
      if (runtimeCoreUpdateStage.value === 'activate') throw new Error('The runtime is being activated. Wait for the operation to finish.')
      await cancelRuntimeCoreUpdate()
    }
  }, 80)

  async function waitForRuntimeInstall(timeoutMs = 30 * 60 * 1000) {
    const startedAt = Date.now()
    while (runtimeInstallStatus.value === 'installing') {
      if (Date.now() - startedAt > timeoutMs) {
        throw new Error('Runtime installation timed out')
      }
      await new Promise((resolve) => window.setTimeout(resolve, 250))
    }
    if (runtimeInstallStatus.value !== 'success') {
      throw new Error(runtimeInstallMessage.value || 'Runtime installation failed')
    }
  }

  async function deleteRuntime(backend: RuntimeBackend, target: { pythonPath?: string } = {}) {
    requireRuntimeManagement()
    await mutateRuntime(() => invoke('delete_runtime', { payload: { backend, ...target } }))
    await checkRuntimeInfo()
  }

  function handleRuntimeEvent(event: any) {
    const taskId = event?.taskId
    const operation = runtimeBackgroundOperations.get(taskId)
    if (operation && (
      event?.type === operation.finishedEvent || event?.type === 'error'
      || event?.type === 'task_cancelled' || event?.type === 'runtime_install_failed'
    )) {
      // Release before terminal handlers enqueue their post-write refreshes.
      operation.complete()
    }
    if (runtimeGpuProbeTaskId.value && taskId === runtimeGpuProbeTaskId.value) {
      if (event.type === 'runtime_gpu_probe_finished') {
        const report = (event.payload?.report || event.payload) as RuntimeGpuProbeReport
        runtimeGpuProbeReport.value = report.status === 'cancelled' ? null : report
        runtimeGpuProbeStatus.value = report.status === 'cancelled' ? 'cancelled' : 'success'
        runtimeGpuProbeTaskId.value = null
        runtimeGpuProbeStage.value = ''
      } else if (event.type === 'runtime_gpu_probe_stage') {
        runtimeGpuProbeStage.value = event.payload?.message || event.payload?.stage || event.payload?.phase || ''
      } else if (event.type === 'error') {
        runtimeGpuProbeStatus.value = 'error'
        runtimeGpuProbeError.value = runtimeOperationError(event.payload)
        runtimeGpuProbeTaskId.value = null
      } else if (event.type === 'task_cancelled') {
        runtimeGpuProbeStatus.value = 'cancelled'
        runtimeGpuProbeTaskId.value = null
        runtimeGpuProbeStage.value = ''
      }
      return
    }
    if (externalRuntimeTaskId.value && taskId === externalRuntimeTaskId.value) {
      if (event.type === 'external_runtime_installed') {
        externalRuntimeTaskId.value = null
        envInfo.value = null
        runtimeGpuProbeReport.value = null
        runtimeCoreVersions.value = null
        const request = externalRuntimeRequest.value
        if (request) {
          pendingExternalRuntime.value = {
            ...request,
            pythonPath: event.payload?.state?.pythonPath || request.pythonPath,
            logPath: event.payload?.logPath,
          }
        }
        void Promise.allSettled([verifyExternalRuntime(), checkEnv(), refreshModelsAfterRuntimeChange()])
      } else if (event.type === 'external_runtime_stage') {
        externalRuntimeStage.value = event.payload?.stage || ''
        externalRuntimeMessage.value = ''
      } else if (event.type === 'external_runtime_log') {
        externalRuntimeMessage.value = event.payload?.message || ''
      } else if (event.type === 'error' || event.type === 'task_cancelled') {
        externalRuntimeStatus.value = 'error'
        externalRuntimeError.value = runtimeOperationError(event.type === 'error'
          ? event.payload
          : { code: 'TASK_CANCELLED', message: 'Runtime operation cancelled' })
        externalRuntimeTaskId.value = null
        void checkRuntimeInfo().catch(() => {})
      }
      return
    }
    if (runtimeMaintenanceTaskId.value && taskId === runtimeMaintenanceTaskId.value) {
      if (event.type === 'runtime_rollback_finished') {
        runtimeMaintenanceStatus.value = 'success'
        runtimeMaintenanceTaskId.value = null
        runtimeGpuProbeReport.value = null
        void Promise.allSettled([checkRuntimeInfo(), checkEnv(), loadRuntimeEnvSizes()])
        void import('@/stores/model').then(({ useModelStore }) => useModelStore().loadModels()).catch(() => {})
      } else if (event.type === 'error') {
        runtimeMaintenanceStatus.value = 'error'
        runtimeMaintenanceError.value = runtimeOperationError(event.payload)
        runtimeMaintenanceTaskId.value = null
        void checkRuntimeInfo().catch(() => {})
      } else if (event.type === 'task_cancelled') {
        runtimeMaintenanceStatus.value = 'cancelled'
        runtimeMaintenanceTaskId.value = null
        void checkRuntimeInfo().catch(() => {})
      }
      return
    }
    if (runtimeCoreUpdateTaskId.value && taskId === runtimeCoreUpdateTaskId.value) {
      const waiter = corePlanWaiters.get(taskId)
      if (event?.type === 'runtime_core_update_plan') {
        preparedRuntimeCorePlanId = (event.payload as RuntimeCorePlan).id
        runtimeCoreUpdateStatus.value = 'prepared'
        runtimeCoreUpdateTaskId.value = null
        runtimeCoreUpdateMessage.value = ''
        runtimeCoreUpdateStage.value = ''
        corePlanWaiters.delete(taskId)
        waiter?.resolve(event.payload as RuntimeCorePlan)
      } else if (event?.type === 'runtime_core_update_finished') {
        invalidateRuntimeReads()
        runtimeGpuProbeReport.value = null
        runtimeCoreVersions.value = null
        runtimeCoreUpdateStatus.value = 'success'
        runtimeCoreUpdateMessage.value = ''
        runtimeCoreUpdateTaskId.value = null
        if (event.payload?.state || event.payload?.logPath) {
          const state = event.payload?.state
          const previousActive = activeRuntimeEnvironment(runtimeInfo.value)
          runtimeInfo.value = {
            ...(runtimeInfo.value || {}),
            ...(state ? {
              pymssVersion: state.pymssVersion,
              pymssCoreVersion: state.pymssCoreVersion,
              packageVersions: state.packageVersions,
              rollbackAvailable: event.payload?.rollbackAvailable === true,
              installedEnvironments: runtimeInfo.value?.installedEnvironments?.map(env => env === previousActive ? { ...env, ...state, health: 'ready' } : env),
            } : {}),
            installState: state,
            logPath: event.payload?.logPath,
          }
        }
        void checkEnv().catch((error) => {
          studioLog.warn('Failed to refresh environment details after a core update', error)
        })
        void checkRuntimeInfo().then(() => ensureRuntimeCoreVersions()).catch((error) => {
          studioLog.warn('Failed to refresh runtime versions after a core update', error)
        })
        void refreshModelsAfterRuntimeChange()
      } else if (event?.type === 'runtime_core_update_started') {
        const preparing = runtimeCoreUpdateStatus.value === 'preparing'
        if (!preparing) runtimeCoreUpdateStatus.value = 'updating'
        runtimeCoreUpdateMode.value = event.payload?.mode || 'update'
        runtimeCoreUpdateMessage.value = event.payload?.backend || ''
        if (!preparing && event.payload?.logPath) runtimeInfo.value = { ...(runtimeInfo.value || {}), logPath: event.payload.logPath }
      } else if (event?.type === 'runtime_core_update_stage' || event?.type === 'runtime_core_update_log') {
        if (event?.type === 'runtime_core_update_stage') runtimeCoreUpdateStage.value = event.payload?.stage || ''
        runtimeCoreUpdateMessage.value = event.payload?.message || event.payload?.stage || ''
      } else if (event?.type === 'error') {
        const failure = runtimeOperationError(event.payload || 'Runtime core update failed')
        runtimeCoreUpdateStatus.value = 'error'
        runtimeCoreUpdateError.value = failure
        runtimeCoreUpdateMessage.value = failure.message
        runtimeCoreUpdateTaskId.value = null
        corePlanWaiters.delete(taskId)
        waiter?.reject(failure)
      } else if (event?.type === 'task_cancelled') {
        runtimeCoreUpdateStatus.value = 'cancelled'
        runtimeCoreUpdateError.value = null
        runtimeCoreUpdateMessage.value = ''
        runtimeCoreUpdateTaskId.value = null
        corePlanWaiters.delete(taskId)
        waiter?.reject(runtimeOperationError({ code: 'TASK_CANCELLED', message: 'Runtime operation cancelled' }))
        void checkRuntimeInfo().catch(() => {})
      }
      return
    }
    if (!runtimeInstallTaskId.value || taskId !== runtimeInstallTaskId.value) return
    if (event?.type === 'runtime_install_finished') {
      runtimeGpuProbeReport.value = null
      runtimeInstallStatus.value = 'success'
      runtimeInstallActivationValidation.value = event.payload?.activationValidation || null
      runtimeInstallMessage.value = ''
      // A newly installed interpreter may differ from the one in the last snapshot.
      // A prepare-only install leaves that interpreter active.
      invalidateRuntimeReads()
      if (event.payload?.activated !== false && (event.payload?.state || event.payload?.logPath)) {
        if (externalRuntimeNeedsCheck.value) resetExternalRuntimeResult()
        runtimeCoreVersions.value = null
        envInfo.value = null
        runtimeInfo.value = {
          platform: runtimeInfo.value?.platform,
          installedBackend: event.payload?.state?.backend,
          installState: event.payload?.state,
          logPath: event.payload?.logPath,
        }
      }
      void Promise.allSettled([
        checkRuntimeInfo().then(() => ensureRuntimeCoreVersions()),
        checkEnv(),
        refreshModelsAfterRuntimeChange(),
      ])
    } else if (event?.type === 'runtime_install_started') {
      runtimeInstallStatus.value = 'installing'
      if (event.payload?.backend) runtimeInstallBackend.value = event.payload.backend
      runtimeInstallMessage.value = event.payload?.backend || ''
      if (event.payload?.logPath) runtimeInfo.value = { ...(runtimeInfo.value || {}), logPath: event.payload.logPath }
    } else if (event?.type === 'runtime_install_stage' || event?.type === 'runtime_install_log') {
      runtimeInstallMessage.value = event.payload?.message || event.payload?.stage || ''
      const line = event.payload?.message || event.payload?.stage
      if (line) runtimeInstallLogs.value = [...runtimeInstallLogs.value, workerLogRecord(event)].slice(-300)
    } else if (event?.type === 'runtime_install_failed' || event?.type === 'error') {
      runtimeInstallStatus.value = 'error'
      runtimeInstallMessage.value = event.payload?.message || 'Runtime installation failed'
    } else if (event?.type === 'task_cancelled') {
      runtimeInstallStatus.value = 'cancelled'
    }
  }

  return {
    envInfo,
    envLoading,
    envError,
    envCheckedOnce,
    workerEvents,
    workerEventConnectionStatus,
    workerEventConnectionError,
    lastError,
    diagnostics,
    envReady,
    envIssueCount,
    runtimeInstalledBackend,
    runtimeReadyForBackend,
    recordWorkerEvent,
    handleWorkerEvent,
    clearWorkerEvents,
    setWorkerEventConnection,
    checkEnv,
    checkEnvInBackground,
    runtimeInfo, runtimeHardwareInventory, runtimeHardwareInventoryLoading, runtimeHardwareInventoryError, selectedRocmDeviceIds, loadRuntimeHardwareInventory,
    runtimeManagementSupported,
    runtimeIsWindows,
    runtimeDebugSupported: runtimeIsWindows,
    runtimeCoreUpdateSupported,
    runtimeInfoLoading,
    runtimeInfoError,
    runtimeInfoFailure,
    runtimeInstallTaskId,
    runtimeInstallStatus,
    runtimeInstallBackend,
    runtimeInstallMessage, runtimeInstallActivationValidation,
    runtimeInstallLogs,
    runtimeGpuProbeTaskId, runtimeGpuProbeStatus, runtimeGpuProbeStage, runtimeGpuProbeError, runtimeGpuProbeReport,
    startRuntimeGpuProbe, cancelRuntimeGpuProbe, runtimeInstallPlan,
    runtimeMaintenanceTaskId, runtimeMaintenanceStatus, runtimeMaintenanceMode, runtimeMaintenanceError,
    rollbackRuntime, recoverRuntime, cancelRuntimeMaintenance,
    runtimeCoreVersions,
    runtimeCoreVersionsLoading,
    runtimeCoreUpdateTaskId,
    runtimeCoreUpdateStatus,
    runtimeCoreUpdateMessage,
    runtimeCoreUpdateError,
    runtimeCoreUpdateMode,
    runtimeCoreUpdateStage,
    prepareRuntimeCoreUpdate,
    discardRuntimeCorePlan,
    externalRuntimeSupported, externalRuntime, externalRuntimeActive, discoverExternalRuntimes,
    externalRuntimeTaskId, externalRuntimeStatus, externalRuntimeStage, externalRuntimeMessage, externalRuntimeError,
    externalRuntimeRequest, pendingExternalRuntime, externalRuntimeProbing, probeExternalRuntime, installExternalRuntime, cancelExternalRuntimeInstall,
    activateExternalRuntime, removeExternalRuntime, clearExternalRuntimeResult, externalRuntimeNeedsCheck, verifyExternalRuntime,
    runtimeEnvSizes,
    runtimeRollbackBytes,
    runtimeEnvSizesLoading,
    runtimeEnvSizesError,
    runtimeIncompleteBackends,
    buildInfoVersion,
    buildInfoVariant,
    buildInfoUpdateSupported,
    loadRuntimeEnvSizes,
    checkRuntimeInfo,
    loadRuntimeCoreVersions,
    ensureRuntimeInfo,
    ensureRuntimeEnvSizes,
    ensureRuntimeCoreVersions,
    installRuntime,
    cancelRuntimeCoreUpdate,
    updateRuntimeCore,
    activateRuntime,
    updateDebugRuntime,
    cancelRuntimeInstall,
    waitForRuntimeInstall,
    deleteRuntime,
    handleRuntimeEvent,
  }
})
