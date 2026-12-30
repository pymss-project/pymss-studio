import assert from 'node:assert/strict'
import test, { after, afterEach } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createPinia, setActivePinia } from 'pinia'
import { createServer } from 'vite'

const vite = await createServer({
  configFile: false,
  server: { middlewareMode: true, hmr: false, watch: null },
  appType: 'custom',
  optimizeDeps: { noDiscovery: true },
  resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
  plugins: [{
    name: 'stub-output-directory-store-environment',
    enforce: 'pre',
    transform(_code, id) {
      const path = id.replaceAll('\\', '/')
      if (path.endsWith('/src/stores/settings.ts')) {
        return `
          import { reactive } from 'vue'
          export const settings = reactive({
            maxConcurrentSeparations: 1,
            modelDir: '',
            outputDir: 'D:/DefaultOutput', downloadSource: 'modelscope', downloadMethod: 'aria2c',
            defaultFormat: 'wav', developerMode: false,
            getRuntimeDeviceConfig: () => ({ device: 'cpu', deviceIds: [] }),
            getAudioParams: () => ({}),
          })
          export function useSettingsStore() { return settings }
        `
      }
      if (path.endsWith('/src/i18n/index.ts')) {
        return `
          import { createI18n } from 'vue-i18n'
          import zh from '/src/i18n/zh-CN.json'
          import en from '/src/i18n/en.json'
          const { global } = createI18n({ legacy: false, locale: 'zh-CN', messages: { 'zh-CN': zh, en } })
          export default { global: { locale: global.locale, t: (key, ...args) => key.startsWith('settings.taskNotification.') ? global.t(key, ...args) : key } }
        `
      }
      return null
    },
  }],
})

after(() => vite.close())
const { settings } = await vite.ssrLoadModule('/src/stores/settings.ts')
const { useTaskStore } = await vite.ssrLoadModule('/src/stores/task.ts')
const { useModelStore } = await vite.ssrLoadModule('/src/stores/model.ts')
const { useAppStore } = await vite.ssrLoadModule('/src/stores/app.ts')
const { selectQueuedJobGroups, formatTaskDuration } = await vite.ssrLoadModule('/src/features/tasks/lifecycle.ts')
const { describeTaskReminder } = await vite.ssrLoadModule('/src/features/tasks/reminders.ts')
const { runWindowCloseGuards, registerWindowCloseGuard } = await vite.ssrLoadModule('/src/utils/windowCloseGuards.ts')
const { default: i18n } = await vite.ssrLoadModule('/src/i18n/index.ts')
const stores = []
const waitForSave = () => new Promise(resolve => setTimeout(resolve, 180))

afterEach(async () => {
  await waitForSave()
  for (const store of stores.splice(0)) store.$dispose()
  Reflect.deleteProperty(globalThis, 'window')
  Reflect.deleteProperty(globalThis, 'localStorage')
  settings.modelDir = ''
  settings.outputDir = 'D:/DefaultOutput'
  settings.downloadSource = 'modelscope'
  settings.maxConcurrentSeparations = 1
  settings.taskSystemNotifications = false
  settings.appPaths = null
})

function storage(initial = {}) {
  const values = new Map(Object.entries(initial).map(([key, value]) => [
    `pymss-studio:${key}`, JSON.stringify(value),
  ]))
  globalThis.window = {}
  globalThis.localStorage = {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  }
  return values
}

async function newStore(platform = 'win32') {
  const pinia = createPinia()
  setActivePinia(pinia)
  const task = useTaskStore(pinia)
  const model = useModelStore(pinia)
  const app = useAppStore(pinia)
  app.envInfo = { platform }
  stores.push(task, model, app)
  await Promise.all([task.initialize(), model.initialize()])
  const resolution = {
    version: 1, sampleRate: 44100, fingerprint: 'output-directory-model-v1',
    defaults: { batch_size: 1, chunk_size: 573300, overlap_size: 28665, standardize: false, normalize: false },
    capabilities: { batch_size: { kind: 'free', min: 1 }, chunk_size: { kind: 'free', min: 1025 }, overlap_size: { kind: 'free', min: 0 }, standardize: { kind: 'free' }, normalize: { kind: 'free' } },
    overlap: { kind: 'samples' },
  }
  const entry = { name: 'model-a', modelType: 'bs_roformer', inferenceParamMeta: { resolution }, defaultInferenceParams: resolution.defaults }
  model.models = [entry]
  model.selectedInfo = entry
  // Output-path tests supply metadata at the native boundary; no browser/worker is running here.
  model.ensureModelMetadata = async () => entry
  model.selectedModel = 'model-a'
  task.applySelectedModelDefaults(resolution.defaults, 'bs_roformer', undefined, model.getModelInferenceOverrides('model-a'))
  task.addInputFiles(['D:/Audio/song.wav'])
  return task
}

const workflow = {
  id: 'workflow-a', name: 'Workflow',
  definition: { version: 1, steps: [{ id: 'split', model: 'model-a', input: 'input', stems: ['vocals'], save: { vocals: 'vocals' } }] },
}

test('the initial separation directory follows Settings until a custom directory is entered', async () => {
  storage()
  const task = await newStore()
  assert.equal(task.separateOutputDir, 'D:/DefaultOutput')
  assert.equal(task.separateTemporaryOutputDir, '')
  settings.outputDir = 'F:/NewDefault'
  assert.equal(task.separateOutputDir, 'F:/NewDefault')
  task.separateTemporaryOutputDir = ' E:/CustomOutput '
  assert.equal(task.separateOutputDir, 'E:/CustomOutput')
  assert.equal(settings.outputDir, 'F:/NewDefault')
})

test('a custom directory survives page reuse but resets to Settings on application restart', async () => {
  const values = storage()
  const task = await newStore()
  task.separateTemporaryOutputDir = 'E:/CustomOutput'
  assert.equal(useTaskStore(), task)
  assert.equal(useTaskStore().separateOutputDir, 'E:/CustomOutput')
  task.separateOutputLayout = 'folders'
  await waitForSave()
  assert.equal(Object.hasOwn(JSON.parse(values.get('pymss-studio:separate-state')), 'temporaryOutputDir'), false)
  settings.outputDir = 'F:/NewDefault'
  assert.equal((await newStore()).separateOutputDir, 'F:/NewDefault')
})

test('clearing a directory restores inheritance for the current session', async () => {
  storage()
  const task = await newStore()
  task.separateTemporaryOutputDir = 'E:/CustomOutput'
  task.separateTemporaryOutputDir = ''
  assert.equal(task.separateOutputDir, 'D:/DefaultOutput')
  settings.outputDir = 'F:/NewDefault'
  assert.equal(task.separateOutputDir, 'F:/NewDefault')
})

test('legacy persisted custom directories are ignored on startup', async () => {
  storage({ 'separate-state': { temporaryOutputDir: 'E:/LegacyOutput' } })
  const task = await newStore()
  assert.equal(task.separateTemporaryOutputDir, '')
  assert.equal(task.separateOutputDir, 'D:/DefaultOutput')
})

for (const selectedDirectory of [undefined, 'E:/WorkflowOutput']) {
  test(`native graph submission and retry preserve the ${selectedDirectory ? 'selected' : 'default'} output root and graph parameters`, async () => {
    storage()
    const task = await newStore()
    const definition = {
      nodes: [
        { id: 1, type: 'pymss_load_audio_batch', widgets_values: ['D:/Music', true, false, ''] },
        { id: 2, type: 'pymss_save_audio', widgets_values: ['', 'stems', '44100'] },
      ], links: [[1, 1, 0, 2, 0, 'AUDIO']],
    }
    const saved = structuredClone(definition)
    const bindings = {
      inputs: { '1': { files: ['D:/Other/first.wav', 'D:/Other/second.wav'] } },
      outputs: { '2': 'E:/Ignored' }, primaryInput: '1', outputLayout: 'folders',
      outputDirectory: selectedDirectory,
    }
    const submitted = await task.startWorkbenchInference({ ...workflow, definition }, bindings)
    assert.equal(submitted.total, 1)
    const original = submitted.tasks[0]
    assert.equal(original.input, '')
    assert.equal(original.output, selectedDirectory || 'D:/DefaultOutput')
    assert.equal(original.jobOutput, original.output)
    assert.equal(settings.outputDir, 'D:/DefaultOutput')
    assert.equal(original.runConfig.outputLayout, 'flat')
    assert.equal(original.runConfig.workbench.nativeGraph, true)
    assert.deepEqual(original.runConfig.workflowDefinition, saved)
    assert.deepEqual(original.runConfig.workbench.outputs, {})
    definition.nodes[0].widgets_values[0] = 'D:/Changed'
    assert.deepEqual(original.runConfig.workbench.sourceDefinition, saved)
    original.status = 'failed'
    settings.outputDir = 'F:/NextRun'
    bindings.outputDirectory = 'G:/NextSelection'
    const retried = await task.retryTask(original.id)
    assert.equal(retried.output, original.output)
    assert.deepEqual(retried.runConfig, JSON.parse(JSON.stringify(original.runConfig)))
  })
}

test('clearing the native graph directory restores the current default for new runs', async () => {
  storage()
  const task = await newStore()
  const graph = { ...workflow, definition: { nodes: [{ id: 1, type: 'pymss_save_audio' }], links: [] } }
  const bindings = { inputs: {}, outputs: {}, primaryInput: '', outputLayout: 'flat', outputDirectory: 'E:/Selected' }
  const first = await task.startWorkbenchInference(graph, bindings)
  delete bindings.outputDirectory
  settings.outputDir = 'F:/NewDefault'
  const second = await task.startWorkbenchInference(graph, bindings)
  assert.equal(first.tasks[0].output, 'E:/Selected')
  assert.equal(second.tasks[0].output, 'F:/NewDefault')
})


for (const layout of ['flat', 'folders']) {
  test(`simple workbench ${layout} output roots use the chosen directory and remain frozen on retry`, async () => {
    storage()
    const task = await newStore()
    settings.outputDir = 'D:/UnavailableDefault'
    const bindings = { inputs: { input: { files: ['D:/Audio/song.wav'] } }, outputs: {},
      outputDirectory: 'E:/WorkflowOutput', primaryInput: 'input', outputLayout: layout }
    const submitted = await task.startWorkbenchInference({ ...workflow, updatedAt: 1 }, bindings)
    const first = submitted.tasks[0]
    assert.equal(first.jobOutput, 'E:/WorkflowOutput')
    assert.equal(first.output, layout === 'flat' ? 'E:/WorkflowOutput' : 'E:/WorkflowOutput/song')
    assert.equal(first.runConfig.workbench.outputs['save:split:vocals'].replaceAll('\\', '/'), first.output)
    first.status = 'failed'
    settings.outputDir = 'F:/LaterDefault'
    bindings.outputDirectory = 'G:/NextRun'
    const retry = await task.retryTask(first.id)
    assert.equal(retry.jobOutput, 'E:/WorkflowOutput')
    assert.equal(retry.output, first.output)
    assert.deepEqual(retry.runConfig, JSON.parse(JSON.stringify(first.runConfig)))
  })
}

test('workbench batches share one input list through history, remote selection and retries', async () => {
  const values = storage()
  const task = await newStore()
  const files = ['one', 'two', 'three', 'four'].map(name => 'D:/Audio/' + name + '.wav')
  const bindings = { inputs: { input: { files: [...files] } }, outputs: {}, primaryInput: 'input', outputLayout: 'flat' }
  const submitted = await task.startWorkbenchInference(workflow, bindings)
  bindings.inputs.input.files.reverse()
  const snapshot = item => item.runConfig.workbench
  assert.equal(snapshot(submitted.tasks[0]).bindings, snapshot(submitted.tasks[1]).bindings)
  assert.deepEqual(snapshot(submitted.tasks[0]).bindings.inputs.input.files, files)
  for (const item of task.tasks) item.status = 'failed'
  task.removeTask(submitted.tasks[0].id)
  await runWindowCloseGuards()
  const history = JSON.parse(values.get('pymss-studio:task-history'))
  assert.equal(history.tasks.length, 3)
  const countPaths = items => items.reduce((n, item) => n + (snapshot(item).bindings.inputs.input?.files.length || 0), 0)
  assert.equal(countPaths(history.tasks), files.length)

  const restored = await newStore()
  const job = restored.allJobs.find(item => item.id === submitted.jobId)
  assert.deepEqual(job.tasks.map(item => item.input), files.slice(1))
  const { compactWorkbenchJob } = await vite.ssrLoadModule('/src/features/tasks/workbenchBatch.ts')
  const { useWorkbenchStore } = await vite.ssrLoadModule('/src/stores/workbench.ts')
  const remote = JSON.parse(JSON.stringify(compactWorkbenchJob(job)))
  assert.equal(countPaths([remote.primary, ...remote.tasks]), files.length)
  const mirror = useWorkbenchStore()
  mirror.applyRemoteState({ workflowKey: workflow.id, jobs: [remote] })
  const mirrored = mirror.remoteJobs[workflow.id][0]
  for (const item of mirrored.tasks) {
    assert.equal(snapshot(item).bindings, snapshot(mirrored.primary).bindings)
    assert.deepEqual(snapshot(item).bindings.inputs.input.files, files)
  }
  assert.deepEqual(snapshot(job.tasks.at(-1)).bindings.inputs.input.files, files)
  const retries = restored.retryFailedTasks(job.tasks.map(item => item.id))
  assert.deepEqual(retries.errors, [])
  assert.deepEqual(retries.tasks.map(item => item.input), files.slice(1))
  assert.equal(new Set(retries.tasks.map(item => item.jobId)).size, 1)
  assert.deepEqual(snapshot(retries.tasks.at(-1)).bindings.inputs.input.files, files)
  assert.equal(snapshot(retries.tasks[0]).bindings, snapshot(retries.tasks[1]).bindings)
})

test('old workbench history preserves each job and single-item retry after removing its stored representative', async () => {
  const values = storage()
  const task = await newStore()
  for (const prefix of ['first', 'second']) {
    const files = [1, 2, 3].map(i => 'D:/Audio/' + prefix + i + '.wav')
    await task.startWorkbenchInference(workflow, {
      inputs: { input: { files } }, outputs: {}, primaryInput: 'input', outputLayout: 'flat',
    })
  }
  for (const item of task.tasks) item.status = 'failed'
  await runWindowCloseGuards()
  values.set('pymss-studio:task-history', JSON.stringify({ tasks: task.tasks }))
  const legacy = await newStore()
  legacy.removeTask(legacy.tasks[0].id)
  await runWindowCloseGuards()
  const restored = await newStore()
  for (const job of restored.allJobs) {
    const item = job.tasks.at(-1)
    const retry = await restored.retryTask(item.id)
    assert.equal(retry.input, item.input)
    const prefix = item.input.includes('first') ? 'first' : 'second'
    assert.deepEqual(retry.runConfig.workbench.bindings.inputs.input.files,
      [1, 2, 3].map(i => 'D:/Audio/' + prefix + i + '.wav'))
  }
})

test('clearing the simple workbench directory restores the default for new runs', async () => {
  storage()
  const task = await newStore()
  const submitted = await task.startWorkbenchInference(workflow, {
    inputs: { input: { files: ['D:/Audio/song.wav'] } }, outputs: {}, primaryInput: 'input', outputLayout: 'flat',
  })
  assert.equal(submitted.tasks[0].jobOutput, settings.outputDir)
})

test('a failed workbench task retains every published output and its original path', async () => {
  storage()
  const task = await newStore()
  const { tasks: [submitted] } = await task.startWorkbenchInference(workflow, {
    inputs: { input: { files: ['D:/Audio/song.wav'] } }, outputs: {}, primaryInput: 'input', outputLayout: 'flat',
  })
  const outputs = Array.from({ length: 51 }, (_, i) => ({
    nodeId: `save-${i}`, stem: `track-${i}`, path: `D:/Music/token=take-02/track-${i}.wav`,
  }))
  const files = outputs.map(output => output.path)
  task.handleWorkerEvent({ type: 'error', taskId: submitted.id, payload: {
    code: 'WORKFLOW_RUN_FAILED', message: 'Output directory unavailable', nodeId: 'save-failed', outputs, files,
  } })
  const failed = task.tasks.find(item => item.id === submitted.id)
  assert.equal(failed.status, 'failed')
  assert.deepEqual(failed.outputs, outputs)
  assert.deepEqual(failed.files, files)
})

test('simple workbench batches retain the selected file order when tasks share a timestamp', async () => {
  storage()
  const task = await newStore()
  const submitted = await task.startWorkbenchInference(workflow, {
    inputs: { input: { files: ['D:/Audio/first.wav', 'D:/Audio/second.wav', 'D:/Audio/third.wav'] } },
    outputs: {}, primaryInput: 'input', outputLayout: 'flat',
  })
  assert.deepEqual(submitted.tasks.map(item => item.batchIndex), [0, 1, 2])
  // Tasks are inserted at the front of the store. Equal timestamps must still
  // produce the source order consumed by the worker's `inputIndex` field.
  for (const item of task.tasks) item.createdAt = 1
  const expected = ['D:/Audio/first.wav', 'D:/Audio/second.wav', 'D:/Audio/third.wav']
  assert.deepEqual(selectQueuedJobGroups(task.tasks, 1)[0].map(item => item.input), expected)
  for (const jobs of [task.allJobs, task.sessionJobs]) {
    assert.deepEqual(jobs[0].tasks.map(item => item.input), expected)
    assert.equal(jobs[0].primary.input, expected[0])
  }
  for (const item of task.tasks) {
    item.status = 'done'
    item.files = [item.input]
  }
  assert.deepEqual(task.resultJobs[0].tasks.map(item => item.input), expected)
  assert.equal(task.resultJobs[0].primary.input, expected[0])
})

test('focused progress keeps batch order stable and ignores unrelated history', async () => {
  storage()
  const task = await newStore()
  const previous = await task.startSeparation()
  task.clearInputFiles()
  task.addInputFiles(['D:/Audio/first.wav', 'D:/Audio/second.wav'])
  const current = await task.startSeparation()
  const old = task.tasks.find(item => item.jobId === previous.jobId)
  old.status = 'done'
  let unrelatedReads = 0
  Object.defineProperty(old, 'outputs', { configurable: true, get() { unrelatedReads++; return [] } })
  const first = task.getJobById(current.jobId)
  assert.deepEqual(first.tasks.map(item => item.input), task.inputFiles)
  first.tasks[0].status = 'separating'
  first.tasks[0].progress = 40
  const updated = task.getJobById(current.jobId)
  assert.equal(updated.progress, 20)
  assert.equal(unrelatedReads, 0)
  assert.equal(updated.tasks, first.tasks)
  assert.equal(task.getJobById(null), null)
  assert.equal(task.getJobById('absent'), null)
  assert.deepEqual(task.sessionTasks.map(item => item.id), task.tasks.map(item => item.id))
  task.clearFinishedSessionJobs([previous.jobId])
  assert.deepEqual(task.sessionTasks.map(item => item.id), task.tasks.filter(item => item.jobId === current.jobId).map(item => item.id))
  assert.equal(task.getJobById(previous.jobId).status, 'done')
  task.tasks = task.tasks.filter(item => item.jobId !== current.jobId)
  assert.equal(task.getJobById(current.jobId), null)
  assert.deepEqual(task.sessionTasks, [])
})

test('scoped session cleanup retains workflow records and all underlying tasks', async () => {
  storage()
  const task = await newStore()
  const modelRun = await task.startSeparation()
  const quickRun = await task.startWorkflowInference(workflow)
  const workflowRun = await task.startWorkbenchInference(workflow, {
    inputs: { input: { files: ['D:/Workflow.wav'] } }, outputs: {}, primaryInput: 'input', outputLayout: 'flat',
  })
  task.tasks.forEach(item => { item.status = 'done' })
  assert.equal(task.clearFinishedSessionJobs([modelRun.jobId, quickRun.jobId]), 2)
  assert.deepEqual(task.sessionJobs.map(job => job.id), [workflowRun.jobId])
  assert.equal(task.tasks.length, 3)
})

for (const mode of ['model', 'workflow']) {
  const submit = (task, options) => mode === 'model'
    ? task.startSeparation(options)
    : task.startWorkflowInference(workflow, options)

  test(`${mode} submission trims paths and treats whitespace as default inheritance`, async () => {
    storage()
    const task = await newStore()
    task.separateTemporaryOutputDir = '   '
    const inherited = await submit(task, { outputDir: '   ', outputLayout: 'flat' })
    assert.equal(inherited.tasks[0].output, 'D:/DefaultOutput')
    const custom = await submit(task, { outputDir: ' E:/CustomOutput ', outputLayout: 'folders' })
    assert.equal(custom.tasks[0].jobOutput, 'E:/CustomOutput')
    assert.equal(custom.tasks[0].output, 'E:/CustomOutput/song')
    settings.outputDir = 'F:/NewDefault'
    assert.equal(custom.tasks[0].jobOutput, 'E:/CustomOutput')
    assert.equal(inherited.tasks[0].jobOutput, 'D:/DefaultOutput')
  })

  for (const layout of ['flat', 'folders']) {
    test(`${mode} retry preserves the original ${layout} directory after Settings changes`, async () => {
      storage()
      const task = await newStore()
      const submitted = await submit(task, { outputDir: 'E:/CustomOutput', outputLayout: layout })
      const original = submitted.tasks[0]
      original.status = 'failed'
      settings.outputDir = 'F:/NewDefault'
      task.separateTemporaryOutputDir = 'G:/OtherOutput'
      const retried = await task.retryTask(original.id)
      assert.equal(retried.jobOutput, 'E:/CustomOutput')
      assert.equal(retried.output, original.output)
      assert.equal(retried.runConfig.outputLayout, layout)
    })
  }

  test(`${mode} retry recovers the root of legacy folder tasks without adding another input folder`, async () => {
    storage()
    const task = await newStore()
    const submitted = await submit(task, { outputDir: 'E:/', outputLayout: 'folders' })
    const original = submitted.tasks[0]
    delete original.jobOutput
    original.status = 'failed'
    const retried = await task.retryTask(original.id)
    assert.equal(retried.jobOutput, 'E:/')
    assert.equal(retried.output, 'E:/song')
  })

  test(`${mode} retry keeps a historical absolute folder path after restart`, async () => {
    storage()
    const task = await newStore()
    const submitted = await submit(task, { outputDir: 'delivery', outputLayout: 'folders' })
    const original = submitted.tasks[0]
    const savedDirectory = 'E:/OldWorkingDirectory/delivery/song'
    task.handleWorkerEvent({
      type: 'task_done', taskId: original.id,
      payload: { outputDir: savedDirectory, files: [], outputs: [] },
    })
    assert.equal(original.jobOutput, 'delivery')
    await waitForSave()

    settings.outputDir = 'F:/NewDefault'
    const restarted = await newStore()
    const retried = await restarted.retryTask(original.id)
    assert.equal(retried.jobOutput, 'E:/OldWorkingDirectory/delivery')
    assert.equal(retried.output, savedDirectory)
  })

  test(`${mode} retry keeps the physical output directory reported by the worker`, async () => {
    storage()
    const task = await newStore()
    const submitted = await submit(task, { outputDir: 'D:/OutputAlias', outputLayout: 'folders' })
    const original = submitted.tasks[0]
    task.handleWorkerEvent({
      type: 'task_done', taskId: original.id,
      payload: { outputRoot: 'E:/PhysicalOutput', outputDir: 'E:/PhysicalOutput/song', files: [], outputs: [] },
    })
    const retried = await task.retryTask(original.id)
    assert.equal(retried.jobOutput, 'E:/PhysicalOutput')
    assert.equal(retried.output, 'E:/PhysicalOutput/song')
  })

  test(`${mode} retry preserves filesystem roots in resolved worker paths`, async () => {
    storage()
    const separator = String.fromCharCode(92)
    const roots = [
      { platform: 'win32', root: 'E:/' },
      { platform: 'win32', root: `E:${separator}` },
      { platform: 'linux', root: '/' },
      { platform: 'win32', root: `${separator}${separator}server${separator}share` },
    ]
    for (const { platform, root } of roots) {
      const task = await newStore(platform)
      const joined = root.endsWith('/') || root.endsWith(separator)
        ? `${root}song`
        : `${root}${separator}song`
      const submitted = await submit(task, { outputDir: 'delivery', outputLayout: 'folders' })
      const original = submitted.tasks[0]
      task.handleWorkerEvent({
        type: 'task_done', taskId: original.id,
        payload: { outputDir: joined, files: [], outputs: [] },
      })
      const retried = await task.retryTask(original.id)
      assert.equal(retried.jobOutput, root)
      assert.equal(retried.output, joined)
    }
  })

  for (const reportRoot of [false, true]) {
    test(`${mode} retry preserves a linked subdirectory whose physical name differs (root metadata: ${reportRoot})`, async () => {
      storage()
      const task = await newStore()
      const submitted = await submit(task, { outputDir: 'E:/Outputs', outputLayout: 'folders' })
      const original = submitted.tasks[0]
      const payload = { outputDir: 'E:/Archive/renamed-song', files: [], outputs: [] }
      if (reportRoot) payload.outputRoot = 'E:/Outputs'
      task.handleWorkerEvent({ type: 'task_done', taskId: original.id, payload })
      await waitForSave()
      const restarted = await newStore()
      const retried = await restarted.retryTask(original.id)
      assert.equal(retried.jobOutput, 'E:/Outputs')
      assert.equal(retried.output, 'E:/Outputs/song')
      restarted.handleWorkerEvent({ type: 'task_done', taskId: retried.id, payload })
      assert.equal(retried.output, original.output)
    })
  }

  test(`${mode} retry rejects legacy records whose original output root cannot be recovered`, async () => {
    storage()
    const task = await newStore()
    const original = (await submit(task, { outputDir: 'delivery', outputLayout: 'folders' })).tasks[0]
    task.handleWorkerEvent({
      type: 'task_done', taskId: original.id,
      payload: { outputDir: 'E:/Archive/renamed-song', files: [], outputs: [] },
    })
    const count = task.tasks.length
    await assert.rejects(task.retryTask(original.id), /separate.retryOutputDirectoryUnknown/)
    assert.equal(task.tasks.length, count)
  })

  for (const platform of ['linux', 'darwin']) {
    for (const outputLayout of ['flat', 'folders']) {
      test(`${mode} ${platform} history and retry preserve spaces in native ${outputLayout} output paths`, async () => {
        const values = storage()
        const task = await newStore(platform)
        task.clearInputFiles()
        task.addInputFiles(['/audio/ song .wav'])
        const original = (await submit(task, { outputDir: '/tmp/alias', outputLayout })).tasks[0]
        const outputRoot = '/tmp/physical-root '
        const outputDir = outputLayout === 'folders' ? `${outputRoot}/ song ` : outputRoot
        const output = { stem: 'vocals', path: `${outputDir}/vocals.wav` }
        task.handleWorkerEvent({
          type: 'task_done', taskId: original.id,
          payload: { outputRoot, outputDir, files: [output.path], outputs: [output] },
        })
        await waitForSave()
        const stored = JSON.parse(values.get('pymss-studio:task-history')).tasks.find(item => item.id === original.id)
        assert.equal(stored.output, outputDir)
        assert.equal(stored.jobOutput, outputRoot)
        const restarted = await newStore(platform)
        const restored = restarted.getTaskById(original.id)
        assert.equal(restored.output, outputDir)
        assert.equal(restored.jobOutput, outputRoot)
        const retried = await restarted.retryTask(original.id)
        assert.equal(retried.jobOutput, outputRoot)
        assert.equal(retried.output, outputDir)
      })
    }

    test(`${mode} ${platform} submission and retry preserve backslashes in POSIX names`, async () => {
      storage()
      const task = await newStore(platform)
      const separator = String.fromCharCode(92)
      const root = `/tmp/results${separator}`
      for (const stem of [`AC${separator}DC`, `trailing${separator}`, ` AC${separator}DC `]) {
        task.clearInputFiles()
        task.addInputFiles([`/audio/${stem}.wav`])
        const submitted = await submit(task, { outputDir: root, outputLayout: 'folders' })
        const original = submitted.tasks[0]
        const savedDirectory = `${root}/${stem}`
        assert.equal(original.output, savedDirectory)
        task.handleWorkerEvent({
          type: 'task_done', taskId: original.id,
          payload: { outputDir: savedDirectory, files: [], outputs: [] },
        })
        const retried = await task.retryTask(original.id)
        assert.equal(retried.jobOutput, root)
        assert.equal(retried.output, savedDirectory)
      }
    })

    test(`${mode} ${platform} historical POSIX output keeps its directory after restart`, async () => {
      storage()
      const task = await newStore(platform)
      const separator = String.fromCharCode(92)
      task.clearInputFiles()
      task.addInputFiles([`/audio/AC${separator}DC.wav`])
      const submitted = await submit(task, { outputDir: 'delivery', outputLayout: 'folders' })
      const original = submitted.tasks[0]
      const savedDirectory = `/tmp/results/AC${separator}DC`
      task.handleWorkerEvent({
        type: 'task_done', taskId: original.id,
        payload: { outputDir: savedDirectory, files: [], outputs: [] },
      })
      await waitForSave()
      const restarted = await newStore(platform)
      const retried = await restarted.retryTask(original.id)
      assert.equal(retried.jobOutput, '/tmp/results')
      assert.equal(retried.output, savedDirectory)
    })
  }
}

test('workflow submission uses the supplied input snapshot without changing the current selection', async () => {
  storage()
  const task = await newStore()
  const inputFiles = ['D:/Audio/original.wav', 'D:/Audio/second.wav']
  const submitted = await task.startWorkflowInference(workflow, { inputFiles })
  inputFiles.push('D:/Audio/later.wav')
  assert.deepEqual(submitted.tasks.map(item => item.input), ['D:/Audio/original.wav', 'D:/Audio/second.wav'])
  assert.deepEqual(task.inputFiles, ['D:/Audio/song.wav'])
})

test('an explicitly empty workflow input snapshot never falls back to the current selection', async () => {
  storage()
  const task = await newStore()
  await assert.rejects(task.startWorkflowInference(workflow, { inputFiles: [] }), /separate.startHintNoInput/)
  assert.equal(task.tasks.length, 0)
})

test('clearing submitted inputs preserves unsubmitted paths and still supports clearing all', async () => {
  storage()
  const task = await newStore()
  task.addInputFiles(['D:/Audio/next.wav'])
  task.clearInputFiles([])
  assert.deepEqual(task.inputFiles, ['D:/Audio/song.wav', 'D:/Audio/next.wav'])
  task.clearInputFiles(['D:/Audio/song.wav'])
  assert.deepEqual(task.inputFiles, ['D:/Audio/next.wav'])
  task.clearInputFiles()
  assert.deepEqual(task.inputFiles, [])
})

test('new inference tasks freeze resolved parameters; retry and a new run have distinct settings', async () => {
  storage()
  const task = await newStore()
  const model = useModelStore()
  task.selectedStems = ['vocals']
  await task.applyParameterSettings('custom', { chunkMilliseconds: 10000, overlapBasisPoints: 5000 })
  const first = (await task.startSeparation()).tasks[0]
  assert.equal(first.runConfig.inferenceParamsVersion, 4)
  assert.equal(first.runConfig.inferenceParams.chunk_size, 441000)
  first.status = 'failed'
  await model.setModelInferenceOverrides('model-a', { batch_size: 3 })
  await task.applyParameterSettings('custom', { chunkMilliseconds: 7000, overlapBasisPoints: 7500 }, true)
  const retry = await task.retryTask(first.id)
  assert.deepEqual(retry.runConfig, JSON.parse(JSON.stringify(first.runConfig)))
  assert.equal(retry.runConfig.useTta, false)
  const fresh = await task.rerunTaskWithCurrentParameters(first.id)
  assert.equal(fresh.runConfig.inferenceParams.chunk_size, 308700)
  assert.equal(fresh.runConfig.inferenceParams.overlap_size, 231525)
  assert.equal(fresh.runConfig.inferenceParams.batch_size, 3)
  assert.equal(fresh.runConfig.useTta, true)
  assert.deepEqual(fresh.runConfig.selectedStems, ['vocals'])
  assert.equal(first.runConfig.inferenceParams.batch_size, 1)
})

test('a 180-file rerun prepares one model once, preserves input order and freezes current naming', async () => {
  storage()
  const task = await newStore()
  const model = useModelStore()
  task.clearInputFiles()
  task.addInputFiles(Array.from({ length: 180 }, (_, index) => 'D:/Audio/' + index + '.wav'))
  task.selectedStems = ['vocals', 'instrumental']
  const { tasks: original } = await task.startSeparation({
    outputNaming: { enabled: true, template: 'old_%stem%', stemOrder: ['vocals', 'instrumental'] },
  })
  for (const item of original) item.status = 'failed'
  original[1].audioTracks = [2]
  task.selectedStems = ['other']
  task.separateOutputNamingTemplate = 'mix_%filename%_%stem%'
  task.separateCustomStemOrder = ['other', 'Instrumental', 'vocals']
  const metadata = Promise.withResolvers()
  let loads = 0
  model.ensureModelMetadata = async () => { loads++; return metadata.promise }
  const requests = []
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' } },
    async invoke(command, args) {
      if (command === 'start_separation') requests.push(args.payload)
      return true
    },
  }
  const ids = original.map(item => item.id)
  const pending = task.rerunFailedTasksWithCurrentParameters(ids)
  const duplicate = task.rerunFailedTasksWithCurrentParameters(ids)
  task.separateOutputNamingTemplate = 'later_%stem%'
  task.separateCustomStemOrder.reverse()
  metadata.resolve(model.selectedInfo)
  const [result, repeated] = await Promise.all([pending, duplicate])
  assert.equal(loads, 1)
  assert.equal(repeated.tasks.length, 0)
  assert.deepEqual(result.errors, [])
  assert.equal(result.tasks.length, 180)
  assert.equal(task.tasks.length, 360)
  assert.equal(requests.length, 1)
  assert.deepEqual(requests[0].tasks.map(item => item.input), task.inputFiles)
  assert.deepEqual(requests[0].tasks[1].audioTracks, [2])
  assert.deepEqual(requests[0].selectedStems, ['vocals', 'instrumental'])
  assert.deepEqual(requests[0].outputNaming, {
    enabled: true, template: 'mix_%filename%_%stem%', stemOrder: ['instrumental', 'vocals'],
  })
  assert.deepEqual(result.tasks.at(-1).runConfig.outputNaming, requests[0].outputNaming)
  assert.equal(result.tasks.at(-1).retryOf, ids.at(-1))
  assert.notEqual(result.tasks[0].runConfig, result.tasks[1].runConfig)
  assert.equal(original[0].runConfig.outputNaming.template, 'old_%stem%')
})

test('failed rerun preparation reports each affected file once and permits another attempt', async () => {
  storage()
  const task = await newStore()
  const model = useModelStore()
  task.clearInputFiles()
  task.addInputFiles(['D:/a.wav', 'D:/b.wav', 'D:/c.wav'])
  const { tasks: original } = await task.startSeparation()
  for (const item of original) item.status = 'failed'
  const ids = original.map(item => item.id)
  const ensure = model.ensureModelMetadata
  let loads = 0
  model.ensureModelMetadata = async () => { loads++; throw new Error('Metadata unavailable') }
  const failed = await task.rerunFailedTasksWithCurrentParameters(ids)
  assert.equal(loads, 1)
  assert.deepEqual(failed.errors, ids.map(taskId => ({ taskId, message: 'Metadata unavailable' })))
  assert.equal(task.tasks.length, 3)
  model.ensureModelMetadata = ensure
  const retried = await task.rerunFailedTasksWithCurrentParameters(ids)
  assert.equal(retried.tasks.length, 3)
})

test('single reruns use the current naming template and the original model stems', async () => {
  storage()
  const task = await newStore()
  const model = useModelStore()
  model.models[0].configInstruments = ['vocals', 'instrumental']
  const original = (await task.startSeparation()).tasks[0]
  original.status = 'done'
  task.separateOutputNamingTemplate = '  %filename%_%stem%  '
  task.separateCustomStemOrder = ['instrumental']
  const fresh = await task.rerunTaskWithCurrentParameters(original.id)
  assert.deepEqual(fresh.runConfig.outputNaming, {
    enabled: true, template: '%filename%_%stem%', stemOrder: ['instrumental', 'vocals'],
  })
  assert.deepEqual(fresh.runConfig.selectedStems, [])
  task.separateOutputNamingTemplate = ''
  const disabled = await task.rerunTaskWithCurrentParameters(original.id)
  assert.equal(disabled.runConfig.outputNaming.enabled, false)
  assert.equal(fresh.runConfig.outputNaming.enabled, true)
})

test('audio track choices are frozen on submission and retained by retry and a new-parameter run', async () => {
  storage()
  const task = await newStore()
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
    async invoke(command) {
      if (command === 'get_audio_metadata') {
        return {
          audioTrackSelectionSupported: true,
          audioTracksByPath: {
            'D:/Audio/dual.mkv': [
              { index: 1, language: 'jpn', title: '', channels: 2 },
              { index: 2, language: 'eng', title: '', channels: 2 },
            ],
          },
          audioTrackErrorsByPath: {},
        }
      }
      return { started: true }
    },
  }
  task.addInputFiles(['D:/Audio/dual.mkv'])
  await new Promise(resolve => setTimeout(resolve, 10))
  task.inputTrackSelection['D:/Audio/dual.mkv'] = [2]
  const original = (await task.startSeparation()).tasks.find(item => item.input.endsWith('dual.mkv'))
  assert.deepEqual(original.audioTracks, [2])
  task.inputTrackSelection['D:/Audio/dual.mkv'] = [1]
  const retry = await task.retryTask(original.id)
  const fresh = await task.rerunTaskWithCurrentParameters(original.id)
  assert.deepEqual(retry.audioTracks, [2])
  assert.deepEqual(fresh.audioTracks, [2])
})

function scanSource(path, kind, fileIndices, extra = {}) {
  return { path, kind, fileIndices, skippedDuplicates: 0, skippedDuplicateDir: false, warningIndices: [], ...extra }
}

test('mixed drops keep first ownership, reorder whole folders and submit real file paths exactly once', async () => {
  storage()
  const task = await newStore()
  task.clearInputFiles()
  const roots = ['D:/B/1.wav', 'D:/A/1.wav', 'D:/A', 'D:/A/sub']
  const files = [roots[1], 'D:/A/link/3.wav', 'D:/A/sub/2.wav', 'D:/A/sub/bad.mkv', roots[0]]
  const started = []
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' } },
    async invoke(command, args) {
      if (command === 'scan_media_paths') {
        assert.deepEqual(args, { paths: roots, includeSources: true })
        return { files, warnings: ['access denied'], sources: [
          scanSource(roots[0], 'file', [4]),
          scanSource(roots[1], 'file', [0]),
          scanSource(roots[2], 'directory', [1, 2, 3], { skippedDuplicates: 1, warningIndices: [0] }),
          scanSource(roots[3], 'directory', [], { skippedDuplicateDir: true }),
        ] }
      }
      if (command === 'get_audio_metadata') return { audioTrackSelectionSupported: true, audioTrackErrorsByPath: { [files[3]]: 'bad media' } }
      if (command === 'start_separation') started.push(args.payload)
      return true
    },
  }
  const result = await task.addPaths(roots)
  assert.equal(result.added, 5)
  assert.equal(result.duplicates, 1)
  assert.equal(result.skippedDirectory, true)
  assert.deepEqual(task.inputEntries.map(entry => entry.path), roots.slice(0, 3))
  assert.deepEqual(task.inputEntries[2].warnings, ['access denied'])
  assert.deepEqual(task.inputFiles, [roots[0], roots[1], ...files.slice(1, 4)])
  await assert.rejects(task.startSeparation(), /audioTrackProbeFailedForFile/)
  task.removeInputFile('d:\\a\\1.WAV')
  task.removeInputFile(files[3])
  assert.deepEqual(task.audioTrackProbeErrors, {})
  assert.equal(task.moveInputEntry(1, 0), true)
  const expected = [files[1], files[2], roots[0]]
  assert.deepEqual(task.inputFiles, expected)
  const run = await task.startSeparation()
  assert.equal(started.length, 1)
  assert.deepEqual(started[0].tasks.map(t => [t.input, t.inputIndex]), expected.map((path, i) => [path, i + 1]))
  task.clearInputFiles([files[1], roots[0]])
  assert.deepEqual(task.inputEntries[0].files, [files[2]])
  task.addInputFiles(['D:/late.wav'])
  task.clearInputFiles(run.tasks.map(t => t.input))
  assert.deepEqual(task.inputFiles, ['D:/late.wav'])
})

test('duplicate folder roots are skipped before scanning and pure file drops keep scanner sort order', async () => {
  storage()
  const task = await newStore()
  task.clearInputFiles()
  const calls = []
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' } },
    async invoke(command, args) {
      if (command === 'pick_input_folder') return 'D:/Mix'
      if (command === 'pick_media_files') return ['D:/y.wav', 'D:/b.wav']
      if (command === 'media_path_representatives') {
        assert.deepEqual(args.paths, ['D:/Mix', 'd:\\mix\\'])
        return [0, 0]
      }
      if (command !== 'scan_media_paths') return
      calls.push(args.paths)
      if (args.paths.length === 1) return {
        files: ['D:/Mix/intro.wav'], warnings: [], sources: [scanSource('D:/Mix', 'directory', [0])],
      }
      const [last, first] = args.paths
      return { files: [first, last], warnings: [], sources: [scanSource(last, 'file', [1]), scanSource(first, 'file', [0])] }
    },
  }
  assert.equal((await task.pickInputFolder()).added, 1)
  const duplicate = await task.addPaths(['d:\\mix\\'])
  assert.equal(duplicate.added, 0)
  assert.equal(duplicate.focusPath, 'D:/Mix')
  await task.addPaths(['D:/z.wav', 'D:/Mix', 'D:/Mix/new.wav'])
  await task.addPaths(['D:/x.wav', 'D:/a.wav'])
  await task.pickFiles()
  assert.deepEqual(calls, [['D:/Mix'], ['D:/z.wav', 'D:/Mix/new.wav'], ['D:/x.wav', 'D:/a.wav']])
  const additions = ['D:/z.wav', 'D:/Mix/new.wav', 'D:/a.wav', 'D:/x.wav', 'D:/y.wav', 'D:/b.wav']
  assert.deepEqual(task.inputFiles, ['D:/Mix/intro.wav', ...additions])
  task.removeInputEntry('D:/Mix')
  assert.deepEqual(task.inputFiles, additions)
})

test('input identity folds Windows variants while preserving original paths and POSIX spelling', async () => {
  storage()
  const win = await newStore()
  win.clearInputFiles()
  const drive = '\\\\?\\D:\\Mix\\.\\A\\..\\Song.wav'
  const unc = '\\\\?\\UNC\\Host\\Share\\音频\\Ä.wav'
  assert.equal(win.addInputFiles([drive, 'd:/mix/song.wav', unc, '//host/share/音频/ä.wav', 'D:/Mix/A/1.wav', 'D:/Mix/AB/1.wav']), 4)
  assert.equal(win.addInputFiles(['D:/Mix/Song.wav']), 0)
  assert.deepEqual(win.inputFiles, [drive, unc, 'D:/Mix/A/1.wav', 'D:/Mix/AB/1.wav'])
  win.clearInputFiles(['d:/mix/song.wav', '//host/share/../音频/ä.wav'])
  assert.deepEqual(win.inputFiles, ['D:/Mix/A/1.wav', 'D:/Mix/AB/1.wav'])
  const posix = await newStore('linux')
  posix.clearInputFiles()
  const paths = ['/mix/A.wav', '/mix/a.wav', '/mix/a\\b.wav', '/mix/a/b.wav', '/link/../mix/A.wav']
  assert.equal(posix.addInputFiles(paths), 5)
  assert.deepEqual(posix.inputFiles, paths)
})

test('distinct Windows media names survive import, removal and partial submission', async () => {
  storage()
  const task = await newStore()
  task.clearInputFiles()
  const files = ['K', 'K', 'Å', 'Å', 'İ', 'i\u0307', 'ẞ', 'ß'].map(name => `D:/mix/${name}.wav`)
  const wsl = ['A', 'a'].map(name => `//wsl.localhost/Ubuntu/home/${name}.wav`)
  assert.equal(task.addInputFiles([...files, ...wsl]), 10)
  task.removeInputFile(files[1])
  task.clearInputFiles([files[2], wsl[0]])
  assert.deepEqual(task.inputFiles, [files[0], ...files.slice(3), wsl[1]])
})

test('Windows picker checks only collisions and retains case-sensitive selections across imports', async () => {
  storage()
  const task = await newStore()
  task.clearInputFiles()
  const files = ['D:/case/A.wav', 'D:/case/a.wav', 'D:/case/B.wav']
  let selection = [files[0], files[2], files[2]]
  const checks = []
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' } },
    async invoke(command, args) {
      if (command === 'pick_media_files') return selection
      if (command === 'media_path_representatives') {
        checks.push(args.paths)
        return [0, 1]
      }
      return true
    },
  }
  assert.equal((await task.pickFiles()).added, 2)
  assert.equal(checks.length, 0)
  selection = [files[1]]
  assert.equal((await task.pickFiles()).added, 1)
  assert.deepEqual(checks, [files.slice(0, 2)])
  assert.deepEqual((await task.startSeparation()).tasks.map(item => item.input), [files[0], files[2], files[1]])
  task.clearInputFiles([files[0]])
  assert.deepEqual(task.inputFiles, [files[2], files[1]])
})

test('a cancelled path comparison cannot insert stale folder members', async () => {
  storage()
  const task = await newStore()
  task.clearInputFiles()
  const files = ['D:/case/A.wav', 'D:/case/a.wav']
  const comparison = Promise.withResolvers()
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' } },
    async invoke(command) {
      if (command === 'scan_media_paths') return {
        files, warnings: [], sources: [scanSource('D:/case', 'directory', [0, 1])],
      }
      if (command === 'media_path_representatives') return comparison.promise
    },
  }
  const first = task.addPaths(['D:/case'])
  await new Promise(resolve => setImmediate(resolve))
  task.cancelInputScan()
  comparison.resolve([0, 1])
  assert.equal(await first, null)
  assert.deepEqual(task.inputFiles, [])
  assert.equal((await task.addPaths(['D:/case'])).added, 2)
  task.removeInputFile(files[1])
  assert.deepEqual(task.inputFiles, [files[0]])
})

test('folder lookups distinguish colliding roots, preserve source order and skip verified aliases', async () => {
  storage()
  const task = await newStore()
  task.clearInputFiles()
  const roots = ['D:/takes/Mix', 'D:/takes/mix']
  const scans = []
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' } },
    async invoke(command, args) {
      if (command === 'media_path_representatives') {
        const resolved = args.paths.map(path => path.replace(/^d:/, 'D:'))
        return resolved.map(path => resolved.indexOf(path))
      }
      if (command !== 'scan_media_paths') return
      const [path] = args.paths
      scans.push(path)
      return { files: [`${path}/audio.wav`], warnings: [], sources: [scanSource(path, 'directory', [0])] }
    },
  }
  for (const root of roots) assert.equal((await task.addPaths([root])).added, 1)
  assert.deepEqual(task.inputFiles, roots.map(root => `${root}/audio.wav`))
  assert.equal((await task.addPaths(['d:/takes/mix'])).focusPath, roots[1])
  assert.deepEqual(scans, roots)
  task.removeInputEntry(roots[1])
  assert.deepEqual(task.inputFiles, [`${roots[0]}/audio.wav`])
})

test('a folder remains a fixed selection for workflow runs, partial clears and explicit re-selection', async () => {
  storage()
  const task = await newStore()
  task.clearInputFiles()
  task.separateRunMode = 'workflow'
  let scans = 0
  const folder = 'D:/takes'
  const files = ['D:/takes/001.wav', 'D:/takes/002.wav', 'D:/takes/003.wav']
  const submitted = []
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' } },
    async invoke(command, args) {
      if (command === 'scan_media_paths') {
        scans++
        return { files: files.slice(), warnings: [], sources: [scanSource(folder, 'directory', files.map((_, i) => i))] }
      }
      if (command === 'start_workflow_inference') submitted.push(args.payload)
      return true
    },
  }
  await task.addPaths([folder])
  task.removeInputFile(files[1])
  files.push('D:/takes/new.wav')
  const run = await task.startWorkflowInference(workflow)
  assert.equal(scans, 1)
  assert.deepEqual(run.tasks.map(item => item.input), [files[0], files[2]])
  assert.equal(submitted.length, 1)
  assert.deepEqual(submitted[0].tasks.map(item => item.input), [files[0], files[2]])
  task.clearInputFiles([files[0]])
  assert.deepEqual(task.inputFiles, [files[2]])
  task.removeInputFile(files[2])
  assert.deepEqual(task.inputEntries, [])
  assert.equal((await task.addPaths([folder])).added, 4)
  assert.deepEqual(task.inputFiles, files)
})

test('empty folders, inaccessible paths and all-duplicate folders produce different feedback with no empty rows', async () => {
  storage()
  const task = await newStore()
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' } },
    async invoke(command) {
      if (command !== 'scan_media_paths') return
      return {
        files: ['D:/Audio/song.wav'], warnings: ['access denied'],
        sources: [
          scanSource('D:/empty', 'directory', []),
          scanSource('D:/blocked', 'unknown', [], { warningIndices: [0] }),
          scanSource('D:/Audio', 'directory', [0]),
        ],
      }
    },
  }
  const result = await task.addPaths(['D:/empty', 'D:/blocked', 'D:/Audio'])
  assert.equal(result.added, 0)
  assert.equal(result.emptyFolders, 1)
  assert.equal(result.duplicates, 1)
  assert.deepEqual(result.warnings, ['access denied'])
  assert.deepEqual(task.inputEntries, [{ kind: 'file', path: 'D:/Audio/song.wav' }])
})

test('cancelled pickers and superseded scans cannot change a newer selection or release its lock', async () => {
  storage()
  const task = await newStore()
  const scans = []
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' } },
    async invoke(command) {
      if (command === 'pick_input_folder') return null
      if (command !== 'scan_media_paths') return
      const scan = Promise.withResolvers()
      scans.push(scan)
      return scan.promise
    },
  }
  assert.equal(await task.pickInputFolder(), null)
  assert.deepEqual(task.inputFiles, ['D:/Audio/song.wav'])
  const discarded = task.addPaths(['D:/old'])
  assert.equal(task.scanningInput, true)
  assert.equal(await task.addPaths(['D:/ignored']), null)
  assert.equal(scans.length, 1)
  await assert.rejects(task.startSeparation(), /inputScanning/)
  await assert.rejects(task.startWorkflowInference(workflow), /inputScanning/)
  task.clearInputFiles()
  assert.equal(task.scanningInput, false)
  const next = task.addPaths(['D:/next'])
  scans[0].resolve({ files: ['D:/old/stale.mkv'], warnings: [] })
  assert.equal(await discarded, null)
  assert.equal(task.scanningInput, true)
  assert.deepEqual(task.inputFiles, [])
  assert.deepEqual(task.audioTrackProbeState, {})
  scans[1].resolve({ files: ['D:/next/ok.wav'], warnings: [], sources: [scanSource('D:/next', 'directory', [0])] })
  assert.equal((await next).added, 1)
  const failed = task.addPaths(['D:/unreadable'])
  task.cancelInputScan()
  const last = task.addPaths(['D:/last'])
  scans[3].resolve({ files: ['D:/last/ok.wav'], warnings: [], sources: [scanSource('D:/last', 'directory', [0])] })
  await last
  scans[2].reject(new Error('late error'))
  assert.equal(await failed, null)
  assert.equal(task.scanningInput, false)
  assert.deepEqual(task.inputFiles, ['D:/next/ok.wav', 'D:/last/ok.wav'])
})

test('input clear undo restores ordered folders, choices and completed probes across modes', async () => {
  storage()
  const task = await newStore()
  const files = ['D:/A/main.mkv', 'D:/A/bad.mkv', 'D:/A/mono.mp4']
  const calls = []
  const tracks = [{ index: 1 }, { index: 2 }]
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' } },
    async invoke(command, args) {
      if (command === 'scan_media_paths') return {
        files, warnings: [], sources: [scanSource('D:/A', 'directory', [0, 1, 2])],
      }
      if (command !== 'get_audio_metadata') return
      calls.push(args.payload.paths)
      return { audioTrackSelectionSupported: true, audioTracksByPath: { [files[0]]: tracks },
        audioTrackErrorsByPath: { [files[1]]: 'bad media' } }
    },
  }
  await task.addPaths(['D:/A'])
  await new Promise(resolve => setImmediate(resolve))
  task.moveInputEntry(1, 0)
  task.inputTrackSelection[files[0]] = [2]
  const entries = task.inputEntries
  task.clearInputsWithUndo()
  assert.deepEqual(task.inputFiles, [])
  assert.deepEqual(task.inputTrackSelection, {})
  assert.deepEqual(task.audioTrackProbeErrors, {})
  task.separateRunMode = 'workflow'
  assert.equal(task.undoInputClear(), true)
  assert.equal(task.undoInputClear(), false)
  task.separateRunMode = 'model'
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(task.inputEntries, entries)
  assert.deepEqual(task.inputFiles, [...files, 'D:/Audio/song.wav'])
  assert.deepEqual(task.inputAudioTracks[files[0]], tracks)
  assert.deepEqual(task.inputTrackSelection[files[0]], [2])
  assert.equal(task.audioTrackProbeState[files[1]], 'failed')
  assert.equal(task.audioTrackProbeErrors[files[1]], 'bad media')
  assert.deepEqual(calls, [files])
})

test('input clear undo respects scan and submission locks and expires on replacement or ordinary clear', async () => {
  storage()
  const task = await newStore()
  const scan = Promise.withResolvers()
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' } },
    async invoke(command) { if (command === 'scan_media_paths') return scan.promise },
  }
  task.submittingJob = true
  task.clearInputsWithUndo()
  assert.equal(task.inputFiles.length, 1)
  task.submittingJob = false
  const stale = task.addPaths(['D:/old'])
  task.clearInputsWithUndo()
  assert.equal(task.scanningInput, false)
  assert.equal(task.canUndoInputClear, true)
  const next = task.addPaths(['D:/next'])
  assert.equal(task.canUndoInputClear, false)
  assert.equal(task.undoInputClear(), false)
  scan.resolve({ files: [], sources: [], warnings: [] })
  assert.equal(await stale, null)
  await next
  task.submittingJob = true
  assert.equal(task.undoInputClear(), false)
  task.submittingJob = false
  assert.equal(task.canUndoInputClear, true)
  task.addInputFiles(['D:/new.wav'])
  assert.equal(task.undoInputClear(), false)
  assert.deepEqual(task.inputFiles, ['D:/new.wav'])
  task.removeInputEntry('D:/new.wav')
  assert.equal(task.canUndoInputClear, false)
  task.addInputFiles(['D:/submitted.wav'])
  task.clearInputFiles(task.inputFiles)
  assert.equal(task.undoInputClear(), false)
  task.addInputFiles(['D:/another.wav'])
  task.clearInputsWithUndo()
  task.clearInputFiles()
  assert.equal(task.undoInputClear(), false)
})

test('input clear undo expires after eight seconds and is released on disposal', async t => {
  storage()
  const task = await newStore()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    task.clearInputsWithUndo()
    t.mock.timers.tick(7999)
    assert.equal(task.canUndoInputClear, true)
    t.mock.timers.tick(1)
    assert.equal(task.canUndoInputClear, false)
    assert.equal(task.undoInputClear(), false)
    task.addInputFiles(['D:/next.wav'])
    task.clearInputsWithUndo()
    task.$dispose()
    assert.equal(task.canUndoInputClear, false)
  } finally {
    t.mock.timers.reset()
  }
})

test('input clear undo requeues unfinished probes and refreshes metadata after a runtime change', async () => {
  storage()
  const task = await newStore()
  const path = 'D:/movie.mkv'
  const stale = Promise.withResolvers()
  const fresh = Promise.withResolvers()
  let calls = 0
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' } },
    async invoke(command) {
      if (command !== 'get_audio_metadata') return
      if (++calls === 1) return stale.promise
      if (calls === 2) return fresh.promise
      return { audioTrackSelectionSupported: true, audioTracksByPath: { [path]: [{ index: 2 }, { index: 3 }] } }
    },
  }
  task.addInputFiles([path])
  await new Promise(resolve => setImmediate(resolve))
  task.clearInputsWithUndo()
  assert.equal(task.undoInputClear(), true)
  stale.resolve({ audioTrackSelectionSupported: false, audioTrackErrorsByPath: { [path]: 'stale' } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls, 2)
  assert.equal(task.audioTrackSelectionSupported, null)
  assert.equal(task.audioTrackProbeState[path], 'loading')
  fresh.resolve({ audioTrackSelectionSupported: true, audioTracksByPath: { [path]: [{ index: 1 }, { index: 2 }] } })
  await new Promise(resolve => setImmediate(resolve))
  task.inputTrackSelection[path] = [2]
  task.clearInputsWithUndo()
  useAppStore().envInfo = { platform: 'win32', pymssVersion: '2.4.0' }
  task.ensembleEnabled = true
  assert.equal(task.undoInputClear(), true)
  assert.deepEqual(task.inputAudioTracks, {})
  assert.deepEqual(task.inputTrackSelection[path], [2])
  assert.equal(calls, 2)
  task.ensembleEnabled = false
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls, 3)
  assert.deepEqual(task.inputAudioTracks[path], [{ index: 2 }, { index: 3 }])
  assert.deepEqual(task.inputTrackSelection[path], [2])
})

test('workflow and ensemble modes defer video probes and resume only unseen paths', async () => {
  storage()
  const task = await newStore()
  const calls = []
  const first = Promise.withResolvers()
  const videos = Array.from({ length: 65 }, (_, i) => `D:/video/${i}.mkv`)
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' } },
    async invoke(command, args) {
      if (command !== 'get_audio_metadata') return
      calls.push(args.payload.paths)
      return calls.length === 1 ? first.promise : { audioTrackSelectionSupported: true }
    },
  }
  task.separateRunMode = 'workflow'
  task.addInputFiles(videos)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.length, 0)
  task.ensembleEnabled = true
  task.separateRunMode = 'model'
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.length, 0)
  task.ensembleEnabled = false
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls[0].length, 64)
  task.ensembleEnabled = true
  first.resolve({
    audioTrackSelectionSupported: true,
    audioTracksByPath: { [videos[0]]: [{ index: 1 }, { index: 2 }] },
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.length, 1)
  task.inputTrackSelection[videos[0]] = [2]
  task.ensembleEnabled = false
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls.flat(), videos)
  assert.deepEqual(task.inputTrackSelection[videos[0]], [2])
  assert.deepEqual(task.audioTrackProbeState, {})
})

test('batch language choices wait for every video, including a failed probe that is retried', async () => {
  storage()
  const task = await newStore()
  task.clearInputFiles()
  const videos = Array.from({ length: 65 }, (_, i) => `D:/video/${i}.mkv`)
  const tracks = [{ index: 1, language: 'zh' }, { index: 2, language: 'en' }]
  const last = Promise.withResolvers()
  let probes = 0
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' } },
    async invoke(command, args) {
      if (command !== 'get_audio_metadata') return true
      if (++probes === 2) return last.promise
      return {
        audioTrackSelectionSupported: true,
        audioTracksByPath: Object.fromEntries(args.payload.paths.map(path => [path, tracks])),
      }
    },
  }
  task.addInputFiles(videos)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(probes, 2)
  assert.deepEqual(task.inputTrackSelection[videos[0]], [1, 2])
  assert.deepEqual(task.audioTrackLanguages, [])
  last.resolve({ audioTrackSelectionSupported: true, audioTrackErrorsByPath: { [videos[64]]: 'offline' } })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(task.audioTrackLanguages, [])
  assert.equal(task.retryAudioTrackProbe(videos[64]), true)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(task.audioTrackLanguages.map(item => item.language), ['zh', 'en'])
  task.setAudioTrackLanguage('en', false)
  const run = await task.startSeparation()
  assert.deepEqual(run.tasks.map(item => item.audioTracks), videos.map(() => [1]))
})

test('a paused video queue cannot submit unprobed inputs when the mode changes', async () => {
  storage()
  const task = await newStore()
  const first = Promise.withResolvers()
  const probes = []
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' } },
    async invoke(command, args) {
      if (command !== 'get_audio_metadata') return true
      probes.push(args.payload.paths)
      return first.promise
    },
  }
  task.addInputFiles(Array.from({ length: 65 }, (_, i) => `D:/video/${i}.mp4`))
  const pending = task.startSeparation()
  await new Promise(resolve => setImmediate(resolve))
  task.separateRunMode = 'workflow'
  first.resolve({ audioTrackSelectionSupported: true })
  await assert.rejects(pending, /audioTrackModeChanged/)
  assert.equal(task.tasks.length, 0)
  assert.equal(probes.length, 1)
  task.separateRunMode = 'model'
  const submitted = await task.startSeparation()
  assert.equal(submitted.total, 66)
  assert.equal(probes.length, 2)
})

test('audio-track metadata uses one bounded queue and stale responses cannot affect a re-added path', async () => {
  storage()
  const task = await newStore()
  const calls = []
  const pending = []
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
    invoke(command, args) {
      if (command !== 'get_audio_metadata') return Promise.resolve({ started: true })
      calls.push(args.payload.paths)
      return new Promise(resolve => pending.push(resolve))
    },
  }
  const videos = Array.from({ length: 129 }, (_, index) => `D:/Audio/${index}.mkv`)
  task.addInputFiles(videos.slice(0, 1))
  task.addInputFiles(videos.slice(1))
  assert.equal(calls.length, 0)
  assert.equal(task.audioTrackProbeState[videos.at(-1)], 'loading')
  for (const [index, size] of [64, 64, 1].entries()) {
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.equal(calls.length, index + 1)
    assert.equal(calls[index].length, size)
    pending.shift()({ audioTrackSelectionSupported: true, audioTracksByPath: {}, audioTrackErrorsByPath: {} })
  }
  assert.deepEqual(calls.flat(), videos)

  const path = 'D:/Audio/re-added.mkv'
  task.addInputFiles([path])
  await new Promise(resolve => setTimeout(resolve, 0))
  task.removeInputFile(path)
  task.addInputFiles([path])
  pending.shift()({ audioTrackSelectionSupported: true, audioTracksByPath: { [path]: [{ index: 1, language: 'old', title: '', channels: 2 }, { index: 2, language: 'old', title: '', channels: 2 }] }, audioTrackErrorsByPath: {} })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(task.inputAudioTracks[path], undefined)
  pending.shift()({ audioTrackSelectionSupported: true, audioTracksByPath: { [path]: [{ index: 1, language: 'new', title: '', channels: 2 }, { index: 2, language: 'new', title: '', channels: 2 }] }, audioTrackErrorsByPath: {} })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual(task.inputTrackSelection[path], [1, 2])
  assert.equal(task.inputAudioTracks[path][0].language, 'new')
})

test('removing queued videos stops their metadata work before a worker is started', async () => {
  storage()
  const task = await newStore()
  const calls = []
  let finishCurrent
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
    invoke(command, args) {
      if (command !== 'get_audio_metadata') return Promise.resolve({ started: true })
      calls.push(args.payload.paths)
      return new Promise(resolve => { finishCurrent = resolve })
    },
  }
  task.addInputFiles(['D:/Video/removed-before-start.mkv'])
  task.clearInputFiles()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(calls.length, 0)
  task.addInputFiles(Array.from({ length: 100 }, (_, index) => `D:/Video/remove-${index}.mkv`))
  await Promise.resolve()
  assert.equal(calls.length, 1)
  task.clearInputFiles()
  finishCurrent({ audioTrackSelectionSupported: true, audioTracksByPath: {}, audioTrackErrorsByPath: {} })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(calls.length, 1)
  assert.deepEqual(task.audioTrackProbeState, {})
  assert.deepEqual(task.inputTrackSelection, {})
})

test('submission waits for unresolved audio track discovery before preparing the model', async () => {
  storage()
  const task = await newStore()
  const model = useModelStore()
  let finishProbe
  let prepared = 0
  const ensureMetadata = model.ensureModelMetadata
  model.ensureModelMetadata = async (...args) => { prepared++; return ensureMetadata(...args) }
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
    invoke(command) {
      if (command === 'get_audio_metadata') return new Promise(resolve => { finishProbe = resolve })
      return Promise.resolve({ started: true })
    },
  }
  const path = 'D:/Video/wait-for-probe.mkv'
  task.addInputFiles([path])
  const pendingStart = task.startSeparation()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(task.tasks.length, 0)
  assert.equal(prepared, 0)
  finishProbe({ audioTrackSelectionSupported: true, audioTracksByPath: { [path]: [
    { index: 1, language: 'jpn', title: '', channels: 2 },
    { index: 2, language: 'eng', title: '', channels: 2 },
  ] }, audioTrackErrorsByPath: {} })
  const run = await pendingStart
  assert.deepEqual(run.tasks.find(item => item.input === path).audioTracks, [1, 2])
})

test('submission freezes known track choices while another file is still being probed', async () => {
  storage()
  const task = await newStore()
  const known = 'D:/Video/known.mkv'
  const waiting = 'D:/Video/waiting.mkv'
  const tracks = [
    { index: 1, language: 'jpn', title: '', channels: 2 },
    { index: 2, language: 'eng', title: '', channels: 2 },
  ]
  let finishProbe
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
    invoke(command) {
      if (command === 'get_audio_metadata') return new Promise(resolve => { finishProbe = resolve })
      return Promise.resolve({ started: true })
    },
  }
  task.addInputFiles([known])
  await Promise.resolve()
  finishProbe({ audioTrackSelectionSupported: true, audioTracksByPath: { [known]: tracks }, audioTrackErrorsByPath: {} })
  await new Promise(resolve => setTimeout(resolve, 0))
  task.inputTrackSelection[known] = [2]
  task.addInputFiles([waiting])
  const start = task.startSeparation()
  task.inputTrackSelection[known] = [1]
  await Promise.resolve()
  finishProbe({ audioTrackSelectionSupported: true, audioTracksByPath: { [waiting]: tracks }, audioTrackErrorsByPath: {} })
  const run = await start
  assert.deepEqual(run.tasks.find(item => item.input === known).audioTracks, [2])
  assert.deepEqual(run.tasks.find(item => item.input === waiting).audioTracks, [1, 2])
})

test('submission waits for metadata, freezes selection before model metadata, and rejects probe errors', async () => {
  storage()
  const task = await newStore()
  const model = useModelStore()
  let resolveTracks
  let resolveModel
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
    invoke(command) {
      if (command === 'get_audio_metadata') return new Promise(resolve => { resolveTracks = resolve })
      return Promise.resolve({ started: true })
    },
  }
  task.addInputFiles(['D:/Audio/wait.mkv'])
  await Promise.resolve()
  resolveTracks({ audioTrackSelectionSupported: true, audioTracksByPath: { 'D:/Audio/wait.mkv': [{ index: 1, language: 'jpn', title: '', channels: 2 }, { index: 2, language: 'eng', title: '', channels: 2 }] }, audioTrackErrorsByPath: {} })
  await new Promise(resolve => setTimeout(resolve, 0))
  task.inputTrackSelection['D:/Audio/wait.mkv'] = [2]
  model.ensureModelMetadata = () => new Promise(resolve => { resolveModel = resolve })
  const start = task.startSeparation()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(task.tasks.length, 0)
  // The selection was frozen before the asynchronous model lookup begins.
  task.inputTrackSelection['D:/Audio/wait.mkv'] = [1]
  resolveModel(model.selectedInfo)
  const result = await start
  assert.deepEqual(result.tasks.find(item => item.input.endsWith('wait.mkv')).audioTracks, [2])

  window.__TAURI_INTERNALS__.invoke = (command) => command === 'get_audio_metadata'
    ? Promise.resolve({ audioTrackSelectionSupported: true, audioTracksByPath: { 'D:/Audio/broken.mkv': [] }, audioTrackErrorsByPath: { 'D:/Audio/broken.mkv': 'invalid media' } })
    : Promise.resolve({ started: true })
  model.ensureModelMetadata = async () => model.selectedInfo
  task.addInputFiles(['D:/Audio/broken.mkv'])
  await new Promise(resolve => setTimeout(resolve, 0))
  await assert.rejects(task.startSeparation(), /separate.audioTrackProbeFailedForFile/)
})

test('old kernels keep normal separation without a picker and restored retries preserve explicit and absent choices', async () => {
  storage({
    'task-history': { tasks: [
      { id: 'track-two', model: 'model-a', input: 'D:/Audio/history.mkv', audioTracks: [2], output: 'D:/Outputs/history.wav', status: 'failed', createdAt: 1, updatedAt: 1, progress: 100, files: [], outputs: [], logs: [], runConfig: { outputLayout: 'flat', inferenceParams: {} } },
      { id: 'all-default', model: 'model-a', input: 'D:/Audio/default.mkv', output: 'D:/Outputs/default.wav', status: 'failed', createdAt: 2, updatedAt: 2, progress: 100, files: [], outputs: [], logs: [], runConfig: { outputLayout: 'flat', inferenceParams: {} } },
    ] },
  })
  const task = await newStore()
  task.inputAudioTracks['D:/Audio/history.mkv'] = [{ index: 1, language: 'jpn', title: '', channels: 2 }, { index: 2, language: 'eng', title: '', channels: 2 }]
  task.inputTrackSelection['D:/Audio/history.mkv'] = [1]
  assert.deepEqual((await task.retryTask('track-two')).audioTracks, [2])
  assert.equal((await task.retryTask('all-default')).audioTracks, undefined)

  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
    async invoke(command) {
      if (command === 'get_audio_metadata') return { audioTrackSelectionSupported: false, audioTracksByPath: {}, audioTrackErrorsByPath: {} }
      return { started: true }
    },
  }
  task.addInputFiles(['D:/Audio/legacy.mkv'])
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(task.audioTrackSelectionSupported, false)
  assert.equal(task.inputAudioTracks['D:/Audio/legacy.mkv'], undefined)
  const created = await task.startSeparation()
  assert.equal(created.tasks.find(item => item.input.endsWith('legacy.mkv')).audioTracks, undefined)
})

test('upgrading the kernel re-probes already imported videos before submission', async () => {
  storage()
  const task = await newStore()
  task.clearInputFiles()
  const app = useAppStore()
  app.envInfo = { platform: 'win32', pymssVersion: '2.3.5' }
  const path = 'D:/Audio/upgrade.mkv'
  const tracks = [{ index: 1, language: 'jpn', title: 'Original', channels: 2 }, { index: 2, language: 'eng', title: 'English', channels: 2 }]
  let supported = false
  let calls = 0
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
    async invoke(command) {
      if (command !== 'get_audio_metadata') return { started: true }
      calls++
      return { audioTrackSelectionSupported: supported, audioTracksByPath: supported ? { [path]: tracks } : {}, audioTrackErrorsByPath: {} }
    },
  }
  task.addInputFiles([path])
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(task.audioTrackSelectionSupported, false)
  supported = true
  app.envInfo = { ...app.envInfo, pymssVersion: '2.4.0' }
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(calls, 2)
  assert.equal(task.audioTrackSelectionSupported, true)
  assert.deepEqual((await task.startSeparation()).tasks[0].audioTracks, [1, 2])
})

test('runtime refresh preserves valid and empty choices and does not silently replace a missing track', async () => {
  storage()
  const task = await newStore()
  task.clearInputFiles()
  const app = useAppStore()
  app.envInfo = { platform: 'win32', pymssVersion: '2.4.0' }
  app.runtimeInfo = { installedBackend: 'cpu', installState: { pythonPath: 'D:/Runtime/old/python.exe' } }
  const paths = ['D:/Audio/chosen.mkv', 'D:/Audio/empty.mkv', 'D:/Audio/replaced.mkv']
  const tracks = [{ index: 1, language: 'jpn', title: 'Original', channels: 2 }, { index: 2, language: 'eng', title: 'English', channels: 2 }]
  let replaced = false
  let calls = 0
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
    async invoke(command, args) {
      if (command !== 'get_audio_metadata') return { started: true }
      calls++
      return { audioTrackSelectionSupported: true, audioTracksByPath: Object.fromEntries(args.payload.paths.map(path => [path, replaced && path === paths[2] ? tracks.slice(0, 1) : tracks])), audioTrackErrorsByPath: {} }
    },
  }
  task.addInputFiles(paths)
  await new Promise(resolve => setTimeout(resolve, 0))
  task.inputTrackSelection[paths[0]] = [2]
  task.inputTrackSelection[paths[1]] = []
  task.inputTrackSelection[paths[2]] = [2]
  replaced = true
  app.runtimeInfo = { installedBackend: 'cpu', installState: { pythonPath: 'D:/Runtime/new/python.exe' } }
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual(task.inputTrackSelection[paths[0]], [2])
  assert.deepEqual(task.inputTrackSelection[paths[1]], [])
  assert.deepEqual(task.inputTrackSelection[paths[2]], [])
  assert.equal(task.inputAudioTracks[paths[2]].length, 1)
  const afterSwitch = calls
  app.runtimeInfo = { ...app.runtimeInfo }
  app.envInfo = { ...app.envInfo, cudaDeviceCount: 0 }
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(calls, afterSwitch)
})

test('metadata returned by the previous runtime cannot overwrite the new probe', async () => {
  storage()
  const task = await newStore()
  task.clearInputFiles()
  const app = useAppStore()
  app.envInfo = { platform: 'win32', pymssVersion: '2.3.5' }
  const path = 'D:/Audio/runtime-race.mkv'
  const pending = []
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
    invoke(command) {
      if (command !== 'get_audio_metadata') return Promise.resolve({ started: true })
      return new Promise(resolve => pending.push(resolve))
    },
  }
  task.addInputFiles([path])
  await Promise.resolve()
  app.envInfo = { ...app.envInfo, pymssVersion: '2.4.0' }
  pending.shift()({ audioTrackSelectionSupported: false, audioTracksByPath: {}, audioTrackErrorsByPath: {} })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(task.audioTrackSelectionSupported, null)
  assert.equal(task.audioTrackProbeState[path], 'loading')
  assert.equal(pending.length, 1)
  const tracks = [{ index: 1, language: 'jpn', title: 'Original', channels: 2 }, { index: 2, language: 'eng', title: 'English', channels: 2 }]
  pending.shift()({ audioTrackSelectionSupported: true, audioTracksByPath: { [path]: tracks }, audioTrackErrorsByPath: {} })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(task.audioTrackSelectionSupported, true)
  assert.deepEqual(task.inputTrackSelection[path], [1, 2])
})

test('a runtime change during submission requires confirmation of the refreshed selection', async () => {
  storage()
  const task = await newStore()
  task.clearInputFiles()
  const app = useAppStore()
  app.envInfo = { platform: 'win32', pymssVersion: '2.3.5' }
  const path = 'D:/Audio/submitting.mkv'
  const pending = []
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
    invoke(command) {
      if (command !== 'get_audio_metadata') return Promise.resolve({ started: true })
      return new Promise(resolve => pending.push(resolve))
    },
  }
  task.addInputFiles([path])
  const submitted = assert.rejects(task.startSeparation(), /separate.audioTrackRuntimeChanged/)
  await Promise.resolve()
  app.envInfo = { ...app.envInfo, pymssVersion: '2.4.0' }
  pending.shift()({ audioTrackSelectionSupported: false, audioTracksByPath: {}, audioTrackErrorsByPath: {} })
  await new Promise(resolve => setTimeout(resolve, 0))
  if (pending.length) pending.shift()({ audioTrackSelectionSupported: true, audioTracksByPath: { [path]: [
    { index: 1, language: 'jpn', title: '', channels: 2 }, { index: 2, language: 'eng', title: '', channels: 2 },
  ] }, audioTrackErrorsByPath: {} })
  await submitted
  assert.equal(task.tasks.length, 0)
})

test('a runtime change while preparing model metadata cannot submit an old selection', async () => {
  storage()
  const task = await newStore()
  task.clearInputFiles()
  const app = useAppStore()
  app.envInfo = { platform: 'win32', pymssVersion: '2.4.0' }
  const path = 'D:/Audio/model-wait.mkv'
  const tracks = [{ index: 1, language: 'jpn', title: '', channels: 2 }, { index: 2, language: 'eng', title: '', channels: 2 }]
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
    async invoke(command) {
      if (command === 'get_audio_metadata') return { audioTrackSelectionSupported: true, audioTracksByPath: { [path]: tracks }, audioTrackErrorsByPath: {} }
      return { started: true }
    },
  }
  task.addInputFiles([path])
  await new Promise(resolve => setTimeout(resolve, 0))
  task.inputTrackSelection[path] = [2]
  const model = useModelStore()
  let finishModel
  model.ensureModelMetadata = () => new Promise(resolve => { finishModel = resolve })
  const submitted = assert.rejects(task.startSeparation(), /separate.audioTrackRuntimeChanged/)
  await new Promise(resolve => setTimeout(resolve, 0))
  app.runtimeInfo = { installedBackend: 'cpu', installState: { pythonPath: 'D:/Runtime/new/python.exe' } }
  finishModel(model.selectedInfo)
  await submitted
  assert.equal(task.tasks.length, 0)
})

for (const choice of [[1, 2], [2]]) {
  test(`an unavailable track API rejects retained choices ${choice} before creating batch tasks`, async () => {
    storage()
    const task = await newStore()
    task.clearInputFiles()
    const app = useAppStore()
    app.envInfo = { platform: 'win32', pymssVersion: '2.4.0' }
    const path = 'D:/Audio/track-api.mkv'
    const tracks = [{ index: 1, language: 'jpn', title: '', channels: 2 }, { index: 2, language: 'eng', title: '', channels: 2 }]
    let supported = true
    let started = 0
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
      async invoke(command) {
        if (command === 'get_audio_metadata') return {
          audioTrackSelectionSupported: supported, audioTracksByPath: supported ? { [path]: tracks } : {}, audioTrackErrorsByPath: {},
        }
        if (command === 'start_separation') started++
        return { started: true }
      },
    }
    task.addInputFiles([path, 'D:/Audio/normal.wav'])
    await new Promise(resolve => setTimeout(resolve, 0))
    if (choice.length === 1) task.inputTrackSelection[path] = [...choice]
    supported = false
    app.runtimeInfo = { installedBackend: 'cpu', installState: { pythonPath: 'D:/Runtime/unavailable/python.exe' } }
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.equal(task.inputAudioTracks[path], undefined)
    assert.deepEqual(task.inputTrackSelection[path], choice)
    await assert.rejects(task.startSeparation(), /separate.audioTrackSelectionUnavailable/)
    assert.equal(task.tasks.length, 0)
    assert.equal(started, 0)
    assert.deepEqual(task.inputFiles, [path, 'D:/Audio/normal.wav'])
  })
}

for (const choice of [[2], [1, 3]]) {
  test(`submission during a re-probe rejects missing tracks in frozen choices ${choice}`, async () => {
    storage()
    const task = await newStore()
    task.clearInputFiles()
    const app = useAppStore()
    app.envInfo = { platform: 'win32', pymssVersion: '2.4.0' }
    const path = 'D:/Audio/refreshed.mkv'
    const tracks = [1, 2, 3].map(index => ({ index, language: 'eng', title: '', channels: 2 }))
    let reprobing = false
    let finishProbe
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
      invoke(command) {
        if (command !== 'get_audio_metadata') return Promise.resolve({ started: true })
        if (reprobing) return new Promise(resolve => { finishProbe = resolve })
        return Promise.resolve({ audioTrackSelectionSupported: true, audioTracksByPath: { [path]: tracks }, audioTrackErrorsByPath: {} })
      },
    }
    task.addInputFiles([path])
    await new Promise(resolve => setTimeout(resolve, 0))
    task.inputTrackSelection[path] = [...choice]
    reprobing = true
    app.runtimeInfo = { installedBackend: 'cpu', installState: { pythonPath: 'D:/Runtime/refreshed/python.exe' } }
    const submitted = assert.rejects(task.startSeparation(), /separate.audioTrackSelectionInvalidForFile/)
    await Promise.resolve()
    finishProbe({ audioTrackSelectionSupported: true, audioTracksByPath: { [path]: tracks.slice(0, choice.length) }, audioTrackErrorsByPath: {} })
    await submitted
    assert.equal(task.tasks.length, 0)
    assert.deepEqual(task.inputTrackSelection[path], choice.filter(index => index <= choice.length))
  })
}

test('submission batches transient probe retries and leaves file errors for manual retry', async () => {
  storage()
  const task = await newStore()
  task.clearInputFiles()
  const videos = Array.from({ length: 65 }, (_, index) => `D:/Video/retry-${index}.mkv`)
  const calls = []
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
    async invoke(command, args) {
      if (command !== 'get_audio_metadata') return { started: true }
      calls.push(args.payload.paths)
      if (calls.length === 1) throw new Error('RUNTIME_BUSY')
      return { audioTrackSelectionSupported: true, audioTrackErrorsByPath: calls.length === 2 ? { [videos[64]]: 'Invalid media' } : {} }
    },
  }
  task.addInputFiles(videos)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual(task.blockingInputPaths, [videos[64]])
  await assert.rejects(task.startSeparation(), /separate.audioTrackProbeFailedForFile/)
  assert.deepEqual(calls, [videos.slice(0, 64), videos.slice(64), videos.slice(0, 64)])
  assert.deepEqual(task.audioTrackProbeState, { [videos[64]]: 'failed' })
  assert.deepEqual(task.audioTrackProbeErrors, { [videos[64]]: 'Invalid media' })
})

test('submission retries a transient metadata failure once and clears its error', async () => {
  storage()
  const task = await newStore()
  task.clearInputFiles()
  const path = 'D:/Audio/busy.mkv'
  let busy = true
  let calls = 0
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
    async invoke(command) {
      if (command !== 'get_audio_metadata') return { started: true }
      calls++
      if (busy) throw new Error('RUNTIME_BUSY: The runtime is in use')
      return { audioTrackSelectionSupported: true, audioTracksByPath: { [path]: [
        { index: 1, language: 'jpn', title: '', channels: 2 }, { index: 2, language: 'eng', title: '', channels: 2 },
      ] }, audioTrackErrorsByPath: {} }
    },
  }
  task.addInputFiles([path])
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(task.audioTrackProbeState[path], 'failed')
  assert.match(task.audioTrackProbeErrors[path], /RUNTIME_BUSY/)
  assert.deepEqual(task.blockingInputPaths, [])
  await assert.rejects(task.startSeparation(), /separate.audioTrackProbeFailedForFile/)
  assert.equal(calls, 2)
  assert.equal(task.tasks.length, 0)
  busy = false
  const created = await task.startSeparation()
  assert.equal(calls, 3)
  assert.deepEqual(created.tasks[0].audioTracks, [1, 2])
  assert.equal(task.audioTrackProbeState[path], undefined)
  assert.equal(task.audioTrackProbeErrors[path], undefined)
})

test('blocking video inputs follow source order, mode, selection and explicit retry', async () => {
  storage()
  const task = await newStore()
  task.clearInputFiles()
  const [empty, broken, audio] = ['D:/a.mp4', 'D:/b.mkv', 'D:/c.wav']
  let probes = 0
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' } },
    async invoke(command) {
      if (command !== 'get_audio_metadata') return true
      probes++
      return {
        audioTrackSelectionSupported: true,
        audioTracksByPath: { [empty]: [{ index: 1 }, { index: 2 }] },
        audioTrackErrorsByPath: probes === 1 ? { [broken]: 'Invalid media' } : {},
      }
    },
  }
  task.addInputFiles([empty, broken, audio])
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(task.blockingInputPaths, [broken])
  task.inputTrackSelection[empty] = []
  assert.deepEqual(task.blockingInputPaths, [empty, broken])
  task.moveInputEntry(1, 0)
  assert.deepEqual(task.blockingInputPaths, [broken, empty])
  task.ensembleEnabled = true
  assert.deepEqual(task.blockingInputPaths, [])
  task.separateRunMode = 'workflow'
  task.ensembleEnabled = false
  assert.deepEqual(task.blockingInputPaths, [])
  task.separateRunMode = 'model'
  assert.deepEqual(task.blockingInputPaths, [broken, empty])
  assert.equal(probes, 1)
  task.retryAudioTrackProbe(broken)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(task.blockingInputPaths, [empty])
  task.inputTrackSelection[empty] = [2]
  assert.deepEqual(task.blockingInputPaths, [])
  assert.equal(probes, 2)
})

test('file metadata errors require an explicit retry and duplicate retry clicks do not enqueue extra work', async () => {
  storage()
  const task = await newStore()
  task.clearInputFiles()
  const path = 'D:/Audio/repaired.mkv'
  let calls = 0
  let finishRetry
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
    invoke(command) {
      if (command !== 'get_audio_metadata') return Promise.resolve({ started: true })
      calls++
      if (calls === 1) return Promise.resolve({ audioTrackSelectionSupported: true, audioTracksByPath: {}, audioTrackErrorsByPath: { [path]: 'Invalid media' } })
      return new Promise(resolve => { finishRetry = resolve })
    },
  }
  task.addInputFiles([path])
  await new Promise(resolve => setTimeout(resolve, 0))
  await assert.rejects(task.startSeparation(), /separate.audioTrackProbeFailedForFile/)
  assert.equal(calls, 1)
  assert.equal(task.retryAudioTrackProbe(path), true)
  assert.equal(task.audioTrackProbeErrors[path], undefined)
  assert.equal(task.retryAudioTrackProbe(path), false)
  await Promise.resolve()
  assert.equal(calls, 2)
  finishRetry({ audioTrackSelectionSupported: true, audioTracksByPath: { [path]: [
    { index: 1, language: 'jpn', title: '', channels: 2 }, { index: 2, language: 'eng', title: '', channels: 2 },
  ] }, audioTrackErrorsByPath: {} })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual((await task.startSeparation()).tasks[0].audioTracks, [1, 2])
  assert.equal(task.retryAudioTrackProbe(path), false)
})

test('retrying after a runtime probe failure retains explicit track choices', async () => {
  storage()
  const task = await newStore()
  task.clearInputFiles()
  const path = 'D:/Audio/choice.mkv'
  const app = useAppStore()
  app.envInfo = { platform: 'win32', pymssVersion: '2.4.0' }
  let busy = false
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
    async invoke(command) {
      if (command !== 'get_audio_metadata') return { started: true }
      if (busy) throw 'RUNTIME_BUSY: Updating the runtime'
      return { audioTrackSelectionSupported: true, audioTracksByPath: { [path]: [
        { index: 1, language: 'jpn', title: '', channels: 2 }, { index: 2, language: 'eng', title: '', channels: 2 },
      ] }, audioTrackErrorsByPath: {} }
    },
  }
  task.addInputFiles([path])
  await new Promise(resolve => setTimeout(resolve, 0))
  task.inputTrackSelection[path] = [2]
  busy = true
  app.runtimeInfo = { installedBackend: 'cpu', installState: { pythonPath: 'D:/Runtime/refreshed/python.exe' } }
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(task.audioTrackProbeState[path], 'failed')
  busy = false
  assert.equal(task.retryAudioTrackProbe(path), true)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual(task.inputTrackSelection[path], [2])
  assert.deepEqual((await task.startSeparation()).tasks[0].audioTracks, [2])
})

test('removing failed inputs clears retry classification before the same path is added again', async () => {
  storage()
  const task = await newStore()
  task.clearInputFiles()
  const path = 'D:/Audio/readded-failure.mkv'
  let calls = 0
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
    async invoke(command) {
      if (command !== 'get_audio_metadata') return { started: true }
      calls++
      if (calls === 1) throw new Error('RUNTIME_BUSY')
      return { audioTrackSelectionSupported: true, audioTracksByPath: {}, audioTrackErrorsByPath: { [path]: 'Invalid media' } }
    },
  }
  task.addInputFiles([path])
  await new Promise(resolve => setTimeout(resolve, 0))
  task.removeInputFile(path)
  assert.equal(task.retryAudioTrackProbe(path), false)
  task.addInputFiles([path])
  await new Promise(resolve => setTimeout(resolve, 0))
  await assert.rejects(task.startSeparation(), /separate.audioTrackProbeFailedForFile/)
  assert.equal(calls, 2)
})

test('shared ensemble parameters validate participating models without previous single-model metadata', async () => {
  const values = storage()
  const task = await newStore()
  const model = useModelStore()
  const first = model.models[0]
  model.models = [first, { ...first, name: 'model-b' }]
  model.selectedModel = 'missing'
  model.selectedInfo = null
  task.applySelectedModelDefaults(undefined)
  task.ensembleEnabled = true
  task.ensembleModels = ['model-a', 'model-b']
  await task.applyParameterSettings('custom', { chunkMilliseconds: 8000, overlapBasisPoints: 2000 }, true)
  assert.equal(task.parameterMode, 'custom')
  assert.equal(task.customParameterIntent.chunkMilliseconds, 8000)
  assert.equal(task.useTta, true)
  assert.equal(model.selectedModel, 'missing')
  assert.equal(JSON.parse(values.get('pymss-studio:separate-state')).customParameterIntent.overlapBasisPoints, 2000)

  model.models[1] = { ...model.models[1], inferenceParamMeta: undefined }
  await assert.rejects(task.applyParameterSettings('custom', { chunkMilliseconds: 14000, overlapBasisPoints: 8000 }), /metadataUnavailable/)
  assert.equal(task.customParameterIntent.chunkMilliseconds, 8000)
})

test('legacy enabled TTA is retained as a custom preference and is inactive while following the model', async () => {
  const values = storage({ 'separate-state': { version: 2, parameterMode: 'model', useTta: true } })
  const task = await newStore()
  const bindings = { inputs: { input: { files: ['D:/Audio/song.wav'] } }, outputs: {},
    primaryInput: 'input', outputLayout: 'flat', outputDirectory: 'E:/Output' }
  assert.equal(task.ttaOverride, true)
  assert.equal(task.useTta, false)
  const single = (await task.prepareInferenceSnapshots(['model-a']))['model-a']
  assert.equal(single.useTta, false)
  assert.equal(single.sources.enable_tta, 'runtime-default')
  const inherited = (await task.startWorkbenchInference(workflow, bindings)).tasks[0].runConfig.workflowParameters.nodes.split
  assert.equal(inherited.useTta, false)
  assert.equal(inherited.sources.enable_tta, 'runtime-default')

  await task.applyParameterSettings('custom', {}, task.ttaOverride)
  const custom = (await task.startWorkflowInference(workflow)).tasks[0].runConfig.workflowParameters.nodes.split
  assert.equal(custom.useTta, true)
  assert.equal(custom.sources.enable_tta, 'custom')
  const persisted = JSON.parse(values.get('pymss-studio:separate-state'))
  assert.equal(persisted.ttaOverride, true)
  assert.equal(Object.hasOwn(persisted, 'useTta'), false)
})

test('legacy separation values are archived and cannot silently widen into model-library or workflow defaults', async () => {
  const values = storage({ 'separate-state': { version: 1, inferenceParamsByModel: { 'model-a': { chunk_size: 441000, overlap_size: 220500, normalize: true } } } })
  const task = await newStore()
  const model = useModelStore()
  assert.equal(task.parameterMode, 'model')
  assert.deepEqual(task.customParameterIntent, {})
  assert.equal(task.pendingLegacyParameters('model-a').chunk_size, 441000)
  await assert.rejects(task.startSeparation(), /parameterEditor.migrationRequired/)
  assert.equal(model.getModelInferenceOverrides('model-a'), undefined)
  const ensureMetadata = model.ensureModelMetadata
  model.ensureModelMetadata = async () => ({ ...model.models[0], inferenceParamMeta: { resolution: { ...model.models[0].inferenceParamMeta.resolution, fingerprint: 'changed-after-review' } } })
  await assert.rejects(task.resolveLegacyParameters('model-a', 'import'), /parameterEditor.parametersChanged/)
  assert.equal(model.getModelInferenceOverrides('model-a'), undefined)
  model.ensureModelMetadata = ensureMetadata
  await task.resolveLegacyParameters('model-a', 'keep')
  const run = (await task.startSeparation()).tasks[0]
  assert.equal(run.runConfig.inferenceParams.chunk_size, 573300)
  const saved = JSON.parse(values.get('pymss-studio:separate-state'))
  assert.equal(saved.legacyParameterBackup['model-a'].normalize, true)
  assert.equal(saved.legacyParameterChoices['model-a'], 'keep')
  assert.equal(model.getModelInferenceOverrides('model-a'), undefined)
})

test('batch model overrides persist together, reject stale previews, and roll back failed writes', async () => {
  const values = storage()
  await newStore()
  const model = useModelStore()
  model.models.push({ ...model.models[0], name: 'model-b' })
  const revision = model.modelInferenceRevision
  await model.replaceModelInferenceOverridesBatch([{ name: 'model-a', overrides: { batch_size: 3 } }, { name: 'model-b', overrides: { batch_size: 5 } }], revision)
  assert.equal(JSON.parse(values.get('pymss-studio:model-state')).modelInferenceOverrides['model-b'].batch_size, 5)
  await assert.rejects(model.replaceModelInferenceOverridesBatch([{ name: 'model-a', overrides: { batch_size: 8 } }], revision), /MODEL_PARAMETERS_CHANGED/)
  const before = JSON.parse(JSON.stringify(model.modelInferenceOverrides))
  const setItem = globalThis.localStorage.setItem
  globalThis.localStorage.setItem = (key, value) => { if (key === 'pymss-studio:model-state') throw new Error('write failed'); setItem(key, value) }
  await assert.rejects(model.replaceModelInferenceOverridesBatch([{ name: 'model-a', overrides: { batch_size: 8 } }, { name: 'model-b', overrides: { batch_size: 9 } }], model.modelInferenceRevision), /write failed/)
  assert.deepEqual(JSON.parse(JSON.stringify(model.modelInferenceOverrides)), before)
  globalThis.localStorage.setItem = setItem
})

test('batch reset removes explicit overrides while retaining each model default and unselected models', async () => {
  const values = storage({ 'model-state': { modelInferenceOverrides: {
    'model-a': { batch_size: 3 }, 'model-b': { batch_size: 2 }, 'model-c': { batch_size: 7 },
  } } })
  await newStore()
  const model = useModelStore()
  const defaults = { ...model.models[0].inferenceParamMeta.resolution.defaults, batch_size: 2, chunk_size: 882000 }
  model.models.push({
    ...model.models[0], name: 'model-b', defaultInferenceParams: defaults,
    inferenceParamMeta: { resolution: { ...model.models[0].inferenceParamMeta.resolution, defaults } },
  })
  await model.replaceModelInferenceOverridesBatch([{ name: 'model-a' }, { name: 'model-b' }], model.modelInferenceRevision)
  assert.equal(model.getModelInferenceOverrides('model-a'), undefined)
  assert.equal(model.getModelInferenceOverrides('model-b'), undefined)
  assert.equal(model.models[0].defaultInferenceParams.batch_size, 1)
  assert.equal(model.models[1].defaultInferenceParams.batch_size, 2)
  assert.equal(model.models[1].defaultInferenceParams.chunk_size, 882000)
  assert.deepEqual(JSON.parse(values.get('pymss-studio:model-state')).modelInferenceOverrides, { 'model-c': { batch_size: 7 } })
})

for (const count of [0, 2]) {
  test(`separation rejects a graph with ${count} inputs before creating tasks`, async () => {
    storage()
    const task = await newStore()
    const definition = { nodes: [
      ...Array.from({ length: count }, (_, index) => ({ id: index + 1, type: 'pymss_load_audio', widgets_values: ['input.wav', 'same'] })),
      { id: 10, type: 'pymss_save_audio' },
    ], links: [] }
    await assert.rejects(task.startWorkflowInference({ ...workflow, definition }), {
      message: count ? 'separate.workflowMultipleInputs' : 'separate.workflowNoInput',
    })
    assert.equal(task.tasks.length, 0)
  })
}

test('multi-input graphs retain native execution through the workflow workbench', async () => {
  storage()
  const task = await newStore()
  const definition = { nodes: [
    { id: 1, type: 'pymss_load_audio', widgets_values: ['D:/first.wav', ''] },
    { id: 2, type: 'pymss_load_audio', widgets_values: ['D:/second.wav', ''] },
    { id: 3, type: 'pymss_save_audio' },
  ], links: [] }
  const result = await task.startWorkbenchInference({ ...workflow, definition }, {
    inputs: {}, outputs: {}, primaryInput: '', outputLayout: 'flat', outputDirectory: 'D:/Output',
  })
  assert.equal(result.total, 1)
  assert.equal(result.tasks[0].runConfig.workbench.nativeGraph, true)
  assert.deepEqual(result.tasks[0].runConfig.workflowDefinition, definition)
})

test('retry cannot bypass the separation input restriction in older task snapshots', async () => {
  storage()
  const task = await newStore()
  const queued = await task.startWorkflowInference(workflow)
  const existing = task.tasks.find(item => item.id === queued.tasks[0].id)
  existing.status = 'failed'
  existing.runConfig.workflowDefinition = { nodes: [
    { id: 1, type: 'input_audio' }, { id: 2, type: 'pymss_load_audio' },
    { id: 3, type: 'pymss_save_audio' },
  ], links: [] }
  const count = task.tasks.length
  await assert.rejects(task.retryTask(existing.id), { message: 'separate.workflowMultipleInputs' })
  assert.equal(task.tasks.length, count)
})

function queuedWorkflowSnapshots(count, inputCounts, workbench = false) {
  return Array.from({ length: count }, (_, index) => ({
    id: `restored-${index}`, jobId: 'restored-workflow', model: 'Workflow',
    input: `D:/Audio/${index}.wav`, jobOutput: 'D:/Outputs', output: `D:/Outputs/${index}`,
    status: 'queued', createdAt: index + 1, updatedAt: index + 1, files: [], outputs: [], logs: [],
    runConfig: {
      runMode: 'workflow', workflowId: workflow.id, workflowName: workflow.name,
      workflowDefinition: { nodes: [
        ...Array.from({ length: inputCounts[index] }, (_, node) => ({ id: node + 1, type: 'pymss_load_audio' })),
        { id: 10, type: 'pymss_save_audio' },
      ], links: [] },
      outputLayout: 'folders', device: 'cpu', outputFormat: 'wav', inferenceParams: {},
      ...(workbench ? { workbench: { version: 1, nativeGraph: true } } : {}),
    },
  }))
}

async function resumeRestoredQueue(snapshots, concurrency = 1) {
  storage({ 'task-history': { tasks: snapshots } })
  const task = await newStore()
  settings.maxConcurrentSeparations = concurrency
  const calls = []
  const startedIds = new Set()
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
    async invoke(command, args) {
      if (command === 'start_workflow_inference' || command === 'start_separation') {
        calls.push({ command, ...args.payload })
        if (startedIds.has(args.payload.taskId)) throw new Error(`task already exists: ${args.payload.taskId}`)
        startedIds.add(args.payload.taskId)
      }
      return { started: true }
    },
  }
  task.scheduleQueue()
  await new Promise(resolve => setTimeout(resolve, 0))
  return { task, calls }
}

async function restoreWorkflowQueue(count, inputCounts, workbench = false) {
  return resumeRestoredQueue(queuedWorkflowSnapshots(count, inputCounts, workbench))
}

for (const mode of ['model', 'workflow']) {
  for (const count of [1, 2]) {
    test(`${mode} keeps the default model directory for ${count} restored queued file(s)`, async () => {
      storage()
      const task = await newStore()
      task.clearInputFiles()
      task.addInputFiles(Array.from({ length: count }, (_, index) => `D:/Audio/input-${index}.wav`))
      const { tasks } = mode === 'model' ? await task.startSeparation() : await task.startWorkflowInference(workflow)
      assert.equal(tasks.length, count)
      assert.ok(tasks.every(item => item.runConfig.modelDir === null))

      settings.modelDir = 'D:/NewModels'
      const { calls } = await resumeRestoredQueue(tasks)
      assert.equal(calls.length, 1)
      assert.equal(calls[0].modelDir, null)
    })
  }
}

test('a restored workflow without a recorded model directory uses the current setting', async () => {
  settings.modelDir = 'D:/CurrentModels'
  const { calls } = await restoreWorkflowQueue(1, [1])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].modelDir, 'D:/CurrentModels')
})

test('a restored file workflow can be cancelled while live node metadata is loading', async () => {
  const snapshots = queuedWorkflowSnapshots(1, [0], true)
  snapshots[0].runConfig.workflowDefinition = { nodes: [{ id: 1, type: 'plugin_file_writer' }], links: [] }
  storage({ 'task-history': { tasks: snapshots } })
  const task = await newStore()
  const calls = []
  let rejectMetadata
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
    invoke(command) {
      calls.push(command)
      if (command === 'list_nodes') return new Promise((_resolve, reject) => { rejectMetadata = reject })
      return Promise.resolve(null)
    },
  }
  task.scheduleQueue()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(task.tasks[0].status, 'preparing')
  await task.cancelWorkbenchJob('restored-workflow')
  assert.equal(task.tasks[0].status, 'cancelled')
  rejectMetadata(new Error('runtime unavailable'))
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(task.tasks[0].status, 'cancelled')
  assert.ok(!calls.includes('start_workflow_inference'))
  assert.ok(!calls.includes('cancel_task'))
})

test('cancelling one file task during metadata loading requeues the rest of its batch', async () => {
  const snapshots = queuedWorkflowSnapshots(2, [0, 0], true)
  for (const snapshot of snapshots) snapshot.runConfig.workflowDefinition = { nodes: [{ id: 1, type: 'plugin_file_writer' }], links: [] }
  storage({ 'task-history': { tasks: snapshots } })
  const task = await newStore()
  const starts = []
  let resolveMetadata
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
    invoke(command, args) {
      if (command === 'list_nodes') return new Promise(resolve => { resolveMetadata = resolve })
      if (command === 'start_workflow_inference') starts.push(args.payload.taskId)
      return Promise.resolve({ started: true })
    },
  }
  task.scheduleQueue()
  await new Promise(resolve => setTimeout(resolve, 0))
  await task.cancelTask(snapshots[0].id)
  resolveMetadata({ nodes: [{ type: 'plugin_file_writer', registered: true, savesOutput: true }] })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual(starts, [snapshots[1].id])
  assert.equal(task.tasks.find(item => item.id === snapshots[0].id).status, 'cancelled')
  assert.equal(task.tasks.find(item => item.id === snapshots[1].id).status, 'preparing')
})

for (const count of [1, 2]) {
  for (const inputs of [0, 2]) {
    test(`restoring ${count} queued workflow task(s) rejects ${inputs} inputs before dispatch`, async () => {
      const { task, calls } = await restoreWorkflowQueue(count, Array(count).fill(inputs))
      assert.equal(calls.length, 0)
      assert.equal(task.tasks.length, count)
      assert.ok(task.tasks.every(item => item.status === 'failed'))
      assert.ok(task.tasks.every(item => item.error === (inputs ? 'separate.workflowMultipleInputs' : 'separate.workflowNoInput')))
    })
  }

  test(`restoring ${count} queued single-input task(s) still dispatches normally`, async () => {
    const { task, calls } = await restoreWorkflowQueue(count, Array(count).fill(1))
    assert.equal(calls.length, 1)
    assert.equal(Boolean(calls[0].tasks), count > 1)
    assert.ok(task.tasks.every(item => item.status === 'preparing'))
  })

  test(`restoring ${count} queued multi-input workbench task(s) preserves editor execution`, async () => {
    const { task, calls } = await restoreWorkflowQueue(count, Array(count).fill(2), true)
    assert.equal(calls.length, 1)
    assert.ok(task.tasks.every(item => item.status === 'preparing'))
  })
}

test('a restored workflow batch validates every task before starting the worker', async () => {
  const { task, calls } = await restoreWorkflowQueue(2, [1, 2])
  assert.equal(calls.length, 0)
  assert.ok(task.tasks.every(item => item.status === 'failed' && item.error === 'separate.workflowMultipleInputs'))
})

function queuedBatch(id, inputCount, mode = 'workflow', createdAt = 1) {
  return queuedWorkflowSnapshots(2, [inputCount, inputCount]).map((task, index) => ({
    ...task, id: `${id}-${index}`, jobId: id, createdAt: createdAt + index,
    runConfig: { ...task.runConfig, runMode: mode },
  }))
}

test('large model batches submit once in input order and keep the newest task selected', async () => {
  storage()
  const task = await newStore()
  const calls = []
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' } },
    async invoke(command, args) {
      if (command === 'start_separation') calls.push(args.payload)
      return true
    },
  }
  const files = Array.from({ length: 180 }, (_, i) => `D:/Audio/clip-${i}.wav`)
  task.clearInputFiles()
  task.addInputFiles(files)
  const submitted = await task.startSeparation()
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].tasks.map(item => item.input), files)
  assert.deepEqual(task.sessionJobs[0].tasks.map(item => item.input), files)
  assert.equal(task.activeTaskId, submitted.tasks.at(-1).id)
  assert.equal(task.tasks[0].id, task.activeTaskId)
})

test('workbench progress skips ordinary tasks and unchanged history, including files in the same batch', async t => {
  const { initializeWorkbenchBridge } = await vite.ssrLoadModule('/src/utils/workbenchBridge.ts')
  const { WORKBENCH_REQUEST } = await vite.ssrLoadModule('/src/workflows/workbenchBridge.ts')
  storage()
  const task = await newStore()
  const { tasks: [file] } = await task.startSeparation()
  const bindings = files => ({ inputs: { input: { files } }, outputs: {}, primaryInput: 'input', outputLayout: 'flat' })
  const { tasks: [previous] } = await task.startWorkbenchInference(workflow, bindings(['D:/old.wav']))
  task.handleWorkerEvent({ type: 'task_done', taskId: previous.id, payload: {} })
  const files = ['D:/first.wav', 'D:/second.wav', 'D:/third.wav']
  const { tasks: [first, second, third] } = await task.startWorkbenchInference(workflow, bindings(files))
  const listeners = new Map()
  const replies = []
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} }
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' } },
    transformCallback: fn => fn,
    async invoke(command, args) {
      if (command === 'plugin:event|listen') listeners.set(args.event, args.handler)
      if (command === 'plugin:event|emit_to') replies.push(args.payload)
      return true
    },
  }
  settings.maxConcurrentSeparations = 2
  task.scheduleQueue()
  task.handleWorkerEvent({ type: 'task_done', taskId: first.id, payload: {} })
  await runWindowCloseGuards()
  let reads = 0
  const probe = item => Object.defineProperty(item.logs[0], 'context', { enumerable: true, get() { reads++; return {} } })
  probe(file)
  assert.ok(second.batchStartedAt)
  const bridge = await initializeWorkbenchBridge()
  try {
    await listeners.get(WORKBENCH_REQUEST)({ payload: {
      action: 'attach', workflowKey: workflow.id, windowLabel: 'workflow-simple-editor-a', requestId: 'attach',
    } })
    const { useWorkbenchStore } = await vite.ssrLoadModule('/src/stores/workbench.ts')
    const mirror = useWorkbenchStore()
    mirror.applyRemoteState(replies[0].state)
    const restoredJobs = () => mirror.remoteJobs[workflow.id]
    assert.equal(restoredJobs().length, 2)
    const savedJob = restoredJobs()[1]
    const savedFirst = restoredJobs()[0].tasks[0]
    probe(previous)
    probe(first)
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const flush = async () => {
      await new Promise(resolve => setImmediate(resolve))
      t.mock.timers.tick(110)
      await new Promise(resolve => setImmediate(resolve))
    }
    task.handleWorkerEvent({ taskId: file.id, type: 'task_progress', payload: { stage: 'separating', done: 1, total: 2 } })
    await flush()
    assert.equal(replies.length, 1)
    assert.equal(reads, 0)
    task.handleWorkerEvent({ taskId: second.id, type: 'task_progress', payload: { stage: 'separating', done: 1, total: 2 } })
    task.handleWorkerEvent({ taskId: second.id, type: 'task_done', payload: { files: ['second.wav'] } })
    task.handleWorkerEvent({ taskId: third.id, type: 'task_progress', payload: { stage: 'separating', done: 1, total: 4 } })
    await flush()
    assert.equal(reads, 0)
    assert.equal(replies.length, 2)
    mirror.applyRemoteState(replies[1].state)
    const [job, previousJob] = restoredJobs()
    assert.equal(previousJob, savedJob)
    assert.equal(job.tasks[0], savedFirst)
    assert.equal(job.tasks[1].status, 'done')
    assert.equal(job.tasks[2].progressCurrent, 1)
    assert.equal(job.progress, task.getJobById(job.id).progress)
    assert.deepEqual(job.tasks[2].runConfig.workbench.bindings.inputs.input.files, files)
    task.handleWorkerEvent({ taskId: third.id, type: 'task_log', payload: { message: 'ready' } })
    await flush()
    mirror.applyRemoteState(replies[2].state)
    assert.equal(restoredJobs()[0].tasks[2].logs.at(-1).message, 'ready')
    assert.equal(reads, 0)
    await task.removeResults([previous.id])
    await flush()
    mirror.applyRemoteState(replies[3].state)
    assert.equal(restoredJobs().length, 1)
  } finally {
    t.mock.timers.reset()
    await bridge.dispose()
  }
})

test('overall elapsed time includes preparation and continues across file changes', async t => {
  const start = Date.now()
  t.mock.method(Date, 'now', () => start)
  const { task } = await resumeRestoredQueue(queuedBatch('clock', 1, 'model'))
  const time = ms => new Date(start + ms).toISOString()
  const job = () => task.allJobs[0]
  assert.equal(formatTaskDuration(job(), start + 5000), '5s')
  assert.equal(formatTaskDuration(job().tasks[0], start + 5000), '0s')
  task.handleWorkerEvent({ taskId: 'clock-0', type: 'task_stage', timestamp: time(5000), payload: { stage: 'separating' } })
  task.handleWorkerEvent({ taskId: 'clock-0', type: 'task_done', timestamp: time(15000), payload: {} })
  task.handleWorkerEvent({ taskId: 'clock-1', type: 'task_stage', timestamp: time(15000), payload: { stage: 'separating' } })
  assert.equal(formatTaskDuration(job(), start + 17000), '17s')
  assert.equal(formatTaskDuration(job().tasks[1], start + 17000), '2s')
  task.handleWorkerEvent({ taskId: 'clock-1', type: 'task_done', timestamp: time(25000), payload: {} })
  assert.equal(formatTaskDuration(job(), start + 30000), '25s')
})

for (const mode of ['model', 'workflow']) {
  test(`batch timing excludes waiting for earlier ${mode} inputs and event delivery`, async t => {
    const start = Date.now()
    t.mock.method(Date, 'now', () => start)
    const { task } = await resumeRestoredQueue(queuedBatch('timing', 1, mode))
    const send = (index, type, ms, stage) => task.handleWorkerEvent({
      type, taskId: 'timing-' + index, timestamp: new Date(start + ms).toISOString(), payload: { stage },
    })
    send(0, 'task_started', 10)
    if (mode === 'model') {
      send(1, 'task_started', 10)
      send(1, 'task_stage', 20, 'validating_input')
      send(0, 'task_stage', 100, 'separating')
    }
    assert.equal(task.getTaskById('timing-1').startedAt, undefined)
    send(0, 'task_done', 450)
    send(1, mode === 'model' ? 'task_stage' : 'task_started', 500, 'separating')
    send(1, 'task_progress', 600, 'separating')
    send(1, 'task_done', 850)
    const job = task.allJobs[0]
    assert.equal(job.tasks[0].durationMs, mode === 'model' ? 350 : 440)
    assert.equal(job.tasks[1].durationMs, 350)
    assert.equal(job.durationMs, 850)
    let saved
    window.__TAURI_INTERNALS__.invoke = async (command, args) => {
      if (command === 'save_app_store' && args.name === 'task-history') saved = args.data
    }
    await runWindowCloseGuards()
    storage({ 'task-history': saved })
    const restored = (await newStore()).allJobs[0]
    assert.equal(restored.durationMs, 850)
    assert.equal(restored.tasks[1].durationMs, 350)
  })
}

test('progress, stage and log bursts share a checkpoint and the batch end saves promptly', async t => {
  const { task } = await resumeRestoredQueue(queuedBatch('bulk', 1, 'model'))
  await waitForSave()
  const writes = []
  window.__TAURI_INTERNALS__.invoke = async (command, args) => {
    if (command === 'save_app_store' && args.name.startsWith('task-history')) writes.push(args.data)
  }
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const tick = async ms => {
    t.mock.timers.tick(ms)
    await new Promise(resolve => setImmediate(resolve))
  }
  try {
    for (let i = 0; i < 10; i++) {
      task.handleWorkerEvent({ taskId: 'bulk-0', type: 'task_progress', payload: { stage: 'separating', done: i, total: 10 } })
      task.handleWorkerEvent({ taskId: 'bulk-0', type: 'task_log', payload: { message: 'chunk ' + i } })
      await tick(150)
    }
    task.handleWorkerEvent({ taskId: 'bulk-0', type: 'task_done', payload: {} })
    task.handleWorkerEvent({ taskId: 'bulk-1', type: 'task_stage', payload: { stage: 'separating' } })
    await tick(200)
    assert.equal(writes.length, 0)
    await tick(3500)
    assert.equal(writes.length, 1)
    assert.deepEqual(writes[0].tasks.map(item => item.status), ['done', 'separating'])
    task.handleWorkerEvent({ taskId: 'bulk-1', type: 'task_done', payload: {} })
    await tick(150)
    assert.equal(writes.length, 2)
    assert.ok(writes[1].tasks.every(item => item.status === 'done'))
    await tick(6000)
    assert.equal(writes.length, 2)
  } finally {
    t.mock.timers.reset()
  }
})

test('intermediate failures and late logs share the batch checkpoint, including the last error on completion', async t => {
  const { task } = await resumeRestoredQueue(queuedBatch('errors', 1, 'model'))
  await waitForSave()
  const writes = []
  window.__TAURI_INTERNALS__.invoke = async (command, args) => {
    if (command === 'save_app_store' && args.name.startsWith('task-history')) writes.push(args.data)
  }
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const tick = async ms => {
    t.mock.timers.tick(ms)
    await new Promise(resolve => setImmediate(resolve))
  }
  try {
    task.handleWorkerEvent({ type: 'error', taskId: 'errors-0', payload: { message: 'Input unavailable' } })
    await tick(380)
    task.handleWorkerEvent({ type: 'task_log', taskId: 'errors-0', payload: { message: 'Decoder closed' } })
    await tick(380)
    assert.equal(writes.length, 0)
    await tick(2400)
    assert.equal(writes.length, 1)
    const failed = writes[0].tasks.find(item => item.id === 'errors-0')
    assert.equal(failed.status, 'failed')
    assert.equal(failed.logs.at(-1).message, 'Decoder closed')
    task.handleWorkerEvent({ type: 'error', taskId: 'errors-1', payload: { message: 'File offline' } })
    await tick(150)
    assert.equal(writes.length, 2)
    assert.ok(writes[1].tasks.every(item => item.status === 'failed'))
    assert.equal(writes[1].revision, undefined)
  } finally {
    t.mock.timers.reset()
  }
})

test('duplicate late logs on terminal tasks do not trigger persistence or reset another batch revision', async t => {
  const duplicateRecord = {
    schemaVersion: 1,
    id: 'dup-late-log-1',
    timestamp: '2026-12-28T00:00:00.000Z',
    source: 'worker',
    level: 'info',
    logger: 'worker',
    event: 'task.log',
    message: 'Already recorded',
    context: {},
  }
  const completed = { ...queuedBatch('finished', 1)[0], status: 'done', logs: [duplicateRecord] }
  const { task } = await resumeRestoredQueue([completed, ...queuedBatch('active', 1, 'model')])
  await waitForSave()
  const writes = []
  window.__TAURI_INTERNALS__.invoke = async (command, args) => {
    if (command === 'save_app_store' && args.name.startsWith('task-history')) writes.push(args)
  }
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const tick = async ms => {
    t.mock.timers.tick(ms)
    await new Promise(resolve => setImmediate(resolve))
  }
  try {
    // Replaying an already-recorded log on a finished task must be a no-op and keep active checkpointing intact.
    task.handleWorkerEvent({ type: 'task_log', taskId: completed.id, payload: { logRecord: duplicateRecord } })
    await tick(3200)
    assert.equal(writes.length, 0)

    task.handleWorkerEvent({ type: 'task_progress', taskId: 'active-0', payload: { stage: 'separating', done: 1, total: 3 } })
    await tick(3200)
    assert.equal(writes.length, 1)
    assert.equal(writes[0].name, 'task-history-patch')

    // Replaying a duplicate log on a failed sibling inside an active batch must also be a no-op.
    task.handleWorkerEvent({ type: 'error', taskId: 'active-0', payload: { message: 'Input unavailable' } })
    const failedLog = task.getTaskById('active-0').logs.at(-1)
    await tick(3200)
    assert.equal(writes.length, 2)
    assert.equal(writes[1].name, 'task-history-patch')
    task.handleWorkerEvent({ type: 'task_log', taskId: 'active-0', payload: { logRecord: failedLog } })
    await tick(3200)
    assert.equal(writes.length, 2)
  } finally {
    t.mock.timers.reset()
  }
})

test('empty worker logs leave completed and active tasks untouched while diagnostic records survive', async t => {
  const completed = { ...queuedBatch('finished', 1)[0], status: 'done' }
  const { task } = await resumeRestoredQueue([completed, ...queuedBatch('active', 1)])
  await waitForSave()
  const writes = []
  window.__TAURI_INTERNALS__.invoke = async (command, args) => {
    if (command === 'save_app_store' && args.name.startsWith('task-history')) writes.push(args)
  }
  const blank = {
    schemaVersion: 1, id: 'blank', event: 'log', message: ' \n ', nodeId: 'split',
    context: { processId: 123, thread: 'MainThread', command: 'infer_workflow', operationId: 'op' },
  }
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const checkpoint = async () => {
    t.mock.timers.tick(3200)
    await new Promise(resolve => setImmediate(resolve))
  }
  try {
    for (const taskId of [completed.id, 'active-0']) {
      const item = task.getTaskById(taskId)
      const before = [item.updatedAt, item.logs.length, item.nodeLogs]
      task.handleWorkerEvent({ type: 'task_log', taskId })
      task.handleWorkerEvent({ type: 'worker_log', taskId, payload: { message: ' \t\r\n', nodeId: 'split' } })
      task.handleWorkerEvent({ type: 'task_log', taskId, payload: { logRecord: blank } })
      await checkpoint()
      assert.deepEqual(writes.map(write => write.name), [])
      assert.deepEqual([item.updatedAt, item.logs.length, item.nodeLogs], before)
    }

    for (const record of [
      { id: 'detail', detail: 'Decoder failed' },
      { id: 'event', event: 'model.loaded' },
      { id: 'context', context: { ...blank.context, count: 0 } },
    ]) {
      task.handleWorkerEvent({ type: 'worker_log', taskId: 'active-0', payload: { logRecord: { ...blank, ...record } } })
    }
    await checkpoint()
    assert.deepEqual(writes.map(write => write.name), ['task-history-patch'])
    const saved = writes[0].data.tasks[0]
    assert.deepEqual(saved.logs.slice(-3).map(row => row.id), ['detail', 'event', 'context'])
    assert.deepEqual(saved.nodeLogs.split.map(row => row.id), ['detail', 'event', 'context'])
  } finally {
    t.mock.timers.reset()
  }
})

test('a running checkpoint sends only changed files and never serializes prior logs', async t => {
  const old = { ...queuedBatch('previous', 1)[0], status: 'done', logs: ['saved'] }
  const { task } = await resumeRestoredQueue([old, ...queuedBatch('current', 1, 'model')])
  await waitForSave()
  const writes = []
  let reads = 0
  const history = task.getTaskById(old.id)
  Object.defineProperty(history.logs, 0, { configurable: true, get() { reads++; return 'saved' } })
  window.__TAURI_INTERNALS__.invoke = async (command, args) => {
    if (command === 'save_app_store' && args.name.startsWith('task-history')) writes.push(args)
  }
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const checkpoint = async () => {
    t.mock.timers.tick(3100)
    await new Promise(resolve => setImmediate(resolve))
  }
  try {
    task.handleWorkerEvent({ type: 'task_progress', taskId: 'current-0', payload: { stage: 'separating', done: 1, total: 3 } })
    await checkpoint()
    assert.equal(reads, 0)
    assert.equal(writes[0].name, 'task-history-patch')
    assert.deepEqual(writes[0].data.tasks.map(row => row.id), ['current-0'])
    task.handleWorkerEvent({ type: 'task_log', taskId: 'current-1', payload: { message: 'Ready' } })
    await checkpoint()
    assert.deepEqual(writes[1].data.tasks.map(row => row.id), ['current-1'])
    assert.equal(reads, 0)

    // Deleting an unrelated result must also publish the current batch's latest state.
    task.handleWorkerEvent({ type: 'task_log', taskId: 'current-0', payload: { message: 'Saving' } })
    await task.removeResults([old.id])
    const replacement = writes[2]
    assert.equal(replacement.name, 'task-history')
    assert.notEqual(replacement.data.revision, writes[1].data.revision)
    assert.deepEqual(replacement.data.tasks.map(row => row.id), ['current-0', 'current-1'])
    assert.equal(replacement.data.tasks[0].logs.at(-1).message, 'Saving')
    task.handleWorkerEvent({ type: 'task_done', taskId: 'current-0', payload: {} })
    await checkpoint()
    assert.equal(writes[3].name, 'task-history-patch')
    assert.equal(writes[3].data.revision, replacement.data.revision)
    assert.deepEqual(writes[3].data.tasks.map(row => row.id), ['current-0'])
  } finally {
    t.mock.timers.reset()
  }
})

test('workbench patches keep the shared input list on its original representative across restart', async t => {
  storage()
  const task = await newStore()
  const files = ['one', 'two', 'three'].map(name => 'D:/Audio/' + name + '.wav')
  const writes = []
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' } },
    async invoke(command, args) {
      if (command === 'save_app_store' && args.name.startsWith('task-history')) writes.push(args)
      return true
    },
  }
  const submitted = await task.startWorkbenchInference(workflow, {
    inputs: { input: { files } }, outputs: {}, primaryInput: 'input', outputLayout: 'flat',
  })
  await waitForSave()
  const history = writes[0].data
  assert.ok(history.revision)
  assert.deepEqual(history.tasks[0].runConfig.workbench.bindings.inputs.input.files, files)
  assert.ok(history.tasks.slice(1).every(row => !row.runConfig.workbench.bindings.inputs.input))
  const representative = history.tasks[0].id
  const other = history.tasks[1].id
  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    for (const id of [other, representative]) {
      task.handleWorkerEvent({ type: 'task_done', taskId: id, payload: { files: [id + '.wav'] } })
      t.mock.timers.tick(3100)
      await new Promise(resolve => setImmediate(resolve))
      const write = writes.at(-1)
      assert.equal(write.name, 'task-history-patch')
      assert.deepEqual(write.data.tasks.map(row => row.id), [id])
      const row = write.data.tasks[0]
      assert.equal(write.data.revision, history.revision)
      assert.ok(!Object.hasOwn(row, 'runConfig'))
      const index = history.tasks.findIndex(item => item.id === id)
      history.tasks[index] = { ...row, runConfig: history.tasks[index].runConfig }
    }
  } finally {
    t.mock.timers.reset()
  }
  storage({ 'task-history': history })
  const restored = (await newStore()).getJobById(submitted.jobId)
  assert.equal(restored.tasks.filter(item => item.status === 'done').length, 2)
  for (const item of restored.tasks) assert.deepEqual(item.runConfig.workbench.bindings.inputs.input.files, files)
})

test('failed progress saves retry with all tasks and newer changes on close', async t => {
  const { task } = await resumeRestoredQueue(queuedBatch('retry', 1, 'model'))
  await waitForSave()
  const writes = []
  const failed = Promise.withResolvers()
  window.__TAURI_INTERNALS__.invoke = async (command, args) => {
    if (command !== 'save_app_store' || !args.name.startsWith('task-history')) return
    writes.push(args)
    if (args.name === 'task-history-patch') return failed.promise
  }
  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    task.handleWorkerEvent({ type: 'task_progress', taskId: 'retry-0', payload: { stage: 'separating', done: 1, total: 3 } })
    t.mock.timers.tick(3100)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(writes[0].name, 'task-history-patch')
    task.handleWorkerEvent({ type: 'task_progress', taskId: 'retry-0', payload: { stage: 'separating', done: 2, total: 3 } })
    task.handleWorkerEvent({ type: 'task_log', taskId: 'retry-1', payload: { message: 'Waiting' } })
    assert.equal(writes[0].data.tasks[0].progressCurrent, 1)
    failed.reject(new Error('Disk full'))
    await new Promise(resolve => setImmediate(resolve))
    await runWindowCloseGuards()
    assert.equal(writes[1].name, 'task-history')
    assert.equal(writes[1].data.tasks.length, 2)
    assert.equal(writes[1].data.tasks[0].progressCurrent, 2)
    assert.equal(writes[1].data.tasks[1].logs.at(-1).message, 'Waiting')
  } finally {
    failed.resolve()
    t.mock.timers.reset()
  }
})

test('slow history writes coalesce pending snapshots and close waits for the latest state', async t => {
  const { task } = await resumeRestoredQueue(queuedBatch('slow', 1, 'model'))
  const writes = []
  let release
  const blocked = new Promise(resolve => { release = resolve })
  window.__TAURI_INTERNALS__.invoke = async (command, args) => {
    if (command === 'save_app_store' && args.name.startsWith('task-history')) {
      writes.push(args.data)
      if (writes.length === 1) await blocked
    }
  }
  await waitForSave()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    for (const done of [1, 2, 3]) {
      task.handleWorkerEvent({ taskId: 'slow-0', type: 'task_progress', payload: { stage: 'separating', done, total: 4 } })
      t.mock.timers.tick(5500)
      await new Promise(resolve => setImmediate(resolve))
    }
    const closing = runWindowCloseGuards()
    release()
    await closing
    assert.deepEqual(writes.map(snapshot => snapshot.tasks[0].progressCurrent), [undefined, 3])
  } finally {
    release()
    t.mock.timers.reset()
  }
})

for (const type of ['task_done', 'error', 'task_cancelled']) {
  test(`intermediate ${type} skips unrelated history with notifications enabled`, async () => {
    const { task, calls } = await resumeRestoredQueue(queuedBatch('active', 1, 'model'))
    settings.taskSystemNotifications = true
    settings.appPaths = { systemNotificationSupported: true }
    let reads = 0
    const history = Array.from({ length: 100 }, (_, index) => ({
      ...task.tasks[0], id: `other-${index}`,
      get jobId() { reads++; return `other-${index}` },
      get status() { reads++; return 'done' },
    }))
    task.tasks.unshift(...history)
    // Adding history changes membership once. Finishing a file must reuse that index.
    task.getJobById('active')
    reads = 0
    task.handleWorkerEvent({ type, taskId: 'active-0', payload: { message: 'Finished' } })
    assert.equal(reads, 0)
    assert.equal(calls.length, 1)
    assert.equal(task.getTaskById('active-1').status, 'preparing')
  })
}

test('only the last batch completion releases its slot for the next queued job', async () => {
  const { task, calls } = await resumeRestoredQueue([
    ...queuedBatch('first', 1, 'model'), ...queuedBatch('next', 1, 'model', 10),
  ])
  const complete = taskId => task.handleWorkerEvent({ taskId, type: 'task_done', payload: {} })
  complete('first-0')
  assert.deepEqual(calls.map(call => call.taskId), ['first-0'])
  complete('first-1')
  assert.deepEqual(calls.map(call => call.taskId), ['first-0', 'next-0'])
  assert.deepEqual(calls[1].tasks.map(item => item.taskId), ['next-0', 'next-1'])
})

test('cancel all drains the queued batches before freeing a worker slot', async () => {
  const { task, calls } = await resumeRestoredQueue([
    ...queuedBatch('active', 1, 'model'), ...queuedBatch('waiting', 1, 'model', 10),
  ])
  const invoke = window.__TAURI_INTERNALS__.invoke
  const cancellations = []
  window.__TAURI_INTERNALS__.invoke = async (command, args) => {
    if (command !== 'cancel_task') return invoke(command, args)
    cancellations.push(args.taskId)
    return true
  }
  assert.deepEqual(await task.cancelAllTasks(), { total: 4, cancelled: 4 })
  assert.deepEqual(calls.map(call => call.taskId), ['active-0'])
  assert.deepEqual(cancellations, ['active-0', 'active-1'])
  assert.ok(task.tasks.every(item => item.status === 'cancelled'))
  assert.ok(task.tasks.filter(item => item.jobId === 'waiting').every(item => !item.startedAt))
})

test('cancel all settles the entire metadata wait before yielding to node loading', async () => {
  const snapshots = queuedWorkflowSnapshots(2, [0, 0], true)
  for (const item of snapshots) item.runConfig.workflowDefinition = { nodes: [{ id: 1, type: 'plugin_file_writer' }], links: [] }
  storage({ 'task-history': { tasks: snapshots } })
  const task = await newStore()
  const calls = []
  let resolveMetadata
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' } },
    async invoke(command) {
      if (command === 'list_nodes') return new Promise(resolve => { resolveMetadata = resolve })
      calls.push(command)
      return true
    },
  }
  task.scheduleQueue()
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(task.tasks.every(item => item.status === 'preparing'))
  const pending = task.cancelAllTasks()
  const statuses = task.tasks.map(item => item.status)
  resolveMetadata({ nodes: [{ type: 'plugin_file_writer', registered: true, savesOutput: true }] })
  await pending
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(statuses, ['cancelled', 'cancelled'])
  assert.ok(!calls.includes('cancel_task') && !calls.includes('start_workflow_inference'))
})

test('cancel all preserves a refused worker cancellation and does not dispatch queued work', async () => {
  const { task, calls } = await resumeRestoredQueue([
    ...queuedBatch('active', 1, 'model'), ...queuedBatch('waiting', 1, 'model', 10),
  ])
  const invoke = window.__TAURI_INTERNALS__.invoke
  window.__TAURI_INTERNALS__.invoke = (command, args) =>
    command === 'cancel_task' ? Promise.resolve(args.taskId !== 'active-0') : invoke(command, args)
  assert.deepEqual(await task.cancelAllTasks(), { total: 4, cancelled: 3 })
  assert.deepEqual(task.runningTasks.map(item => item.id), ['active-0'])
  assert.deepEqual(calls.map(call => call.taskId), ['active-0'])
})

test('individual cancellation still fills the released worker slot', async () => {
  const { task, calls } = await resumeRestoredQueue([
    ...queuedBatch('active', 1, 'model'), ...queuedBatch('waiting', 1, 'model', 10),
  ])
  await task.cancelTask('active-0')
  assert.equal(calls.length, 1)
  await task.cancelTask('active-1')
  assert.deepEqual(calls.map(call => call.taskId), ['active-0', 'waiting-0'])
})

test('closing waits for a queued deletion to roll back before saving cancelled work', async () => {
  const saved = queuedBatch('saved', 1, 'model').map(item => ({ ...item, status: 'done', files: ['vocals.wav'] }))
  const { task } = await resumeRestoredQueue([...saved, ...queuedBatch('running', 1, 'model', 10)])
  const writes = []
  const initial = Promise.withResolvers()
  const deletion = Promise.withResolvers()
  window.__TAURI_INTERNALS__.invoke = async (command, args) => {
    if (command !== 'save_app_store' || args.name !== 'task-history') return true
    writes.push(args.data)
    if (writes.length === 1) return initial.promise
    if (writes.length === 2) return deletion.promise
  }
  await waitForSave()
  const removed = assert.rejects(task.removeResults(['saved-0']), /Disk full/)
  initial.resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(writes[1].tasks.length, 2)
  await task.cancelAllTasks()
  const closing = runWindowCloseGuards()
  await new Promise(resolve => setImmediate(resolve))
  deletion.reject(new Error('Disk full'))
  await Promise.all([removed, closing])
  assert.deepEqual(writes.at(-1).tasks.map(item => [item.id, item.status]), [
    ['saved-0', 'done'], ['saved-1', 'done'], ['running-0', 'cancelled'], ['running-1', 'cancelled'],
  ])
})

test('closing joins a pending write of the same history without submitting it twice', async () => {
  const { task } = await resumeRestoredQueue(queuedBatch('active', 1, 'model'))
  let release
  let writes = 0
  const blocked = new Promise(resolve => { release = resolve })
  window.__TAURI_INTERNALS__.invoke = async (command, args) => {
    if (command === 'save_app_store' && args.name === 'task-history') {
      writes++
      await blocked
    }
    return true
  }
  await task.cancelAllTasks()
  await waitForSave()
  let closed = false
  const closing = runWindowCloseGuards().then(() => { closed = true })
  await new Promise(resolve => setImmediate(resolve))
  const stillWaiting = !closed
  release()
  await closing
  assert.ok(stillWaiting)
  assert.equal(writes, 1)
})

test('closing waits for the last cancellation snapshot behind a pending save', async () => {
  const { task } = await resumeRestoredQueue(queuedBatch('active', 1, 'model'))
  const writes = []
  let release
  const blocked = new Promise(resolve => { release = resolve })
  window.__TAURI_INTERNALS__.invoke = async (command, args) => {
    if (command === 'save_app_store' && args.name === 'task-history') {
      writes.push(args.data)
      if (writes.length === 1) await blocked
    }
    return true
  }
  await waitForSave()
  assert.equal(writes.length, 1)
  const unregister = registerWindowCloseGuard(async () => { await task.cancelAllTasks() }, 0)
  let closed = false
  const closing = runWindowCloseGuards().then(() => { closed = true })
  await new Promise(resolve => setImmediate(resolve))
  const closedBeforeWrite = closed
  unregister()
  release()
  await closing
  assert.equal(closedBeforeWrite, false)
  assert.deepEqual(writes.map(snapshot => snapshot.tasks.map(item => item.status)),
    [['preparing', 'preparing'], ['cancelled', 'cancelled']])
  await runWindowCloseGuards()
  assert.equal(writes.length, 2)
  storage({ 'task-history': writes[1] })
  const restored = await newStore()
  assert.equal(restored.runningTasks.length, 0)
  assert.ok(restored.tasks.every(item => item.status === 'cancelled'))
})

test('closing can retry a failed task history save or keep working after cancelling close', async () => {
  const { task } = await resumeRestoredQueue(queuedBatch('active', 1, 'model'))
  let attempts = 0
  window.__TAURI_INTERNALS__.invoke = async (command, args) => {
    if (command === 'save_app_store' && args.name === 'task-history' && ++attempts < 3) throw new Error('Disk full')
    return true
  }
  await task.cancelAllTasks()
  await assert.rejects(runWindowCloseGuards(async () => 'cancel'), /Disk full/)
  await runWindowCloseGuards(async () => 'retry')
  assert.equal(attempts, 3)
  await runWindowCloseGuards()
  assert.equal(attempts, 3)
})

test('discarding a failed history save requires an explicit choice', async () => {
  const { task } = await resumeRestoredQueue(queuedBatch('active', 1, 'model'))
  window.__TAURI_INTERNALS__.invoke = async (command, args) => {
    if (command === 'save_app_store' && args.name === 'task-history') throw new Error('Disk full')
    return true
  }
  await task.cancelAllTasks()
  const prompts = []
  await runWindowCloseGuards(async error => { prompts.push(error.message); return 'discard' })
  assert.deepEqual(prompts, ['Disk full'])
})

test('a secondary window does not flush task history during close', async () => {
  const writes = []
  globalThis.window = { __TAURI_INTERNALS__: {
    metadata: { currentWindow: { label: 'editor' } },
    async invoke(command, args) {
      if (command === 'load_app_store' && args.name === 'task-history') return { tasks: queuedBatch('waiting', 1, 'model') }
      if (command === 'save_app_store') writes.push(args.name)
      return null
    },
  } }
  const task = await newStore()
  await task.cancelAllTasks()
  await runWindowCloseGuards()
  await waitForSave()
  assert.ok(!writes.includes('task-history'))
})

test('task notifications distinguish outcomes and mention only counts that occurred', t => {
  const outcomes = [
    [{ done: 3, failed: 0, cancelled: 0 }, '分离任务已完成', '已成功处理 3 项。'],
    [{ done: 2, failed: 1, cancelled: 0 }, '分离任务部分失败', '成功 2 项，失败 1 项。可在任务队列查看原因。'],
    [{ done: 0, failed: 3, cancelled: 0 }, '分离任务失败', '3 项处理失败。可在任务队列查看原因。'],
    [{ done: 2, failed: 0, cancelled: 1 }, '分离任务已结束', '成功 2 项，已取消 1 项。'],
    [{ done: 0, failed: 1, cancelled: 1 }, '分离任务失败', '失败 1 项，已取消 1 项。可在任务队列查看原因。'],
  ]
  for (const [counts, title, body] of outcomes) {
    assert.deepEqual(describeTaskReminder('model', counts), { title, body })
  }
  t.after(() => { i18n.global.locale.value = 'zh-CN' })
  i18n.global.locale.value = 'en'
  assert.deepEqual(describeTaskReminder('workflow', { done: 1, failed: 0, cancelled: 0 }), {
    title: 'Workflow completed', body: '1 item processed successfully.',
  })
})

test('system task notifications fire once per batch when enabled and supported', async () => {
  const { task } = await resumeRestoredQueue([
    ...queuedBatch('workflow', 1), ...queuedBatch('model', 1, 'model', 10),
    ...queuedBatch('cancelled', 1, 'model', 20),
    ...queuedBatch('disabled', 1, 'model', 30),
  ], 2)
  settings.taskSystemNotifications = true
  settings.appPaths = { systemNotificationSupported: true }
  const notifications = []
  const invoke = window.__TAURI_INTERNALS__.invoke
  window.__TAURI_INTERNALS__.invoke = (command, args) => {
    if (command === 'show_task_notification') notifications.push(args)
    return invoke(command, args)
  }
  const finish = taskId => task.handleWorkerEvent({ type: 'task_done', taskId, payload: { files: [], outputs: [] } })
  finish('workflow-0')
  assert.equal(notifications.length, 0)
  task.handleWorkerEvent({ type: 'error', taskId: 'workflow-1', payload: { message: 'Failed' } })
  finish('workflow-1')
  assert.deepEqual(notifications, [{ title: '工作流任务部分失败', body: '成功 1 项，失败 1 项。可在任务队列查看原因。' }])

  for (const taskId of ['cancelled-0', 'cancelled-1']) {
    task.handleWorkerEvent({ type: 'task_cancelled', taskId, payload: {} })
  }
  assert.equal(notifications.length, 1)

  settings.appPaths.systemNotificationSupported = false
  finish('model-0')
  finish('model-1')
  assert.equal(notifications.length, 1)

  settings.appPaths.systemNotificationSupported = true
  settings.taskSystemNotifications = false
  finish('disabled-0')
  finish('disabled-1')
  assert.equal(notifications.length, 1)
})

for (const mode of ['workflow', 'model']) {
  test(`a rejected batch cannot resubmit the following ${mode} batch during concurrent scheduling`, async () => {
    const { task, calls } = await resumeRestoredQueue([
      ...queuedBatch('invalid', 2), ...queuedBatch('valid', 1, mode, 10),
    ], 2)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].command, mode === 'workflow' ? 'start_workflow_inference' : 'start_separation')
    assert.equal(calls[0].taskId, 'valid-0')
    assert.ok(task.tasks.filter(item => item.jobId === 'invalid').every(item => item.status === 'failed'))
    assert.ok(task.tasks.filter(item => item.jobId === 'valid').every(item => item.status === 'preparing' && !item.error))
  })
}

test('rejected batches free Worker slots without duplicate starts or starving later jobs', async () => {
  const invalid = Array.from({ length: 25 }, (_, index) => queuedBatch(`invalid-${index}`, 2, 'workflow', index * 2 + 1)).flat()
  const { task, calls } = await resumeRestoredQueue([
    ...invalid, ...queuedBatch('first', 1, 'workflow', 100),
    ...queuedBatch('second', 1, 'model', 110), ...queuedBatch('third', 1, 'workflow', 120),
  ], 2)
  assert.deepEqual(calls.map(call => call.taskId), ['first-0', 'second-0'])
  assert.ok(task.tasks.filter(item => item.jobId.startsWith('invalid-')).every(item => item.status === 'failed'))
  assert.ok(task.tasks.filter(item => item.jobId === 'third').every(item => item.status === 'queued'))
  task.scheduleQueue()
  assert.equal(calls.length, 2)
  for (const id of ['first-0', 'first-1']) {
    task.handleWorkerEvent({ type: 'task_done', taskId: id, payload: { outputDir: 'D:/Outputs', files: [], outputs: [] } })
  }
  assert.deepEqual(calls.map(call => call.taskId), ['first-0', 'second-0', 'third-0'])
  assert.ok(task.tasks.filter(item => item.jobId === 'third').every(item => item.status === 'preparing'))
})

for (const platform of ['linux', 'darwin']) {
  test(`${platform} output selection preserves significant trailing spaces in native directories`, async () => {
    storage()
    const task = await newStore(platform)
    settings.outputDir = '/tmp/default '
    assert.equal(task.separateOutputDir, '/tmp/default ')
    task.separateTemporaryOutputDir = '/tmp/selected '
    assert.equal(task.separateOutputDir, '/tmp/selected ')
    const run = await task.startWorkflowInference(workflow, { outputDir: '/tmp/chosen ', outputLayout: 'flat' })
    assert.equal(run.tasks[0].output, '/tmp/chosen ')
    assert.equal(run.tasks[0].jobOutput, '/tmp/chosen ')
    const bindings = { inputs: { input: { files: ['/audio/song.wav'] } }, outputs: {},
      outputDirectory: '/tmp/workbench ', primaryInput: 'input', outputLayout: 'folders' }
    const prepared = (await task.startWorkbenchInference({ ...workflow, updatedAt: 1 }, bindings)).tasks[0]
    assert.equal(prepared.output, '/tmp/workbench /song')
    assert.equal(prepared.runConfig.workbench.outputs['save:split:vocals'], '/tmp/workbench /song')
  })

  test(`simple workbench ${platform} folders preserve native backslashes through submission and retry`, async () => {
    storage()
    const task = await newStore(platform)
    settings.outputDir = '/tmp/default'
    const root = '/tmp/results\\'
    const bindings = { inputs: { input: { files: ['/audio/AC\\DC.wav'] } }, outputs: {},
      outputDirectory: root, primaryInput: 'input', outputLayout: 'folders' }
    const original = (await task.startWorkbenchInference({ ...workflow, updatedAt: 1 }, bindings)).tasks[0]
    const directory = `${root}/AC\\DC`
    assert.equal(original.output, directory)
    assert.equal(original.runConfig.workbench.outputs['save:split:vocals'], directory)
    original.status = 'failed'
    settings.outputDir = '/tmp/changed'
    const retried = await task.retryTask(original.id)
    assert.equal(retried.output, directory)
    assert.deepEqual(retried.runConfig.workbench.outputs, original.runConfig.workbench.outputs)
  })

  test(`legacy ${platform} files-only responses preserve native paths and filenames`, async () => {
    const values = storage()
    const task = await newStore(platform)
    task.clearInputFiles()
    task.addInputFiles(['/audio/song.mix.wav'])
    const root = '/tmp/results\\'
    const original = (await task.startWorkflowInference(workflow, { outputDir: root, outputLayout: 'folders' })).tasks[0]
    original.outputPrefix = undefined
    task.handleWorkerEvent({ type: 'task_done', taskId: original.id,
      payload: { outputDir: root, outputRoot: root, files: ['vocals.wav', 'parts/voice.flac', 'tail.wav ', 'AC\\DC.wav', 'song.mix_vocals.wav', '../input.wav'], outputs: [] } })
    const expected = [`${root}/vocals.wav`, `${root}/parts/voice.flac`, `${root}/tail.wav `, `${root}/AC\\DC.wav`, `${root}/song.mix_vocals.wav`]
    assert.deepEqual(original.outputs.map(output => output.path), expected)
    assert.equal(original.outputs.at(-1).stem, 'vocals')
    assert.deepEqual(task.resultTrashTargets(original), expected)
    await waitForSave()
    const restored = (await newStore(platform)).getTaskById(original.id)
    assert.deepEqual(restored.outputs.map(output => output.path), expected)
    const data = JSON.parse(values.get('pymss-studio:task-history'))
    data.tasks.find(item => item.id === original.id).outputs = []
    globalThis.localStorage.setItem('pymss-studio:task-history', JSON.stringify(data))
    const legacyRestored = (await newStore(platform)).getTaskById(original.id)
    assert.deepEqual(legacyRestored.outputs.map(output => output.path), expected)
  })
}

test('separation page and workbench freeze the same per-step values and replay them after the global setting changes', async () => {
  storage()
  const task = await newStore()
  const model = useModelStore()
  await model.setModelInferenceOverrides('model-a', { batch_size: 4 })
  const definition = {
    version: 1,
    steps: [
      { ...workflow.definition.steps[0], id: 'A' },
      { ...workflow.definition.steps[0], id: 'B', inference_params: { batch_size: 1, enable_tta: false } },
    ],
  }
  const entry = { ...workflow, definition }
  const bindings = { inputs: { input: { files: ['D:/Audio/song.wav'] } }, outputs: {},
    primaryInput: 'input', outputLayout: 'flat', outputDirectory: 'E:/Output' }
  const submitBoth = async () => [
    (await task.startWorkflowInference(entry)).tasks[0],
    (await task.startWorkbenchInference(entry, bindings)).tasks[0],
  ]
  for (const item of await submitBoth()) {
    assert.equal(item.runConfig.workflowParameters.nodes.A.parameters.batch_size, 4)
    assert.equal(item.runConfig.workflowParameters.nodes.B.parameters.batch_size, 1)
  }
  await task.applyParameterSettings('custom', { batchSize: 2 }, true)
  const submitted = await submitBoth()
  for (const item of submitted) {
    const { A, B } = item.runConfig.workflowParameters.nodes
    assert.equal(A.parameters.batch_size, 2)
    assert.equal(A.sources.batch_size, 'custom')
    assert.equal(A.useTta, true)
    assert.equal(B.parameters.batch_size, 1)
    assert.equal(B.sources.batch_size, 'node')
    assert.equal(B.useTta, false)
  }
  await task.applyParameterSettings('custom', { batchSize: 3 }, undefined)
  for (const item of submitted) {
    item.status = 'failed'
    assert.deepEqual((await task.retryTask(item.id)).runConfig.workflowParameters, item.runConfig.workflowParameters)
    assert.equal(item.runConfig.workflowParameters.nodes.A.parameters.batch_size, 2)
  }
  assert.equal(definition.steps[0].inference_params, undefined)
})

test('workflow submission loads a missing catalog config once before applying global custom parameters', async () => {
  storage()
  const task = await newStore()
  const model = useModelStore()
  const resolution = model.selectedInfo.inferenceParamMeta.resolution
  model.models = [{ ...model.models[0], configPath: 'D:/Models/model-a.yaml', inferenceParamMeta: undefined }]
  const lookups = []
  model.getWorkflowParameterMetadata = async (target, directory, fetchMissingConfig) => {
    lookups.push([target.model, Boolean(fetchMissingConfig)])
    return { resolution: fetchMissingConfig ? resolution : undefined, missingCatalogConfig: !fetchMissingConfig }
  }
  await task.applyParameterSettings('custom', { normalize: true })
  const input = workflow.definition.steps[0]
  const entry = { ...workflow, definition: {
    version: 1, steps: [{ ...input, id: ' A ' }, { ...input, id: 'B', inference_params: { normalize: false } }, { ...input, id: 'C' }],
  } }
  const bindings = { inputs: { input: { files: ['D:/Audio/song.wav'] } }, outputs: {},
    primaryInput: 'input', outputLayout: 'flat', outputDirectory: 'E:/Output' }
  const direct = await task.startWorkflowInference(entry)
  const workbench = await task.startWorkbenchInference(entry, bindings)
  assert.deepEqual(lookups, [['model-a', false], ['model-a', true], ['model-a', false], ['model-a', true]])
  for (const result of [direct, workbench]) {
    const { A, B, C } = result.tasks[0].runConfig.workflowParameters.nodes
    assert.equal(A.parameters.normalize, true)
    assert.equal(A.sources.normalize, 'custom')
    assert.equal(B.parameters.normalize, false)
    assert.equal(C.parameters.normalize, true)
    assert.equal(A.fingerprint, resolution.fingerprint)
  }
  assert.equal(entry.definition.steps[0].id, ' A ')
})

test('VR catalog configuration is fetched even when runtime fallback metadata is available', async () => {
  storage()
  const task = await newStore()
  const model = useModelStore()
  const configPath = 'D:/Models/vr.yaml'
  const defaults = { batch_size: 2, normalize: false }
  const resolution = {
    version: 1, fingerprint: 'vr-fallback', defaults, overlap: { kind: 'unknown' },
    capabilities: { batch_size: { kind: 'free' }, normalize: { kind: 'free' } },
  }
  const entry = {
    name: 'vr-model', modelType: 'vr', source: 'catalog', configPath, missingPaths: [configPath],
    inferenceParamMeta: { resolution },
  }
  const calls = []
  model.models = [entry]
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
    async invoke(command, { payload } = {}) {
      if (command !== 'get_model_info') return { started: true }
      calls.push([payload.model, Boolean(payload.fetchMissingConfig)])
      return payload.fetchMissingConfig
        ? { ...entry, missingPaths: [], inferenceParamMeta: { resolution: {
          ...resolution, fingerprint: 'vr-config', defaults: { ...defaults, batch_size: 3 },
        } } }
        : entry
    },
  }
  const result = await task.startWorkflowInference({ ...workflow, definition: {
    version: 1, steps: [{ ...workflow.definition.steps[0], model: entry.name, model_type: 'vr' }],
  } })
  const snapshot = result.tasks[0].runConfig.workflowParameters.nodes.split
  assert.deepEqual(calls, [['vr-model', false], ['vr-model', true]])
  assert.equal(snapshot.parameters.batch_size, 3)
  assert.equal(snapshot.fingerprint, 'vr-config')
})

test('workflow metadata reads distinguish a snapshotted default directory from the current setting', async () => {
  storage()
  await newStore()
  const model = useModelStore()
  const entry = model.models[0]
  const dirs = []
  settings.modelDir = 'D:/NewModels'
  window.__TAURI_INTERNALS__ = {
    async invoke(command, { payload }) {
      assert.equal(command, 'get_model_info')
      dirs.push(payload.modelDir)
      return entry
    },
  }

  await model.getWorkflowParameterMetadata({ model: entry.name }, null)
  await model.getWorkflowParameterMetadata({ model: entry.name })
  assert.deepEqual(dirs, [null, 'D:/NewModels'])
})

test('Comfy-MSS export resolves only overridden nodes and never downloads model metadata', async () => {
  storage()
  const task = await newStore()
  const model = useModelStore()
  const original = model.selectedInfo.inferenceParamMeta.resolution
  const resolution = { ...original, defaults: { ...original.defaults, overlap_size: 0 } }
  model.modelInferenceOverrides['model-a'] = { batch_size: 5 }
  await task.applyParameterSettings('custom', { batchSize: 6 }, true)
  const calls = []
  let missingCatalogConfig = true
  model.getWorkflowParameterMetadata = async (target, directory, download) => {
    calls.push([target.id, directory, download])
    return { resolution, missingCatalogConfig }
  }
  const nodes = [1, 2].map(id => ({
    id, type: 'pymss_mss_separate', widgets_values: ['model-a'],
    properties: id === 2 ? { studioInferenceOverrides: { normalize: true } } : {},
  }))
  const definition = { nodes, links: [] }
  await assert.rejects(task.prepareComfyExportParameters(definition), /comfyExportMissingConfig/)
  missingCatalogConfig = false
  const plan = await task.prepareComfyExportParameters(definition)
  assert.deepEqual(calls, [['2', null, undefined], ['2', null, undefined]])
  assert.deepEqual(Object.keys(plan.nodes), ['2'])
  assert.equal(plan.nodes['2'].parameters.batch_size, resolution.defaults.batch_size)
  assert.equal(plan.nodes['2'].modelDefaultOverlap, 0)
  assert.equal(plan.nodes['2'].parameters.normalize, true)
  assert.equal(plan.nodes['2'].useTta, false)
})

test('Comfy-MSS export uses a batch placeholder only for explicitly unsupported models', async () => {
  storage()
  const task = await newStore()
  const model = useModelStore()
  const { buildComfyWorkflowExport } = await vite.ssrLoadModule('/src/workflows/comfyExport.ts')
  const definition = { nodes: [
    { id: 1, type: 'pymss_mss_params', widgets_values: ['', 'Default', 'Default', false, true, false] },
    { id: 2, type: 'mss_separate', widgets_values: ['model-a'], inputs: [{ name: 'params', link: 3 }] },
  ], links: [[3, 1, 0, 2, 1, 'PYMSS_MSS_PARAMS']] }
  const resolution = { defaults: { normalize: false }, capabilities: { batch_size: { kind: 'unsupported' } }, overlap: { kind: 'unknown' } }
  model.getWorkflowParameterMetadata = async () => ({ resolution })
  const exported = buildComfyWorkflowExport(definition, await task.prepareComfyExportParameters(definition))
  assert.deepEqual(exported.nodes[0].widgets_values, [1, 'Default', 'Default', false, true, false])
  assert.equal(definition.nodes[0].widgets_values[0], '')
  for (const metadata of [{}, { resolution: { ...resolution, capabilities: {} } }]) {
    model.getWorkflowParameterMetadata = async () => metadata
    const plan = await task.prepareComfyExportParameters(definition)
    assert.throws(() => buildComfyWorkflowExport(definition, plan), /batch_size/)
  }
})

test('Comfy-MSS export resolves linked inherited batches using only model defaults', async () => {
  storage()
  const task = await newStore()
  const model = useModelStore()
  const original = model.selectedInfo.inferenceParamMeta.resolution
  model.modelInferenceOverrides['model-a'] = { batch_size: 6 }
  await task.applyParameterSettings('custom', { batchSize: 5 }, true)
  model.getWorkflowParameterMetadata = async () => ({
    resolution: { ...original, defaults: { ...original.defaults, batch_size: 3 } },
  })
  const definition = { nodes: [
    { id: 1, type: 'pymss_mss_params', widgets_values: ['Default'] },
    { id: 2, type: 'mss_separate', widgets_values: ['model-a'], inputs: [{ name: 'params', link: 3 }] },
  ], links: [[3, 1, 0, 2, 1, 'PYMSS_MSS_PARAMS']] }
  const plan = await task.prepareComfyExportParameters(definition)
  assert.equal(plan.nodes['2'].parameters.batch_size, 3)
  definition.nodes[0].widgets_values[0] = 1
  assert.equal(await task.prepareComfyExportParameters(definition), undefined)
})

test('reads and downloads for one model update metadata in order across sources', async () => {
  storage()
  await newStore()
  const model = useModelStore()
  const original = JSON.parse(JSON.stringify(model.selectedInfo))
  const configPath = 'D:/Models/model-a.yaml'
  const installed = { ...original, configPath, missingPaths: [], inferenceParamMeta: {
    resolution: { ...original.inferenceParamMeta.resolution, fingerprint: 'downloaded-config' },
  } }
  const calls = []
  let finishDownload
  window.__TAURI_INTERNALS__ = {
    async invoke(command, { payload }) {
      assert.equal(command, 'get_model_info')
      calls.push([Boolean(payload.fetchMissingConfig), payload.source])
      if (payload.fetchMissingConfig) return new Promise(resolve => { finishDownload = resolve })
      return installed
    },
  }
  const download = model.getWorkflowParameterMetadata({ model: original.name, downloadSource: 'huggingface' }, null, true)
  const read = model.getWorkflowParameterMetadata({ model: original.name, downloadSource: 'modelscope' }, null)
  assert.deepEqual(calls, [[true, 'huggingface']])
  finishDownload(installed)
  const [downloaded, observed] = await Promise.all([download, read])
  assert.deepEqual(calls, [[true, 'huggingface'], [false, undefined]])
  assert.equal(observed.resolution.fingerprint, downloaded.resolution.fingerprint)
  assert.equal(model.selectedInfo.inferenceParamMeta.resolution.fingerprint, 'downloaded-config')
})

test('a catalog refresh cannot restore stale metadata after a concurrent config download', async () => {
  storage()
  await newStore()
  const model = useModelStore()
  const original = JSON.parse(JSON.stringify(model.selectedInfo))
  const configPath = 'D:/Models/model-a.yaml'
  const installed = { ...original, configPath, missingPaths: [], inferenceParamMeta: {
    resolution: { ...original.inferenceParamMeta.resolution, fingerprint: 'downloaded-config' },
  } }
  let finishList
  window.__TAURI_INTERNALS__ = {
    async invoke(command) {
      if (command === 'list_models') return new Promise(resolve => { finishList = resolve })
      assert.equal(command, 'get_model_info')
      return installed
    },
  }
  const refresh = model.loadModels()
  await model.getWorkflowParameterMetadata({ model: original.name }, null, true)
  finishList({ models: [{ ...original, configPath, missingPaths: [configPath] }], categories: [], categoriesCn: {}, modelDir: null })
  await refresh
  assert.equal(model.models[0].inferenceParamMeta.resolution.fingerprint, 'downloaded-config')
  assert.equal(model.selectedInfo.inferenceParamMeta.resolution.fingerprint, 'downloaded-config')
  assert.deepEqual(model.selectedInfo.missingPaths, [])
})

test('a runtime change refreshes config sync support even when the model directory stays the same', async () => {
  storage()
  await newStore()
  const model = useModelStore()
  settings.modelDir = 'D:/Models'
  let supported = false
  window.__TAURI_INTERNALS__ = { async invoke(command) {
    if (command === 'get_model_storage_summary') {
      return { modelDir: settings.modelDir, configSyncSupported: supported }
    }
    if (command === 'save_app_store') return {}
    assert.equal(command, 'list_models')
    return { models: [], categories: [], categoriesCn: {}, modelDir: settings.modelDir }
  } }
  assert.equal((await model.loadModelStorageSummary()).configSyncSupported, false)
  supported = true
  await model.loadModels()
  assert.equal((await model.loadModelStorageSummary()).configSyncSupported, true)
  supported = false
  await model.loadModels()
  assert.equal((await model.loadModelStorageSummary()).configSyncSupported, false)
})

test('sync replaces cached batch defaults without overwriting model library preferences', async () => {
  storage()
  await newStore()
  const model = useModelStore()
  const original = model.selectedInfo.inferenceParamMeta.resolution
  let batch = 4
  window.__TAURI_INTERNALS__ = { async invoke(command) {
    if (command === 'sync_catalog_configs') {
      batch = 1
      return { updated: 2, failed: 0, custom: 0 }
    }
    if (command === 'get_model_storage_summary' || command === 'save_app_store') return {}
    assert.equal(command, 'list_models')
    const resolution = { ...original, defaults: { ...original.defaults, batch_size: batch }, fingerprint: 'batch-' + batch }
    return { categories: [], categoriesCn: {}, modelDir: 'D:/Models', models: ['model-a', 'model-b'].map(name => ({
      name, downloaded: true, supported: true, defaultInferenceParamsSource: 'config',
      inferenceParamMeta: { resolution }, defaultInferenceParams: resolution.defaults,
    })) }
  } }
  model.modelInferenceOverrides['model-b'] = { batch_size: 6 }
  await model.loadModels()
  assert.equal(model.getModelBaseInferenceDefaults('model-a').batch_size, 4)
  await model.syncCatalogConfigs()
  assert.deepEqual(model.models.map(item => model.getModelBaseInferenceDefaults(item.name).batch_size), [1, 1])
  assert.deepEqual(model.models.map(item => item.defaultInferenceParams.batch_size), [1, 6])
  assert.equal(model.selectedInfo.inferenceParamMeta.resolution.defaults.batch_size, 1)
})

test('a catalog refresh keeps a completed model download when only the weights were missing', async () => {
  storage()
  await newStore()
  const model = useModelStore()
  const original = JSON.parse(JSON.stringify(model.selectedInfo))
  const modelPath = 'D:/Models/model-a.ckpt'
  const configPath = 'D:/Models/model-a.yaml'
  const beforeDownload = { ...original, modelPath, configPath, downloaded: false, missingPaths: [modelPath] }
  const installed = { ...beforeDownload, downloaded: true, missingPaths: [], inferenceParamMeta: {
    resolution: { ...original.inferenceParamMeta.resolution, fingerprint: 'downloaded-weights' },
  } }
  let finishList
  window.__TAURI_INTERNALS__ = {
    async invoke(command) {
      assert.equal(command, 'list_models')
      return new Promise(resolve => { finishList = resolve })
    },
  }
  const refresh = model.loadModels()
  model.handleWorkerEvent({ type: 'download_done', taskId: 'download_model-a', payload: {
    model: original.name, modelInfo: installed, downloaded: [modelPath], skipped: [configPath],
  } })
  assert.equal(model.selectedInfo.downloaded, true)
  finishList({ models: [beforeDownload], categories: [], categoriesCn: {}, modelDir: 'D:/Models' })
  await refresh
  assert.equal(model.models[0].downloaded, true)
  assert.equal(model.selectedInfo.inferenceParamMeta.resolution.fingerprint, 'downloaded-weights')
  assert.deepEqual(model.selectedInfo.missingPaths, [])
})

for (const fetchMissingConfig of [false, true]) {
  test(`a late metadata query cannot roll back a completed download (fetch config: ${fetchMissingConfig})`, async () => {
    storage()
    await newStore()
    const model = useModelStore()
    const original = JSON.parse(JSON.stringify(model.selectedInfo))
    const modelPath = 'D:/Models/model-a.ckpt'
    const configPath = 'D:/Models/model-a.yaml'
    const beforeDownload = { ...original, modelPath, configPath, downloaded: false, missingPaths: [modelPath] }
    const installed = { ...beforeDownload, downloaded: true, missingPaths: [], inferenceParamMeta: {
      resolution: { ...original.inferenceParamMeta.resolution, fingerprint: 'installed-weights' },
    } }
    let finishList, finishMetadata
    window.__TAURI_INTERNALS__ = {
      async invoke(command) {
        if (command === 'list_models') return new Promise(resolve => { finishList = resolve })
        assert.equal(command, 'get_model_info')
        return new Promise(resolve => { finishMetadata = resolve })
      },
    }
    const refresh = model.loadModels()
    const query = model.getWorkflowParameterMetadata({ model: original.name }, null, fetchMissingConfig)
    model.handleWorkerEvent({ type: 'download_done', taskId: 'download_model-a', payload: {
      model: original.name, modelInfo: installed, downloaded: [modelPath], skipped: [configPath],
    } })
    finishMetadata(beforeDownload)
    assert.equal((await query).resolution.fingerprint, 'installed-weights')
    assert.equal(model.selectedInfo.downloaded, true)
    finishList({ models: [installed], categories: [], categoriesCn: {}, modelDir: 'D:/Models' })
    await refresh
    assert.equal(model.models[0].downloaded, true)
    assert.equal(model.selectedInfo.inferenceParamMeta.resolution.fingerprint, 'installed-weights')
  })
}

test('YAML model names with a category prefix are normalized for submission metadata', async () => {
  storage()
  const task = await newStore()
  const entry = JSON.parse(JSON.stringify(useModelStore().selectedInfo))
  const requests = []
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
    async invoke(command, { payload } = {}) {
      if (command !== 'get_model_info') return { started: true }
      requests.push(payload.model)
      assert.equal(payload.model, entry.name)
      return entry
    },
  }
  const displayName = '  [vocals] ' + entry.name + '  '
  const definition = { version: 1, steps: [{ ...workflow.definition.steps[0], model: displayName }] }
  const result = await task.startWorkflowInference({ ...workflow, definition })
  assert.deepEqual(requests, [entry.name])
  assert.equal(result.tasks[0].runConfig.workflowParameters.nodes.split.model, entry.name)
  assert.equal(result.tasks[0].runConfig.workflowDefinition.steps[0].model, displayName)
})

test('advanced workflow preflight looks up the complete registered name of a custom model', async () => {
  storage()
  const task = await newStore()
  const model = useModelStore()
  const name = '[My]-vocals'
  const entry = { ...model.selectedInfo, name, modelPath: 'D:/Models/vocals.ckpt', source: 'user' }
  model.models = [entry]
  const requests = []
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
    async invoke(command, { payload } = {}) {
      if (command !== 'get_model_info') return { started: true }
      requests.push(payload.inferenceTarget.modelName)
      assert.equal(payload.inferenceTarget.modelName, name)
      return { resolution: entry.inferenceParamMeta.resolution }
    },
  }
  const definition = {
    nodes: [
      { id: 1, type: 'pymss_custom_mss_separate_list', widgets_values: [name, 'bs_roformer', 'auto', '0', false] },
      { id: 2, type: 'pymss_save_audio' },
    ],
    links: [],
  }
  const result = await task.startWorkbenchInference({ ...workflow, definition }, {
    inputs: {}, outputs: {}, outputLayout: 'flat', outputDirectory: 'E:/Output',
  })
  assert.deepEqual(requests, [name])
  assert.equal(result.tasks[0].runConfig.workflowParameters.nodes['1'].model, name)
})

test('config preflight respects the advanced separation node download setting', async () => {
  const values = storage()
  const task = await newStore()
  const model = useModelStore()
  const resolution = model.selectedInfo.inferenceParamMeta.resolution
  model.models = [{ ...model.models[0], configPath: 'D:/Models/model-a.yaml', inferenceParamMeta: undefined }]
  const lookups = []
  const downloadSources = []
  model.getWorkflowParameterMetadata = async (target, _directory, fetchMissingConfig) => {
    lookups.push(Boolean(fetchMissingConfig))
    if (fetchMissingConfig) downloadSources.push(target.downloadSource)
    return { resolution: fetchMissingConfig ? resolution : undefined, missingCatalogConfig: !fetchMissingConfig }
  }
  await task.applyParameterSettings('custom', { normalize: true })
  const widgets = ['model-a', 'auto', false]
  const entry = { ...workflow, definition: {
    nodes: [{ id: 1, type: 'mss_separate', widgets_values: widgets }, { id: 2, type: 'pymss_save_audio' }],
    links: [],
  } }
  const bindings = { inputs: {}, outputs: {}, outputLayout: 'flat', outputDirectory: 'E:/Output' }
  await assert.rejects(task.startWorkbenchInference(entry, bindings), /metadataUnavailable/)
  assert.deepEqual(lookups, [false])
  widgets[2] = true
  const result = await task.startWorkbenchInference(entry, bindings)
  assert.deepEqual(lookups, [false, false, true])
  assert.equal(result.tasks[0].runConfig.workflowParameters.nodes['1'].parameters.normalize, true)
  widgets.splice(2, 1, '0', false)
  await assert.rejects(task.startWorkbenchInference(entry, bindings), /metadataUnavailable/)
  widgets[3] = true
  settings.downloadSource = 'huggingface'
  const imported = await task.startWorkbenchInference(entry, bindings)
  assert.deepEqual(lookups.slice(3), [false, false, true])
  assert.deepEqual(downloadSources, ['modelscope', 'huggingface'])
  assert.equal(imported.tasks[0].runConfig.downloadSource, 'huggingface')
  const { workflowParameters, workflowDefinition } = imported.tasks[0].runConfig
  assert.equal(workflowParameters.nodes['1'].parameters.normalize, true)
  assert.equal(workflowParameters.nodes['1'].downloadMissing, true)
  assert.equal(workflowParameters.nodes['1'].downloadSource, undefined)
  assert.deepEqual(workflowDefinition.nodes[0].widgets_values.slice(2, 5), [true, 'Default', '0'])

  const oldTask = JSON.parse(JSON.stringify(imported.tasks[0]))
  oldTask.status = 'failed'
  delete oldTask.runConfig.workflowParameters.nodes['1'].downloadMissing
  oldTask.runConfig.workflowDefinition.nodes[0].widgets_values = ['model-a', 'auto', '0', false]
  values.set('pymss-studio:task-history', JSON.stringify({ tasks: [oldTask] }))
  const restored = await newStore()
  const retry = await restored.retryTask(oldTask.id)
  assert.equal(retry.runConfig.workflowParameters.nodes['1'].downloadMissing, false)
  assert.equal(retry.runConfig.workflowParameters.nodes['1'].fingerprint, resolution.fingerprint)
})

test('rerun with current parameters refreshes model metadata before normalizing stem order while keeping output settings frozen', async () => {
  storage()
  const task = await newStore()
  const model = useModelStore()
  const resolution = model.selectedInfo.inferenceParamMeta.resolution
  const failed = await task.startSeparation('model-a', { selectedStems: [] })
  const original = failed.tasks[0]
  original.status = 'failed'
  original.runConfig.modelType = null
  original.runConfig.selectedStems = []

  // Cold session: model list does not yet contain configInstruments or modelType.
  model.models = []
  model.selectedInfo = null
  let resolveMetadata
  model.ensureModelMetadata = async () => new Promise(resolve => { resolveMetadata = resolve })

  task.separateTemporaryOutputDir = 'E:/FrozenOutput'
  task.separateOutputLayout = 'folders'
  task.separateOutputNamingTemplate = '%stem%_%filename%'
  task.separateCustomStemOrder = ['Drums', 'Instrumental']

  const rerunPromise = task.rerunTaskWithCurrentParameters(original.id)
  // Mutate live UI state while metadata lookup is still in flight.
  task.separateTemporaryOutputDir = 'F:/LaterOutput'
  task.separateOutputLayout = 'flat'
  task.separateOutputNamingTemplate = '%filename%_%stem%'
  task.separateCustomStemOrder = ['Vocals']

  resolveMetadata({
    name: 'model-a',
    modelType: 'bs_roformer',
    configInstruments: 'Vocals, Instrumental',
    inferenceParamMeta: { resolution },
    defaultInferenceParams: resolution.defaults,
  })
  const retried = await rerunPromise
  assert.equal(retried.runConfig.modelType, 'bs_roformer')
  assert.equal(retried.jobOutput, 'E:/FrozenOutput')
  assert.equal(retried.runConfig.outputLayout, 'folders')
  assert.equal(retried.runConfig.outputNaming.template, '%stem%_%filename%')
  assert.deepEqual(retried.runConfig.outputNaming.stemOrder, ['Instrumental', 'Vocals'])
})

test('single workflow timing includes preparation from desktop dispatch and excludes result delivery', async t => {
  const start = Date.now()
  t.mock.method(Date, 'now', () => start)
  const { task, calls } = await resumeRestoredQueue(queuedWorkflowSnapshots(1, [1]))
  assert.equal(calls.length, 1)
  assert.equal(calls[0].command, 'start_workflow_inference')
  assert.equal(calls[0].tasks, undefined)
  const item = task.getTaskById(calls[0].taskId)
  assert.equal(item.status, 'preparing')
  assert.equal(item.startedAt, start)
  const time = ms => new Date(start + ms).toISOString()
  task.handleWorkerEvent({ type: 'task_started', taskId: item.id, timestamp: time(1200), payload: {} })
  task.handleWorkerEvent({
    type: 'workflow_execution', taskId: item.id, timestamp: time(2000),
    payload: { version: 1, event: 'execution_started', overallFraction: 0 },
  })
  assert.equal(item.startedAt, start)
  task.handleWorkerEvent({
    type: 'task_done', taskId: item.id, timestamp: time(6500),
    payload: { files: ['D:/DefaultOutput/vocals.wav'] },
  })
  assert.equal(item.durationMs, 6500)
  assert.equal(task.getJobById(item.jobId).durationMs, 6500)
})

test('a workflow batch can start file timing from its first execution event', async t => {
  const start = Date.now()
  t.mock.method(Date, 'now', () => start)
  const { task } = await resumeRestoredQueue(queuedBatch('graph', 1))
  const item = task.getTaskById('graph-0')
  assert.equal(item.startedAt, undefined)
  task.handleWorkerEvent({
    type: 'workflow_execution', taskId: item.id, timestamp: new Date(start + 2000).toISOString(),
    payload: { version: 1, event: 'execution_started', overallFraction: 0 },
  })
  assert.equal(item.startedAt, start + 2000)
  task.handleWorkerEvent({
    type: 'task_done', taskId: item.id, timestamp: new Date(start + 6500).toISOString(), payload: {},
  })
  assert.equal(item.durationMs, 4500)
})

test('cancelTask does not overwrite a task that completes while backend cancellation is in flight', async () => {
  const { task } = await resumeRestoredQueue(queuedWorkflowSnapshots(1, [1]))
  const item = task.tasks[0]
  const cancelDeferred = Promise.withResolvers()
  window.__TAURI_INTERNALS__.invoke = (command) => {
    if (command === 'cancel_task') return cancelDeferred.promise
    return Promise.resolve(null)
  }
  const cancelling = task.cancelTask(item.id)
  task.handleWorkerEvent({
    type: 'task_done',
    taskId: item.id,
    payload: { files: ['D:/DefaultOutput/vocals.wav'] },
  })
  cancelDeferred.resolve(true)
  assert.equal(await cancelling, false)
  assert.equal(item.status, 'done')
  assert.deepEqual(item.files, ['D:/DefaultOutput/vocals.wav'])
})

test('cancelTasks retires queued siblings before cancelling the active worker', async () => {
  const snapshots = [
    { ...queuedWorkflowSnapshots(1, [1])[0], id: 'sep-a', jobId: 'sep-job', status: 'queued' },
    { ...queuedWorkflowSnapshots(1, [1])[0], id: 'sep-b', jobId: 'sep-job', status: 'queued' },
  ]
  storage({ 'task-history': { tasks: snapshots } })
  const task = await newStore()
  task.getTaskById('sep-a').status = 'separating'
  const starts = []
  let queuedStatusWhenWorkerCancelled = null
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
    invoke(command, args) {
      if (command === 'start_workflow_inference' || command === 'start_separation') {
        starts.push(args.payload.taskId)
        return Promise.resolve({ started: true })
      }
      if (command === 'cancel_task') {
        queuedStatusWhenWorkerCancelled = task.getTaskById('sep-b')?.status
        return Promise.resolve(true)
      }
      return Promise.resolve(null)
    },
  }
  const result = await task.cancelTasks(['sep-a', 'sep-b'])
  assert.equal(queuedStatusWhenWorkerCancelled, 'cancelled')
  assert.equal(result.cancelled, 2)
  assert.deepEqual(starts, [])
  assert.equal(task.getTaskById('sep-a').status, 'cancelled')
  assert.equal(task.getTaskById('sep-b').status, 'cancelled')
})

test('separation batches share one raw runConfig in memory, compact history, and restore after removing the first task', async () => {
  const values = storage()
  const task = await newStore()
  task.clearInputFiles()
  task.addInputFiles(['D:/Audio/a.wav', 'D:/Audio/b.wav', 'D:/Audio/c.wav'])
  const submitted = await task.startSeparation({ outputDir: 'D:/Out', outputLayout: 'flat' })
  assert.equal(submitted.tasks.length, 3)
  assert.equal(submitted.tasks[0].runConfig, submitted.tasks[1].runConfig)
  assert.equal(submitted.tasks[1].runConfig, submitted.tasks[2].runConfig)
  for (const item of submitted.tasks) item.status = 'failed'
  await runWindowCloseGuards()
  const history = JSON.parse(values.get('pymss-studio:task-history'))
  assert.equal(history.tasks.length, 3)
  const fullConfigs = history.tasks.filter(item => item.runConfig && !item.runConfig.$sharedBatch)
  const sharedMarkers = history.tasks.filter(item => item.runConfig?.$sharedBatch === true)
  assert.equal(fullConfigs.length, 1)
  assert.equal(sharedMarkers.length, 2)

  // Deleting the representative task promotes the next surviving sibling to carry the full runConfig.
  task.removeTask(history.tasks[0].id)
  await runWindowCloseGuards()
  const compacted = JSON.parse(values.get('pymss-studio:task-history'))
  assert.equal(compacted.tasks.length, 2)
  assert.equal(compacted.tasks.filter(item => item.runConfig && !item.runConfig.$sharedBatch).length, 1)
  assert.equal(compacted.tasks.filter(item => item.runConfig?.$sharedBatch === true).length, 1)

  const restarted = await newStore()
  const restoredJob = restarted.allJobs.find(job => job.id === submitted.jobId)
  assert.equal(restoredJob.tasks.length, 2)
  assert.equal(restoredJob.tasks[0].runConfig.outputLayout, 'flat')
  assert.equal(restoredJob.tasks[1].runConfig.outputLayout, 'flat')
  assert.equal(restoredJob.tasks[0].runConfig, restoredJob.tasks[1].runConfig)
})

test('execution_started resets workflow node states and execution order on OOM retry without dropping logs', async () => {
  const { task } = await resumeRestoredQueue(queuedBatch('graph', 1))
  const item = task.getTaskById('graph-0')
  task.handleWorkerEvent({
    type: 'workflow_execution',
    taskId: item.id,
    payload: { version: 1, event: 'execution_started', overallFraction: 0 },
  })
  task.handleWorkerEvent({
    type: 'workflow_execution',
    taskId: item.id,
    payload: { version: 1, event: 'node_started', nodeId: '1', nodeProgress: 0, overallFraction: 0.1, message: 'Load' },
  })
  task.handleWorkerEvent({
    type: 'workflow_execution',
    taskId: item.id,
    payload: { version: 1, event: 'node_completed', nodeId: '1', nodeProgress: 1, overallFraction: 0.3, message: 'Load' },
  })
  task.handleWorkerEvent({
    type: 'workflow_execution',
    taskId: item.id,
    payload: { version: 1, event: 'node_failed', nodeId: '2', nodeProgress: 0.2, overallFraction: 0.4, message: 'CUDA out of memory' },
  })
  task.handleWorkerEvent({
    type: 'workflow_execution',
    taskId: item.id,
    payload: { version: 1, event: 'execution_failed', nodeId: '2', overallFraction: 0.4, message: 'CUDA out of memory' },
  })
  assert.equal(item.nodeStates['2'].status, 'failed')
  assert.deepEqual(item.nodeExecutionOrder, ['1', '2'])
  assert.ok(item.nodeLogs['2']?.length > 0)

  // Retry begins with a fresh execution_started: stale failed nodes and order reset, logs remain.
  task.handleWorkerEvent({
    type: 'workflow_execution',
    taskId: item.id,
    payload: { version: 1, event: 'execution_started', overallFraction: 0 },
  })
  assert.deepEqual(item.nodeStates, {})
  assert.deepEqual(item.nodeExecutionOrder, [])
  assert.equal(item.currentNodeId, undefined)
  assert.ok(item.nodeLogs['2']?.length > 0)

  task.handleWorkerEvent({
    type: 'workflow_execution',
    taskId: item.id,
    payload: { version: 1, event: 'node_started', nodeId: '1', nodeProgress: 0, overallFraction: 0.1, message: 'Load' },
  })
  assert.deepEqual(item.nodeExecutionOrder, ['1'])
})
