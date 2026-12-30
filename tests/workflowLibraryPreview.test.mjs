import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const vite = await createServer({
  configFile: false,
  server: { middlewareMode: true, watch: null, hmr: false, ws: false },
  appType: 'custom',
  optimizeDeps: { noDiscovery: true },
  resolve: {
    alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) },
  },
})
after(() => vite.close())

const { buildWorkflowPreview, workflowPreviewModels } = await vite.ssrLoadModule('/src/workflows/preview.ts')
const { workflowParameterTargets } = await vite.ssrLoadModule('/src/workflows/inferencePolicy.ts')
const { resolveWorkflowRuntimeDefaults } = await vite.ssrLoadModule('/src/workflows/runtimeDefinition.ts')
const { analyzeComfyOverview } = await vite.ssrLoadModule('/src/utils/workflowSimple.ts')

test('a graph with one assigned model and one blank separator is not ready', () => {
  const graph = { nodes: [
    { type: 'pymss_mss_separate', widgets_values: ['vocals.ckpt'] },
    { type: 'vr_separate', widgets_values: [''] },
    { type: 'pymss_save_audio' },
  ] }
  assert.equal(analyzeComfyOverview(graph).missingModelAssignment, true)
  graph.nodes[1].properties = { model_name: 'vocals.ckpt' }
  assert.equal(analyzeComfyOverview(graph).missingModelAssignment, false)
  assert.deepEqual(analyzeComfyOverview(graph).models, ['vocals.ckpt'])
})

const preview = definition => buildWorkflowPreview(definition, key => key)

const libraryModel = {
  name: 'voice.ckpt', aliases: ['Voice'], supported: true, downloaded: true,
  modelPath: 'C:/Models/voice.ckpt', configPath: 'C:/Models/voice.yaml',
}
function previewModels(definition, models = [libraryModel]) {
  const defaults = resolveWorkflowRuntimeDefaults(definition, { modelDir: 'C:/Models', device: 'auto', outputFormat: 'wav' })
  return workflowPreviewModels(workflowParameterTargets(definition), models, defaults.modelDir, 'C:/Models')
}

test('model status follows the effective directory of each step, including mixed references', () => {
  const definition = { version: 1, defaults: { model_dir: 'D:/Alternate' }, steps: [
    { id: 'external', model: 'Voice' },
    { id: 'active', model: 'voice.ckpt', model_dir: 'C:\\Models\\' },
    { id: 'alias', model: 'VOICE', model_dir: 'C:/Models' },
    { id: 'other', model: 'Voice', model_dir: 'D:/Other' },
  ] }
  for (const downloaded of [true, false]) {
    const items = previewModels(definition, [{ ...libraryModel, downloaded }])
    assert.deepEqual(items.map(item => item.downloaded), [null, downloaded, null])
    assert.equal(new Set(items.map(item => item.key)).size, 3)
  }
  const graph = { extra: { appDefaults: { model_dir: 'D:/Alternate' } }, nodes: [
    { id: 1, type: 'mss_separate', widgets_values: ['Voice'] },
  ] }
  assert.equal(previewModels(graph)[0].downloaded, null)
  assert.equal(previewModels(graph, [{ ...libraryModel, source: 'user' }])[0].downloaded, true)
})

test('explicit local models use both files and ignore the workflow catalog directory', () => {
  const definition = { version: 1, defaults: { model_dir: 'D:/Alternate' }, steps: [
    { id: 'known', model_path: libraryModel.modelPath, config_path: 'C:\\Models\\voice.yaml' },
    { id: 'other', model_path: libraryModel.modelPath, config_path: 'D:/other.yaml' },
    { id: 'missing', model_path: libraryModel.modelPath, config_path: 'D:/missing.yaml' },
  ] }
  const items = previewModels(definition)
  assert.deepEqual(items.map(item => item.downloaded), [true, null, null])
  assert.equal(new Set(items.map(item => item.key)).size, 3)
  const alternate = { ...libraryModel, name: 'alternative', configPath: 'D:/other.yaml', source: 'user' }
  assert.deepEqual(previewModels(definition, [libraryModel, alternate]).map(item => item.downloaded), [true, true, null])
})

test('local model paths appear in previews without becoming registered model names', () => {
  const model_path = 'D:/Models/voice.ckpt'
  const config_path = 'D:/Models/voice.yaml'
  const step = { id: 'split', model_path, config_path, stems: ['Vocals'], save: { Vocals: 'Default' } }
  const simple = preview({ version: 1, steps: [step] })
  assert.equal(simple.nodes.find(node => node.kind === 'separate').title, model_path)
  assert.equal(Object.hasOwn(step, 'model'), false)

  const graph = { nodes: [{ id: 1, type: 'custom_mss_separate', model_path, config_path }], links: [] }
  assert.equal(analyzeComfyOverview(graph).missingModelAssignment, false)
  assert.equal(preview(graph).nodes[0].detail, model_path)
})

function chain() {
  return {
    version: 1,
    steps: [
      { id: 'split', model: 'Original name', input: 'input', stems: ['Vocals', 'Music'], save: { Music: 'Default' } },
      { id: 'dry', model: 'Second', input: 'split.vocals', stems: ['Dry'], save: { Dry: 'Default' } },
    ],
  }
}

test('intermediate saves do not split the processing chain or mutate the workflow', () => {
  const definition = chain()
  const graph = preview(definition)
  assert.deepEqual(graph.sequence.steps.map(({ node, inputStem }) => [node.title, inputStem]), [
    ['Original name', ''], ['Second', 'Vocals'],
  ])
  assert.deepEqual(graph.sequence.saved, ['Music', 'Dry'])
  assert.deepEqual(definition, chain())
})

test('parallel inputs, downstream forks and joins retain their topology', () => {
  const definition = chain()
  definition.steps[1].input = 'input'
  assert.equal(preview(definition).sequence, undefined)
  const fork = chain()
  fork.steps.push({ ...fork.steps[1], id: 'other', input: 'split.Music' })
  assert.equal(preview(fork).sequence, undefined)
  const join = chain()
  join.ensembles = [{ id: 'mix', algorithm: 'sum', output_stem: 'Mix', save: 'Default',
    inputs: ['split.Music', 'dry.Dry'].map(source => ({ source, weight: 1 })) }]
  assert.equal(preview(join).sequence, undefined)
})

test('single-input processing is ordered by its links, including intermediate operations', () => {
  const definition = chain()
  definition.steps[1].input = 'flip.Inverted'
  definition.ensembles = [{ id: 'flip', algorithm: 'invert', output_stem: 'Inverted', inputs: [{ source: 'split.Vocals', weight: 1 }] }]
  assert.deepEqual(preview(definition).sequence.steps.map(({ node }) => node.id), ['step:split', 'ensemble:flip', 'step:dry'])
})

test('missing references, unsaved terminal steps and missing outputs never imply a save', () => {
  const definition = chain()
  definition.steps[1].input = 'split.Unknown'
  assert.equal(preview(definition).sequence, undefined)
  const unsaved = chain()
  unsaved.steps[1].save = {}
  assert.equal(preview(unsaved).sequence, undefined)
  unsaved.steps[0].save = {}
  assert.equal(preview(unsaved).sequence, undefined)
  assert.equal(preview(unsaved).nodes.some(node => node.kind === 'output'), false)
})

test('advanced graphs stay in graph view with one or multiple inputs', () => {
  const definition = { nodes: [{ id: 1, type: 'input_audio' }, { id: 2, type: 'pymss_save_audio' }], links: [[1, 1, 0, 2, 0, 'AUDIO']] }
  assert.equal(preview(definition).sequence, undefined)
  definition.nodes.push({ id: 3, type: 'input_audio' })
  const graph = preview(definition)
  assert.equal(graph.sequence, undefined)
  assert.equal(graph.nodes.filter(node => node.kind === 'input').length, 2)
})
