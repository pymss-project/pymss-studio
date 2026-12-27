import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import * as byteFormats from '../src/utils/format.ts'
import { useUpdateAvailability } from '../src/composables/useUpdateAvailability.ts'
import { reactive, ref, watch } from 'vue'
import { detectRuntimePlatform, isKnownRuntimeBackend, rocmStableDeviceIds, runtimeEnvironmentForBackend, runtimeInstallOptionsFromPlan, runtimeManifestStatus } from '../src/utils/runtime.ts'
import { runtimeErrorSummary, runtimeOperationError } from '../src/utils/runtimeErrors.ts'

function componentScript(file) {
  const source = readFileSync(new URL(file, import.meta.url), 'utf8').match(/<script setup lang="ts">([\s\S]*?)<\/script>/)[1]
  return ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
}

function componentFunction(file, name, scope) {
  const parsed = componentScript(file)
  const declaration = parsed.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name)
  assert.ok(declaration, `${name} must exist`)
  const code = ts.transpileModule(declaration.getText(parsed), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  return vm.runInNewContext(`${code}\n${name}`, scope)
}

function componentComputed(file, name, scope) {
  const parsed = componentScript(file)
  const declaration = parsed.statements
    .filter(ts.isVariableStatement)
    .flatMap(node => [...node.declarationList.declarations])
    .find(node => node.name.getText(parsed) === name)
  assert.ok(declaration?.initializer, `${name} must exist`)
  const code = ts.transpileModule(`const ${name} = ${declaration.initializer.getText(parsed)}`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  return vm.runInNewContext(`${code}\n${name}`, { computed: fn => fn(), ...scope })
}

const settingsFile = '../src/views/SettingsView.vue'

test('pending external activation lets the user explicitly switch back to the last managed environment', async () => {
  const env = { backend: 'cpu', pythonPath: 'managed/python.exe' }
  const calls = []
  const app = {
    runtimeManagementSupported: true, externalRuntimeNeedsCheck: false,
    runtimeInfo: { installedBackend: 'cpu', pythonPath: env.pythonPath, installedEnvironments: [env] },
    activateRuntime: async (backend, options) => calls.push([backend, options.pythonPath]),
    checkRuntimeInfo: async () => {}, loadRuntimeCoreVersions: async () => {},
  }
  const current = () => componentComputed(settingsFile, 'runtimeCurrentBackend', { app, isKnownRuntimeBackend })
  assert.equal(current(), 'cpu')
  app.externalRuntimeNeedsCheck = true
  assert.equal(current(), null)
  const activate = componentFunction(settingsFile, 'activateInstalledRuntime', {
    app, runtimeCurrentBackend: ref(current()), runtimeBusy: ref(false), runtimeActivating: ref(null),
    runtimeEnvironmentForBackend, rocmStableDeviceIds, runtimeBackendLabel: value => value, t: key => key,
    confirmRuntimeAction: async () => true, message: { success() {}, error: assert.fail },
  })
  await activate({ backend: 'cpu', env })
  assert.deepEqual(calls, [['cpu', env.pythonPath]])
})

test('unconfirmed registration offers re-selection and removal without inheriting an update version', async () => {
  const dialog = '../src/components/ExternalRuntimeDialog.vue'
  const source = readFileSync(new URL(dialog, import.meta.url), 'utf8')
  const footer = source.slice(source.lastIndexOf('<template #footer>'))
  const actions = footer.split('</template>').find(part => part.includes('@click="app.verifyExternalRuntime()"'))
  assert.match(actions, /@click="backToSelect"/)
  const settings = readFileSync(new URL(settingsFile, import.meta.url), 'utf8')
  const pendingActions = settings.slice(settings.indexOf('class="runtime-env-card__actions"', settings.indexOf('data-runtime-backend="external"')))
  assert.match(pendingActions.split('</div>')[0], /@click="removeExternalRuntime"/)
  const installs = []
  const app = {
    externalRuntimeNeedsCheck: true, externalRuntimeStatus: 'error',
    externalRuntime: { pythonPath: 'old' }, pendingExternalRuntime: { pythonPath: 'registered' },
    externalRuntimeRequest: { pythonPath: 'registered', targetPymssVersion: '2.6.0' },
    clearExternalRuntimeResult() {}, installExternalRuntime: async (...args) => installs.push(args),
  }
  const step = ref(2)
  const scope = {
    app, step, STEP_SELECT: 0, STEP_INSTALL: 2, probeRun: 0, probing: ref(false), blocked: ref(false),
    pythonPath: ref('replacement'), requestedInitScript: ref(''), props: { mirror: 'auto', locale: 'en' },
    probe: ref({ compatible: true, pythonPath: 'replacement' }),
  }
  componentFunction(dialog, 'backToSelect', scope)()
  assert.equal(step.value, 0)
  assert.equal(componentComputed(dialog, 'replacedPath', scope), 'registered')
  step.value = 1
  await componentFunction(dialog, 'install', scope)()
  assert.equal(installs[0][0], 'replacement')
  assert.equal(installs[0][4], undefined)
})

function proxyTestScope(invoke) {
  const t = key => key
  const scope = {
    t, invoke, proxyTestGeneration: 0,
    proxyMode: ref('custom'), proxyUrl: ref('first'), proxyBypass: ref(''), downloadSource: ref('huggingface'),
    proxyTestStatus: {}, proxyTestMessage: {}, proxyTestSuggestion: {}, proxyTestElapsed: {},
  }
  for (const name of ['buildProxyTestSuggestion', 'formatConnectionInfo', 'testProxyConnection', 'resetProxyTest']) {
    scope[name] = componentFunction(settingsFile, name, scope)
  }
  return scope
}

test('settings uses the worker authentication code even if the diagnostic has no proxy keywords', async () => {
  const scope = proxyTestScope(async () => ({ ok: false, code: 'PROXY_AUTH_REQUIRED', error: 'Access denied', elapsedMs: 1, mode: 'custom' }))
  await scope.testProxyConnection()
  assert.equal(scope.proxyTestStatus.value, 'error')
  assert.equal(scope.proxyTestSuggestion.value, 'settings.proxySuggestionAuthRequired')
  assert.equal(scope.buildProxyTestSuggestion('Connection timed out', 'custom'), 'settings.proxySuggestionTimeout')
})

test('a delayed proxy result or IPC rejection cannot overwrite a newer success', async () => {
  for (const rejectOld of [false, true]) {
    const pending = []
    const scope = proxyTestScope(() => new Promise((resolve, reject) => pending.push({ resolve, reject })))
    const first = scope.testProxyConnection()
    scope.proxyUrl.value = 'second'
    scope.resetProxyTest()
    const second = scope.testProxyConnection()
    pending[1].resolve({ ok: true, status: 200, elapsedMs: 4 })
    await second
    if (rejectOld) pending[0].reject('late IPC error')
    else pending[0].resolve({ ok: false, code: 'PROXY_AUTH_REQUIRED', error: 'Access denied', elapsedMs: 77 })
    await first
    assert.equal(scope.proxyTestStatus.value, 'success')
    assert.equal(scope.proxyTestMessage.value, 'HTTP 200  ·  4ms')
    assert.equal(scope.proxyTestSuggestion.value, '')
    assert.equal(scope.proxyTestElapsed.value, 4)
  }
})

test('editing any tested connection setting invalidates the pending result without a second test', async () => {
  const parsed = componentScript(settingsFile)
  const binding = parsed.statements.find(node => ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)
    && node.expression.expression.getText(parsed) === 'watch' && node.expression.arguments[1]?.getText(parsed) === 'resetProxyTest')
  assert.ok(binding, 'the component must observe connection settings')
  let finish
  const scope = proxyTestScope(() => new Promise(resolve => { finish = resolve }))
  const stop = vm.runInNewContext(binding.getText(parsed), { ...scope, watch })
  try {
    for (const [field, value] of Object.entries({ proxyMode: 'system', proxyUrl: 'new', proxyBypass: 'localhost', downloadSource: 'modelscope' })) {
      const test = scope.testProxyConnection()
      scope[field].value = value
      finish({ ok: true, status: 200, elapsedMs: 50 })
      await test
      assert.equal(scope.proxyTestStatus.value, 'idle', field)
      assert.equal(scope.proxyTestMessage.value, '', field)
      assert.equal(scope.proxyTestElapsed.value, 0, field)
    }
  } finally { stop() }
})

test('official macOS release exposes application maintenance using its published target', () => {
  const workflow = readFileSync(new URL('../.github/workflows/release-macos.yml', import.meta.url), 'utf8')
  const target = workflow.match(/PYMSS_BUILD_TARGET:\s*([^\s]+)/)?.[1]
  assert.ok(target)
  const visible = componentComputed('../src/views/SettingsView.vue', 'applicationMaintenanceVisible', {
    updateSupported: { value: true }, buildInfo: { value: { target } },
  })
  assert.equal(visible, true)
})

test('unsupported builds do not expose macOS application maintenance', () => {
  for (const [target, supported] of [['macos-arm64', false], ['windows-x64', true], ['linux-x64', true], ['dev', false]]) {
    const visible = componentComputed('../src/views/SettingsView.vue', 'applicationMaintenanceVisible', {
      updateSupported: { value: supported }, buildInfo: { value: { target } },
    })
    assert.equal(visible, false, `${target}/${supported}`)
  }
})

test('manual upgrade opens its release even when an earlier repair failed', async () => {
  const opened = []
  const url = 'https://github.com/pymss-project/pymss-studio/releases/tag/v0.0.17'
  const scope = {
    updates: { repairing: true, manualInstallUrl: url }, app: { buildInfoVersion: '0.0.16' },
    manualUpdateError: { value: 'previous failure' },
    open: async value => opened.push(value),
  }
  await componentFunction('../src/App.vue', 'openManualUpdate', scope)()
  assert.deepEqual(opened, [url])
  assert.equal(scope.manualUpdateError.value, '')
})

test('repair failure opens the current release instead of an offered upgrade', async () => {
  const opened = []
  const scope = {
    updates: { repairing: true, manualInstallUrl: 'https://github.com/pymss-project/pymss-studio/releases/tag/v0.0.17' },
    app: { buildInfoVersion: '0.0.16' }, manualUpdateError: { value: '' },
    open: async value => opened.push(value),
  }
  await componentFunction('../src/App.vue', 'openManualUpdate', scope)(true)
  assert.deepEqual(opened, ['https://github.com/pymss-project/pymss-studio/releases/tag/v0.0.16'])
})

function updateDialogScope(updates) {
  const error = { value: '' }
  return { error, updates, report: cause => { error.value = cause.message } }
}

test('a busy restart keeps the update dialog open with its reason', async () => {
  const scope = updateDialogScope({ dialogVisible: true, restartToUpdate: async () => { throw new Error('busy') } })
  await componentFunction('../src/components/UpdateDialog.vue', 'restart', scope)()
  assert.equal(scope.updates.dialogVisible, true)
  assert.equal(scope.error.value, 'busy')
})

test('download errors appear in the update dialog unless the install overlay owns them', async () => {
  for (const overlay of [false, true]) {
    const scope = updateDialogScope({
      dialogVisible: true, isInstallOverlayVisible: overlay, downloadAndInstall: async () => { throw new Error('update unavailable') },
    })
    await componentFunction('../src/components/UpdateDialog.vue', 'download', scope)()
    assert.equal(scope.updates.dialogVisible, true)
    assert.equal(scope.error.value, overlay ? '' : 'update unavailable')
  }
})

for (const [platform, machine, expected] of [
  ['darwin', 'arm64', ['mlx']],
  ['darwin', 'aarch64', ['mlx']],
  ['darwin', 'x86_64', ['mlx']],
  ['darwin', '', ['mlx']],
  ['win32', 'AMD64', ['cpu', 'cuda', 'xpu', 'rocm']],
  ['linux', 'x86_64', ['cpu', 'cuda', 'xpu', 'rocm']],
]) {
  test(`${platform}/${machine} settings and onboarding offer the intended runtime environments`, () => {
    const scope = {
      app: { runtimeInfo: { platform, machine } },
      runtimePlatform: { value: detectRuntimePlatform({ platform, machine }) },
      runtimeBackendName: backend => backend,
      runtimeBackendDescription: backend => backend,
      t: key => key,
      backendInstalled: () => true,
      runtimeRecommendedBackend: { value: expected[0] },
      runtimeSizeHint: () => '',
    }
    const catalog = componentComputed('../src/views/SettingsView.vue', 'runtimeBackendCatalog', scope)
    const choices = componentComputed('../src/components/StartupOnboarding.vue', 'runtimeBackendChoices', scope)
    assert.deepEqual(Array.from(catalog, item => item.backend), expected)
    assert.deepEqual(Array.from(choices, item => item.value), expected)
  })
}

for (const platform of ['darwin', 'linux', 'win32']) {
  for (const installed of [false, true]) {
    test(`${platform} onboarding hands ${installed ? 'an installed' : 'a missing'} runtime to management`, async () => {
      const actions = []
      const app = {
        runtimeManagementSupported: platform === 'win32' || platform === 'linux',
        runtimeReadyForBackend: () => false,
        runtimeInfo: { installedEnvironments: [{ backend: 'cpu', pythonPath: '/runtime/cpu/bin/python' }] },
        activateRuntime: async () => actions.push('activate'),
        installRuntime: async () => actions.push('install'),
      }
      const primary = componentFunction('../src/components/StartupOnboarding.vue', 'primaryAction', {
        app,
        currentStep: { value: 'runtime' }, canGoNext: { value: true },
        selectedBackendReady: { value: false },
        finishOnboarding: async (_event, skip, manage) => actions.push({ skip, manage }),
      })
      await primary({})
      assert.deepEqual(actions, [{ skip: true, manage: true }])
    })
  }
}

test('core errors open only the log for the failed operation', async () => {
  const runtimeInfo = { logPath: 'previous-install.log' }
  for (const [diagnostics, expected] of [
    [{ planLogPath: 'pymss-core-plan.log' }, 'pymss-core-plan.log'],
    [{ logPath: 'pymss-core-update.log' }, 'pymss-core-update.log'],
    [{}, ''],
  ]) {
    const app = { runtimeInfo, runtimeCoreUpdateError: runtimeOperationError({ message: 'failed', ...diagnostics }) }
    const runtimeCoreErrorLogPath = ref(componentComputed(settingsFile, 'runtimeCoreErrorLogPath', { app }))
    assert.equal(runtimeCoreErrorLogPath.value, expected)
    const calls = []
    const openLog = componentFunction(settingsFile, 'openRuntimeCoreLog', {
      runtimeCoreErrorLogPath, invoke: async (command, { path }) => calls.push([command, path]),
    })
    await openLog()
    assert.deepEqual(calls, expected ? [['open_runtime_core_log', expected]] : [])
  }
})

test('runtime version discovery is ready without a separate pymss-core release', () => {
  for (const loading of [false, true]) {
    const ready = componentComputed('../src/views/SettingsView.vue', 'runtimeCoreVersionCheckReady', {
      app: { runtimeCoreVersionsLoading: loading },
      latestPymssVersion: { value: '2.3.5' },
      latestPymssCoreVersion: { value: null },
    })
    assert.equal(ready, !loading)
  }
  assert.equal(componentComputed('../src/views/SettingsView.vue', 'runtimeCoreVersionCheckReady', {
    app: { runtimeCoreVersionsLoading: false },
    latestPymssVersion: { value: null }, latestPymssCoreVersion: { value: '0.1.15' },
  }), false)
})

function updateState(backend = 'cpu') {
  const env = reactive({ backend, pythonPath: '/python', manifestVersion: '2', pymssVersion: '2.3.4' })
  const app = reactive({
    runtimeCoreUpdateSupported: true,
    runtimeInfo: { installedBackend: backend, installedEnvironments: [env], manifestVersion: '2' },
    runtimeCoreVersions: { packages: { pymss: { currentVersion: '2.3.4', latestVersion: '2.3.5', updateAvailable: true } } },
  })
  const updates = reactive({ hasUpdate: false, restartRequired: false })
  return { app, env, updates, availability: useUpdateAvailability(app, updates) }
}

test('pending registration hides a stale core update while keeping software updates available', () => {
  for (const backend of ['cpu', 'external']) {
    const { app, updates, availability } = updateState(backend)
    app.externalRuntimeSupported = true
    updates.hasUpdate = true
    assert.equal(availability.value.core, true)
    app.externalRuntimeNeedsCheck = true
    assert.equal(availability.value.env, undefined)
    assert.equal(availability.value.core, false)
    assert.equal(availability.value.software, true)
    assert.equal(availability.value.count, 1)
  }
})

test('the overview requires a successful check of both installed versions', () => {
  const { app, env, updates, availability } = updateState()
  const scope = {
    app, updates, availability, runtimeManifestStatus, updateSupported: ref(true), checkingUpdates: ref(false),
    runtimeDetecting: ref(false), runtimeCoreUpdating: ref(false), externalRuntimeInstalling: ref(false),
    t: key => key,
  }
  const summary = () => {
    scope.coreStatus = ref(componentComputed(settingsFile, 'coreStatus', scope))
    return componentComputed(settingsFile, 'updateOverview', scope)
  }
  updates.status = 'idle'
  updates.lastCheckedAt = '2026-12-21'
  app.runtimeCoreVersions = { packages: { pymss: { error: 'network timeout', latestVersion: null } } }
  assert.equal(summary().title, 'settings.updateCheckFailed')
  assert.equal(summary().tone, 'error')
  app.runtimeCoreVersions = { packages: { pymss: { currentVersion: '2.3.4', latestVersion: '2.3.4', updateAvailable: false } } }
  assert.equal(summary().title, 'settings.updateAllCurrent')
  updates.lastCheckedAt = ''
  assert.notEqual(summary().title, 'settings.updateAllCurrent')
  updates.lastCheckedAt = '2026-12-21'
  env.coreUpdateSupported = false
  assert.notEqual(summary().title, 'settings.updateAllCurrent')
  app.runtimeInfo.installedEnvironments = []
  assert.notEqual(summary().title, 'settings.updateAllCurrent')
  assert.notEqual(summary().tone, 'success')
})

test('a failed software recheck leaves only the independent core upgrade in the sidebar', () => {
  const { app, updates, availability } = updateState()
  updates.hasUpdate = true
  assert.equal(availability.value.count, 2)
  updates.hasUpdate = false
  updates.status = 'failed'
  const scope = {
    updates, availability, app, checkingUpdates: ref(false), runtimeDetecting: ref(false),
    runtimeCoreUpdating: ref(false), externalRuntimeInstalling: ref(false), t: key => key,
  }
  assert.equal(availability.value.count, 1)
  assert.equal(componentComputed('../src/components/SideNav.vue', 'updateHint', scope), 'settings.coreUpdateHint')
  assert.equal(componentComputed(settingsFile, 'updateOverview', scope).title, 'settings.coreUpdateHint')
})

test('the sidebar and overview distinguish dependency sync from a new core version', () => {
  const { app, env, updates, availability } = updateState()
  const scope = {
    updates, availability, app, checkingUpdates: ref(false), runtimeDetecting: ref(false),
    runtimeCoreUpdating: ref(false), externalRuntimeInstalling: ref(false), t: key => key,
  }
  updates.hasUpdate = true
  env.manifestVersion = '1'
  for (const [status, version, key] of [
    ['available', false, 'settings.softwareAndSyncHint'],
    ['downloaded', false, 'settings.updateSummaryReadyAndSync'],
    ['available', true, 'settings.bothUpdatesHint'],
    ['downloaded', true, 'settings.updateSummaryReadyAndCore'],
  ]) {
    updates.status = status
    app.runtimeCoreVersions.packages.pymss.updateAvailable = version
    assert.equal(availability.value.count, 2)
    assert.equal(componentComputed('../src/components/SideNav.vue', 'updateHint', scope), key)
    assert.equal(componentComputed(settingsFile, 'updateOverview', scope).title, key)
  }
})

test('a staged download allows a core-only refresh without replacing the software package', () => {
  const calls = []
  const scope = {
    app: { runtimeCoreVersionsLoading: false }, updates: { isBusy: true, status: 'downloaded' },
    availability: ref({ supported: true }), runtimeBusy: ref(false), updateChecking: ref(false),
    updateSupported: ref(true), checkForUpdates: () => calls.push('software'),
    refreshRuntimeCoreVersions: fresh => calls.push(fresh ? 'core' : 'cached'),
  }
  const run = componentFunction(settingsFile, 'checkAllUpdates', scope)
  const check = () => {
    scope.checkTargets = ref(componentComputed(settingsFile, 'checkTargets', scope))
    run()
    return calls.splice(0)
  }
  assert.deepEqual(check(), ['core'])
  scope.runtimeBusy.value = true
  assert.deepEqual(check(), [])
  scope.updates = { isBusy: false, status: 'idle' }
  assert.deepEqual(check(), ['software'])
  scope.runtimeBusy.value = false
  assert.deepEqual(check(), ['software', 'core'])
})

test('one notice per category, including simultaneous dependency sync and version update', () => {
  const { env, updates, availability } = updateState()
  assert.equal(availability.value.count, 1)
  env.manifestVersion = '1'
  assert.equal(availability.value.sync, true)
  updates.hasUpdate = true
  assert.equal(availability.value.count, 2)
  env.pymssVersion = '2.3.5'
  assert.equal(availability.value.version, false)
  assert.equal(availability.value.count, 2)
  env.manifestVersion = '2'
  assert.equal(availability.value.count, 1)
  updates.restartRequired = true
  assert.equal(availability.value.count, 0)
})

test('only a supported active environment can trigger a core notice', () => {
  const { app, env, availability } = updateState()
  app.runtimeCoreUpdateSupported = false
  assert.equal(availability.value.count, 0)
  app.runtimeCoreUpdateSupported = true
  env.coreUpdateSupported = false
  assert.equal(availability.value.count, 0)
  env.coreUpdateSupported = true
  app.runtimeInfo.installState = { pythonPath: '/different' }
  assert.equal(availability.value.count, 0)
})

test('dependency sync remains discoverable offline without starting an operation', () => {
  const { app, env, availability } = updateState('mlx')
  app.runtimeCoreVersions = null
  assert.equal(availability.value.count, 0)
  env.pymssGraphAvailable = false
  assert.equal(availability.value.count, 1)
  assert.equal(availability.value.version, false)
})

test('registered environments use their own update support', () => {
  const { app, env, availability } = updateState('external')
  env.coreUpdateSupported = false
  assert.equal(availability.value.count, 0)
  app.externalRuntimeSupported = true
  assert.equal(availability.value.count, 1)
})

test('external core updates and retries keep the displayed release while dependency sync stays unpinned', async () => {
  const { app, env, availability } = updateState('external')
  app.externalRuntimeSupported = true
  env.pymssVersion = '2.5.1'
  app.runtimeCoreVersions.packages.pymss = { currentVersion: '2.5.1', latestVersion: '2.6.0', updateAvailable: true }
  const requests = []
  app.installExternalRuntime = async (...args) => requests.push(args)
  const update = componentFunction(settingsFile, 'updateExternalRuntime', {
    app, availability, externalRuntimeTarget: ref({ pythonPath: env.pythonPath, initScript: '' }),
    latestPymssVersion: ref('2.6.0'), runtimeBusy: ref(false), runtimeMirror: ref('auto'), currentLocale: ref('en'),
  })
  await update()
  assert.equal(requests[0][4], '2.6.0')
  app.externalRuntimeStatus = 'error'
  app.externalRuntimeRequest = { targetPymssVersion: requests[0][4] }
  const retry = componentFunction('../src/components/ExternalRuntimeDialog.vue', 'install', {
    app, blocked: ref(false), step: ref(2), STEP_INSTALL: 2, pythonPath: ref(env.pythonPath),
    requestedInitScript: ref(''), props: { mirror: 'pypi', locale: 'en' },
  })
  await retry()
  assert.equal(requests[1][4], '2.6.0')
  env.manifestVersion = '1'
  app.runtimeCoreVersions.packages.pymss.updateAvailable = false
  await update()
  assert.equal(requests[2][4], undefined)
})

test('migration views distinguish a real zero byte count from an unavailable measurement', () => {
  assert.equal(byteFormats.formatBytes(0), '—')
  for (const file of [settingsFile, '../src/components/StartupOnboarding.vue']) {
    const template = readFileSync(new URL(file, import.meta.url), 'utf8')
    const render = (label, state) => {
      const expr = template.split("{{ t('settings." + label + "', ")[1].split(') }}')[0]
      return vm.runInNewContext('(' + expr + ')', { ...byteFormats, modelDirMigrationState: state })
    }
    const state = {
      copiedBytes: 0, totalBytes: 1024,
      preparation: { diskAvailableBytes: 0, minimumRequiredBytes: 512 },
      conflict: { diskAvailableBytes: 0, overwriteRequiredBytes: 1024 },
    }
    const progress = render('modelDirMigrationByteProgress', state)
    assert.equal(progress.copied, '0 B')
    assert.equal(progress.total, '1.0 KB')
    assert.equal(render('modelDirMigrationDiskInsufficientHint', state).available, '0 B')
    assert.equal(render('modelDirMigrationOverwriteUnavailable', state).available, '0 B')
    state.preparation.diskAvailableBytes = null
    assert.equal(render('modelDirMigrationDiskInsufficientHint', state).available, '—')
  }
})

test('the close prompt only offers recovery actions available for the failed operation', async () => {
  for (const [operation, expected] of [
    ['empty-recording', ['common.continueUsing', 'common.close']],
    ['partial-recording', ['common.continueUsing', 'tasks.discardAndClose', 'tasks.savePartialRecordingAndClose']],
    ['delete-recording', ['common.continueUsing', 'tasks.keepRecordingAndClose', 'tasks.retryRecordingDeleteAndClose']],
    ['save', ['common.continueUsing', 'tasks.discardAndClose', 'tasks.retrySaveAndClose']],
  ]) {
    let prompt
    const ask = componentFunction('../src/components/TitleBar.vue', 'confirmPersistenceFailure', {
      t: key => key, NButton: 'button', closeDialogOpen: ref(false), closeRecoveryCancelled: false,
      h: (tag, props, children) => ({ tag, props, children: children ?? props }),
      dialog: { warning(options) { prompt = options; return { destroy() {} } } },
    })
    const actions = operation === 'empty-recording' ? ['cancel', 'discard'] : ['cancel', 'discard', 'retry']
    for (const [index, action] of actions.entries()) {
      const decision = ask({ operation, message: 'File locked' })
      const buttons = Array.from(prompt.action().children).filter(Boolean)
      assert.deepEqual(buttons.map(button => button.children.default()), expected)
      const content = Array.from(prompt.content().children).filter(Boolean).map(node => node.children)
      assert.equal(content.includes('tasks.closeSaveFailedContent'), operation === 'save')
      assert.equal(content.includes('tasks.closeRecordingEmpty'), operation === 'empty-recording')
      assert.equal(content.includes('editor.recordingPartial'), operation === 'partial-recording')
      assert.ok(content.includes('File locked'))
      buttons[index].props.onClick()
      assert.equal(await decision, action)
    }
  }
})

test('the plugin log header keeps the disambiguated name after all tasks finish', () => {
  const file = '../src/features/plugin-marketplace/PluginLogDialog.vue'
  const latest = { id: 'b', name: 'addon', status: 'succeeded' }
  const marked = { ...latest, name: 'addon · #bbbbbb' }
  const scope = {
    props: { task: latest }, selected: ref(undefined), tasks: ref([marked]),
    byId: ref(new Map([[latest.id, marked]])), displayTask: task => task,
    active: task => task.status === 'running',
  }
  assert.equal(componentComputed(file, 'statusTask', scope).name, marked.name)
  scope.selected.value = { id: 'a', name: 'addon · #aaaaaa' }
  assert.equal(componentComputed(file, 'statusTask', scope).name, 'addon · #aaaaaa')
})

test('manual update details identify the required action and open the supplied release URL', async () => {
  const file = '../src/components/UpdateDialog.vue'
  const opened = []
  const scope = {
    updates: { hasUpdate: true, requiresManualInstall: true, manualInstallUrl: 'https://example.com/releases/v0.1.7' },
    downloaded: ref(false), downloading: ref(false), error: ref(''), t: key => key,
    open: async url => opened.push(url),
  }
  assert.equal(componentComputed(file, 'title', scope), 'settings.updateManualInstallTitle')
  await componentFunction(file, 'openReleasePage', scope)()
  assert.deepEqual(opened, [scope.updates.manualInstallUrl])
  scope.updates.requiresManualInstall = false
  assert.equal(componentComputed(file, 'title', scope), 'settings.updateAvailable')
  scope.updates.hasUpdate = false
  scope.updates.status = 'failed'
  assert.equal(componentComputed(file, 'title', scope), 'settings.updateCheckFailed')
  assert.equal(componentComputed(file, 'statusTone', scope), 'error')
  scope.updates.status = 'idle'
  assert.equal(componentComputed(file, 'statusTone', scope), 'info')
  assert.equal(componentComputed(file, 'title', scope), 'settings.updateCurrent')
})

test('update discovery stays silent and the side navigation targets the update section', () => {
  const shell = componentScript('../src/App.vue').statements
    .filter(node => !ts.isFunctionDeclaration(node) || node.name?.text !== 'retryUpdateDownload')
    .map(node => node.getText()).join(' ')
  assert.doesNotMatch(shell, /updates\.dialogVisible\s*=\s*true|runtimeCorePromptVisible|manualUpdateModalVisible/)
  const nav = readFileSync(new URL('../src/components/SideNav.vue', import.meta.url), 'utf8')
  assert.match(nav, /path: '\/settings', query: \{ section: 'updates' \}/)
  for (const locale of ['en', 'zh-CN']) {
    const messages = JSON.parse(readFileSync(new URL(`../src/i18n/${locale}.json`, import.meta.url), 'utf8'))
    assert.ok(messages.settings.coreUnchanged.includes('{version}'))
    assert.ok(messages.settings.coreDependencyCount.includes('{count}'))
  }
})

for (const confirmed of [false, true]) {
  test(`settings ${confirmed ? 'applies' : 'discards'} the exact prepared plan after confirmation`, async () => {
    const calls = []
    const plan = { id: 'confirmed-plan', backend: 'mlx', pythonPath: '/runtime/bin/python', mode: 'update', mirror: 'pypi', channel: 'prerelease', currentVersions: { pymss: '2.1.8', 'pymss-core': '0.1.11' }, targetVersions: { pymss: '2.2.0rc1', 'pymss-core': '0.2.0' }, dependencyCount: 1 }
    const scope = {
      app: {
        runtimeCoreUpdateSupported: true,
        runtimeCoreUpdateStatus: 'prepared',
        prepareRuntimeCoreUpdate: async () => { calls.push('prepare'); return plan },
        updateRuntimeCore: async (...args) => calls.push(args),
        discardRuntimeCorePlan: id => { assert.equal(id, plan.id); scope.app.runtimeCoreUpdateStatus = 'idle' },
      },
      runtimeBusy: { value: false }, runtimeMirror: { value: 'auto' }, currentLocale: { value: 'zh-CN' },
      runtimeCoreActionPending: { value: false },
      t: (key, values) => `${key}:${JSON.stringify(values || {})}`,
      confirmRuntimeAction: async (_title, content) => { assert.equal(content, plan); return confirmed },
      message: { error: error => assert.fail(error) },
    }
    await componentFunction('../src/views/SettingsView.vue', 'runRuntimeCoreOperation', scope)({ backend: 'mlx' }, 'update')
    assert.equal(calls[0], 'prepare')
    assert.equal(calls.length, confirmed ? 2 : 1)
    assert.equal(scope.runtimeCoreActionPending.value, false)
    if (confirmed) assert.equal(calls[1][3].planId, plan.id)
    else assert.equal(scope.app.runtimeCoreUpdateStatus, 'idle')
  })
}

for (const locale of ['zh-CN', 'en']) {
  test(`settings shows a localized ${locale} summary when plan preparation rejects`, async () => {
    const translations = JSON.parse(readFileSync(new URL(`../src/i18n/${locale}.json`, import.meta.url), 'utf8')).settings
    const failure = runtimeOperationError({ code: 'RUNTIME_MANIFEST_INCOMPATIBLE', message: 'Raw worker incompatibility error' })
    const errors = []
    const scope = {
      app: { runtimeCoreUpdateSupported: true, runtimeCoreUpdateStatus: 'error', prepareRuntimeCoreUpdate: async () => { throw failure } },
      runtimeBusy: { value: false }, runtimeCoreActionPending: { value: false },
      runtimeMirror: { value: 'auto' }, currentLocale: { value: locale },
      runtimeErrorSummary,
      t: key => translations[key.replace('settings.', '')],
      message: { error: text => errors.push(text) },
    }
    await componentFunction('../src/views/SettingsView.vue', 'runRuntimeCoreOperation', scope)({ backend: 'cuda' }, 'update')
    assert.deepEqual(errors, [translations.runtimeCoreManifestIncompatible])
    assert.equal(scope.runtimeCoreActionPending.value, false)
    scope.app.runtimeCoreUpdateStatus = 'cancelled'
    errors.length = 0
    await componentFunction('../src/views/SettingsView.vue', 'runRuntimeCoreOperation', scope)({ backend: 'cuda' }, 'update')
    assert.deepEqual(errors, [])
  })
}

test('every confirmation dismissal settles the pending runtime operation', async () => {
  for (const event of ['onMaskClick', 'onEsc', 'onClose', 'onNegativeClick', 'onPositiveClick']) {
    let options
    const confirm = componentFunction('../src/views/SettingsView.vue', 'confirmRuntimeAction', {
      dialog: { create: value => { options = value } }, t: key => key,
    })
    const result = confirm('Update core', 'Version plan', 'Confirm')
    assert.equal(typeof options[event], 'function', `${event} must settle the confirmation`)
    options[event]()
    assert.equal(await result, event === 'onPositiveClick')
  }
})

test('core confirmation keeps its plan exclusive until the confirmed apply is dispatched', async () => {
  let confirm
  let dispatched
  const confirmation = new Promise(resolve => { confirm = resolve })
  const applying = new Promise(resolve => { dispatched = resolve })
  const plan = { id: 'first-plan', backend: 'cuda', pythonPath: '/runtime/python', mode: 'update', mirror: 'pypi', channel: 'stable', currentVersions: { pymss: '2.1.8' }, targetVersions: { pymss: '2.1.9' }, dependencyCount: 0 }
  const calls = []
  const scope = {
    app: {
      runtimeCoreUpdateSupported: true,
      prepareRuntimeCoreUpdate: async () => { calls.push('prepare'); return plan },
      updateRuntimeCore: async (...args) => { calls.push(args); await applying },
    },
    runtimeBusy: { value: false }, runtimeCoreActionPending: { value: false },
    runtimeMirror: { value: 'auto' }, currentLocale: { value: 'zh-CN' },
    confirmRuntimeAction: () => confirmation, t: key => key,
    message: { error: error => assert.fail(error) },
  }
  const run = componentFunction('../src/views/SettingsView.vue', 'runRuntimeCoreOperation', scope)
  const first = run({ backend: 'cuda' }, 'update')
  await Promise.resolve()
  const duplicate = run({ backend: 'cuda' }, 'update')
  await Promise.resolve()
  assert.equal(calls.length, 1, 'A second click must not replace the plan awaiting confirmation')
  await duplicate
  confirm(true)
  await Promise.resolve()
  const duringApply = run({ backend: 'cuda' }, 'update')
  await Promise.resolve()
  assert.equal(calls.length, 2, 'A second plan must not start before apply acknowledgement')
  await duringApply
  assert.equal(calls[1][3].planId, 'first-plan')
  dispatched()
  await first
  assert.equal(scope.runtimeCoreActionPending.value, false)
})

test('non-Windows developer controls cannot open an editor or mutate runtime files', async () => {
  const scope = { app: { runtimeManagementSupported: true, runtimeDebugSupported: false } }
  for (const name of ['openRuntimeDebugEditor', 'saveRuntimeDebugEditor', 'restoreRuntimeDebugFile', 'overrideActiveRuntimePointer']) {
    await componentFunction('../src/views/DebugView.vue', name, scope)({ editable: true, backupExists: true })
  }
})

for (const confirmed of [false, true]) {
  test(`ROCm plan ${confirmed ? 'authorizes' : 'declines'} replacement of the saved previous version`, async () => {
    const calls = []
    const plan = { backend: 'rocm', action: 'upgrade', profileId: 'next', requestedTargets: ['gfx1100'], installationEnabled: true,
      requiresPreviousReplacement: true, previousProfile: { id: 'old-profile', packages: { torch: '2.9.1' } },
      expectedProfileId: 'old', expectedProfileRevision: 1, expectedBaseFingerprint: 'base', expectedTargetFingerprint: 'target' }
    const scope = {
      app: { installRuntime: async (...args) => calls.push(args) }, rocmPlan: { value: plan }, rocmPlanReady: { value: true },
      runtimeBusy: { value: false }, runtimeMirror: { value: 'auto' }, currentLocale: { value: 'zh-CN' }, rocmDialogVisible: { value: true },
      runtimeInstallPlanMatches: () => true, rocmInstallOptions: () => ({}), runtimeInstallOptionsFromPlan,
      t: (key, values) => `${key}:${JSON.stringify(values || {})}`,
      confirmRuntimeAction: async (_title, content) => { assert.match(content, /2\.9\.1/); return confirmed },
      rocmActionError: { value: '' }, runtimeErrorSummary: value => String(value),
    }
    await componentFunction('../src/views/SettingsView.vue', 'confirmRocmInstall', scope)()
    assert.equal(calls.length, confirmed ? 1 : 0)
    if (confirmed) {
      assert.equal(calls[0][3].replacePrevious, true)
      assert.equal(calls[0][3].expectedTargetFingerprint, 'target')
      assert.deepEqual(Array.from(calls[0][3].targets), ['gfx1100'])
    }
  })
}

test('Windows ROCm repair opens the device selector without installing or bypassing disabled profiles', async () => {
  const actions = []
  const scope = {
    app: { runtimeManagementSupported: true, runtimeInfo: { platform: 'win32' }, installRuntime: () => assert.fail('must review a plan') },
    runtimeBusy: { value: false }, openRocmInstaller: async repair => actions.push(repair),
  }
  await componentFunction('../src/views/SettingsView.vue', 'installBackend', scope)('rocm')
  assert.deepEqual(actions, [true])
})

test('a disabled ROCm plan cannot be dispatched even after preview acknowledgement', async () => {
  const scope = {
    app: { installRuntime: () => assert.fail('disabled profile must remain disabled') },
    rocmPlan: { value: { installationEnabled: false } }, rocmPlanReady: { value: false }, runtimeBusy: { value: false },
  }
  await componentFunction('../src/views/SettingsView.vue', 'confirmRocmInstall', scope)()
})

test('runtime recovery remains available after runtime-info recovery failure without claiming arbitrary query failures require recovery', () => {
  for (const [code, expected] of [['RUNTIME_RECOVERY_FAILED', true], ['RUNTIME_BUSY', false]]) {
    const result = componentComputed('../src/views/SettingsView.vue', 'runtimeRecoveryNeeded', {
      app: { runtimeInfoFailure: { code } },
    })
    assert.equal(Boolean(result), expected)
  }
})

test('rollback confirmation identifies current and previous runtime versions before dispatch', async () => {
  const actions = []
  const scope = {
    app: { runtimeInfo: { previousRuntime: { torchVersion: '2.9.1' } }, runtimeInstallPlan: async () => ({}), rollbackRuntime: async () => actions.push('rollback') },
    runtimeBusy: { value: false }, runtimeMaintenancePreparing: { value: false },
    runtimeEnvironmentForBackend: () => ({ torchVersion: '2.12.0' }),
    confirmRuntimeAction: async (_title, content) => { assert.match(content, /2\.9\.1/); assert.match(content, /2\.12\.0/); return true },
    t: (key, values) => `${key}:${JSON.stringify(values || {})}`, runtimeErrorSummary,
    message: { error: value => assert.fail(value) },
  }
  await componentFunction('../src/views/SettingsView.vue', 'restoreRuntimeEnvironment', scope)()
  assert.deepEqual(actions, ['rollback'])
  assert.equal(scope.runtimeMaintenancePreparing.value, false)
})


for (const includeFp16 of [false, true]) {
  test(`Settings GPU diagnostic sends includeFp16=${includeFp16} and keeps the selected precision visible`, async () => {
    const calls = []
    const scope = {
      app: { startRuntimeGpuProbe: async payload => calls.push(payload) },
      runtimeBusy: { value: false }, runtimeGpuDialogVisible: { value: false }, runtimeGpuIncludeFp16: { value: false },
      runtimeErrorSummary, t: key => key, message: { error: value => assert.fail(value) },
    }
    const probe = componentFunction('../src/views/SettingsView.vue', 'probeRuntimeGpu', scope)
    if (includeFp16) await probe(true)
    else await probe()
    assert.equal(calls[0].includeFp16, includeFp16)
    assert.equal(scope.runtimeGpuIncludeFp16.value, includeFp16)
    assert.equal(scope.runtimeGpuDialogVisible.value, true)
  })
}


for (const locale of ['zh-CN', 'en']) {
  test(`${locale} names known GPU operators and preserves unknown operator identifiers`, () => {
    const messages = JSON.parse(readFileSync(new URL(`../src/i18n/${locale}.json`, import.meta.url), 'utf8')).settings
    const label = componentFunction('../src/views/SettingsView.vue', 'runtimeGpuCheckLabel', {
      t: key => messages[key.replace('settings.', '')],
    })
    for (const id of ['allocation', 'stftIstft', 'conv', 'batchNorm', 'instanceNorm', 'sdpa', 'rnn']) {
      assert.equal(typeof label(id), 'string')
      assert.ok(label(id).length > 0)
      assert.notEqual(label(id), id)
    }
    assert.equal(label('newOperator'), 'newOperator')
    assert.match(label('conv'), locale === 'zh-CN' ? /基础/ : /Basic/)
    assert.match(label('rnn'), locale === 'zh-CN' ? /基础路径/ : /basic path/)
  })

  test(`${locale} explains ROCm inference failures without promising CPU fallback`, () => {
    const messages = JSON.parse(readFileSync(new URL(`../src/i18n/${locale}.json`, import.meta.url), 'utf8')).settings
    const translate = key => messages[key.replace('settings.', '')]
    for (const code of ['ROCM_CONTEXT_LOST', 'ROCM_OUT_OF_MEMORY', 'ROCM_TARGET_MISSING', 'ROCM_RUNTIME_INCOMPATIBLE', 'ROCM_NATIVE_CHECK_FAILED']) {
      const summary = runtimeErrorSummary({ code, message: 'raw diagnostic' }, translate)
      assert.equal(typeof summary, 'string')
      assert.notEqual(summary, messages.runtimeCoreOperationFailed)
      assert.doesNotMatch(summary, /CPU|fallback|raw diagnostic/i)
    }
    const context = runtimeErrorSummary({ code: 'ROCM_CONTEXT_LOST' }, translate)
    assert.match(context, locale === 'zh-CN' ? /重新.*任务/ : /Start a new task/)
    const memory = runtimeErrorSummary({ code: 'ROCM_OUT_OF_MEMORY' }, translate)
    assert.match(memory, locale === 'zh-CN' ? /分段长度.*并发/ : /segment size.*concurrent/)
  })
}
