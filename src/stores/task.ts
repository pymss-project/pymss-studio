import { createLogger } from '@/utils/logger'
import { defineStore } from 'pinia'
import { computed, markRaw, nextTick, onScopeDispose, ref, shallowRef, toRaw, watch } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import i18n from '@/i18n'
import { isTauriRuntime, loadAppStore, saveAppStore, supportsTaskHistoryPatches } from '@/utils/appStore'
import { useSettingsStore } from '@/stores/settings'
import { useModelStore, type ModelDefaultInferenceParams, type ModelEntry } from '@/stores/model'
import { useAppStore } from '@/stores/app'
import type { WorkflowEntry } from '@/stores/workflow'
import { useWorkflowNodeStore } from '@/stores/workflowNodes'
import { collectInputs, entryFiles, isVideoInput, selectedInputPaths, subtractInputs, type InputEntry, type MediaScan } from '@/features/tasks/inputSources'
import { appendWorkflowNodeLogs, type WorkflowNodeLogs } from '@/workflows/nodeLogs'
import { normalizeLogRecord, workerLogRecord, localLogRecord, type LogEntry, type LogRecord } from '@/utils/logRecord'
import { detectWorkflowFormat, normalizeGraphWorkflowDefinition, WORKFLOW_FORMAT_VERSION } from '@/workflows/formats'
import {
  countWorkflowSaveOutputs,
  getWorkflowDefinitionIssue,
  prepareWorkflowDefinitionForRun,
  resolveWorkflowRuntimeDefaults,
} from '@/workflows/runtimeDefinition'
import {
  isTerminalTaskStatus,
  jobProgress,
  resolveJobStatus,
  restoreTaskInterruption,
  selectQueuedJobGroups,
  sortJobTasks,
  taskJobId,
  TERMINAL_TASK_STATUSES,
  type TaskStatus,
} from '@/features/tasks/lifecycle'
import { buildOutputNaming, normalizeStemOrder, parseModelInstruments } from '@/utils/stemOrder'
import { normalizeStemOutputs, stemFromOutputPath, type StemOutput } from '@/utils/stemOutputs'
import { normalizeConcurrentSeparations } from '@/features/tasks/concurrency'
import { isMainTaskOwner } from '@/utils/taskOwner'
import { registerWindowCloseGuard, WindowClosePersistenceError } from '@/utils/windowCloseGuards'
import { getSeparateWorkflowInputIssue } from '@/utils/workflowInputs'
import { runtimeErrorSummary } from '@/utils/runtimeErrors'
import { activeRuntimeEnvironment } from '@/utils/runtime'
import { cloneWorkflow, prepareWorkbenchRun, workflowInputNodes, type WorkflowRuntimeBindings, type WorkflowWorkbenchSnapshot, type WorkflowNodeState } from '@/workflows/workbench'
import { SEPARATE_MODEL_PAGE_SIZES, normalizePageSize } from '@/utils/pagination'
import { createInferenceSnapshot, effectiveTtaOverride, normalizeCustomParameterIntent, resolveParameters, type CustomParameterIntent, type ParameterMode, type ParameterResolutionMetadata, type ResolvedInferenceSnapshot } from '@/features/inference/parameters'
import { selectTrackLanguage, trackLanguageStates } from '@/utils/audioTracks'
import { emit } from '@tauri-apps/api/event'
import { findWorkflowModel, replayWorkflowParameters, resolveWorkflowNode, workflowParameterTargets, type WorkflowParameterContext, type WorkflowParameterPlan, type WorkflowObservedParameters } from '@/workflows/inferencePolicy'
import type { ComfyExportParameterPlan } from '@/workflows/comfyExport'
import { describeTaskReminder, showTaskNotification } from '@/features/tasks/reminders'
import { failedTasksToRetry } from '@/features/tasks/recovery'
import { compactWorkbenchTasks, copyWorkflowRunConfig, restoreWorkbenchBatch, withoutBatchInputs } from '@/features/tasks/workbenchBatch'

const studioLog = createLogger('ui.stores.task')

export type { TaskStatus } from '@/features/tasks/lifecycle'
export type { StemOutput } from '@/utils/stemOutputs'

export type OutputLayout = 'folders' | 'flat'
export type ModelListSortMode = 'usage' | 'recent' | 'favorite' | 'name-asc' | 'name-desc'

export type OutputNamingConfig = {
  enabled: boolean
  template: string
  stemOrder: string[]
}

export type SeparationRunConfig = {
  runMode?: 'model' | 'workflow'
  modelDir: string | null
  downloadSource: string
  downloadMethod: string
  workflowId?: string
  workflowName?: string
  workflowDefinition?: Record<string, unknown>
  workbench?: WorkflowWorkbenchSnapshot
  modelType?: string | null
  outputLayout: OutputLayout
  outputNaming?: OutputNamingConfig
  device: string
  deviceIds: number[]
  outputFormat: string
  selectedStems: string[]
  useTta: boolean
  debug: boolean
  audioParams: Record<string, string | number>
  inferenceParamsVersion?: number
  inferenceParams: Record<string, unknown>
  resolvedInference?: ResolvedInferenceSnapshot
  resolvedInferences?: Record<string, ResolvedInferenceSnapshot>
  workflowParameters?: WorkflowParameterPlan
}


export type AudioTrackInfo = {
  index: number
  language: string
  title: string
  channels: number
}

export type SeparationTask = {
  id: string
  jobId?: string
  resultId?: string
  batchId?: string
  batchIndex?: number
  model: string
  input: string
  audioTracks?: number[]
  jobOutput?: string
  outputPrefix?: string
  output: string
  outputDirectories?: string[]
  status: TaskStatus
  message: string
  createdAt: number
  updatedAt: number
  batchStartedAt?: number
  startedAt?: number
  finishedAt?: number
  durationMs?: number
  progress: number
  stageLabel: string
  progressCurrent?: number
  progressTotal?: number
  progressDetail?: string
  progressUnit?: string
  lastProgressAt?: number
  lastProgressPercent?: number
  files: string[]
  outputs: StemOutput[]
  /** Plugin graph leaf values (ASR text, measurements, MIDI paths) by node. */
  nodeValues?: { nodeId: string | number; nodeType: string; slot: number; value: string }[]
  logs: LogEntry[]
  nodeLogs?: WorkflowNodeLogs
  error?: string
  errorCode?: string
  retryOf?: string
  runConfig?: SeparationRunConfig
  nodeStates?: Record<string, WorkflowNodeState>
  nodeExecutionOrder?: string[]
  workflowParameterResults?: Record<string, WorkflowObservedParameters>
  currentNodeId?: string
  taskHidden?: boolean
  /** Set when the app closed or restarted while the task was running. */
  interrupted?: boolean
  resultHidden?: boolean
}

export type SeparationJob = {
  id: string
  output: string
  tasks: SeparationTask[]
  primary: SeparationTask
  model: string
  inputCount: number
  outputCount: number
  createdAt: number
  updatedAt: number
  startedAt?: number
  finishedAt?: number
  durationMs?: number
  status: TaskStatus
  progress: number
}

type PersistedTaskState = {
  revision?: string
  tasks?: Partial<SeparationTask>[]
}

type PersistedSeparateModelState = {
  batch_size?: number | null
  overlap_size?: number | null
  num_overlap?: number | null
  chunk_size?: number | null
  standardize?: boolean
  normalize?: boolean
  window_size?: number | null
  aggression?: number | null
  enable_post_process?: boolean
  post_process_threshold?: number | null
  high_end_process?: boolean
  selectedStems?: string[]
  selectedStemsCleared?: boolean
}

type PersistedSeparateState = {
  version?: number
  runMode?: 'model' | 'workflow'
  ensembleEnabled?: boolean
  ensembleModels?: string[]
  ensembleStem?: string
  ensembleModelStems?: Record<string, string>
  ensembleType?: string
  ensembleWeights?: Record<string, number>
  outputLayout?: OutputLayout
  outputNamingTemplate?: string
  customStemOrder?: string[]
  modelListViewMode?: 'card' | 'list'
  modelListSortMode?: ModelListSortMode
  modelListPageSize?: number
  useTta?: boolean
  ttaOverride?: boolean | null
  inferenceParamsByModel?: Record<string, PersistedSeparateModelState>
  parameterMode?: ParameterMode
  customParameterIntent?: CustomParameterIntent
  legacyParameterBackup?: Record<string, PersistedSeparateModelState>
  legacyParameterChoices?: Record<string, 'keep' | 'import'>
}

type ModelInferenceUiDefaults = {
  [K in keyof ModelDefaultInferenceParams]: ModelDefaultInferenceParams[K] | null
}

const AUDIO_EXTENSIONS = ['wav', 'mp3', 'flac', 'm4a', 'aac', 'ogg', 'opus']
const AUDIO_TRACK_PROBE_BATCH_SIZE = 64
const CURRENT_INFERENCE_PARAMS_VERSION = 3
const RESOLVED_INFERENCE_PARAMS_VERSION = 4
const TERMINAL_STATUSES: TaskStatus[] = [...TERMINAL_TASK_STATUSES]
const NORMAL_LOG_LIMIT = 300
const DEVELOPER_LOG_LIMIT = 1200

const STAGE_META: Record<TaskStatus, { progress: number; label: string }> = {
  queued: { progress: 2, label: 'Queued' },
  preparing: { progress: 8, label: 'Preparing' },
  validating_input: { progress: 12, label: 'Validating input' },
  downloading_model: { progress: 22, label: 'Preparing model' },
  ensuring_model: { progress: 22, label: 'Preparing model' },
  loading_model: { progress: 35, label: 'Loading model' },
  separating: { progress: 0, label: 'Separating' },
  writing_output: { progress: 92, label: 'Collecting outputs' },
  done: { progress: 100, label: 'Done' },
  failed: { progress: 100, label: 'Failed' },
  cancelled: { progress: 100, label: 'Cancelled' },
}

function isSupportedInputPath(path: string) {
  const ext = path.split('.').pop()?.toLowerCase() || ''
  return AUDIO_EXTENSIONS.includes(ext) || isVideoInput(path)
}

function normalizeStatus(status: unknown): TaskStatus {
  if (typeof status !== 'string') return 'queued'
  if (status in STAGE_META) return status as TaskStatus
  return 'preparing'
}

function normalizeOutputLayout(value: unknown): OutputLayout {
  return value === 'flat' ? 'flat' : 'folders'
}

function normalizePersistedModelState(value: unknown): PersistedSeparateModelState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const raw = value as Record<string, unknown>
  const numberFields = ['batch_size', 'overlap_size', 'num_overlap', 'chunk_size', 'window_size', 'aggression', 'post_process_threshold']
  const next: PersistedSeparateModelState = {}
  numberFields.forEach((key) => {
    const item = raw[key]
    if (item === null) (next as Record<string, unknown>)[key] = null
    else if (typeof item === 'number' && Number.isFinite(item)) (next as Record<string, unknown>)[key] = item
  })
  ;['standardize', 'normalize', 'enable_post_process', 'high_end_process'].forEach((key) => {
    if (typeof raw[key] === 'boolean') (next as Record<string, unknown>)[key] = raw[key]
  })
  if (Array.isArray(raw.selectedStems)) {
    next.selectedStems = raw.selectedStems.map(item => String(item || '').trim()).filter(Boolean)
  }
  if (typeof raw.selectedStemsCleared === 'boolean') {
    next.selectedStemsCleared = raw.selectedStemsCleared
  }
  return next
}

function normalizeOutputNaming(value: unknown): OutputNamingConfig | undefined {
  if (!value || typeof value !== 'object') return undefined
  const raw = value as Partial<OutputNamingConfig>
  const template = typeof raw.template === 'string' ? raw.template.trim() : ''
  const stemOrder = Array.isArray(raw.stemOrder)
    ? raw.stemOrder.map(item => String(item || '').trim()).filter(Boolean)
    : []
  return {
    enabled: raw.enabled === true,
    template,
    stemOrder,
  }
}

function normalizeOutputPath(value?: string | null) {
  return value && value.trim() ? value : 'outputs'
}

function resolveOutputDirectory(value?: string | null, fallback?: string | null, windows = false) {
  const directory = value && value.trim() ? value : fallback && fallback.trim() ? fallback : 'outputs'
  return windows || !directory.startsWith('/') ? directory.trim() : directory
}

function normalizeTimestamp(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

function normalizeDurationMs(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.max(0, Math.round(value)) : undefined
}

function joinOutputPath(base: string, child: string, windows: boolean) {
  const separator = windows && base.includes('\\') ? '\\' : '/'
  const trailingSeparator = windows ? /[\\/]$/ : /[/]$/
  return `${base.replace(trailingSeparator, '')}${separator}${child}`
}

function createRunId(prefix: string) {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
}

function inputStemSegment(input: string, fallback: string, windows: boolean) {
  return input
    .split(windows ? /[/\\]/ : /[/]/)
    .filter(Boolean)
    .pop()
    ?.replace(windows ? /\.[^/.\\]+$/ : /\.[^/.]+$/, '') || fallback
}

function outputsFromFiles(outputDir: string, files: string[], outputFormat = 'wav', outputPrefix?: string, inputPath?: string, windows = /^[A-Za-z]:|^\\\\/.test(outputDir)): StemOutput[] {
  if (!files?.length) return []
  return files.flatMap((file) => {
    const rawPath = String(file || '')
    const parts = rawPath.split(windows ? /[/\\]/ : /[/]/)
    if (!rawPath || parts.some(part => part === '.' || part === '..')) return []
    const leaf = parts.at(-1) || ''
    const extension = leaf.match(windows ? /\.[^/.\\]+$/ : /\.[^/.]+$/)?.[0] || ''
    const rawStemName = extension ? leaf.slice(0, -extension.length) : leaf
    const outputFileName = outputPrefix ? `${outputPrefix}_${rawStemName}` : rawStemName
    const isAbsolutePath = windows ? /^(?:[A-Za-z]:[\\/]|[\\/]{2})/.test(rawPath) : rawPath.startsWith('/')
    const relativeParent = rawPath.slice(0, rawPath.length - leaf.length)
    return [{
      stem: stemFromOutputPath(leaf, inputPath, windows),
      path: isAbsolutePath ? rawPath : joinOutputPath(outputDir, `${relativeParent}${outputFileName}${extension || `.${outputFormat}`}`, windows),
    }]
  })
}

function cleanupPath(path: string, windows: boolean) {
  let normalized = windows ? path.replace(/\\/g, '/') : path
  if (windows) {
    normalized = normalized.replace(/^\/\/\?\/UNC\//i, '//').replace(/^\/\/\?\/([A-Za-z]:\/)/, '$1')
  }
  return normalized.replace(/\/+$/, '') || (normalized.startsWith('/') ? '/' : '')
}

function parentDir(path: string, windows: boolean) {
  const normalized = cleanupPath(path, windows)
  const index = normalized.lastIndexOf('/')
  return index > 0 ? normalized.slice(0, index) : ''
}

function lexicalPath(path: string, windows: boolean) {
  const normalized = cleanupPath(path, windows)
  const drive = windows ? normalized.match(/^[A-Za-z]:/)?.[0] || '' : ''
  let prefix = ''
  if (drive) prefix = `${drive}/`
  else if (normalized.startsWith('/')) prefix = windows && normalized.startsWith('//') ? '//' : '/'
  const segments: string[] = []
  const rootDepth = prefix === '//' ? 2 : 0
  for (const part of (drive ? normalized.slice(2) : normalized).split('/')) {
    if (!part || part === '.') continue
    if (part === '..') {
      if (segments.length > rootDepth && segments.at(-1) !== '..') segments.pop()
      else if (!prefix) segments.push(part)
    } else segments.push(part)
  }
  return prefix + segments.join('/')
}

function pathKey(path: string, windows: boolean) {
  const key = lexicalPath(path, windows)
  return windows ? key.toLowerCase() : key
}

function samePath(a: string | undefined, b: string | undefined, windows: boolean) {
  return Boolean(a && b && pathKey(a, windows) === pathKey(b, windows))
}

function cleanupDirChain(path: string, stopAt: string | undefined, windows: boolean) {
  const dirs: string[] = []
  const absolute = windows ? /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/ : /^\//
  if (!stopAt || !absolute.test(path) || !absolute.test(stopAt)) return dirs
  const stop = cleanupPath(stopAt, windows)
  let current = cleanupPath(path, windows)
  if ([stop, current].some(value => value.split('/').some(part => part === '.' || part === '..'))) return dirs
  const stopKey = pathKey(stop, windows)
  const prefix = stopKey.endsWith('/') ? stopKey : `${stopKey}/`
  while (current && !samePath(current, stop, windows)) {
    if (!pathKey(current, windows).startsWith(prefix)) return []
    dirs.push(current)
    current = parentDir(current, windows)
  }
  return dirs
}

function clamp(value: number, minimum: number, maximum: number) {
  return Math.max(minimum, Math.min(maximum, value))
}

function getLogLimit(developerMode: boolean) {
  return developerMode ? DEVELOPER_LOG_LIMIT : NORMAL_LOG_LIMIT
}

// The worker and Rust collector attach these fields even to a blank log line.
const GENERIC_LOG_EVENTS = new Set(['', 'legacy', 'log', 'task.log', 'worker.log', 'process.stderr'])
const LOG_SCOPE_FIELDS = new Set(['processId', 'thread', 'command', 'operationId', 'requestId', 'jobId', 'taskId', 'nodeId', 'taskScope'])

function isEmptyWorkerLog(record: LogRecord) {
  if (record.message.trim() || record.detail?.trim() || !GENERIC_LOG_EVENTS.has(record.event.trim())) return false
  return Object.entries(record.context).every(([key, value]) =>
    LOG_SCOPE_FIELDS.has(key) || value == null || (typeof value === 'string' && !value.trim()),
  )
}

function markTaskStarted(task: SeparationTask, at = Date.now()) {
  if (!task.startedAt) task.startedAt = at
}

function workerEventTime(timestamp?: string) {
  const time = timestamp ? Date.parse(timestamp) : NaN
  return Number.isFinite(time) ? time : Date.now()
}

function resolveStageProgress(status: TaskStatus, current?: number, total?: number) {
  const meta = STAGE_META[status]
  if (status !== 'separating') return meta.progress
  if (
    typeof current !== 'number'
    || typeof total !== 'number'
    || !Number.isFinite(current)
    || !Number.isFinite(total)
    || total <= 0
  ) {
    return meta.progress
  }
  return Math.round(clamp(current / total, 0, 1) * 100)
}

function normalizeNodeValues(value: unknown): SeparationTask['nodeValues'] {
  if (!Array.isArray(value)) return undefined
  const values = value.flatMap((entry) => {
    if (!entry || typeof entry !== 'object'
      || !(typeof entry.nodeId === 'string' ? entry.nodeId.trim() : Number.isSafeInteger(entry.nodeId))
      || typeof entry.nodeType !== 'string' || !entry.nodeType.trim()
      || !Number.isSafeInteger(entry.slot) || entry.slot < 0
      || typeof entry.value !== 'string') return []
    return [{ nodeId: entry.nodeId, nodeType: entry.nodeType, slot: entry.slot, value: entry.value }]
  })
  return values.length ? values : undefined
}

function normalizeTask(
  task: Partial<SeparationTask>,
  windows = /^[A-Za-z]:|^\\\\/.test(task.output || task.jobOutput || ''),
  normalizedConfigs?: WeakMap<SeparationRunConfig, SeparationRunConfig>,
): SeparationTask {
  const { status, interrupted, interruptedNow } = restoreTaskInterruption(normalizeStatus(task.status), task)
  let normalizedRunConfig: SeparationRunConfig | undefined
  if (task.runConfig && normalizedConfigs?.has(task.runConfig)) {
    normalizedRunConfig = normalizedConfigs.get(task.runConfig)
  } else {
    normalizedRunConfig = normalizeRunConfig(task.runConfig)
    if (task.runConfig && normalizedRunConfig && normalizedConfigs) {
      normalizedConfigs.set(task.runConfig, normalizedRunConfig)
    }
  }
  const normalizedOutput = normalizeOutputPath(task.output)
  const normalizedFiles = task.files || []
  const workerOutputs = normalizeStemOutputs(task.outputs, task.input, windows)
  const normalizedOutputs = workerOutputs.length
    ? workerOutputs
    : outputsFromFiles(normalizedOutput, normalizedFiles, normalizedRunConfig?.outputFormat || 'wav', task.outputPrefix, task.input, windows)
  const meta = STAGE_META[status]
  const startedAt = normalizeTimestamp(task.startedAt)
  const finishedAt = normalizeTimestamp(task.finishedAt)
  const persistedDurationMs = normalizeDurationMs(task.durationMs)
  const durationMs = persistedDurationMs ?? (startedAt && finishedAt ? Math.max(0, finishedAt - startedAt) : undefined)
  const progress = typeof task.progress === 'number'
    ? Math.max(meta.progress, Math.min(100, task.progress))
    : meta.progress
  return {
    id: task.id || `task_${Date.now()}`,
    jobId: typeof task.jobId === 'string' && task.jobId.trim() ? task.jobId : undefined,
    resultId: typeof task.resultId === 'string' && task.resultId.trim() ? task.resultId : undefined,
    batchId: typeof task.batchId === 'string' && task.batchId.trim() ? task.batchId : undefined,
    ...(typeof task.batchIndex === 'number' && Number.isSafeInteger(task.batchIndex) && task.batchIndex >= 0 ? { batchIndex: task.batchIndex } : {}),
    model: task.model || '',
    input: task.input || '',
    ...(Array.isArray(task.audioTracks) ? { audioTracks: task.audioTracks.filter(track => Number.isSafeInteger(track) && track > 0) } : {}),
    jobOutput: typeof task.jobOutput === 'string' && task.jobOutput.trim() ? normalizeOutputPath(task.jobOutput) : undefined,
    outputPrefix: typeof task.outputPrefix === 'string' && task.outputPrefix.trim() ? task.outputPrefix : undefined,
    output: normalizedOutput,
    ...(Array.isArray(task.outputDirectories) ? { outputDirectories: task.outputDirectories.filter(path => typeof path === 'string' && path.trim()) } : {}),
    status,
    message: interrupted ? i18n.global.t('tasks.interruptedMessage') : (task.message || meta.label),
    createdAt: task.createdAt || Date.now(),
    updatedAt: task.updatedAt || task.createdAt || Date.now(),
    batchStartedAt: normalizeTimestamp(task.batchStartedAt),
    startedAt,
    finishedAt,
    durationMs,
    progress: TERMINAL_STATUSES.includes(status) ? 100 : progress,
    stageLabel: interrupted ? i18n.global.t('tasks.interruptedStage') : (task.stageLabel || meta.label),
    progressCurrent: typeof task.progressCurrent === 'number' ? task.progressCurrent : undefined,
    progressTotal: typeof task.progressTotal === 'number' ? task.progressTotal : undefined,
    progressDetail: task.progressDetail || undefined,
    progressUnit: typeof task.progressUnit === 'string' ? task.progressUnit : undefined,
    lastProgressAt: normalizeTimestamp(task.lastProgressAt),
    lastProgressPercent: typeof task.lastProgressPercent === 'number' && Number.isFinite(task.lastProgressPercent)
      ? clamp(task.lastProgressPercent, 0, 99) : undefined,
    files: normalizedFiles,
    outputs: normalizedOutputs,
    nodeValues: normalizeNodeValues(task.nodeValues),
    workflowParameterResults: task.workflowParameterResults,
    logs: interruptedNow
      ? [...(task.logs || []), `${new Date().toLocaleTimeString()} ${i18n.global.t('tasks.interruptedLog')}`].slice(-300)
      : (task.logs || []),
    error: interrupted ? i18n.global.t('tasks.interruptedError') : task.error,
    errorCode: typeof task.errorCode === 'string' ? task.errorCode : undefined,
    retryOf: typeof task.retryOf === 'string' && task.retryOf !== task.id ? task.retryOf : undefined,
    runConfig: normalizedRunConfig,
    nodeStates: task.nodeStates,
    nodeExecutionOrder: Array.isArray(task.nodeExecutionOrder)
      ? [...new Set(task.nodeExecutionOrder.filter(id => typeof id === 'string' && id.trim()))] : undefined,
    nodeLogs: task.nodeLogs,
    currentNodeId: interrupted ? undefined : task.currentNodeId,
    taskHidden: task.taskHidden === true,
    resultHidden: task.resultHidden === true,
    ...(interrupted ? { interrupted: true } : {}),
  }
}

function normalizeRunConfig(runConfig?: SeparationRunConfig): SeparationRunConfig | undefined {
  if (!runConfig || (runConfig as SeparationRunConfig & { $sharedBatch?: boolean }).$sharedBatch === true) return undefined
  const next: SeparationRunConfig = {
    ...runConfig,
    downloadMethod: runConfig.downloadMethod || 'aria2c',
    outputLayout: normalizeOutputLayout(runConfig.outputLayout),
    outputNaming: normalizeOutputNaming(runConfig.outputNaming),
    selectedStems: Array.isArray(runConfig.selectedStems)
      ? runConfig.selectedStems.map(item => String(item || '').trim()).filter(Boolean)
      : [],
    audioParams: { ...(runConfig.audioParams || {}) },
    inferenceParams: { ...(runConfig.inferenceParams || {}) },
  }
  const plan = next.workflowParameters
  if (next.workflowDefinition && plan?.version === 1 && plan.nodes
    && Object.values(plan.nodes).some(node => node?.downloadMissing === undefined)) {
    const nodes = { ...plan.nodes }
    for (const target of workflowParameterTargets(next.workflowDefinition)) {
      const node = Object.hasOwn(nodes, target.id) ? nodes[target.id] : undefined
      if (node && node.downloadMissing === undefined) {
        nodes[target.id] = { ...node, downloadMissing: target.downloadMissing }
      }
    }
    next.workflowDefinition = normalizeGraphWorkflowDefinition(next.workflowDefinition)
    next.workflowParameters = { ...plan, nodes }
  }
  const version = next.inferenceParamsVersion || 0
  if (version >= CURRENT_INFERENCE_PARAMS_VERSION) {
    // Preserve snapshot and future protocol identities; execution rejects unsupported versions.
    return markRaw(next)
  }

  const params = { ...(next.inferenceParams || {}) }
  const hasStandardize = Object.prototype.hasOwnProperty.call(params, 'standardize')
  const hasNormalize = Object.prototype.hasOwnProperty.call(params, 'normalize')

  if (!hasStandardize && !hasNormalize) {
    // Legacy desktop only omitted `normalize` when the old input-standardize
    // checkbox was enabled. Preserve that behavior on retry/history restore.
    params.standardize = true
    params.normalize = false
  } else if (!hasStandardize && hasNormalize) {
    // Legacy desktop used `normalize` to mean input standardization.
    params.standardize = Boolean(params.normalize)
    params.normalize = false
  } else if (hasStandardize && !hasNormalize) {
    // First compatibility pass already switched to `standardize`, but output
    // normalize had not been made explicit yet.
    params.normalize = false
  }

  next.inferenceParams = params
  next.inferenceParamsVersion = CURRENT_INFERENCE_PARAMS_VERSION
  return markRaw(next)
}

function isVrModelType(modelType?: string | null) {
  return String(modelType || '').trim().toLowerCase() === 'vr'
}

function isApolloModelType(modelType?: string | null) {
  return String(modelType || '').trim().toLowerCase() === 'apollo'
}

type InferenceNumberField =
  | 'batch_size'
  | 'overlap_size'
  | 'num_overlap'
  | 'chunk_size'
  | 'window_size'
  | 'aggression'
  | 'post_process_threshold'

const ZERO_AS_UNSET_FIELDS = new Set<InferenceNumberField>([
  'batch_size',
  'overlap_size',
  'num_overlap',
  'chunk_size',
  'window_size',
])

function normalizeEditableNumberValue(
  current: number | null | undefined,
  options: { zeroMeansUnset: boolean },
) {
  const { zeroMeansUnset } = options
  if (typeof current !== 'number' || !Number.isFinite(current)) return null
  if (zeroMeansUnset && current <= 0) return null
  return current
}

function applyModelDefaultsToUi(
  defaults: ModelDefaultInferenceParams | undefined,
  modelType?: string | null,
) {
  const vrModel = isVrModelType(modelType)
  const apolloModel = isApolloModelType(modelType)
  return {
    batch_size: defaults?.batch_size ?? 1,
    overlap_size: vrModel ? 0 : (defaults?.overlap_size ?? 0),
    num_overlap: (vrModel || apolloModel) ? 0 : (defaults?.num_overlap ?? 0),
    chunk_size: vrModel ? 0 : (defaults?.chunk_size ?? 0),
    standardize: false,
    normalize: false,
    window_size: vrModel ? (defaults?.window_size ?? 512) : 0,
    aggression: vrModel ? (defaults?.aggression ?? 5) : 0,
    enable_post_process: vrModel ? (defaults?.enable_post_process ?? false) : false,
    post_process_threshold: vrModel ? (defaults?.post_process_threshold ?? 0.2) : 0,
    high_end_process: vrModel ? (defaults?.high_end_process ?? false) : false,
  }
}

function resolveTaskErrorMessage(code: unknown, message: unknown, input?: string) {
  const detail = typeof message === 'string' ? message : ''
  const path = typeof input === 'string' ? input : ''
  if (code === 'INPUT_AUDIO_STREAM_MISSING') {
    return i18n.global.t('separate.inputAudioStreamMissing', { path })
  }
  if (code === 'INPUT_MEDIA_UNSUPPORTED') {
    return i18n.global.t('separate.inputMediaUnsupported', { path })
  }
  if (code === 'RUNTIME_OUTDATED') return i18n.global.t('separate.runtimeOutdated')
  if (code === 'WORKER_NATIVE_CRASH') {
    // worker.rs names the Windows status in the message. An illegal instruction has its own
    // remedy: the OS can disable instruction sets that the CPU still reports to libraries.
    return i18n.global.t(detail.includes('0xC000001D') ? 'separate.workerIllegalInstruction' : 'separate.workerNativeCrash', { detail })
  }
  if (['ROCM_CONTEXT_LOST', 'ROCM_OUT_OF_MEMORY', 'ROCM_TARGET_MISSING', 'ROCM_RUNTIME_INCOMPATIBLE', 'ROCM_NATIVE_CHECK_FAILED'].includes(String(code))) {
    return [runtimeErrorSummary({ code, message: detail }, key => i18n.global.t(key)), detail].filter(Boolean).join('\n')
  }
  return detail || i18n.global.t('toast.taskFailed')
}

export const useTaskStore = defineStore('task', () => {
  const initialized = ref(false)
  const tasks = ref<SeparationTask[]>([])
  const preparingRerunJobs = ref(new Set<string>())
  const tasksById = computed(() => new Map(tasks.value.map(task => [task.id, task])))
  const workflowMetadataWaits = new Set<string>()
  const activeTaskId = ref<string | null>(null)
  // Session-only queue visibility. Persisted task/result history remains the
  // source for Results and recovery, while this set intentionally starts empty
  // on every application launch.
  const sessionTaskIds = ref<Set<string>>(new Set())
  const focusedResultTaskId = ref<string | null>(null)
  const focusedTaskId = ref<string | null>(null)
  // Selection snapshots are replaced on edit. Task creation still consumes ordinary file paths.
  const inputEntries = shallowRef<InputEntry[]>([])
  const inputFiles = computed(() => inputEntries.value.flatMap(entryFiles))
  let nextScanId = 0
  const activeScanId = ref<number | null>(null)
  const scanningInput = computed(() => activeScanId.value !== null)
  // Preparation can outlive the separation route while video tracks or model metadata load.
  const submittingJob = ref(false)
  // Audio tracks of multi-track inputs (dual-audio videos) and the 1-based tracks chosen for separation.
  const inputAudioTracks = ref<Record<string, AudioTrackInfo[]>>({})
  const inputTrackSelection = ref<Record<string, number[]>>({})
  const audioTrackProbeState = ref<Record<string, 'loading' | 'failed'>>({})
  const audioTrackProbeErrors = ref<Record<string, string>>({})
  const audioTrackSelectionSupported = ref<boolean | null>(null)
  const audioTrackProbeCurrentGeneration = new Map<string, number>()
  const retryableAudioTrackProbes = new Set<string>()
  let audioTrackProbeGeneration = 0
  let audioTrackRuntimeGeneration = 0
  let audioTrackProbeDrain: Promise<void> | null = null
  const audioTrackProbeQueue = new Map<string, number>()
  const separateRunMode = ref<'model' | 'workflow'>('model')
  const ensembleEnabled = ref(false)
  const usesInputTracks = computed(() => separateRunMode.value === 'model' && !ensembleEnabled.value)
  const ensembleModels = ref<string[]>([])
  const ensembleStem = ref('')
  const ensembleModelStems = ref<Record<string, string>>({})
  const ensembleType = ref('avg_wave')
  const ensembleWeights = ref<Record<string, number>>({})
  // Retain directory overrides across route changes, but inherit Settings after restarting.
  const separateTemporaryOutputDir = ref('')
  const separateOutputDir = computed(() => resolveOutputDirectory(separateTemporaryOutputDir.value, useSettingsStore().outputDir, windowsPaths.value))
  const windowsPaths = computed(() => {
    const app = useAppStore()
    const platform = app.envInfo?.platform || app.runtimeInfo?.platform
      || (typeof navigator !== 'undefined' ? navigator.platform : '')
    return /^win/i.test(platform)
  })
  const separateOutputLayout = ref<OutputLayout>('flat')
  const separateOutputNamingTemplate = ref('%index%_%filename%_%stem%')
  const separateCustomStemOrder = ref<string[]>([])
  const modelListViewMode = ref<'card' | 'list'>('card')
  const modelListSortMode = ref<ModelListSortMode>('usage')
  const modelListPageSize = ref(12)
  const ttaOverride = ref<boolean>()
  const batch_size = ref<number | null>(1)
  const overlap_size = ref<number | null>(0)
  const num_overlap = ref<number | null>(0)
  const chunk_size = ref<number | null>(0)
  const standardize = ref(false)
  const normalize = ref(false)
  const selectedStems = ref<string[]>([])
  const window_size = ref<number | null>(0)
  const aggression = ref<number | null>(0)
  const enable_post_process = ref(false)
  const post_process_threshold = ref<number | null>(0)
  const high_end_process = ref(false)
  const selectedModelDefaults = ref<ModelDefaultInferenceParams>({})
  const selectedModelUiDefaults = ref<ModelInferenceUiDefaults>({})
  const selectedModelOverrides = ref<ModelDefaultInferenceParams>({})
  const selectedModelType = ref<string | null>(null)
  const selectedStemsCleared = ref(false)
  const parameterMode = ref<ParameterMode>('model')
  const useTta = computed(() => effectiveTtaOverride(parameterMode.value, ttaOverride.value) ?? false)
  const customParameterIntent = ref<CustomParameterIntent>({})
  const parameterContext = computed<WorkflowParameterContext>(() => ({
    mode: parameterMode.value, intent: customParameterIntent.value, ttaOverride: ttaOverride.value,
  }))
  const selectedParameterMetadata = ref<ParameterResolutionMetadata>()
  const legacyParameterBackup = ref<Record<string, PersistedSeparateModelState>>({})
  const legacyParameterChoices = ref<Record<string, 'keep' | 'import'>>({})
  const selectedParameterModel = ref('')
  const selectedParameterResolution = computed(() => resolveParameters(selectedParameterMetadata.value, selectedModelOverrides.value, parameterMode.value, customParameterIntent.value))
  const persistedSeparateModelState = ref<Record<string, PersistedSeparateModelState>>({})

  const inputPath = computed(() => inputFiles.value[0] || '')
  const hasVideoInput = computed(() => inputFiles.value.some(isVideoInput))
  const activeTask = computed(() => activeTaskId.value ? getTaskById(activeTaskId.value) : null)
  const completedTasks = computed(() => tasks.value.filter((task) => task.status === 'done'))
  const runningTasks = computed(() => tasks.value.filter((task) => !TERMINAL_STATUSES.includes(task.status)))
  const activeWorkerTasks = computed(() => tasks.value.filter((task) => !TERMINAL_STATUSES.includes(task.status) && task.status !== 'queued'))
  // 任务页可见任务：排除已在任务页隐藏的记录（结果页隐藏不影响任务页）
  const taskBoardTasks = computed(() => tasks.value.filter((task) => !task.taskHidden))
  // 结果页可见结果：仅含有输出且未在结果页隐藏的任务（任务页隐藏不影响结果页）
  const resultTasks = computed(() => tasks.value.filter(hasResultPresence))
  const queuedTasks = computed(() => tasks.value.filter((task) => task.status === 'queued'))
  const failedTasks = computed(() => tasks.value.filter((task) => task.status === 'failed'))
  const sessionTasks = computed(() => tasks.value.filter(task => sessionTaskIds.value.has(task.id)))
  const jobsById = computed(() => indexJobs(tasks.value))
  const allJobs = computed(() => Array.from(jobsById.value.values(), job => job.summary.value))
  const resultJobs = computed(() => buildJobs(resultTasks.value))
  const sessionJobs = computed(() => buildJobs(sessionTasks.value))

  let saveTimer: ReturnType<typeof setTimeout> | null = null
  let progressPersistTimer: ReturnType<typeof setTimeout> | null = null
  const ownsTaskHistory = isMainTaskOwner()
  const pendingResultRemovals = new Set<Promise<number>>()
  let historyVersion = 0
  let savedHistoryVersion = 0
  let historyRevision: string | undefined
  const checkpointTasks = new Map<string, SeparationTask>()
  let historySave: { version: number; promise: Promise<void> } | undefined
  let separateStateSaveTimer: ReturnType<typeof setTimeout> | null = null
  let applyingModelDefaults = false

  function separateStateSnapshot(): PersistedSeparateState {
    return {
      version: 2,
      runMode: separateRunMode.value,
      ensembleEnabled: ensembleEnabled.value,
      ensembleModels: [...ensembleModels.value],
      ensembleStem: ensembleStem.value,
      ensembleModelStems: { ...ensembleModelStems.value },
      ensembleType: ensembleType.value,
      ensembleWeights: { ...ensembleWeights.value },
      outputLayout: separateOutputLayout.value,
      outputNamingTemplate: separateOutputNamingTemplate.value,
      customStemOrder: [...separateCustomStemOrder.value],
      modelListViewMode: modelListViewMode.value,
      modelListSortMode: modelListSortMode.value,
      modelListPageSize: modelListPageSize.value,
      ttaOverride: ttaOverride.value ?? null,
      inferenceParamsByModel: JSON.parse(JSON.stringify(persistedSeparateModelState.value)),
      parameterMode: parameterMode.value,
      customParameterIntent: JSON.parse(JSON.stringify(customParameterIntent.value)),
      legacyParameterBackup: JSON.parse(JSON.stringify(legacyParameterBackup.value)),
      legacyParameterChoices: { ...legacyParameterChoices.value },
    }
  }

  function persistSeparateState() {
    if (!initialized.value || !isMainTaskOwner()) return
    void saveAppStore('separate-state', separateStateSnapshot()).catch((error) => {
      studioLog.warn('Failed to persist separate settings', error)
    })
  }

  function queueSeparateStatePersist() {
    if (!initialized.value) return
    if (separateStateSaveTimer) clearTimeout(separateStateSaveTimer)
    separateStateSaveTimer = setTimeout(() => {
      separateStateSaveTimer = null
      persistSeparateState()
    }, 120)
  }

  function saveCurrentModelState(modelName: string) {
    const name = String(modelName || '').trim()
    if (!name) return
    const current = persistedSeparateModelState.value[name] || {}
    persistedSeparateModelState.value[name] = {
      ...current,
      selectedStems: [...selectedStems.value],
      selectedStemsCleared: selectedStemsCleared.value,
    }
    queueSeparateStatePersist()
  }

  function getSavedModelState(modelName: string) {
    return persistedSeparateModelState.value[String(modelName || '').trim()]
  }

  function groupTasks(sourceTasks: SeparationTask[]) {
    const groups = new Map<string, SeparationTask[]>()
    sourceTasks.forEach((task) => {
      const id = taskJobId(task)
      const group = groups.get(id)
      if (group) group.push(task)
      else groups.set(id, [task])
    })
    return groups
  }

  // Only membership and ordering invalidate the index. Progress updates refresh
  // the selected job without sorting its files or aggregating unrelated history.
  function indexJobs(sourceTasks: SeparationTask[]) {
    const groups = groupTasks(sourceTasks)
    return new Map(Array.from(groups, ([id, items]) => {
      const sorted = sortJobTasks(items)
      // Check unfinished files in history order, without building the display summary.
      return [id, {
        members: items,
        summary: computed(() => summarizeJob(id, sorted)),
      }] as const
    }))
  }

  function buildJobs(sourceTasks: SeparationTask[]): SeparationJob[] {
    return Array.from(groupTasks(sourceTasks), ([id, items]) => summarizeJob(id, sortJobTasks(items)))
  }

  function summarizeJob(id: string, sorted: SeparationTask[]): SeparationJob {
    const primary = sorted[0]
    const output = primary.jobOutput || primary.output
    const status = resolveJobStatus(sorted)
    const isTerminal = TERMINAL_STATUSES.includes(status)
    let startedAt: number | undefined
    let finishedAt: number | undefined
    let createdAt = Infinity
    let updatedAt = -Infinity
    let outputCount = 0
    for (const item of sorted) {
      outputCount += item.outputs.length
      if (item.createdAt < createdAt) createdAt = item.createdAt
      if (item.updatedAt > updatedAt) updatedAt = item.updatedAt
      const started = item.batchStartedAt || item.startedAt || item.createdAt
      if (typeof started === 'number' && (startedAt === undefined || started < startedAt)) startedAt = started
      if (isTerminal) {
        const finished = item.finishedAt || item.updatedAt
        if (typeof finished === 'number' && (finishedAt === undefined || finished > finishedAt)) finishedAt = finished
      }
    }
    return {
      id,
      output,
      tasks: sorted,
      primary,
      model: primary.model,
      inputCount: sorted.length,
      outputCount,
      createdAt,
      updatedAt,
      startedAt,
      finishedAt,
      durationMs: startedAt && finishedAt ? Math.max(0, finishedAt - startedAt) : undefined,
      status,
      progress: jobProgress(sorted),
    }
  }

  function getJobById(id: string | null | undefined) {
    return id ? jobsById.value.get(id)?.summary.value ?? null : null
  }

  function rememberSessionTasks(items: readonly Pick<SeparationTask, 'id'>[]) {
    if (!items.length) return
    const next = new Set(sessionTaskIds.value)
    items.forEach(item => next.add(item.id))
    sessionTaskIds.value = next
  }

  function removeSessionJob(jobId: string) {
    const next = new Set(sessionTaskIds.value)
    let removed = 0
    tasks.value.forEach((task) => {
      if (taskJobId(task) === jobId && next.delete(task.id)) removed += 1
    })
    if (removed) sessionTaskIds.value = next
    return removed
  }

  function clearFinishedSessionJobs(jobIds?: readonly string[]) {
    const allowedIds = jobIds ? new Set(jobIds) : null
    const finishedJobIds = new Set(sessionJobs.value
      .filter(job => isTerminalTaskStatus(job.status) && (!allowedIds || allowedIds.has(job.id)))
      .map(job => job.id))
    if (!finishedJobIds.size) return 0
    const next = new Set(sessionTaskIds.value)
    tasks.value.forEach((task) => {
      if (finishedJobIds.has(taskJobId(task))) next.delete(task.id)
    })
    sessionTaskIds.value = next
    return finishedJobIds.size
  }

  async function persistTasks() {
    if (!ownsTaskHistory || !initialized.value || savedHistoryVersion === historyVersion) return
    if (historySave) {
      if (historySave.version === historyVersion) return historySave.promise
      // The original caller handles its write failure. Capture only the newest
      // state after that write settles, including changes made while waiting.
      await historySave.promise.catch(() => undefined)
      return persistTasks()
    }
    const version = historyVersion
    // Only a full desktop save with unfinished tasks opens a checkpoint series.
    // Membership changes and batch completion invalidate it before the next write.
    const patch = historyRevision !== undefined
    const history = patch
      ? Array.from(checkpointTasks.values())
      : compactWorkbenchTasks(toRaw(tasks.value).map(toRaw))
    if (!patch && supportsTaskHistoryPatches() && history.some(task => !isTerminalTaskStatus(task.status))) {
      historyRevision = createRunId('history')
    }
    const promise = saveAppStore(patch ? 'task-history-patch' : 'task-history', {
      revision: historyRevision,
      tasks: history.map(task => ({
        ...task,
        // Configuration, including shared workbench inputs, stays in the snapshot.
        runConfig: patch ? undefined : task.runConfig,
        logs: task.logs.slice(-120),
      })),
    } satisfies PersistedTaskState)
    // New events during I/O belong to the next version, even for the same file.
    checkpointTasks.clear()
    historySave = { version, promise }
    try {
      await promise
      savedHistoryVersion = version
    } catch (error) {
      historyRevision = undefined
      throw error
    } finally {
      if (historySave?.promise === promise) historySave = undefined
    }
  }

  function clearHistoryTimers() {
    if (saveTimer) clearTimeout(saveTimer)
    if (progressPersistTimer) clearTimeout(progressPersistTimer)
    saveTimer = progressPersistTimer = null
  }

  function savePendingHistory() {
    clearHistoryTimers()
    void persistTasks().catch(error => studioLog.warn('Failed to persist task history', error))
  }

  function queuePersist() {
    if (!initialized.value || !ownsTaskHistory) return
    historyRevision = undefined
    historyVersion++
    if (!saveTimer) saveTimer = setTimeout(savePendingHistory, 120)
  }

  // Running logs, progress and intermediate batch results share one snapshot.
  // Submission, batch completion, cancellation and explicit edits save sooner.
  function queueHistoryCheckpoint(task: SeparationTask) {
    if (!initialized.value || !ownsTaskHistory) return
    if (historyRevision) checkpointTasks.set(task.id, toRaw(task))
    historyVersion++
    if (saveTimer || progressPersistTimer) return
    progressPersistTimer = setTimeout(savePendingHistory, 3000)
  }

  if (ownsTaskHistory) {
    onScopeDispose(clearHistoryTimers)
    // Cancellation and editor shutdown run first. Join an identical write or enqueue the newer snapshot.
    onScopeDispose(registerWindowCloseGuard(async () => {
      if (!initialized.value) return
      // A failed removal restores its records after the underlying write rejects.
      // Finish that rollback before capturing the final snapshot.
      if (pendingResultRemovals.size) await Promise.allSettled(pendingResultRemovals)
      clearHistoryTimers()
      try {
        await persistTasks()
      } catch (error) {
        throw new WindowClosePersistenceError(error)
      }
    }, -110))
  }

  async function initialize() {
    if (initialized.value) return
    const [stored, separateStored] = await Promise.all([
      loadAppStore<PersistedTaskState>('task-history'),
      loadAppStore<PersistedSeparateState>('separate-state'),
    ])
    if (stored?.tasks) restoreWorkbenchBatch(stored.tasks)
    const normalizedConfigs = new WeakMap<SeparationRunConfig, SeparationRunConfig>()
    // Older versions retained result-page deletions as hidden task records.
    tasks.value = (stored?.tasks || []).filter(task => !task.resultHidden).map((task) => normalizeTask(task, windowsPaths.value, normalizedConfigs))
    activeTaskId.value = tasks.value[0]?.id || null
    separateRunMode.value = 'model'
    ensembleEnabled.value = separateStored?.ensembleEnabled === true
    ensembleModels.value = Array.isArray(separateStored?.ensembleModels)
      ? separateStored.ensembleModels.map(item => String(item || '').trim()).filter(Boolean)
      : []
    ensembleStem.value = String(separateStored?.ensembleStem || '')
    ensembleModelStems.value = Object.fromEntries(
      Object.entries(separateStored?.ensembleModelStems || {}).flatMap(([name, value]) => {
        const stem = String(value || '').trim()
        return stem ? [[name, stem]] : []
      }),
    )
    ensembleType.value = String(separateStored?.ensembleType || 'avg_wave')
    ensembleWeights.value = Object.fromEntries(
      Object.entries(separateStored?.ensembleWeights || {}).flatMap(([name, value]) => {
        const weight = Number(value)
        return Number.isFinite(weight) && weight >= 0 ? [[name, weight]] : []
      }),
    )
    separateOutputLayout.value = normalizeOutputLayout(separateStored?.outputLayout)
    separateOutputNamingTemplate.value = String(separateStored?.outputNamingTemplate || '%index%_%filename%_%stem%')
    separateCustomStemOrder.value = Array.isArray(separateStored?.customStemOrder)
      ? separateStored.customStemOrder.map(item => String(item || '').trim()).filter(Boolean)
      : []
    modelListViewMode.value = separateStored?.modelListViewMode === 'list' ? 'list' : 'card'
    modelListSortMode.value = ['recent', 'favorite', 'name-asc', 'name-desc'].includes(String(separateStored?.modelListSortMode))
      ? separateStored?.modelListSortMode as ModelListSortMode
      : 'usage'
    modelListPageSize.value = normalizePageSize(separateStored?.modelListPageSize, SEPARATE_MODEL_PAGE_SIZES, 12)
    restoreParameterPreferences(separateStored)
    legacyParameterBackup.value = Object.fromEntries(Object.entries(separateStored?.legacyParameterBackup || {}).map(([name, value]) => [name, normalizePersistedModelState(value)]))
    legacyParameterChoices.value = Object.fromEntries(Object.entries(separateStored?.legacyParameterChoices || {}).filter(([, value]) => value === 'keep' || value === 'import'))
    if ((separateStored?.version || 1) < 2) {
      for (const [name, value] of Object.entries(separateStored?.inferenceParamsByModel || {})) {
        const legacy = normalizePersistedModelState(value)
        const { selectedStems: _stems, selectedStemsCleared: _cleared, ...numbers } = legacy
        if (Object.keys(numbers).length) legacyParameterBackup.value[name] = numbers
      }
    }
    persistedSeparateModelState.value = Object.fromEntries(
      Object.entries(separateStored?.inferenceParamsByModel || {})
        .map(([name, value]) => {
          const normalized = normalizePersistedModelState(value)
          const state: PersistedSeparateModelState = {}
          if (Array.isArray(normalized.selectedStems)) state.selectedStems = [...normalized.selectedStems]
          if (typeof normalized.selectedStemsCleared === 'boolean') state.selectedStemsCleared = normalized.selectedStemsCleared
          return [name, state]
        }),
    )
    initialized.value = true
    if ((separateStored?.version || 1) < 2 && Object.keys(legacyParameterBackup.value).length) await saveAppStore('separate-state', separateStateSnapshot())
    if (stored?.tasks?.some(task => task.resultHidden)) queuePersist()
  }

  watch(
    [separateRunMode, ensembleEnabled, ensembleModels, ensembleStem, ensembleModelStems, ensembleType, ensembleWeights,
      separateOutputLayout, separateOutputNamingTemplate, separateCustomStemOrder, modelListViewMode, modelListSortMode, modelListPageSize],
    () => {
      if (applyingModelDefaults) return
      queueSeparateStatePersist()
    },
    { deep: true },
  )

  watch(
    [selectedStems, selectedStemsCleared],
    () => {
      if (applyingModelDefaults) return
      const modelStore = useModelStore()
      if (modelStore.selectedModel) saveCurrentModelState(modelStore.selectedModel)
      else queueSeparateStatePersist()
    },
    { deep: true },
  )

  watch(() => useSettingsStore().maxConcurrentSeparations, () => {
    scheduleQueue()
  })

  const workbenchTaskListeners = new Set<(task: SeparationTask) => void>()

  function watchWorkbenchTasks(notify: (taskId?: string) => void, workflowId: string) {
    const onUpdate = (task: SeparationTask) => {
      if (task.runConfig?.workflowId === workflowId) notify(task.id)
    }
    workbenchTaskListeners.add(onUpdate)
    // Only a change to the list needs a full snapshot. File updates are sent
    // by touch(), without recursively observing logs, bindings or node data.
    const stop = watch(
      () => tasks.value.filter(task => task.runConfig?.workbench && task.runConfig.workflowId === workflowId),
      (items, previous) => {
        if (items.length !== previous.length || items.some((item, index) => item !== previous[index])) notify()
      },
    )
    return () => {
      stop()
      workbenchTaskListeners.delete(onUpdate)
    }
  }

  function touch(task: SeparationTask) {
    task.updatedAt = Date.now()
    if (task.runConfig?.workbench) {
      for (const listener of workbenchTaskListeners) listener(task)
    }
  }

  function applySelectedModelDefaults(
    baseDefaults: ModelDefaultInferenceParams | undefined,
    modelType?: string | null,
    saved?: PersistedSeparateModelState,
    modelOverrides?: ModelDefaultInferenceParams,
    _options: { force?: boolean } = {},
  ) {
    const store = useModelStore()
    const name = store.selectedModel
    const info = store.selectedInfo?.name === name ? store.selectedInfo : store.models.find(item => item.name === name)
    selectedModelDefaults.value = baseDefaults ? { ...baseDefaults } : {}
    selectedModelOverrides.value = modelOverrides ? { ...modelOverrides } : {}
    selectedModelType.value = modelType ?? null
    selectedParameterMetadata.value = info?.inferenceParamMeta?.resolution
    selectedModelUiDefaults.value = { ...(baseDefaults || {}), ...(modelOverrides || {}) }
    if (selectedParameterModel.value !== name) {
      applyingModelDefaults = true
      selectedStems.value = Array.isArray(saved?.selectedStems) ? [...saved.selectedStems] : []
      selectedStemsCleared.value = saved?.selectedStemsCleared === true
      selectedParameterModel.value = name
      void nextTick(() => { applyingModelDefaults = false })
    }
    syncResolvedParameterInputs()
  }

  function syncResolvedParameterInputs() {
    const result = selectedParameterResolution.value
    const p = result.parameters
    const fallback = applyModelDefaultsToUi(selectedModelUiDefaults.value as ModelDefaultInferenceParams, selectedModelType.value)
    batch_size.value = typeof p.batch_size === 'number' ? p.batch_size : fallback.batch_size ?? 1
    overlap_size.value = typeof p.overlap_size === 'number' ? p.overlap_size : fallback.overlap_size ?? 0
    num_overlap.value = 0
    chunk_size.value = typeof p.chunk_size === 'number' ? p.chunk_size : fallback.chunk_size ?? 0
    standardize.value = typeof p.standardize === 'boolean' ? p.standardize : fallback.standardize ?? false
    normalize.value = typeof p.normalize === 'boolean' ? p.normalize : fallback.normalize ?? false
    window_size.value = typeof p.window_size === 'number' ? p.window_size : fallback.window_size ?? 0
    aggression.value = typeof p.aggression === 'number' ? p.aggression : fallback.aggression ?? 0
    enable_post_process.value = p.enable_post_process === true
    post_process_threshold.value = typeof p.post_process_threshold === 'number' ? p.post_process_threshold : fallback.post_process_threshold ?? 0
    high_end_process.value = p.high_end_process === true
  }
  watch(selectedParameterResolution, syncResolvedParameterInputs, { deep: true })

  function restoreParameterPreferences(stored: PersistedSeparateState | null) {
    parameterMode.value = stored?.parameterMode === 'custom' ? 'custom' : 'model'
    customParameterIntent.value = normalizeCustomParameterIntent(stored?.customParameterIntent)
    // Migrate a legacy enabled setting into the custom profile only.
    ttaOverride.value = typeof stored?.ttaOverride === 'boolean' ? stored.ttaOverride
      : stored?.ttaOverride === undefined && stored?.useTta ? true : undefined
  }

  let preferenceRefresh = 0
  async function refreshParameterPreferences() {
    if (isMainTaskOwner()) return
    const request = ++preferenceRefresh
    const stored = await loadAppStore<PersistedSeparateState>('separate-state')
    if (request !== preferenceRefresh) return
    restoreParameterPreferences(stored)
    await useModelStore().refreshInferencePreferences()
  }

  async function applyParameterSettings(mode: ParameterMode, intent: CustomParameterIntent, tta?: boolean) {
    const candidate = JSON.parse(JSON.stringify(intent)) as CustomParameterIntent
    if (separateRunMode.value === 'model') {
      const store = useModelStore()
      const resolutions = ensembleEnabled.value ? ensembleModels.value.map(name => {
        const entry = store.selectedInfo?.name === name ? store.selectedInfo : store.models.find(item => item.name === name)
        return resolveParameters(entry?.inferenceParamMeta?.resolution, store.getModelInferenceOverrides(name), mode, candidate)
      }) : [resolveParameters(selectedParameterMetadata.value, selectedModelOverrides.value, mode, candidate)]
      const hasTarget = ensembleEnabled.value ? ensembleModels.value.length > 0 : Boolean(store.selectedModel)
      for (const resolution of resolutions) {
        const issue = resolution.issues.find(item => hasTarget || item.code !== 'metadataUnavailable')
        if (issue) throw new Error(i18n.global.t(`parameterEditor.error.${issue.code}`, { field: issue.key }))
      }
    }
    const previous = separateStateSnapshot()
    parameterMode.value = mode
    customParameterIntent.value = normalizeCustomParameterIntent(candidate)
    ttaOverride.value = tta
    try {
      await saveAppStore('separate-state', separateStateSnapshot())
    } catch (error) {
      restoreParameterPreferences(previous)
      throw error
    }
    if (isTauriRuntime()) void emit('pymss://inference-preferences-changed').catch(error => studioLog.warn('Failed to broadcast inference preferences', error))
  }

  function pendingLegacyParameters(name: string) {
    return legacyParameterChoices.value[name] ? undefined : legacyParameterBackup.value[name]
  }

  function previewLegacyParameters(name: string) {
    const store = useModelStore()
    const entry = store.selectedInfo?.name === name ? store.selectedInfo : store.models.find(item => item.name === name)
    const meta = entry?.inferenceParamMeta?.resolution
    if (!meta) return undefined
    const archived = legacyParameterBackup.value[name] || {}
    const numeric: ModelDefaultInferenceParams = {}
    for (const [key, value] of Object.entries(archived)) {
      // Historical boolean semantics are ambiguous; leave those values in the archive.
      if (typeof value !== 'number' || !Number.isFinite(value) || !Object.prototype.hasOwnProperty.call(meta.defaults, key) && key !== 'num_overlap') continue
      if (value < 0 || (value === 0 && !['aggression', 'post_process_threshold'].includes(key))) continue
      if (meta.capabilities[key]?.kind === 'fixed' || meta.capabilities[key]?.kind === 'unsupported') continue
      Object.assign(numeric, { [key]: value })
    }
    const overrides = { ...numeric, ...store.getModelInferenceOverrides(name) }
    const current = resolveParameters(meta, store.getModelInferenceOverrides(name), 'model', {})
    const imported = resolveParameters(meta, overrides, 'model', {})
    return { fingerprint: meta.fingerprint, archived, overrides, current, imported }
  }

  async function resolveLegacyParameters(name: string, choice: 'keep' | 'import') {
    if (!pendingLegacyParameters(name)) return
    // Persist the untouched archive before widening any old setting's scope.
    await saveAppStore('separate-state', separateStateSnapshot())
    if (choice === 'import') {
      const store = useModelStore()
      const reviewed = previewLegacyParameters(name)
      const revision = store.modelInferenceRevision
      const refreshed = await store.ensureModelMetadata(name, true)
      if (reviewed && (reviewed.fingerprint !== refreshed.inferenceParamMeta?.resolution?.fingerprint || revision !== store.modelInferenceRevision)) throw new Error(i18n.global.t('parameterEditor.parametersChanged'))
      const preview = previewLegacyParameters(name)
      if (!preview) throw new Error(i18n.global.t('parameterEditor.metadataUnavailable'))
      if (preview.imported.issues.length) throw new Error(i18n.global.t(`parameterEditor.error.${preview.imported.issues[0]!.code}`, { field: preview.imported.issues[0]!.key }))
      await store.replaceModelInferenceOverridesBatch([{ name, overrides: preview.overrides }], store.modelInferenceRevision)
    }
    const previous = legacyParameterChoices.value
    legacyParameterChoices.value = { ...previous, [name]: choice }
    try { await saveAppStore('separate-state', separateStateSnapshot()) }
    catch (error) { legacyParameterChoices.value = previous; throw error }
  }

  async function prepareInferenceEntry(
    name: string,
    context = cloneWorkflow(parameterContext.value),
  ): Promise<{ info: ModelEntry; snapshot: ResolvedInferenceSnapshot }> {
    if (pendingLegacyParameters(name)) throw new Error(i18n.global.t('parameterEditor.migrationRequired'))
    const store = useModelStore()
    const revision = store.modelInferenceRevision
    const { mode, intent } = context
    const tta = effectiveTtaOverride(mode, context.ttaOverride)
    const library = JSON.parse(JSON.stringify(store.getModelInferenceOverrides(name) || {})) as ModelDefaultInferenceParams
    const info = await store.ensureModelMetadata(name, true)
    if (revision !== store.modelInferenceRevision) throw new Error(i18n.global.t('parameterEditor.parametersChanged'))
    const meta = info.inferenceParamMeta?.resolution
    if (!meta) throw new Error(i18n.global.t('parameterEditor.metadataUnavailable'))
    const resolved = resolveParameters(meta, library, mode, intent)
    if (resolved.issues.length) throw new Error(i18n.global.t(`parameterEditor.error.${resolved.issues[0]!.code}`, { field: resolved.issues[0]!.key }))
    const snapshot = createInferenceSnapshot(meta, resolved, mode, intent, tta ?? false)
    snapshot.sources.enable_tta = tta !== undefined ? 'custom' : 'runtime-default'
    return { info, snapshot }
  }

  async function prepareInferenceSnapshot(name: string, context = cloneWorkflow(parameterContext.value)): Promise<ResolvedInferenceSnapshot> {
    return (await prepareInferenceEntry(name, context)).snapshot
  }

  async function prepareInferenceSnapshots(names: string[]) {
    const revision = useModelStore().modelInferenceRevision
    const context = cloneWorkflow(parameterContext.value)
    const result: Record<string, ResolvedInferenceSnapshot> = {}
    for (let index = 0; index < names.length; index += 4) {
      const group = await Promise.all(names.slice(index, index + 4).map(async name => [name, await prepareInferenceSnapshot(name, context)] as const))
      for (const [name, snapshot] of group) result[name] = snapshot
    }
    if (revision !== useModelStore().modelInferenceRevision) throw new Error(i18n.global.t('parameterEditor.parametersChanged'))
    return result
  }

  function getCurrentUiInferenceDefaults() {
    const defaults = Object.fromEntries(
      Object.entries(selectedModelUiDefaults.value).map(([key, value]) => [key, value === null ? undefined : value]),
    ) as ModelDefaultInferenceParams
    return applyModelDefaultsToUi(defaults, selectedModelType.value)
  }

  function restoreInferenceNumberFallback(field: InferenceNumberField) {
    if (!ZERO_AS_UNSET_FIELDS.has(field)) return
    const defaults = getCurrentUiInferenceDefaults()
    const nextValue = defaults[field]
    if (typeof nextValue !== 'number' || !Number.isFinite(nextValue)) return
    switch (field) {
      case 'batch_size':
        if (normalizeEditableNumberValue(batch_size.value, { zeroMeansUnset: true }) === null) batch_size.value = nextValue
        break
      case 'overlap_size':
        if (normalizeEditableNumberValue(overlap_size.value, { zeroMeansUnset: true }) === null) overlap_size.value = nextValue
        break
      case 'num_overlap':
        if (normalizeEditableNumberValue(num_overlap.value, { zeroMeansUnset: true }) === null) num_overlap.value = nextValue
        break
      case 'chunk_size':
        if (normalizeEditableNumberValue(chunk_size.value, { zeroMeansUnset: true }) === null) chunk_size.value = nextValue
        break
      case 'window_size':
        if (normalizeEditableNumberValue(window_size.value, { zeroMeansUnset: true }) === null) window_size.value = nextValue
        break
      case 'aggression':
      case 'post_process_threshold':
        break
    }
  }

  function normalizeInferenceInputsBeforeSubmit() {
    restoreInferenceNumberFallback('batch_size')
    restoreInferenceNumberFallback('overlap_size')
    restoreInferenceNumberFallback('num_overlap')
    restoreInferenceNumberFallback('chunk_size')
    restoreInferenceNumberFallback('window_size')
  }

  function appendTaskLogs(task: SeparationTask, lines: LogEntry | LogEntry[]) {
    const settings = useSettingsStore()
    const values = Array.isArray(lines) ? lines : [lines]
    let existingIds: Set<string> | null = null
    const singleStructured = values.length === 1 && typeof values[0] !== 'string'
    const normalized: LogEntry[] = []
    for (const line of values) {
      if (typeof line === 'string') {
        for (const piece of line.split(/\r?\n/)) {
          const trimmed = piece.trimEnd()
          if (trimmed) normalized.push(trimmed)
        }
        continue
      }
      if (!line.legacy) {
        if (singleStructured) {
          if (task.logs.some(previous => typeof previous !== 'string' && previous.id === line.id)) continue
        } else {
          if (!existingIds) {
            existingIds = new Set<string>()
            for (const previous of task.logs) {
              if (typeof previous !== 'string') existingIds.add(previous.id)
            }
          }
          if (existingIds.has(line.id)) continue
          existingIds.add(line.id)
        }
      }
      normalized.push(line)
    }
    if (!normalized.length) return false
    task.logs.push(...normalized)
    const limit = getLogLimit(settings.developerMode)
    if (task.logs.length > limit) task.logs.splice(0, task.logs.length - limit)
    touch(task)
    // Terminal events decide when to save after checking the rest of the batch.
    if (!isTerminalTaskStatus(task.status)) queueHistoryCheckpoint(task)
    return true
  }

  function maxConcurrentSeparations() {
    const settings = useSettingsStore()
    return normalizeConcurrentSeparations(settings.maxConcurrentSeparations)
  }

  function buildRunConfig(inferenceParams: Record<string, unknown>, modelType?: string | null, outputLayout: OutputLayout = 'folders', outputNaming?: OutputNamingConfig): SeparationRunConfig {
    const settings = useSettingsStore()
    const app = useAppStore()
    const runtimeDevice = settings.getRuntimeDeviceConfig(app.envInfo)
    return {
      runMode: 'model',
      modelDir: settings.modelDir || null,
      downloadSource: settings.downloadSource,
      downloadMethod: settings.downloadMethod,
      modelType: modelType ?? null,
      outputLayout,
      outputNaming: normalizeOutputNaming(outputNaming),
      device: runtimeDevice.device,
      deviceIds: runtimeDevice.deviceIds,
      outputFormat: settings.defaultFormat,
      selectedStems: [...selectedStems.value],
      useTta: useTta.value,
      debug: settings.developerMode,
      audioParams: settings.getAudioParams(),
      inferenceParamsVersion: CURRENT_INFERENCE_PARAMS_VERSION,
      inferenceParams: { ...inferenceParams },
    }
  }

  function applyInferenceSnapshot(config: SeparationRunConfig, snapshot: ResolvedInferenceSnapshot) {
    config.inferenceParams = { ...snapshot.parameters }
    config.inferenceParamsVersion = RESOLVED_INFERENCE_PARAMS_VERSION
    config.resolvedInference = snapshot
    config.useTta = snapshot.useTta
  }

  function workflowModelInferenceParams(definition: Record<string, unknown>) {
    if (detectWorkflowFormat(definition) !== 'simple' || !Array.isArray(definition.steps)) {
      return {} as Record<string, Record<string, unknown>>
    }
    const modelStore = useModelStore()
    const result: Record<string, Record<string, unknown>> = {}
    for (const value of definition.steps) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue
      const step = value as Record<string, unknown>
      const modelName = String(step.model || '').trim()
      if (!modelName || result[modelName]) continue
      const entry = modelStore.models.find(item => (
        item.name.localeCompare(modelName, undefined, { sensitivity: 'accent' }) === 0
        || item.aliases?.some(alias => alias.localeCompare(modelName, undefined, { sensitivity: 'accent' }) === 0)
      ))
      const overrides = modelStore.getModelInferenceOverrides(entry?.name || modelName)
      if (!overrides) continue
      const stepModelType = typeof step.model_type === 'string' ? step.model_type.trim() : ''
      const modelType = String(stepModelType || entry?.modelType || '').trim().toLowerCase()
      const allowed = new Set<keyof ModelDefaultInferenceParams>(modelType === 'vr'
        ? ['batch_size', 'window_size', 'aggression', 'enable_post_process', 'post_process_threshold', 'high_end_process', 'normalize']
        : ['batch_size', 'overlap_size', 'chunk_size', 'standardize', 'normalize'])
      const compatible = Object.fromEntries(
        Object.entries(overrides).filter(([key, value]) => {
          if (!allowed.has(key as keyof ModelDefaultInferenceParams)) return false
          if (['batch_size', 'overlap_size', 'chunk_size', 'window_size'].includes(key)) {
            return typeof value === 'number' && Number.isFinite(value) && value > 0
          }
          return true
        }),
      )
      if (Object.keys(compatible).length) result[modelName] = compatible
    }
    return result
  }

  function buildWorkflowRunConfig(workflow: WorkflowEntry, outputLayout: OutputLayout = 'folders', outputNaming?: OutputNamingConfig): SeparationRunConfig {
    const settings = useSettingsStore()
    const app = useAppStore()
    const runtimeDevice = settings.getRuntimeDeviceConfig(app.envInfo)
    const defaults = resolveWorkflowRuntimeDefaults(workflow.definition, {
      device: runtimeDevice.device,
      outputFormat: settings.defaultFormat || 'wav',
      modelDir: settings.modelDir || null,
    })
    return {
      runMode: 'workflow',
      modelDir: defaults.modelDir,
      downloadSource: settings.downloadSource,
      downloadMethod: settings.downloadMethod,
      workflowId: workflow.id,
      workflowName: workflow.name,
      workflowDefinition: prepareWorkflowDefinitionForRun(
        workflow.definition,
        {
          device: defaults.device,
          outputFormat: defaults.outputFormat,
          modelInferenceParams: workflowModelInferenceParams(workflow.definition),
        },
      ),
      outputLayout,
      outputNaming: normalizeOutputNaming(outputNaming),
      device: defaults.device,
      deviceIds: defaults.device === runtimeDevice.device || defaults.device === 'auto' ? runtimeDevice.deviceIds : [0],
      outputFormat: defaults.outputFormat,
      selectedStems: [],
      useTta: useTta.value,
      debug: settings.developerMode,
      audioParams: settings.getAudioParams(),
      inferenceParamsVersion: CURRENT_INFERENCE_PARAMS_VERSION,
      inferenceParams: {},
    }
  }

  async function prepareWorkflowParameterPlan(
    targets: ReturnType<typeof workflowParameterTargets>,
    { modelDir, downloadMethod, downloadSource }: Pick<SeparationRunConfig, 'modelDir' | 'downloadMethod' | 'downloadSource'>,
    purpose: 'run' | 'comfy-export' = 'run',
  ) {
    if (!targets.length) return undefined
    const store = useModelStore()
    const revision = store.modelInferenceRevision
    const portable = purpose === 'comfy-export'
    const context: WorkflowParameterContext = portable ? { mode: 'model', intent: {} } : cloneWorkflow(parameterContext.value)
    const plan: ComfyExportParameterPlan = { version: 1, context, nodes: Object.create(null) }
    const byModel = new Map<string, { entry: ModelEntry | undefined; targets: typeof targets }>()
    for (const target of targets) {
      const entry = findWorkflowModel(store.models, target)
      const identity = JSON.stringify([entry?.name || target.model, target.modelPath, target.configPath, target.modelType, target.modelDir || modelDir])
      const group = byModel.get(identity)
      if (group) group.targets.push(target)
      else byModel.set(identity, { entry, targets: [target] })
    }
    const groups = [...byModel.values()]
    for (let index = 0; index < groups.length; index += 4) {
      await Promise.all(groups.slice(index, index + 4).map(async ({ entry, targets: modelTargets }) => {
        const first = modelTargets[0]!
        const name = entry?.name || first.model
        const library = portable ? undefined : store.getModelInferenceOverrides(name)
        let metadata = await store.getWorkflowParameterMetadata(first, modelDir)
        if (portable && metadata.missingCatalogConfig) {
          throw new Error(`${first.label || first.id} · ${name}: ${i18n.global.t('workflows.comfyExportMissingConfig')}`)
        }
        const canDownload = downloadMethod && downloadMethod !== 'never'
        const downloadable = metadata.missingCatalogConfig && canDownload
          ? modelTargets.find(target => target.downloadMissing) : undefined
        if (downloadable) {
          try {
            metadata = await store.getWorkflowParameterMetadata({
              ...downloadable, downloadSource: downloadable.downloadSource || downloadSource,
            }, modelDir, true)
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            throw new Error(`${downloadable.label || downloadable.id} · ${name}: ${message}`)
          }
        }
        for (const target of modelTargets) {
          const node = resolveWorkflowNode(target, metadata.resolution, library, context)
          const issue = node.issues[0]
          if (issue) throw new Error(`${node.label || node.id} · ${name}: ${i18n.global.t(`parameterEditor.error.${issue.code}`, { field: issue.key })}`)
          // Comfy requires a numeric widget even when Legacy Demucs/TasNet ignores batch size.
          if (portable && metadata.resolution?.capabilities.batch_size?.kind === 'unsupported') {
            node.parameters.batch_size = 1
          }
          const modelDefaultOverlap = metadata.resolution?.defaults.overlap_size
          plan.nodes[node.id] = portable && typeof modelDefaultOverlap === 'number' ? { ...node, modelDefaultOverlap } : node
        }
      }))
    }
    if (!portable && revision !== store.modelInferenceRevision) throw new Error(i18n.global.t('parameterEditor.parametersChanged'))
    return plan
  }

  function markTaskFinished(task: SeparationTask, at = Date.now()) {
    const firstCompletion = task.finishedAt == null
    task.finishedAt = at
    const startedAt = task.startedAt ?? (task.batchStartedAt ? at : task.createdAt)
    task.durationMs = Math.max(0, at - startedAt)
    if (!firstCompletion || !initialized.value || !isMainTaskOwner() || !isTauriRuntime()) return

    const settings = useSettingsStore()
    if (!settings.taskSystemNotifications || !settings.appPaths?.systemNotificationSupported) return

    const batch = jobsById.value.get(taskJobId(task))?.members
    if (!batch || batch.some(item => !isTerminalTaskStatus(item.status))) return
    const done = batch.filter(item => item.status === 'done').length
    const failed = batch.filter(item => item.status === 'failed').length
    if (!done && !failed) return

    const { title, body } = describeTaskReminder(task.runConfig?.runMode ?? 'model', {
      done, failed, cancelled: batch.length - done - failed,
    })
    void showTaskNotification(title, body).catch(error => studioLog.warn('Unable to show task notification', error))
  }

  async function prepareComfyExportParameters(definition: Record<string, unknown>) {
    const settings = useSettingsStore()
    const targets = workflowParameterTargets(definition).filter(target =>
      target.inheritedBatchSourceId !== undefined || Object.keys(target.overrides).length > 0)
    const { modelDir } = resolveWorkflowRuntimeDefaults(definition, {
      modelDir: settings.modelDir || null, device: 'auto', outputFormat: settings.defaultFormat,
    })
    return prepareWorkflowParameterPlan(targets, { modelDir, downloadMethod: 'never', downloadSource: settings.downloadSource }, 'comfy-export')
  }

  function resolveTaskOutputPath(jobOutput: string, input: string, resultId: string, outputLayout: OutputLayout) {
    return outputLayout === 'flat'
      ? jobOutput
      : joinOutputPath(jobOutput, inputStemSegment(input, resultId, windowsPaths.value), windowsPaths.value)
  }

  function createQueuedTask(input: string, model: string, inferenceParams: Record<string, unknown>, modelType?: string | null, jobId?: string, jobOutput?: string, outputLayout: OutputLayout = 'folders', outputNaming?: OutputNamingConfig, batchIndex?: number, preparedConfig?: SeparationRunConfig, audioTracks?: number[], sharePreparedConfig = false) {
    const settings = useSettingsStore()
    const id = createRunId('sep')
    const resultId = createRunId('result')
    const resolvedJobOutput = jobOutput || resolveOutputDirectory(settings.outputDir, undefined, windowsPaths.value)
    const runConfig = preparedConfig
      ? (sharePreparedConfig ? markRaw(preparedConfig) : markRaw(JSON.parse(JSON.stringify(preparedConfig))))
      : markRaw(buildRunConfig(inferenceParams, modelType, outputLayout, outputNaming))
    const task: SeparationTask = {
      id,
      jobId,
      resultId,
      ...(typeof batchIndex === 'number' && Number.isSafeInteger(batchIndex) && batchIndex >= 0 ? { batchIndex } : {}),
      model,
      input,
      ...(audioTracks ? { audioTracks: [...audioTracks] } : {}),
      jobOutput: resolvedJobOutput,
      output: resolveTaskOutputPath(resolvedJobOutput, input, resultId, outputLayout),
      status: 'queued',
      message: 'Queued',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      progress: STAGE_META.queued.progress,
      stageLabel: STAGE_META.queued.label,
      files: [],
      outputs: [],
      logs: [localLogRecord('Queued', 'task.queued', 'info', { taskId: id })],
      runConfig,
    }
    return task
  }

  function createQueuedWorkflowTask(input: string, workflow: WorkflowEntry, jobId?: string, jobOutput?: string, outputLayout: OutputLayout = 'folders', outputNaming?: OutputNamingConfig, batchIndex?: number, preparedConfig?: SeparationRunConfig, sharePreparedConfig = false) {
    const settings = useSettingsStore()
    const id = createRunId('wf')
    const resultId = createRunId('result')
    const resolvedJobOutput = jobOutput || resolveOutputDirectory(settings.outputDir, undefined, windowsPaths.value)
    const runConfig = preparedConfig
      ? (sharePreparedConfig ? markRaw(preparedConfig) : markRaw(copyWorkflowRunConfig(preparedConfig)))
      : markRaw(buildWorkflowRunConfig(workflow, outputLayout, outputNaming))
    const task: SeparationTask = {
      id,
      jobId,
      resultId,
      ...(typeof batchIndex === 'number' && Number.isSafeInteger(batchIndex) && batchIndex >= 0 ? { batchIndex } : {}),
      model: workflow.name,
      input,
      jobOutput: resolvedJobOutput,
      output: resolveTaskOutputPath(resolvedJobOutput, input, resultId, outputLayout),
      status: 'queued',
      message: 'Queued',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      progress: STAGE_META.queued.progress,
      stageLabel: STAGE_META.queued.label,
      files: [],
      outputs: [],
      logs: [localLogRecord(`Queued workflow: ${workflow.name}`, 'task.queued', 'info', { taskId: id })],
      runConfig,
    }
    return task
  }

  function enqueueTasks(items: SeparationTask[]) {
    if (!items.length) return
    // History is newest first. Keep the caller's array in source order.
    tasks.value.unshift(...[...items].reverse())
    rememberSessionTasks(items)
    activeTaskId.value = items[items.length - 1].id
    queuePersist()
    scheduleQueue()
  }

  async function startQueuedTask(taskId: string) {
    const task = getTaskById(taskId)
    if (!task || task.status !== 'queued') return false
    rememberSessionTasks([task])
    const settings = useSettingsStore()
    const config = task.runConfig || buildRunConfig({})
    const { modelDir = settings.modelDir || null } = config
    setTaskStatus(task, 'preparing', 'Preparing task')
    queuePersist()
    try {
      if ((config.inferenceParamsVersion || 0) > RESOLVED_INFERENCE_PARAMS_VERSION) throw new Error(i18n.global.t('parameterEditor.futureProtocol'))
      if (config.runMode === 'workflow') {
        if (detectWorkflowFormat(config.workflowDefinition) === 'graph' && !countWorkflowSaveOutputs(config.workflowDefinition!)) {
          workflowMetadataWaits.add(task.id)
          try { await useWorkflowNodeStore().load() }
          finally { workflowMetadataWaits.delete(task.id) }
          if (getTaskById(task.id)?.status !== 'preparing') return false
        }
        validateWorkflowRunConfig(config)
        await invoke<{ taskId: string; started: boolean }>('start_workflow_inference', {
          payload: {
            taskId: task.id,
            workflowName: config.workflowName || task.model,
            workflow: config.workflowDefinition || {},
            resolvedInferences: config.resolvedInferences,
            workflowParameters: config.workflowParameters,
            input: task.input || null,
            ...(config.workbench && !config.workbench.nativeGraph ? { workbench: true, inputs: config.workbench.inputs, workbenchOutputs: config.workbench.outputs } : {}),
            output: config.outputLayout === 'folders' ? (task.jobOutput || task.output) : task.output,
            modelDir,
            source: config.downloadSource || settings.downloadSource,
            downloadMethod: config.downloadMethod || settings.downloadMethod,
            device: config.device,
            deviceIds: config.deviceIds,
            outputFormat: config.outputFormat,
            outputLayout: config.outputLayout,
            outputNaming: config.outputNaming,
            useTta: config.useTta,
            debug: config.debug,
            audioParams: config.audioParams,
          },
        })
        return true
      }
      await invoke<{ taskId: string; started: boolean }>('start_separation', {
        payload: {
          taskId: task.id,
          model: task.model,
          input: task.input,
          audioTracks: task.audioTracks,
          output: config.outputLayout === 'folders' ? (task.jobOutput || task.output) : task.output,
          modelDir,
          download: true,
          source: config.downloadSource || settings.downloadSource,
          downloadMethod: config.downloadMethod || settings.downloadMethod,
          endpoint: null,
          device: config.device,
          deviceIds: config.deviceIds,
          outputFormat: config.outputFormat,
          outputLayout: config.outputLayout,
          outputNaming: config.outputNaming,
          selectedStems: config.selectedStems || [],
          useTta: config.useTta,
          debug: config.debug,
          audioParams: config.audioParams,
          inferenceParamsVersion: config.inferenceParamsVersion ?? CURRENT_INFERENCE_PARAMS_VERSION,
          inferenceParams: config.inferenceParams || {},
          resolvedInference: config.resolvedInference,
        },
      })
      return true
    } catch (err) {
      if (isTerminalTaskStatus(task.status)) return false
      task.status = 'failed'
      task.error = err instanceof Error ? err.message : String(err)
      task.message = task.error
      task.stageLabel = STAGE_META.failed.label
      task.progress = 100
      appendTaskLogs(task, `error: ${task.error}`)
      markTaskFinished(task)
      queuePersist()
      scheduleQueue()
      return false
    }
  }

  function prepareBatch(batchTasks: SeparationTask[], message: string) {
    rememberSessionTasks(batchTasks)
    const batchStartedAt = Date.now()
    for (const task of batchTasks) {
      task.batchStartedAt = batchStartedAt
      setTaskStatus(task, 'preparing', message)
    }
    queuePersist()
  }

  async function startBatchWorker(batchTasks: SeparationTask[]) {
    if (!batchTasks.length || batchTasks.some(task => task.status !== 'queued')) return false
    const settings = useSettingsStore()
    const primary = batchTasks[0]
    const config = primary.runConfig || buildRunConfig({})
    const { modelDir = settings.modelDir || null } = config
    prepareBatch(batchTasks, 'Preparing batch task')
    try {
      await invoke<{ taskId: string; started: boolean }>('start_separation', {
        payload: {
          taskId: primary.id,
          model: primary.model,
          output: primary.jobOutput || primary.output,
          tasks: batchTasks.map((task, index) => ({
            taskId: task.id,
            input: task.input,
            output: task.output,
            inputIndex: index + 1,
            audioTracks: task.audioTracks,
          })),
          modelDir,
          download: true,
          source: config.downloadSource || settings.downloadSource,
          downloadMethod: config.downloadMethod || settings.downloadMethod,
          endpoint: null,
          device: config.device,
          deviceIds: config.deviceIds,
          outputFormat: config.outputFormat,
          outputLayout: config.outputLayout,
          outputNaming: config.outputNaming,
          selectedStems: config.selectedStems || [],
          useTta: config.useTta,
          debug: config.debug,
          audioParams: config.audioParams,
          inferenceParamsVersion: config.inferenceParamsVersion ?? CURRENT_INFERENCE_PARAMS_VERSION,
          inferenceParams: config.inferenceParams || {},
          resolvedInference: config.resolvedInference,
        },
      })
      return true
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      batchTasks.forEach((task) => {
        task.status = 'failed'
        task.error = message
        task.message = message
        task.stageLabel = STAGE_META.failed.label
        task.progress = 100
        appendTaskLogs(task, `error: ${message}`)
        markTaskFinished(task)
      })
      queuePersist()
      scheduleQueue()
      return false
    }
  }

  async function startWorkflowBatchWorker(batchTasks: SeparationTask[]) {
    if (!batchTasks.length || batchTasks.some(task => task.status !== 'queued')) return false
    const settings = useSettingsStore()
    const primary = batchTasks[0]
    const config = primary.runConfig || buildRunConfig({})
    const { modelDir = settings.modelDir || null } = config
    prepareBatch(batchTasks, 'Preparing workflow batch task')
    try {
      if (detectWorkflowFormat(config.workflowDefinition) === 'graph' && !countWorkflowSaveOutputs(config.workflowDefinition!)) {
        for (const task of batchTasks) workflowMetadataWaits.add(task.id)
        try { await useWorkflowNodeStore().load() }
        finally { for (const task of batchTasks) workflowMetadataWaits.delete(task.id) }
        if (batchTasks.some(task => task.status !== 'preparing')) {
          for (const task of batchTasks) {
            if (task.status === 'preparing') {
              task.batchStartedAt = undefined
              setTaskStatus(task, 'queued', 'Queued')
            }
          }
          queuePersist()
          scheduleQueue()
          return false
        }
      }
      for (const task of batchTasks) validateWorkflowRunConfig(task.runConfig || config)
      await invoke<{ taskId: string; started: boolean }>('start_workflow_inference', {
        payload: {
          taskId: primary.id,
          workflowName: config.workflowName || primary.model,
          workflow: config.workflowDefinition || {},
          resolvedInferences: config.resolvedInferences,
          workflowParameters: config.workflowParameters,
          output: primary.jobOutput || primary.output,
          ...(config.workbench && !config.workbench.nativeGraph ? { workbench: true } : {}),
          tasks: batchTasks.map((task, index) => ({
            taskId: task.id,
            input: task.input,
            output: task.output,
            inputIndex: index + 1,
            ...(task.runConfig?.workbench && !task.runConfig.workbench.nativeGraph ? { inputs: task.runConfig.workbench.inputs, workbenchOutputs: task.runConfig.workbench.outputs } : {}),
          })),
          modelDir,
          source: config.downloadSource || settings.downloadSource,
          downloadMethod: config.downloadMethod || settings.downloadMethod,
          device: config.device,
          deviceIds: config.deviceIds,
          outputFormat: config.outputFormat,
          outputLayout: config.outputLayout,
          outputNaming: config.outputNaming,
          useTta: config.useTta,
          debug: config.debug,
          audioParams: config.audioParams,
        },
      })
      return true
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      batchTasks.forEach((task) => {
        if (isTerminalTaskStatus(task.status)) return
        task.status = 'failed'
        task.error = message
        task.message = message
        task.stageLabel = STAGE_META.failed.label
        task.progress = 100
        appendTaskLogs(task, `error: ${message}`)
        markTaskFinished(task)
      })
      queuePersist()
      scheduleQueue()
      return false
    }
  }

  let schedulingQueue = false
  let queueScheduleRequested = false

  function scheduleQueue() {
    // Browser-only previews cannot start a Rust worker. Keep restored queue items
    // intact until the desktop runtime is available instead of failing them on boot.
    if (!isTauriRuntime()) return
    if (!isMainTaskOwner()) return
    if (schedulingQueue) {
      queueScheduleRequested = true
      return
    }
    schedulingQueue = true
    try {
      do {
        queueScheduleRequested = false
        const nextJobs = selectQueuedJobGroups(tasks.value, maxConcurrentSeparations())
        nextJobs.forEach((jobTasks) => {
          if (jobTasks.length === 1) {
            void startQueuedTask(jobTasks[0].id)
            return
          }
          if (jobTasks[0].runConfig?.runMode === 'workflow') {
            void startWorkflowBatchWorker(jobTasks)
          } else {
            void startBatchWorker(jobTasks)
          }
        })
        // Synchronous validation failures request another pass after the current selection is consumed.
      } while (queueScheduleRequested)
    } finally {
      schedulingQueue = false
    }
  }

  function setTaskStatus(task: SeparationTask, status: TaskStatus, message?: string, progress?: number) {
    const settings = useSettingsStore()
    if (TERMINAL_STATUSES.includes(task.status) && !TERMINAL_STATUSES.includes(status)) return
    const meta = STAGE_META[status]
    if (status !== 'queued' && !task.batchStartedAt) markTaskStarted(task)
    task.status = status
    task.stageLabel = meta.label
    task.message = message || meta.label
    if (status !== 'separating') {
      task.progressCurrent = undefined
      task.progressTotal = undefined
      task.progressDetail = undefined
    }
    const nextProgress = progress ?? meta.progress
    const normalizedProgress = Math.min(99, Math.max(0, nextProgress))
    task.progress = status === 'done' || status === 'failed' || status === 'cancelled'
      ? 100
      : status === 'separating'
        ? normalizedProgress
        : Math.max(task.progress || 0, normalizedProgress)
    task.logs.push(localLogRecord(task.message, `task.${status}`, status === 'failed' ? 'error' : 'info', { taskId: task.id }))
    const limit = getLogLimit(settings.developerMode)
    if (task.logs.length > limit) task.logs.splice(0, task.logs.length - limit)
    touch(task)
    if (isTerminalTaskStatus(status)) {
      markTaskFinished(task, task.updatedAt)
      queuePersist()
    } else {
      queueHistoryCheckpoint(task)
    }
  }

  function handleWorkerEvent(event: any) {
    const taskId = event?.taskId
    if (!taskId) return
    const task = getTaskById(taskId)
    if (!task) return
    if (event.type === 'task_started') {
      if (isTerminalTaskStatus(task.status)) return
      // Workflow batches start each file separately. Model batches announce
      // all inputs up front and only enter 'separating' when that file runs.
      if (task.batchStartedAt && task.runConfig?.runMode === 'workflow') {
        markTaskStarted(task, workerEventTime(event.timestamp))
      }
      setTaskStatus(task, 'preparing', 'Task started', 6)
    } else if (event.type === 'task_stage') {
      if (isTerminalTaskStatus(task.status)) return
      const stage = normalizeStatus(event.payload?.stage)
      if (task.batchStartedAt && stage === 'separating') markTaskStarted(task, workerEventTime(event.timestamp))
      setTaskStatus(task, stage, event.payload?.message || STAGE_META[stage].label, event.payload?.progress)
    } else if (event.type === 'workflow_node_parameters') {
      const actual = event.payload
      if (!actual || !Object.hasOwn(task.runConfig?.workflowParameters?.nodes || {}, actual.nodeId)
        || !actual.parameters || !actual.sources || typeof actual.useTta !== 'boolean') return
      task.workflowParameterResults = { ...task.workflowParameterResults,
        [actual.nodeId]: { parameters: actual.parameters, sources: actual.sources, useTta: actual.useTta,
          ...(typeof actual.fingerprint === 'string' ? { fingerprint: actual.fingerprint } : {}),
          ...(actual.nativeExtras ? { nativeExtras: actual.nativeExtras } : {}) } }
      touch(task)
      queueHistoryCheckpoint(task)
    } else if (event.type === 'workflow_execution') {
      // Native graph execution supplies explicit lifecycle events. Do not infer
      // node completion from a progress fraction: output collection still runs
      // after execution_completed, and task_done remains the task terminal event.
      if (isTerminalTaskStatus(task.status) || task.runConfig?.runMode !== 'workflow') return
      const payload = event.payload || {}
      const executionEvent = typeof payload.event === 'string' ? payload.event : ''
      const knownExecutionEvent = [
        'execution_started', 'execution_completed', 'execution_failed', 'execution_cancelled',
        'node_started', 'node_progress', 'node_completed', 'node_failed', 'node_cancelled', 'node_skipped',
      ].includes(executionEvent)
      if (payload.version !== 1 || !knownExecutionEvent) return
      const nodeEvent = executionEvent.startsWith('node_')
      const nodeId = typeof payload.nodeId === 'string' && payload.nodeId.trim() ? payload.nodeId : undefined
      const message = typeof payload.message === 'string' ? payload.message : ''
      const fraction = typeof payload.overallFraction === 'number' && Number.isFinite(payload.overallFraction)
        ? clamp(payload.overallFraction, 0, 1) : undefined
      if (executionEvent === 'execution_started') {
        task.nodeStates = {}
        task.nodeExecutionOrder = []
        task.currentNodeId = undefined
      }
      task.status = 'separating'
      markTaskStarted(task, workerEventTime(event.timestamp))
      task.stageLabel = STAGE_META.separating.label
      task.message = message || STAGE_META.separating.label
      if (fraction !== undefined) task.progress = Math.max(task.progress || 0, Math.min(90, 35 + fraction * 55))
      if (fraction !== undefined && task.lastProgressPercent !== task.progress) {
        task.lastProgressAt = Date.now()
        task.lastProgressPercent = task.progress
      }
      const done = Number(payload.done)
      const total = Number(payload.total)
      if (payload.unit === 'seconds' && payload.done != null && payload.total != null
        && Number.isFinite(done) && done >= 0 && Number.isFinite(total) && total > 0 && done <= total) {
        if (task.progressCurrent !== done || task.progressTotal !== total) task.lastProgressAt = Date.now()
        task.progressUnit = 'seconds'
        task.progressCurrent = done
        task.progressTotal = total
        task.progressDetail = message || undefined
      } else {
        task.progressUnit = undefined
        task.progressCurrent = undefined
        task.progressTotal = undefined
        task.progressDetail = undefined
      }
      if (nodeId && nodeEvent) {
        task.nodeStates ||= {}
        const previous = task.nodeStates[nodeId]
        if (!previous) (task.nodeExecutionOrder ||= []).push(nodeId)
        const nodeFraction = typeof payload.nodeProgress === 'number' && Number.isFinite(payload.nodeProgress)
          ? clamp(payload.nodeProgress, 0, 1) : undefined
        const nodeStatus = executionEvent === 'node_completed' ? 'done'
          : executionEvent === 'node_failed' ? 'failed'
            : executionEvent === 'node_cancelled' ? 'cancelled'
              : executionEvent === 'node_skipped' ? 'skipped'
                : 'running'
        const progress = nodeStatus === 'done' ? 100
          : nodeFraction === undefined ? (previous?.progress || 0) : nodeFraction * 100
        task.nodeStates[nodeId] = { status: nodeStatus, progress, ...(message ? { message } : {}) }
        if (nodeStatus === 'running' || nodeStatus === 'failed') task.currentNodeId = nodeId
        else if (task.currentNodeId === nodeId) task.currentNodeId = undefined
        if (message && ['node_started', 'node_completed', 'node_failed', 'node_cancelled', 'node_skipped'].includes(executionEvent)) {
          const prefix = executionEvent === 'node_completed' ? 'Node completed: '
            : executionEvent === 'node_failed' ? 'Node failed: '
              : executionEvent === 'node_cancelled' ? 'Node cancelled: '
                : executionEvent === 'node_skipped' ? 'Node skipped: ' : 'Node started: '
          appendWorkflowNodeLogs(task, nodeId, localLogRecord(`${prefix}${message}`, executionEvent, nodeStatus === 'failed' ? 'error' : 'info', { taskId: task.id, nodeId }))
        }
      }
      touch(task)
      queueHistoryCheckpoint(task)
    } else if (event.type === 'task_progress') {
      // Terminal states are monotonic. A worker may flush a progress line after
      // cancellation or failure has already been observed; never resurrect it.
      if (isTerminalTaskStatus(task.status)) return
      const stage = normalizeStatus(event.payload?.stage)
      const done = Number(event.payload?.done)
      const total = Number(event.payload?.total)
      const detail = typeof event.payload?.message === 'string' ? event.payload.message : undefined
      const nodeId = typeof event.payload?.nodeId === 'string' ? event.payload.nodeId : undefined
      const nodeProgress = event.payload?.nodeProgress
      const unit = typeof event.payload?.unit === 'string' ? event.payload.unit : undefined
      const nextCurrent = Number.isFinite(done) ? done : undefined
      const nextTotal = Number.isFinite(total) ? total : undefined
      const countersChanged = task.progressCurrent !== nextCurrent || task.progressTotal !== nextTotal || task.progressUnit !== unit
      const nodeProgressChanged = Boolean(nodeId && typeof nodeProgress === 'number' && Number.isFinite(nodeProgress)
        && task.nodeStates?.[nodeId]?.progress !== clamp(nodeProgress, 0, 1) * 100)
      if (nodeId && typeof nodeProgress === 'number' && Number.isFinite(nodeProgress)) {
        const fraction = clamp(nodeProgress, 0, 1)
        task.nodeStates ||= {}
        const previous = task.nodeStates[nodeId]
        if (!previous) (task.nodeExecutionOrder ||= []).push(nodeId)
        const complete = fraction >= 1 && event.payload?.audioIndex == null && event.payload?.unit == null
        const status = complete ? 'done' : 'running'
        if (detail && (!previous || previous.status !== status || previous.message !== detail)) {
          const transition = status === 'done' && previous?.status !== 'done' ? 'Node completed: ' : !previous ? 'Node started: ' : ''
          appendWorkflowNodeLogs(task, nodeId, localLogRecord(`${transition}${detail}`, `node.${status}`, 'info', { taskId: task.id, nodeId }))
        }
        task.nodeStates[nodeId] = { status, progress: fraction * 100, message: detail }
        task.currentNodeId = complete ? undefined : nodeId
      }
      task.status = stage
      if (stage !== 'queued' && (!task.batchStartedAt || stage === 'separating')) {
        markTaskStarted(task, workerEventTime(event.timestamp))
      }
      task.stageLabel = STAGE_META[stage].label
      task.message = detail || STAGE_META[stage].label
      task.progressCurrent = nextCurrent
      task.progressTotal = nextTotal
      task.progressDetail = detail
      task.progressUnit = unit
      const explicitProgress = event.payload?.progress
      const resolvedProgress = typeof explicitProgress === 'number' && Number.isFinite(explicitProgress)
        ? clamp(explicitProgress, 0, 99)
        : Math.min(99, resolveStageProgress(stage, task.progressCurrent, task.progressTotal))
      task.progress = stage === 'separating'
        ? resolvedProgress
        : Math.max(task.progress || 0, resolvedProgress)
      const hasCounters = event.payload?.done != null && event.payload?.total != null
        && Number.isFinite(done) && done >= 0 && Number.isFinite(total) && total > 0 && done <= total
      const hasPercentage = typeof explicitProgress === 'number' && Number.isFinite(explicitProgress)
      if ((hasCounters || hasPercentage)
        && (countersChanged || nodeProgressChanged || task.lastProgressPercent !== task.progress || task.lastProgressAt === undefined)) {
        // Terminal task progress is 100 for queue accounting. Keep the measured value for the log footer.
        task.lastProgressPercent = task.progress
        task.lastProgressAt = Date.now()
      }
      touch(task)
      queueHistoryCheckpoint(task)
    } else if (event.type === 'task_log' || event.type === 'worker_log') {
      const record = workerLogRecord(event)
      if ((record.level === 'debug' || record.level === 'trace') && !useSettingsStore().developerMode) return
      if (isEmptyWorkerLog(record)) return
      const appendedTaskLog = appendTaskLogs(task, record)
      const appendedNodeLog = appendWorkflowNodeLogs(task, record.nodeId, record)
      if (!appendedTaskLog && !appendedNodeLog) return
      if (!appendedTaskLog) {
        touch(task)
        if (!isTerminalTaskStatus(task.status)) queueHistoryCheckpoint(task)
      }
    } else if (event.type === 'error') {
      if (isTerminalTaskStatus(task.status)) return
      if (task.runConfig?.workbench && Array.isArray(event.payload?.outputs)) {
        task.outputs = normalizeStemOutputs(event.payload.outputs, task.input, windowsPaths.value)
        task.files = task.outputs.map(output => output.path)
      }
      if (typeof event.payload?.nodeId === 'string' && task.nodeStates?.[event.payload.nodeId]) {
        task.nodeStates[event.payload.nodeId].status = 'failed'
      }
      if (task.currentNodeId && task.nodeStates?.[task.currentNodeId]) {
        task.nodeStates[task.currentNodeId].status = 'failed'
      }
      const codeValue = event.payload?.code
      const code = codeValue ? `[${codeValue}] ` : ''
      const message = resolveTaskErrorMessage(codeValue, event.payload?.message, task.input)
      const detail = event.payload?.detail || ''
      const errorRecord = event.payload?.logRecord ? workerLogRecord(event) : normalizeLogRecord({
        schemaVersion: 1, id: `${task.id}-error-${task.logs.length}`, timestamp: event.timestamp || new Date().toISOString(),
        source: 'worker', level: 'error', logger: 'worker', event: 'task.failed', message: `${code}${message}`,
        detail: String(detail), taskId: task.id, nodeId: event.payload?.nodeId || task.currentNodeId, context: {},
      })
      appendWorkflowNodeLogs(task, typeof event.payload?.nodeId === 'string' ? event.payload.nodeId : task.currentNodeId,
        errorRecord)
      const recoverable = Boolean(event.payload?.recoverable)
      task.error = message
      task.errorCode = typeof codeValue === 'string' ? codeValue : undefined
      task.message = message
      task.progressCurrent = undefined
      task.progressTotal = undefined
      task.progressDetail = undefined
      if (recoverable) {
        task.stageLabel = task.stageLabel || STAGE_META.failed.label
        task.progress = Math.min(99, Math.max(task.progress || 0, 1))
      } else {
        task.status = 'failed'
        task.stageLabel = STAGE_META.failed.label
        task.progress = 100
      }
      if (!recoverable) markTaskFinished(task, workerEventTime(event.timestamp))
      appendTaskLogs(task, errorRecord)
    } else if (event.type === 'task_done') {
      if (isTerminalTaskStatus(task.status)) return
      task.status = 'done'
      const finishedAt = workerEventTime(event.timestamp)
      markTaskStarted(task, finishedAt)
      task.message = 'Done'
      task.stageLabel = STAGE_META.done.label
      task.progress = 100
      task.progressCurrent = undefined
      task.progressTotal = undefined
      task.progressDetail = undefined
      task.files = event.payload?.files || []
      task.nodeValues = normalizeNodeValues(event.payload?.nodeValues)
      if (event.payload?.outputDir) {
        task.output = event.payload.outputDir
      }
      if (task.runConfig?.workbench && Array.isArray(event.payload?.outputDirectories)) {
        task.outputDirectories = event.payload.outputDirectories.filter((path: unknown): path is string => typeof path === 'string' && Boolean(path.trim()))
        if (task.outputDirectories?.length) task.output = task.outputDirectories[0]
      }
      if (typeof event.payload?.outputRoot === 'string' && event.payload.outputRoot) {
        task.jobOutput = event.payload.outputRoot
      } else if (task.runConfig?.outputLayout === 'flat' && event.payload?.outputDir) {
        task.jobOutput = event.payload.outputDir
      }
      const normalizedOutputs = normalizeStemOutputs(event.payload?.outputs, task.input, windowsPaths.value)
      task.outputs = normalizedOutputs.length
        ? normalizedOutputs
        : outputsFromFiles(task.output, task.files, event.payload?.outputFormat || 'wav', task.outputPrefix, task.input, windowsPaths.value)
      task.error = undefined
      touch(task)
      markTaskFinished(task, finishedAt)
    } else if (event.type === 'task_cancelled') {
      if (isTerminalTaskStatus(task.status)) return
      if (task.currentNodeId && task.nodeStates?.[task.currentNodeId]) task.nodeStates[task.currentNodeId].status = 'cancelled'
      appendWorkflowNodeLogs(task, task.currentNodeId, localLogRecord(event.payload?.message || 'Cancelled', 'task.cancelled', 'info', { taskId: task.id, nodeId: task.currentNodeId }))
      task.status = 'cancelled'
      task.message = event.payload?.message || 'Cancelled'
      task.stageLabel = STAGE_META.cancelled.label
      task.progress = 100
      task.progressCurrent = undefined
      task.progressTotal = undefined
      task.progressDetail = undefined
      touch(task)
      markTaskFinished(task, workerEventTime(event.timestamp))
    } else {
      return
    }
    if (!isTerminalTaskStatus(task.status)) return
    // A failed or cancelled file also leaves the slot occupied until its batch finishes.
    const batch = task.batchStartedAt ? jobsById.value.get(taskJobId(task))?.members : undefined
    const stillRunning = batch?.some(item => !isTerminalTaskStatus(item.status))
    if (stillRunning) {
      queueHistoryCheckpoint(task)
      return
    }
    queuePersist()
    scheduleQueue()
  }

  function inputPathKey(path: string) {
    if (!windowsPaths.value) return path
    const spelling = lexicalPath(path, true)
    if (/^\/\/wsl(?:\$|\.localhost)\//i.test(spelling)) return spelling
    // Synchronous imports cannot consult the filesystem. Require both case
    // mappings to agree so one-way Unicode folds such as K and K stay distinct.
    return `${spelling.toLowerCase()}\0${spelling.toUpperCase()}`
  }

  function inputCollisions(existing: string[], incoming: string[], checkWithin: boolean) {
    if (!windowsPaths.value) return []
    const groups = new Map<string, string[]>()
    const collisions = new Set<string>()
    for (const path of existing) {
      const key = pathKey(path, true)
      const group = groups.get(key)
      if (group) group.push(path)
      else groups.set(key, [path])
    }
    for (const path of incoming) {
      const key = pathKey(path, true)
      const group = groups.get(key)
      if (group) {
        for (const previous of group) {
          if (previous !== path) collisions.add(previous).add(path)
        }
      } else if (checkWithin) groups.set(key, [path])
    }
    return [...collisions]
  }

  async function resolveInputAliases(paths: string[]) {
    const indices = await invoke<number[]>('media_path_representatives', { paths })
    const aliases = new Map(paths.map((path, i) => [path, paths[indices[i]]]))
    return (path: string) => aliases.get(path) ?? path
  }

  const originalPath = (path: string) => path

  function appendInputs(input: string[] | MediaScan, keyOf = inputPathKey, focusPath?: string) {
    const selection = Array.isArray(input) ? input.filter(path => path?.trim() && isSupportedInputPath(path)) : input
    const { entries, duplicates, skippedDirectory, emptyFolders } = collectInputs(
      selection, inputFiles.value, keyOf, focusPath !== undefined,
    )
    const additions = entries.flatMap(entryFiles)
    if (additions.length) {
      discardInputClear()
      inputEntries.value = [...inputEntries.value, ...entries]
      probeMissingVideos(additions)
    }
    return {
      added: additions.length, duplicates, skippedDirectory, emptyFolders, focusPath,
      warnings: Array.isArray(input) ? [] : input.warnings,
    }
  }

  function addInputFiles(paths: string[]) {
    if (scanningInput.value) return 0
    return appendInputs(paths).added
  }

  function probeMissingVideos(paths: string[]) {
    if (!usesInputTracks.value) return
    for (const path of paths) {
      if (isVideoInput(path) && !audioTrackProbeCurrentGeneration.has(path)) {
        enqueueAudioTrackProbe(path)
      }
    }
  }

  watch(usesInputTracks, enabled => {
    if (!enabled) return
    probeMissingVideos(inputFiles.value)
    // A previous mode change may have paused the queue between worker requests.
    if (audioTrackProbeQueue.size) void drainAudioTrackProbeQueue()
  }, { flush: 'sync' })

  function enqueueAudioTrackProbe(path: string) {
    retryableAudioTrackProbes.delete(path)
    delete audioTrackProbeErrors.value[path]
    const generation = ++audioTrackProbeGeneration
    audioTrackProbeCurrentGeneration.set(path, generation)
    audioTrackProbeState.value[path] = 'loading'
    audioTrackProbeQueue.set(path, generation)
    void drainAudioTrackProbeQueue()
  }

  function drainAudioTrackProbeQueue() {
    if (audioTrackProbeDrain) return audioTrackProbeDrain
    // Coalesce synchronous imports and retries before starting a Python worker.
    audioTrackProbeDrain = Promise.resolve().then(async () => {
      while (usesInputTracks.value && audioTrackProbeQueue.size) {
        const runtimeGeneration = audioTrackRuntimeGeneration
        const batch = new Map<string, number>()
        for (const [path, generation] of audioTrackProbeQueue) {
          batch.set(path, generation)
          audioTrackProbeQueue.delete(path)
          if (batch.size === AUDIO_TRACK_PROBE_BATCH_SIZE) break
        }
        const paths = [...batch.keys()]
        try {
          const metadata = await invoke<{ audioTracksByPath?: Record<string, AudioTrackInfo[]>; audioTrackErrorsByPath?: Record<string, string>; audioTrackSelectionSupported?: boolean }>('get_audio_metadata', { payload: { paths } })
          if (runtimeGeneration !== audioTrackRuntimeGeneration) continue
          const supported = metadata?.audioTrackSelectionSupported === true
          for (const [path, generation] of batch) {
            const current = audioTrackProbeCurrentGeneration.get(path) === generation
            if (!current) continue
            audioTrackSelectionSupported.value = supported
            const tracks = metadata?.audioTracksByPath?.[path] || []
            const error = metadata?.audioTrackErrorsByPath?.[path]
            retryableAudioTrackProbes.delete(path)
            if (error) {
              audioTrackProbeState.value[path] = 'failed'
              audioTrackProbeErrors.value[path] = error
              continue
            }
            const previousSelection = inputTrackSelection.value[path]
            if (supported && (tracks.length > 1 || previousSelection !== undefined && tracks.length > 0)) {
              inputAudioTracks.value[path] = tracks
              inputTrackSelection.value[path] = tracks
                .filter(track => previousSelection === undefined || previousSelection.includes(track.index))
                .map(track => track.index)
            }
            delete audioTrackProbeState.value[path]
          }
        } catch (error) {
          if (runtimeGeneration !== audioTrackRuntimeGeneration) continue
          const detail = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
          for (const [path, generation] of batch) {
            if (audioTrackProbeCurrentGeneration.get(path) === generation) {
              retryableAudioTrackProbes.add(path)
              audioTrackProbeState.value[path] = 'failed'
              audioTrackProbeErrors.value[path] = detail || i18n.global.t('separate.audioTrackProbeFailed')
            }
          }
        }
      }
    }).finally(() => {
      audioTrackProbeDrain = null
      if (usesInputTracks.value && audioTrackProbeQueue.size) void drainAudioTrackProbeQueue()
    })
    return audioTrackProbeDrain
  }

  async function waitForAudioTrackProbes(paths: string[]) {
    // A queued probe can be superseded by remove/re-add; await the real drain
    // promise instead of polling the UI state on every event-loop turn.
    while (paths.some(path => audioTrackProbeState.value[path] === 'loading')) {
      const drain = audioTrackProbeDrain
      if (!drain) return
      await drain
    }
  }

  function retryAudioTrackProbe(path: string) {
    if (!usesInputTracks.value || audioTrackProbeState.value[path] !== 'failed') return false
    enqueueAudioTrackProbe(path)
    return true
  }

  watch(() => {
    const app = useAppStore()
    const info = app.runtimeInfo
    const active = activeRuntimeEnvironment(info)
    return JSON.stringify([
      app.envInfo?.pymssPath, app.envInfo?.pymssVersion,
      info?.installedBackend || info?.installState?.backend,
      info?.bootstrapPython, info?.installState?.pythonPath,
      info?.pymssVersion, info?.pymssCoreVersion,
      info?.installState?.pymssVersion, info?.installState?.pymssCoreVersion, info?.installState?.installedAt,
      active?.pythonPath, active?.pymssVersion, active?.pymssCoreVersion, active?.installedAt,
    ])
  }, () => {
    audioTrackRuntimeGeneration++
    audioTrackSelectionSupported.value = null
    audioTrackProbeQueue.clear()
    retryableAudioTrackProbes.clear()
    inputAudioTracks.value = {}
    audioTrackProbeState.value = {}
    audioTrackProbeErrors.value = {}
    audioTrackProbeCurrentGeneration.clear()
    // Keep explicit choices while new metadata is loading. Reconcile them
    // against the new tracks instead of silently selecting every track again.
    probeMissingVideos(inputFiles.value)
  }, { flush: 'sync' })

  const blockingInputPaths = computed(() => {
    if (!usesInputTracks.value || !hasVideoInput.value) return []
    // Worker failures retry on submission. Only file errors and confirmed empty
    // selections require a user action before the job can start.
    const blocked = new Set<string>()
    for (const path of Object.keys(audioTrackProbeErrors.value)) {
      if (!retryableAudioTrackProbes.has(path)) blocked.add(path)
    }
    for (const [path, tracks] of Object.entries(inputTrackSelection.value)) {
      if (!tracks.length && inputAudioTracks.value[path]?.length) blocked.add(path)
    }
    return blocked.size ? inputFiles.value.filter(path => blocked.has(path)) : []
  })

  const audioTrackLanguages = computed(() => {
    // A language toggle applies to the entire list. Pending or failed probes could
    // otherwise select that language again when their tracks become available.
    if (!usesInputTracks.value || Object.keys(audioTrackProbeState.value).length) return []
    return trackLanguageStates(inputFiles.value, inputAudioTracks.value, inputTrackSelection.value)
  })

  function setAudioTrackLanguage(language: string, selected: boolean) {
    if (!audioTrackLanguages.value.length) return
    inputTrackSelection.value = selectTrackLanguage(inputFiles.value, inputAudioTracks.value, inputTrackSelection.value, language, selected)
  }

  function removeInputFile(path: string) {
    if (scanningInput.value) return
    clearInputFiles([path])
  }

  function removeInputEntry(path: string) {
    if (scanningInput.value) return
    const selected = selectedInputPaths(inputEntries.value.map(item => item.path), [path], inputPathKey)
    const entry = inputEntries.value.find(item => selected.has(item.path))
    if (!entry) return
    inputEntries.value = inputEntries.value.filter(item => item !== entry)
    clearAudioTrackInputState(entryFiles(entry))
  }

  function snapshotInputs() {
    return {
      entries: inputEntries.value,
      runtime: audioTrackRuntimeGeneration,
      selection: { ...inputTrackSelection.value },
      tracks: { ...inputAudioTracks.value },
      errors: { ...audioTrackProbeErrors.value },
      retryable: new Set(retryableAudioTrackProbes),
      // An unfinished request must never regain ownership of a restored path.
      completed: [...audioTrackProbeCurrentGeneration].filter(([path]) => audioTrackProbeState.value[path] !== 'loading'),
    }
  }

  const clearedInputs = shallowRef<ReturnType<typeof snapshotInputs> | null>(null)
  let inputClearTimer: ReturnType<typeof setTimeout> | null = null
  const canUndoInputClear = computed(() => clearedInputs.value !== null && !inputEntries.value.length
    && !scanningInput.value && !submittingJob.value)

  function discardInputClear() {
    if (inputClearTimer !== null) clearTimeout(inputClearTimer)
    inputClearTimer = null
    clearedInputs.value = null
  }
  onScopeDispose(discardInputClear)

  function clearInputsWithUndo() {
    if (submittingJob.value) return
    if (!inputEntries.value.length) return cancelInputScan()
    const snapshot = snapshotInputs()
    clearInputFiles()
    clearedInputs.value = snapshot
    inputClearTimer = setTimeout(discardInputClear, 8000)
  }

  function undoInputClear() {
    const snapshot = clearedInputs.value
    if (!snapshot || !canUndoInputClear.value) return false
    discardInputClear()
    inputEntries.value = snapshot.entries
    inputTrackSelection.value = snapshot.selection
    if (snapshot.runtime === audioTrackRuntimeGeneration) {
      inputAudioTracks.value = snapshot.tracks
      audioTrackProbeErrors.value = snapshot.errors
      for (const path of Object.keys(snapshot.errors)) audioTrackProbeState.value[path] = 'failed'
      for (const path of snapshot.retryable) retryableAudioTrackProbes.add(path)
      for (const [path, generation] of snapshot.completed) audioTrackProbeCurrentGeneration.set(path, generation)
    }
    probeMissingVideos(inputFiles.value)
    return true
  }

  function clearInputFiles(paths?: string[]) {
    discardInputClear()
    if (!paths) {
      cancelInputScan()
      const removed = inputFiles.value
      inputEntries.value = []
      clearAudioTrackInputState(removed)
      return
    }
    if (!paths.length) return
    const selected = selectedInputPaths(inputFiles.value, paths, inputPathKey)
    const { kept, removed } = subtractInputs(inputEntries.value, selected)
    if (!removed.length) return
    inputEntries.value = kept
    clearAudioTrackInputState(removed)
  }

  function clearAudioTrackInputState(paths: string[]) {
    for (const path of paths) {
      retryableAudioTrackProbes.delete(path)
      audioTrackProbeQueue.delete(path)
      audioTrackProbeCurrentGeneration.delete(path)
      delete inputAudioTracks.value[path]
      delete inputTrackSelection.value[path]
      delete audioTrackProbeState.value[path]
      delete audioTrackProbeErrors.value[path]
    }
  }

  function moveInputEntry(fromIndex: number, toIndex: number) {
    if (scanningInput.value) return false
    const count = inputEntries.value.length
    if (fromIndex === toIndex || ![fromIndex, toIndex].every(i => Number.isInteger(i) && i >= 0 && i < count)) return false
    const next = [...inputEntries.value]
    const [item] = next.splice(fromIndex, 1)
    next.splice(toIndex, 0, item)
    inputEntries.value = next
    return true
  }

  function cancelInputScan() {
    activeScanId.value = null
  }

  async function selectInputs(source: 'files' | 'folder' | string[]) {
    if (scanningInput.value || submittingJob.value) return null
    const id = ++nextScanId
    activeScanId.value = id
    try {
      let input: string[] | MediaScan
      let focusPath: string | undefined
      if (source === 'files') {
        input = await invoke<string[]>('pick_media_files')
        if (activeScanId.value !== id || !input?.length) return null
      } else {
        let paths: string[]
        if (source === 'folder') {
          const folder = await invoke<string | null>('pick_input_folder')
          if (activeScanId.value !== id || !folder) return null
          paths = [folder]
        } else paths = source
        if (!paths.length) return null
        const roots = inputEntries.value.filter(entry => entry.kind === 'directory').map(entry => entry.path)
        if (roots.length) {
          const collisions = inputCollisions(roots, paths, false)
          const keyOf = collisions.length ? await resolveInputAliases(collisions) : originalPath
          if (activeScanId.value !== id) return null
          const folders = new Map(roots.map(path => [keyOf(path), path]))
          paths = paths.filter(path => {
            const existing = folders.get(keyOf(path))
            if (!existing) return true
            focusPath ??= existing
            return false
          })
          if (!paths.length) return appendInputs([], inputPathKey, focusPath)
        }
        input = await invoke<MediaScan>('scan_media_paths', { paths, includeSources: true })
        if (activeScanId.value !== id) return null
      }
      const collisions = inputCollisions(inputFiles.value, Array.isArray(input) ? input : input.files, true)
      const keyOf = collisions.length ? await resolveInputAliases(collisions) : originalPath
      return activeScanId.value === id ? appendInputs(input, keyOf, focusPath) : null
    } catch (error) {
      if (activeScanId.value !== id) return null
      throw error
    } finally {
      if (activeScanId.value === id) activeScanId.value = null
    }
  }

  const pickFiles = () => selectInputs('files')
  const pickInputFolder = () => selectInputs('folder')
  const addPaths = (paths: string[]) => selectInputs(paths)

  async function revealPath(path: string) {
    await invoke('reveal_path', { path })
  }

  async function trashPaths(paths: string[]) {
    const valid = paths.filter((p) => p?.trim())
    if (!valid.length) return { trashed: [] as string[], failed: [] as string[] }
    return invoke<{ trashed: string[]; failed: string[] }>('move_paths_to_trash', { paths: valid, emptyDirs: [] })
  }

  async function trashResultPaths(paths: string[], emptyDirs: string[] = []) {
    const valid = paths.filter((p) => p?.trim())
    const validEmptyDirs = emptyDirs.filter((p) => p?.trim())
    if (!valid.length && !validEmptyDirs.length) return { trashed: [] as string[], failed: [] as string[] }
    return invoke<{ trashed: string[]; failed: string[] }>('move_paths_to_trash', { paths: valid, emptyDirs: validEmptyDirs })
  }

  // 删除结果时始终仅回收当前结果对应的输出文件，避免误删共享目录、
  // 任务目录中的附加文件或后续派生产物。
  function resultTrashTargets(task: SeparationTask): string[] {
    const seen = new Set<string>()
    return task.outputs
      .map((output) => output.path)
      .filter((path): path is string => Boolean(path))
      .filter((path) => {
        if (seen.has(path)) return false
        seen.add(path)
        return true
      })
  }

  function resultTrashTargetsForTasks(items: SeparationTask[]): { paths: string[]; retained: number } {
    const removing = getRemovalTasks(items.map(item => item.id))
    const removingIds = new Set(removing.map(item => item.id))
    const windows = windowsPaths.value
    const protectedPaths = new Set<string>()
    const protectedDirectories = new Set<string>()
    for (const item of tasks.value) {
      if (item.input) protectedPaths.add(pathKey(item.input, windows))
      for (const input of Object.values(item.runConfig?.workbench?.inputs || {})) {
        if (input) protectedPaths.add(pathKey(input, windows))
      }
      const definition = item.runConfig?.workflowDefinition || item.runConfig?.workbench?.sourceDefinition
      if (definition) {
        for (const node of workflowInputNodes(definition)) {
          if (node.embeddedPath) protectedPaths.add(pathKey(node.embeddedPath, windows))
        }
        if (!removingIds.has(item.id)) {
          for (const node of Array.isArray(definition.nodes) ? definition.nodes : []) {
            if (node?.type === 'pymss_load_audio_batch' && typeof node.widgets_values?.[0] === 'string') {
              const directory = pathKey(node.widgets_values[0], windows)
              if (directory) protectedDirectories.add(directory.endsWith('/') ? directory : `${directory}/`)
            }
          }
        }
      }
      if (!removingIds.has(item.id)) {
        for (const output of item.outputs) protectedPaths.add(pathKey(output.path, windows))
      }
    }
    const seen = new Set<string>()
    let retained = 0
    const directories = [...protectedDirectories]
    const paths = removing.flatMap(resultTrashTargets).filter(path => {
      const key = pathKey(path, windows)
      if (seen.has(key)) return false
      seen.add(key)
      if (protectedPaths.has(key) || directories.some(directory => key.startsWith(directory))) {
        retained += 1
        return false
      }
      return true
    })
    return { paths, retained }
  }

  function resultTrashEmptyDirs(task: SeparationTask): string[] {
    // Node-bound directories can have unrelated roots; only recycle explicit output files.
    if (task.runConfig?.workbench) return []
    if (task.runConfig?.outputLayout !== 'folders') return []
    const jobOutput = task.jobOutput
    const output = task.output
    const windows = windowsPaths.value
    if (output && !samePath(output, jobOutput, windows)) return cleanupDirChain(output, jobOutput, windows)

    const parents = task.outputs
      .map((item) => parentDir(item.path || '', windows))
      .filter(Boolean)
    const dirs = parents.flatMap(parent => cleanupDirChain(parent, jobOutput, windows))
    const seen = new Set<string>()
    return dirs.filter((dir) => {
      const key = pathKey(dir, windows)
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
  }

  function primaryRevealPath(task: SeparationTask) {
    return task.runConfig?.workbench ? task.outputs[0]?.path || task.output : task.output
  }

  function getTaskById(id: string) {
    return tasksById.value.get(id) || null
  }

  function focusResultTask(id: string | null) {
    focusedResultTaskId.value = id
  }

  function focusTask(id: string | null) {
    focusedTaskId.value = id
  }

  // 任务是否还会出现在结果页（done + 有输出 + 未被结果页隐藏）。
  // 不会出现在结果页的任务，其“结果维度”视为已不存在。
  function hasResultPresence(task: SeparationTask) {
    return task.status === 'done'
      && !task.resultHidden
      && (task.outputs.length > 0 || task.files.length > 0 || Boolean(task.nodeValues?.length))
  }

  // 当一个任务在任务页与结果页都不再可见时，从底层数组彻底回收，避免无限堆积。
  function reclaimHiddenTasks() {
    tasks.value = tasks.value.filter((task) => !task.taskHidden || hasResultPresence(task))
    const retainedIds = new Set(tasks.value.map(task => task.id))
    const nextSessionIds = new Set([...sessionTaskIds.value].filter(id => retainedIds.has(id)))
    if (nextSessionIds.size !== sessionTaskIds.value.size) sessionTaskIds.value = nextSessionIds
  }

  function removeTask(id: string) {
    const target = getTaskById(id)
    if (!target) return
    // 任务页删除仅隐藏日志记录，不影响结果页与磁盘文件
    target.taskHidden = true
    if (activeTaskId.value === id) activeTaskId.value = taskBoardTasks.value[0]?.id || null
    if (focusedTaskId.value === id) focusedTaskId.value = null
    reclaimHiddenTasks()
    queuePersist()
  }

  function removeTasks(ids: string[]) {
    const removeSet = new Set(ids)
    if (!removeSet.size) return 0
    let removed = 0
    tasks.value.forEach((task) => {
      if (removeSet.has(task.id) && !task.taskHidden) {
        task.taskHidden = true
        removed += 1
      }
    })
    if (!removed) return 0
    if (activeTaskId.value && removeSet.has(activeTaskId.value)) {
      activeTaskId.value = taskBoardTasks.value[0]?.id || null
    }
    if (focusedTaskId.value && removeSet.has(focusedTaskId.value)) {
      focusedTaskId.value = null
    }
    reclaimHiddenTasks()
    queuePersist()
    return removed
  }

  function getRemovalTasks(ids: string[]) {
    const selected = new Set(ids)
    const jobs = new Set(tasks.value.filter(task => selected.has(task.id)).map(taskJobId))
    const related = tasks.value.filter(task => jobs.has(taskJobId(task)))
    if (related.some(task => !isTerminalTaskStatus(task.status))) {
      throw new Error(i18n.global.t('results.removeRunningBatch'))
    }
    return related
  }

  // Result deletion owns the complete run record, including failed siblings.
  // The results page clears linked projects only after this write succeeds.
  function removeResult(id: string) {
    return removeResults([id])
  }

  function removeResults(ids: string[]) {
    const removal = persistResultRemoval(ids)
    pendingResultRemovals.add(removal)
    return removal.finally(() => pendingResultRemovals.delete(removal))
  }

  async function persistResultRemoval(ids: string[]) {
    const related = getRemovalTasks(ids)
    if (!related.length) return 0
    const removedIds = new Set(related.map(task => task.id))
    const previous = [...tasks.value]
    tasks.value = tasks.value.filter(task => !removedIds.has(task.id))
    historyRevision = undefined
    historyVersion++
    try {
      await persistTasks()
    } catch (error) {
      // Preserve concurrent progress and newly queued work when restoring records.
      const current = new Map(tasks.value.map(task => [task.id, task]))
      const previousIds = new Set(previous.map(task => task.id))
      tasks.value = [
        ...tasks.value.filter(task => !previousIds.has(task.id)),
        ...previous.flatMap(task => current.has(task.id) ? [current.get(task.id)!] : removedIds.has(task.id) ? [task] : []),
      ]
      queuePersist()
      throw error
    }
    sessionTaskIds.value = new Set([...sessionTaskIds.value].filter(id => !removedIds.has(id)))
    if (activeTaskId.value && removedIds.has(activeTaskId.value)) activeTaskId.value = taskBoardTasks.value[0]?.id || null
    if (focusedTaskId.value && removedIds.has(focusedTaskId.value)) focusedTaskId.value = null
    if (focusedResultTaskId.value && removedIds.has(focusedResultTaskId.value)) focusedResultTaskId.value = null
    return related.length
  }

  async function removeWorkflowRun(workflowId: string, jobId: string) {
    const job = getJobById(jobId)
    if (!job) return
    if (!job.tasks.every(task => task.runConfig?.workbench && task.runConfig.workflowId === workflowId)) {
      throw new Error(i18n.global.t('workbench.runNotFound'))
    }
    if (job.tasks.some(hasResultPresence)) throw new Error(i18n.global.t('workbench.removeRunHasResults'))
    await removeResults(job.tasks.map(task => task.id))
  }

  async function removeSeparationRuns(jobIds: string[]) {
    const selected = new Set(jobIds)
    const related = tasks.value.filter(task => selected.has(taskJobId(task)))
    if (related.some(task => task.runConfig?.workbench)) throw new Error(i18n.global.t('workbench.runNotFound'))
    if (related.some(hasResultPresence)) throw new Error(i18n.global.t('workbench.removeRunHasResults'))
    return removeResults(related.map(task => task.id))
  }

  function clearHistory() {
    // 仅清空任务页的历史记录（标记 taskHidden），保留结果页数据
    tasks.value.forEach((task) => {
      if (TERMINAL_STATUSES.includes(task.status)) task.taskHidden = true
    })
    reclaimHiddenTasks()
    queuePersist()
  }

  // Empty selections must not turn into a request to remove all results.
  function clearResults(ids?: string[]) {
    return removeResults(ids ?? resultTasks.value.map(task => task.id))
  }

  function cancelBeforeExecution(task: SeparationTask) {
    if (task.status !== 'queued' && !workflowMetadataWaits.has(task.id)) return false
    task.status = 'cancelled'
    task.message = 'Cancelled'
    task.stageLabel = STAGE_META.cancelled.label
    task.progress = 100
    markTaskFinished(task)
    appendTaskLogs(task, 'Cancelled before execution')
    queuePersist()
    return true
  }

  async function cancelTasks(ids: string[]) {
    const targets = ids
      .map(id => getTaskById(id))
      .filter((task): task is SeparationTask => Boolean(task && !isTerminalTaskStatus(task.status)))
    if (!targets.length) return { total: 0, cancelled: 0 }
    // Retire all queued / pre-execution work synchronously before any worker cancellation can free a queue slot.
    const workers: SeparationTask[] = []
    let cancelled = 0
    for (const task of targets) {
      if (cancelBeforeExecution(task)) cancelled += 1
      else workers.push(task)
    }
    for (const item of workers) {
      if (isTerminalTaskStatus(item.status)) continue
      // 串行取消，避免同时调用底层取消造成竞态
      // eslint-disable-next-line no-await-in-loop
      const ok = await cancelTask(item.id)
      if (ok) cancelled += 1
    }
    scheduleQueue()
    return { total: targets.length, cancelled }
  }

  async function cancelAllTasks() {
    return cancelTasks(runningTasks.value.map(task => task.id))
  }

  async function cancelTask(id: string) {
    const task = getTaskById(id)
    if (!task || isTerminalTaskStatus(task.status)) return false
    if (cancelBeforeExecution(task)) {
      scheduleQueue()
      return true
    }
    const cancelled = await invoke<boolean>('cancel_task', { taskId: id })
    if (cancelled) {
      if (isTerminalTaskStatus(task.status)) return task.status === 'cancelled'
      if (task.currentNodeId && task.nodeStates?.[task.currentNodeId]) task.nodeStates[task.currentNodeId].status = 'cancelled'
      appendWorkflowNodeLogs(task, task.currentNodeId, '[info] Cancelled')
      task.status = 'cancelled'
      task.message = 'Cancelled'
      task.stageLabel = STAGE_META.cancelled.label
      task.progress = 100
      touch(task)
      markTaskFinished(task, task.updatedAt)
      queuePersist()
      scheduleQueue()
    }
    return cancelled
  }

  async function cancelWorkbenchJob(jobId: string) {
    const ids = tasks.value
      .filter(task => (task.jobId || task.id) === jobId && !isTerminalTaskStatus(task.status))
      .map(task => task.id)
    await cancelTasks(ids)
  }

  async function startSeparation(options: { outputDir?: string; outputLayout?: OutputLayout; outputNaming?: OutputNamingConfig } = {}) {
    if (scanningInput.value) throw new Error(i18n.global.t('separate.inputScanning'))
    const modelStore = useModelStore()
    if (!inputFiles.value.length) {
      throw new Error('Input file is required')
    }
    if (!modelStore.selectedModel.trim()) {
      throw new Error('Model is required')
    }
    const model = modelStore.selectedModel
    const selectedEntry = modelStore.selectedInfo?.name === model
      ? modelStore.selectedInfo
      : modelStore.models.find((item) => item.name === model) || null
    const modelType = selectedEntry?.modelType || null
    const targets = [...inputFiles.value]
    const submittedRuntimeGeneration = audioTrackRuntimeGeneration
    const submittedTrackSelection = new Map<string, number[] | undefined>(targets.map(path => [
      path,
      inputTrackSelection.value[path] ? [...inputTrackSelection.value[path]] : undefined,
    ]))
    // Retry failed worker requests once per submission; file-level read errors
    // remain explicit retries so unreadable media cannot cause a retry loop.
    for (const path of targets) {
      if (retryableAudioTrackProbes.has(path)) retryAudioTrackProbe(path)
    }
    await waitForAudioTrackProbes(targets)
    if (!usesInputTracks.value && targets.some(isVideoInput)) {
      throw new Error(i18n.global.t('separate.audioTrackModeChanged'))
    }
    if (submittedRuntimeGeneration !== audioTrackRuntimeGeneration) {
      throw new Error(i18n.global.t('separate.audioTrackRuntimeChanged'))
    }
    const probeFailed = targets.find(path => audioTrackProbeState.value[path] === 'failed')
    if (probeFailed) throw new Error(i18n.global.t('separate.audioTrackProbeFailedForFile', { name: probeFailed.split(/[\\/]/).pop() }))
    // Files whose metadata was unavailable at submission use the discovered
    // default selection; existing choices remain frozen before any awaits.
    const audioTracksByInput = new Map<string, number[] | undefined>(targets.map(path => [
      path,
      submittedTrackSelection.get(path) ?? inputAudioTracks.value[path]?.map(track => track.index),
    ]))
    for (const [path, selection] of audioTracksByInput) {
      if (selection === undefined) continue
      if (audioTrackSelectionSupported.value !== true) {
        throw new Error(i18n.global.t('separate.audioTrackSelectionUnavailable'))
      }
      const name = path.split(/[\\/]/).pop()
      if (!selection.length) throw new Error(i18n.global.t('separate.noAudioTrackSelected', { name }))
      const available = new Set(inputAudioTracks.value[path]?.map(track => track.index))
      if (selection.some(index => !available.has(index))) {
        throw new Error(i18n.global.t('separate.audioTrackSelectionInvalidForFile', { name }))
      }
    }
    const jobId = createRunId('job')
    const outputLayout = normalizeOutputLayout(options.outputLayout)
    const jobOutput = resolveOutputDirectory(options.outputDir, separateOutputDir.value, windowsPaths.value)
    const outputNaming = normalizeOutputNaming(options.outputNaming)
    const preparedConfig = buildRunConfig({}, modelType, outputLayout, outputNaming)
    const snapshot = await prepareInferenceSnapshot(model)
    if (submittedRuntimeGeneration !== audioTrackRuntimeGeneration) {
      throw new Error(i18n.global.t('separate.audioTrackRuntimeChanged'))
    }
    applyInferenceSnapshot(preparedConfig, snapshot)
    const sharedConfig = markRaw(JSON.parse(JSON.stringify(preparedConfig))) as SeparationRunConfig
    const createdTasks = targets.map((input, batchIndex) => createQueuedTask(
      input,
      model,
      snapshot.parameters,
      modelType,
      jobId,
      jobOutput,
      outputLayout,
      outputNaming,
      batchIndex,
      sharedConfig,
      audioTracksByInput.get(input),
      true,
    ))
    modelStore.recordModelUse(model)
    enqueueTasks(createdTasks)
    return { succeeded: targets.length, failed: 0, total: targets.length, jobId, tasks: createdTasks }
  }

  function workflowDefinitionValidationError(definition: Record<string, unknown>): string {
    const issue = getWorkflowDefinitionIssue(definition, useWorkflowNodeStore().saveNodeTypes)
    if (issue === 'steps-required') return i18n.global.t('workflows.stepsRequired')
    if (issue === 'no-save-outputs') return i18n.global.t('workflows.workflowNoSaveOutputs')
    if (issue === 'invalid-definition') return i18n.global.t('workflows.workflowFormatInvalid')
    if (issue === 'invalid-format') return i18n.global.t('workflows.workflowFormatInvalid')
    return ''
  }

  function validateSeparateWorkflowInput(definition: Record<string, unknown>) {
    const issue = getSeparateWorkflowInputIssue(definition)
    if (issue) throw new Error(i18n.global.t(
      issue.code === 'multiple-inputs' ? 'separate.workflowMultipleInputs' : 'separate.workflowNoInput',
      { count: issue.count },
    ))
  }

  function validateWorkflowRunConfig(config: SeparationRunConfig) {
    const definition = config.workflowDefinition || {}
    const validationError = workflowDefinitionValidationError(definition)
    if (validationError) throw new Error(validationError)
    if (!config.workbench) validateSeparateWorkflowInput(definition)
  }

  async function startWorkflowInference(workflow: WorkflowEntry, options: { inputFiles?: string[]; outputDir?: string; outputLayout?: OutputLayout; outputNaming?: OutputNamingConfig; resolvedInferences?: Record<string, ResolvedInferenceSnapshot> } = {}) {
    if (scanningInput.value) throw new Error(i18n.global.t('separate.inputScanning'))
    if (!workflow?.id) {
      throw new Error('Workflow is required')
    }
    workflow = cloneWorkflow(workflow)
    const targets = [...(options.inputFiles ?? inputFiles.value)]
    if (!targets.length) {
      throw new Error(i18n.global.t('separate.startHintNoInput'))
    }
    if (detectWorkflowFormat(workflow.definition) === 'graph' && !countWorkflowSaveOutputs(workflow.definition)) await useWorkflowNodeStore().load()
    const validationError = workflowDefinitionValidationError(workflow.definition)
    if (validationError) throw new Error(validationError)
    validateSeparateWorkflowInput(workflow.definition)
    const jobId = createRunId('job')
    const outputLayout = normalizeOutputLayout(options.outputLayout)
    const jobOutput = resolveOutputDirectory(options.outputDir, separateOutputDir.value, windowsPaths.value)
    const outputNaming = normalizeOutputNaming(options.outputNaming)
    const config = buildWorkflowRunConfig(workflow, outputLayout, outputNaming)
    if (options.resolvedInferences) config.resolvedInferences = cloneWorkflow(options.resolvedInferences)
    else config.workflowParameters = await prepareWorkflowParameterPlan(workflowParameterTargets(workflow.definition), config)
    const sharedConfig = markRaw(copyWorkflowRunConfig(config))
    const createdTasks = targets.map((input, batchIndex) => createQueuedWorkflowTask(
      input,
      workflow,
      jobId,
      jobOutput,
      outputLayout,
      outputNaming,
      batchIndex,
      sharedConfig,
      true,
    ))
    enqueueTasks(createdTasks)
    return { succeeded: targets.length, failed: 0, total: targets.length, jobId, tasks: createdTasks }
  }
  async function startWorkbenchInference(workflow: WorkflowEntry, bindings: WorkflowRuntimeBindings) {
    if (!isMainTaskOwner()) throw new Error('workbench.mainWindowOnly')
    workflow = cloneWorkflow(workflow)
    bindings = cloneWorkflow(bindings)
    if (detectWorkflowFormat(workflow.definition) === 'graph' && !countWorkflowSaveOutputs(workflow.definition)) await useWorkflowNodeStore().load()
    const validationError = workflowDefinitionValidationError(workflow.definition)
    if (validationError) throw new Error(validationError)
    const nativeGraph = detectWorkflowFormat(workflow.definition) === 'graph'
    const directory = resolveOutputDirectory(bindings.outputDirectory, useSettingsStore().outputDir, windowsPaths.value)
    const prepared = prepareWorkbenchRun(workflow.definition, bindings, directory, windowsPaths.value)
    const jobId = createRunId('job')
    const runtimeEntry = { ...workflow, definition: prepared.definition }
    const layout = nativeGraph ? 'flat' : bindings.outputLayout
    const base = buildWorkflowRunConfig(runtimeEntry, layout)
    if (nativeGraph) base.workflowDefinition = normalizeGraphWorkflowDefinition(cloneWorkflow(workflow.definition))
    base.workflowParameters = await prepareWorkflowParameterPlan(workflowParameterTargets(workflow.definition), base)
    const createdTasks = prepared.runs.map((run, batchIndex) => {
      const created = createQueuedWorkflowTask(run.input, runtimeEntry, jobId, directory, layout, undefined, batchIndex, base)
      created.runConfig!.workbench = {
        version: 1, ...(nativeGraph ? { nativeGraph: true as const } : {}), sourceUpdatedAt: workflow.updatedAt,
        sourceDefinition: workflow.definition, bindings,
        inputs: run.inputs, outputs: run.outputs,
      }
      return created
    })
    enqueueTasks(createdTasks)
    return { jobId, tasks: createdTasks, total: createdTasks.length }
  }

  function createRetryTask(taskId: string, group?: { jobId: string; batchIndex: number }) {
    const existing = getTaskById(taskId)
    if (!existing) return
    if (existing.runConfig?.workbench && existing.runConfig.workflowDefinition) {
      const config = { ...existing.runConfig }
      if (config.workflowParameters) config.workflowParameters = replayWorkflowParameters(config.workflowParameters, existing.workflowParameterResults)
      const snapshot = config.workbench!
      const created = createQueuedWorkflowTask(existing.input, {
        id: config.workflowId!, name: config.workflowName || existing.model, description: '',
        definition: snapshot.sourceDefinition, format: detectWorkflowFormat(snapshot.sourceDefinition),
        formatVersion: WORKFLOW_FORMAT_VERSION, createdAt: existing.createdAt, updatedAt: snapshot.sourceUpdatedAt,
      }, group?.jobId, existing.jobOutput || existing.output, config.outputLayout, config.outputNaming, group?.batchIndex, config)
      created.output = existing.output
      created.retryOf = existing.id
      return created
    }
    const outputLayout = normalizeOutputLayout(existing.runConfig?.outputLayout)
    const windows = windowsPaths.value
    const isAbsolute = (path: string) => windows ? /^(?:[A-Za-z]:[/\\]|[/\\]{2})/.test(path) : path.startsWith('/')
    let jobOutput = existing.jobOutput
    if (!jobOutput || !isAbsolute(jobOutput)) {
      const output = existing.output
      if (!isAbsolute(output)) throw new Error(i18n.global.t('separate.retryOutputDirectoryUnknown'))
      if (outputLayout === 'folders') {
        const folderName = output.split(windows ? /[/\\]/ : /[/]/).filter(Boolean).pop()
        const inputName = inputStemSegment(existing.input, existing.resultId || existing.id, windows)
        const matchesInput = windows ? folderName?.toLowerCase() === inputName.toLowerCase() : folderName === inputName
        if (!matchesInput) throw new Error(i18n.global.t('separate.retryOutputDirectoryUnknown'))
        jobOutput = output.replace(windows ? /[^/\\]+[/\\]*$/ : /[^/]+[/]*$/, '')
        if (jobOutput.length > 1 && !(windows && /^[A-Za-z]:[/\\]$/.test(jobOutput))) {
          jobOutput = jobOutput.replace(windows ? /[/\\]$/ : /[/]$/, '')
        }
      } else {
        jobOutput = output
      }
    }
    if (existing.runConfig?.runMode === 'workflow' && existing.runConfig.workflowId && existing.runConfig.workflowName && existing.runConfig.workflowDefinition) {
      validateSeparateWorkflowInput(existing.runConfig.workflowDefinition)
      const config = cloneWorkflow(existing.runConfig)
      if (config.workflowParameters) config.workflowParameters = replayWorkflowParameters(config.workflowParameters, existing.workflowParameterResults)
      const task = createQueuedWorkflowTask(existing.input, {
        id: existing.runConfig.workflowId,
        name: existing.runConfig.workflowName,
        description: '',
        definition: existing.runConfig.workflowDefinition,
        format: detectWorkflowFormat(existing.runConfig.workflowDefinition),
        formatVersion: WORKFLOW_FORMAT_VERSION,
        createdAt: existing.createdAt,
        updatedAt: existing.updatedAt,
      }, group?.jobId, jobOutput, outputLayout, config.outputNaming, group?.batchIndex, config)
      task.retryOf = existing.id
      return task
    }
    const modelStore = useModelStore()
    const retryParams = existing.runConfig?.inferenceParams || {}
    const persistedModelType = existing.runConfig?.modelType ?? null
    const modelEntry = modelStore.models.find((item) => item.name === existing.model) || null
    const modelType = modelEntry?.modelType || persistedModelType || null
    const task = createQueuedTask(existing.input, existing.model, retryParams, modelType, group?.jobId, jobOutput, outputLayout, existing.runConfig?.outputNaming, group?.batchIndex, undefined, existing.audioTracks)
    if (existing.runConfig) task.runConfig = markRaw(JSON.parse(JSON.stringify(existing.runConfig)))
    task.retryOf = existing.id
    return task
  }

  async function retryTask(taskId: string) {
    const task = createRetryTask(taskId)
    if (task) enqueueTasks([task])
    return task
  }

  function retryFailedTasks(taskIds: string[]) {
    const ids = new Set(taskIds)
    const candidates = failedTasksToRetry(tasks.value.filter(task => ids.has(task.id)), tasks.value)
    const groups = new Map<string, { jobId: string; batchIndex: number }>()
    const created: SeparationTask[] = []
    const errors: { taskId: string; message: string }[] = []
    for (const previous of sortJobTasks(candidates)) {
      const key = JSON.stringify([taskJobId(previous), previous.model, previous.jobOutput,
        withoutBatchInputs(previous.runConfig), previous.workflowParameterResults])
      const group = groups.get(key) || { jobId: createRunId('job'), batchIndex: 0 }
      groups.set(key, group)
      try {
        const next = createRetryTask(previous.id, group)
        if (next) { created.push(next); group.batchIndex++ }
      } catch (error) {
        errors.push({ taskId: previous.id, message: error instanceof Error ? error.message : String(error) })
      }
    }
    // Preserve complete retry groups before handing any of them to a Worker.
    enqueueTasks(created)
    return { tasks: created, errors }
  }

  async function rerunWithCurrentParameters(candidates: SeparationTask[]) {
    const created: SeparationTask[] = []
    const errors: { taskId: string; message: string }[] = []
    const groups = new Map<string, { items: SeparationTask[]; config: SeparationRunConfig; selected: string[] }>()
    const sourceJobs = new Set<string>()
    const outputRoot = separateOutputDir.value
    const outputLayout = separateOutputLayout.value
    const namingTemplate = separateOutputNamingTemplate.value
    const stemOrder = [...separateCustomStemOrder.value]
    const context = cloneWorkflow(parameterContext.value)
    const store = useModelStore()

    // A worker uses the first file's config for the entire batch. Freeze output
    // settings before requesting metadata and keep incompatible stems apart.
    for (const item of candidates) {
      const source = taskJobId(item)
      if (item.runConfig?.runMode === 'workflow' || preparingRerunJobs.value.has(source)) continue
      const selected = item.runConfig?.selectedStems || []
      const key = JSON.stringify([source, item.model, selected])
      let group = groups.get(key)
      if (!group) {
        const config = buildRunConfig({}, item.runConfig?.modelType, outputLayout)
        config.selectedStems = [...selected]
        group = { items: [], config, selected: [...selected] }
        groups.set(key, group)
        sourceJobs.add(source)
      }
      group.items.push(item)
    }

    const snapshots = new Map<string, Promise<{ info: ModelEntry; snapshot: ResolvedInferenceSnapshot }>>()
    sourceJobs.forEach(id => preparingRerunJobs.value.add(id))
    try {
      for (const { items, config, selected } of groups.values()) {
        const model = items[0].model
        let info: ModelEntry
        try {
          const prepared = snapshots.get(model) || prepareInferenceEntry(model, context)
          snapshots.set(model, prepared)
          const resolved = await prepared
          info = resolved.info
          applyInferenceSnapshot(config, resolved.snapshot)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          for (const item of items) errors.push({ taskId: item.id, message })
          continue
        }
        const entry = store.models.find(item => item.name === model)
        config.modelType = info.modelType || entry?.modelType || config.modelType
        const stems = selected.length ? selected : parseModelInstruments(info.configInstruments || entry?.configInstruments)
        config.outputNaming = normalizeOutputNaming(
          buildOutputNaming(namingTemplate, stems.length ? normalizeStemOrder(stemOrder, stems) : stemOrder),
        )
        const jobId = createRunId('job')
        items.forEach((item, index) => {
          const next = createQueuedTask(item.input, model, config.inferenceParams, config.modelType,
            jobId, outputRoot, config.outputLayout, config.outputNaming, index, config, item.audioTracks)
          next.retryOf = item.id
          created.push(next)
        })
      }
      enqueueTasks(created)
      return { tasks: created, errors }
    } finally {
      sourceJobs.forEach(id => preparingRerunJobs.value.delete(id))
    }
  }

  async function rerunTaskWithCurrentParameters(taskId: string) {
    const previous = getTaskById(taskId)
    if (!previous) return
    const result = await rerunWithCurrentParameters([previous])
    if (result.errors.length) throw new Error(result.errors[0].message)
    return result.tasks[0]
  }

  async function rerunFailedTasksWithCurrentParameters(taskIds: string[]) {
    const ids = new Set(taskIds)
    const candidates = failedTasksToRetry(tasks.value.filter(task => ids.has(task.id)), tasks.value)
    return rerunWithCurrentParameters(sortJobTasks(candidates))
  }

  return {
    cancelWorkbenchJob,
    watchWorkbenchTasks,
    startWorkbenchInference,
    initialized,
    tasks,
    activeTaskId,
    activeTask,
    completedTasks,
    runningTasks,
    activeWorkerTasks,
    taskBoardTasks,
    resultTasks,
    allJobs,
    resultJobs,
    sessionTasks,
    sessionJobs,
    queuedTasks,
    failedTasks,
    focusedResultTaskId,
    focusedTaskId,
    inputEntries,
    inputFiles,
    scanningInput,
    submittingJob,
    cancelInputScan,
    usesInputTracks,
    hasVideoInput,
    inputAudioTracks,
    inputTrackSelection,
    audioTrackProbeState,
    audioTrackProbeErrors,
    audioTrackSelectionSupported,
    blockingInputPaths,
    audioTrackLanguages,
    setAudioTrackLanguage,
    retryAudioTrackProbe,
    inputPath,
    separateRunMode,
    ensembleEnabled,
    ensembleModels,
    ensembleStem,
    ensembleModelStems,
    ensembleType,
    ensembleWeights,
    separateTemporaryOutputDir,
    separateOutputDir,
    separateOutputLayout,
    separateOutputNamingTemplate,
    separateCustomStemOrder,
    modelListViewMode,
    modelListSortMode,
    modelListPageSize,
    useTta,
    ttaOverride,
    parameterContext,
    refreshParameterPreferences,
    parameterMode,
    customParameterIntent,
    selectedParameterResolution,
    legacyParameterBackup,
    legacyParameterChoices,
    pendingLegacyParameters,
    previewLegacyParameters,
    resolveLegacyParameters,
    applyParameterSettings,
    prepareInferenceSnapshots,
    prepareComfyExportParameters,
    batch_size,
    overlap_size,
    num_overlap,
    chunk_size,
    standardize,
    normalize,
    selectedStems,
    selectedStemsCleared,
    window_size,
    aggression,
    enable_post_process,
    post_process_threshold,
    high_end_process,
    restoreInferenceNumberFallback,
    initialize,
    handleWorkerEvent,
    pickFiles,
    pickInputFolder,
    addPaths,
    addInputFiles,
    moveInputEntry,
    removeInputEntry,
    removeInputFile,
    clearInputFiles,
    clearInputsWithUndo,
    canUndoInputClear,
    undoInputClear,
    revealPath,
    trashPaths,
    trashResultPaths,
    resultTrashEmptyDirs,
    resultTrashTargets,
    resultTrashTargetsForTasks,
    primaryRevealPath,
    getTaskById,
    getJobById,
    taskJobId,
    focusResultTask,
    focusTask,
    removeTask,
    removeTasks,
    removeSessionJob,
    clearFinishedSessionJobs,
    removeResult,
    removeResults,
    getRemovalTasks,
    removeWorkflowRun,
    removeSeparationRuns,
    clearResults,
    clearHistory,
    cancelTask,
    cancelTasks,
    cancelAllTasks,
    startSeparation,
    startWorkflowInference,
    retryTask,
    retryFailedTasks,
    preparingRerunJobs,
    rerunTaskWithCurrentParameters,
    rerunFailedTasksWithCurrentParameters,
    scheduleQueue,
    applySelectedModelDefaults,
    saveCurrentModelState,
    getSavedModelState,
    normalizeInferenceInputsBeforeSubmit,
  }
})
