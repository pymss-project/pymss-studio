import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import { computed, nextTick, reactive, ref, watch } from 'vue'
import { parse } from 'vue/compiler-sfc'
import * as queue from '../src/features/tasks/separationQueue.ts'
import { workflowBatchLogs } from '../src/workflows/batchExecution.ts'

function item(jobId, status, createdAt, progress = 0) {
  return { id: String(createdAt), jobId, status, createdAt, updatedAt: createdAt, progress, outputs: [], files: [] }
}

test('queue counts batches and tracks progress of the most recently updated active separation', () => {
  const older = item('older', 'done', 1)
  const next = item('older', 'separating', 5, 50)
  const newer = item('newer', 'separating', 3, 10)
  const workbench = { ...item('workbench', 'separating', 6), runConfig: { workbench: true } }
  const groups = queue.groupSeparationTasks([workbench, next, newer, older, item('queued', 'queued', 2)])
  assert.equal(groups.size, 3)
  assert.equal(queue.newestRunningSeparationId(groups), 'newer')
  assert.equal(queue.runningSeparationProgress(groups), 75)
  newer.updatedAt = 10
  assert.equal(queue.runningSeparationProgress(groups), 10)
  newer.status = next.status = 'cancelled'
  assert.equal(queue.runningSeparationProgress(groups), null)
  assert.equal(queue.hasNoSeparationResult([older, next]), true)
  older.files.push('result.wav')
  assert.equal(queue.hasNoSeparationResult([older, next]), false)
  older.files.length = 0
  older.nodeValues = [{ nodeId: 'asr', nodeType: 'asr', label: 'ASR', values: [{ text: 'hello' }] }]
  assert.equal(queue.hasNoSeparationResult([older, next]), false)
  assert.equal(queue.hasNoSeparationResult([item('queued', 'queued', 2)]), false)
})

test('active task selection prioritizes running work, then creation time, retaining source order on ties', () => {
  const queued = item('job', 'queued', 1)
  const running = item('job', 'separating', 2)
  const tasks = [item('job', 'done', 0), queued, item('job', 'preparing', 3), running, { ...running }]
  assert.equal(queue.activeSeparationTask(tasks), running)
  assert.equal(queue.activeSeparationTask(tasks.slice(0, 2)), queued)
  assert.equal(queue.activeSeparationTask(tasks.slice(0, 1)), null)
})

// Run the view's computed bindings with reactive task data, without a webview or an audio device.
const script = parse(readFileSync(new URL('../src/views/SeparateView.vue', import.meta.url), 'utf8')).descriptor.scriptSetup.content
const source = ts.createSourceFile('separate.ts', script, ts.ScriptTarget.Latest, true)
const bindings = new Set([
  'currentJob', 'currentBatchTasks', 'taskPanelState', 'playableOutputGroups', 'playableOutputs',
  'PREVIEW_PAGE_SIZE', 'previewPage', 'previewFiles', 'previewTrackCount', 'previewJobId',
  'sessionGroups', 'queuePopover', 'separationGroups', 'hasNoResultHistory', 'isSeparationJob',
  'newestRunningId', 'newestRunningJob',
])
const code = ts.transpileModule(source.statements.filter(statement =>
  bindings.has(statement.declarationList?.declarations[0].name.text ?? statement.name?.text)
  || statement.getText(source).startsWith('watch(playableOutputs,')
  || statement.getText(source).startsWith('watch([previewJobId,')
).map(statement => statement.getText(source)).join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText

test('closed queue and running preview skip history lists, stem sorting and audio creation until visible', async () => {
  const tasks = reactive([item('job', 'done', 1), item('job', 'separating', 2)])
  tasks[0].outputs.push({ path: 'first.wav' })
  const focusedSeparationJobId = ref('job')
  const composingNewJob = ref(false)
  const showQueuePopover = ref(false)
  let listReads = 0, sorts = 0, historyReads = 0
  const audio = []
  const readList = computed(() => { listReads++; return [] })
  const noop = () => {}
  const state = {
    ...queue, computed, ref, watch, focusedSeparationJobId, composingNewJob, showQueuePopover,
    task: {
      get tasks() { historyReads++; return tasks },
      sessionTasks: tasks,
      getJobById: id => id ? { id, tasks, primary: tasks[0], status: tasks[1].status, progress: tasks[1].progress } : null,
    },
    queueJobs: readList, noResultSeparationJobs: readList, cancellingQueueJobId: ref(null), removingRunRecords: ref(false),
    queueJobInputSummary: noop, statusLabel: noop, focusQueueJob: noop, viewQueueJobLogs: noop, requestCancelQueueJob: noop,
    dismissQueueJob: noop, clearFinishedQueueJobs: noop, removeSeparationRunRecords: noop, configuredStemOrder: noop,
    sortStemOutputsByOrder(outputs) { sorts++; return outputs },
    syncOutputPreviewAudio(outputs) { audio.push(Array.from(outputs, output => output.path)) },
  }
  const { queuePopover } = vm.runInNewContext(code + '\n({queuePopover})', state)
  assert.equal(queuePopover.value.sessionGroups.size, 1)
  tasks[1].progress = 80
  tasks[1].outputs.push({ path: 'next.wav' })
  await nextTick()
  assert.equal(queuePopover.value.jobs.length, 0)
  assert.deepEqual([listReads, historyReads, sorts], [0, 0, 0])
  assert.deepEqual(audio, [[]])
  tasks[1].status = 'done'
  await nextTick()
  assert.deepEqual(audio.at(-1), ['first.wav', 'next.wav'])
  assert.equal(sorts, 2)
  showQueuePopover.value = true
  assert.equal(queuePopover.value.jobs.length, 0)
  assert.equal(listReads, 1)
  composingNewJob.value = true
  await nextTick()
  assert.deepEqual(audio.at(-1), [])
})

test('preview pages keep the full count, sort visible stems only and reset on job changes', async () => {
  const tasks = reactive(Array.from({ length: 23 }, (_, i) => ({
    ...item('done', 'done', i), input: `${i}.wav`,
    outputs: i === 0 ? [{ path: '' }] : [{ path: `${i}-a.wav` }, { path: `${i}-b.wav` }],
  })))
  const focusedSeparationJobId = ref('done')
  const pages = []
  let sorts = 0
  const state = {
    ...queue, computed, ref, watch, focusedSeparationJobId, composingNewJob: ref(false),
    task: { tasks, sessionTasks: tasks, getJobById: id => ({ id, tasks, primary: tasks[0], status: 'done' }) },
    configuredStemOrder: () => [],
    sortStemOutputsByOrder(outputs) { sorts++; return outputs },
    syncOutputPreviewAudio(outputs) { pages.push(Array.from(outputs, x => x.path)) },
  }
  const { previewPage, previewTrackCount, previewFiles } = vm.runInNewContext(
    code + '\n({ previewPage, previewTrackCount, previewFiles })', state,
  )
  assert.equal(previewTrackCount.value, 44)
  assert.equal(previewFiles.value.length, 22)
  assert.equal(sorts, 10)
  assert.equal(pages.at(-1)[0], '1-a.wav')
  previewPage.value = 3
  await nextTick()
  assert.deepEqual(pages.at(-1), ['21-a.wav', '21-b.wav', '22-a.wav', '22-b.wav'])
  assert.equal(previewTrackCount.value, 44)
  tasks.splice(21)
  await nextTick()
  assert.equal(previewPage.value, 2)
  assert.equal(previewTrackCount.value, 40)
  focusedSeparationJobId.value = 'other'
  await nextTick()
  assert.equal(previewPage.value, 1)
  assert.equal(pages.at(-1)[0], '1-a.wav')
})

test('workflowBatchLogs places active task logs at the auto-scroll bottom and omits untouched pending spam', () => {
  const tasks = Array.from({ length: 300 }, (_, index) => ({
    id: `wf-${index}`,
    jobId: 'job-large',
    model: 'Workflow',
    input: `D:/Audio/track_${index + 1}.wav`,
    status: index === 0 ? 'separating' : index === 4 ? 'failed' : 'preparing',
    startedAt: index === 0 ? 1000 : undefined,
    createdAt: index + 1,
    updatedAt: index + 1,
    progress: index === 0 ? 45 : 0,
    outputs: [],
    files: [],
    logs: index === 0
      ? ['Queued', 'Preparing', 'Running separation step 1', 'Active progress line']
      : index === 4
        ? ['Queued', 'Preparing', 'Error: corrupt audio stream']
        : ['Queued', 'Preparing'],
  }))
  const logs = workflowBatchLogs(tasks, 600)
  assert.ok(logs.length <= 600)
  assert.equal(logs.at(-1), 'Active progress line')
  assert.ok(logs.includes('Error: corrupt audio stream'))
  assert.ok(!logs.some(entry => typeof entry === 'string' && entry.includes('200. track_200.wav')))

  // Before any task starts, pending startup logs are still visible from the beginning.
  const allPending = tasks.map(item => ({ ...item, status: 'preparing', startedAt: undefined, logs: ['Queued', 'Preparing'] }))
  const pendingLogs = workflowBatchLogs(allPending, 600)
  assert.ok(pendingLogs.some(entry => typeof entry === 'string' && entry.includes('1. track_1.wav')))
})
