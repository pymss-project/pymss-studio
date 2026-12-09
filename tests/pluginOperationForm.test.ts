import assert from 'node:assert/strict'
import test from 'node:test'

import {
  acceptsPath,
  buildOperationForm,
  canRunForm,
  defaultValues,
  fieldError,
  formErrors,
  isOperationDescription,
  operationRequest,
  restoreValues,
  summarizeOutputs,
  type OperationDescription,
} from '../src/features/plugin-marketplace/form/operationForm.ts'
import { pluginFieldLocale } from '../src/features/plugin-marketplace/presentation.ts'

const digest = 'a'.repeat(64)

function compressor(): OperationDescription {
  return {
    id: 'demo.dynamics.compressor',
    inputs: { audio: { type: 'audio' } },
    outputs: { audio: { type: 'audio' }, report: { type: 'object', title: 'Report' } },
    specDigest: digest,
    params: {
      type: 'object',
      required: ['ratio'],
      properties: {
        attack_ms: { type: 'number', minimum: 0.1, maximum: 100, default: 1, 'x-pymss': { order: 3, unit: 'ms' } },
        ratio: { type: 'number', title: 'Ratio', minimum: 1, maximum: 20, default: 4, 'x-pymss': { order: 2, step: 0.5 } },
        threshold_db: { type: 'number', title: 'Threshold', description: 'Level above which gain is reduced.', minimum: -60, maximum: 0, default: -18,
          'x-pymss': { order: 1, unit: 'dB', widget: 'slider' } },
        knee: { type: 'string', enum: ['soft', 'hard'], default: 'soft' },
        bypass: { type: 'boolean' },
        passes: { type: 'integer', minimum: 1, maximum: 4, 'x-pymss': { step: 0.5 } },
      },
    },
  }
}

test('fields follow x-pymss.order, then name, and carry presentation hints', () => {
  const form = buildOperationForm(compressor())
  assert.deepEqual(form.fields.map(field => field.name), ['threshold_db', 'ratio', 'attack_ms', 'bypass', 'knee', 'passes'])
  const [threshold, ratio, attack] = form.fields
  assert.equal(threshold.label, 'Threshold')
  assert.equal(threshold.description, 'Level above which gain is reduced.')
  assert.ok(threshold.kind === 'number' && threshold.unit === 'dB' && threshold.step === 0.1)
  assert.ok(ratio.kind === 'number' && ratio.step === 0.5 && ratio.required)
  assert.ok(attack.kind === 'number' && attack.label === 'Attack ms' && attack.unit === 'ms')
  assert.equal(form.unsupported, null)
  assert.equal(form.writesFiles, true)
  assert.deepEqual(form.warnings, ['params.threshold_db: ignored x-pymss.widget', 'params.passes: ignored fractional x-pymss.step for an integer'])
})

test('localized text overrides schema titles and labels choices', () => {
  const form = buildOperationForm(compressor(), {
    params: { threshold_db: { title: '阈值' }, knee: { title: '拐点', options: { soft: '柔和' } } },
    inputs: { audio: { title: '输入音频', description: '待处理的音频文件。' } },
    outputs: { report: { title: '报告' } },
  })
  assert.equal(form.fields[0].label, '阈值')
  const knee = form.fields.find(field => field.name === 'knee')
  assert.ok(knee?.kind === 'choice')
  assert.equal(knee.label, '拐点')
  assert.deepEqual(knee.options, [{ value: 'soft', label: '柔和' }, { value: 'hard', label: 'hard' }])
  assert.deepEqual(form.inputs, [{ name: 'audio', kind: 'audio', extensions: [], label: '输入音频', description: '待处理的音频文件。' }])
  assert.deepEqual(form.outputs.map(output => output.label), [undefined, '报告'])
})

test('field text falls back to English one field at a time', () => {
  const locales = {
    en: { fields: { op: { params: { ratio: { title: 'Ratio', description: 'Compression ratio.' }, knee: { title: 'Knee', options: { soft: 'Soft', hard: 'Hard' } } } } } },
    'zh-CN': { fields: { op: { params: { ratio: { title: '压缩比' }, knee: { options: { soft: '柔和' } } } } } },
  }
  const text = pluginFieldLocale(locales, 'zh-CN', 'op')
  assert.deepEqual(text.params?.ratio, { title: '压缩比', description: 'Compression ratio.', options: {} })
  assert.deepEqual(text.params?.knee, { title: 'Knee', options: { soft: '柔和', hard: 'Hard' } })
  assert.deepEqual(pluginFieldLocale(locales, 'zh-CN', 'other'), { params: {}, inputs: {}, outputs: {} })
})

test('opaque inputs and unsupported parameter types are reported instead of rendered', () => {
  const tool = buildOperationForm({ id: 'demo.tool', inputs: { request: { type: 'object' } }, outputs: {}, params: { type: 'object', properties: {} } })
  assert.equal(tool.unsupported, 'input')
  const nested = buildOperationForm({ ...compressor(), params: { type: 'object', properties: { bands: { type: 'array' } } } })
  assert.equal(nested.unsupported, 'parameter')
  const mixed = buildOperationForm({ ...compressor(), params: { type: 'object', properties: { mode: { type: 'string', enum: ['a', 1] } } } })
  assert.equal(mixed.unsupported, 'parameter')
  assert.equal(canRunForm(tool, {}, {}), false)
})

test('defaults come from the schema and only valid saved values are restored', () => {
  const form = buildOperationForm(compressor())
  assert.deepEqual(defaultValues(form), { threshold_db: -18, ratio: 4, attack_ms: 1, bypass: false, knee: 'soft' })
  assert.deepEqual(restoreValues(form, { threshold_db: -6, ratio: 50, knee: 'medium', passes: 2, removed: true }),
    { threshold_db: -6, ratio: 4, attack_ms: 1, bypass: false, knee: 'soft', passes: 2 })
  assert.deepEqual(restoreValues(form, null), defaultValues(form))
})

test('validation mirrors the runtime rules with explicit ranges', () => {
  const form = buildOperationForm(compressor())
  const [threshold, ratio] = form.fields
  assert.deepEqual(fieldError(threshold, 3), { code: 'range', minimum: -60, maximum: 0 })
  assert.deepEqual(fieldError(ratio, null), { code: 'required' })
  assert.equal(fieldError(threshold, null), null)
  const passes = form.fields.find(field => field.name === 'passes')!
  assert.deepEqual(fieldError(passes, 1.5), { code: 'integer' })
  assert.deepEqual(Object.keys(formErrors(form, { ...defaultValues(form), ratio: undefined, knee: 'medium' })), ['ratio', 'knee'])
})

test('requests send decoded audio, file paths, set parameters and the description digest', () => {
  const description: OperationDescription = {
    ...compressor(),
    inputs: { audio: { type: 'audio' }, sidechain: { type: 'file', extensions: ['.WAV', 'flac'] } },
  }
  const form = buildOperationForm(description)
  const inputs = { audio: ' C:/Music/song.mp3 ', sidechain: 'C:/Music/key.flac' }
  const values = { ...defaultValues(form), attack_ms: null }
  assert.equal(canRunForm(form, inputs, values), true)
  assert.deepEqual(operationRequest(form, description, inputs, values, ' D:/Output '), {
    operation: 'demo.dynamics.compressor',
    inputs: { audio: { kind: 'file', path: 'C:/Music/song.mp3' }, sidechain: 'C:/Music/key.flac' },
    params: { threshold_db: -18, ratio: 4, bypass: false, knee: 'soft' },
    expectedSpecDigest: digest,
    outputDir: 'D:/Output',
  })
  assert.equal(canRunForm(form, { audio: 'C:/Music/song.mp3' }, values), false)
})

test('measurement operations hide the output directory but still save nested files there', () => {
  const description: OperationDescription = { id: 'demo.measure', inputs: { audio: { type: 'audio' } }, outputs: { report: { type: 'object' } }, params: {} }
  const form = buildOperationForm(description)
  assert.equal(form.writesFiles, false)
  assert.equal(operationRequest(form, description, { audio: 'a.wav' }, {}, 'D:/Output').outputDir, 'D:/Output')
})

test('a cleared text parameter with a default stays empty; without one it is left unset', () => {
  const description: OperationDescription = { id: 'demo.rename', inputs: {}, outputs: {}, params: { type: 'object', properties: {
    suffix: { type: 'string', default: '_out' }, note: { type: 'string' }, gain: { type: 'number' },
  } } }
  const form = buildOperationForm(description)
  const cleared = { suffix: '', note: '', gain: null }
  assert.deepEqual(operationRequest(form, description, {}, cleared, '').params, { suffix: '' })
  assert.deepEqual(restoreValues(form, cleared), { suffix: '' })
})

test('inputs accept the formats they declare', () => {
  const form = buildOperationForm({ ...compressor(), inputs: { audio: { type: 'audio' }, midi: { type: 'file', extensions: ['mid', 'MIDI'] }, any: { type: 'file' } } })
  const [any, audio, midi] = form.inputs
  assert.equal(acceptsPath(audio, 'C:/Music/Song.FLAC'), true)
  assert.equal(acceptsPath(audio, 'C:/Music/notes.mid'), false)
  assert.equal(acceptsPath(midi, '/home/user/take.midi'), true)
  assert.equal(acceptsPath(midi, '/home/user/.mid'), false)
  assert.equal(acceptsPath(any, 'C:/Data/anything.bin'), true)
})

test('worker descriptions are shape-checked before use', () => {
  assert.equal(isOperationDescription(compressor(), 'demo.dynamics.compressor'), true)
  assert.equal(isOperationDescription(compressor(), 'demo.other'), false)
  assert.equal(isOperationDescription({ ...compressor(), specDigest: 'short' }, 'demo.dynamics.compressor'), false)
  assert.equal(isOperationDescription({ ...compressor(), inputs: { audio: 'audio' } }, 'demo.dynamics.compressor'), false)
})

test('outputs are grouped into saved files and readable values', () => {
  const form = buildOperationForm(compressor())
  const summary = summarizeOutputs(form, {
    extra: { kind: 'array', shape: [2, 3], dtype: 'float32' },
    report: { kind: 'object', value: { integrated_lufs: -14.234567891, clipped: false, note: null } },
    audio: { kind: 'audio_file', path: 'D:/Output/song_compressor.wav', sampleRate: 44100 },
    midi: { kind: 'file', path: 'D:/Output/song.mid', mediaType: 'audio/midi' },
    nested: { kind: 'object', value: { bands: [1, 2] } },
    gain: { kind: 'scalar', value: 0.5 },
  })
  assert.deepEqual(summary.files, [
    { name: 'audio', path: 'D:/Output/song_compressor.wav', audio: true, mediaType: undefined },
    { name: 'midi', path: 'D:/Output/song.mid', audio: true, mediaType: 'audio/midi' },
  ])
  assert.deepEqual(summary.entries, [
    { name: 'report', kind: 'table', rows: [['integrated_lufs', '-14.2346'], ['clipped', 'false'], ['note', '—']] },
    { name: 'extra', kind: 'value', text: 'float32 [2 × 3]' },
    { name: 'gain', kind: 'value', text: '0.5' },
    { name: 'nested', kind: 'document', text: JSON.stringify({ bands: [1, 2] }, null, 2) },
  ])
})

test('files saved inside structured outputs are listed as files', () => {
  const form = buildOperationForm({ ...compressor(), outputs: { stems: { type: 'object' }, takes: { type: 'array' } } })
  const audio = (path: string) => ({ kind: 'audio_file', path, sampleRate: 44100 })
  const summary = summarizeOutputs(form, {
    stems: { kind: 'object', value: { vocals: audio('D:/Out/vocals.wav'), peak: 0.9 } },
    takes: { kind: 'array', value: [audio('D:/Out/take_0.wav'), audio('D:/Out/take_1.wav')] },
  })
  assert.deepEqual(summary.files.map(file => [file.name, file.key, file.path]), [
    ['stems', 'vocals', 'D:/Out/vocals.wav'], ['takes', '1', 'D:/Out/take_0.wav'], ['takes', '2', 'D:/Out/take_1.wav'],
  ])
  assert.deepEqual(summary.entries, [{ name: 'stems', kind: 'table', rows: [['peak', '0.9']] }])
})
