import type { EnvInfo, InstalledRuntime, RuntimeBackend, RuntimeCoreVersions, RuntimeGpuProbeReport, RuntimeInfo, RuntimeHardwareDevice, RuntimeHardwareProfile, RuntimeInstallOptions, RuntimeInstallPlan, RuntimeActivationValidation } from '@/stores/app'

/** A diagnostic result describes this base environment, never the dependency health or model validation. */
export function runtimeGpuReportForEnvironment(report: RuntimeGpuProbeReport | null | undefined, env: InstalledRuntime | undefined) {
  if (!report || !env) return undefined
  if (report.matchesCurrentRuntime === false) return undefined
  if (env.profileId && report.profileId && env.profileId !== report.profileId) return undefined
  if (env.baseFingerprint && env.baseFingerprint !== report.baseFingerprint) return undefined
  if (env.targetFingerprint && env.targetFingerprint !== report.targetFingerprint) return undefined
  return report
}

export function runtimeGpuStatus(report: RuntimeGpuProbeReport | null | undefined, activation?: RuntimeActivationValidation | null): 'unverified' | 'available' | 'limited' | 'unavailable' {
  if (activation?.status === 'failed') return 'unavailable'
  if (!report || report.status === 'cancelled' || (report.fromCache && report.cacheReusable !== true)) return 'unverified'
  if (!report.deviceCapabilities.some(device => device.basicAvailable)) return 'unavailable'
  return report.status === 'partial' || report.deviceCapabilities.some(device => !device.basicAvailable
    || device.modes.some(mode => mode.checks.some(check => !['passed', 'skipped'].includes(check.status)))) ? 'limited' : 'available'
}

export function supportsRuntimeManagement(info: Pick<RuntimeInfo, 'platform'> | null | undefined): boolean {
  const reported = String(info?.platform || '').toLowerCase()
  if (reported) return ['win32', 'windows', 'linux'].includes(reported)
  return typeof navigator !== 'undefined' && /^(win|linux)/i.test(navigator.platform)
}

export function supportsRuntimeCoreUpdate(info: Pick<RuntimeInfo, 'platform'> | null | undefined): boolean {
  const reported = String(info?.platform || '').toLowerCase()
  if (reported) return ['win32', 'windows', 'darwin', 'linux'].includes(reported)
  return typeof navigator !== 'undefined' && /^(win|mac|linux)/i.test(navigator.platform)
}

export function runtimeLoadError(info: RuntimeInfo | null | undefined, env: EnvInfo | null | undefined): string {
  if (info?.liveProbeError?.message) return info.liveProbeError.message
  const raw = String(info?.torchBackend || env?.torchError || '')
  if (!raw.toLowerCase().startsWith('error:') && !raw.toLowerCase().includes('winerror 1455')) return ''
  return raw.replace(/^error:\s*/i, '')
}

/** Approximate download size of each backend's dependency set, shown before installing. */
const RUNTIME_SIZE_HINTS: Record<RuntimeBackend, string> = {
  cpu: '~800 MB',
  cuda: '~3 GB',
  xpu: '~2.5 GB',
  rocm: '~5 GB',
  mlx: '~600 MB',
}

export function runtimeSizeHint(backend: RuntimeBackend | string) {
  return RUNTIME_SIZE_HINTS[backend as RuntimeBackend] || '~1 GB'
}

const RUNTIME_BACKEND_LABELS: Record<RuntimeBackend, string> = {
  cpu: 'CPU',
  cuda: 'NVIDIA CUDA',
  xpu: 'Intel XPU',
  rocm: 'AMD ROCm',
  mlx: 'Apple MLX',
}

export function isKnownRuntimeBackend(backend: string): backend is RuntimeBackend {
  return Object.prototype.hasOwnProperty.call(RUNTIME_BACKEND_LABELS, backend)
}

export function runtimeBackendLabel(backend: RuntimeBackend | string | null | undefined) {
  const key = String(backend || '')
  return isKnownRuntimeBackend(key) ? RUNTIME_BACKEND_LABELS[key] : key.toUpperCase()
}

export function runtimePathKey(path: string | null | undefined) {
  let value = String(path || '').trim()
  if (!value) return ''
  if (/^\\\\\?\\UNC\\/i.test(value)) value = `\\\\${value.slice(8)}`
  else if (/^\\\\\?\\/.test(value)) value = value.slice(4)
  const windowsPath = /^[a-z]:[\\/]/i.test(value) || /^\\\\/.test(value)
  if (windowsPath) return value.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
  return value.replace(/\/+$/, '')
}

export function activeRuntimeEnvironment(info: RuntimeInfo | null | undefined): InstalledRuntime | undefined {
  const environments = info?.installedEnvironments || []
  const activeBackend = String(info?.installedBackend || info?.installState?.backend || '')
  if (activeBackend) {
    const activePythonPath = String(info?.installState?.pythonPath || '')
    const candidates = environments.filter((entry) => entry.backend === activeBackend)
    if (!activePythonPath) return candidates.length === 1 ? candidates[0] : undefined
    const activePathKey = runtimePathKey(activePythonPath)
    return candidates.find((entry) => runtimePathKey(entry.pythonPath) === activePathKey)
  }

  const backend = info?.packages?.mlx ? 'mlx' : info?.torchBackend
  return backend ? environments.find((entry) => entry.backend === backend) : undefined
}

export function runtimeEnvironmentForBackend(
  info: RuntimeInfo | null | undefined,
  backend: RuntimeBackend | string,
): InstalledRuntime | undefined {
  const active = activeRuntimeEnvironment(info)
  // Prioritize the active environment if it matches the backend
  if (active?.backend === backend) return active
  // An explicitly recorded backend with no matching active path is ambiguous.
  // Do not silently select an arbitrary environment from the same backend.
  const recordedBackend = String(info?.installedBackend || info?.installState?.backend || '')
  if (recordedBackend === backend) return undefined
  // Otherwise return the first matching backend
  return (info?.installedEnvironments || []).find((entry) => entry.backend === backend)
}

export function preferredInstalledRuntimeBackend(info: RuntimeInfo | null | undefined): RuntimeBackend | null {
  const active = activeRuntimeEnvironment(info)
  const activeBackend = String(active?.backend || '')
  if (isKnownRuntimeBackend(activeBackend)) return activeBackend

  const installed = (info?.installedEnvironments || [])
    .map((entry) => String(entry.backend || ''))
    .filter(isKnownRuntimeBackend)

  // Multiple environments are safe to select only when they all use the same backend.
  const uniqueBackends = [...new Set(installed)]
  if (uniqueBackends.length === 1) return uniqueBackends[0]

  return null
}

/**
 * Return the only ready runtime that should be made active when the pointer is absent.
 *
 * This covers both a fresh packaged install and an overwrite where the existing active
 * pointer was lost.  Selecting is safe only when exactly one usable environment remains;
 * multiple environments require an explicit user choice.
 */
export function runtimeToActivate(info: RuntimeInfo | null | undefined): InstalledRuntime | undefined {
  if (info?.ready) return undefined
  // Never replace an environment that is already recorded as active. A managed runtime
  // may be temporarily unready (for example after a failed package update).
  const activeBackend = String(info?.installedBackend || info?.installState?.backend || '').trim()
  if (activeBackend || info?.installState?.pythonPath) return undefined
  const candidates = (info?.installedEnvironments || []).filter((entry) =>
    isKnownRuntimeBackend(String(entry.backend || ''))
      && Boolean(entry.pythonPath)
      && entry.health !== 'broken',
  )
  return candidates.length === 1 ? candidates[0] : undefined
}

export function runtimeCoreUpdateAvailable(
  env: InstalledRuntime | undefined,
  comparison: RuntimeCoreVersions | null | undefined,
  currentManifestVersion: string | undefined,
) {
  if (!env || env.coreUpdateSupported === false) return false
  const manifestStatus = runtimeManifestStatus(env, currentManifestVersion)
  if (manifestStatus !== 'current' && manifestStatus !== 'older') return false
  const pymssVersion = env.pymssVersion || env.packageVersions?.pymss || ''
  return Boolean(
    pymssVersion
    && comparison?.packages?.pymss?.currentVersion === pymssVersion
    && comparison.packages.pymss.updateAvailable,
  )
}

/**
 * Whether an installed, user-managed environment needs a core synchronisation even when the
 * package versions reported by PyPI are already current. This covers dependency-manifest changes
 * and the graph API used by advanced workflows.
 */
export function runtimeCoreSyncAvailable(
  env: InstalledRuntime | undefined,
  currentManifestVersion: string | undefined,
) {
  if (!env || env.coreUpdateSupported === false) return false
  const manifestStatus = runtimeManifestStatus(env, currentManifestVersion)
  return manifestStatus === 'older'
    || (manifestStatus === 'current' && env.pymssGraphAvailable === false)
}

function parseVersionParts(value: string | null | undefined) {
  const core = String(value || '').trim().match(/^\d+(?:\.\d+)*/)?.[0]
  if (!core) return null
  return core.split('.').map((part) => Number(part))
}

/**
 * Whether the environment's accelerator is usable.
 * The worker reports `acceleratorAvailable` from `torch.cuda.is_available()`, which is always
 * false on macOS, so MLX has to be judged by its package instead (matching the worker's own
 * readiness check in worker_bootstrap.py).
 */
export function runtimeAcceleratorReady(env: InstalledRuntime | undefined, backend: RuntimeBackend | string) {
  if (!env) return false
  if (backend === 'mlx') return Boolean(env.packages?.mlx)
  return Boolean(env.acceleratorAvailable)
}

/**
 * Which backends this machine can run.
 * Prefers what the worker reports (`sys.platform` / `platform.machine()`): WKWebView pins
 * `navigator.platform` to "MacIntel" even on Apple Silicon, so the browser can never identify
 * an arm64 Mac and MLX would stay invisible. navigator is only a pre-detection fallback.
 */
export function detectRuntimePlatform(info: RuntimeInfo | null | undefined) {
  const reported = String(info?.platform || '')
  if (reported) {
    const machine = String(info?.machine || '').toLowerCase()
    const isMac = reported === 'darwin'
    return { isMac, isAppleSilicon: isMac && (machine.includes('arm') || machine.includes('aarch64')) }
  }
  const isMac = /Mac/i.test(navigator.platform)
  return { isMac, isAppleSilicon: isMac && /arm/i.test(navigator.platform) }
}

/**
 * The backend this machine should be running, from GPU vendor plus platform.
 *
 * Returns null when nothing can be recommended — callers must treat that as "no opinion" and
 * still offer every backend. Detection can miss a card, and hiding options on a false negative
 * would leave a user unable to install the backend they actually need.
 */
export function recommendedRuntimeBackend(info: RuntimeInfo | null | undefined): RuntimeBackend | null {
  const { isMac } = detectRuntimePlatform(info)
  if (isMac) return 'mlx'
  const vendors = info?.gpuVendors
  const managed = supportsRuntimeManagement(info)
  // A discrete NVIDIA card wins over an AMD integrated one when both are present.
  if (vendors?.includes('nvidia')) return 'cuda'
  // Likewise a discrete Arc card over the integrated graphics of a Ryzen processor.
  if (managed && info?.xpuGpu === 'discrete') return 'xpu'
  if (vendors?.includes('amd')) return managed ? 'rocm' : 'cpu'
  // Intel graphics older than Arc report the same vendor but lack XPU support.
  if (managed && (info?.xpuGpu === 'integrated' || (info?.torchBackend === 'xpu' && info.acceleratorAvailable === true))) return 'xpu'
  return vendors?.length ? 'cpu' : null
}

export type RuntimeManifestStatus = 'current' | 'older' | 'newer' | 'unknown'

/**
 * Whether an environment was built from the dependency manifest the app ships today.
 *
 * Keeps older and newer environments distinct. An older environment can be synchronized in
 * place; a newer environment usually means the app was downgraded and must not be rewritten with
 * the older app's manifest marker.
 */
export function runtimeManifestStatus(
  env: InstalledRuntime | undefined,
  currentManifestVersion: string | undefined,
): RuntimeManifestStatus {
  const expected = String(currentManifestVersion || '').trim()
  const actual = String(env?.manifestVersion || '').trim()
  const markerPattern = /^[0-9]+(?:\.[0-9]+)*$/
  if (!markerPattern.test(expected) || !markerPattern.test(actual)) return 'unknown'
  if (actual === expected) return 'current'
  const expectedParts = parseVersionParts(expected)
  const actualParts = parseVersionParts(actual)
  if (!expectedParts || !actualParts) return 'unknown'
  const length = Math.max(expectedParts.length, actualParts.length)
  for (let index = 0; index < length; index += 1) {
    const difference = (actualParts[index] || 0) - (expectedParts[index] || 0)
    if (difference !== 0) return difference < 0 ? 'older' : 'newer'
  }
  return 'current'
}

/** Session identities cannot bind a later native activation check to physical hardware. */
export function rocmStableDeviceIds(ids: string[]): string[] {
  return [...new Set(ids.filter(id => typeof id === 'string' && id.length <= 256 && /^(?:hip-pci|pnp):[^\s]+$/.test(id)))].sort()
}

/** Only a confirmed architecture may become an automatic download target. */
export function rocmDeviceTargets(devices: RuntimeHardwareDevice[], selectedIds: string[], manualTargets: string[] = []): string[] {
  const selected = new Set(selectedIds)
  const targets = devices.filter(device => selected.has(device.id) && device.architectureConfidence === 'confirmed')
    .map(device => device.gfx).filter((target): target is string => typeof target === 'string' && /^gfx[0-9a-f]+$/.test(target))
  if (manualTargets.includes('all')) return ['all']
  return [...new Set([...targets, ...manualTargets.filter(target => /^gfx[0-9a-f]+$/.test(target))])].sort()
}

/** Compare the selection with the vendor support record of a profile; neither finding blocks installation. */
export function rocmSupportNotice(profile: RuntimeHardwareProfile | undefined, devices: RuntimeHardwareDevice[], selectedIds: string[], manualTargets: string[] = []): { driver: 'current' | 'outdated' | 'unknown'; unlistedTargets: string[] } {
  if (!profile) return { driver: 'unknown', unlistedTargets: [] }
  const official = profile.officialTargets || []
  const targets = rocmDeviceTargets(devices, selectedIds, manualTargets.filter(target => target !== 'all'))
  const drivers = selectedIds.map(id => profile.deviceDrivers?.[id] || 'unknown')
  return {
    driver: drivers.includes('outdated') ? 'outdated' : drivers.length && drivers.every(status => status === 'current') ? 'current' : 'unknown',
    unlistedTargets: official.length ? targets.filter(target => !official.includes(target)) : [],
  }
}

export function rocmDefaultDeviceIds(devices: RuntimeHardwareDevice[], savedIds: string[]): string[] {
  const amd = devices.filter(device => device.vendor.toLowerCase() === 'amd')
  const saved = amd.filter(device => !device.id.startsWith('session:') && savedIds.includes(device.id)).map(device => device.id)
  if (saved.length) return saved
  const discrete = amd.filter(device => device.isDiscrete === true)
  return (discrete.length ? discrete : amd.length === 1 ? amd : []).map(device => device.id)
}

export function rocmProfileSelectable(profile: RuntimeHardwareProfile): boolean {
  return profile.installationEnabled && ['stable', 'legacy', 'preview'].includes(profile.releaseState)
}

export function rocmPreferredProfileId(profiles: RuntimeHardwareProfile[], defaultId: string | null | undefined, installedId: string | null | undefined, targets: string[], installedTorchVersion?: string | null): string {
  const matches = profiles.filter(profile => installedId ? profile.id === installedId
    : Boolean(installedTorchVersion && profile.torchVersion === installedTorchVersion))
  const installed = matches.length === 1 && rocmProfileSelectable(matches[0]) ? matches[0] : undefined
  if (installed) return installed.id
  const preferred = profiles.find(profile => profile.id === defaultId && rocmProfileSelectable(profile)
    && (!profile.availableTargets.length || targets.every(target => profile.availableTargets.includes(target))))
  if (preferred) return preferred.id
  return profiles.find(profile => profile.releaseState === 'stable' && rocmProfileSelectable(profile)
    && targets.length > 0 && targets.every(target => profile.validatedTargets.includes(target)))?.id || ''
}

export function rocmInstallAction(env: InstalledRuntime | undefined, profile: RuntimeHardwareProfile, targets: string[]): 'install' | 'addTargets' | 'upgrade' | 'useInstalled' {
  if (!env) return 'install'
  if (!env.profileId && env.torchVersion && env.torchVersion === profile.torchVersion) {
    return env.health !== 'broken' && !profile.availableTargets.length ? 'useInstalled' : 'install'
  }
  if (env.profileId !== profile.id || String(env.profileRevision || '') !== String(profile.revision)) return 'upgrade'
  if (env.health === 'broken') return 'install'
  const effectiveTargets = targets.includes('all') ? profile.availableTargets.filter(target => /^gfx[0-9a-f]+$/.test(target)) : targets
  const missing = targets.length > 0 && effectiveTargets.length === 0
    || effectiveTargets.some(target => !(env.installedTargets || []).includes(target))
  return missing ? 'addTargets' : 'useInstalled'
}

export function runtimeInstallPlanMatches(plan: RuntimeInstallPlan, options: RuntimeInstallOptions): boolean {
  if (options.profileId && plan.profileId !== options.profileId) return false
  if (options.action && plan.action !== options.action) return false
  if (options.selectedDeviceIds && JSON.stringify(rocmStableDeviceIds(plan.selectedDeviceIds || []))
    !== JSON.stringify(rocmStableDeviceIds(options.selectedDeviceIds))) return false
  if (options.targets) {
    const actual = [...new Set(plan.requestedTargets || plan.targets || [])].sort()
    const expected = [...new Set(options.targets)].sort()
    if (JSON.stringify(actual) !== JSON.stringify(expected)) return false
  }
  return true
}

export function runtimeInstallOptionsFromPlan(plan: RuntimeInstallPlan): RuntimeInstallOptions {
  return {
    profileId: plan.profileId, targets: plan.requestedTargets || plan.targets, action: plan.action,
    ...(plan.selectedDeviceIds ? { selectedDeviceIds: rocmStableDeviceIds(plan.selectedDeviceIds) } : {}),
    expectedProfileId: plan.expectedProfileId, expectedProfileRevision: plan.expectedProfileRevision,
    expectedBaseFingerprint: plan.expectedBaseFingerprint, expectedTargetFingerprint: plan.expectedTargetFingerprint,
    ...(plan.requiresPreviousReplacement ? { replacePrevious: true } : {}),
  }
}
