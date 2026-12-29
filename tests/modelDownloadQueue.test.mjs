import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import { randomUUID } from 'node:crypto'
import ts from 'typescript'
import { computed, nextTick, ref, watch } from 'vue'
import { BATCH_DOWNLOAD_CONCURRENCY, enqueueDownloads, isActiveDownloadStatus, takeQueuedDownloads } from '../src/utils/downloadQueue.ts'
import { registerWindowCloseGuard, runWindowCloseGuards } from '../src/utils/windowCloseGuards.ts'

const source = ts.createSourceFile('model.ts', readFileSync(new URL('../src/stores/model.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true)
const declaration = source.statements.find(statement => ts.isVariableStatement(statement)
  && statement.declarationList.declarations.some(item => item.name.getText(source) === 'useModelStore'))
const body = declaration.declarationList.declarations[0].initializer.arguments[1].body
const names = new Set(['syncCatalogConfigs', 'assertModelWritable', 'writeCustomModel', 'cleanupModelResidualFiles', 'importCustomModel', 'removeCustomModel', 'relinkCustomModel', 'handleWorkerEvent', 'downloadModel', 'cancelDownload', 'deleteModel', 'deleteStorageModels', 'deleteToolModel', 'updateStorageSummaryAfterDelete', 'isDeleteTaskTerminal', 'isModelDeletionPending', 'canQueueDownload',
  'pumpDownloadQueue', 'enqueueBatchDownload', 'removeQueuedDownload', 'clearDownloadQueue'])
const functions = body.statements.filter(statement => ts.isFunctionDeclaration(statement) && names.has(statement.name?.text))
assert.equal(functions.length, names.size)
const pendingDeletions = body.statements.find(statement => ts.isVariableStatement(statement)
  && statement.declarationList.declarations.some(item => item.name.getText(source) === 'pendingModelDeletions'))
assert.ok(pendingDeletions)
const downloadsClosing = body.statements.find(statement => ts.isVariableStatement(statement)
  && statement.declarationList.declarations.some(item => item.name.getText(source) === 'downloadsClosing'))
assert.ok(downloadsClosing)
const directoryState = body.statements.filter(statement => ts.isVariableStatement(statement)
  && statement.declarationList.declarations.some(item => ['customModelWrites', 'modelDirectoryBusy'].includes(item.name.getText(source))))
assert.equal(directoryState.length, 2)
const queueWatch = body.statements.find(statement => ts.isExpressionStatement(statement)
  && statement.getText(source).startsWith('watch(downloadTasks,') && statement.getText(source).includes('pumpDownloadQueue'))
assert.ok(queueWatch)
const closeGuards = body.statements.filter(statement => ts.isExpressionStatement(statement) && ts.isCallExpression(statement.expression)
  && statement.expression.expression.getText(source) === 'registerWindowCloseGuard')
assert.ok(closeGuards.length)
const code = ts.transpileModule([pendingDeletions, downloadsClosing, ...directoryState, ...functions, queueWatch, ...closeGuards].map(statement => statement.getText(source)).join('\n'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText
const flush = async () => { for (let i = 0; i < 6; i++) { await nextTick(); await new Promise(resolve => setImmediate(resolve)) } }

function environment(t) {
  const calls = [], stops = [], waiting = new Map()
  const state = {
    i18n: { global: { t: key => key } }, syncingConfigs: ref(false), Error, computed, ref, crypto: { randomUUID }, BATCH_DOWNLOAD_CONCURRENCY, enqueueDownloads, isActiveDownloadStatus, takeQueuedDownloads,
    models: ref(['a', 'b', 'c', 'd'].map(name => ({ name, supported: true, downloaded: false, source: 'catalog' }))),
    downloadTasks: ref({}), downloadQueue: ref([]), deleteTasks: ref({}), deleteTaskIndex: ref({}),
    downloadStates: ref({}), downloadErrors: ref({}), downloadTaskIndex: ref({}),
    batchDeleteState: ref({ active: false, totalModels: 0, completedModels: 0, currentModel: '', failedModels: [] }),
    modelStorageSummary: ref(null), modelStorageSummaryLoadedAt: ref(0),
    residualCleanupState: ref({ active: false, taskId: '' }), customImportState: ref({ status: 'idle', taskId: '' }),
    isTauriRuntime: () => true,
    registerWindowCloseGuard(...args) { const stop = registerWindowCloseGuard(...args); stops.push(stop); return stop },
    useAppStore: () => ({ runtimeInfo: { ready: true }, async checkRuntimeInfo() {} }),
    useSettingsStore: () => ({ modelDir: 'C:/Models', downloadSource: 'modelscope', downloadMethod: 'requests' }),
    watch(...args) { const stop = watch(...args); stops.push(stop); return stop },
    async invoke(command, args) { calls.push({ command, ...args }); return command === 'cancel_task' ? true : { started: true } },
    waitForDeleteTask: name => new Promise((resolve, reject) => waiting.set(name, { resolve, reject })),
    watchSingleDeleteTask() {}, finalizeDeletedModel() {}, clearDeleteTask: name => { delete state.deleteTasks.value[name] },
    studioLog: { warn() {} }, appendLog: (logs, record) => [...logs, record],
  }
  const store = vm.runInNewContext(`${code}\n({modelDirectoryBusy, ${[...names].join(',')}})`, state)
  t.after(() => stops.forEach(stop => stop()))
  return { state, store, calls, close: runWindowCloseGuards, finishDeletion: (name, error) => error
    ? waiting.get(name).reject(error) : waiting.get(name).resolve({ resultModelInfo: null }),
    started: () => calls.filter(call => call.command === 'start_model_download').map(call => call.payload.model) }
}

function emitCancellations(h) {
  const invoke = h.state.invoke
  h.state.invoke = async (command, args) => {
    const result = await invoke(command, args)
    if (command === 'cancel_task') h.store.handleWorkerEvent({ type: 'task_cancelled', taskId: args.taskId, payload: {} })
    return result
  }
}

test('queued downloads use two slots and advance after completion', async t => {
  const h = environment(t)
  assert.equal(h.store.enqueueBatchDownload(['a', 'b', 'c']), 3)
  await flush()
  assert.deepEqual(h.started(), ['a', 'b'])
  assert.deepEqual(Array.from(h.state.downloadQueue.value), ['c'])
  h.state.downloadTasks.value.a.status = 'done'
  await flush()
  assert.deepEqual(h.started(), ['a', 'b', 'c'])
})

test('deleting a queued model removes it before a slot can start another download', async t => {
  const h = environment(t)
  h.store.enqueueBatchDownload(['a', 'b', 'c', 'd'])
  await flush()
  await h.store.deleteModel('c', 'batch')
  assert.equal(h.state.deleteTasks.value.c.status, 'deleting')
  assert.deepEqual(Array.from(h.state.downloadQueue.value), ['d'])
  assert.equal(h.store.enqueueBatchDownload(['c']), 0)
  h.state.downloadTasks.value.a.status = 'done'
  await flush()
  assert.deepEqual(h.started(), ['a', 'b', 'd'])
  h.state.deleteTasks.value.c.status = 'done'
  h.state.downloadTasks.value.b.status = 'done'
  await flush()
  assert.deepEqual(h.started(), ['a', 'b', 'd'])
})

test('model library deletion requests the library catalog', async t => {
  const h = environment(t)
  await h.store.deleteModel('c')
  assert.equal(h.calls.find(call => call.command === 'start_model_delete').payload.catalog, 'library')
})

test('the scheduler rechecks deletions when a queued model reaches a free slot', async t => {
  const h = environment(t)
  h.store.enqueueBatchDownload(['a', 'b', 'c', 'd'])
  await flush()
  h.state.deleteTasks.value.c = { status: 'deleting' }
  h.state.downloadTasks.value.a.status = 'done'
  await flush()
  assert.deepEqual(h.started(), ['a', 'b', 'd'])
})

test('batch deletion removes all targeted downloads before waiting for the first deletion', async t => {
  const h = environment(t)
  h.store.enqueueBatchDownload(['a', 'b', 'c', 'd'])
  await flush()
  const deleting = h.store.deleteStorageModels(['c', 'd'].map(id => ({ kind: 'catalog', id, name: id })))
  await flush()
  assert.equal(h.state.deleteTasks.value.c.status, 'deleting')
  assert.equal(h.calls.find(call => call.command === 'start_model_delete').payload.catalog, 'storage')
  assert.deepEqual(Array.from(h.state.downloadQueue.value), [])
  h.state.downloadTasks.value.a.status = 'done'
  await flush()
  assert.deepEqual(h.started(), ['a', 'b'])
  h.finishDeletion('c')
  await flush()
  assert.equal(h.state.deleteTasks.value.d.status, 'deleting')
  h.finishDeletion('d')
  await deleting
  assert.deepEqual(h.started(), ['a', 'b'])
})

test('terminal deletion states allow an explicit new download request', async t => {
  for (const status of ['done', 'error', 'cancelled']) {
    const h = environment(t)
    h.state.deleteTasks.value.a = { status }
    assert.equal(h.store.enqueueBatchDownload(['a']), 1, status)
    await flush()
    assert.deepEqual(h.started(), ['a'], status)
  }
})

test('later batch deletion targets stay blocked until their deletion has completed', async t => {
  const h = environment(t)
  const deleting = h.store.deleteStorageModels(['c', 'd'].map(id => ({ kind: 'catalog', id, name: id })))
  await flush()
  assert.equal(h.state.deleteTasks.value.c.status, 'deleting')
  assert.equal(h.state.deleteTasks.value.d, undefined)
  const added = h.store.enqueueBatchDownload(['d', 'a'])
  await flush()
  const started = h.started()
  h.finishDeletion('c')
  await flush()
  h.finishDeletion('d')
  await deleting
  assert.equal(added, 1)
  assert.deepEqual(started, ['a'])
  assert.equal(h.store.enqueueBatchDownload(['d']), 1)
  await flush()
  assert.deepEqual(h.started(), ['a', 'd'])
})

test('manual downloads cannot start a later batch deletion target', async t => {
  const h = environment(t)
  const deleting = h.store.deleteStorageModels(['c', 'd'].map(id => ({ kind: 'catalog', id, name: id })))
  await flush()
  const started = await h.store.downloadModel('d')
  h.finishDeletion('c')
  await flush()
  h.finishDeletion('d')
  await deleting
  assert.equal(started, false)
  assert.deepEqual(h.started(), [])
})

test('failed and cancelled deletions release their targets while later deletions remain protected', async t => {
  const h = environment(t)
  const deleting = h.store.deleteStorageModels(['c', 'd'].map(id => ({ kind: 'catalog', id, name: id })))
  await flush()
  h.finishDeletion('c', new Error('Delete failed'))
  await flush()
  assert.equal(h.store.canQueueDownload('c'), true)
  assert.equal(h.store.canQueueDownload('d'), false)
  h.finishDeletion('d', new Error('Delete cancelled'))
  await deleting
  assert.equal(h.store.canQueueDownload('d'), true)
  assert.deepEqual(Array.from(h.state.batchDeleteState.value.failedModels), ['c', 'd'])
})

test('batch deletion updates cached model rows without requiring a summary refresh', async t => {
  const h = environment(t)
  h.state.modelStorageSummary.value = {
    models: [{ name: 'c', downloaded: true, sizeBytes: 120, files: [{ path: 'c', sizeBytes: 120, exists: true }] }],
    toolModels: [], totalBytes: 120, downloadedCount: 1,
  }
  const deleting = h.store.deleteStorageModels([{ kind: 'catalog', id: 'c', name: 'c' }])
  await flush()
  h.finishDeletion('c')
  await deleting
  assert.equal(h.store.canQueueDownload('c'), true)
  assert.equal(h.state.modelStorageSummary.value.models[0].downloaded, false)
  assert.equal(h.state.modelStorageSummary.value.totalBytes, 0)
  assert.equal(h.state.modelStorageSummary.value.downloadedCount, 0)
  assert.equal(h.state.modelStorageSummary.value.models[0].files[0].exists, false)
  assert.ok(!h.calls.some(call => call.command === 'get_model_storage_summary'))
})

test('tool deletion without a refreshed summary removes the row and updates the cached totals', async t => {
  const h = environment(t)
  h.state.modelStorageSummary.value = {
    models: [], toolModels: [{ id: 'asr1', name: 'ASR', tool: 'asr', sizeBytes: 100 }],
    totalBytes: 120, toolModelsBytes: 100, downloadedCount: 2,
  }
  h.state.modelStorageSummaryLoadedAt.value = Date.now()
  await h.store.deleteStorageModels([{ kind: 'tool', id: 'asr1', name: 'ASR', tool: 'asr' }])
  assert.deepEqual(h.calls.map(call => call.command), ['delete_tool_model'])
  const summary = h.state.modelStorageSummary.value
  assert.equal(summary.toolModels.length, 0)
  assert.equal(summary.toolModelsBytes, 0)
  assert.equal(summary.totalBytes, 20)
  assert.equal(summary.downloadedCount, 1)
  assert.equal(h.state.modelStorageSummaryLoadedAt.value, 0)
  assert.equal(h.state.batchDeleteState.value.failedModels.length, 0)
})

for (const pause of [false, true]) {
  test(`manually starting a queued model removes its queue entry and ${pause ? 'pausing' : 'cancelling'} cannot restart it`, async t => {
    const h = environment(t)
    h.store.enqueueBatchDownload(['a', 'b', 'c'])
    await flush()
    assert.equal(await h.store.downloadModel('c'), true)
    await flush()
    assert.equal(await h.store.cancelDownload('c', pause), true)
    h.state.downloadTasks.value.a.status = 'done'
    await flush()
    assert.deepEqual(Array.from(h.state.downloadQueue.value), [])
    assert.deepEqual(h.started(), ['a', 'b', 'c'])
    assert.equal(h.state.downloadTasks.value.c.status, pause ? 'paused' : 'cancelled')
  })
}

test('cancelling a queued model without a running task removes it and reports success', async t => {
  const h = environment(t)
  h.store.enqueueBatchDownload(['a', 'b', 'c'])
  await flush()
  assert.equal(await h.store.cancelDownload('c'), true)
  h.state.downloadTasks.value.a.status = 'done'
  await flush()
  assert.deepEqual(Array.from(h.state.downloadQueue.value), [])
  assert.deepEqual(h.started(), ['a', 'b'])
  assert.equal(await h.store.cancelDownload('missing'), false)
})

test('cancelling a manual queued download during preparation never starts its worker later', async t => {
  const h = environment(t)
  h.store.enqueueBatchDownload(['a', 'b', 'c'])
  await flush()
  let release
  const runtimeCheck = new Promise(resolve => { release = resolve })
  h.state.useAppStore = () => ({ runtimeInfo: { ready: true }, checkRuntimeInfo: () => runtimeCheck })
  const starting = h.store.downloadModel('c')
  assert.equal(h.state.downloadTasks.value.c.status, 'preparing')
  assert.equal(await h.store.cancelDownload('c'), true)
  h.state.downloadTasks.value.a.status = 'done'
  await flush()
  release()
  await starting
  await flush()
  assert.deepEqual(Array.from(h.state.downloadQueue.value), [])
  assert.deepEqual(h.started(), ['a', 'b'])
})

test('a failed manual start stays out of the queue while other queued models continue', async t => {
  const h = environment(t)
  h.store.enqueueBatchDownload(['a', 'b', 'c', 'd'])
  await flush()
  const invoke = h.state.invoke
  h.state.invoke = async (command, args) => {
    const result = await invoke(command, args)
    if (command === 'start_model_download' && args.payload.model === 'c') throw new Error('Start failed')
    return result
  }
  await assert.rejects(h.store.downloadModel('c'), /Start failed/)
  h.state.downloadTasks.value.a.status = 'done'
  await flush()
  assert.deepEqual(h.started(), ['a', 'b', 'c', 'd'])
  assert.equal(h.state.downloadTasks.value.c.status, 'error')
})

test('an unavailable runtime clears waiting downloads before failed tasks release their slots', async t => {
  const h = environment(t)
  h.state.useAppStore = () => ({ runtimeInfo: { ready: false }, async checkRuntimeInfo() {} })
  h.store.enqueueBatchDownload(['a', 'b', 'c', 'd'])
  await flush()
  assert.deepEqual(Object.keys(h.state.downloadTasks.value), ['a', 'b'])
  assert.deepEqual(Array.from(h.state.downloadQueue.value), [])
  assert.deepEqual(h.started(), [])
})

test('downloads waiting for a runtime installation keep their queue and resume after activation', async t => {
  const h = environment(t)
  let release
  const installation = new Promise(resolve => { release = resolve })
  const app = { runtimeInfo: { ready: false }, runtimeInstallStatus: 'installing',
    waitForRuntimeInstall: () => installation, async checkRuntimeInfo() {} }
  h.state.useAppStore = () => app
  h.store.enqueueBatchDownload(['a', 'b', 'c'])
  await flush()
  assert.deepEqual(Array.from(h.state.downloadQueue.value), ['c'])
  assert.deepEqual(h.started(), [])
  app.runtimeInfo.ready = true
  app.runtimeInstallStatus = 'success'
  release()
  await flush()
  assert.deepEqual(h.started(), ['a', 'b'])
  h.state.downloadTasks.value.a.status = 'done'
  await flush()
  assert.deepEqual(h.started(), ['a', 'b', 'c'])
})

test('an unavailable runtime stops the queue before asynchronous worker cleanup finishes', async t => {
  const h = environment(t)
  const cleanup = []
  h.state.downloadTasks.value.d = { status: 'downloading' }
  h.state.useAppStore = () => ({ runtimeInfo: { ready: false }, async checkRuntimeInfo() {} })
  h.state.invoke = async command => command === 'cancel_task'
    ? new Promise(resolve => cleanup.push(() => resolve(true))) : { started: true }
  h.store.enqueueBatchDownload(['a', 'b'])
  await flush()
  assert.equal(cleanup.length, 1)
  h.state.downloadTasks.value.d.status = 'done'
  await flush()
  const attempted = Object.keys(h.state.downloadTasks.value).sort()
  cleanup.forEach(resolve => resolve())
  await flush()
  assert.deepEqual(attempted, ['a', 'd'])
  assert.deepEqual(Array.from(h.state.downloadQueue.value), [])
})

test('window-close cancellation events cannot start replacements outside the cancellation snapshot', async t => {
  const h = environment(t)
  h.store.enqueueBatchDownload(['a', 'b', 'c', 'd'])
  await flush()
  emitCancellations(h)
  await h.close()
  await flush()
  assert.deepEqual(h.started(), ['a', 'b'])
  assert.deepEqual(Array.from(h.state.downloadQueue.value), [])
  assert.equal(Object.values(h.state.downloadTasks.value).some(task => isActiveDownloadStatus(task.status)), false)
})

test('downloads freeze before runtime cleanup and reject new requests throughout closure', async t => {
  const h = environment(t)
  h.store.enqueueBatchDownload(['a', 'b', 'c'])
  await flush()
  emitCancellations(h)
  let observed
  const remove = registerWindowCloseGuard(async () => {
    observed = { selectable: h.store.canQueueDownload('d'), added: h.store.enqueueBatchDownload(['d']),
      started: await h.store.downloadModel('d') }
  }, 80)
  t.after(remove)
  await h.close()
  await flush()
  assert.deepEqual(observed, { selectable: false, added: 0, started: false })
  assert.deepEqual(h.started(), ['a', 'b'])
  assert.equal(h.store.enqueueBatchDownload(['c']), 0)
})

test('cancelled closure restores download eligibility and future queue scheduling', async t => {
  const h = environment(t)
  h.store.enqueueBatchDownload(['a', 'b', 'c'])
  await flush()
  emitCancellations(h)
  const remove = registerWindowCloseGuard(() => { throw new Error('Save blocked') }, -100)
  t.after(remove)
  await assert.rejects(h.close(), /Save blocked/)
  assert.equal(h.store.canQueueDownload('d'), true)
  assert.equal(h.store.enqueueBatchDownload(['d']), 1)
  await flush()
  assert.deepEqual(h.started(), ['a', 'b', 'd'])
})

for (const installing of [false, true]) {
  test(`closing while a download waits for ${installing ? 'runtime installation' : 'runtime metadata'} cannot start its worker later`, async t => {
    const h = environment(t)
    let release
    const gate = new Promise(resolve => { release = resolve })
    h.state.useAppStore = () => ({ runtimeInfo: { ready: true }, runtimeInstallStatus: installing ? 'installing' : 'idle',
      waitForRuntimeInstall: () => gate, checkRuntimeInfo: () => installing ? Promise.resolve() : gate })
    const starting = h.store.downloadModel('a')
    await flush()
    await h.close()
    release()
    assert.equal(await starting, false)
    await flush()
    assert.deepEqual(h.started(), [])
    assert.equal(isActiveDownloadStatus(h.state.downloadTasks.value.a.status), false)
  })
}

test('a worker acknowledged after window cleanup is cancelled again instead of escaping closure', async t => {
  const h = environment(t)
  const invoke = h.state.invoke
  let acknowledge, cancellations = 0
  h.state.invoke = async (command, args) => {
    const result = await invoke(command, args)
    if (command === 'start_model_download') return new Promise(resolve => { acknowledge = () => resolve(result) })
    if (command === 'cancel_task') return ++cancellations > 1
    return result
  }
  const starting = h.store.downloadModel('a')
  await flush()
  await h.close()
  assert.equal(cancellations, 1)
  acknowledge()
  assert.equal(await starting, false)
  assert.equal(cancellations, 2)
  assert.equal(h.state.downloadTasks.value.a.status, 'cancelled')
})

for (const failed of [false, true]) {
  test(`downloads wait for configuration sync and resume after ${failed ? 'failure' : 'success'}`, async t => {
    const h = environment(t)
    const wait = Promise.withResolvers()
    const invoke = h.state.invoke
    h.state.invoke = (command, args) => command === 'sync_catalog_configs' ? wait.promise : invoke(command, args)
    assert.equal(h.store.modelDirectoryBusy.value, false)
    const sync = h.store.syncCatalogConfigs()
    assert.equal(h.store.modelDirectoryBusy.value, true)
    assert.equal(h.store.enqueueBatchDownload(['a', 'b']), 2)
    await h.store.downloadModel('c')
    await flush()
    assert.deepEqual(h.started(), [])
    assert.deepEqual(Array.from(h.state.downloadQueue.value), ['a', 'b', 'c'])
    if (failed) {
      wait.reject(new Error('RUNTIME_BUSY'))
      await assert.rejects(sync, /RUNTIME_BUSY/)
    } else {
      wait.resolve({ updated: 0 })
      await sync
    }
    await flush()
    assert.deepEqual(h.started(), ['a', 'b'])
    assert.deepEqual(Array.from(h.state.downloadQueue.value), ['c'])
    assert.equal(h.state.syncingConfigs.value, false)
  })
}

test('migration blocks model writes and queued or active downloads block configuration sync', async t => {
  const h = environment(t)
  const settings = h.state.useSettingsStore()
  h.state.useSettingsStore = () => settings
  settings.isModelDirMigrating = true
  await assert.rejects(h.store.syncCatalogConfigs(), /RUNTIME_BUSY/)
  await assert.rejects(h.store.deleteModel('a'), /models.modelWriteBlocked/)
  await assert.rejects(h.store.downloadModel('a'), /models.modelWriteBlocked/)
  assert.equal(h.store.enqueueBatchDownload(['a']), 0)
  assert.equal(h.state.downloadQueue.value.length, 0)
  settings.isModelDirMigrating = false
  h.state.downloadQueue.value = ['a']
  await assert.rejects(h.store.syncCatalogConfigs(), /RUNTIME_BUSY/)
  h.state.downloadQueue.value = []
  h.state.downloadTasks.value.a = { status: 'preparing' }
  await assert.rejects(h.store.syncCatalogConfigs(), /RUNTIME_BUSY/)
  assert.equal(h.calls.length, 0)
})

test('directory changes and sync wait for single deletion, tool batches, cleanup and imports', async t => {
  const h = environment(t)
  const assertBusy = async () => {
    assert.equal(h.store.modelDirectoryBusy.value, true)
    await assert.rejects(h.store.syncCatalogConfigs(), /RUNTIME_BUSY/)
  }
  await h.store.deleteModel('a')
  await assertBusy()
  for (const status of ['done', 'error', 'cancelled']) {
    h.state.deleteTasks.value.a.status = status
    assert.equal(h.store.modelDirectoryBusy.value, false)
  }
  h.state.batchDeleteState.value.active = true
  await assertBusy()
  h.state.batchDeleteState.value.active = false
  await h.store.cleanupModelResidualFiles()
  await assertBusy()
  h.store.handleWorkerEvent({ type: 'model_residual_cleanup_done', taskId: h.state.residualCleanupState.value.taskId, payload: {} })
  assert.equal(h.store.modelDirectoryBusy.value, false)
  await h.store.importCustomModel({ name: 'local' })
  await assertBusy()
  h.state.customImportState.value.status = 'success'
  assert.equal(h.store.modelDirectoryBusy.value, false)
  assert.ok(!h.calls.some(call => call.command === 'sync_catalog_configs'))
})

test('configuration sync rejects conflicting writes before reserving targets or removing queued downloads', async t => {
  const h = environment(t)
  const wait = Promise.withResolvers()
  const invoke = h.state.invoke
  h.state.invoke = (command, args) => command === 'sync_catalog_configs' ? wait.promise : invoke(command, args)
  const syncing = h.store.syncCatalogConfigs()
  h.store.enqueueBatchDownload(['a'])
  for (const write of [
    () => h.store.deleteModel('a'),
    () => h.store.deleteStorageModels([{ kind: 'catalog', id: 'a', name: 'a' }]),
    () => h.store.deleteStorageModels([{ kind: 'tool', id: 'asr1', name: 'ASR', tool: 'asr' }]),
    () => h.store.cleanupModelResidualFiles(),
    () => h.store.importCustomModel({ name: 'local' }),
    () => h.store.removeCustomModel('local', true),
    () => h.store.relinkCustomModel('local', 'weights'),
  ]) await assert.rejects(write(), /models.modelWriteBlocked/)
  assert.deepEqual(h.calls, [])
  assert.deepEqual(Array.from(h.state.downloadQueue.value), ['a'])
  assert.equal(h.state.batchDeleteState.value.active, false)
  assert.equal(h.state.residualCleanupState.value.active, false)
  wait.resolve({ updated: 0 })
  await syncing
  await flush()
  assert.deepEqual(h.started(), ['a'])
})

test('custom model changes keep the directory busy until success or failure', async t => {
  const h = environment(t)
  h.state.loadModels = async () => {}
  const wait = Promise.withResolvers()
  h.state.invoke = command => command === 'unregister_custom_model' ? wait.promise : Promise.reject(new Error('relink failed'))
  const removing = h.store.removeCustomModel('local', true)
  await assert.rejects(h.store.syncCatalogConfigs(), /RUNTIME_BUSY/)
  await assert.rejects(h.store.relinkCustomModel('other', 'weights'), /relink failed/)
  assert.equal(h.store.modelDirectoryBusy.value, true)
  wait.resolve({ deletedFiles: true })
  assert.equal((await removing).deletedFiles, true)
  assert.equal(h.store.modelDirectoryBusy.value, false)
})
