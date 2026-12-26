import type { EnvInfo, RuntimeInfo, WorkerEventConnectionStatus } from '../stores/app.ts'
import { acceleratorProbeError, acceleratorSummary, availableAccelerators } from './accelerators.ts'
import { redactDiagnosticText } from './logger.ts'
import type { OptionalPackageStatus } from '../features/runtime-packages/optionalRuntimePackage.ts'
import type { PluginDiagnosticSnapshot } from '../features/diagnostics/pluginDiagnostics.ts'

export type DiagnosticState = 'ok' | 'warn' | 'error' | 'unknown' | 'optional'
export type DiagnosticCheck = {
  key: string
  group: 'runtime' | 'capabilities' | 'connection'
  label: string
  state: DiagnosticState
  value?: string
  detail?: string
  hint?: string
  action: 'runtime' | 'tools' | 'events' | 'plugins'
}

const stateFor = (available: boolean | null | undefined, missing: DiagnosticState = 'error'): DiagnosticState =>
  available === true ? 'ok' : available === false ? missing : 'unknown'

export function isDiagnosticIssueEvent(event: { type?: string; payload?: unknown }): boolean {
  if (/error|failed|warning/i.test(String(event.type))) return true
  if (!event.payload || typeof event.payload !== 'object') return false
  const payload = event.payload as Record<string, unknown>
  if (event.type === 'workflow_execution') {
    return /(?:^|_)failed$/i.test(String(payload.event || ''))
  }
  const record = payload.logRecord && typeof payload.logRecord === 'object' ? payload.logRecord as Record<string, unknown> : payload
  return ['task_log', 'worker_log', 'download_log', 'optional_package_log', 'runtime_install_log', 'runtime_core_update_log', 'external_runtime_log'].includes(String(event.type))
    && ['warn', 'warning', 'error', 'fatal', 'critical'].includes(String(record.level || '').toLowerCase())
}

export function buildDiagnosticChecks(input: {
  env: EnvInfo | null
  runtime: RuntimeInfo | null
  envError?: string | null
  runtimeError?: string
  connection: WorkerEventConnectionStatus
  connectionError?: string
  optionalPackage?: OptionalPackageStatus | null
  optionalError?: string
  pluginDiagnostics?: PluginDiagnosticSnapshot | null
  pluginError?: string
  isMac: boolean
}): DiagnosticCheck[] {
  const { env, runtime } = input
  const packages = runtime?.packages
  const checks: DiagnosticCheck[] = [
    { key: 'python', group: 'runtime', label: 'Python', state: env?.pythonVersion ? 'ok' : 'unknown', value: env?.pythonVersion, detail: env?.platform, action: 'runtime' },
    { key: 'pymss', group: 'runtime', label: 'pymss', state: stateFor(env?.pymssAvailable ?? packages?.pymss), value: env?.pymssVersion || runtime?.pymssVersion || undefined, detail: env?.pymssError, hint: 'debug.hintCore', action: 'runtime' },
    { key: 'torch', group: 'runtime', label: 'PyTorch', state: stateFor(env?.torchAvailable ?? packages?.torch), value: env?.torchVersion || runtime?.torchVersion || undefined, detail: env?.torchError, hint: 'debug.hintCore', action: 'runtime' },
    { key: 'graph', group: 'capabilities', label: 'debug.checkGraph', state: stateFor(runtime?.pymssGraphAvailable, 'warn'), hint: 'debug.hintGraph', action: 'runtime' },
    { key: 'customModels', group: 'capabilities', label: 'debug.checkCustomModels', state: stateFor(env?.customModelsSupported, 'warn'), hint: 'debug.hintCustomModels', action: 'runtime' },
    { key: 'av', group: 'capabilities', label: 'PyAV', state: stateFor(env?.avAvailable ?? packages?.av, 'warn'), hint: 'debug.hintAv', action: 'runtime' },
    { key: 'librosa', group: 'capabilities', label: 'librosa', state: stateFor(env?.librosaAvailable ?? packages?.librosa, 'warn'), hint: 'debug.hintLibrosa', action: 'runtime' },
    { key: 'audioread', group: 'capabilities', label: 'audioread', state: stateFor(packages?.audioread, 'warn'), hint: 'debug.hintAudioread', action: 'runtime' },
  ]

  const probeError = input.runtimeError || runtime?.liveProbeError?.message || input.envError
  checks.unshift({
    key: 'runtime', group: 'runtime', label: 'debug.checkRuntime',
    state: probeError ? 'error' : stateFor(runtime?.ready),
    value: runtime?.installedBackend || runtime?.torchBackend || undefined,
    detail: probeError || undefined, hint: 'debug.hintRuntime', action: 'runtime',
  })

  const acceleratorError = env?.cudaAvailableError || env?.cudaDeviceCountError || env?.cudaDeviceNamesError || acceleratorProbeError(env)
  const backend = env?.torchBackend || runtime?.torchBackend
  const hasDeviceProbe = Array.isArray(env?.accelerators)
  const usable = availableAccelerators(env)
  const accelerated = hasDeviceProbe ? usable.length > 0 : runtime?.acceleratorAvailable
  const acceleratorKnown = hasDeviceProbe || typeof runtime?.acceleratorAvailable === 'boolean' || backend === 'cpu'
  const acceleratorValue = !accelerated
    ? (acceleratorKnown ? 'CPU' : undefined)
    : usable[0] ? acceleratorSummary(usable[0]) : String(backend || 'CUDA').toUpperCase()
  checks.push({
    key: 'accelerator', group: 'runtime', label: 'debug.checkAccelerator',
    state: acceleratorError ? 'warn' : accelerated ? 'ok' : !acceleratorKnown ? 'unknown' : backend === 'cpu' ? 'ok' : 'warn',
    value: acceleratorValue,
    detail: acceleratorError || undefined, hint: 'debug.hintAccelerator', action: 'runtime',
  })

  const optional = input.optionalPackage
  checks.push({
    key: 'funasr', group: 'capabilities', label: optional?.requirement?.startsWith('funasr-mlx') ? 'FunASR MLX' : 'FunASR',
    state: input.optionalError ? 'unknown' : optional?.installed ? 'ok' : optional?.present || optional?.issue ? 'warn' : optional ? 'optional' : 'unknown',
    value: optional?.version || undefined, detail: input.optionalError || undefined,
    hint: 'debug.hintFunasr', action: 'tools',
  })

  const plugins = input.pluginDiagnostics
  if ('pluginDiagnostics' in input || input.pluginError) {
    const enabled = plugins?.plugins.filter(plugin => plugin.enabled) || []
    const failures = enabled.filter(plugin => plugin.loaded === false || plugin.error)
    checks.push(
      { key: 'pluginRuntime', group: 'capabilities', label: 'debugPlugins.checkApis',
        state: input.pluginError ? 'unknown' : plugins ? plugins.runtime.managementSupported && plugins.runtime.pluginApisSupported ? 'ok' : 'warn' : 'unknown',
        value: plugins?.runtime.pymssVersion || undefined, detail: input.pluginError || plugins?.runtime.apiError || undefined,
        hint: 'debugPlugins.hintApis', action: 'plugins' },
      { key: 'pluginBinding', group: 'runtime', label: 'debugPlugins.checkBinding',
        state: plugins?.runtime.bindingError ? 'error' : stateFor(plugins?.runtime.interpreterMatches),
        value: plugins?.runtime.pythonPath, detail: plugins?.runtime.bindingError || undefined,
        hint: 'debugPlugins.hintBinding', action: 'plugins' },
      { key: 'pluginLoading', group: 'capabilities', label: 'debugPlugins.checkLoading',
        state: !plugins ? 'unknown' : plugins.verification.error || failures.length ? 'warn'
          : !enabled.length ? 'optional' : !plugins.verification.performed ? 'unknown'
            : enabled.every(plugin => plugin.loaded === true) ? 'ok' : 'unknown',
        value: plugins ? String(enabled.length) : undefined,
        detail: plugins?.verification.error || failures.map(plugin => `${plugin.name}: ${plugin.error || ''}`).join('\n') || undefined,
        hint: 'debugPlugins.hintLoading', action: 'plugins' },
    )
  }

  checks.push({
    key: 'connection', group: 'connection', label: 'debug.checkConnection',
    state: input.connection === 'connected' ? 'ok' : input.connection === 'error' ? 'error' : 'unknown',
    detail: input.connectionError || undefined, hint: 'debug.hintConnection', action: 'events',
  })
  return checks
}

export function formatDiagnosticSummaryLine(check: DiagnosticCheck, label: string, state: string): string {
  const value = check.key === 'pluginBinding' ? check.value?.split(/[\\/]/).pop() : check.value
  const detail = check.state !== 'ok' && check.detail ? `\n  ${check.detail.replace(/\n/g, '\n  ')}` : ''
  const line = `${label}: ${state}${value ? ` · ${value}` : ''}${detail}`
  // A space can be part of a username. Only split off a recognizable trailing error.
  const home = /(?:[a-z]:[\\/]+Users[\\/]+|\/(?:home|Users)\/)[^\\/\r\n]+?(?=[\\/]|['"](?=[\s.,:;)\]}]|$)|(?:[ \t]+(?:failed|not found|permission denied)[.!]?)?\r?$)/gim
  return redactDiagnosticText(line).replace(home, '~')
}

export function summarizeDiagnosticChecks(checks: readonly DiagnosticCheck[]) {
  const counts = { ok: 0, warn: 0, error: 0, unknown: 0, optional: 0 }
  for (const check of checks) counts[check.state] += 1
  const state: DiagnosticState = counts.error ? 'error' : counts.warn ? 'warn' : counts.unknown || !checks.length ? 'unknown' : 'ok'
  return { ...counts, state }
}
