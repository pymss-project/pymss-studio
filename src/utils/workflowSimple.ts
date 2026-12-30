import {
  detectWorkflowFormat,
  normalizeGraphBatch,
  hasInvalidSimpleStructure,
  hasInvalidSimpleInferenceNumbers,
  SIMPLE_INFERENCE_NUMBER_FIELDS,
  isWorkflowSaveNodeType,
  isWorkflowSeparationNodeType,
  isSimpleAudioOperation,
  isSimpleProcessingAlgorithm,
  simpleProcessingInputLimits,
  type SimpleAudioOperation,
  type SimpleProcessingAlgorithm,
} from '@/workflows/formats'
import { explicitOverlapStepIds, workflowModelName } from '@/workflows/inferencePolicy'
import { analyzeWorkflowInputs } from '@/utils/workflowInputs'
import type { ModelDefaultInferenceParams } from '@/stores/model'

export {
  SIMPLE_ENSEMBLE_ALGORITHMS,
  SIMPLE_AUDIO_OPERATIONS,
  isSimpleAudioOperation,
  isSimpleProcessingAlgorithm,
  simpleProcessingInputLimits,
  type SimpleEnsembleAlgorithm,
  type SimpleAudioOperation,
  type SimpleProcessingAlgorithm,
} from '@/workflows/formats'

/**
 * Simple creator <-> pymss YAML workflow adapter.
 *
 * The simple creator edits a linear list of separation steps plus optional
 * Studio Ensemble and audio processing nodes. Separation steps are stored
 * directly as a pymss YAML workflow dict:
 *
 *   { version: 1, defaults: { device, output_format, inference_params },
 *     steps: [ { id, model, input, stems, save, output_names, ... } ] }
 *
 * pymss.workflow.load_workflow_data parses the native subset and
 * compile_workflow_to_dag builds the base DAG. The Studio worker then appends
 * ``ensembles`` as native pymss graph nodes. ``save`` keeps pymss' directory
 * contract while filename metadata is wired into each save node by the worker.
 */
export type SimpleWorkflowReasonCode =
  | 'graph_workflow'
  | 'advanced_parameters'
  | 'invalid_definition'

export type PymssYamlStep = {
  id: string
  model: string
  input: string
  stems: string[]
  save: Record<string, unknown>
  /** Studio-only filename templates keyed by output stem. */
  output_names?: Record<string, string>
  inference_params?: SimpleWorkflowInferenceParams
  model_type?: string
  model_path?: string
  config_path?: string
  model_dir?: string
  device?: string
  output_format?: string
  use_tta?: boolean
}

export type SimpleWorkflowInferenceParams = ModelDefaultInferenceParams & {
  enable_tta?: boolean
}

export type PymssYamlEnsemble = {
  id: string
  inputs: Array<{ source: string; weight: number }>
  algorithm: SimpleProcessingAlgorithm
  output_stem: string
  save?: string | false
  output_name?: string
}

export type PymssYamlWorkflow = {
  version: number
  defaults: {
    device: string
    output_format: string
    wav_bit_depth?: WavBitDepth
    flac_bit_depth?: FlacBitDepth
    model_dir?: string | null
    inference_params?: Record<string, unknown>
  }
  /** Studio-only canvas state; ignored by pymss at runtime. */
  studio?: SimpleEditorUi
  steps: PymssYamlStep[]
  /** Studio extension compiled into pymss DAG nodes by the worker. */
  ensembles?: PymssYamlEnsemble[]
}

export type SimpleStepDraft = {
  id: string
  model: string
  /** For read-only previews of workflows with explicit local model files. */
  modelPath?: string
  modelType?: string
  input: string
  stems: string[]
  save: Record<string, string>
  outputNames: Record<string, string>
  /** Absent means this step follows the current model-level global settings. */
  inferenceParams?: SimpleWorkflowInferenceParams
}

export type SimpleEnsembleDraft = {
  id: string
  inputs: Array<{ source: string; weight: number }>
  algorithm: SimpleProcessingAlgorithm
  outputStem: string
  save: boolean
  outputName: string
}

export type SimpleEditorPoint = { x: number; y: number }

export type SimpleEditorBounds = {
  x: number
  y: number
  width: number
  height: number
}

export type SimpleEditorUi = {
  editor: 'simple'
  viewport: { x: number; y: number; zoom: number }
  nodes: Record<string, SimpleEditorPoint>
  /** Distinguishes an explicit overlap of zero from the legacy model-default sentinel. */
  nativeInferenceSteps?: string[]
}

/** Calculate a centered viewport that contains all visible simple-editor nodes. */
export function fitSimpleEditorViewport(
  bounds: SimpleEditorBounds[],
  canvasWidth: number,
  canvasHeight: number,
  options: { padding?: number; minZoom?: number; maxZoom?: number } = {},
) {
  const validBounds = bounds.filter(item => [item.x, item.y, item.width, item.height].every(Number.isFinite))
  if (!validBounds.length || !Number.isFinite(canvasWidth) || !Number.isFinite(canvasHeight) || canvasWidth <= 0 || canvasHeight <= 0) {
    return { x: 0, y: 0, zoom: 1 }
  }

  const paddingValue = Number(options.padding ?? 48)
  const minZoomValue = Number(options.minZoom ?? 0.35)
  const maxZoomValue = Number(options.maxZoom ?? 1.8)
  const padding = Number.isFinite(paddingValue) ? Math.max(0, paddingValue) : 48
  const minZoom = Number.isFinite(minZoomValue) ? Math.max(0.01, minZoomValue) : 0.35
  const maxZoom = Number.isFinite(maxZoomValue) ? Math.max(minZoom, maxZoomValue) : Math.max(minZoom, 1.8)
  const left = Math.min(...validBounds.map(item => item.x))
  const top = Math.min(...validBounds.map(item => item.y))
  const right = Math.max(...validBounds.map(item => item.x + Math.max(0, item.width)))
  const bottom = Math.max(...validBounds.map(item => item.y + Math.max(0, item.height)))
  const contentWidth = Math.max(1, right - left)
  const contentHeight = Math.max(1, bottom - top)
  const availableWidth = Math.max(1, canvasWidth - padding * 2)
  const availableHeight = Math.max(1, canvasHeight - padding * 2)
  const zoom = Math.min(maxZoom, Math.max(minZoom, Math.min(availableWidth / contentWidth, availableHeight / contentHeight)))

  return {
    x: (canvasWidth - contentWidth * zoom) / 2 - left * zoom,
    y: (canvasHeight - contentHeight * zoom) / 2 - top * zoom,
    zoom,
  }
}

export const SIMPLE_WAV_BIT_DEPTHS = ['FLOAT', 'PCM_24', 'PCM_16'] as const
export const SIMPLE_FLAC_BIT_DEPTHS = ['PCM_24', 'PCM_16'] as const
type WavBitDepth = typeof SIMPLE_WAV_BIT_DEPTHS[number]
type FlacBitDepth = typeof SIMPLE_FLAC_BIT_DEPTHS[number]

export type SimpleDraft = {
  defaultDevice: string
  defaultFormat: string
  wavBitDepth?: WavBitDepth
  flacBitDepth?: FlacBitDepth
  /** Null means normalization follows the model/global fallback chain. */
  defaultNormalize: boolean | null
  steps: SimpleStepDraft[]
  ensembles: SimpleEnsembleDraft[]
  ui: SimpleEditorUi
}

const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v)

function isBitDepth<T extends string>(value: unknown, options: readonly T[]): value is T {
  return typeof value === 'string' && options.some(option => option === value)
}

const SIMPLE_INFERENCE_BOOLEAN_FIELDS = new Set<keyof SimpleWorkflowInferenceParams>([
  'standardize',
  'normalize',
  'enable_post_process',
  'high_end_process',
  'enable_tta',
])

export const SIMPLE_INFERENCE_FIELDS = new Set<string>([
  ...SIMPLE_INFERENCE_NUMBER_FIELDS,
  ...SIMPLE_INFERENCE_BOOLEAN_FIELDS,
])
const SIMPLE_DEFAULT_INFERENCE_FIELDS = new Set(['normalize'])

/** Keep only inference values the simple editor can represent losslessly. */
export function normalizeSimpleInferenceParams(value: unknown): SimpleWorkflowInferenceParams | undefined {
  if (!isRecord(value) || hasInvalidSimpleInferenceNumbers(value)) return undefined
  const normalized: Record<string, number | boolean> = {}
  for (const [key, raw] of Object.entries(value)) {
    if (SIMPLE_INFERENCE_NUMBER_FIELDS.has(key as keyof SimpleWorkflowInferenceParams)) {
      const number = key === 'batch_size' ? normalizeGraphBatch(raw) : raw
      if (typeof number === 'number') normalized[key] = number
      continue
    }
    if (SIMPLE_INFERENCE_BOOLEAN_FIELDS.has(key as keyof SimpleWorkflowInferenceParams) && typeof raw === 'boolean') {
      normalized[key] = raw
    }
  }
  return Object.keys(normalized).length ? normalized as SimpleWorkflowInferenceParams : undefined
}

export function setSimpleStepInferenceOverrides(
  draft: SimpleDraft,
  step: SimpleStepDraft,
  values: Record<string, number | boolean>,
  modelDefaultKeys: readonly string[] = [],
) {
  step.inferenceParams = normalizeSimpleInferenceParams(values)
  const nativeSteps = new Set(draft.ui.nativeInferenceSteps)
  if (step.inferenceParams?.overlap_size === 0 && !modelDefaultKeys.includes('overlap_size')) nativeSteps.add(step.id)
  else nativeSteps.delete(step.id)
  if (nativeSteps.size) draft.ui.nativeInferenceSteps = [...nativeSteps]
  else delete draft.ui.nativeInferenceSteps
}

export type ComfyOverview = {
  nodeCount: number
  linkCount: number
  separateCount: number
  outputCount: number
  models: string[]
  missingModelAssignment: boolean
  inputSlots: string[]
}

/** Read-only overview of a comfy-mss graph for the workflows page: node /
 * separation / output counts, referenced models, and runtime input slots
 * (load nodes with an input_name widget — pymss >= 2.1.2 contract). */
export function analyzeComfyOverview(definition: unknown, saveNodeTypes?: ReadonlySet<string>): ComfyOverview | null {
  if (!isRecord(definition) || !Array.isArray(definition.nodes)) return null
  const nodes = definition.nodes as any[]
  const models: string[] = []
  let missingModelAssignment = false
  let separateCount = 0
  let outputCount = 0
  for (const node of nodes) {
    const type = String(node?.type || '')
    if (isWorkflowSeparationNodeType(type)) {
      separateCount += 1
      const model = workflowModelName(node.widgets_values?.[0] || node.properties?.model_name || node.model_path, type)
      if (!model) missingModelAssignment = true
      if (model && !models.includes(model)) models.push(model)
    }
    if (isWorkflowSaveNodeType(type, saveNodeTypes)) outputCount += 1
  }
  return {
    nodeCount: nodes.length,
    linkCount: Array.isArray(definition.links) ? definition.links.length : 0,
    separateCount,
    outputCount,
    missingModelAssignment,
    models,
    inputSlots: analyzeWorkflowInputs(definition).slots.map(slot => slot.name),
  }
}

/** Read a pymss YAML workflow dict into the editor's draft shape. */
export function hydrateSimpleWorkflow(definition: unknown): SimpleDraft {
  if (!isRecord(definition) || !Array.isArray(definition.steps)) {
    return {
      defaultDevice: 'auto', defaultFormat: 'wav', defaultNormalize: null,
      steps: [], ensembles: [], ui: createDefaultSimpleEditorUi(),
    }
  }
  const defaults = isRecord(definition.defaults) ? definition.defaults : {}
  const inference = isRecord(defaults.inference_params) ? defaults.inference_params : {}
  const steps = (definition.steps as any[])
    .filter(isRecord)
    .map((raw, index): SimpleStepDraft => ({
      id: String(raw.id || `step${index + 1}`),
      model: String(raw.model || ''),
      ...(typeof raw.model_path === 'string' && raw.model_path.trim() ? { modelPath: raw.model_path.trim() } : {}),
      modelType: typeof raw.model_type === 'string' && raw.model_type.trim() ? raw.model_type.trim() : undefined,
      input: String(raw.input || 'input'),
      stems: raw.stems == null
        ? []
        : (Array.isArray(raw.stems) ? raw.stems : [raw.stems]).map(s => String(s)),
      save: isRecord(raw.save)
        ? Object.fromEntries(Object.entries(raw.save)
          .filter(([, value]) => value !== false && value !== null && value !== undefined && Boolean(String(value).trim()))
          .map(([k, v]) => [k, String(v)]))
        : {},
      outputNames: isRecord(raw.output_names)
        ? Object.fromEntries(Object.entries(raw.output_names).map(([k, v]) => [k, String(v)]))
        : {},
      inferenceParams: normalizeSimpleInferenceParams(raw.inference_params),
    }))
  const ensembles = (Array.isArray(definition.ensembles) ? definition.ensembles : [])
    .filter(isRecord)
    .map((raw, index): SimpleEnsembleDraft => {
      const algorithm = String(raw.algorithm || 'avg_wave')
      return {
        id: String(raw.id || `ensemble${index + 1}`),
        inputs: (Array.isArray(raw.inputs) ? raw.inputs : [])
          .filter(isRecord)
          .map(input => ({
            source: String(input.source || ''),
            weight: Number.isFinite(Number(input.weight)) && Number(input.weight) > 0
              ? Number(input.weight)
              : 1,
          })),
        algorithm: isSimpleProcessingAlgorithm(algorithm) ? algorithm : 'avg_wave',
        outputStem: String(raw.output_stem || ''),
        save: typeof raw.save === 'string' ? Boolean(raw.save.trim()) : raw.save === true,
        outputName: String(raw.output_name || (isSimpleAudioOperation(algorithm) ? '%filename%_%stem%_%step%' : '%filename%_%stem%_Ensemble')),
      }
    })
  return {
    defaultDevice: String(defaults.device || 'auto'),
    defaultFormat: String(defaults.output_format ?? '').trim().toLowerCase() || 'wav',
    ...(isBitDepth(defaults.wav_bit_depth, SIMPLE_WAV_BIT_DEPTHS) ? { wavBitDepth: defaults.wav_bit_depth } : {}),
    ...(isBitDepth(defaults.flac_bit_depth, SIMPLE_FLAC_BIT_DEPTHS) ? { flacBitDepth: defaults.flac_bit_depth } : {}),
    defaultNormalize: typeof inference.normalize === 'boolean' ? inference.normalize : null,
    steps,
    ensembles,
    ui: hydrateSimpleEditorUi(definition.studio, steps, ensembles),
  }
}

/** Build a pymss YAML workflow dict from the editor draft. */
export function buildSimpleWorkflowDefinition(draft: SimpleDraft): PymssYamlWorkflow {
  const defaultInference = draft.defaultNormalize === null
    ? undefined
    : { normalize: draft.defaultNormalize }
  return {
    version: 1,
    defaults: {
      device: draft.defaultDevice || 'auto',
      output_format: draft.defaultFormat || 'wav',
      ...(draft.wavBitDepth ? { wav_bit_depth: draft.wavBitDepth } : {}),
      ...(draft.flacBitDepth ? { flac_bit_depth: draft.flacBitDepth } : {}),
      ...(defaultInference ? { inference_params: defaultInference } : {}),
    },
    studio: normalizeSimpleEditorUi(draft.ui, draft.steps, draft.ensembles),
    steps: draft.steps.map((step, index) => {
      const inferenceParams = normalizeSimpleInferenceParams(step.inferenceParams)
      return {
        id: step.id || `step${index + 1}`,
        model: step.model,
        ...(step.modelType?.trim() ? { model_type: step.modelType.trim() } : {}),
        input: step.input || 'input',
        stems: [...step.stems],
        save: { ...step.save },
        output_names: { ...step.outputNames },
        ...(inferenceParams ? { inference_params: inferenceParams } : {}),
      }
    }),
    ...(draft.ensembles.length
      ? {
          ensembles: draft.ensembles.map((ensemble, index) => ({
            id: ensemble.id || `ensemble${index + 1}`,
            inputs: ensemble.inputs.map(input => ({
              source: input.source,
              weight: Number.isFinite(input.weight) && input.weight > 0 ? input.weight : 1,
            })),
            algorithm: ensemble.algorithm,
            output_stem: ensemble.outputStem.trim(),
            save: ensemble.save ? 'Default' : false,
            output_name: ensemble.outputName.trim() || (isSimpleAudioOperation(ensemble.algorithm) ? '%filename%_%stem%_%step%' : '%filename%_%stem%_Ensemble'),
          })),
        }
      : {}),
  }
}

export function createDefaultSimpleEditorUi(
  steps: SimpleStepDraft[] = [],
  ensembles: SimpleEnsembleDraft[] = [],
): SimpleEditorUi {
  const saveX = Math.max(1040, 360 + (steps.length + ensembles.length) * 330)
  const nodes: Record<string, SimpleEditorPoint> = {
    input: { x: 64, y: 220 },
    save: { x: saveX, y: 220 },
  }
  steps.forEach((step, index) => {
    nodes[step.id || `step${index + 1}`] = { x: 360 + index * 330, y: 190 + (index % 2) * 140 }
  })
  ensembles.forEach((ensemble, index) => {
    nodes[ensemble.id || `ensemble${index + 1}`] = {
      x: 360 + steps.length * 330 + index * 330,
      y: 220 + (index % 2) * 140,
    }
  })
  return { editor: 'simple', viewport: { x: 0, y: 0, zoom: 1 }, nodes }
}

function hydrateSimpleEditorUi(
  value: unknown,
  steps: SimpleStepDraft[],
  ensembles: SimpleEnsembleDraft[],
): SimpleEditorUi {
  const fallback = createDefaultSimpleEditorUi(steps, ensembles)
  if (!isRecord(value)) return fallback
  const viewportValue = isRecord(value.viewport) ? value.viewport : {}
  const nodeValues = isRecord(value.nodes) ? value.nodes : {}
  const x = Number(viewportValue.x)
  const y = Number(viewportValue.y)
  const zoom = Number(viewportValue.zoom)
  const nodes = { ...fallback.nodes }
  Object.entries(nodeValues).forEach(([id, point]) => {
    if (!isRecord(point)) return
    const px = Number(point.x)
    const py = Number(point.y)
    if (Number.isFinite(px) && Number.isFinite(py)) nodes[id] = { x: Math.round(px), y: Math.round(py) }
  })
  steps.forEach((step, index) => {
    const id = step.id || `step${index + 1}`
    if (!nodes[id]) nodes[id] = { x: 360 + index * 330, y: 190 + (index % 2) * 140 }
  })
  ensembles.forEach((ensemble, index) => {
    const id = ensemble.id || `ensemble${index + 1}`
    if (!nodes[id]) nodes[id] = { x: 360 + steps.length * 330 + index * 330, y: 220 + (index % 2) * 140 }
  })
  const explicitOverlap = explicitOverlapStepIds(value)
  const nativeInferenceSteps = steps.filter(step => step.inferenceParams?.overlap_size === 0
    && explicitOverlap.has(step.id.trim())).map(step => step.id)
  return {
    editor: 'simple',
    viewport: {
      x: Number.isFinite(x) ? x : fallback.viewport.x,
      y: Number.isFinite(y) ? y : fallback.viewport.y,
      zoom: Number.isFinite(zoom) && zoom > 0 ? Math.min(2, Math.max(0.35, zoom)) : fallback.viewport.zoom,
    },
    nodes,
    ...(nativeInferenceSteps.length ? { nativeInferenceSteps } : {}),
  }
}

function normalizeSimpleEditorUi(
  value: SimpleEditorUi | undefined,
  steps: SimpleStepDraft[],
  ensembles: SimpleEnsembleDraft[],
): SimpleEditorUi {
  const hydrated = hydrateSimpleEditorUi(value, steps, ensembles)
  const validIds = new Set([
    'input',
    'save',
    ...steps.map((step, index) => step.id || `step${index + 1}`),
    ...ensembles.map((ensemble, index) => ensemble.id || `ensemble${index + 1}`),
  ])
  hydrated.nodes = Object.fromEntries(Object.entries(hydrated.nodes).filter(([id]) => validIds.has(id)))
  return hydrated
}

export function createStepDraft(index: number): SimpleStepDraft {
  return {
    id: `step${index + 1}`,
    model: '',
    modelType: undefined,
    input: index === 0 ? 'input' : '',
    stems: [],
    save: {},
    outputNames: {},
    inferenceParams: undefined,
  }
}

export function createEnsembleDraft(index: number): SimpleEnsembleDraft {
  return {
    id: `ensemble${index + 1}`,
    inputs: [{ source: '', weight: 1 }, { source: '', weight: 1 }],
    algorithm: 'avg_wave',
    outputStem: 'Ensemble',
    save: true,
    outputName: '%filename%_%stem%_Ensemble',
  }
}

export function createAudioOperationDraft(operation: SimpleAudioOperation, index: number): SimpleEnsembleDraft {
  const stems: Record<SimpleAudioOperation, string> = { sum: 'Sum', subtract: 'Difference', invert: 'Inverted' }
  return {
    id: `${operation}${index + 1}`,
    inputs: Array.from({ length: simpleProcessingInputLimits(operation).min }, () => ({ source: '', weight: 1 })),
    algorithm: operation,
    outputStem: stems[operation],
    save: true,
    outputName: '%filename%_%stem%_%step%',
  }
}

const SIMPLE_FILENAME_TOKENS = /%([A-Za-z_][A-Za-z0-9_]*)%/g
const SIMPLE_AUDIO_SUFFIX = /\.(?:wav|flac|mp3|m4a)$/i
const SIMPLE_INVALID_FILENAME_CHARS = /[\u0000-\u001f<>:"/\\|?*]+/g
const SIMPLE_WINDOWS_RESERVED_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  ...Array.from({ length: 9 }, (_, index) => `COM${index + 1}`),
  ...Array.from({ length: 9 }, (_, index) => `LPT${index + 1}`),
])

export type SimpleOutputFilenamePreviewOptions = {
  stem: string
  model?: string
  stepId?: string
  index?: number
  inputName?: string
  outputFormat?: string
}

function filenamePart(value: unknown, fallback: string) {
  const text = String(value || '').trim()
  if (!text) return fallback
  const basename = text.split(/[\\/]/).pop() || text
  return basename.replace(/\.[^.]+$/, '') || fallback
}

/**
 * Render the filename shown in the simple editor's save-node preview.
 *
 * The editor does not have a runtime input file yet, so `%filename%` uses
 * `input.wav` as a stable example. Keep this in sync with the worker's
 * `_render_simple_filename` sanitizer so users see the same extension and
 * invalid-character handling before they run the workflow.
 */
export function renderSimpleOutputFilename(
  template: unknown,
  options: SimpleOutputFilenamePreviewOptions,
) {
  const inputName = filenamePart(options.inputName, 'input')
  const model = filenamePart(options.model, 'model')
  const stem = String(options.stem || '').trim() || 'output'
  const stepId = String(options.stepId || '').trim() || 'step'
  const index = String(Math.max(1, Number(options.index) || 1))
  const format = String(options.outputFormat || 'wav').trim().replace(/^\./, '').toLowerCase() || 'wav'
  const replacements: Record<string, string> = {
    filename: inputName,
    track: inputName,
    stem,
    model,
    step: stepId,
    index,
  }
  const rawTemplate = String(template || '%filename%_%stem%_%model%').trim()
  const withoutSuffix = rawTemplate.replace(SIMPLE_AUDIO_SUFFIX, '')
  const rendered = withoutSuffix.replace(SIMPLE_FILENAME_TOKENS, (token, key: string) => replacements[key.toLowerCase()] || token)
  const safe = rendered.replace(SIMPLE_INVALID_FILENAME_CHARS, '_').trim().replace(/^[ .]+|[ .]+$/g, '')
    || stem
    || 'output'
  const basename = safe.split('.', 1)[0].toUpperCase()
  const normalized = SIMPLE_WINDOWS_RESERVED_NAMES.has(basename) ? `_${safe}` : safe
  return `${normalized}.${format}`
}

/** Split a catalog model's instruments/target stem into a deduped stem list. */
export function parseModelStems(value?: unknown): string[] {
  const seen = new Set<string>()
  const rawItems = Array.isArray(value)
    ? value
    : String(value || '').split(/[,\uFF0C;\uFF1B/|\n]+/)
  return rawItems
    .map(item => String(item || '').trim().replace(/^[\s"'\[\](){}]+|[\s"'\[\](){}]+$/g, ''))
    .filter((item) => {
      if (!item) return false
      const key = item.toLowerCase()
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
}

/** Stems offered for a model, derived from the catalog entry fields. */
export function configuredStemsFor(model?: ModelEntryLike): string[] {
  return parseModelStems(model?.configInstruments || model?.configTargetInstrument || model?.targetStem)
}

type ModelEntryLike = {
  configInstruments?: string
  configTargetInstrument?: string
  targetStem?: string
}

const SIMPLE_DEFINITION_FIELDS = new Set(['version', 'defaults', 'steps', 'ensembles', 'studio'])
const SIMPLE_DEFAULT_FIELDS = new Set(['device', 'output_format', 'inference_params', 'wav_bit_depth', 'flac_bit_depth'])
const SIMPLE_STEP_FIELDS = new Set(['id', 'model', 'model_type', 'input', 'stems', 'save', 'output_names', 'inference_params'])
const SIMPLE_ENSEMBLE_FIELDS = new Set(['id', 'inputs', 'algorithm', 'output_stem', 'save', 'output_name'])
const SIMPLE_ENSEMBLE_INPUT_FIELDS = new Set(['source', 'weight'])

function hasUnsupportedFields(value: Record<string, unknown>, allowed: Set<string>): boolean {
  return Object.keys(value).some(key => !allowed.has(key))
}

function hasInvalidSimpleEditorUi(value: unknown): boolean {
  if (value == null) return false
  if (!isRecord(value) || value.editor !== 'simple') return true
  if (!isRecord(value.viewport) || !isRecord(value.nodes)) return true
  const viewport = value.viewport
  if (![viewport.x, viewport.y, viewport.zoom].every(item => typeof item === 'number' && Number.isFinite(item))) return true
  return Object.values(value.nodes).some(point => (
    !isRecord(point)
    || typeof point.x !== 'number'
    || typeof point.y !== 'number'
    || !Number.isFinite(point.x)
    || !Number.isFinite(point.y)
  ))
}

function usesAdvancedSimpleParameters(definition: Record<string, unknown>): boolean {
  if (hasUnsupportedFields(definition, SIMPLE_DEFINITION_FIELDS)) return true
  if (hasInvalidSimpleEditorUi(definition.studio)) return true
  const defaults = isRecord(definition.defaults) ? definition.defaults : {}
  if (hasUnsupportedFields(defaults, SIMPLE_DEFAULT_FIELDS)) return true
  if (Object.hasOwn(defaults, 'wav_bit_depth') && !isBitDepth(defaults.wav_bit_depth, SIMPLE_WAV_BIT_DEPTHS)) return true
  if (Object.hasOwn(defaults, 'flac_bit_depth') && !isBitDepth(defaults.flac_bit_depth, SIMPLE_FLAC_BIT_DEPTHS)) return true

  const inference = isRecord(defaults.inference_params) ? defaults.inference_params : {}
  if (hasUnsupportedFields(inference, SIMPLE_DEFAULT_INFERENCE_FIELDS)) return true
  if (Object.hasOwn(inference, 'normalize') && typeof inference.normalize !== 'boolean') return true

  if (definition.ensembles != null && !Array.isArray(definition.ensembles)) return true
  if (Array.isArray(definition.ensembles) && definition.ensembles.some((value) => {
    if (!isRecord(value) || hasUnsupportedFields(value, SIMPLE_ENSEMBLE_FIELDS)) return true
    if (!Array.isArray(value.inputs)) return true
    if (value.inputs.some((input) => (
      !isRecord(input)
      || hasUnsupportedFields(input, SIMPLE_ENSEMBLE_INPUT_FIELDS)
      || typeof input.source !== 'string'
      || typeof input.weight !== 'number'
      || !Number.isFinite(input.weight)
    ))) return true
    if (typeof value.id !== 'string' || typeof value.algorithm !== 'string' || typeof value.output_stem !== 'string') return true
    if (value.save != null && value.save !== false && typeof value.save !== 'string') return true
    return value.output_name != null && typeof value.output_name !== 'string'
  })) return true

  return (definition.steps as unknown[]).some((value) => {
    if (!isRecord(value) || hasUnsupportedFields(value, SIMPLE_STEP_FIELDS)) return true
    if (value.model_type != null && (typeof value.model_type !== 'string' || !value.model_type.trim())) return true
    if (value.inference_params != null) {
      if (!isRecord(value.inference_params)) return true
      if (hasUnsupportedFields(value.inference_params, SIMPLE_INFERENCE_FIELDS)) return true
      if (Object.entries(value.inference_params).some(([key, fieldValue]) => (
        SIMPLE_INFERENCE_NUMBER_FIELDS.has(key as keyof SimpleWorkflowInferenceParams)
          ? typeof fieldValue !== 'number' || !Number.isFinite(fieldValue)
          : typeof fieldValue !== 'boolean'
      ))) return true
    }
    if (value.save != null && !isRecord(value.save)) return true
    if (isRecord(value.save) && Object.values(value.save).some(target => typeof target !== 'string')) return true
    if (value.output_names != null && !isRecord(value.output_names)) return true
    return isRecord(value.output_names)
      && Object.values(value.output_names).some(target => typeof target !== 'string')
  })
}

/**
 * The simple creator deliberately edits only the compact subset represented by
 * {@link SimpleDraft}. Definitions with per-step overrides or custom model
 * paths must be promoted instead of being re-saved through a lossy form.
 */
export function analyzeSimpleWorkflow(definition: unknown): { editable: boolean; reasonCodes: SimpleWorkflowReasonCode[] } {
  const format = detectWorkflowFormat(definition)
  if (format === 'graph') return { editable: false, reasonCodes: ['graph_workflow'] }
  if (format !== 'simple' || !isRecord(definition)) {
    return { editable: false, reasonCodes: ['invalid_definition'] }
  }
  if (hasInvalidSimpleStructure(definition)) {
    return { editable: false, reasonCodes: ['invalid_definition'] }
  }
  if (usesAdvancedSimpleParameters(definition)) {
    return { editable: false, reasonCodes: ['advanced_parameters'] }
  }
  return { editable: true, reasonCodes: [] }
}
