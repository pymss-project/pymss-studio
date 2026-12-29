import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { createPinia, setActivePinia } from 'pinia'
import { compile, computed, effectScope, nextTick, ref, watch } from 'vue'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'
import { Window } from 'happy-dom'

const browser = new Window()
globalThis.window = browser
globalThis.document = browser.document
const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
// Runtime mutation cases use Windows regardless of the machine running the tests.
Object.defineProperty(browser.navigator, 'platform', { configurable: true, value: 'Win32' })
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: browser.navigator })

const vite = await createServer({
  configFile: false,
  server: { watch: null, middlewareMode: true, hmr: false },
  appType: 'custom',
  optimizeDeps: { noDiscovery: true },
  resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
  plugins: [{
    name: 'stub-worker-events-and-model-refresh',
    enforce: 'pre',
    transform(_code, id) {
      const normalized = id.replaceAll('\\', '/')
      if (normalized.endsWith('/src/stores/model.ts')) {
        return `
          let loadModels = async () => undefined
          export function __setLoadModelsForTest(next) { loadModels = next }
          let modelDirectoryBusy = false
          export function __setModelDirectoryBusyForTest(value) { modelDirectoryBusy = value }
          export function useModelStore() { return { modelDirectoryBusy, loadModels, loadModelStorageSummary: async () => undefined } }
        `
      }
      if (!normalized.endsWith('/src/utils/events.ts')) return null
      return `
        let register = async () => undefined
        export function __setRegisterWorkerEventsForTest(next) { register = next }
        export function registerWorkerEvents() { return register() }
      `
    },
  }],
})
after(async () => {
  try {
    await vite.close()
  } finally {
    if (navigatorDescriptor) Object.defineProperty(globalThis, 'navigator', navigatorDescriptor)
    else delete globalThis.navigator
  }
})

const { useAppStore } = await vite.ssrLoadModule('/src/stores/app.ts')
const { useUpdateAvailability } = await vite.ssrLoadModule('/src/composables/useUpdateAvailability.ts')
const { buildDiagnosticChecks } = await vite.ssrLoadModule('/src/utils/diagnostics.ts')
const { useSettingsStore } = await vite.ssrLoadModule('/src/stores/settings.ts')
const { __setRegisterWorkerEventsForTest } = await vite.ssrLoadModule('/src/utils/events.ts')
const { __setLoadModelsForTest, __setModelDirectoryBusyForTest } = await vite.ssrLoadModule('/src/stores/model.ts')
const { runtimeGpuStatus, runtimeGpuReportForEnvironment } = await vite.ssrLoadModule('/src/utils/runtime.ts')

function installTauriInvoke(invoke) {
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { __TAURI_INTERNALS__: { invoke, metadata: { currentWindow: { label: 'main' } } } },
  })
}

function appStore(invoke) {
  __setRegisterWorkerEventsForTest(async () => undefined)
  installTauriInvoke(invoke)
  setActivePinia(createPinia())
  return useAppStore()
}

const pause = () => new Promise(resolve => setTimeout(resolve, 1))

test('core operation errors stay with the active environment until its backend or interpreter changes', async () => {
  let info = { installedBackend: 'cuda', installState: { pythonPath: 'D:/CUDA/python.exe' } }
  const app = appStore(async () => info)
  await app.checkRuntimeInfo()
  for (const next of [
    { installedBackend: 'cuda', installState: { pythonPath: 'D:/other/python.exe' } },
    { installedBackend: 'external', installState: { pythonPath: 'D:/other/python.exe' } },
  ]) {
    app.runtimeCoreUpdateStatus = 'error'
    app.runtimeCoreUpdateError = { code: 'RUNTIME_CORE_UPDATE_FAILED', message: 'failed' }
    app.runtimeCoreUpdateMessage = 'failed'
    app.runtimeCoreUpdateStage = 'verify'
    info = { ...info, installState: { pythonPath: info.installState.pythonPath.toLowerCase() } }
    await app.checkRuntimeInfo()
    assert.equal(app.runtimeCoreUpdateStatus, 'error')
    info = next
    await app.checkRuntimeInfo()
    assert.equal(app.runtimeCoreUpdateStatus, 'idle')
    assert.equal(app.runtimeCoreUpdateError, null)
    assert.equal(app.runtimeCoreUpdateMessage, '')
    assert.equal(app.runtimeCoreUpdateStage, '')
  }
  app.runtimeCoreUpdateStatus = 'updating'
  info = { installedBackend: 'cpu', installState: { pythonPath: 'D:/cpu/python.exe' } }
  await app.checkRuntimeInfo()
  assert.equal(app.runtimeCoreUpdateStatus, 'updating')
})

test('Settings Promise.all serializes runtime info and size probes in the actual store', async () => {
  let active = 0
  let maxActive = 0
  const calls = []
  const app = appStore(async command => {
    active += 1
    maxActive = Math.max(maxActive, active)
    calls.push(command)
    await pause()
    active -= 1
    return command === 'runtime_info'
      ? { manifestVersion: 'info', ready: true }
      : { sizes: { cpu: 42 }, incompleteBackends: [] }
  })

  await Promise.all([app.checkRuntimeInfo(), app.loadRuntimeEnvSizes()])

  assert.equal(maxActive, 1)
  assert.deepEqual(calls, ['runtime_info', 'runtime_env_sizes'])
  assert.equal(app.runtimeInfo?.manifestVersion, 'info')
  assert.deepEqual(app.runtimeEnvSizes, { cpu: 42 })
})

test('a later runtime-info failure does not suppress the earlier successful store snapshot', async () => {
  let calls = 0
  const app = appStore(async command => {
    assert.equal(command, 'runtime_info')
    calls += 1
    if (calls === 1) return { manifestVersion: 'successful-snapshot', ready: true }
    throw new Error('worker error: malformed runtime state')
  })

  const first = app.checkRuntimeInfo()
  const second = app.checkRuntimeInfo()
  assert.equal((await first).manifestVersion, 'successful-snapshot')
  await assert.rejects(second, /malformed runtime state/)
  assert.equal(app.runtimeInfo?.manifestVersion, 'successful-snapshot')
})

test('each checkRuntimeInfo call starts a fresh worker probe', async () => {
  let calls = 0
  const app = appStore(async command => {
    assert.equal(command, 'runtime_info')
    calls += 1
    return { manifestVersion: `snapshot-${calls}`, ready: true }
  })

  const [first, second] = await Promise.all([app.checkRuntimeInfo(), app.checkRuntimeInfo()])

  assert.equal(calls, 2)
  assert.equal(first.manifestVersion, 'snapshot-1')
  assert.equal(second.manifestVersion, 'snapshot-2')
  assert.equal(app.runtimeInfo?.manifestVersion, 'snapshot-2')
})

test('runtime page visits reuse startup queries and recent snapshots without another env probe', async () => {
  const info = deferred()
  const calls = []
  const app = appStore(async command => {
    calls.push(command)
    if (command === 'runtime_info') return info.promise
    if (command === 'runtime_env_sizes') return { sizes: { cuda: 123 }, incompleteBackends: [] }
    if (command === 'runtime_core_versions') return { packages: {} }
    throw new Error(`unexpected ${command}`)
  })
  const startup = app.checkRuntimeInfo()
  const visit = app.ensureRuntimeInfo()
  assert.equal(app.runtimeInfoLoading, true)
  info.resolve({ ready: true, installedBackend: 'cuda' })
  await Promise.all([startup, visit])
  await Promise.all([app.ensureRuntimeEnvSizes(), app.ensureRuntimeCoreVersions()])
  await Promise.all([app.ensureRuntimeInfo(), app.ensureRuntimeEnvSizes(), app.ensureRuntimeCoreVersions()])
  assert.deepEqual(calls.toSorted(), ['runtime_core_versions', 'runtime_env_sizes', 'runtime_info'])
  assert.equal(app.runtimeInfoLoading, false)
})

test('environment information becomes ready before a slow disk scan', async () => {
  const scan = deferred()
  const app = appStore(async command => {
    if (command === 'runtime_info') return { ready: true }
    if (command === 'runtime_env_sizes') return scan.promise
    throw new Error(`unexpected ${command}`)
  })
  const info = app.ensureRuntimeInfo()
  const sizes = app.ensureRuntimeEnvSizes()
  await info
  assert.equal(app.runtimeInfo.ready, true)
  assert.equal(app.runtimeInfoLoading, false)
  assert.equal(app.runtimeEnvSizesLoading, true)
  scan.resolve({ sizes: { cpu: 42 } })
  await sizes
  assert.equal(app.runtimeEnvSizesLoading, false)
})

test('a failed size refresh preserves the display but retries on the next visit', async () => {
  let scans = 0
  const app = appStore(async command => {
    assert.equal(command, 'runtime_env_sizes')
    if (++scans === 2) throw new Error('scan failed')
    return { sizes: { cpu: scans } }
  })
  await app.ensureRuntimeEnvSizes()
  assert.deepEqual(await app.loadRuntimeEnvSizes(), { cpu: 1 })
  assert.equal(app.runtimeEnvSizesError, 'scan failed')
  assert.deepEqual(await app.ensureRuntimeEnvSizes(), { cpu: 3 })
  assert.equal(app.runtimeEnvSizesError, '')
})

test('deleting an environment invalidates cached disk sizes and runtime snapshots', async () => {
  const calls = []
  let deleted = false
  const app = appStore(async command => {
    calls.push(command)
    if (command === 'runtime_info') return { installedEnvironments: deleted ? [] : [{ backend: 'cpu' }] }
    if (command === 'runtime_env_sizes') return { sizes: deleted ? {} : { cpu: 42 } }
    if (command === 'delete_runtime') { deleted = true; return true }
    throw new Error(`unexpected ${command}`)
  })
  await app.ensureRuntimeInfo()
  await app.ensureRuntimeEnvSizes()
  await app.deleteRuntime('cpu')
  await app.ensureRuntimeInfo()
  await app.ensureRuntimeEnvSizes()
  assert.deepEqual(calls, ['runtime_info', 'runtime_env_sizes', 'delete_runtime', 'runtime_info', 'runtime_env_sizes'])
  assert.deepEqual(app.runtimeEnvSizes, {})
})

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

async function within(promise, label) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timed out`)), 2000) }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

const accelerator = (backend, devices = [], extra = {}) => ({ backend, vendor: backend, available: true, devices, ...extra })
const MPS = accelerator('mps')
const MLX = accelerator('mlx')

test('runtime changes reconcile incompatible device preferences and retain compatible choices', () => {
  setActivePinia(createPinia())
  const settings = useSettingsStore()
  const cpu = { torchAvailable: true, torchBackend: 'cpu', accelerators: [] }
  settings.defaultDevice = 'cuda:1'
  assert.deepEqual(settings.getRuntimeDeviceConfig(cpu), { device: 'auto', deviceIds: [0] })
  settings.reconcileRuntimeDevice(cpu)
  assert.equal(settings.defaultDevice, 'auto')
  settings.defaultDevice = 'cpu'
  settings.reconcileRuntimeDevice(cpu)
  assert.equal(settings.defaultDevice, 'cpu')
  settings.defaultDevice = 'cuda:1'
  settings.reconcileRuntimeDevice({ torchAvailable: true, torchBackend: 'rocm', accelerators: [accelerator('rocm', [{ id: 0 }, { id: 1 }])] })
  assert.deepEqual(settings.getRuntimeDeviceConfig(), { device: 'cuda', deviceIds: [1] })
  settings.reconcileRuntimeDevice({ torchAvailable: false, torchBackend: 'missing' })
  assert.equal(settings.defaultDevice, 'cuda:1')
  // A CUDA build whose GPU is momentarily unusable keeps the saved card.
  settings.reconcileRuntimeDevice({ torchAvailable: true, torchBackend: 'cuda', accelerators: [accelerator('cuda', [], { available: false })] })
  assert.equal(settings.defaultDevice, 'cuda:1')
  settings.defaultDevice = 'mps'
  settings.reconcileRuntimeDevice({ ...cpu, mpsAvailable: true, accelerators: [MPS] })
  assert.equal(settings.defaultDevice, 'mps')
  settings.reconcileRuntimeDevice(cpu)
  assert.equal(settings.defaultDevice, 'auto')
  settings.defaultDevice = 'mlx'
  settings.reconcileRuntimeDevice({ ...cpu, mlxAvailable: true, accelerators: [MLX] })
  assert.equal(settings.defaultDevice, 'mlx')
  settings.reconcileRuntimeDevice(cpu)
  assert.equal(settings.defaultDevice, 'auto')
  settings.$dispose()
})

test('vendor accelerators are offered per device and sent with their pymss device kind', () => {
  setActivePinia(createPinia())
  const settings = useSettingsStore()
  const env = {
    torchAvailable: true, torchBackend: 'cpu',
    accelerators: [
      accelerator('npu', [{ id: 0, name: 'Ascend910B', totalMemoryBytes: 64 * 1024 ** 3 }, { id: 1 }], { vendor: 'ascend' }),
      { backend: 'musa', vendor: 'moore', available: false, devices: [], error: 'ImportError: libmusa.so' },
    ],
  }
  const options = settings.deviceOptions(env)
  assert.deepEqual(options.slice(2).map(option => [option.value, option.label]), [
    ['npu:0', 'Ascend NPU 0: Ascend910B · 64.0 GB'],
    ['npu:1', 'Ascend NPU 1'],
  ])
  settings.defaultDevice = 'npu:1'
  settings.reconcileRuntimeDevice(env)
  assert.deepEqual(settings.getRuntimeDeviceConfig(env), { device: 'npu', deviceIds: [1] })
  // A domestic GPU behind torch's CUDA API keeps the cuda device and is named after its vendor.
  const hygon = { torchAvailable: true, torchBackend: 'cuda', accelerators: [accelerator('cuda', [{ id: 0, name: 'K100' }], { vendor: 'hygon' })] }
  assert.equal(settings.deviceOptions(hygon)[2].label, 'Hygon DCU 0: K100')
  settings.reconcileRuntimeDevice(hygon)
  assert.equal(settings.defaultDevice, 'auto')
  settings.$dispose()
})

test('a macOS MPS runtime offers MLX only when the MLX package is available', () => {
  setActivePinia(createPinia())
  const settings = useSettingsStore()
  const env = { torchAvailable: true, torchBackend: 'cpu', mpsAvailable: true, mlxAvailable: false, accelerators: [MPS] }
  assert.equal(settings.deviceOptions(env).some(option => option.value === 'mlx'), false)
  assert.equal(settings.deviceOptions(env).some(option => option.value === 'mps'), true)
  settings.defaultDevice = 'mlx'
  assert.deepEqual(settings.getRuntimeDeviceConfig(env), { device: 'auto', deviceIds: [0] })
  settings.reconcileRuntimeDevice(env)
  assert.equal(settings.defaultDevice, 'auto')
  const mlx = { ...env, mlxAvailable: true, accelerators: [MLX, MPS] }
  assert.equal(settings.deviceOptions(mlx).some(option => option.value === 'mlx'), true)
  settings.defaultDevice = 'mlx'
  assert.deepEqual(settings.getRuntimeDeviceConfig(mlx), { device: 'mlx', deviceIds: [0] })
  settings.$dispose()
})

test('the macOS MLX runtime still supports selecting CPU as an inference device', () => {
  setActivePinia(createPinia())
  const settings = useSettingsStore()
  const env = { torchAvailable: true, torchBackend: 'cpu', mpsAvailable: true, mlxAvailable: true, accelerators: [MLX, MPS] }
  const devices = settings.deviceOptions(env).map(option => option.value)
  assert.ok(devices.includes('cpu'))
  assert.ok(devices.includes('mlx'))
  settings.defaultDevice = 'cpu'
  settings.reconcileRuntimeDevice(env)
  assert.equal(settings.defaultDevice, 'cpu')
  assert.deepEqual(settings.getRuntimeDeviceConfig(env), { device: 'cpu', deviceIds: [0] })
  settings.defaultDevice = 'mlx'
  assert.deepEqual(settings.getRuntimeDeviceConfig(env), { device: 'mlx', deviceIds: [0] })
  settings.$dispose()
})

test('Windows discovery lists candidates without probing or activating them', async () => {
  const calls = []
  const candidates = [{ pythonPath: 'D:/Local Env/Scripts/python.exe', kind: 'venv', name: 'Local Env', version: '3.12', hasTorch: false }]
  const app = appStore(async command => {
    calls.push(command)
    return { candidates }
  })
  app.runtimeInfo = { platform: 'win32', installedBackend: 'cpu' }
  assert.deepEqual(await app.discoverExternalRuntimes(), candidates)
  assert.equal(app.runtimeInfo.installedBackend, 'cpu')
  app.runtimeInfo = { platform: 'linux' }
  assert.deepEqual(await app.discoverExternalRuntimes(), [])
  assert.deepEqual(calls, ['discover_external_runtimes'])
  app.$dispose()
})

test('registered environments are available on Windows and Linux without debug overrides', () => {
  const app = appStore(async command => { throw new Error(`unexpected ${command}`) })
  const settings = useSettingsStore()
  for (const platform of ['win32', 'windows', 'linux', 'darwin']) {
    app.runtimeInfo = { platform }
    assert.equal(app.externalRuntimeSupported, platform !== 'darwin', platform)
    assert.equal(app.runtimeIsWindows, ['win32', 'windows'].includes(platform), platform)
    assert.equal(settings.developerMode, false)
  }
  settings.developerMode = true
  assert.equal(app.externalRuntimeSupported, true)
  app.$dispose()
  settings.$dispose()
})

for (const platform of ['darwin']) {
  test(`${platform} rejects environment management before IPC and preserves read-only probes`, async () => {
    const commands = []
    const app = appStore(async command => {
      commands.push(command)
      if (command === 'runtime_info') return { platform, ready: true }
      if (command === 'get_env_info') return { platform, pymssAvailable: true, torchAvailable: true }
      if (command === 'runtime_env_sizes') return { sizes: { mlx: 42 }, incompleteBackends: [] }
      throw new Error(`unexpected ${command}`)
    })
    await app.checkRuntimeInfo()
    assert.equal(app.runtimeManagementSupported, false)
    assert.equal(app.runtimeCoreUpdateSupported, true)
    for (const mutate of [
      () => app.installRuntime('cpu'),
      () => app.activateRuntime('cpu'),
      () => app.deleteRuntime('cpu'),
      () => app.updateDebugRuntime('debug_runtime_write_file', { path: '/runtime/active-runtime.json', content: '{}' }),
      () => app.updateDebugRuntime('debug_runtime_restore_file', { path: '/runtime/active-runtime.json' }),
      () => app.updateDebugRuntime('debug_runtime_override_active', { backend: 'cpu', pythonPath: '/runtime/cpu/bin/python' }),
    ]) {
      await assert.rejects(mutate(), /only available on Windows/)
    }
    assert.equal(app.runtimeInstallStatus, 'idle')
    assert.equal(app.runtimeCoreUpdateStatus, 'idle')
    await app.checkEnv()
    await app.loadRuntimeEnvSizes()
    assert.deepEqual(commands, ['runtime_info', 'get_env_info', 'runtime_env_sizes'])
    app.$dispose()
  })

}

test('Linux dispatches runtime installation through the existing task queue', async () => {
  const calls = []
  let installationPayload
  const app = appStore(async (command, args) => {
    calls.push(command)
    if (command === 'runtime_info') return { platform: 'linux', ready: false }
    if (command === 'start_runtime_install') {
      installationPayload = args.payload
      return true
    }
    throw new Error(`unexpected ${command}`)
  })
  await app.checkRuntimeInfo()
  assert.equal(app.runtimeManagementSupported, true)
  useSettingsStore().downloadSource = 'huggingface'
  assert.equal(app.runtimeDebugSupported, false)
  await assert.rejects(() => app.updateDebugRuntime('debug_runtime_write_file', { path: '/runtime/active-runtime.json', content: '{}' }), /only available on Windows/)
  const taskId = await within(app.installRuntime('rocm'), 'Linux runtime installation ACK')
  assert.ok(calls.includes('start_runtime_install'))
  assert.equal(installationPayload.source, 'huggingface')
  assert.equal(app.runtimeInstallBackend, 'rocm')
  assert.equal(app.runtimeInstallStatus, 'installing')
  app.handleRuntimeEvent({ type: 'task_cancelled', taskId })
  app.$dispose()
})

for (const platform of ['darwin', 'linux']) {
  test(`${platform} updates the active core and refreshes its versions after success`, async () => {
    const calls = []
    const refreshed = deferred()
    let infoCalls = 0
    const app = appStore(async command => {
      calls.push(command)
      if (command === 'runtime_info') {
        if (++infoCalls === 2) refreshed.resolve()
        return { platform, ready: true }
      }
      if (command === 'start_runtime_core_update') return true
      if (command === 'runtime_core_versions') return { packages: { pymss: { latestVersion: '2.2.0' } } }
      if (command === 'get_env_info') return { platform }
      throw new Error(`unexpected ${command}`)
    })
    await app.checkRuntimeInfo()
    const taskId = await within(app.updateRuntimeCore('cpu'), 'cross-platform core update ACK')
    assert.ok(calls.includes('start_runtime_core_update'))
    app.handleRuntimeEvent({ type: 'runtime_core_update_finished', taskId, payload: {} })
    await within(refreshed.promise, 'runtime refresh after core update')
    await app.ensureRuntimeCoreVersions()
    assert.equal(app.runtimeCoreVersions.packages.pymss.latestVersion, '2.2.0')
    assert.equal(app.runtimeManagementSupported, platform === 'linux')
    app.$dispose()
  })
}

test('prepared runtime installation preserves the active environment until its refresh completes', async () => {
  const refresh = deferred()
  const active = { ready: true, installedBackend: 'cpu', installState: { backend: 'cpu' }, logPath: 'cpu.log' }
  const app = appStore(async command => {
    if (command === 'start_runtime_install') return true
    if (command === 'runtime_info') return refresh.promise
    if (command === 'get_env_info') return { torchAvailable: true, torchBackend: 'cpu' }
    if (command === 'runtime_core_versions') return {}
    throw new Error(`unexpected ${command}`)
  })
  app.runtimeInfo = active
  const taskId = await within(app.installRuntime('rocm'), 'prepared install dispatch')
  app.handleRuntimeEvent({ type: 'runtime_install_finished', taskId, payload: {
    activated: false, state: { backend: 'rocm' }, logPath: 'rocm.log',
  } })
  assert.equal(app.runtimeInstallStatus, 'success')
  assert.equal(app.runtimeInfo.installedBackend, 'cpu')
  assert.equal(app.runtimeInfo.installState.backend, 'cpu')
  assert.equal(app.runtimeInfo.logPath, 'cpu.log')
  refresh.resolve(active)
  await within(app.checkRuntimeInfo(), 'prepared install active refresh')
  await within(app.checkEnv(), 'prepared install environment refresh')
  app.$dispose()
})

for (const action of [
  {
    label: 'runtime installation', command: 'start_runtime_install', finished: 'runtime_install_finished',
    failed: 'runtime_install_failed', start: app => app.installRuntime('cuda'),
  },
  {
    label: 'runtime core repair', command: 'start_runtime_core_update', finished: 'runtime_core_update_finished',
    failed: 'error', start: app => app.updateRuntimeCore('cuda', 'auto', '', { repairDependencies: true }),
  },
]) {
  test(`${action.label} ignores old environment replies and preserves the selected GPU`, async () => {
    let requestId
    const persisted = deferred()
    const cuda = { torchAvailable: true, torchBackend: 'cuda', cudaAvailable: true, cudaDeviceCount: 2 }
    const app = appStore(async (command, args) => {
      if (command === 'start_env_check') { requestId = args.requestId; return { started: true } }
      if (command === action.command) return true
      if (command === 'get_env_info') return cuda
      if (command === 'runtime_info') return { ready: true, installedBackend: 'cuda' }
      if (command === 'runtime_core_versions') return {}
      if (command === 'save_app_store') { persisted.resolve(args.data); return }
      throw new Error(`unexpected ${command}`)
    })
    const settings = useSettingsStore()
    settings.initialized = true
    settings.defaultDevice = 'cuda:1'
    const stop = watch(() => app.envInfo, env => {
      if (env?.torchAvailable) settings.reconcileRuntimeDevice(env)
    })
    let taskId
    try {
      await app.checkEnvInBackground()
      taskId = await within(action.start(app), `${action.label} ACK`)
      app.handleWorkerEvent({ type: 'env_info', requestId, payload: { torchAvailable: true, torchBackend: 'cpu' } })
      app.handleWorkerEvent({ type: 'error', requestId, payload: { code: 'ENV_CHECK_FAILED', message: 'obsolete probe' } })
      await nextTick()
      assert.equal(app.envInfo, null)
      assert.equal(app.envLoading, true)
      assert.equal(app.lastError, null)
      assert.equal(settings.defaultDevice, 'cuda:1')

      app.handleRuntimeEvent({ type: action.finished, taskId, payload: { state: { backend: 'cuda' } } })
      await within(app.checkEnv(), 'environment after background mutation')
      await nextTick()
      assert.equal(settings.defaultDevice, 'cuda:1')
      assert.deepEqual(settings.getRuntimeDeviceConfig(app.envInfo), { device: 'cuda', deviceIds: [1] })
      assert.equal(app.envInfo.torchBackend, 'cuda')
      assert.equal(app.envLoading, false)
      assert.equal((await within(persisted.promise, 'saved GPU preference')).defaultDevice, 'cuda:1')
    } finally {
      if (taskId) app.handleRuntimeEvent({ type: 'task_cancelled', taskId })
      stop()
      await within(persisted.promise, 'pending settings persistence')
      settings.$dispose()
      app.$dispose()
    }
  })

  test(`${action.label} start failures release the queue and invalidated probe state`, async () => {
    let requestId
    const failure = new Error('Runtime mutation could not start')
    const app = appStore(async (command, args) => {
      if (command === 'start_env_check') { requestId = args.requestId; return { started: true } }
      if (command === action.command) throw failure
      if (command === 'get_env_info') return { torchBackend: 'cuda' }
      throw new Error(`unexpected ${command}`)
    })
    await app.checkEnvInBackground()
    await assert.rejects(action.start(app), error => error === failure)
    assert.equal(app.envLoading, false)
    app.handleWorkerEvent({ type: 'env_info', requestId, payload: { torchBackend: 'cpu' } })
    assert.equal(app.envInfo, null)
    await within(app.checkEnv(), 'environment after failed background dispatch')
    assert.equal(app.envInfo.torchBackend, 'cuda')
  })

  for (const terminal of [action.failed, 'task_cancelled']) {
    test(`${action.label} ${terminal} restores loading state and permits a fresh probe`, async () => {
      let requestId
      const refreshed = deferred()
      const app = appStore(async (command, args) => {
        if (command === 'start_env_check') { requestId = args.requestId; return { started: true } }
        if (command === action.command) return true
        if (command === 'runtime_info') return { ready: true }
        if (command === 'get_env_info') return refreshed.promise
        throw new Error(`unexpected ${command}`)
      })
      await app.checkEnvInBackground()
      const taskId = await within(action.start(app), `${action.label} ACK`)
      app.handleRuntimeEvent({ type: terminal, taskId, payload: { message: 'Runtime mutation stopped' } })
      await within(app.checkRuntimeInfo(), 'queue after terminal event')
      assert.equal(app.envLoading, false)

      const probe = app.checkEnv()
      app.handleWorkerEvent({ type: 'env_info', requestId, payload: { torchBackend: 'cpu' } })
      assert.equal(app.envInfo, null)
      assert.equal(app.envLoading, true)
      refreshed.resolve({ torchBackend: 'cuda' })
      await within(probe, 'new probe after terminal event')
      assert.equal(app.envInfo.torchBackend, 'cuda')
      assert.equal(app.envLoading, false)
    })
  }

  test(`${action.label} cleanup preserves the loading state of a newer queued probe`, async () => {
    let requestId
    const probing = deferred()
    const refreshed = deferred()
    const app = appStore(async (command, args) => {
      if (command === 'start_env_check') { requestId = args.requestId; return { started: true } }
      if (command === action.command) return true
      if (command === 'get_env_info') { probing.resolve(); return refreshed.promise }
      throw new Error(`unexpected ${command}`)
    })
    await app.checkEnvInBackground()
    const taskId = await within(action.start(app), `${action.label} ACK`)
    const probe = app.checkEnv()
    app.handleRuntimeEvent({ type: 'task_cancelled', taskId })
    await within(probing.promise, 'probe after mutation cleanup')
    assert.equal(app.envLoading, true)
    app.handleWorkerEvent({ type: 'env_info', requestId, payload: { torchBackend: 'cpu' } })
    assert.equal(app.envInfo, null)
    refreshed.resolve({ torchBackend: 'cuda' })
    await within(probe, 'queued environment probe')
    assert.equal(app.envInfo.torchBackend, 'cuda')
    assert.equal(app.envLoading, false)
  })
}

test('cancellation before dispatch preserves an existing background environment probe', async () => {
  let requestId
  const registered = deferred()
  const calls = []
  const app = appStore(async (command, args) => {
    calls.push(command)
    if (command === 'start_env_check') { requestId = args.requestId; return { started: true } }
    throw new Error(`unexpected ${command}`)
  })
  await app.checkEnvInBackground()
  __setRegisterWorkerEventsForTest(() => registered.promise)
  const start = app.installRuntime('cuda')
  await Promise.resolve()
  assert.equal(await app.cancelRuntimeInstall(), true)
  registered.resolve()
  await within(start, 'cancelled dispatch')
  assert.equal(app.envLoading, true)
  app.handleWorkerEvent({ type: 'env_info', requestId, payload: { torchBackend: 'cpu' } })
  assert.equal(app.envInfo.torchBackend, 'cpu')
  assert.equal(app.envLoading, false)
  assert.deepEqual(calls, ['start_env_check'])
})

test('a late background probe cannot change device preferences after runtime activation', async () => {
  let backgroundId
  const persisted = deferred()
  const cpu = { torchAvailable: true, torchBackend: 'cpu' }
  const cuda = { torchAvailable: true, torchBackend: 'cuda', cudaAvailable: true }
  const app = appStore(async (command, args) => {
    if (command === 'start_env_check') {
      backgroundId = args?.requestId
      return { started: true }
    }
    if (command === 'activate_runtime') return true
    if (command === 'get_env_info') return cuda
    if (command === 'runtime_info') return { ready: true, installedBackend: 'cuda' }
    if (command === 'save_app_store') {
      persisted.resolve(args.data)
      return
    }
    throw new Error(`unexpected ${command}`)
  })
  const settings = useSettingsStore()
  settings.initialized = true
  settings.defaultDevice = 'cpu'
  app.envInfo = cpu
  const stop = watch([() => settings.initialized, () => app.envInfo], ([initialized, env]) => {
    if (initialized && env?.torchAvailable) settings.reconcileRuntimeDevice(env)
  })
  try {
    await app.checkEnvInBackground()
    await app.activateRuntime('cuda', {}, { refreshCoreVersions: false })
    await nextTick()
    settings.defaultDevice = 'cuda:1'
    app.handleWorkerEvent({ type: 'env_info', requestId: backgroundId, payload: cpu })
    await nextTick()
    const saved = await within(persisted.promise, 'saved device preference')

    assert.equal(settings.defaultDevice, 'cuda:1')
    assert.deepEqual(settings.getRuntimeDeviceConfig(app.envInfo), { device: 'cuda', deviceIds: [1] })
    assert.equal(app.envInfo.torchBackend, 'cuda')
    assert.equal(saved.defaultDevice, 'cuda:1')
    assert.equal(typeof backgroundId, 'string')
  } finally {
    stop()
    settings.$dispose()
    app.$dispose()
  }
})

test('background probes accept only their own pending request and ignore duplicate replies', async () => {
  let requestId
  const app = appStore(async (command, args) => {
    assert.equal(command, 'start_env_check')
    requestId = args?.requestId
    return { started: true }
  })
  await app.checkEnvInBackground()
  app.handleWorkerEvent({ type: 'env_info', requestId: 'another-window', payload: { torchBackend: 'cpu' } })
  assert.equal(app.envInfo, null)
  assert.equal(app.envLoading, true)
  app.handleWorkerEvent({ type: 'env_info', requestId, payload: { torchBackend: 'cuda' } })
  assert.equal(app.envInfo.torchBackend, 'cuda')
  assert.equal(app.envLoading, false)
  assert.equal(app.envCheckedOnce, true)
  app.handleWorkerEvent({ type: 'env_info', requestId, payload: { torchBackend: 'cpu' } })
  assert.equal(app.envInfo.torchBackend, 'cuda')
})

test('a stale background failure cannot clear a newer probe or overwrite its error state', async () => {
  const ids = []
  const app = appStore(async (command, args) => {
    if (command === 'start_env_check') { ids.push(args?.requestId); return { started: true } }
    if (command === 'get_env_info') return { torchBackend: 'cuda' }
    throw new Error(`unexpected ${command}`)
  })
  await app.checkEnvInBackground()
  await app.checkEnv()
  await app.checkEnvInBackground()
  app.handleWorkerEvent({ type: 'error', requestId: ids[0], payload: { code: 'ENV_CHECK_FAILED', message: 'old failure' } })
  assert.equal(app.envLoading, true)
  assert.equal(app.lastError, null)
  app.handleWorkerEvent({ type: 'error', requestId: ids[1], payload: { code: 'ENV_CHECK_FAILED', message: 'current failure' } })
  assert.equal(app.envLoading, false)
  assert.equal(app.lastError, 'current failure')
  assert.equal(app.envInfo.torchBackend, 'cuda')
})

test('a superseded direct probe cannot finish the loading state of a newer queued probe', async () => {
  const first = deferred()
  const second = deferred()
  let calls = 0
  const app = appStore(command => {
    assert.equal(command, 'get_env_info')
    return ++calls === 1 ? first.promise : second.promise
  })
  const oldProbe = app.checkEnv()
  await Promise.resolve()
  const newProbe = app.checkEnv()
  first.resolve({ torchBackend: 'cpu' })
  await oldProbe
  assert.equal(app.envInfo, null)
  assert.equal(app.envLoading, true)
  second.resolve({ torchBackend: 'cuda' })
  await newProbe
  assert.equal(app.envInfo.torchBackend, 'cuda')
  assert.equal(app.envLoading, false)
})

test('a superseded direct probe failure leaves the current probe error state unchanged', async () => {
  const first = deferred()
  const second = deferred()
  let calls = 0
  const app = appStore(command => {
    assert.equal(command, 'get_env_info')
    return ++calls === 1 ? first.promise : second.promise
  })
  const oldProbe = app.checkEnv()
  await Promise.resolve()
  const newProbe = app.checkEnv()
  first.reject(new Error('old failure'))
  await assert.rejects(oldProbe, /old failure/)
  assert.equal(app.envLoading, true)
  assert.equal(app.lastError, null)
  second.reject(new Error('current failure'))
  await assert.rejects(newProbe, /current failure/)
  assert.equal(app.envLoading, false)
  assert.equal(app.lastError, 'current failure')
})

test('direct environment probes wait for runtime activation to finish', async () => {
  const switching = deferred()
  const calls = []
  const app = appStore(command => {
    calls.push(command)
    if (command === 'activate_runtime') return switching.promise
    if (command === 'runtime_info') return { ready: true, installedBackend: 'cuda' }
    if (command === 'get_env_info') return { torchBackend: 'cuda' }
    throw new Error(`unexpected ${command}`)
  })
  const activation = app.activateRuntime('cuda', {}, { refreshCoreVersions: false })
  await Promise.resolve()
  const probe = app.checkEnv()
  await Promise.resolve()
  assert.deepEqual(calls, ['activate_runtime'])
  switching.resolve(true)
  await within(Promise.all([activation, probe]), 'environment probes after activation')
  assert.equal(app.envInfo.torchBackend, 'cuda')
  assert.equal(app.envLoading, false)
})

for (const command of ['debug_runtime_override_active', 'debug_runtime_write_file', 'debug_runtime_restore_file']) {
  test(`${command} invalidates old probes before mutating and refreshes the active environment`, async () => {
    const mutation = deferred()
    const persisted = deferred()
    const calls = []
    let oldRequestId
    const cuda = { torchAvailable: true, torchBackend: 'cuda', cudaAvailable: true }
    const app = appStore((operation, args) => {
      calls.push(operation)
      if (operation === 'start_env_check') {
        oldRequestId = args.requestId
        return Promise.resolve({ started: true })
      }
      if (operation === command) return mutation.promise
      if (operation === 'get_env_info') return Promise.resolve(cuda)
      if (operation === 'runtime_info') return Promise.resolve({ ready: true, installedBackend: 'cuda' })
      if (operation === 'save_app_store') { persisted.resolve(args.data); return Promise.resolve() }
      throw new Error(`unexpected ${operation}`)
    })
    const settings = useSettingsStore()
    settings.initialized = true
    settings.defaultDevice = 'cuda:1'
    const stop = watch(() => app.envInfo, env => {
      if (env?.torchAvailable) settings.reconcileRuntimeDevice(env)
    })
    try {
      await app.checkEnvInBackground()
      const change = app.updateDebugRuntime(command, { path: 'active-runtime.json' })
      await Promise.resolve()
      app.handleWorkerEvent({ type: 'env_info', requestId: oldRequestId, payload: { torchAvailable: true, torchBackend: 'cpu' } })
      await nextTick()
      assert.equal(app.envInfo, null)
      assert.equal(app.envLoading, true)
      mutation.resolve({ files: [] })
      assert.deepEqual(await within(change, 'runtime debug mutation'), { files: [] })
      app.handleWorkerEvent({ type: 'env_info', requestId: oldRequestId, payload: { torchAvailable: true, torchBackend: 'cpu' } })
      await nextTick()

      assert.equal(settings.defaultDevice, 'cuda:1')
      assert.equal(app.envInfo.torchBackend, 'cuda')
      assert.equal(app.envLoading, false)
      assert.equal((await within(persisted.promise, 'debug device preference')).defaultDevice, 'cuda:1')
      assert.deepEqual(calls.filter(operation => operation !== 'save_app_store'), ['start_env_check', command, 'runtime_info', 'get_env_info'])
    } finally {
      stop()
      settings.$dispose()
      app.$dispose()
    }
  })
}

test('debug runtime mutation failures release the queue and pending-probe loading state', async () => {
  const calls = []
  const app = appStore(async command => {
    calls.push(command)
    if (command === 'debug_runtime_restore_file') throw new Error('restore failed')
    if (command === 'get_env_info') return { torchBackend: 'cpu' }
    throw new Error(`unexpected ${command}`)
  })
  await assert.rejects(app.updateDebugRuntime('debug_runtime_restore_file', { path: 'active-runtime.json' }), /restore failed/)
  assert.equal(app.envLoading, false)
  await within(app.checkEnv(), 'probe after failed debug mutation')
  assert.equal(app.envInfo.torchBackend, 'cpu')
  assert.deepEqual(calls, ['debug_runtime_restore_file', 'get_env_info'])
})

test('debug runtime saves report successful writes and retain a failed environment probe for diagnostics', async () => {
  const app = appStore(async command => {
    if (command === 'debug_runtime_write_file') return { files: [{ path: 'pyvenv.cfg' }] }
    if (command === 'runtime_info') return { ready: false }
    if (command === 'get_env_info') throw new Error('invalid venv configuration')
    throw new Error(`unexpected ${command}`)
  })
  assert.deepEqual(await app.updateDebugRuntime('debug_runtime_write_file', {}), { files: [{ path: 'pyvenv.cfg' }] })
  assert.equal(app.runtimeInfo.ready, false)
  assert.equal(app.lastError, 'invalid venv configuration')
  assert.equal(app.envLoading, false)
})

test('all runtime writes wait behind an active probe and retain FIFO order', async () => {
  const probe = deferred()
  const calls = []
  let runtimeInfoCalls = 0
  const app = appStore(async command => {
    calls.push(command)
    if (command === 'runtime_info') {
      runtimeInfoCalls += 1
      if (runtimeInfoCalls === 1) return probe.promise
      return { ready: true }
    }
    if (command === 'get_env_info') return {}
    if (command === 'runtime_core_versions') return {}
    return true
  })

  const activeProbe = app.checkRuntimeInfo()
  await Promise.resolve()
  const install = app.installRuntime('cpu')
  const update = app.updateRuntimeCore('cpu')
  const activate = app.activateRuntime('cpu', {}, { refreshCoreVersions: false })
  const remove = app.deleteRuntime('cpu')
  await Promise.resolve()
  assert.deepEqual(calls, ['runtime_info'])

  probe.resolve({ ready: true })
  await activeProbe
  const installId = await within(install, 'queued install start')
  app.handleRuntimeEvent({ type: 'error', taskId: installId, payload: { message: 'install stopped' } })
  const updateId = await within(update, 'queued update start')
  app.handleRuntimeEvent({ type: 'error', taskId: updateId, payload: { message: 'update stopped' } })
  await within(activate, 'queued activation')
  await within(remove, 'queued deletion')

  assert.deepEqual(calls.filter(command => [
    'runtime_info', 'start_runtime_install', 'start_runtime_core_update', 'activate_runtime', 'delete_runtime',
  ].includes(command)).slice(0, 5), [
    'runtime_info',
    'start_runtime_install',
    'start_runtime_core_update',
    'activate_runtime',
    'delete_runtime',
  ])
})

test('background start returns after ACK but holds following queries until its terminal event', async () => {
  const calls = []
  const app = appStore(async command => {
    calls.push(command)
    if (command === 'start_runtime_install') return true
    if (command === 'runtime_info') return { ready: true }
    if (command === 'get_env_info' || command === 'runtime_core_versions') return {}
    throw new Error(`unexpected ${command}`)
  })

  const taskId = await within(app.installRuntime('cpu'), 'install ACK')
  const query = app.checkRuntimeInfo()
  await Promise.resolve()
  assert.deepEqual(calls, ['start_runtime_install'])
  app.handleRuntimeEvent({ type: 'error', taskId, payload: { message: 'install failed' } })
  await within(query, 'query after install error')
  assert.ok(calls.includes('runtime_info'))
})

test('a failed start releases the write queue for a following query', async () => {
  const calls = []
  const app = appStore(async command => {
    calls.push(command)
    if (command === 'start_runtime_install') throw new Error('start failed')
    if (command === 'runtime_info') return { ready: true }
    throw new Error(`unexpected ${command}`)
  })

  const install = app.installRuntime('cpu')
  const query = app.checkRuntimeInfo()
  await assert.rejects(install, /start failed/)
  await within(query, 'query after failed start')
  assert.deepEqual(calls, ['start_runtime_install', 'runtime_info'])
})

test('cancelling a queued install does not dispatch its start IPC and does not block later probes', async () => {
  const probe = deferred()
  const calls = []
  let infoCalls = 0
  const app = appStore(async command => {
    calls.push(command)
    if (command === 'runtime_info') {
      infoCalls += 1
      return infoCalls === 1 ? probe.promise : { ready: true }
    }
    if (command === 'cancel_runtime_install') return true
    if (command === 'get_env_info' || command === 'runtime_core_versions') return {}
    return true
  })

  const running = app.checkRuntimeInfo()
  await Promise.resolve()
  const pendingInstall = app.installRuntime('cpu')
  assert.equal(await app.cancelRuntimeInstall(), true)
  probe.resolve({ ready: true })
  await running
  await pendingInstall.catch(() => undefined)
  await within(app.checkRuntimeInfo(), 'probe after queued cancellation')
  assert.equal(calls.includes('start_runtime_install'), false)
  assert.equal(calls.includes('cancel_runtime_install'), false)
})

test('successful cancellation after start ACK releases a background operation without an event', async () => {
  const calls = []
  const app = appStore(async command => {
    calls.push(command)
    if (command === 'start_runtime_install' || command === 'cancel_runtime_install') return true
    if (command === 'runtime_info') return { ready: true }
    throw new Error(`unexpected ${command}`)
  })

  await within(app.installRuntime('cpu'), 'install ACK')
  const query = app.checkRuntimeInfo()
  assert.equal(await app.cancelRuntimeInstall(), true)
  await within(query, 'query after cancellation ACK')
  assert.deepEqual(calls, ['start_runtime_install', 'cancel_runtime_install', 'runtime_info'])
})

test('runtime cancellation keeps the UI and query queue pending until recovery acknowledgement', async () => {
  const acknowledgement = deferred()
  const calls = []
  const app = appStore(async command => {
    calls.push(command)
    if (command === 'start_runtime_install') return true
    if (command === 'cancel_runtime_install') return acknowledgement.promise
    if (command === 'runtime_info') return { ready: true, installedBackend: 'cpu' }
    throw new Error(`unexpected ${command}`)
  })
  await within(app.installRuntime('rocm'), 'runtime install start')
  const cancellation = app.cancelRuntimeInstall()
  const query = app.checkRuntimeInfo()
  await pause()
  assert.equal(app.runtimeInstallStatus, 'installing')
  assert.deepEqual(calls, ['start_runtime_install', 'cancel_runtime_install'])
  acknowledgement.resolve(true)
  assert.equal(await within(cancellation, 'recovered runtime cancellation'), true)
  await within(query, 'query after runtime recovery')
  assert.equal(app.runtimeInstallStatus, 'cancelled')
  assert.deepEqual(calls, ['start_runtime_install', 'cancel_runtime_install', 'runtime_info'])
  app.$dispose()
})

test('cancellation requested before a start ACK waits for the ACK before sending cancel', async () => {
  const startAck = deferred()
  const calls = []
  const app = appStore(async command => {
    calls.push(command)
    if (command === 'start_runtime_install') return startAck.promise
    if (command === 'cancel_runtime_install') return true
    if (command === 'runtime_info') return { ready: true }
    throw new Error(`unexpected ${command}`)
  })

  const start = app.installRuntime('cpu')
  await pause()
  const cancel = app.cancelRuntimeInstall()
  await Promise.resolve()
  assert.deepEqual(calls, ['start_runtime_install'])
  startAck.resolve(true)
  await within(start, 'install ACK after deferred start')
  assert.equal(await within(cancel, 'cancel after start ACK'), true)
  assert.deepEqual(calls, ['start_runtime_install', 'cancel_runtime_install'])
})

test('a terminal event for another task does not release a background write', async () => {
  let queried = false
  const app = appStore(async command => {
    if (command === 'start_runtime_install') return true
    if (command === 'runtime_info') {
      queried = true
      return { ready: true }
    }
    if (command === 'get_env_info' || command === 'runtime_core_versions') return {}
    throw new Error(`unexpected ${command}`)
  })

  const taskId = await app.installRuntime('cpu')
  const query = app.checkRuntimeInfo()
  app.handleRuntimeEvent({ type: 'error', taskId: 'another-task', payload: { message: 'other failed' } })
  await Promise.resolve()
  assert.equal(queried, false)
  app.handleRuntimeEvent({ type: 'task_cancelled', taskId, payload: {} })
  await within(query, 'query after matching terminal event')
  assert.equal(queried, true)
})

test('a failed synchronous write releases the queue for a following runtime probe', async () => {
  const calls = []
  const app = appStore(async command => {
    calls.push(command)
    if (command === 'activate_runtime') throw new Error('activation failed')
    if (command === 'runtime_info') return { ready: true }
    throw new Error(`unexpected ${command}`)
  })

  const activation = app.activateRuntime('cpu', {}, { refreshCoreVersions: false })
  const query = app.checkRuntimeInfo()
  await assert.rejects(activation, /activation failed/)
  await within(query, 'probe after failed activation')
  assert.deepEqual(calls, ['activate_runtime', 'runtime_info'])
})

test('synchronous writes refresh outside their queue item and do not self-deadlock', async () => {
  const calls = []
  const app = appStore(async command => {
    calls.push(command)
    if (command === 'activate_runtime' || command === 'delete_runtime') return true
    if (command === 'runtime_info') return { ready: true }
    if (command === 'get_env_info' || command === 'runtime_core_versions') return {}
    throw new Error(`unexpected ${command}`)
  })

  await within(app.activateRuntime('cpu', {}, { refreshCoreVersions: false }), 'activation refresh')
  await within(app.deleteRuntime('cpu'), 'deletion refresh')
  assert.equal(calls[0], 'activate_runtime')
  assert.equal(calls.filter(command => command === 'runtime_info').length, 2)
  assert.ok(calls.includes('get_env_info'))
  assert.ok(calls.indexOf('delete_runtime') > calls.indexOf('activate_runtime'))
})

test('explicit runtime activation refreshes models from the newly active environment', async () => {
  let active = 'cpu'
  const refreshedBackends = []
  const app = appStore(async (command, args) => {
    if (command === 'activate_runtime') {
      active = args.payload.backend
      return true
    }
    if (command === 'runtime_info' || command === 'get_env_info') return { platform: 'win32', backend: active }
    throw new Error(`unexpected ${command}`)
  })
  __setLoadModelsForTest(async () => { refreshedBackends.push(active) })
  try {
    await app.activateRuntime('cuda', {}, { refreshCoreVersions: false })
    await app.activateRuntime('cpu', {}, { refreshCoreVersions: false })
    await app.activateRuntime('cpu', {}, { refreshCoreVersions: false, onlyIfNoActive: true })
    assert.deepEqual(refreshedBackends, ['cuda', 'cpu'])
  } finally {
    __setLoadModelsForTest(async () => undefined)
  }
})

test('runtime env-size scan prevents a queued write from starting', async () => {
  const sizes = deferred()
  const calls = []
  const app = appStore(async command => {
    calls.push(command)
    if (command === 'runtime_env_sizes') return sizes.promise
    if (command === 'activate_runtime') return true
    if (command === 'runtime_info') return { ready: true }
    if (command === 'get_env_info') return {}
    throw new Error(`unexpected ${command}`)
  })

  const scan = app.loadRuntimeEnvSizes()
  await Promise.resolve()
  const activation = app.activateRuntime('cpu', {}, { refreshCoreVersions: false })
  await Promise.resolve()
  assert.deepEqual(calls, ['runtime_env_sizes'])
  sizes.resolve({ sizes: { cpu: 1 } })
  await within(scan, 'env-size scan')
  await within(activation, 'activation after size scan')
})

test('core-update ACK returns before its terminal success, then refreshes without self-locking', async () => {
  const calls = []
  const refreshed = deferred()
  const versionsRefreshed = deferred()
  let infoCalls = 0
  const app = appStore(async command => {
    calls.push(command)
    if (command === 'start_runtime_core_update') return true
    if (command === 'runtime_info') {
      if (++infoCalls === 2) refreshed.resolve()
      return { ready: true }
    }
    if (command === 'runtime_core_versions') { versionsRefreshed.resolve(); return {} }
    if (command === 'get_env_info') return {}
    throw new Error(`unexpected ${command}`)
  })

  const taskId = await within(app.updateRuntimeCore('cpu'), 'core update ACK')
  const blockedQuery = app.checkRuntimeInfo()
  await Promise.resolve()
  assert.deepEqual(calls, ['start_runtime_core_update'])
  app.handleRuntimeEvent({ type: 'runtime_core_update_finished', taskId, payload: {} })
  await within(blockedQuery, 'query after core update success')
  await within(refreshed.promise, 'automatic post-update runtime refresh')
  await within(versionsRefreshed.promise, 'version discovery after runtime refresh')
  assert.equal(app.runtimeCoreUpdateTaskId, null)
  assert.ok(calls.filter(command => command === 'runtime_info').length >= 2)
  assert.ok(calls.includes('runtime_core_versions'))
})

const preparedCorePlan = {
  id: '0123456789abcdef0123456789abcdef', backend: 'cpu', pythonPath: '/runtime/bin/python',
  mode: 'update', channel: 'stable', mirror: 'pypi',
  currentVersions: { pymss: '2.1.8', 'pymss-core': '0.1.11' },
  targetVersions: { pymss: '2.1.9', 'pymss-core': '0.1.11' }, dependencyCount: 0,
}

test('discarding a prepared plan releases prepared state without starting an installation', async () => {
  const calls = []
  const app = appStore(async command => { calls.push(command); return true })
  const pending = app.prepareRuntimeCoreUpdate('cpu', 'pypi', '', { mode: 'repair' })
  app.handleRuntimeEvent({ type: 'runtime_core_update_plan', taskId: app.runtimeCoreUpdateTaskId, payload: preparedCorePlan })
  const plan = await pending
  assert.equal(app.runtimeCoreUpdateStatus, 'prepared')
  assert.equal(app.discardRuntimeCorePlan(plan.id), true)
  assert.equal(app.runtimeCoreUpdateStatus, 'idle')
  assert.equal(app.discardRuntimeCorePlan(plan.id), false)
  await app.checkRuntimeInfo()
  assert.equal(calls.filter(command => command === 'start_runtime_core_update').length, 1)
  app.$dispose()
})

test('discarding an old plan cannot clear a newer prepared plan or an active application', async () => {
  const app = appStore(async command => {
    if (command === 'runtime_info') return { platform: 'win32', ready: true }
    return true
  })
  const first = app.prepareRuntimeCoreUpdate('cpu', 'pypi', '', { mode: 'repair' })
  app.handleRuntimeEvent({ type: 'runtime_core_update_plan', taskId: app.runtimeCoreUpdateTaskId, payload: preparedCorePlan })
  await first
  const nextPlan = { ...preparedCorePlan, id: 'abcdef0123456789abcdef0123456789' }
  const second = app.prepareRuntimeCoreUpdate('cpu', 'pypi', '', { mode: 'repair' })
  app.handleRuntimeEvent({ type: 'runtime_core_update_plan', taskId: app.runtimeCoreUpdateTaskId, payload: nextPlan })
  await second
  assert.equal(app.discardRuntimeCorePlan(preparedCorePlan.id), false)
  assert.equal(app.runtimeCoreUpdateStatus, 'prepared')
  const applyId = await app.updateRuntimeCore('cpu', 'pypi', '', { planId: nextPlan.id })
  assert.equal(app.discardRuntimeCorePlan(nextPlan.id), false)
  assert.equal(app.runtimeCoreUpdateStatus, 'updating')
  app.handleRuntimeEvent({ type: 'task_cancelled', taskId: applyId })
  await app.checkRuntimeInfo()
  app.$dispose()
})

test('a core operation invalidates version comparisons that were already in flight', async () => {
  const oldComparison = deferred()
  const app = appStore(async command => {
    if (command === 'runtime_core_versions') return oldComparison.promise
    if (command === 'start_runtime_core_update') return true
    if (command === 'runtime_info') return { platform: 'win32', ready: true }
    throw new Error(`unexpected ${command}`)
  })
  app.runtimeInfo = { platform: 'win32', pymssVersion: '2.1.8' }
  const old = app.loadRuntimeCoreVersions()
  const taskId = await app.updateRuntimeCore('cuda')
  oldComparison.resolve({ packages: { pymss: { currentVersion: '2.1.8', latestVersion: '2.1.9', updateAvailable: true } } })
  await old
  assert.equal(app.runtimeCoreVersions, null)
  app.handleRuntimeEvent({ type: 'task_cancelled', taskId })
  await app.checkRuntimeInfo()
  app.$dispose()
})

test('post-update version discovery waits for the refreshed runtime snapshot', async () => {
  const env = deferred()
  const comparison = deferred()
  const app = appStore(async (command, args) => {
    if (command === 'start_runtime_core_update') return true
    if (command === 'get_env_info') return env.promise
    if (command === 'runtime_info') return { platform: 'win32', ready: true, pymssVersion: '2.1.9', pymssCoreVersion: '0.1.11' }
    if (command === 'runtime_core_versions') { comparison.resolve(args.payload); return {} }
    throw new Error(`unexpected ${command}`)
  })
  app.runtimeInfo = { platform: 'win32', pymssVersion: '2.1.8', pymssCoreVersion: '0.1.11' }
  const taskId = await app.updateRuntimeCore('cuda')
  app.handleRuntimeEvent({ type: 'runtime_core_update_finished', taskId, payload: {} })
  env.resolve({ pymssVersion: '2.1.9' })
  const payload = await within(comparison.promise, 'version comparison after refreshed runtime')
  assert.equal(payload.versions.pymss, '2.1.9')
  app.$dispose()
})

test('core preparation keeps cached runtime information and in-flight environment checks usable', async () => {
  const calls = []
  const dispatched = deferred()
  const app = appStore(async (command, args) => {
    calls.push({ command, args })
    if (command === 'runtime_info') return { ready: true, pymssVersion: '2.3.5', logPath: 'previous-update.log' }
    if (command === 'start_env_check') return { started: true }
    if (command === 'start_runtime_core_update') { dispatched.resolve(); return true }
    throw new Error(`unexpected ${command}`)
  })
  const cached = await app.ensureRuntimeInfo()
  await app.checkEnvInBackground()
  const request = calls.find(call => call.command === 'start_env_check').args.requestId
  const preparation = app.prepareRuntimeCoreUpdate('cpu', 'pypi', '', { mode: 'update' })
  await within(dispatched.promise, 'plan dispatch')
  try {
    app.handleRuntimeEvent({ type: 'runtime_core_update_started', taskId: app.runtimeCoreUpdateTaskId,
      payload: { backend: 'cpu', logPath: 'preparation.log' } })
    assert.equal(app.runtimeInfo.logPath, 'previous-update.log')
    app.handleWorkerEvent({ type: 'env_info', requestId: request, payload: {
      pythonVersion: '3.12.10', pymssAvailable: true, torchAvailable: true,
    } })
    assert.equal(app.envReady, true)
    assert.equal(app.envLoading, false)
    assert.deepEqual(await within(app.ensureRuntimeInfo(), 'cached information during preparation'), cached)
    assert.equal(calls.filter(call => call.command === 'runtime_info').length, 1)
  } finally {
    app.handleRuntimeEvent({ type: 'runtime_core_update_plan', taskId: app.runtimeCoreUpdateTaskId, payload: preparedCorePlan })
    await preparation
    app.$dispose()
  }
})

test('core planning releases the write queue for confirmation and apply forwards the confirmed plan', async () => {
  const calls = []
  const dispatched = deferred()
  const app = appStore(async (command, args) => {
    calls.push({ command, args })
    if (command === 'start_runtime_core_update') { dispatched.resolve(); return true }
    if (command === 'runtime_info') return { ready: true }
    if (command === 'get_env_info' || command === 'runtime_core_versions') return {}
    throw new Error(`unexpected ${command}`)
  })
  app.runtimeCoreVersions = { channel: 'stable', packages: { pymss: { latestVersion: '2.1.9' } } }
  const preparation = app.prepareRuntimeCoreUpdate('cpu', 'pypi', 'zh-CN', { mode: 'update' })
  await within(dispatched.promise, 'plan dispatch')
  const taskId = app.runtimeCoreUpdateTaskId
  assert.equal(app.runtimeCoreUpdateStatus, 'preparing')
  assert.equal(calls[0].args.payload.prepareOnly, true)
  assert.equal(calls[0].args.payload.targetPymssVersion, '2.1.9')
  app.handleRuntimeEvent({ type: 'runtime_core_update_plan', taskId, payload: preparedCorePlan })
  const plan = await within(preparation, 'prepared plan result')
  assert.deepEqual(plan, preparedCorePlan)
  assert.equal(app.runtimeCoreUpdateStatus, 'prepared')
  await within(app.checkRuntimeInfo(), 'read while waiting for user confirmation')
  const applyId = await app.updateRuntimeCore('cpu', 'pypi', 'zh-CN', { planId: plan.id, mode: plan.mode })
  const apply = calls.filter(call => call.command === 'start_runtime_core_update')[1]
  assert.equal(apply.args.payload.planId, plan.id)
  assert.equal(apply.args.payload.targetPymssVersion, undefined)
  assert.equal(apply.args.payload.prepareOnly, undefined)
  app.handleRuntimeEvent({ type: 'runtime_core_update_finished', taskId: applyId, payload: {} })
  await within(app.checkRuntimeInfo(), 'post-activation queries')
  app.$dispose()
})

test('a plan completion before its start ACK settles the waiter without dispatching queries early', async () => {
  const started = deferred()
  const ack = deferred()
  const calls = []
  const app = appStore(async command => {
    calls.push(command)
    if (command === 'start_runtime_core_update') { started.resolve(); return ack.promise }
    if (command === 'runtime_info') return { ready: true }
    throw new Error(`unexpected ${command}`)
  })
  const preparation = app.prepareRuntimeCoreUpdate('cpu', 'auto', '', { mode: 'sync' })
  await within(started.promise, 'early plan dispatch')
  app.handleRuntimeEvent({ type: 'runtime_core_update_plan', taskId: app.runtimeCoreUpdateTaskId, payload: preparedCorePlan })
  await within(preparation, 'plan completion before ACK')
  const query = app.checkRuntimeInfo()
  await Promise.resolve()
  assert.deepEqual(calls, ['start_runtime_core_update'])
  ack.resolve(true)
  await within(query, 'query after plan ACK')
  app.$dispose()
})

for (const terminal of ['error', 'task_cancelled']) {
  test(`planning ${terminal} rejects its waiter and releases following queries`, async () => {
    const started = deferred()
    const app = appStore(async command => {
      if (command === 'start_runtime_core_update') { started.resolve(); return true }
      if (command === 'runtime_info') return { ready: true }
      throw new Error(`unexpected ${command}`)
    })
    const preparation = app.prepareRuntimeCoreUpdate('cpu', 'auto', '', { mode: 'update' })
    const rejected = assert.rejects(preparation, terminal === 'error' ? /plan failed/ : /cancelled/)
    await within(started.promise, 'failed plan dispatch')
    app.handleRuntimeEvent({ type: terminal, taskId: app.runtimeCoreUpdateTaskId, payload: { message: 'plan failed' } })
    await within(rejected, 'plan rejection')
    await within(app.checkRuntimeInfo(), 'query after plan rejection')
    assert.equal(app.runtimeCoreUpdateTaskId, null)
    if (terminal === 'task_cancelled') {
      assert.equal(app.runtimeCoreUpdateStatus, 'cancelled')
      assert.equal(app.runtimeCoreUpdateError, null)
      assert.equal(app.runtimeCoreUpdateMessage, '')
    }
    app.$dispose()
  })
}

for (const diagnostics of [{}, { detail: 'Original traceback', manifestStatus: 'newer', runtimeManifestVersion: 'future' }, { details: { manifestStatus: 'unknown' }, extra: { appManifestVersion: '2026-10' } }]) {
  test(`planning preserves worker error codes and diagnostics: ${JSON.stringify(diagnostics)}`, async () => {
    const dispatched = deferred()
    const app = appStore(async command => {
      if (command === 'start_runtime_core_update') { dispatched.resolve(); return true }
      if (command === 'runtime_info') return { ready: true }
      throw new Error(`unexpected ${command}`)
    })
    const preparation = app.prepareRuntimeCoreUpdate('cpu', 'auto', 'zh-CN', { mode: 'update' })
    const rejected = assert.rejects(preparation, error => {
      assert.equal(error.code, 'RUNTIME_MANIFEST_INCOMPATIBLE')
      assert.equal(error.message, 'Manifest is newer or unknown')
      assert.deepEqual(error.diagnostics, diagnostics)
      assert.equal(error, app.runtimeCoreUpdateError)
      return true
    })
    await within(dispatched.promise, 'manifest error dispatch')
    app.handleRuntimeEvent({ type: 'error', taskId: app.runtimeCoreUpdateTaskId, payload: {
      code: 'RUNTIME_MANIFEST_INCOMPATIBLE', message: 'Manifest is newer or unknown', ...diagnostics,
    } })
    await within(rejected, 'manifest error rejection')
    assert.equal(app.runtimeCoreUpdateStatus, 'error')
    await app.checkRuntimeInfo()
    app.$dispose()
  })
}

test('structured IPC failure is retained when the start command cannot dispatch', async () => {
  const app = appStore(async () => { throw { code: 'RUNTIME_PERMISSION_DENIED', message: 'Access denied', detail: 'Cannot write state file' } })
  await assert.rejects(app.updateRuntimeCore('cpu'), error => {
    assert.equal(error.code, 'RUNTIME_PERMISSION_DENIED')
    assert.equal(error.diagnostics.detail, 'Cannot write state file')
    return true
  })
  assert.equal(app.runtimeCoreUpdateError.code, 'RUNTIME_PERMISSION_DENIED')
  assert.equal(app.runtimeCoreUpdateTaskId, null)
  app.$dispose()
})

test('late start failure cannot replace an earlier worker error or the next core operation', async () => {
  const firstDispatched = deferred()
  const secondDispatched = deferred()
  const firstAck = deferred()
  let calls = 0
  const app = appStore(async command => {
    if (command === 'start_runtime_core_update') {
      if (++calls === 1) { firstDispatched.resolve(); return firstAck.promise }
      secondDispatched.resolve()
      return true
    }
    if (command === 'runtime_info') return { ready: true }
    throw new Error(`unexpected ${command}`)
  })
  const first = app.prepareRuntimeCoreUpdate('cpu', 'auto', '', { mode: 'update' })
  const rejected = assert.rejects(first, error => error.code === 'RUNTIME_MANIFEST_INCOMPATIBLE')
  await firstDispatched.promise
  const firstTaskId = app.runtimeCoreUpdateTaskId
  app.handleRuntimeEvent({ type: 'error', taskId: firstTaskId, payload: { code: 'RUNTIME_MANIFEST_INCOMPATIBLE', message: 'Manifest incompatible' } })
  await rejected
  const second = app.prepareRuntimeCoreUpdate('cpu', 'auto', '', { mode: 'sync' })
  const secondTaskId = app.runtimeCoreUpdateTaskId
  firstAck.reject(new Error('late IPC failure'))
  await within(secondDispatched.promise, 'next operation after late ACK failure')
  app.handleRuntimeEvent({ type: 'error', taskId: firstTaskId, payload: { code: 'RUNTIME_CORE_UPDATE_FAILED', message: 'late worker failure' } })
  assert.equal(app.runtimeCoreUpdateTaskId, secondTaskId)
  assert.equal(app.runtimeCoreUpdateStatus, 'preparing')
  assert.equal(app.runtimeCoreUpdateError, null)
  assert.equal(app.runtimeCoreUpdateMessage, '')
  app.handleRuntimeEvent({ type: 'runtime_core_update_plan', taskId: secondTaskId, payload: preparedCorePlan })
  await within(second, 'second core plan')
  await app.checkRuntimeInfo()
  app.$dispose()
})

test('a failed core request replaces stale results and a channel refresh clears the failure', async () => {
  const app = appStore(async (command, args) => {
    assert.equal(command, 'runtime_core_versions')
    if (args.payload.channel === 'stable') throw new Error('IPC unavailable')
    return { channel: 'prerelease', packages: { pymss: { currentVersion: '2.5.1', latestVersion: '2.6.0', updateAvailable: true } } }
  })
  const settings = useSettingsStore()
  app.runtimeInfo = { platform: 'win32', pymssVersion: '2.5.1' }
  app.runtimeCoreVersions = { packages: { pymss: { currentVersion: '2.5.1', latestVersion: '2.5.1', updateAvailable: false } } }
  await assert.rejects(app.loadRuntimeCoreVersions(), /IPC unavailable/)
  assert.match(app.runtimeCoreVersions.packages.pymss.error, /IPC unavailable/)
  settings.updateChannel = 'prerelease'
  await nextTick()
  await app.ensureRuntimeCoreVersions()
  assert.equal(app.runtimeCoreVersions.packages.pymss.error, undefined)
  assert.equal(app.runtimeCoreVersions.packages.pymss.updateAvailable, true)
  app.$dispose()
  settings.$dispose()
})

test('channel changes invalidate discovery and late replies cannot overwrite the new channel', async () => {
  const stable = deferred()
  const preview = deferred()
  const requests = []
  const app = appStore(async (command, args) => {
    assert.equal(command, 'runtime_core_versions')
    requests.push(args.payload)
    return args.payload.channel === 'stable' ? stable.promise : preview.promise
  })
  const settings = useSettingsStore()
  app.runtimeInfo = { platform: 'win32', pymssVersion: '2.2.0rc1', pymssCoreVersion: '0.1.11' }
  const old = app.loadRuntimeCoreVersions()
  settings.updateChannel = 'prerelease'
  await nextTick()
  preview.resolve({ channel: 'prerelease', packages: { pymss: { latestVersion: '2.3.0rc1', currentVersion: '2.2.0rc1', updateAvailable: true } } })
  await within(app.ensureRuntimeCoreVersions(), 'new channel discovery')
  stable.resolve({ channel: 'stable', packages: { pymss: { latestVersion: '2.2.0' } } })
  await old
  assert.equal(app.runtimeCoreVersions.channel, 'prerelease')
  assert.equal(app.runtimeCoreVersions.packages.pymss.latestVersion, '2.3.0rc1')
  assert.equal(requests.length, 2)
  assert.equal(requests[0].versions.pymss, '2.2.0rc1')
  app.$dispose()
  settings.$dispose()
})

test('successful core activation immediately updates the active Windows path alias before probes complete', async () => {
  const pending = deferred()
  const app = appStore(async command => command === 'start_runtime_core_update' ? true : pending.promise)
  app.runtimeInfo = {
    manifestVersion: '2026.10.2', installedBackend: 'cpu',
    installState: { pythonPath: 'C:/runtime/cpu/Scripts/python.exe' },
    installedEnvironments: [{ backend: 'cpu', pythonPath: '\\\\?\\C:\\runtime\\cpu\\Scripts\\python.exe', pymssVersion: '2.1.8' }],
  }
  const taskId = await app.updateRuntimeCore('cpu', 'pypi', '', { planId: preparedCorePlan.id })
  app.handleRuntimeEvent({ type: 'runtime_core_update_finished', taskId, payload: {
    state: { pythonPath: 'C:/runtime/cpu/Scripts/python.exe', pymssVersion: '2.1.9', pymssCoreVersion: '0.1.11' }, rollbackAvailable: true,
  } })
  assert.equal(app.runtimeInfo.installedEnvironments[0].pymssVersion, '2.1.9')
  assert.equal(app.runtimeInfo.rollbackAvailable, true)
  pending.resolve({})
  await within(app.checkRuntimeInfo(), 'post-activation probe drain')
  app.$dispose()
})

test('dependency repair reuses the core-update queue and forwards repair mode', async () => {
  const calls = []
  const app = appStore(async (command, args) => {
    calls.push({ command, args })
    if (command === 'start_runtime_core_update') return true
    if (command === 'runtime_info') return { ready: true }
    if (command === 'runtime_core_versions' || command === 'get_env_info') return {}
    throw new Error(`unexpected ${command}`)
  })

  const taskId = await app.updateRuntimeCore('cuda', 'pypi', 'zh-CN', {
    pythonPath: 'D:/runtime/cuda/Scripts/python.exe',
    repairDependencies: true,
  })

  assert.equal(app.runtimeCoreUpdateMode, 'repair')
  assert.deepEqual(calls[0], {
    command: 'start_runtime_core_update',
    args: {
      payload: {
        taskId,
        backend: 'cuda',
        mirror: 'pypi',
        locale: 'zh-CN',
        channel: 'stable',
        pythonPath: 'D:/runtime/cuda/Scripts/python.exe',
        repairDependencies: true,
      },
    },
  })
  app.handleRuntimeEvent({ type: 'runtime_core_update_finished', taskId, payload: {} })
})

test('queued core-update cancellation skips start IPC and clears its task state', async () => {
  const probe = deferred()
  const calls = []
  const app = appStore(async command => {
    calls.push(command)
    if (command === 'runtime_info') return probe.promise
    if (command === 'runtime_core_versions' || command === 'get_env_info') return {}
    return true
  })

  const running = app.checkRuntimeInfo()
  await Promise.resolve()
  const pending = app.updateRuntimeCore('cpu')
  assert.equal(await app.cancelRuntimeCoreUpdate(), true)
  probe.resolve({ ready: true })
  await running
  await within(pending, 'cancelled core update acknowledgement')
  assert.equal(calls.includes('start_runtime_core_update'), false)
  assert.equal(calls.includes('cancel_runtime_core_update'), false)
  assert.equal(app.runtimeCoreUpdateTaskId, null)
})

test('active core-update cancellation ACK releases the queue when its event is absent', async () => {
  const calls = []
  const app = appStore(async command => {
    calls.push(command)
    if (command === 'start_runtime_core_update' || command === 'cancel_runtime_core_update') return true
    if (command === 'runtime_info') return { ready: true }
    throw new Error(`unexpected ${command}`)
  })

  await within(app.updateRuntimeCore('cpu'), 'core update ACK')
  const query = app.checkRuntimeInfo()
  assert.equal(await app.cancelRuntimeCoreUpdate(), true)
  await within(query, 'query after core cancellation ACK')
  assert.equal(app.runtimeCoreUpdateTaskId, null)
  assert.deepEqual(calls, ['start_runtime_core_update', 'cancel_runtime_core_update', 'runtime_info', 'runtime_info'])
})

test('background start waits for worker-event registration before dispatching', async () => {
  const registered = deferred()
  const calls = []
  const app = appStore(async command => {
    calls.push(command)
    if (command === 'start_runtime_install') return true
    throw new Error(`unexpected ${command}`)
  })
  // appStore restores the default stub, so set the controlled registration after it.
  __setRegisterWorkerEventsForTest(() => registered.promise)

  const start = app.installRuntime('cpu')
  await Promise.resolve()
  assert.deepEqual(calls, [])
  registered.resolve()
  const taskId = await within(start, 'install after event registration')
  assert.deepEqual(calls, ['start_runtime_install'])
  app.handleRuntimeEvent({ type: 'task_cancelled', taskId, payload: {} })
})

test('worker-event registration failure prevents dispatch and releases the queue', async () => {
  const calls = []
  const app = appStore(async command => {
    calls.push(command)
    if (command === 'runtime_info') return { ready: true }
    throw new Error(`unexpected ${command}`)
  })
  __setRegisterWorkerEventsForTest(async () => { throw new Error('listener registration failed') })

  const start = app.installRuntime('cpu')
  const query = app.checkRuntimeInfo()
  await assert.rejects(start, /listener registration failed/)
  await within(query, 'query after registration failure')
  assert.deepEqual(calls, ['runtime_info'])
})

test('local cancellation while worker-event registration is pending dispatches neither start nor cancel', async () => {
  const registered = deferred()
  const calls = []
  const app = appStore(async command => {
    calls.push(command)
    if (command === 'runtime_info') return { ready: true }
    throw new Error(`unexpected ${command}`)
  })
  __setRegisterWorkerEventsForTest(() => registered.promise)

  const start = app.installRuntime('cpu')
  await Promise.resolve()
  assert.equal(await app.cancelRuntimeInstall(), true)
  assert.equal(calls.length, 0)
  registered.resolve()
  await within(start, 'locally cancelled install acknowledgement')
  await within(app.checkRuntimeInfo(), 'query after registration-time cancellation')
  assert.deepEqual(calls, ['runtime_info'])
})

test('a core-update completion received before start ACK releases the queue', async () => {
  const startAck = deferred()
  const calls = []
  const app = appStore(async command => {
    calls.push(command)
    if (command === 'start_runtime_core_update') return startAck.promise
    if (command === 'runtime_info') return { ready: true }
    if (command === 'runtime_core_versions' || command === 'get_env_info') return {}
    throw new Error(`unexpected ${command}`)
  })

  const update = app.updateRuntimeCore('cpu')
  await pause()
  assert.deepEqual(calls, ['start_runtime_core_update'])
  const taskId = app.runtimeCoreUpdateTaskId
  app.handleRuntimeEvent({ type: 'runtime_core_update_finished', taskId, payload: {} })
  startAck.resolve(true)
  await within(update, 'core update ACK after early completion')
  await within(app.checkRuntimeInfo(), 'query after early completion')
  assert.equal(app.runtimeCoreUpdateTaskId, null)
})


test('business task failures leave environment diagnostics healthy', () => {
  const app = appStore(async () => undefined)
  app.envInfo = { pythonVersion: '3.12.10', pymssAvailable: true, torchAvailable: true }
  app.runtimeInfo = { ready: true }
  app.handleWorkerEvent({ type: 'error', taskId: 'bad-input', payload: { code: 'INVALID_INPUT', message: 'Input file does not exist' } })

  assert.equal(app.lastError, 'Input file does not exist')
  assert.equal(app.envError, null)
  const checks = buildDiagnosticChecks({ env: app.envInfo, runtime: app.runtimeInfo, envError: app.envError, connection: 'connected', isMac: false })
  assert.equal(checks.find(check => check.key === 'runtime').state, 'ok')
})

test('a direct environment failure remains separate from later task failures and clears on recovery', async () => {
  let failing = true
  const env = { pythonVersion: '3.12.10', pymssAvailable: true, torchAvailable: true }
  const app = appStore(async command => {
    assert.equal(command, 'get_env_info')
    if (failing) throw new Error('Interpreter failed to start')
    return env
  })
  await assert.rejects(app.checkEnv(), /Interpreter failed to start/)
  assert.equal(app.envError, 'Interpreter failed to start')

  app.handleWorkerEvent({ type: 'error', taskId: 'bad-input', payload: { code: 'INVALID_INPUT', message: 'Input file does not exist' } })
  assert.equal(app.lastError, 'Input file does not exist')
  assert.equal(app.envError, 'Interpreter failed to start')
  failing = false
  await app.checkEnv()
  assert.equal(app.envError, null)
  assert.deepEqual(app.envInfo, env)
})

test('background environment failures clear only when the matching request recovers', async () => {
  const ids = []
  const app = appStore(async (command, args) => {
    assert.equal(command, 'start_env_check')
    ids.push(args.requestId)
  })
  await app.checkEnvInBackground()
  app.handleWorkerEvent({ type: 'error', requestId: ids[0], payload: { code: 'ENV_CHECK_FAILED', message: 'Environment import failed' } })
  assert.equal(app.envError, 'Environment import failed')

  await app.checkEnvInBackground()
  assert.equal(app.envError, null)
  app.handleWorkerEvent({ type: 'error', requestId: ids[0], payload: { code: 'ENV_CHECK_FAILED', message: 'Obsolete failure' } })
  assert.equal(app.envError, null)
  assert.equal(app.envLoading, true)
  app.handleWorkerEvent({ type: 'env_info', requestId: ids[1], payload: { pythonVersion: '3.12.10' } })
  assert.equal(app.envError, null)
  assert.equal(app.envLoading, false)
})

test('background environment listener failures remain visible in environment diagnostics', async () => {
  const app = appStore(async () => assert.fail('no worker request should be sent'))
  __setRegisterWorkerEventsForTest(async () => { throw new Error('Listener registration failed') })
  await assert.rejects(app.checkEnvInBackground(), /Listener registration failed/)
  assert.equal(app.envError, 'Listener registration failed')
  assert.equal(app.envLoading, false)
})

const gpuReport = {
  probeVersion: 1, profileId: 'win-rocm721', baseFingerprint: 'base-a', targetFingerprint: 'target-a',
  checkedAt: '2026-11-07T00:00:00Z', cacheReusable: false, status: 'partial',
  deviceCapabilities: [{ index: 0, name: 'AMD Radeon', gfx: 'gfx1031', basicAvailable: true,
    modes: [{ mode: 'miopen', status: 'partial', basicAvailable: true,
      checks: [{ id: 'tensor', status: 'passed', requiredForBasic: true }, { id: 'attention', status: 'failed', requiredForBasic: false }] }] }],
}

test('GPU diagnostics use the runtime queue and leave dependency health intact on optional failure', async () => {
  const calls = []
  const app = appStore(async (command, args) => {
    calls.push({ command, args })
    if (command === 'start_runtime_gpu_probe') return true
    if (command === 'runtime_info') return { ready: true }
    throw new Error(`unexpected ${command}`)
  })
  app.runtimeInfo = { ready: true, installedBackend: 'rocm', installedEnvironments: [{ backend: 'rocm', health: 'ready' }] }
  const taskId = await app.startRuntimeGpuProbe({ includeFp16: true })
  assert.equal(app.runtimeGpuProbeStatus, 'running')
  const query = app.checkRuntimeInfo()
  await Promise.resolve()
  assert.deepEqual(calls.map(call => call.command), ['start_runtime_gpu_probe'])
  app.handleRuntimeEvent({ type: 'runtime_gpu_probe_stage', taskId, payload: { stage: 'operators', message: 'Checking operators' } })
  assert.equal(app.runtimeGpuProbeStage, 'Checking operators')
  app.handleRuntimeEvent({ type: 'runtime_gpu_probe_finished', taskId, payload: gpuReport })
  assert.equal(app.runtimeGpuProbeStatus, 'success')
  assert.equal(app.runtimeInfo.ready, true)
  assert.equal(app.runtimeInfo.installedEnvironments[0].health, 'ready')
  assert.equal(runtimeGpuStatus(app.runtimeGpuProbeReport), 'limited')
  assert.equal(calls[0].args.payload.includeFp16, true)
  await within(query, 'query after GPU diagnostic')
  app.$dispose()
})

test('GPU diagnostics cancellation waits for acknowledgement then releases queued queries', async () => {
  const ack = deferred()
  const app = appStore(async command => {
    if (command === 'start_runtime_gpu_probe') return true
    if (command === 'cancel_runtime_gpu_probe') return ack.promise
    if (command === 'runtime_info') return { ready: true }
    throw new Error(`unexpected ${command}`)
  })
  await app.startRuntimeGpuProbe()
  const query = app.checkRuntimeInfo()
  const cancel = app.cancelRuntimeGpuProbe()
  await Promise.resolve()
  assert.equal(app.runtimeGpuProbeStatus, 'running')
  ack.resolve(true)
  assert.equal(await cancel, true)
  assert.equal(app.runtimeGpuProbeStatus, 'cancelled')
  assert.equal(app.runtimeGpuProbeReport, null)
  await within(query, 'query after GPU cancellation')
  app.$dispose()
})

test('GPU diagnostic error and late completions remain isolated from installation health', async () => {
  const app = appStore(async command => command === 'runtime_info' ? { ready: true } : true)
  app.runtimeInfo = { ready: true }
  const taskId = await app.startRuntimeGpuProbe()
  app.handleRuntimeEvent({ type: 'error', taskId, payload: { code: 'ROCM_PROBE_FAILED', message: 'The isolated GPU diagnostic could not be started' } })
  assert.equal(app.runtimeGpuProbeStatus, 'error')
  assert.equal(app.runtimeGpuProbeError.code, 'ROCM_PROBE_FAILED')
  assert.equal(app.runtimeInfo.ready, true)
  app.handleRuntimeEvent({ type: 'runtime_gpu_probe_finished', taskId, payload: gpuReport })
  assert.equal(app.runtimeGpuProbeReport, null)
  await within(app.checkRuntimeInfo(), 'query after GPU failure')
  app.$dispose()
})

test('GPU diagnostics with no AMD hardware are unavailable while an absent or cancelled report is unverified', () => {
  assert.equal(runtimeGpuStatus(null), 'unverified')
  assert.equal(runtimeGpuStatus({ ...gpuReport, status: 'cancelled' }), 'unverified')
  assert.equal(runtimeGpuStatus({ ...gpuReport, status: 'unavailable', deviceCapabilities: [] }), 'unavailable')
  assert.equal(runtimeGpuStatus({ ...gpuReport, status: 'completed', deviceCapabilities: [{ ...gpuReport.deviceCapabilities[0], modes: [] }] }), 'available')
})

test('a GPU report cannot claim the capabilities of another profile or runtime fingerprint', () => {
  const environment = { profileId: 'win-rocm721', baseFingerprint: 'base-a', targetFingerprint: 'target-a' }
  assert.equal(runtimeGpuReportForEnvironment(gpuReport, environment), gpuReport)
  assert.equal(runtimeGpuReportForEnvironment(gpuReport, { ...environment, profileId: 'win-rocm100' }), undefined)
  assert.equal(runtimeGpuReportForEnvironment(gpuReport, { ...environment, baseFingerprint: 'base-b' }), undefined)
  assert.equal(runtimeGpuReportForEnvironment(gpuReport, { ...environment, targetFingerprint: 'target-b' }), undefined)
})

test('ROCm reinstall forwards the concrete previous-version replacement authorization', async () => {
  const calls = []
  const app = appStore(async (command, args) => { calls.push({ command, args }); return true })
  const taskId = await app.installRuntime('rocm', 'pypi', 'zh-CN', { replacePrevious: true })
  assert.equal(calls[0].args.payload.replacePrevious, true)
  app.handleRuntimeEvent({ type: 'task_cancelled', taskId })
  app.$dispose()
})

test('environment rollback holds the runtime queue until completion and invalidates diagnostic results', async () => {
  const calls = []
  const app = appStore(async command => {
    calls.push(command)
    if (command === 'runtime_info') return { ready: true, environmentRollbackAvailable: true }
    if (command === 'runtime_env_sizes') return { sizes: { rocm: 100 } }
    return true
  })
  app.runtimeGpuProbeReport = gpuReport
  const taskId = await app.rollbackRuntime()
  const query = app.checkRuntimeInfo()
  await Promise.resolve()
  assert.deepEqual(calls, ['start_runtime_rollback'])
  app.handleRuntimeEvent({ type: 'runtime_rollback_finished', taskId, payload: {} })
  assert.equal(app.runtimeMaintenanceStatus, 'success')
  assert.equal(app.runtimeGpuProbeReport, null)
  await within(query, 'query after ROCm rollback')
  app.$dispose()
})

test('recovery retains structured errors and can retry without blocking future runtime reads', async () => {
  let fail = true
  const app = appStore(async command => {
    if (command === 'recover_runtime' && fail) throw { code: 'RUNTIME_RECOVERY_FAILED', message: 'File is busy', recoverable: true }
    if (command === 'runtime_info') return { ready: true }
    if (command === 'runtime_env_sizes') return { sizes: {} }
    return {}
  })
  await assert.rejects(app.recoverRuntime(), value => value.code === 'RUNTIME_RECOVERY_FAILED')
  assert.equal(app.runtimeMaintenanceStatus, 'error')
  assert.equal(app.runtimeMaintenanceError.diagnostics.recoverable, true)
  fail = false
  await app.recoverRuntime()
  assert.equal(app.runtimeMaintenanceStatus, 'success')
  assert.equal(app.runtimeMaintenanceError, null)
  await within(app.checkRuntimeInfo(), 'query after recovery retry')
  app.$dispose()
})

test('runtime-info recovery failures preserve their code for the retry recovery entry', async () => {
  const app = appStore(async () => { throw { code: 'RUNTIME_RECOVERY_FAILED', message: 'File is busy' } })
  await assert.rejects(app.checkRuntimeInfo())
  assert.equal(app.runtimeInfoFailure.code, 'RUNTIME_RECOVERY_FAILED')
  app.$dispose()
})


test('a cancelled GPU report received as a terminal completion shows cancellation and releases the queue', async () => {
  const app = appStore(async command => command === 'runtime_info' ? { ready: true } : true)
  const taskId = await app.startRuntimeGpuProbe()
  app.handleRuntimeEvent({ type: 'runtime_gpu_probe_finished', taskId, payload: { ...gpuReport, status: 'cancelled' } })
  assert.equal(app.runtimeGpuProbeStatus, 'cancelled')
  assert.equal(app.runtimeGpuProbeReport, null)
  await within(app.checkRuntimeInfo(), 'query after cancelled GPU completion')
  app.$dispose()
})

test('queued GPU cancellation skips dispatch and rollback cancellation uses the runtime-install cancellation route', async () => {
  const pending = deferred()
  const calls = []
  const app = appStore(async command => {
    calls.push(command)
    if (command === 'runtime_info') return pending.promise
    return true
  })
  const query = app.checkRuntimeInfo()
  const gpu = app.startRuntimeGpuProbe()
  assert.equal(await app.cancelRuntimeGpuProbe(), true)
  pending.resolve({ ready: true })
  await query
  await gpu
  assert.equal(calls.includes('start_runtime_gpu_probe'), false)
  await app.rollbackRuntime()
  assert.equal(await app.cancelRuntimeMaintenance(), true)
  assert.equal(app.runtimeMaintenanceStatus, 'cancelled')
  assert.equal(calls.includes('cancel_runtime_install'), true)
  await within(app.checkRuntimeInfo(), 'query after rollback cancellation')
  app.$dispose()
})


test('a cached GPU report with matching profile and unknown driver remains visible as history but unverified', () => {
  const environment = { profileId: 'win-rocm721', baseFingerprint: 'base-a', targetFingerprint: 'target-a' }
  const report = { ...gpuReport, fromCache: true, matchesCurrentRuntime: true, status: 'completed', cacheReusable: false,
    deviceCapabilities: [{ ...gpuReport.deviceCapabilities[0], driverVersion: 'unknown', modes: [] }] }
  assert.equal(runtimeGpuReportForEnvironment(report, environment), report, 'history remains available in the modal')
  assert.equal(runtimeGpuStatus(report), 'unverified', 'matching base metadata does not validate an unknown cached driver')
  assert.equal(runtimeGpuStatus({ ...report, fromCache: false }), 'available', 'an explicit fresh check can describe this session')
  assert.equal(runtimeGpuStatus({ ...report, cacheReusable: true }), 'available')
  assert.equal(runtimeGpuReportForEnvironment({ ...report, matchesCurrentRuntime: false }, environment), undefined)
})


test('runtime disk measurement exposes saved ROCm version usage and clears unknown legacy responses', async () => {
  let response = { sizes: { rocm: 5368709120 }, environmentRollbackBytes: 2684354560 }
  const app = appStore(async command => {
    assert.equal(command, 'runtime_env_sizes')
    return response
  })
  assert.equal(app.runtimeRollbackBytes, null)
  await app.loadRuntimeEnvSizes()
  assert.equal(app.runtimeRollbackBytes, 2684354560)
  assert.deepEqual(app.runtimeEnvSizes, { rocm: 5368709120 })
  response = { sizes: { rocm: 5368709120 } }
  await app.loadRuntimeEnvSizes()
  assert.equal(app.runtimeRollbackBytes, null)
  response = { sizes: {}, environmentRollbackBytes: 0 }
  await app.loadRuntimeEnvSizes()
  assert.equal(app.runtimeRollbackBytes, 0)
  response = { sizes: {}, environmentRollbackBytes: -1 }
  await app.loadRuntimeEnvSizes()
  assert.equal(app.runtimeRollbackBytes, null)
  app.$dispose()
})

test('hardware inventory uses the runtime query queue without a Torch index payload', async () => {
  const calls = []
  const inventory = { schemaVersion: 1, platform: 'win32', devices: [{ id: 'pci-stable', vendor: 'amd', name: 'AMD', gfx: 'gfx1100', architectureSource: 'native', architectureConfidence: 'confirmed' }], profiles: [], errors: [] }
  const app = appStore(async (command, args) => {
    calls.push([command, args])
    return command === 'runtime_hardware_inventory' ? inventory : { ready: true }
  })
  const [result] = await Promise.all([app.loadRuntimeHardwareInventory(), app.checkRuntimeInfo()])
  assert.deepEqual(result, inventory)
  assert.equal(app.runtimeHardwareInventory.devices[0].id, 'pci-stable')
  assert.equal(app.runtimeHardwareInventoryLoading, false)
  assert.equal(calls[0][0], 'runtime_hardware_inventory')
  assert.deepEqual(calls[0][1], {})
  assert.equal(calls[1][0], 'runtime_info')
})

test('ROCm plan and install forward target actions and all expected state guards through existing IPC', async () => {
  const calls = []
  const target = { profileId: 'multi', action: 'addTargets', targets: ['gfx1030'], selectedDeviceIds: ['hip-pci:0000:03:00.0', 'pnp:hash'], acceptPreview: true,
    expectedProfileId: 'multi', expectedProfileRevision: 2, expectedBaseFingerprint: 'host', expectedTargetFingerprint: 'device' }
  const app = appStore(async (command, args) => {
    calls.push([command, args])
    if (command === 'runtime_install_plan') return { backend: 'rocm', installationEnabled: true, ...target }
    return undefined
  })
  await app.runtimeInstallPlan('rocm', target)
  const taskId = await app.installRuntime('rocm', 'auto', 'zh-CN', target)
  assert.deepEqual(calls[0], ['runtime_install_plan', { payload: { backend: 'rocm', ...target } }])
  assert.deepEqual(calls[1], ['start_runtime_install', { payload: { taskId, backend: 'rocm', mirror: 'auto', locale: 'zh-CN', source: 'modelscope', ...target } }])
  app.handleRuntimeEvent({ type: 'runtime_install_finished', taskId, payload: { backend: 'rocm', activated: false } })
  await pause()
})

test('GPU activation failures preserve the previous active runtime and the diagnostic result', async () => {
  const original = { backend: 'cpu', health: 'ready', pythonPath: 'D:/cpu/python.exe' }
  const app = appStore(async command => command === 'runtime_info' ? { installedBackend: 'cpu', installState: original, installedEnvironments: [original] } : undefined)
  app.runtimeInfo = { installedBackend: 'cpu', installState: original, installedEnvironments: [original] }
  const taskId = await app.installRuntime('rocm')
  const activationValidation = { status: 'failed', reason: 'probeUnavailable', message: 'No compatible device', devices: [] }
  app.handleRuntimeEvent({ type: 'runtime_install_finished', taskId, payload: { backend: 'rocm', activated: false, state: original, activationValidation, preparedState: { retained: false } } })
  assert.equal(app.runtimeInstallStatus, 'success')
  assert.deepEqual(app.runtimeInstallActivationValidation, activationValidation)
  assert.equal(app.runtimeInfo.installedBackend, 'cpu')
  await pause()
})

test('runtime installation IPC strips session identities and canonicalizes the physical device selection', async () => {
  const calls = []
  const app = appStore(async (command, args) => {
    calls.push([command, args])
    if (command === 'runtime_install_plan') return { backend: 'rocm', installationEnabled: true, ...args.payload }
    return undefined
  })
  const selection = { selectedDeviceIds: ['pnp:second', 'session:unreliable', 'hip-pci:0000:03:00.0', 'pnp:second'] }
  await app.runtimeInstallPlan('rocm', selection)
  const taskId = await app.installRuntime('rocm', 'auto', 'en', selection)
  assert.deepEqual(calls[0][1].payload.selectedDeviceIds, ['hip-pci:0000:03:00.0', 'pnp:second'])
  assert.deepEqual(calls[1][1].payload.selectedDeviceIds, ['hip-pci:0000:03:00.0', 'pnp:second'])
  assert.deepEqual(selection.selectedDeviceIds, ['pnp:second', 'session:unreliable', 'hip-pci:0000:03:00.0', 'pnp:second'])
  app.handleRuntimeEvent({ type: 'runtime_install_finished', taskId, payload: { backend: 'rocm', activated: false } })
  await pause()
})

test('runtime activation forwards an explicit physical selection and preserves omitted versus empty choices', async () => {
  const calls = []
  const app = appStore(async (command, args) => {
    if (command === 'activate_runtime') calls.push(args.payload)
    if (command === 'runtime_info') return { platform: 'win32', ready: true, torchBackend: 'rocm', installedBackend: 'rocm', acceleratorAvailable: true }
    if (command === 'get_env_info') return { torchAvailable: true, pymssAvailable: true }
    return undefined
  })
  await app.activateRuntime('rocm', { selectedDeviceIds: ['session:unknown', 'hip-pci:0000:04:00.0', 'hip-pci:0000:04:00.0'] }, { refreshCoreVersions: false })
  await app.activateRuntime('rocm', { selectedDeviceIds: [] }, { refreshCoreVersions: false })
  await app.activateRuntime('rocm', {}, { refreshCoreVersions: false })
  assert.deepEqual(calls[0].selectedDeviceIds, ['hip-pci:0000:04:00.0'])
  assert.deepEqual(calls[1].selectedDeviceIds, [])
  assert.equal(Object.hasOwn(calls[2], 'selectedDeviceIds'), false)
})

test('removing the active registered environment activates the only remaining installed one', async () => {
  const calls = []
  let removed = false
  const app = appStore(async (command, args) => {
    calls.push(command === 'activate_runtime' ? `${command}:${args.payload.backend}:${args.payload.onlyIfNoActive}` : command)
    if (command === 'remove_external_runtime') {
      removed = true
      return { wasActive: true }
    }
    if (command === 'runtime_info') {
      return removed
        ? { platform: 'win32', ready: false, installedEnvironments: [{ backend: 'cpu', pythonPath: 'C:/envs/cpu/python.exe', health: 'ready' }] }
        : { platform: 'win32', ready: true, installedBackend: 'external', installedEnvironments: [{ backend: 'external', pythonPath: '/opt/env/bin/python' }] }
    }
    if (command === 'activate_runtime') return true
    if (command === 'get_env_info' || command === 'runtime_core_versions') return {}
    throw new Error(`unexpected ${command}`)
  })
  await app.checkRuntimeInfo()
  assert.equal(app.externalRuntimeActive, true)
  await within(app.removeExternalRuntime(), 'removal')
  assert.ok(calls.includes('activate_runtime:cpu:true'), calls.join(', '))
})

test('a registration reports success once the environment list includes it and cannot be cancelled while activating', async () => {
  const info = deferred()
  const calls = []
  const app = appStore(async command => {
    calls.push(command)
    if (command === 'start_external_runtime_install' || command === 'cancel_runtime_install') return true
    if (command === 'runtime_info') return info.promise
    if (command === 'get_env_info' || command === 'runtime_core_versions') return {}
    throw new Error(`unexpected ${command}`)
  })
  const taskId = await within(app.installExternalRuntime('/opt/env/bin/python', ''), 'install ACK')
  app.handleRuntimeEvent({ type: 'external_runtime_stage', taskId, payload: { stage: 'activate' } })
  assert.equal(await app.cancelExternalRuntimeInstall(), false)
  app.handleRuntimeEvent({ type: 'external_runtime_installed', taskId, payload: {} })
  await pause()
  assert.equal(app.externalRuntimeStatus, 'running')
  info.resolve({ platform: 'win32', ready: true, installedBackend: 'external', installedEnvironments: [{ backend: 'external', pythonPath: '/opt/env/bin/python' }] })
  await pause()
  await pause()
  assert.equal(app.externalRuntimeStatus, 'success')
  assert.equal(app.externalRuntime?.pythonPath, '/opt/env/bin/python')
  assert.equal(calls.includes('cancel_runtime_install'), false)
})

test('registration requires a matching active external interpreter and retry only reads runtime info', async () => {
  const env = { backend: 'external', pythonPath: 'C:/Env/python.exe' }
  const ready = { platform: 'win32', installedBackend: 'external', ready: true, installedEnvironments: [env] }
  for (const initial of [Error('query failed'), { ...ready, installedEnvironments: [] },
    { ...ready, ready: false }, { ...ready, installedBackend: 'cpu' },
    { ...ready, installedEnvironments: [{ ...env, health: 'broken' }] },
    { ...ready, installedEnvironments: [{ ...env, pythonPath: 'C:/another/python.exe' }] }]) {
    const calls = []
    let result = initial
    const app = appStore(async command => {
      calls.push(command)
      if (command === 'runtime_info') {
        if (result instanceof Error) throw result
        return result
      }
      if (command === 'start_external_runtime_install') return true
      if (command === 'get_env_info' || command === 'runtime_core_versions') return {}
      throw Error(command)
    })
    const taskId = await app.installExternalRuntime('~/alias', '')
    app.handleRuntimeEvent({ type: 'external_runtime_installed', taskId, payload: { state: { pythonPath: 'c:/env/PYTHON.EXE' } } })
    await pause()
    await pause()
    assert.equal(app.externalRuntimeStatus, 'error')
    assert.equal(app.externalRuntimeNeedsCheck, true)
    if (initial instanceof Error) assert.match(app.externalRuntimeError.message, /query failed/)
    result = ready
    const before = calls.length
    await app.verifyExternalRuntime()
    assert.deepEqual(calls.slice(before), ['runtime_info'])
    assert.equal(app.externalRuntimeStatus, 'success')
    assert.equal(app.externalRuntimeNeedsCheck, false)
    assert.equal(calls.filter(command => command === 'start_external_runtime_install').length, 1)
  }
})

for (const version of ['2.4.1', '2.6.0']) {
  test(`an unconfirmed registration cannot be dismissed and only the verified interpreter is compared (${version})`, async () => {
    const info = (path, pymssVersion) => {
      const env = { backend: 'external', pythonPath: path, pymssVersion }
      return { platform: 'win32', ready: true, installedBackend: 'external', pymssVersion, installState: env, installedEnvironments: [env] }
    }
    let current = info('C:/A/python.exe', '2.4.1')
    let unavailable = false
    const compared = []
    let installations = 0
    const app = appStore(async (command, args) => {
      if (command === 'start_external_runtime_install') { installations++; return true }
      if (command === 'runtime_info') {
        if (unavailable) throw Error('query timed out')
        return current
      }
      if (command === 'runtime_core_versions') {
        const installed = args.payload.versions.pymss
        compared.push(installed)
        return { packages: { pymss: { currentVersion: installed, latestVersion: '2.6.0', updateAvailable: installed !== '2.6.0' } } }
      }
      if (command === 'get_env_info') return {}
      throw Error(command)
    })
    await app.checkRuntimeInfo()
    await app.ensureRuntimeCoreVersions()
    compared.length = 0
    const taskId = await app.installExternalRuntime('C:/B/python.exe', '')
    current = info('C:/B/python.exe', version)
    unavailable = true
    app.handleRuntimeEvent({ type: 'external_runtime_installed', taskId, payload: { state: current.installState } })
    await pause()
    await pause()
    assert.equal(app.externalRuntimeNeedsCheck, true)
    app.clearExternalRuntimeResult()
    assert.equal(app.externalRuntimeNeedsCheck, true)
    assert.equal(app.externalRuntimeStatus, 'error')
    assert.equal(app.externalRuntimeActive, false)
    await app.ensureRuntimeCoreVersions()
    assert.deepEqual(compared, [])
    assert.equal(app.runtimeCoreVersions, null)
    unavailable = false
    await app.verifyExternalRuntime()
    await app.ensureRuntimeCoreVersions()
    assert.equal(app.externalRuntimeActive, true)
    assert.equal(app.externalRuntime.pythonPath, 'C:/B/python.exe')
    assert.equal(app.runtimeCoreVersions.packages.pymss.currentVersion, version)
    assert.deepEqual(compared, [version])
    assert.equal(installations, 1)
    app.$dispose()
  })
}

// Exercise the Settings page watchers against the live store, including the interval
// between invalidating an old runtime and receiving the new runtime_info result.
function runtimePage(app) {
  const source = readFileSync(new URL('../src/views/SettingsView.vue', import.meta.url), 'utf8')
  const script = source.match(/<script setup lang="ts">([\s\S]*?)<\/script>/)[1]
  const parsed = ts.createSourceFile('SettingsView.ts', script, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const declarations = parsed.statements.filter(node =>
    ts.isFunctionDeclaration(node) && ['refreshRuntimeStatus', 'refreshRuntimeCoreVersions', 'detectRuntime', 'checkAllUpdates'].includes(node.name?.text)
    || ts.isVariableStatement(node) && node.declarationList.declarations.some(d => ['runtimeInstalling', 'runtimeCoreUpdating', 'checkTargets'].includes(d.name.getText(parsed)))
    || ts.isExpressionStatement(node) && node.getText(parsed).startsWith('watch(') && node.getText(parsed).includes('refreshRuntimeCoreVersions('))
  const body = declarations.map(node => node.getText(parsed)).join('\n')
  const code = ts.transpileModule(body, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  const notifications = []
  const message = { success: x => notifications.push(x), warning: x => notifications.push(x), error: x => notifications.push(x) }
  const scope = effectScope()
  const activeSection = ref('general')
  const updates = {}
  const availability = useUpdateAvailability(app, updates)
  const methods = scope.run(() => vm.runInNewContext(code + '\n;({detect: detectRuntime, checkTargets, checkAllUpdates})', {
    app, activeSection, computed, watch, runtimeManualChecking: ref(false), runtimeBusy: ref(false),
    updates, updateSupported: ref(false), updateChecking: ref(false), availability,
    message, t: key => key, Promise,
  }))
  activeSection.value = 'runtime'
  const button = source.match(/<n-button\b[^>]*@click="checkAllUpdates"[^>]*>/)[0]
  const renderButton = compile(button.replace('<n-button', '<button') + '</button>')
  const checkButton = () => renderButton({
    updateSupported: false, availability: availability.value, checkingUpdates: false,
    checkTargets: methods.checkTargets.value, checkAllUpdates: methods.checkAllUpdates,
  }, [])
  return { ...methods, checkButton, activeSection, notifications, stop: () => scope.stop() }
}

for (const operation of ['remove-inactive', 'install', 'prepare-only']) {
  test(`the runtime page compares the refreshed interpreter once after ${operation}`, async t => {
    const cpu = { backend: 'cpu', pythonPath: 'C:/cpu/python.exe', pymssVersion: '2.6.0' }
    const external = { backend: 'external', pythonPath: 'C:/external/python.exe', pymssVersion: '2.4.1' }
    const info = (active, environments) => ({
      platform: 'win32', ready: true, installedBackend: active.backend, installState: active,
      pymssVersion: active.pymssVersion, installedEnvironments: environments,
    })
    const initial = operation === 'remove-inactive' ? info(cpu, [cpu, external]) : info(external, [external])
    const next = operation === 'remove-inactive' ? info(cpu, [cpu]) : info(operation === 'install' ? cpu : external, [cpu, external])
    const refreshed = deferred()
    const calls = []
    let changing = false
    const app = appStore(async (command, args) => {
      if (command === 'runtime_info') return changing ? refreshed.promise : initial
      if (command === 'start_runtime_install') return true
      if (command === 'remove_external_runtime') return { wasActive: false }
      if (command === 'get_env_info' || command === 'runtime_env_sizes') return { platform: 'win32' }
      if (command === 'runtime_core_versions') {
        const currentVersion = args.payload.versions.pymss
        calls.push(currentVersion)
        return { packages: { pymss: { currentVersion, latestVersion: '2.6.0' } } }
      }
      throw Error(command)
    })
    await app.checkRuntimeInfo()
    const page = runtimePage(app)
    t.after(() => { page.stop(); app.$dispose() })
    await nextTick()
    await pause()
    assert.deepEqual(calls, [initial.pymssVersion])
    calls.length = 0
    changing = true
    let removing
    if (operation === 'remove-inactive') removing = app.removeExternalRuntime()
    else {
      const taskId = await app.installRuntime('cpu')
      app.handleRuntimeEvent({ type: 'runtime_install_started', taskId, payload: { backend: 'cpu', logPath: 'install.log' } })
      await nextTick()
      await pause()
      app.handleRuntimeEvent({ type: 'runtime_install_finished', taskId, payload: {
        state: cpu, activated: operation === 'install',
      } })
    }
    await pause()
    const early = [...calls]
    refreshed.resolve(next)
    await removing
    await pause()
    await app.ensureRuntimeCoreVersions()
    assert.deepEqual(early, [])
    assert.deepEqual(calls, [next.pymssVersion])
    assert.equal(app.runtimeCoreVersions.packages.pymss.currentVersion, next.pymssVersion)
  })
}

for (const supported of [true, false]) {
  test(`update button retries failed install detection and respects core support (${supported})`, async t => {
    const versions = []
    const cpu = { backend: 'cpu', pythonPath: 'C:/cpu/python.exe', pymssVersion: '2.6.0', coreUpdateSupported: supported }
    let active = { backend: 'external', pythonPath: 'C:/external/python.exe', pymssVersion: '2.4.1' }
    let reads = 0
    const app = appStore(async (command, args) => {
      if (command === 'runtime_info') {
        reads++
        if (!active) throw Error('query timed out')
        return { platform: 'win32', ready: true, installedBackend: active.backend, installState: active, installedEnvironments: [active] }
      }
      if (command === 'start_runtime_install') return true
      if (command === 'get_env_info' || command === 'runtime_env_sizes') return { platform: 'win32' }
      if (command === 'runtime_core_versions') {
        versions.push(args.payload.versions.pymss)
        return { packages: {} }
      }
      throw Error(command)
    })
    await app.checkRuntimeInfo()
    const page = runtimePage(app)
    t.after(() => { page.stop(); app.$dispose() })
    await nextTick()
    await pause()
    const taskId = await app.installRuntime('cpu')
    active = null
    app.handleRuntimeEvent({ type: 'runtime_install_finished', taskId, payload: { state: cpu, activated: true } })
    await pause()
    assert.match(app.runtimeInfoError, /timed out/)
    page.activeSection.value = 'updates'
    await nextTick()
    const before = reads
    versions.length = 0
    active = cpu
    const button = page.checkButton()
    assert.equal(button.type, 'button')
    assert.equal(button.props.disabled, false)
    button.props.onClick()
    await pause()
    assert.equal(reads, before + 1)
    assert.equal(app.runtimeInfoError, '')
    assert.equal(page.checkTargets.value.core, supported)
    assert.equal(page.checkButton().type === 'button', supported)
    assert.deepEqual(versions, supported ? ['2.6.0'] : [])
  })
}

for (const mode of ['repair', 'rollback']) {
  test(`the runtime page waits for ${mode} to finish before comparing the active core`, async t => {
    const versions = []
    const cpu = { backend: 'cpu', pythonPath: 'C:/cpu/python.exe', pymssVersion: '2.6.0' }
    const app = appStore(async (command, args) => {
      if (command === 'runtime_info') return {
        platform: 'win32', ready: true, installedBackend: 'cpu', installState: cpu, installedEnvironments: [cpu],
      }
      if (command === 'start_runtime_core_update') return true
      if (command === 'runtime_core_versions') {
        versions.push(args.payload.versions.pymss)
        return { packages: {} }
      }
      if (command === 'get_env_info' || command === 'runtime_env_sizes') return { platform: 'win32' }
      throw Error(command)
    })
    await app.checkRuntimeInfo()
    const page = runtimePage(app)
    t.after(() => { page.stop(); app.$dispose() })
    await nextTick()
    await pause()
    versions.length = 0
    const taskId = await app.updateRuntimeCore('cpu', 'auto', '', { mode })
    app.handleRuntimeEvent({ type: 'runtime_core_update_started', taskId, payload: { mode, logPath: 'core.log' } })
    await nextTick()
    await pause()
    const early = [...versions]
    cpu.pymssVersion = '2.5.0'
    app.handleRuntimeEvent({ type: 'runtime_core_update_finished', taskId, payload: { state: cpu } })
    await pause()
    assert.deepEqual(early, [])
    assert.deepEqual(versions, ['2.5.0'])
  })
}

for (const failure of ['timeout', 'stale']) {
  test(`switching to a registered interpreter hides the old update until confirmed after ${failure}`, async t => {
    const cpu = { backend: 'cpu', pythonPath: 'C:/CPU/python.exe', pymssVersion: '2.3.0', manifestVersion: '2026.10.2' }
    const external = { backend: 'external', pythonPath: 'C:/B/python.exe', initScript: 'C:/B/env.bat', pymssVersion: '2.4.1' }
    let activations = 0, ready = false
    const compared = []
    const app = appStore(async (command, args) => {
      if (command === 'activate_runtime') {
        activations++
        return { backend: 'external', pythonPath: external.pythonPath, logPath: 'install.log' }
      }
      if (command === 'runtime_info') {
        if (activations && !ready && failure === 'timeout') throw Error('runtime info timed out')
        const selected = ready ? external : cpu
        return { platform: 'win32', ready: true, manifestVersion: cpu.manifestVersion,
          installedBackend: selected.backend, installState: selected, installedEnvironments: [cpu, external] }
      }
      if (command === 'get_env_info') return { ...external, platform: 'win32', torchAvailable: true }
      if (command === 'runtime_core_versions') {
        const currentVersion = args.payload.versions.pymss
        compared.push(currentVersion)
        return { packages: { pymss: { currentVersion, latestVersion: '2.5.0', updateAvailable: true } } }
      }
      throw Error(command)
    })
    t.after(() => app.$dispose())
    await app.checkRuntimeInfo()
    await app.loadRuntimeCoreVersions()
    const update = useUpdateAvailability(app, { hasUpdate: false })
    assert.equal(update.value.core, true)
    await app.activateExternalRuntime()
    assert.equal(app.externalRuntimeNeedsCheck, true)
    assert.equal(app.externalRuntimeActive, false)
    assert.equal(app.externalRuntimeError.code, 'EXTERNAL_RUNTIME_ACTIVATION_UNCONFIRMED')
    assert.equal(app.pendingExternalRuntime.initScript, external.initScript)
    assert.equal(app.pendingExternalRuntime.logPath, 'install.log')
    assert.equal(app.runtimeCoreVersions, null)
    assert.equal(update.value.env, undefined)
    assert.equal(update.value.core, false)
    await app.ensureRuntimeCoreVersions()
    assert.deepEqual(compared, ['2.3.0'])
    ready = true
    await app.verifyExternalRuntime()
    await app.ensureRuntimeCoreVersions()
    assert.equal(app.externalRuntimeActive, true)
    assert.equal(app.externalRuntimeNeedsCheck, false)
    assert.equal(update.value.env.pythonPath, external.pythonPath)
    assert.deepEqual(compared, ['2.3.0', '2.4.1'])
    assert.equal(activations, 1)
  })
}

test('an unsuccessful activation leaves the previous runtime and version comparison intact', async t => {
  const app = appStore(async command => {
    if (command === 'activate_runtime') throw Error('Interpreter unavailable')
    throw Error(command)
  })
  t.after(() => app.$dispose())
  app.runtimeInfo = { platform: 'win32', installedBackend: 'cpu' }
  app.runtimeCoreVersions = { packages: { pymss: { currentVersion: '2.3.0' } } }
  await assert.rejects(app.activateExternalRuntime(), /Interpreter unavailable/)
  assert.equal(app.runtimeInfo.installedBackend, 'cpu')
  assert.equal(app.runtimeCoreVersions.packages.pymss.currentVersion, '2.3.0')
  assert.equal(app.externalRuntimeNeedsCheck, false)
})

for (const operation of ['register', 'activate']) {
  test(`device discovery failure cannot keep the previous GPU after external ${operation}`, async () => {
    const cpu = { backend: 'external', pythonPath: 'C:/cpu/python.exe', accelerators: [] }
    let timeout = true
    const app = appStore(async command => {
      if (command === 'runtime_info') return {
        platform: 'win32', ready: true, installedBackend: 'external', installState: cpu, installedEnvironments: [cpu],
      }
      if (command === 'start_external_runtime_install') return true
      if (command === 'activate_runtime') return cpu
      if (command === 'get_env_info') {
        if (timeout) throw Error('device query timed out')
        return { ...cpu, torchAvailable: true }
      }
      throw Error(command)
    })
    const settings = useSettingsStore()
    settings.defaultDevice = 'cuda:1'
    app.envInfo = { platform: 'win32', torchAvailable: true, accelerators: [accelerator('cuda')] }
    try {
      if (operation === 'register') {
        const taskId = await app.installExternalRuntime(cpu.pythonPath, '')
        app.handleRuntimeEvent({ type: 'external_runtime_installed', taskId, payload: { state: cpu } })
        await pause()
      } else {
        await app.activateExternalRuntime()
        assert.equal(app.externalRuntimeStatus, 'idle')
      }
      assert.equal(app.externalRuntimeActive, true)
      assert.match(app.envError, /timed out/)
      assert.equal(app.envInfo, null)
      assert.equal(settings.getRuntimeDeviceConfig(app.envInfo).device, 'auto')
      assert.equal(settings.defaultDevice, 'cuda:1')
      timeout = false
      await app.checkEnv()
      assert.equal(app.envInfo.pythonPath, cpu.pythonPath)
      assert.equal(app.envError, null)
    } finally {
      settings.$dispose()
      app.$dispose()
    }
  })
}

test('top-level detection validates the pending path and reports success only for a match', async t => {
  const state = unconfirmedRegistration()
  const { app, calls } = state
  await state.prepare()
  const page = runtimePage(app)
  t.after(() => { page.stop(); app.$dispose() })
  await nextTick()
  await pause()
  assert.match(app.runtimeInfoError, /query unavailable/)
  assert.equal(page.checkTargets.value.core, false, 'the update button cannot bypass pending activation')
  state.setInfo(state.external('A/python.exe'))
  await page.detect()
  assert.equal(app.externalRuntimeNeedsCheck, true)
  assert.ok(!page.notifications.includes('settings.runtimeDetectSuccess'))
  state.setInfo(state.external('B/python.exe'))
  const start = calls.length
  await page.detect()
  assert.equal(app.externalRuntimeNeedsCheck, false)
  assert.equal(app.externalRuntimeActive, true)
  assert.equal(app.externalRuntimeStatus, 'idle', 'the dialog should not also announce install success')
  assert.equal(page.notifications.at(-1), 'settings.runtimeDetectSuccess')
  assert.equal(calls.slice(start).filter(([command]) => command === 'runtime_info').length, 1)
  assert.equal(calls.filter(([command]) => command === 'start_external_runtime_install').length, 1)
})

function unconfirmedRegistration() {
  const calls = []
  const external = pythonPath => ({
    platform: 'win32', ready: true, installedBackend: 'external',
    installedEnvironments: [{ backend: 'external', pythonPath }],
  })
  let info = external('A/python.exe')
  let startFailure = false
  let wasActive = true
  const app = appStore(async (command, args) => {
    calls.push([command, args?.payload])
    if (command === 'runtime_info') {
      if (info instanceof Error) throw info
      return info
    }
    if (command === 'start_external_runtime_install' && startFailure) throw Error('Cannot launch installer')
    if (command === 'remove_external_runtime') return { wasActive }
    if (command === 'get_env_info' || command === 'runtime_core_versions') return {}
    if (command === 'start_external_runtime_install' || command === 'activate_runtime') return true
    throw Error(command)
  })
  async function register(path) {
    const taskId = await app.installExternalRuntime(path, '')
    app.handleRuntimeEvent({ type: 'external_runtime_installed', taskId, payload: { state: { pythonPath: path } } })
    await pause()
    await pause()
  }
  return {
    app, calls, external, register,
    async prepare() {
      await app.checkRuntimeInfo()
      info = Error('query unavailable')
      await register('B/python.exe')
      assert.equal(app.externalRuntimeNeedsCheck, true)
      assert.equal(app.externalRuntimeActive, false)
    },
    setInfo(value) { info = value },
    failStart() { startFailure = true },
    setActive(active) { wasActive = active },
  }
}

for (const failure of ['start', 'error', 'task_cancelled']) {
  test(`a replacement that fails at ${failure} keeps the previous registration available for verification`, async () => {
    const state = unconfirmedRegistration()
    const { app, calls } = state
    await state.prepare()
    const verificationError = app.externalRuntimeError
    app.clearExternalRuntimeResult()
    if (failure === 'start') {
      state.failStart()
      await assert.rejects(app.installExternalRuntime('C/python.exe', ''), /Cannot launch/)
    } else {
      const taskId = await app.installExternalRuntime('C/python.exe', '')
      assert.equal(app.externalRuntimeActive, false)
      app.handleRuntimeEvent({ type: failure, taskId, payload: { code: 'INSTALL_FAILED', message: 'Cannot install' } })
      await pause()
    }
    assert.equal(app.externalRuntimeNeedsCheck, true)
    assert.equal(app.externalRuntimeActive, false)
    assert.equal(app.pendingExternalRuntime.pythonPath, 'B/python.exe')
    assert.equal(app.externalRuntimeRequest.pythonPath, 'C/python.exe')
    app.clearExternalRuntimeResult()
    assert.equal(app.externalRuntimeRequest.pythonPath, 'B/python.exe')
    assert.equal(app.externalRuntimeError, verificationError)
    assert.equal(app.externalRuntimeStatus, 'error')
    assert.equal(app.externalRuntimeActive, false)
    assert.equal(app.externalRuntimeNeedsCheck, true)
    state.setInfo(state.external('B/python.exe'))
    await app.verifyExternalRuntime()
    assert.equal(app.externalRuntimeStatus, 'success')
    assert.equal(app.externalRuntimeActive, true)
    assert.equal(app.externalRuntime.pythonPath, 'B/python.exe')
    assert.equal(calls.filter(([command]) => command === 'start_external_runtime_install').length, 2)
    app.$dispose()
  })
}

test('a new registration replaces the pending target only after the worker commits', async () => {
  const state = unconfirmedRegistration()
  await state.prepare()
  await state.register('C/python.exe')
  assert.equal(state.app.pendingExternalRuntime.pythonPath, 'C/python.exe')
  state.setInfo(state.external('B/python.exe'))
  await state.app.verifyExternalRuntime()
  assert.equal(state.app.externalRuntimeActive, false)
  state.setInfo(state.external('C/python.exe'))
  await state.app.verifyExternalRuntime()
  assert.equal(state.app.externalRuntimeActive, true)
  assert.equal(state.app.pendingExternalRuntime, null)
  state.app.$dispose()
})

for (const remaining of ['none', 'single', 'multiple', 'offline', 'inactive']) {
  test(`removing an unconfirmed registration uses the worker activation flag and fresh inventory: ${remaining}`, async () => {
    const state = unconfirmedRegistration()
    const { app, calls } = state
    await state.prepare()
    const cpu = { backend: 'cpu', pythonPath: 'cpu/python.exe', health: 'ready' }
    const cuda = { backend: 'cuda', pythonPath: 'cuda/python.exe', health: 'ready' }
    if (remaining === 'inactive') state.setActive(false)
    if (remaining !== 'offline') state.setInfo({
      platform: 'win32', ready: false,
      installedEnvironments: remaining === 'none' ? [] : remaining === 'multiple' ? [cpu, cuda] : [cpu],
    })
    await app.removeExternalRuntime()
    assert.equal(app.externalRuntimeNeedsCheck, false)
    assert.equal(app.externalRuntimeActive, false)
    assert.equal(app.externalRuntime, undefined)
    assert.equal(app.externalRuntimeRequest, null)
    const activated = calls.filter(([command]) => command === 'activate_runtime').map(([, payload]) => payload)
    assert.deepEqual(activated, remaining === 'single' ? [{ backend: 'cpu', pythonPath: cpu.pythonPath, onlyIfNoActive: true }] : [])
    app.$dispose()
  })
}

test('switching away from an unconfirmed registration never compares the previous interpreter', async () => {
  for (const unavailable of [true, false]) {
    const state = unconfirmedRegistration()
    const { app, calls } = state
    await state.prepare()
    if (!unavailable) state.setInfo({ platform: 'win32', ready: true, installedBackend: 'cpu', pymssVersion: '2.6.0' })
    const activation = app.activateRuntime('cpu')
    if (unavailable) await assert.rejects(activation, /query unavailable/)
    else await activation
    assert.equal(app.externalRuntimeActive, false)
    assert.equal(app.externalRuntimeNeedsCheck, false)
    const comparisons = calls.filter(([command]) => command === 'runtime_core_versions')
    assert.deepEqual(comparisons.map(([, payload]) => payload.versions.pymss), unavailable ? [] : ['2.6.0'])
    app.$dispose()
  }
})

test('explicit managed activation supersedes an unconfirmed external registration', async () => {
  const app = appStore(async command => {
    if (command === 'activate_runtime' || command === 'start_external_runtime_install') return true
    if (command === 'runtime_info') return { platform: 'win32', ready: true, installedBackend: 'cpu', installedEnvironments: [] }
    if (command === 'get_env_info' || command === 'runtime_core_versions') return {}
    throw Error(command)
  })
  const taskId = await app.installExternalRuntime('/opt/other/python', '')
  app.handleRuntimeEvent({ type: 'external_runtime_installed', taskId, payload: {} })
  await pause()
  await pause()
  assert.equal(app.externalRuntimeNeedsCheck, true)
  await app.activateRuntime('cpu', {}, { refreshCoreVersions: false })
  assert.equal(app.externalRuntimeNeedsCheck, false)
  assert.equal(app.externalRuntimeStatus, 'idle')
})

test('a registration can be cancelled before activation and reports the cancellation', async () => {
  const app = appStore(async command => {
    if (command === 'start_external_runtime_install' || command === 'cancel_runtime_install') return true
    if (command === 'runtime_info') return { platform: 'win32', ready: true }
    if (command === 'get_env_info' || command === 'runtime_core_versions') return {}
    throw new Error(`unexpected ${command}`)
  })
  const taskId = await within(app.installExternalRuntime('/opt/env/bin/python', ''), 'install ACK')
  app.handleRuntimeEvent({ type: 'external_runtime_stage', taskId, payload: { stage: 'install' } })
  assert.equal(await app.cancelExternalRuntimeInstall(), true)
  assert.equal(app.externalRuntimeStatus, 'error')
  assert.equal(app.externalRuntimeError?.code, 'TASK_CANCELLED')
  await within(app.checkRuntimeInfo(), 'query after cancellation')
})

test('migration reports actual bytes when all, some or none of the models are skipped', async () => {
  installTauriInvoke(async () => true)
  for (const [progress, final, expected] of [[0, 0, 0], [41, 41, 41], [100, 100, 100], [23, undefined, 23], [23, 0, 0]]) {
    setActivePinia(createPinia())
    const settings = useSettingsStore()
    const send = (phase, copiedBytes) => settings.handleWorkerEvent({
      type: 'model_dir_migration_' + phase, taskId: 'migration',
      payload: { totalFiles: 2, totalBytes: 100, completedFiles: 2, copiedBytes, targetModelDir: 'target' },
    })
    await send('progress', progress)
    await send('ready_to_switch', final)
    assert.equal(settings.modelDirMigrationState.copiedBytes, expected)
    await send('done', final)
    assert.equal(settings.modelDirMigrationState.copiedBytes, expected)
    assert.equal(settings.modelDirMigrationState.completedFiles, 2)
  }
})

test('a late conflict acknowledgement preserves the terminal migration event', async () => {
  for (const [event, status] of [['aborted', 'aborted'], ['failed', 'failed'], ['done', 'success']]) {
    const reply = deferred()
    installTauriInvoke((command, { payload }) => {
      assert.equal(command, 'respond_model_dir_migration_conflict')
      assert.equal(payload.resolution, 'abort')
      return reply.promise
    })
    setActivePinia(createPinia())
    const settings = useSettingsStore()
    const taskId = 'migration'
    await settings.handleWorkerEvent({ type: 'model_dir_migration_conflict', taskId })
    const response = settings.resolveModelDirConflict('abort')
    assert.equal(settings.modelDirMigrationState.resolvingConflict, true)

    await settings.handleWorkerEvent({ type: `model_dir_migration_${event}`, taskId })
    reply.resolve({ accepted: true })
    await response

    assert.equal(settings.modelDirMigrationState.status, status)
    assert.equal(settings.isModelDirMigrating, false)
  }
})

test('a rejected conflict response allows a retry until the migration advances', async () => {
  const replies = [deferred(), deferred()]
  let requests = 0
  installTauriInvoke(() => replies[requests++].promise)
  setActivePinia(createPinia())
  const settings = useSettingsStore()
  const taskId = 'migration'
  await settings.handleWorkerEvent({ type: 'model_dir_migration_conflict', taskId })

  const first = settings.resolveModelDirConflict('skip')
  replies[0].reject(new Error('unavailable'))
  await assert.rejects(first, /unavailable/)
  assert.equal(settings.modelDirMigrationState.status, 'conflict')
  assert.equal(settings.modelDirMigrationState.resolvingConflict, false)

  const second = settings.resolveModelDirConflict('skip')
  replies[1].resolve({ accepted: true })
  await second
  assert.equal(settings.modelDirMigrationState.status, 'running')
  assert.equal(settings.modelDirMigrationState.resolvingConflict, false)
})

test('directory switches recheck model downloads and configuration sync after scanning and before migration', async t => {
  t.after(() => __setModelDirectoryBusyForTest(false))
  const operations = []
  let fileCount = 0
  appStore(async cmd => {
    operations.push(cmd)
    if (cmd === 'prepare_model_dir_change') {
      if (!fileCount) __setModelDirectoryBusyForTest(true)
      return { currentModelDir: 'C:/Models', targetModelDir: 'D:/Models', fileCount }
    }
  })
  const settings = useSettingsStore()
  settings.modelDir = 'C:/Models'
  await assert.rejects(settings.prepareModelDirChange('D:/Models'))
  assert.equal(settings.modelDir, 'C:/Models')
  __setModelDirectoryBusyForTest(false)
  fileCount = 1
  assert.equal((await settings.prepareModelDirChange('D:/Models')).outcome, 'confirm')
  __setModelDirectoryBusyForTest(true)
  await assert.rejects(settings.confirmModelDirMigration())
  assert.equal(settings.modelDirMigrationState.status, 'confirm')
  assert.equal(settings.modelDir, 'C:/Models')
  assert.ok(!operations.includes('start_model_dir_migration'))
})
