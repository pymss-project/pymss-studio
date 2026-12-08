import assert from 'node:assert/strict'
import test from 'node:test'

import {
  activeRuntimeEnvironment,
  runtimeToActivate,
  detectRuntimePlatform,
  isKnownRuntimeBackend,
  preferredInstalledRuntimeBackend,
  recommendedRuntimeBackend,
  runtimeAcceleratorReady,
  runtimeBackendLabel,
  runtimeCoreUpdateAvailable,
  runtimeCoreSyncAvailable,
  runtimeEnvironmentForBackend,
  runtimeManifestStatus,
  runtimeLoadError,
  runtimeSizeHint,
  supportsRuntimeManagement,
  supportsRuntimeCoreUpdate,
} from '../src/utils/runtime.ts'

test('runtime management is available on Windows and Linux regardless of browser platform', () => {
  assert.equal(supportsRuntimeManagement({ platform: 'win32' }), true)
  assert.equal(supportsRuntimeManagement({ platform: 'Win32' }), true)
  assert.equal(supportsRuntimeManagement({ platform: 'windows' }), true)
  assert.equal(supportsRuntimeManagement({ platform: 'darwin' }), false)
  assert.equal(supportsRuntimeManagement({ platform: 'linux' }), true)
  assert.equal(supportsRuntimeManagement({ platform: 'unknown' }), false)
})

test('core updates are available on all supported desktop platforms independently of environment management', () => {
  for (const platform of ['win32', 'windows', 'darwin', 'linux']) {
    assert.equal(supportsRuntimeCoreUpdate({ platform }), true)
  }
  assert.equal(supportsRuntimeCoreUpdate({ platform: 'unknown' }), false)
})

test('live probe diagnostics take priority while older runtime responses remain readable', () => {
  assert.equal(runtimeLoadError({ liveProbeError: { code: 'PYTHON_START_FAILED', message: 'Python could not start.' } }, { torchError: 'error:old failure' }), 'Python could not start.')
  assert.equal(runtimeLoadError({ torchBackend: 'error: DLL load failed' }, null), 'DLL load failed')
  assert.equal(runtimeLoadError(undefined, { torchError: '[WinError 1455] page file' }), '[WinError 1455] page file')
  assert.equal(runtimeLoadError({ torchBackend: 'cpu', liveProbeError: null }, null), '')
})

test('a failed live probe does not cause replacement of an explicit active environment', () => {
  const active = { backend: 'cuda', pythonPath: 'C:/runtime/cuda/python.exe', health: 'broken', acceleratorAvailable: false }
  const info = {
    ready: false,
    installedBackend: 'cuda',
    installState: { backend: 'cuda', pythonPath: active.pythonPath },
    liveProbeError: { code: 'PYTHON_PROBE_FAILED', message: 'Runtime probe failed.' },
    installedEnvironments: [active, { backend: 'cpu', pythonPath: 'C:/runtime/cpu/python.exe', health: 'ready' }],
  }
  assert.equal(runtimeToActivate(info), undefined)
  assert.equal(activeRuntimeEnvironment(info), active)
  assert.equal(runtimeAcceleratorReady(active, 'cuda'), false)
})

test('platform detection prefers the worker report over navigator', () => {
  // WKWebView pins navigator.platform to "MacIntel" even on Apple Silicon, so the worker's
  // platform.machine() is the only thing that can identify an arm64 Mac.
  assert.deepEqual(
    detectRuntimePlatform({ platform: 'darwin', machine: 'arm64' }),
    { isMac: true, isAppleSilicon: true },
  )
  assert.deepEqual(
    detectRuntimePlatform({ platform: 'darwin', machine: 'x86_64' }),
    { isMac: true, isAppleSilicon: false },
  )
  assert.deepEqual(
    detectRuntimePlatform({ platform: 'win32', machine: 'AMD64' }),
    { isMac: false, isAppleSilicon: false },
  )
})

test('platform detection accepts aarch64 as Apple Silicon', () => {
  assert.equal(detectRuntimePlatform({ platform: 'darwin', machine: 'aarch64' }).isAppleSilicon, true)
})

test('platform detection falls back to navigator before the worker has reported', () => {
  const original = globalThis.navigator
  Object.defineProperty(globalThis, 'navigator', { value: { platform: 'Win32' }, configurable: true })
  try {
    assert.deepEqual(detectRuntimePlatform(null), { isMac: false, isAppleSilicon: false })
    assert.deepEqual(detectRuntimePlatform({}), { isMac: false, isAppleSilicon: false })
  } finally {
    if (original === undefined) delete (globalThis as { navigator?: unknown }).navigator
    else Object.defineProperty(globalThis, 'navigator', { value: original, configurable: true })
  }
})

test('accelerator readiness judges MLX by its package, not by CUDA availability', () => {
  // The worker fills acceleratorAvailable from torch.cuda.is_available(), which is always
  // false on macOS — MLX would otherwise always render as unavailable.
  assert.equal(runtimeAcceleratorReady({ acceleratorAvailable: false, packages: { mlx: true } }, 'mlx'), true)
  assert.equal(runtimeAcceleratorReady({ acceleratorAvailable: false, packages: { mlx: false } }, 'mlx'), false)
  assert.equal(runtimeAcceleratorReady({ acceleratorAvailable: false }, 'mlx'), false)
})

test('accelerator readiness uses the reported flag for non-MLX backends', () => {
  assert.equal(runtimeAcceleratorReady({ acceleratorAvailable: true }, 'cuda'), true)
  assert.equal(runtimeAcceleratorReady({ acceleratorAvailable: false }, 'cuda'), false)
  // A backend with no installed environment has no accelerator to report on.
  assert.equal(runtimeAcceleratorReady(undefined, 'cuda'), false)
})

test('active runtime environment follows active-runtime state', () => {
  const info = {
    installedBackend: 'cuda',
    installState: { backend: 'cuda', pythonPath: 'package/python.exe' },
    installedEnvironments: [
      { backend: 'cpu', pythonPath: 'user/cpu/python.exe' },
      { backend: 'cuda', pythonPath: 'package/python.exe', torchBackend: 'cuda' },
    ],
    torchBackend: 'cuda',
  }
  assert.equal(activeRuntimeEnvironment(info)?.backend, 'cuda')
  assert.equal(preferredInstalledRuntimeBackend(info), 'cuda')
})

test('active runtime path comparison accepts the Windows long-path prefix', () => {
  const info = {
    installedBackend: 'cuda',
    installState: { backend: 'cuda', pythonPath: '\\\\?\\D:\\Pymss\\runtime-envs\\cuda\\Scripts\\python.exe' },
    installedEnvironments: [
      { backend: 'cuda', pythonPath: 'd:/pymss/runtime-envs/cuda/Scripts/python.exe' },
      { backend: 'cuda', pythonPath: 'd:/pymss/runtime-envs/other/Scripts/python.exe' },
    ],
  }
  assert.equal(activeRuntimeEnvironment(info)?.pythonPath, 'd:/pymss/runtime-envs/cuda/Scripts/python.exe')
})

test('active runtime environment does not guess when the recorded path is stale', () => {
  const info = {
    installedBackend: 'cuda',
    installState: { backend: 'cuda', pythonPath: 'missing/python.exe' },
    installedEnvironments: [
      { backend: 'cuda', pythonPath: 'first/python.exe' },
      { backend: 'cuda', pythonPath: 'second/python.exe' },
    ],
  }
  assert.equal(activeRuntimeEnvironment(info), undefined)
})

test('preferred installed backend falls back to the only installed environment', () => {
  assert.equal(preferredInstalledRuntimeBackend({
    installedEnvironments: [{ backend: 'cpu', pythonPath: 'user/cpu/python.exe' }],
  }), 'cpu')
})

test('preferred installed backend avoids guessing when several inactive environments exist', () => {
  assert.equal(preferredInstalledRuntimeBackend({
    installedEnvironments: [
      { backend: 'cpu', pythonPath: 'user/cpu/python.exe' },
      { backend: 'cuda', pythonPath: 'user/cuda/python.exe' },
    ],
  }), null)
})

test('runtime environment lookup prefers the active source when backend appears twice', () => {
  const info = {
    installedBackend: 'cuda',
    installState: { backend: 'cuda', pythonPath: 'package/python.exe' },
    installedEnvironments: [
      { backend: 'cuda', pythonPath: 'user/python.exe' },
      { backend: 'cuda', pythonPath: 'package/python.exe' },
    ],
  }
  assert.equal(runtimeEnvironmentForBackend(info, 'cuda')?.pythonPath, 'package/python.exe')
})

test('runtime environment lookup does not guess when the active path is stale', () => {
  const info = {
    installedBackend: 'cuda',
    installState: { backend: 'cuda', pythonPath: 'missing/python.exe' },
    installedEnvironments: [
      { backend: 'cuda', pythonPath: 'first/python.exe' },
      { backend: 'cuda', pythonPath: 'second/python.exe' },
    ],
  }
  assert.equal(runtimeEnvironmentForBackend(info, 'cuda'), undefined)
})

test('independent pymss-core releases do not offer a pymss update', () => {
  const env = { manifestVersion: '2026.10.2', pymssVersion: '2.3.4', pymssCoreVersion: '0.1.14' }
  const core = { currentVersion: '0.1.14', latestVersion: '0.1.15', updateAvailable: true }
  assert.equal(runtimeCoreUpdateAvailable(env, { packages: { 'pymss-core': core } }, '2026.10.2'), false)
  assert.equal(runtimeCoreUpdateAvailable(env, { packages: {
    pymss: { currentVersion: '2.3.4', latestVersion: '2.3.4', updateAvailable: false },
    'pymss-core': core,
  } }, '2026.10.2'), false)
})

test('a pymss update does not require an independent pymss-core update', () => {
  const env = { manifestVersion: '2026.10.2', pymssVersion: '2.3.4', pymssCoreVersion: '0.1.14' }
  const pymss = { currentVersion: '2.3.4', latestVersion: '2.3.5', updateAvailable: true }
  assert.equal(runtimeCoreUpdateAvailable(env, { packages: { pymss } }, '2026.10.2'), true)
  assert.equal(runtimeCoreUpdateAvailable(env, { packages: {
    pymss,
    'pymss-core': { currentVersion: '0.1.14', latestVersion: '0.1.14', updateAvailable: false },
  } }, '2026.10.2'), true)
})

test('pymss update availability requires a comparison for the installed pymss version', () => {
  const env = { manifestVersion: '2026.10.2', pymssVersion: '2.3.4', pymssCoreVersion: '0.1.14' }
  for (const currentVersion of [undefined, '', '2.3.3']) {
    assert.equal(runtimeCoreUpdateAvailable(env, { packages: {
      pymss: { currentVersion, latestVersion: '2.3.5', updateAvailable: true },
      'pymss-core': { currentVersion: '0.1.14', updateAvailable: true },
    } }, '2026.10.2'), false)
  }
})

test('core update availability uses PEP 440 comparison and ignores stale comparisons after a completed update', () => {
  const comparison = { packages: { pymss: { currentVersion: '2.2.0rc1', latestVersion: '2.2.0', updateAvailable: true } } }
  assert.equal(runtimeCoreUpdateAvailable({ manifestVersion: '2026.10.2', pymssVersion: '2.2.0rc1' }, comparison, '2026.10.2'), true)
  assert.equal(runtimeCoreUpdateAvailable({ manifestVersion: '2026.10.2', pymssVersion: '2.2.0' }, comparison, '2026.10.2'), false)
})

test('runtime core update is hidden for non-updatable bootstrap runtimes', () => {
  assert.equal(runtimeCoreUpdateAvailable({ manifestVersion: '2026.09.1', pymssVersion: '2.0.18', pymssCoreVersion: '0.1.4', coreUpdateSupported: false }, { packages: { pymss: { currentVersion: '2.0.18', updateAvailable: true } } }, '2026.09.1'), false)
})

test('runtime core update is hidden when the installed version is newer than PyPI', () => {
  assert.equal(runtimeCoreUpdateAvailable({ manifestVersion: '2026.09.1', pymssVersion: '2.0.20', pymssCoreVersion: '0.1.7' }, { packages: { pymss: { currentVersion: '2.0.20', updateAvailable: false } } }, '2026.09.1'), false)
})

test('package updates respect manifest compatibility in addition to package versions', () => {
  const env = { pymssVersion: '2.1.3', pymssCoreVersion: '0.1.6' }
  const comparison = { packages: { pymss: { currentVersion: '2.1.3', updateAvailable: true } } }
  for (const manifestVersion of ['2026.09.1', '2026.08.1']) {
    assert.equal(runtimeCoreUpdateAvailable({ ...env, manifestVersion }, comparison, '2026.09.1'), true)
  }
  for (const manifestVersion of ['2026.10.1', undefined, '', 'legacy', '2026.09.1-invalid']) {
    const runtime = { ...env, manifestVersion }
    assert.equal(runtimeCoreUpdateAvailable(runtime, comparison, '2026.09.1'), false)
    assert.equal(runtimeCoreSyncAvailable(runtime, '2026.09.1'), false)
  }
  assert.equal(runtimeCoreUpdateAvailable({ ...env, manifestVersion: '2026.09.1' }, comparison, undefined), false)
})

test('the only bundled runtime is selected for first-launch activation', () => {
  const bundled = { backend: 'cpu', source: 'bundled', pythonPath: 'runtime-envs/cpu/Scripts/python.exe' }
  assert.equal(runtimeToActivate({ ready: false, installedEnvironments: [bundled] }), bundled)
  assert.equal(runtimeToActivate({ ready: true, installedEnvironments: [bundled] }), undefined)
})

test('startup activation does not guess between multiple environments', () => {
  assert.equal(runtimeToActivate({
    ready: false,
    installedEnvironments: [
      { backend: 'cpu', source: 'bundled', pythonPath: 'cpu/python.exe' },
      { backend: 'cuda', source: 'bundled', pythonPath: 'cuda/python.exe' },
    ],
  }), undefined)
  assert.equal(runtimeToActivate({
    ready: false,
    installedEnvironments: [{ backend: 'cpu', source: 'managed', pythonPath: 'cpu/python.exe' }],
  })?.backend, 'cpu')
  assert.equal(runtimeToActivate({
    ready: false,
    installedEnvironments: [
      { backend: 'cpu', source: 'managed', pythonPath: 'managed/python.exe' },
      { backend: 'cuda', source: 'bundled', pythonPath: 'bundled/python.exe' },
    ],
  }), undefined)
})

test('startup activation does not replace an active managed runtime that is not ready', () => {
  assert.equal(runtimeToActivate({
    ready: false,
    installedBackend: 'cuda',
    installState: { backend: 'cuda', pythonPath: 'cuda/Scripts/python.exe' },
    installedEnvironments: [
      { backend: 'cuda', source: 'managed', pythonPath: 'cuda/Scripts/python.exe' },
      { backend: 'cpu', source: 'bundled', pythonPath: 'cpu/Scripts/python.exe', coreUpdateSupported: false },
    ],
  }), undefined)
})

test('startup activation skips a uniquely detected broken runtime', () => {
  const broken = { backend: 'cpu', pythonPath: 'cpu/python.exe', health: 'broken' }
  assert.equal(runtimeToActivate({ ready: false, installedEnvironments: [broken] }), undefined)
})

test('runtime core sync is available for an older dependency manifest', () => {
  assert.equal(runtimeCoreSyncAvailable({ manifestVersion: '2026.07.2' }, '2026.08.1'), true)
})

test('runtime core sync is not offered to a newer environment after app downgrade', () => {
  assert.equal(runtimeCoreSyncAvailable({ manifestVersion: '2026.09.1' }, '2026.08.1'), false)
})

test('runtime core sync is available when advanced workflow support is missing', () => {
  assert.equal(runtimeCoreSyncAvailable({ manifestVersion: '2026.08.1', pymssGraphAvailable: false }, '2026.08.1'), true)
})

test('runtime core sync is not offered to a legacy environment without a manifest marker', () => {
  assert.equal(runtimeCoreSyncAvailable({ pymssGraphAvailable: false }, '2026.08.1'), false)
})

test('runtime core sync stays hidden for bundled environments', () => {
  assert.equal(runtimeCoreSyncAvailable({ manifestVersion: '2026.07.2', coreUpdateSupported: false }, '2026.08.1'), false)
})

test('backend labels stay readable for unknown backends', () => {
  assert.equal(runtimeBackendLabel('mlx'), 'Apple MLX')
  assert.equal(runtimeBackendLabel('cuda'), 'NVIDIA CUDA')
  assert.equal(runtimeBackendLabel('rocm'), 'AMD ROCm')
  assert.equal(runtimeBackendLabel('cpu'), 'CPU')
  assert.equal(runtimeBackendLabel('something-else'), 'SOMETHING-ELSE')
  assert.equal(runtimeBackendLabel(null), '')
})

test('backend recognition does not leak Object.prototype keys', () => {
  assert.equal(isKnownRuntimeBackend('mlx'), true)
  assert.equal(isKnownRuntimeBackend('toString'), false)
  assert.equal(isKnownRuntimeBackend('constructor'), false)
})

test('GPU vendor decides the recommended backend', () => {
  assert.equal(recommendedRuntimeBackend({ platform: 'win32', gpuVendors: ['nvidia'] }), 'cuda')
  assert.equal(recommendedRuntimeBackend({ platform: 'win32', gpuVendors: ['amd'] }), 'rocm')
  assert.equal(recommendedRuntimeBackend({ platform: 'win32', gpuVendors: ['intel'] }), 'cpu')
})

test('a discrete NVIDIA card outranks an integrated AMD one', () => {
  assert.equal(recommendedRuntimeBackend({ platform: 'win32', gpuVendors: ['amd', 'nvidia'] }), 'cuda')
})

test('Linux GPU recommendations use the supported accelerator environments', () => {
  assert.equal(recommendedRuntimeBackend({ platform: 'linux', gpuVendors: ['amd'] }), 'rocm')
  assert.equal(recommendedRuntimeBackend({ platform: 'linux', gpuVendors: ['nvidia'] }), 'cuda')
  assert.equal(recommendedRuntimeBackend({ platform: 'linux', gpuVendors: ['intel'] }), 'cpu')
})

test('Intel graphics require a positive XPU capability check for a recommendation', () => {
  for (const platform of ['win32', 'linux']) {
    assert.equal(recommendedRuntimeBackend({ platform, gpuVendors: ['intel'], torchBackend: 'xpu', acceleratorAvailable: false }), 'cpu')
    assert.equal(recommendedRuntimeBackend({ platform, gpuVendors: ['intel'], xpuGpu: null }), 'cpu')
    assert.equal(recommendedRuntimeBackend({ platform, torchBackend: 'xpu', acceleratorAvailable: true }), 'xpu')
    assert.equal(recommendedRuntimeBackend({ platform, gpuVendors: ['intel'], xpuGpu: 'integrated' }), 'xpu')
    assert.equal(recommendedRuntimeBackend({ platform, gpuVendors: ['intel'], xpuGpu: 'discrete' }), 'xpu')
  }
  assert.equal(recommendedRuntimeBackend({ platform: 'darwin', gpuVendors: ['intel'], xpuGpu: 'discrete' }), 'mlx')
})

test('a discrete Arc card outranks integrated AMD graphics but not an NVIDIA card', () => {
  assert.equal(recommendedRuntimeBackend({ platform: 'win32', gpuVendors: ['amd', 'intel'], xpuGpu: 'discrete' }), 'xpu')
  assert.equal(recommendedRuntimeBackend({ platform: 'win32', gpuVendors: ['amd', 'intel'], xpuGpu: 'integrated' }), 'rocm')
  assert.equal(recommendedRuntimeBackend({ platform: 'linux', gpuVendors: ['intel', 'nvidia'], xpuGpu: 'discrete' }), 'cuda')
})

test('macOS recommends MLX even before its architecture is identified', () => {
  assert.equal(recommendedRuntimeBackend({ platform: 'darwin', machine: 'arm64' }), 'mlx')
  assert.equal(recommendedRuntimeBackend({ platform: 'darwin', machine: 'x86_64' }), 'mlx')
  assert.equal(recommendedRuntimeBackend({ platform: 'darwin' }), 'mlx')
})

test('undetectable hardware yields no recommendation at all', () => {
  // null means "no opinion" — the UI must keep offering every backend, because a missed
  // card would otherwise lock a user out of the backend they actually need.
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { platform: '' } })
  try {
    assert.equal(recommendedRuntimeBackend({ platform: 'win32', gpuVendors: [] }), null)
    assert.equal(recommendedRuntimeBackend({ platform: 'win32' }), null)
    assert.equal(recommendedRuntimeBackend(null), null)
  } finally {
    if (navigatorDescriptor) Object.defineProperty(globalThis, 'navigator', navigatorDescriptor)
    else delete (globalThis as { navigator?: unknown }).navigator
  }
})

test('manifest status compares the environment against the shipped manifest', () => {
  assert.equal(runtimeManifestStatus({ manifestVersion: '2026.07.1' }, '2026.07.1'), 'current')
  assert.equal(runtimeManifestStatus({ manifestVersion: '2026.06.2' }, '2026.07.1'), 'older')
})

test('a newer environment than the app is kept distinct from an older one', () => {
  assert.equal(runtimeManifestStatus({ manifestVersion: '2026.09.1' }, '2026.07.1'), 'newer')
})

test('manifest comparison validates the entire marker before comparing', () => {
  for (const manifestVersion of ['legacy', '2026.09.1-invalid', '2026..09.1', '2026.09.1 ']) {
    const expected = manifestVersion.trim() === '2026.09.1' ? 'current' : 'unknown'
    assert.equal(runtimeManifestStatus({ manifestVersion }, '2026.09.1'), expected)
  }
  assert.equal(runtimeManifestStatus({ manifestVersion: 'legacy' }, 'legacy'), 'unknown')
  assert.equal(runtimeManifestStatus({ manifestVersion: '2026.9.1.0' }, '2026.09.1'), 'current')
})

test('manifest status is unknown when either side did not record a version', () => {
  // The bootstrap interpreter never records one — claiming it is outdated would be a lie.
  assert.equal(runtimeManifestStatus({}, '2026.07.1'), 'unknown')
  assert.equal(runtimeManifestStatus(undefined, '2026.07.1'), 'unknown')
  assert.equal(runtimeManifestStatus({ manifestVersion: '2026.07.1' }, undefined), 'unknown')
  assert.equal(runtimeManifestStatus({ manifestVersion: '' }, ''), 'unknown')
})

test('every shipped backend has its own download size hint', () => {
  const hints = ['cpu', 'cuda', 'xpu', 'rocm', 'mlx'].map(runtimeSizeHint)
  assert.equal(new Set(hints).size, hints.length)
  assert.equal(runtimeSizeHint('unknown-backend'), '~1 GB')
})
