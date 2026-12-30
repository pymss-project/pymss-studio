import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { createPinia } from 'pinia'

const vite = await createServer({
  configFile: false,
  server: { middlewareMode: true, watch: null, hmr: false, preTransformRequests: false },
  appType: 'custom',
  optimizeDeps: { noDiscovery: true },
  resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
})
after(() => vite.close())
globalThis.window = { matchMedia: () => ({ matches: false }), addEventListener() {}, removeEventListener() {} }
Object.defineProperty(globalThis, 'navigator', { value: { language: 'en' }, configurable: true })
const { useEditorStore } = await vite.ssrLoadModule('/src/features/editor/stores/editor.ts')

function environment(t) {
  const source = {
    id: 'source', name: 'Keys', role: 'stem', path: 'keys.wav',
    duration: 12, sampleRate: 48000, channels: 1,
  }
  const clip = {
    id: 'clip', assetId: source.id, start: 2, offset: 1, duration: 6,
    volume: 0.8, fadeIn: 1, fadeOut: 2, muted: false, locked: false,
  }
  let saved
  let exportListener
  const exports = []
  const nativeRenders = []
  window.__TAURI_INTERNALS__ = {
    transformCallback(callback) {
      exportListener = callback
      return 1
    },
    async invoke(command, args) {
      if (command === 'plugin:event|listen') return 1
      if (command === 'plugin_host_capabilities') return { enabled: true, formats: ['vst3'] }
      if (command === 'plugin_host_render') {
        nativeRenders.push(args.project)
        return { path: 'native-mix.wav', duration: 8, sampleRate: 48000, channels: 2 }
      }
      if (command === 'plugin_host_cleanup_render') return
      if (command === 'start_editor_mix_export') {
        exports.push(args.payload)
        exportListener({ payload: {
          type: 'editor_mix_exported', taskId: args.payload.taskId, payload: { path: 'mix.wav' },
        } })
        return { started: true }
      }
      if (command === 'save_editor_project') {
        saved = JSON.parse(JSON.stringify(args.project))
        return saved
      }
      if (command === 'load_editor_project') return structuredClone({ ...saved, id: args.projectId })
      if (command === 'get_audio_metadata') return source
      if (command === 'generate_waveform_peaks') return { ...source, peaks: [0.5] }
      if (command === 'write_frontend_log') return
      throw new Error(`Unexpected command: ${command}`)
    },
  }
  const editor = useEditorStore(createPinia())
  editor.session = {
    id: 'project', name: 'Project', masterVolume: 1, masterPan: 0, sources: [source],
    createdAt: 1, updatedAt: 1,
    tracks: ['a', 'b'].map(id => ({
      id, sourceId: source.id, name: id, role: 'stem', volume: 1, pan: 0, muted: false,
      color: id === 'a' ? '#ff6b80' : '#6089ff',
      solo: false, fadeIn: 1, fadeOut: 2, clips: [{ ...clip, id: id === 'a' ? 'clip' : 'clip-b' }],
    })),
  }
  t.after(async () => { await editor.flushSave(); editor.$dispose() })
  return { editor, clip, exports, nativeRenders }
}

test('orphan deletion sends only the confirmed project owners without enumerating again', async t => {
  const { editor } = environment(t)
  const requests = []
  window.__TAURI_INTERNALS__.invoke = async (command, args) => {
    requests.push({ command, args })
    return { deletedProjectIds: ['edit_a'] }
  }
  await editor.deleteOrphanedProjects(['live'], {})
  await editor.deleteOrphanedProjects(['live', 'live'], { edit_a: 'a' })
  assert.deepEqual(requests, [{
    command: 'delete_orphaned_editor_projects',
    args: { activeTaskIds: ['live'], confirmedProjects: { edit_a: 'a' } },
  }])
})

test('removing an asset only removes tracks left empty and undo restores the mixed track', t => {
  const { editor } = environment(t)
  const source = editor.session.sources[0]
  source.role = 'reference'
  editor.session.sources.push({ ...source, id: 'other', path: 'other.wav' })
  const mixed = editor.session.tracks[1]
  mixed.clips.push({ ...mixed.clips[0], id: 'extra', assetId: 'other', start: 10 })
  assert.equal(editor.removeSource(source.id).removedTracks, 1)
  assert.deepEqual(editor.session.tracks.map(track => track.id), ['b'])
  assert.equal(editor.session.tracks[0].sourceId, 'other')
  assert.deepEqual(editor.session.tracks[0].clips.map(clip => clip.id), ['extra'])
  editor.undo()
  assert.ok(editor.sourceMap.has(source.id))
  assert.deepEqual(editor.session.tracks.map(track => track.clips.map(clip => clip.id)), [['clip'], ['clip-b', 'extra']])
})

for (const role of ['reference', 'recording']) {
  test(`undoing removal restores the ${role} source and every linked clip`, async t => {
    const { editor, exports } = environment(t)
    editor.session.sources[0].role = role
    editor.session.sources.unshift({ ...editor.session.sources[0], id: 'other', path: 'other.wav' })
    editor.selectClip('a', 'clip')
    assert.equal(editor.removeSource('source').removedTracks, 2)
    editor.undo()
    assert.deepEqual(editor.session.sources.map(source => source.id), ['other', 'source'])
    assert.equal(editor.selectedClipId, 'clip')
    assert.equal(editor.session.tracks.length, 2)
    for (const track of editor.session.tracks) assert.equal(editor.sourceMap.get(track.clips[0].assetId)?.path, 'keys.wav')
    editor.session.sources[1].path = 'relinked.wav'
    editor.redo()
    assert.equal(editor.sourceMap.has('source'), false)
    assert.equal(editor.session.tracks.length, 0)
    editor.undo()
    await editor.flushSave()
    await editor.loadProject('project')
    assert.equal(editor.sourceMap.get('source')?.path, 'relinked.wav')
    assert.ok(editor.session.tracks.every(track => track.clips.every(clip => editor.sourceMap.has(clip.assetId))))
    await editor.exportMix('wav')
    const project = exports[0].project
    assert.equal(project.tracks.length, 2)
    const asset = project.assets.find(source => source.id === 'source')
    assert.equal(asset?.path, 'relinked.wav')
    for (const track of project.tracks) assert.equal(track.clips[0].assetId, asset.id)
  })
}

function relinkFixture(t, duration) {
  const context = environment(t)
  const { editor } = context
  const original = editor.session.sources[0]
  Object.assign(original, { role: 'reference', missing: true, duration: 10 })
  for (const track of editor.session.tracks) {
    Object.assign(track.clips[0], { offset: 0, duration: 10, fadeIn: 2, fadeOut: 4 })
  }
  const saved = []
  const invoke = window.__TAURI_INTERNALS__.invoke
  window.__TAURI_INTERNALS__.invoke = async (command, args) => {
    if (command === 'relink_editor_sources') {
      const sources = editor.session.sources.map(source => ({ ...source, path: args.payload.pickedPath, missing: false }))
      return { project: { sources }, relinked: sources.length, unresolved: [] }
    }
    if (command === 'get_audio_metadata' || command === 'generate_waveform_peaks') {
      return { path: args.payload.path, name: 'take.wav', duration, sampleRate: 48000, channels: 1, peaks: [0.2] }
    }
    if (command === 'save_editor_project') saved.push(JSON.parse(JSON.stringify(args.project)))
    return invoke(command, args)
  }
  return { ...context, saved }
}

for (const bulk of [false, true]) {
  test(`${bulk ? 'bulk' : 'manual'} relink immediately after undo includes restored sources in the saved project`, async t => {
    const { editor, saved } = relinkFixture(t, 10)
    if (bulk) editor.session.sources.unshift({ ...editor.session.sources[0], id: 'anchor', path: 'old/anchor.wav' })
    editor.removeSource('source')
    await editor.flushSave()
    assert.ok(!saved.at(-1).sources.some(item => item.id === 'source'))
    const invoke = window.__TAURI_INTERNALS__.invoke
    window.__TAURI_INTERNALS__.invoke = async (command, args) => {
      if (command !== 'relink_editor_sources') return invoke(command, args)
      const sources = saved.at(-1).sources
      assert.equal(args.payload.matchByName, bulk)
      if (!sources.some(item => item.id === args.payload.sourceId)) throw Error('source not found')
      return { project: { sources: sources.map(item => ({ ...item, path: item.id + '.wav', missing: false })) } }
    }
    editor.undo()
    const result = bulk ? await editor.relinkMissingSources('anchor.wav') : await editor.relinkSource('source', 'source.wav')
    assert.equal(result.relinked, bulk ? 2 : 1)
    assert.deepEqual(result.unresolved, [])
    assert.equal(saved.at(-1).sources.find(item => item.id === 'source').path, 'source.wav')
    await editor.loadProject('project')
    assert.equal(editor.sourceMap.get('source').path, 'source.wav')
    assert.equal(editor.session.tracks.length, 2)
  })
}

test('a pending save failure stops relinking before the disk project is read', async t => {
  const { editor } = relinkFixture(t, 10)
  editor.setClipMuted('a', 'clip', true)
  const invoke = window.__TAURI_INTERNALS__.invoke
  let reads = 0
  window.__TAURI_INTERNALS__.invoke = async (command, args) => {
    if (command === 'save_editor_project') throw Error('Project is read-only')
    if (command === 'relink_editor_sources') reads++
    return invoke(command, args)
  }
  try {
    await assert.rejects(editor.relinkSource('source', 'new.wav'), /read-only/)
    assert.equal(reads, 0)
    assert.equal(editor.sourceMap.get('source').missing, true)
    assert.equal(editor.session.tracks[0].clips[0].muted, true)
  } finally {
    window.__TAURI_INTERNALS__.invoke = invoke
  }
})

for (const queued of [false, true]) {
  test(`manual relink wins while a batch candidate is ${queued ? 'queued' : 'being read'}`, async t => {
    const { editor, exports } = relinkFixture(t, 10)
    const others = queued ? 8 : 1
    for (let i = 0; i < others; i++) {
      editor.session.sources.unshift({ ...editor.session.sources[0], id: 's' + i, path: 'old/' + i + '.wav' })
    }
    const started = Promise.withResolvers()
    const resume = Promise.withResolvers()
    const invoke = window.__TAURI_INTERNALS__.invoke
    let batchReads = 0
    window.__TAURI_INTERNALS__.invoke = async (command, args) => {
      if (command === 'relink_editor_sources' && args.payload.matchByName) {
        const sources = editor.session.sources.map(s => ({ ...s, missing: false, path: 'auto-' + s.id + '.wav' }))
        return { project: { sources } }
      }
      if (command === 'get_audio_metadata' && args.payload.path.startsWith('auto-')) {
        const target = args.payload.path === 'auto-source.wav'
        if (target) batchReads++
        if (queued !== target) {
          started.resolve()
          await resume.promise
        }
        if (target) return { duration: 3, sampleRate: 48000, channels: 1 }
      }
      return invoke(command, args)
    }
    const batch = editor.relinkMissingSources('auto-s0.wav')
    await started.promise
    try {
      await editor.relinkSource('source', 'manual.wav')
    } finally {
      resume.resolve()
    }
    const outcome = await batch
    assert.equal(outcome.relinked, others)
    assert.deepEqual(outcome.unresolved, [])
    assert.equal(outcome.trimmed, false)
    assert.equal(batchReads, queued ? 0 : 1)
    await editor.flushSave()
    await editor.loadProject('project')
    assert.equal(editor.sourceMap.get('source').path, 'manual.wav')
    await editor.exportMix('wav')
    assert.deepEqual(exports.at(-1).project.tracks.map(track => track.clips[0].duration), [10, 10])
  })
}

for (const selection of ['manual.wav', null]) {
  test(`opening the file picker reserves a source until ${selection ? 'selection' : 'cancellation'}`, async t => {
    const { editor } = relinkFixture(t, 10)
    editor.session.sources.push({ ...editor.session.sources[0], id: 'other', path: 'other.wav' })
    const invoke = window.__TAURI_INTERNALS__.invoke
    const reading = Promise.withResolvers()
    const resume = Promise.withResolvers()
    const picker = Promise.withResolvers()
    window.__TAURI_INTERNALS__.invoke = async (command, args) => {
      if (command === 'pick_single_audio_file') return picker.promise
      if (command === 'get_audio_metadata' && args.payload.path === 'batch.wav') {
        reading.resolve()
        await resume.promise
        return { duration: 3, channels: 1, sampleRate: 48000 }
      }
      return invoke(command, args)
    }
    const batch = editor.relinkMissingSources('batch.wav')
    await reading.promise
    const manual = editor.relinkSource('source')
    resume.resolve()
    await batch
    picker.resolve(selection)
    await manual
    if (!selection) {
      assert.equal(editor.sourceMap.get('source').missing, true)
      await editor.relinkSource('source', 'manual.wav')
    }
    assert.equal(editor.sourceMap.get('source').path, 'manual.wav')
    assert.equal(editor.session.tracks[0].clips[0].duration, 10)
  })
}

for (const batchFirst of [false, true]) {
  test(`manual selection claims its file even when the ${batchFirst ? 'batch' : 'manual probe'} finishes first`, async t => {
    const { editor, exports } = relinkFixture(t, 3)
    editor.session.sources.push({ ...editor.session.sources[0], id: 'other', path: 'old/take.wav' })
    const otherTrack = editor.session.tracks[1]
    otherTrack.sourceId = otherTrack.clips[0].assetId = 'other'
    const invoke = window.__TAURI_INTERNALS__.invoke
    const batchRead = Promise.withResolvers()
    const manualRead = Promise.withResolvers()
    const resumeBatch = Promise.withResolvers()
    const resumeManual = Promise.withResolvers()
    window.__TAURI_INTERNALS__.invoke = async (command, args) => {
      if (command === 'relink_editor_sources' && args.payload.matchByName) {
        return { project: { sources: [{ id: 'other', path: 'c:/new/take.wav', missing: false }] } }
      }
      if (command === 'get_audio_metadata') {
        if (args.payload.path === 'c:/new/take.wav') {
          batchRead.resolve()
          await resumeBatch.promise
        } else if (args.payload.path === 'C:/new/take.wav') {
          manualRead.resolve()
          await resumeManual.promise
        }
      }
      return invoke(command, args)
    }
    const batch = editor.relinkMissingSources('c:/new/take.wav')
    await batchRead.promise
    const manual = editor.relinkSource('source', 'C:/new/take.wav')
    await manualRead.promise
    if (batchFirst) {
      resumeBatch.resolve()
      await batch
    }
    resumeManual.resolve()
    await manual
    resumeBatch.resolve()
    const result = await batch
    assert.deepEqual(result.unresolved, ['other'])
    assert.equal(result.relinked, 0)
    assert.equal(editor.sourceMap.get('other').missing, true)
    assert.equal(editor.sourceMap.get('source').path, 'C:/new/take.wav')
    assert.equal(otherTrack.clips[0].duration, 10)
    await assert.rejects(editor.exportMix('wav'), /Missing assets/)
    assert.equal(exports.length, 0)
    await editor.relinkSource('other', 'C:/correct/take.wav')
    await editor.flushSave()
    await editor.loadProject('project')
    await editor.exportMix('wav')
    assert.deepEqual(exports[0].project.assets.map(asset => asset.path), ['C:/new/take.wav', 'C:/correct/take.wav'])
  })
}

test('a rejected manual file is available for a later batch', async t => {
  const { editor } = relinkFixture(t, 10)
  editor.session.sources.push({ ...editor.session.sources[0], id: 'other', path: 'old/take.wav' })
  const invoke = window.__TAURI_INTERNALS__.invoke
  let reject = true
  window.__TAURI_INTERNALS__.invoke = async (command, args) => {
    if (command === 'get_audio_metadata' && reject) throw Error('unreadable')
    if (command === 'relink_editor_sources') {
      return { project: { sources: [{ id: 'other', path: 'new/take.wav', missing: false }] } }
    }
    return invoke(command, args)
  }
  await assert.rejects(editor.relinkSource('source', 'new/take.wav'), /unreadable/)
  reject = false
  const result = await editor.relinkMissingSources('new/take.wav')
  assert.deepEqual(result.unresolved, ['source'])
  assert.equal(editor.sourceMap.get('other').path, 'new/take.wav')
})

test('a shorter reimport cannot erase a clip on another track, even after undo and reopening', async t => {
  const { editor } = environment(t)
  const source = editor.session.sources[0]
  source.role = 'reference'
  const tail = editor.session.tracks[1].clips[0]
  Object.assign(tail, { offset: 6, duration: 2 })
  const invoke = window.__TAURI_INTERNALS__.invoke
  let duration = 3
  window.__TAURI_INTERNALS__.invoke = async (command, args) => {
    if (command === 'import_editor_assets') return { files: [{ path: source.path }], warnings: [] }
    if (command === 'get_audio_metadata' || command === 'generate_waveform_peaks') {
      return { name: 'Keys', duration, sampleRate: 48000, channels: 1, peaks: [0.5] }
    }
    return invoke(command, args)
  }
  const edits = () => editor.session.tracks.flatMap(track => track.clips.map(clip => [clip.id, clip.offset, clip.duration]))
  const original = edits()
  const result = await editor.scanAssets([source.path], { addTracks: false })
  assert.equal(result.warnings.length, 1)
  assert.deepEqual(result.files, [])
  assert.deepEqual(edits(), original)
  assert.equal(source.duration, 12)
  assert.equal(source.missing, true)
  assert.equal(editor.canUndo, false)
  editor.undo()
  await editor.flushSave()
  await editor.loadProject('project')
  await editor.hydrateSessionSources()
  assert.equal(editor.session.sources[0].missing, true)
  assert.deepEqual(edits(), original)
  await editor.flushSave()
  duration = 12
  await editor.loadProject('project')
  assert.equal(editor.session.sources[0].missing, false)
  assert.deepEqual(edits(), original)
})

test('a short reimport after removal preserves the undo snapshot and its source ID', async t => {
  const { editor } = environment(t)
  const source = editor.session.sources[0]
  source.role = 'reference'
  Object.assign(editor.session.tracks[1].clips[0], { offset: 6, duration: 2 })
  const invoke = window.__TAURI_INTERNALS__.invoke
  window.__TAURI_INTERNALS__.invoke = async (command, args) => {
    if (command === 'import_editor_assets') return { files: [{ path: source.path }], warnings: [] }
    if (command === 'get_audio_metadata' || command === 'generate_waveform_peaks') {
      return { ...source, duration: 3, peaks: [0.8] }
    }
    return invoke(command, args)
  }
  editor.removeSource(source.id)
  const result = await editor.scanAssets([source.path], { addTracks: false })
  assert.deepEqual(result.files, [])
  assert.equal(result.warnings.length, 1)
  assert.equal(editor.session.sources.length, 0)
  editor.undo()
  const restored = () => {
    assert.equal(editor.sourceMap.get(source.id).duration, 12)
    assert.equal(editor.sourceMap.get(source.id).missing, true)
    assert.deepEqual(editor.session.tracks.map(track => track.clips[0].assetId), [source.id, source.id])
    assert.equal(editor.session.tracks[1].clips[0].offset, 6)
  }
  restored()
  editor.redo()
  assert.equal(editor.session.sources.length, 0)
  editor.undo()
  restored()
  await editor.flushSave()
  await editor.loadProject('project')
  restored()
})

for (const [format, containerDuration] of [['mp3', 10.032], ['opus', 10.008645833333333]]) {
  test(`reopening an unchanged ${format} keeps the decoded duration without rewriting the project`, async t => {
    const { editor } = environment(t)
    const duration = 480103 / 48000
    const path = 'keys.' + format
    const stamp = { sourceSize: 154321, sourceMtimeNs: 1734000000000000000 }
    Object.assign(editor.session.sources[0], { path, duration, peaksPath: 'keys.json' })
    t.mock.method(globalThis, 'fetch', async () => ({
      ok: true, json: async () => ({ ...stamp, path, duration, peaks: [0.5] }),
    }))
    await editor.saveProject()
    const invoke = window.__TAURI_INTERNALS__.invoke
    const writes = []
    window.__TAURI_INTERNALS__.invoke = async (command, args) => {
      if (command === 'get_audio_metadata') {
        return { ...stamp, path, name: 'Keys', duration: containerDuration, sampleRate: 48000, channels: 1 }
      }
      if (command === 'generate_waveform_peaks' || command === 'save_editor_project') writes.push(command)
      return invoke(command, args)
    }
    for (let i = 0; i < 3; i++) {
      await editor.loadProject('project')
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(editor.session.sources[0].duration, duration)
      assert.equal(editor.sourceAudioRevision(path), 0)
    }
    assert.deepEqual(writes, [])
    await editor.ensureSourceByPath(path)
    assert.equal(editor.canUndo, false)
    assert.equal(editor.session.sources[0].duration, duration)
  })
}

test('a failed replacement waveform never displays old peaks and can be regenerated', async t => {
  const { editor } = environment(t)
  const source = editor.session.sources[0]
  const metadata = { duration: 12, sampleRate: 48000, channels: 1, sourceSize: 123456, sourceMtimeNs: 2000000000 }
  const invoke = window.__TAURI_INTERNALS__.invoke
  const replacement = Promise.withResolvers()
  let reads = 0
  window.__TAURI_INTERNALS__.invoke = async (command, args) => {
    if (command === 'get_audio_metadata') return metadata
    if (command === 'generate_waveform_peaks') {
      reads++
      if (reads === 2) return replacement.promise
      const peak = reads === 1 ? 0.125 : 0.75
      return { ...metadata, peaksPath: 'keys.json', peaks: [peak], channelPeaks: [[peak]] }
    }
    return invoke(command, args)
  }
  await editor.ensurePeaks(source.id)
  assert.deepEqual(source.peaks, [0.125])
  metadata.sourceMtimeNs -= 1000000000
  await editor.ensureSourceByPath(source.path)
  assert.deepEqual(source.peaks, [])
  assert.deepEqual(source.channelPeaks, [])
  assert.equal(source.peaksPath, null)
  replacement.reject(new Error('WAVEFORM_PEAKS_FAILED'))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(source.peaks, [-1])
  assert.equal(source.missing, false)
  assert.equal(reads, 2)
  await editor.ensurePeaks(source.id)
  assert.deepEqual(source.peaks, [0.75])
  assert.deepEqual(source.channelPeaks, [[0.75]])
  assert.equal(reads, 3)
})

for (const change of ['none', 'older', 'size', 'stereo-to-mono', 'legacy']) {
  test(`opening an equal-length asset validates the waveform file stamp (${change})`, async t => {
    const { editor } = environment(t)
    const source = editor.session.sources[0]
    const stereo = change === 'stereo-to-mono'
    Object.assign(source, { peaksPath: 'keys.json', channels: stereo ? 2 : 1 })
    const stamp = { sourceSize: 96044, sourceMtimeNs: 1734000000000000000 }
    const previous = {
      ...(change === 'legacy' ? {} : stamp), path: source.path, peaks: [0.125],
      channelPeaks: stereo ? [[0.125], [0.1]] : [[0.125]],
    }
    t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => previous }))
    const metadata = { ...stamp, duration: 12, channels: 1, sampleRate: 48000 }
    if (change === 'older' || stereo) metadata.sourceMtimeNs -= 3600e9
    if (change === 'size') metadata.sourceSize++
    const invoke = window.__TAURI_INTERNALS__.invoke
    let generations = 0
    window.__TAURI_INTERNALS__.invoke = async (command, args) => {
      if (command === 'get_audio_metadata') return metadata
      if (command === 'generate_waveform_peaks') {
        generations++
        return { ...metadata, peaksPath: 'keys.json', peaks: [0.75], channelPeaks: [[0.75]] }
      }
      return invoke(command, args)
    }
    await editor.saveProject()
    await editor.loadProject('project')
    await new Promise(resolve => setImmediate(resolve))
    await editor.flushSave()
    const current = editor.session.sources[0]
    assert.equal(generations, change === 'none' ? 0 : 1)
    assert.equal(current.channels, 1)
    assert.equal(current.channelPeaks.length, 1)
    assert.deepEqual(current.peaks, [change === 'none' ? 0.125 : 0.75])
    assert.equal(editor.session.tracks[0].clips[0].duration, 6)
    assert.equal('sourceMtimeNs' in current, false)
  })
}

test('opening a truncated file preserves locked and unlocked edits until the original returns', async t => {
  const { editor } = environment(t)
  Object.assign(editor.session.sources[0], { duration: 180, peaksPath: 'old-peaks.json' })
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => ({ path: 'keys.wav', peaks: [0.1] }) }))
  for (const track of editor.session.tracks) {
    Object.assign(track.clips[0], { offset: 60, duration: 100, fadeIn: 70, fadeOut: 80, locked: track.id === 'a' })
    Object.assign(track, { fadeIn: 70, fadeOut: 80 })
  }
  const edits = project => project.tracks.map(({ clips: [clip], fadeIn, fadeOut }) =>
    [clip.offset, clip.duration, clip.fadeIn, clip.fadeOut, clip.locked, fadeIn, fadeOut])
  const original = edits(editor.session)
  const invoke = window.__TAURI_INTERNALS__.invoke
  let duration = 120
  let saved
  window.__TAURI_INTERNALS__.invoke = async (command, args) => {
    if (command === 'save_editor_project') saved = args.project
    if (command === 'get_audio_metadata' || command === 'generate_waveform_peaks') {
      return { name: 'Keys', duration, sampleRate: 48000, channels: 1, peaks: [0.7] }
    }
    return invoke(command, args)
  }
  await editor.saveProject()
  for (duration of [120, 180]) {
    await editor.loadProject('project')
    await new Promise(resolve => setImmediate(resolve))
    await editor.flushSave()
    for (const project of [editor.session, saved]) {
      assert.equal(project.sources[0].missing, duration === 120)
      assert.equal(project.sources[0].duration, 180)
      assert.deepEqual(edits(project), original)
    }
    assert.deepEqual(editor.session.sources[0].peaks, duration === 120 ? [] : [0.7])
    if (duration === 120) await assert.rejects(editor.exportMix('wav'), /Missing assets/)
    else await editor.exportMix('wav')
  }
})

for (const probe of ['metadata', 'waveform']) {
  test(`background ${probe} checks the latest clip end across tracks`, async t => {
    const { editor } = environment(t)
    const source = editor.session.sources[0]
    const tail = editor.session.tracks[1].clips[0]
    const pending = Promise.withResolvers()
    const invoke = window.__TAURI_INTERNALS__.invoke
    window.__TAURI_INTERNALS__.invoke = async (command, args) => {
      if (command === 'get_audio_metadata' && probe === 'metadata') return pending.promise
      if (command === 'generate_waveform_peaks') return pending.promise
      return invoke(command, args)
    }
    const read = probe === 'metadata' ? editor.hydrateSessionSources() : editor.ensurePeaks(source.id)
    Object.assign(tail, { offset: 5, locked: true })
    pending.resolve({ duration: 9, sampleRate: 48000, channels: 1, peaks: [0.2] })
    await read
    assert.equal(source.missing, true)
    assert.equal(source.duration, 12)
    assert.equal(editor.session.tracks[1].clips[0].duration, 6)
  })
}

test('a shorter source may end exactly at the last used sample but not one sample earlier', async t => {
  const { editor } = environment(t)
  const source = editor.session.sources[0]
  const invoke = window.__TAURI_INTERNALS__.invoke
  let duration = 7
  window.__TAURI_INTERNALS__.invoke = async (command, args) => {
    if (command === 'get_audio_metadata' || command === 'generate_waveform_peaks') {
      return { duration, sampleRate: 48000, channels: 1, peaks: [0.2] }
    }
    return invoke(command, args)
  }
  await editor.hydrateSessionSources()
  assert.equal(source.missing, false)
  assert.equal(source.duration, 7)
  duration -= 1 / 48000
  await editor.hydrateSessionSources()
  assert.equal(source.missing, true)
  assert.equal(source.duration, 7)
  assert.equal(editor.session.tracks[0].clips[0].duration, 6)
})

for (const [format, difference] of [['wav', 0.25 / 48000], ['mp3', 0.03], ['opus', 0.0065]]) {
  test(`decoded ${format} rounding or padding never shortens an existing clip`, async t => {
    const { editor } = environment(t)
    const source = editor.session.sources[0]
    source.path = 'keys.' + format
    const clip = editor.session.tracks[0].clips[0]
    clip.duration = 11
    const stamp = { sourceSize: 123456, sourceMtimeNs: 1234567890 }
    const invoke = window.__TAURI_INTERNALS__.invoke
    window.__TAURI_INTERNALS__.invoke = async (command, args) => {
      if (command === 'get_audio_metadata') return { ...source, ...stamp }
      if (command === 'generate_waveform_peaks') return { ...source, ...stamp, duration: 12 - difference, peaks: [0.2] }
      return invoke(command, args)
    }
    await editor.hydrateSessionSources()
    assert.ok(!source.missing)
    assert.equal(source.duration, 12)
    assert.equal(editor.session.tracks[0].clips[0].duration, 11)
  })
}

for (const [format, padding] of [['mp3', 0.03], ['opus', 0.0065]]) {
  test(`reimporting an unchanged ${format} preserves locked clips and fades including padding`, async t => {
    const { editor } = environment(t)
    const source = editor.session.sources[0]
    source.path = `keys.${format}`
    const clip = editor.session.tracks[0].clips[0]
    Object.assign(clip, { locked: true, duration: 11, fadeOut: 11 })
    const metadata = { name: 'Keys', duration: 12, sampleRate: 48000, channels: 1, sourceSize: 123456, sourceMtimeNs: 123 }
    const invoke = window.__TAURI_INTERNALS__.invoke
    window.__TAURI_INTERNALS__.invoke = async (command, args) => {
      if (command === 'get_audio_metadata') return metadata
      if (command === 'generate_waveform_peaks') return { ...metadata, duration: 12 - padding, peaks: [0.2] }
      if (command === 'import_editor_assets') return { files: [{ path: source.path }], warnings: [] }
      return invoke(command, args)
    }
    await editor.hydrateSessionSources()
    const result = await editor.scanAssets([source.path], { addTracks: false })
    assert.deepEqual(result.warnings, [])
    assert.equal(source.duration, 12)
    assert.equal(source.missing, false)
    const current = editor.session.tracks[0].clips[0]
    assert.deepEqual([current.locked, current.duration, current.fadeOut], [true, 11, 11])

    // A real replacement may still be shorter by the same number of samples.
    const replacement = 12 - padding
    Object.assign(metadata, { sourceMtimeNs: 456, duration: replacement })
    await editor.ensureSourceByPath(source.path)
    assert.equal(source.duration, replacement)
    assert.equal(editor.session.tracks[0].clips[0].duration, replacement - 1)
  })

  for (const removal of ['source', 'track']) {
    test(`undo restores ${format} timing after ${removal} removal and an unchanged library reimport`, async t => {
      const { editor } = environment(t)
      const source = editor.session.sources[0]
      Object.assign(source, { role: 'reference', path: `keys.${format}` })
      editor.session.tracks.pop()
      const track = editor.session.tracks[0]
      const clip = track.clips[0]
      clip.duration = source.duration - clip.offset
      const metadata = { name: 'Keys', duration: 12, sampleRate: 48000, channels: 1, sourceSize: 123456, sourceMtimeNs: 123 }
      const invoke = window.__TAURI_INTERNALS__.invoke
      window.__TAURI_INTERNALS__.invoke = async (command, args) => {
        if (command === 'get_audio_metadata') return metadata
        if (command === 'generate_waveform_peaks') return { ...metadata, duration: 12 - padding, peaks: [0.2] }
        if (command === 'import_editor_assets') return { files: [{ path: source.path }], warnings: [] }
        return invoke(command, args)
      }
      await editor.hydrateSessionSources()
      editor.setClipFades(track.id, clip.id, { fadeOut: clip.duration })
      editor.setClipLocked(track.id, clip.id, true)
      if (removal === 'track') editor.removeTrack(track.id)
      else editor.removeSource(source.id)
      const result = await editor.scanAssets([source.path], { addTracks: false })
      assert.deepEqual(result.warnings, [])
      await editor.ensurePeaks(source.id)
      assert.equal(editor.session.tracks.length, 0)
      const check = () => {
        const restored = editor.session.tracks[0].clips[0]
        assert.deepEqual([restored.assetId, restored.locked, restored.duration, restored.fadeOut], [source.id, true, 11, 11])
        assert.equal(editor.sourceMap.get(source.id).missing, false)
      }
      editor.undo()
      check()
      editor.redo()
      editor.undo()
      check()
      await editor.flushSave()
      await editor.loadProject('project')
      check()
    })
  }
}

test('a different MP3 file between probe and decode cannot claim a short tail as padding', async t => {
  const { editor } = environment(t)
  const source = editor.session.sources[0]
  source.path = 'keys.mp3'
  editor.session.tracks[0].clips[0].duration = 11
  const invoke = window.__TAURI_INTERNALS__.invoke
  window.__TAURI_INTERNALS__.invoke = async (command, args) => {
    if (command === 'get_audio_metadata') return { ...source, sourceSize: 10000, sourceMtimeNs: 123 }
    if (command === 'generate_waveform_peaks') {
      return { ...source, duration: 11.97, sourceSize: 9000, sourceMtimeNs: 123, peaks: [0.2] }
    }
    return invoke(command, args)
  }
  await editor.hydrateSessionSources()
  assert.equal(source.missing, true)
  assert.equal(source.duration, 12)
  assert.equal(editor.session.tracks[0].clips[0].duration, 11)
})

test('a shorter reimport still trims the ends of clips that start inside the new file', async t => {
  const { editor } = environment(t)
  const invoke = window.__TAURI_INTERNALS__.invoke
  window.__TAURI_INTERNALS__.invoke = async (command, args) => {
    if (command === 'get_audio_metadata' || command === 'generate_waveform_peaks') {
      return { duration: 4, sampleRate: 48000, channels: 1, peaks: [0.5] }
    }
    return invoke(command, args)
  }
  const source = await editor.ensureSourceByPath('keys.wav')
  assert.equal(source.missing, false)
  assert.equal(source.duration, 4)
  assert.deepEqual(editor.session.tracks.map(track => track.clips[0].duration), [3, 3])
})

test('undo restarts missing peaks when a removed reference finished decoding off the timeline', async t => {
  const { editor } = environment(t)
  const invoke = window.__TAURI_INTERNALS__.invoke
  const old = Promise.withResolvers()
  let reads = 0
  window.__TAURI_INTERNALS__.invoke = async (command, args) => {
    if (command === 'import_editor_assets') return { files: [{ path: 'new.wav' }], warnings: [] }
    if (command === 'generate_waveform_peaks') return ++reads === 1 ? old.promise : { peaks: [0.7] }
    return invoke(command, args)
  }
  await editor.scanAssets(['new.wav'], { addTracks: true })
  const source = editor.session.sources.find(item => item.path === 'new.wav')
  assert.equal(reads, 1)
  editor.removeSource(source.id)
  old.resolve({ peaks: [0.2] })
  await new Promise(resolve => setImmediate(resolve))
  editor.undo()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(editor.sourceMap.get(source.id).peaks, [0.7])
  assert.equal(reads, 2)
  editor.redo()
  editor.undo()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(reads, 2)
})

test('reimporting a replaced file refreshes cached and pending zoomed waveform blocks', async t => {
  const { editor } = environment(t)
  const { requestDetailBlocks, detailBlock } = await vite.ssrLoadModule('/src/features/editor/utils/editorWaveformDetail.ts')
  const source = editor.session.sources[0]
  Object.assign(source, { role: 'reference', path: 'replaced.wav' })
  const invoke = window.__TAURI_INTERNALS__.invoke
  const delayed = Promise.withResolvers()
  let replaced = false
  window.__TAURI_INTERNALS__.invoke = async (command, args) => {
    if (command === 'generate_waveform_peaks' && args.payload.detailBlocks) {
      if (!replaced && args.payload.detailBlocks.includes(1)) return delayed.promise
      return { blocks: Object.fromEntries(args.payload.detailBlocks.map(i => [i, [[replaced ? 0.7 : 0.1]]])) }
    }
    if (command === 'import_editor_assets') return { files: [{ path: source.path }], warnings: [] }
    if (command === 'generate_waveform_peaks') return { ...source, peaks: [0.7] }
    return invoke(command, args)
  }
  await requestDetailBlocks(source.path, [0])
  assert.deepEqual(detailBlock(source.path, 0), [[0.1]])
  const stale = requestDetailBlocks(source.path, [1])
  editor.removeSource(source.id)
  replaced = true
  await editor.scanAssets([source.path], { addTracks: false })
  editor.undo()
  const current = requestDetailBlocks(source.path, [0, 1])
  delayed.resolve({ blocks: { 1: [[0.1]] } })
  await Promise.all([current, stale])
  assert.deepEqual(editor.sourceMap.get(source.id).peaks, [0.7])
  assert.deepEqual(detailBlock(source.path, 0), [[0.7]])
  assert.deepEqual(detailBlock(source.path, 1), [[0.7]])
})

test('same-path refresh supersedes pending peaks and advances playback without changing project data', async t => {
  const { editor } = environment(t)
  let saved
  const source = editor.session.sources[0]
  const invoke = window.__TAURI_INTERNALS__.invoke
  const old = Promise.withResolvers()
  let reads = 0
  window.__TAURI_INTERNALS__.invoke = async (command, args) => {
    if (command === 'save_editor_project') saved = args.project
    if (command === 'generate_waveform_peaks') return ++reads === 1 ? old.promise : { peaks: [0.8] }
    return invoke(command, args)
  }
  const stale = editor.ensurePeaks(source.id, { refresh: true })
  const revision = editor.sourceAudioRevision(source.path)
  await editor.ensureSourceByPath(source.path)
  old.resolve({ peaks: [0.1], duration: 1 })
  await stale
  await editor.ensurePeaks(source.id)
  assert.ok(editor.sourceAudioRevision(source.path) > revision)
  assert.equal(source.duration, 12)
  assert.deepEqual(source.peaks, [0.8])
  await editor.saveProject()
  assert.equal('sourceRevision' in saved.sources[0], false)
})

for (const waitAt of ['metadata', 'peaks']) {
  test(`opening a project cannot write stale ${waitAt} over a same-path reimport`, async t => {
    const { editor } = environment(t)
    const invoke = window.__TAURI_INTERNALS__.invoke
    const started = Promise.withResolvers(), old = Promise.withResolvers()
    const original = { name: 'Keys', duration: 12, sampleRate: 48000, channels: 1 }
    const replacement = { ...original, duration: 4, sampleRate: 44100 }
    let metadata = original, probes = 0, saved
    window.__TAURI_INTERNALS__.invoke = async (command, args) => {
      if (command === 'save_editor_project') saved = structuredClone(args.project.sources[0])
      if (command === 'get_audio_metadata') {
        if (++probes === 2 && waitAt === 'metadata') {
          started.resolve()
          return old.promise
        }
        return metadata
      }
      if (command === 'generate_waveform_peaks') {
        if (metadata === original && waitAt === 'peaks') {
          started.resolve()
          return old.promise
        }
        return { ...metadata, peaks: [0.8] }
      }
      return invoke(command, args)
    }
    await editor.saveProject()
    await editor.loadProject('project')
    await started.promise
    metadata = replacement
    const source = await editor.ensureSourceByPath('keys.wav')
    await editor.ensurePeaks(source.id)
    await editor.flushSave()
    assert.equal(saved.duration, 4)

    old.resolve({ ...original, peaks: [0.2] })
    await new Promise(resolve => setImmediate(resolve))
    await editor.flushSave()
    assert.deepEqual(source.peaks, [0.8])
    assert.equal(source.duration, 4)
    assert.equal(saved.duration, 4)
    assert.equal(saved.sampleRate, 44100)
    await editor.loadProject('project')
    assert.equal(editor.session.sources[0].duration, 4)
  })
}

test('a late waveform from a removed source cannot replace reimported metadata', async t => {
  const { editor } = environment(t)
  const source = editor.session.sources[0]
  source.role = 'reference'
  const oldWave = Promise.withResolvers()
  const invoke = window.__TAURI_INTERNALS__.invoke
  let probes = 0
  window.__TAURI_INTERNALS__.invoke = async (command, args) => {
    if (command === 'generate_waveform_peaks' && ++probes === 1) return oldWave.promise
    if (command === 'generate_waveform_peaks' || command === 'get_audio_metadata') {
      return { ...source, duration: 4, peaks: [0.4] }
    }
    return invoke(command, args)
  }
  const old = editor.ensurePeaks(source.id, { refresh: true })
  editor.removeSource(source.id)
  const fresh = await editor.ensureSourceByPath(source.path)
  oldWave.resolve({ duration: 12, sampleRate: 48000, channels: 1, peaks: [0.1] })
  await old
  await editor.ensurePeaks(fresh.id)
  editor.undo()
  assert.equal(fresh.id, source.id)
  assert.equal(editor.sourceMap.get(fresh.id).duration, 4)
  assert.deepEqual(editor.sourceMap.get(fresh.id).peaks, [0.4])
})

test('undo retains distinct POSIX references that differ only by case', async t => {
  const { editor } = environment(t)
  Object.assign(editor.session.sources[0], { role: 'reference', path: '/audio/take.wav' })
  editor.removeSource('source')
  await editor.ensureSourceByPath('/audio/Take.wav')
  editor.undo()
  assert.deepEqual(editor.session.sources.map(s => s.path), ['/audio/take.wav', '/audio/Take.wav'])
  assert.equal(editor.sourceMap.get(editor.session.tracks[0].clips[0].assetId).path, '/audio/take.wav')
})

test('a removed batch candidate is neither revived nor counted as a successful relink', async t => {
  const { editor } = relinkFixture(t, 10)
  const source = editor.session.sources[0]
  editor.session.sources.push({ ...source, id: 'other', path: 'other.wav' })
  const invoke = window.__TAURI_INTERNALS__.invoke
  const started = Promise.withResolvers()
  const resume = Promise.withResolvers()
  window.__TAURI_INTERNALS__.invoke = async (command, args) => {
    if (command === 'get_audio_metadata') {
      started.resolve()
      await resume.promise
    }
    return invoke(command, args)
  }
  const batch = editor.relinkMissingSources('new.wav')
  await started.promise
  editor.removeSource(source.id)
  resume.resolve()
  const outcome = await batch
  assert.equal(outcome.relinked, 1)
  assert.deepEqual(outcome.unresolved, [])
  editor.undo()
  assert.equal(editor.sourceMap.get(source.id).missing, true)
  assert.equal(editor.sourceMap.get(source.id).path, 'keys.wav')
})

test('undo after library reimport reuses the reference and keeps the new file metadata across redo', async t => {
  const { editor, exports } = environment(t)
  const source = editor.session.sources[0]
  source.role = 'reference'
  const invoke = window.__TAURI_INTERNALS__.invoke
  window.__TAURI_INTERNALS__.invoke = async (command, args) => {
    if (command === 'import_editor_assets') return { files: [{ path: source.path }], warnings: [] }
    if (command === 'get_audio_metadata' || command === 'generate_waveform_peaks') {
      return { ...source, duration: 4, name: 'new take', peaks: [0.7] }
    }
    return invoke(command, args)
  }
  editor.setClipMuted('a', 'clip', true)
  editor.removeSource(source.id)
  await editor.scanAssets([source.path], { addTracks: false })
  const fresh = editor.session.sources[0]
  const check = () => {
    assert.equal(editor.session.sources.length, 1)
    assert.equal(editor.session.sources[0], fresh)
    assert.equal(fresh.duration, 4)
    assert.equal(fresh.name, 'new take')
    for (const track of editor.session.tracks) {
      assert.equal(track.clips[0].assetId, fresh.id)
      assert.equal(track.clips[0].duration, 3)
    }
  }
  editor.undo()
  check()
  editor.undo()
  check()
  editor.redo()
  editor.redo()
  assert.equal(editor.session.tracks.length, 0)
  check()
  editor.undo()
  check()
  await editor.flushSave()
  await editor.loadProject('project')
  await editor.exportMix('wav')
  const project = exports.at(-1).project
  assert.equal(project.assets.length, 1)
  assert.equal(project.tracks.length, 2)
  assert.ok(project.tracks.every(track => track.clips[0].assetId === project.assets[0].id))
})

test('manual relink only accepts the specified asset and exports independent paths after reload', async t => {
  const { editor, exports } = relinkFixture(t, 10)
  editor.session.sources.push({ ...editor.session.sources[0], id: 'backing', path: 'old/take.wav' })
  const track = editor.session.tracks[1]
  track.sourceId = track.clips[0].assetId = 'backing'
  const first = await editor.relinkSource('source', 'chosen/take.wav')
  assert.equal(first.relinked, 1)
  assert.equal(editor.sourceMap.get('backing').missing, true)
  assert.equal(editor.sourceMap.get('backing').path, 'old/take.wav')
  await editor.relinkSource('backing', 'music/take.wav')
  await editor.flushSave()
  await editor.loadProject('project')
  await editor.exportMix('wav')
  const mix = exports.at(-1).project
  const paths = mix.tracks.map(track => mix.assets.find(source => source.id === track.clips[0].assetId).path)
  assert.deepEqual(paths, ['chosen/take.wav', 'music/take.wav'])
})

for (const duration of [3, 10, 15]) {
  test(`relink to ${duration}s preserves clip bounds, offsets and fades across saving and export`, async t => {
    const { editor, saved, exports } = relinkFixture(t, duration)
    Object.assign(editor.session.tracks[1].clips[0], { offset: 1.5, duration: 7 })
    const result = await editor.relinkSource('source', 'new/take.wav')
    const summary = project => project.tracks.map(({ clips: [clip] }) => [clip.offset, clip.duration, clip.fadeIn, clip.fadeOut])
    const expected = duration === 3 ? [[0, 3, 2, 3], [1.5, 1.5, 1.5, 1.5]] : [[0, 10, 2, 4], [1.5, 7, 2, 4]]
    assert.deepEqual(summary(editor.session), expected)
    assert.equal(result.trimmed, duration === 3)
    assert.deepEqual(summary(saved.at(-1)), expected)
    await editor.loadProject('project')
    assert.deepEqual(summary(editor.session), expected)
    await editor.exportMix('wav')
    assert.deepEqual(summary(exports.at(-1).project), expected)
  })
}

for (const relinkAfterUndo of [false, true]) {
  test(`shorter relinks keep edits and clip bounds when replaying ${relinkAfterUndo ? 'redo' : 'undo'} and pasting`, async t => {
    const { editor, exports } = relinkFixture(t, 3)
    editor.selectClip('a', 'clip')
    editor.copySelectedClip()
    editor.setClipMuted('a', 'clip', true)
    if (relinkAfterUndo) editor.undo()
    await editor.relinkSource('source', 'short.wav')
    const check = muted => {
      assert.equal(editor.sourceMap.get('source').path, 'short.wav')
      assert.equal(editor.selectedClip.muted, muted)
      assert.deepEqual(editor.session.tracks.map(track => [track.clips[0].duration, track.clips[0].fadeOut, track.fadeOut]),
        [[3, 3, 3], [3, 3, 3]])
    }
    if (relinkAfterUndo) {
      editor.redo()
      check(true)
    }
    editor.undo()
    check(false)
    editor.redo()
    check(true)
    const pasted = editor.pasteClipAt(8)
    assert.deepEqual([pasted.duration, pasted.fadeOut], [3, 3])
    await editor.flushSave()
    await editor.loadProject('project')
    await editor.exportMix('wav')
    assert.deepEqual(exports.at(-1).project.tracks[0].clips.map(clip => [clip.start, clip.duration, clip.muted]),
      [[2, 3, true], [8, 3, false]])
  })
}

test('undoing a cut after relinking cannot turn an unavailable tail into a full source', async t => {
  const { editor } = relinkFixture(t, 3)
  Object.assign(editor.session.tracks[0].clips[0], { offset: 4, duration: 6 })
  editor.selectClip('a', 'clip')
  editor.cutSelectedClip()
  await editor.relinkSource('source', 'short.wav')
  assert.equal(editor.canPasteClip, false)
  editor.undo()
  assert.equal(editor.selectedClipId, null)
  assert.equal(editor.session.tracks[0].sourceId, '')
  assert.deepEqual(editor.session.tracks[0].clips, [])
  await editor.flushSave()
  await editor.loadProject('project')
  assert.deepEqual(editor.session.tracks[0].clips, [])
  assert.equal(editor.session.tracks[1].clips[0].duration, 3)
})

test('a replacement ending before a clip starts leaves all references and edits intact', async t => {
  const { editor, saved } = relinkFixture(t, 3)
  Object.assign(editor.session.tracks[1].clips[0], { offset: 4, duration: 3 })
  await assert.rejects(editor.relinkSource('source', 'short.wav'), /short|start|offset/i)
  assert.equal(editor.session.sources[0].path, 'keys.wav')
  assert.equal(editor.session.sources[0].missing, true)
  assert.deepEqual(editor.session.tracks.map(track => track.clips[0].duration), [10, 3])
  assert.equal(saved.length, 0)
})

test('bulk matching leaves an asset offline if a clip starts past the proposed replacement', async t => {
  const { editor } = relinkFixture(t, 3)
  editor.session.sources.push({ ...editor.session.sources[0], id: 'other', path: 'old/other.wav' })
  const track = editor.session.tracks[1]
  track.sourceId = track.clips[0].assetId = 'other'
  Object.assign(track.clips[0], { offset: 3, duration: 5 })
  const result = await editor.relinkMissingSources('take.wav')
  assert.deepEqual(result.unresolved, ['other'])
  assert.equal(result.relinked, 1)
  assert.equal(editor.sourceMap.get('other').missing, true)
  assert.equal(track.clips[0].duration, 5)
  assert.equal(editor.session.tracks[0].clips[0].duration, 3)
})

test('manual relink validates audio before replacing a missing or unreadable source', async t => {
  const { editor } = environment(t)
  const source = editor.session.sources[0]
  source.missing = true
  const writes = []
  const invoke = window.__TAURI_INTERNALS__.invoke
  window.__TAURI_INTERNALS__.invoke = async (command, args) => {
    if (command === 'get_audio_metadata') {
      if (args.payload.path === 'broken.wav') throw Error('No audio stream')
      if (args.payload.path === 'empty.wav') return { duration: 0, channels: 1, sampleRate: 48000 }
    }
    if (command === 'relink_editor_sources') {
      writes.push(args.payload.pickedPath)
      const linked = { ...source, path: args.payload.pickedPath, missing: false }
      return { project: { sources: [linked] }, relinked: 1, unresolved: [] }
    }
    return invoke(command, args)
  }
  await assert.rejects(editor.relinkSource('source', 'broken.wav'))
  await assert.rejects(editor.relinkSource('source', 'empty.wav'))
  assert.deepEqual(writes, [])
  assert.equal(source.path, 'keys.wav')
  assert.equal(source.missing, true)
  await editor.relinkSource('source', 'valid.wav')
  assert.deepEqual(writes, ['valid.wav'])
  assert.equal(editor.sourceMap.get('source').path, 'valid.wav')
  assert.equal(await editor.relinkSource('source', 'other.wav'), null)
  assert.deepEqual(writes, ['valid.wav'])
  await editor.flushSave()
})

test('bulk relink counts only readable files and leaves existing undecodable sources available for manual repair', async t => {
  const { editor } = environment(t)
  const first = editor.session.sources[0]
  first.missing = true
  editor.session.sources.push({ ...first, id: 'bad', path: 'broken.wav' }, { ...first, id: 'other', path: 'second.wav' })
  const invoke = window.__TAURI_INTERNALS__.invoke
  window.__TAURI_INTERNALS__.invoke = async (command, args) => {
    if (command === 'relink_editor_sources') {
      const sources = editor.session.sources.map(source => ({ ...source, missing: false }))
      sources[0].path = 'recovered.wav'
      return { project: { sources }, relinked: 1, unresolved: [] }
    }
    if (command === 'get_audio_metadata' && args.payload.path !== 'recovered.wav') throw Error('Cannot decode')
    return invoke(command, args)
  }
  const result = await editor.relinkMissingSources('recovered.wav')
  assert.equal(result.relinked, 1)
  assert.deepEqual(result.unresolved, ['bad', 'other'])
  assert.equal(editor.sourceMap.get('source').missing, false)
  assert.equal(editor.sourceMap.get('bad').missing, true)
  assert.equal(editor.sourceMap.get('other').missing, true)
  await editor.flushSave()
})

for (const samePath of [true, false]) {
  test(`relink refreshes zoomed peaks for ${samePath ? 'a repaired file' : 'both the old and chosen paths'}`, async t => {
    const { editor } = relinkFixture(t, 10)
    const { detailBlock, requestDetailBlocks } = await vite.ssrLoadModule('/src/features/editor/utils/editorWaveformDetail.ts')
    const source = editor.session.sources[0]
    source.path = samePath ? 'repair.wav' : 'old-zoom.wav'
    const target = samePath ? source.path : 'new-zoom.wav'
    const paths = new Set([source.path, target])
    const invoke = window.__TAURI_INTERNALS__.invoke
    let peak = 0.1
    window.__TAURI_INTERNALS__.invoke = async (command, args) => {
      if (command === 'generate_waveform_peaks' && args.payload.detailBlocks) return { blocks: { 0: [[peak]] } }
      return invoke(command, args)
    }
    for (const path of paths) await requestDetailBlocks(path, [0])
    peak = 0.8
    await editor.relinkSource(source.id, target)
    for (const path of paths) {
      assert.equal(detailBlock(path, 0), undefined)
      assert.ok(editor.sourceAudioRevision(path) > 0)
    }
    await requestDetailBlocks(target, [0])
    assert.deepEqual(detailBlock(target, 0), [[0.8]])
  })
}

test('an old detail failure cannot invalidate or release a new request after relinking', async t => {
  const { editor } = relinkFixture(t, 10)
  const { detailBlock, requestDetailBlocks } = await vite.ssrLoadModule('/src/features/editor/utils/editorWaveformDetail.ts')
  const path = 'pending-repair.wav'
  editor.session.sources[0].path = path
  const old = Promise.withResolvers()
  const fresh = Promise.withResolvers()
  const invoke = window.__TAURI_INTERNALS__.invoke
  let reads = 0
  window.__TAURI_INTERNALS__.invoke = async (command, args) => {
    if (command === 'generate_waveform_peaks' && args.payload.detailBlocks) return ++reads === 1 ? old.promise : fresh.promise
    return invoke(command, args)
  }
  const previous = requestDetailBlocks(path, [0])
  await editor.relinkSource('source', path)
  const current = requestDetailBlocks(path, [0])
  old.reject(Error('old file no longer exists'))
  await previous
  assert.equal(detailBlock(path, 0), undefined)
  const joined = requestDetailBlocks(path, [0])
  fresh.resolve({ blocks: { 0: [[0.65]] } })
  await Promise.all([current, joined])
  assert.equal(reads, 2)
  assert.deepEqual(detailBlock(path, 0), [[0.65]])
})

test('removal cannot split an active clip interaction into conflicting undo records', async t => {
  const { editor } = environment(t)
  editor.session.sources[0].role = 'reference'
  editor.beginInteraction()
  assert.equal(editor.removeSource('source').removedSource, false)
  editor.commitInteraction(true)
  assert.equal(editor.removeSource('source').removedSource, true)
  editor.undo()
  assert.equal(editor.session.tracks.length, 2)
  assert.equal(editor.sourceMap.get('source').path, 'keys.wav')
})

test('relinking a renamed file invalidates old waveform data and persists the selected path', async t => {
  const { editor } = environment(t)
  const source = editor.session.sources[0]
  Object.assign(source, { missing: true, peaksPath: 'old-peaks', peaks: [0.9] })
  const invoke = window.__TAURI_INTERNALS__.invoke
  window.__TAURI_INTERNALS__.invoke = async (command, args) => {
    if (command === 'relink_editor_sources') {
      assert.equal(args.payload.sourceId, 'source')
      assert.equal(args.payload.matchByName, false)
      const linked = { ...source, path: args.payload.pickedPath, relativePath: 'take.wav', missing: false }
      return { project: { sources: [linked] }, relinked: 1, unresolved: [] }
    }
    return invoke(command, args)
  }
  await editor.relinkSource('source', 'audio/take.wav')
  assert.notEqual(editor.sourceMap.get('source').peaksPath, 'old-peaks')
  assert.notDeepEqual(editor.sourceMap.get('source').peaks, [0.9])
  await editor.flushSave()
  await editor.loadProject('project')
  assert.equal(editor.sourceMap.get('source').path, 'audio/take.wav')
  assert.equal(editor.sourceMap.get('source').relativePath, 'take.wav')
})

test('undoing source removal preserves later imports and does not undo unrelated relinks', t => {
  const { editor } = environment(t)
  assert.equal(editor.removeSource('source').removedSource, false)
  assert.equal(editor.canUndo, false)
  const original = editor.session.sources[0]
  editor.session.sources.push({ ...original, id: 'extra', role: 'reference', path: 'extra.wav' })
  editor.removeSource('extra')
  original.path = 'relinked.wav'
  editor.session.sources.push({ ...original, id: 'later', path: 'later.wav' })
  editor.undo()
  assert.deepEqual(editor.session.sources.map(source => source.path), ['relinked.wav', 'extra.wav', 'later.wav'])
  editor.redo()
  assert.deepEqual(editor.session.sources.map(source => source.path), ['relinked.wav', 'later.wav'])
})

test('mutes only the targeted unlocked clip and preserves its state through history and reload', async t => {
  const { editor, clip } = environment(t)
  editor.selectClip('a', clip.id)
  editor.session.tracks[1].clips[0].locked = true
  editor.setClipMuted('b', 'clip-b', true)
  assert.equal(editor.session.tracks[1].clips[0].muted, false)
  assert.equal(editor.canUndo, false)

  editor.setClipMuted('a', clip.id, true)
  assert.deepEqual(editor.selectedClip, { ...clip, muted: true })
  assert.equal(editor.session.tracks[0].muted, false)
  assert.equal(editor.session.tracks[1].clips[0].muted, false)
  assert.equal(editor.duration, 8)
  editor.setClipMuted('a', clip.id, true)
  editor.undo()
  assert.equal(editor.selectedClip.muted, false)
  editor.redo()
  assert.equal(editor.selectedClip.muted, true)

  await editor.flushSave()
  await editor.loadProject('project')
  assert.equal(editor.session.tracks[0].clips[0].muted, true)
  editor.setClipMuted('a', clip.id, false)
  assert.equal(editor.session.tracks[0].clips[0].muted, false)
})

test('export blocks offline clips in the mix and preserves the timing of excluded offline clips', async t => {
  const { editor, clip, exports, nativeRenders } = environment(t)
  const [first, second] = editor.session.tracks
  const source = editor.session.sources[0]
  source.missing = true
  editor.session.sources.push({ ...source, id: 'online', path: 'online.wav', missing: false })
  second.clips[0].assetId = 'online'

  await assert.rejects(editor.exportMix('wav'), /relink/i)
  assert.equal(exports.length, 0)

  editor.setClipMuted(first.id, clip.id, true)
  await editor.exportMix({ formats: ['flac', 'mp3'] })
  assert.deepEqual(exports[0].formats, ['flac', 'mp3'])
  assert.deepEqual(exports[0].project.tracks[0].clips[0], { ...clip, muted: true })

  editor.setClipMuted(first.id, clip.id, false)
  second.solo = true
  await editor.exportMix('wav')
  assert.deepEqual(exports[1].project.tracks[0].clips[0], clip)

  second.solo = false
  first.volume = 0
  await editor.exportMix('wav')
  assert.equal(exports[2].project.tracks[0].volume, 0)

  editor.session.masterLimiter = { enabled: true }
  await editor.exportMix('wav')
  assert.equal(nativeRenders[0].tracks[0].volume, 0)
  assert.deepEqual(nativeRenders[0].tracks[0].clips[0], clip)
})

test('cuts the last clip into the clipboard and keeps the empty track empty after reload', async t => {
  const { editor, clip } = environment(t)
  editor.selectClip('a', clip.id)
  editor.cutSelectedClip()
  assert.equal(editor.session.tracks.length, 2)
  assert.deepEqual(editor.session.tracks[0].clips, [])
  assert.equal(editor.session.tracks[0].sourceId, '')
  assert.equal(editor.selectedClipId, null)
  editor.undo()
  assert.deepEqual(editor.selectedClip, clip)
  editor.redo()
  assert.deepEqual(editor.session.tracks[0].clips, [])

  editor.selectTrack('b', false)
  assert.equal(editor.canCutClip, false)
  const first = editor.pasteClipAt(4)
  const second = editor.pasteClipAt(10)
  assert.deepEqual(first, { ...clip, id: first.id, start: 4 })
  assert.notEqual(second.id, first.id)
  assert.deepEqual(editor.session.tracks[1].clips.map(item => item.id), ['clip-b', first.id, second.id])
  editor.undo()
  assert.deepEqual(editor.session.tracks[1].clips.map(item => item.id), ['clip-b', first.id])

  await editor.flushSave()
  await editor.loadProject('project')
  assert.deepEqual(editor.session.tracks[0].clips, [])
  assert.equal(editor.session.tracks[0].sourceId, '')
  assert.equal(editor.duration, 10)
  assert.equal(editor.canPasteClip, true)
  await editor.loadProject('another-project')
  assert.equal(editor.canPasteClip, false)
})

test('splits only inside an unlocked clip and keeps source timing and outer fades', t => {
  const { editor, clip } = environment(t)
  editor.selectClip('a', clip.id)
  editor.splitSelectedClipAt(clip.start)
  editor.splitSelectedClipAt(clip.start + clip.duration)
  assert.equal(editor.canUndo, false)
  editor.splitSelectedClipAt(4)
  const [left, right] = editor.session.tracks[0].clips
  assert.deepEqual(left, { ...clip, duration: 2, fadeOut: 0 })
  assert.deepEqual(right, { ...clip, id: right.id, start: 4, offset: 3, duration: 4, fadeIn: 0 })
  assert.notEqual(right.id, left.id)
  editor.undo()
  assert.deepEqual(editor.session.tracks[0].clips, [clip])

  editor.selectedClip.locked = true
  editor.cutSelectedClip()
  editor.deleteSelectedClip()
  editor.splitSelectedClipAt(4)
  assert.equal(editor.canUndo, false)
  assert.equal(editor.canCopyClip, true)
  editor.copySelectedClip()
  assert.equal(editor.canPasteClip, true)
})

test('splits a targeted clip independently of the current selection', t => {
  const { editor, clip } = environment(t)
  const [first, second] = editor.session.tracks
  editor.selectClip(first.id, clip.id)
  const target = second.clips[0]

  assert.equal(editor.splitClipAt(second.id, 'missing', 4), 'unavailable')
  assert.equal(editor.splitClipAt(second.id, target.id, target.start), 'outside')
  target.locked = true
  assert.equal(editor.splitClipAt(second.id, target.id, 4), 'locked')
  assert.equal(editor.canUndo, false)
  target.locked = false

  assert.equal(editor.splitClipAt(second.id, target.id, 4), 'split')
  assert.deepEqual(first.clips, [clip])
  assert.deepEqual(second.clips.map(({ start, offset, duration }) => [start, offset, duration]), [[2, 1, 2], [4, 3, 4]])
  editor.undo()
  assert.deepEqual(editor.session.tracks[1].clips, [target])
})

test('moving all tracks preserves overlapping clips and commits one bounded undo step', t => {
  const { editor, clip } = environment(t)
  const [first, second] = editor.session.tracks
  first.clips.push({ ...clip, id: 'overlap', start: 4, muted: true, color: '#123456' })
  second.clips.push({ ...clip, id: 'fixed', start: 11, locked: true })
  const original = editor.session.tracks.map(track => track.clips.map(item => ({ ...item })))
  const moved = original.map(clips => clips.map(item => item.locked ? item : { ...item, start: item.start + 3 }))
  const current = () => editor.session.tracks.map(track => track.clips)
  editor.moveAllTracks(0)
  assert.equal(editor.canUndo, false)
  editor.moveAllTracks(30)
  assert.deepEqual(current(), moved)
  editor.moveAllTracks(1)
  editor.undo()
  assert.deepEqual(current(), original)
  assert.equal(editor.canUndo, false)
  editor.redo()
  assert.deepEqual(current(), moved)
})

test('moving a legacy track materializes its source clip only when movement is possible', t => {
  const { editor } = environment(t)
  const [first, second] = editor.session.tracks
  delete first.clips
  editor.moveAllTracks(-10)
  assert.equal(editor.canUndo, false)
  assert.equal(first.clips, undefined)
  editor.moveAllTracks(2)
  assert.equal(first.clips[0].start, 2)
  assert.equal(first.clips[0].duration, 12)
  assert.equal(second.clips[0].start, 4)
})

test('moves and copies clips across tracks with overwrite and undo', t => {
  const { editor, clip } = environment(t)
  const [origin, destination] = editor.session.tracks
  editor.selectClip('a', clip.id)
  const drop = { clipId: clip.id, fromTrackId: 'a', toTrackId: 'b', start: 4, copy: false }
  editor.dropClip(drop)
  assert.deepEqual(editor.session.tracks[0].clips, [])
  assert.equal(editor.session.tracks[0].sourceId, '')
  assert.equal(editor.selectedTrackId, 'b')
  assert.deepEqual(editor.selectedClip, { ...clip, start: 4, color: origin.color })
  assert.equal(destination.color, '#6089ff')
  assert.deepEqual(editor.session.tracks[1].clips.map(item => item.id), ['clip-b', clip.id])
  assert.deepEqual(editor.session.tracks[1].clips[0], { ...clip, id: 'clip-b', duration: 2, fadeOut: 0 })
  editor.undo()
  assert.deepEqual(editor.session.tracks[0].clips, [clip])
  assert.equal(editor.canUndo, false)

  editor.dropClip({ ...drop, copy: true })
  const duplicate = editor.selectedClip
  assert.notEqual(duplicate.id, clip.id)
  assert.deepEqual(duplicate, { ...clip, id: duplicate.id, start: 4, color: origin.color })
  assert.deepEqual(editor.session.tracks[0].clips, [clip])
  editor.dropClip({ clipId: duplicate.id, fromTrackId: 'b', toTrackId: 'b', start: 1, copy: false })
  assert.deepEqual(editor.session.tracks[1].clips.map(item => item.id), [duplicate.id])
  assert.equal(editor.selectedClip.color, origin.color)
  editor.undo()
  assert.deepEqual(editor.session.tracks[1].clips.map(item => item.id), ['clip-b', duplicate.id])
  editor.undo()
  assert.equal(editor.session.tracks[1].clips.length, 1)
  editor.redo()
  assert.deepEqual(editor.session.tracks[1].clips.map(item => item.id), ['clip-b', duplicate.id])
})

test('drops into a new track with the original clip timing and a single undo step', async t => {
  const { editor, clip } = environment(t)
  const [origin, second] = editor.session.tracks
  editor.selectClip(origin.id, clip.id)
  editor.dropClip({ fromTrackId: origin.id, toTrackId: null, clipId: clip.id, start: 5, copy: false })

  const created = editor.session.tracks[2]
  assert.equal(editor.session.tracks.length, 3)
  assert.deepEqual(origin.clips, [])
  assert.equal(origin.sourceId, '')
  assert.equal(second.clips.length, 1)
  assert.equal(editor.selectedTrackId, created.id)
  assert.deepEqual(created.clips, [{ ...clip, start: 5, color: origin.color }])
  assert.deepEqual([created.fadeIn, created.fadeOut], [clip.fadeIn, clip.fadeOut])

  editor.undo()
  assert.equal(editor.session.tracks.length, 2)
  assert.deepEqual(editor.session.tracks[0].clips, [clip])
  assert.equal(editor.canUndo, false)
  editor.redo()
  assert.deepEqual(editor.session.tracks[2].clips, created.clips)
  await editor.flushSave()
  await editor.loadProject('project')
  assert.deepEqual(editor.session.tracks[0].clips, [])
  assert.deepEqual(editor.session.tracks[2].clips, created.clips)
})

test('only a copy of a locked clip can be dropped into a new track', t => {
  const { editor, clip } = environment(t)
  const original = editor.session.tracks[0].clips[0]
  original.locked = true
  const drop = { fromTrackId: 'a', toTrackId: null, clipId: clip.id, start: 4, copy: false }
  editor.dropClip(drop)
  assert.equal(editor.session.tracks.length, 2)
  assert.equal(editor.canUndo, false)

  editor.dropClip({ ...drop, copy: true })
  const copied = editor.session.tracks[2].clips[0]
  assert.notEqual(copied.id, original.id)
  assert.equal(copied.locked, false)
  assert.equal(original.locked, true)
  assert.deepEqual(editor.session.tracks[0].clips, [original])
})

test('overwrite splits the destination around the new clip and preserves both source offsets on reload', async t => {
  const { editor, clip } = environment(t)
  const [origin, destination] = editor.session.tracks
  origin.clips[0].duration = 1 / 48000
  origin.clips[0].fadeIn = 0
  origin.clips[0].fadeOut = 0
  const original = { ...destination.clips[0] }
  const start = original.start + 0.005
  const end = start + origin.clips[0].duration
  editor.dropClip({ clipId: clip.id, fromTrackId: 'a', toTrackId: 'b', start, copy: false })

  const [left, moved, right] = destination.clips
  assert.deepEqual(left, { ...original, duration: start - original.start, fadeIn: start - original.start, fadeOut: 0 })
  assert.equal(moved.start, start)
  assert.equal(moved.duration, 1 / 48000)
  assert.equal(moved.color, origin.color)
  assert.equal(right.start, end)
  assert.equal(right.offset, original.offset + (end - original.start))
  assert.ok(Math.abs(right.start + right.duration - (original.start + original.duration)) < 1e-8)
  assert.notEqual(right.id, left.id)
  await editor.flushSave()
  await editor.loadProject('project')
  assert.deepEqual(editor.session.tracks[1].clips, [left, moved, right])
  editor.dropClip({ clipId: moved.id, fromTrackId: 'b', toTrackId: 'a', start: 1, copy: true })
  assert.equal(editor.selectedClip.color, origin.color)
})

test('blocks an overwrite of locked clips but allows a drop at their boundary', t => {
  const { editor, clip } = environment(t)
  const [origin, destination] = editor.session.tracks
  destination.clips[0].locked = true
  const locked = { ...destination.clips[0] }
  const drop = { clipId: clip.id, fromTrackId: origin.id, toTrackId: destination.id, start: 4, copy: false }

  assert.equal(editor.dropClip(drop), 'locked')
  assert.equal(editor.dropClip({ ...drop, copy: true }), 'locked')
  assert.deepEqual(origin.clips, [clip])
  assert.deepEqual(destination.clips, [locked])
  assert.equal(editor.canUndo, false)
  editor.dropClip({ ...drop, start: locked.start + locked.duration })
  assert.deepEqual(destination.clips, [locked, { ...clip, start: 8, color: origin.color }])
  editor.undo()
  assert.deepEqual(editor.session.tracks[1].clips, [locked])
})

test('only committed edits change history and cancellation restores timing and fades', t => {
  const { editor, clip } = environment(t)
  editor.selectClip('a', clip.id)
  editor.setClipTiming('a', clip.id, { start: 3 })
  editor.undo()

  editor.beginInteraction()
  editor.commitInteraction()
  assert.equal(editor.canRedo, true)
  assert.equal(editor.canUndo, false)

  editor.beginInteraction()
  editor.setClipTiming('a', clip.id, { duration: 1 })
  editor.undo()
  editor.redo()
  assert.equal(editor.selectedClip.duration, 1)
  assert.equal(editor.selectedClip.fadeOut, 1)
  editor.commitInteraction(true)
  assert.deepEqual(editor.selectedClip, clip)
  assert.equal(editor.canRedo, true)
  assert.equal(editor.canUndo, false)

  editor.beginInteraction()
  editor.setClipTiming('a', clip.id, { start: 4 })
  editor.setClipTiming('a', clip.id, { start: 5 })
  editor.commitInteraction()
  assert.equal(editor.canRedo, false)
  assert.equal(editor.selectedClip.start, 5)
  editor.undo()
  assert.deepEqual(editor.selectedClip, clip)
  assert.equal(editor.canUndo, false)
  editor.redo()
  assert.equal(editor.selectedClip.start, 5)
})

test('each trim preview uses the original fades and returning to the original edge preserves redo', t => {
  const { editor, clip } = environment(t)
  editor.selectClip('a', clip.id)
  editor.setClipTiming('a', clip.id, { start: 3 })
  editor.undo()
  editor.beginInteraction()
  editor.setClipTiming('a', clip.id, { duration: 0.5 })
  assert.equal(editor.selectedClip.fadeIn, 0.5)
  assert.equal(editor.selectedClip.fadeOut, 0.5)
  editor.setClipTiming('a', clip.id, { duration: clip.duration })
  editor.commitInteraction()
  assert.deepEqual(editor.selectedClip, clip)
  assert.equal(editor.canUndo, false)
  assert.equal(editor.canRedo, true)
})

test('locked originals stay locked while pasted and Alt-dragged copies can be edited', async t => {
  const { editor, clip } = environment(t)
  editor.selectClip('a', clip.id)
  editor.setClipLocked('a', clip.id, true)
  assert.equal(editor.canCutClip, false)
  editor.copySelectedClip()
  editor.selectTrack('b')
  assert.equal(editor.pasteClipAt(8).locked, false)
  assert.equal(editor.canCutClip, true)
  editor.dropClip({ clipId: clip.id, fromTrackId: 'a', toTrackId: 'b', start: 14, copy: true })
  assert.equal(editor.selectedClip.locked, false)
  assert.equal(editor.canCutClip, true)
  assert.equal(editor.session.tracks[0].clips[0].locked, true)

  editor.setClipLocked('a', clip.id, false)
  editor.undo()
  assert.equal(editor.session.tracks[0].clips[0].locked, true)
  editor.redo()
  await editor.flushSave()
  await editor.loadProject('project')
  assert.equal(editor.session.tracks[0].clips[0].locked, false)
})

test('a recording that overlaps a locked clip is saved on a new track in one undo step', async t => {
  const { editor, clip } = environment(t)
  const target = editor.session.tracks[0]
  target.role = 'recording'
  target.type = 'recording'
  target.clips[0].locked = true
  target.clips.push({ ...clip, id: 'unlocked', start: 4 })
  const originalTrack = JSON.parse(JSON.stringify(target))
  const metadata = { path: 'take.wav', name: 'take.wav', duration: 3, sampleRate: 48000, channels: 1 }

  editor.selectClip(target.id, clip.id)
  const { source, lockedOverlap } = await editor.addRecordingClip(target.id, metadata, 3)
  assert.equal(lockedOverlap, true)
  assert.deepEqual(editor.session.tracks[0], originalTrack)
  assert.equal(editor.session.tracks.length, 3)
  assert.equal(editor.selectedTrack.role, 'recording')
  assert.equal(editor.selectedTrack.sourceId, source.id)
  assert.equal(editor.selectedClip.assetId, source.id)
  assert.equal(editor.selectedClip.start, 3)
  assert.equal(editor.selectedClip.duration, 3)

  editor.undo()
  assert.equal(editor.session.tracks.length, 2)
  assert.equal(editor.selectedClipId, clip.id)
  assert.equal(editor.canUndo, false)
  editor.redo()
  assert.equal(editor.session.tracks.length, 3)
  await editor.flushSave()
  await editor.loadProject('project')
  assert.deepEqual(editor.session.tracks[0].clips, originalTrack.clips)
  assert.equal(editor.session.tracks[2].clips[0].assetId, source.id)
  assert.equal(editor.sourceMap.get(source.id).path, metadata.path)
})

test('a recording can touch a locked clip and still overwrite unlocked audio on the target track', async t => {
  const { editor, clip } = environment(t)
  const target = editor.session.tracks[0]
  target.role = 'recording'
  target.type = 'recording'
  target.clips[0].locked = true
  target.clips.push({ ...clip, id: 'unlocked', start: 8 })
  const metadata = { path: 'take.wav', name: 'take.wav', duration: 3, sampleRate: 48000, channels: 1 }

  const { source, lockedOverlap } = await editor.addRecordingClip(target.id, metadata, 8)
  assert.equal(lockedOverlap, false)
  assert.equal(editor.session.tracks.length, 2)
  assert.deepEqual(target.clips[0], { ...clip, locked: true })
  assert.equal(target.clips[1].assetId, source.id)
  assert.deepEqual(target.clips[2], { ...clip, id: 'unlocked', start: 11, offset: 4, duration: 3, fadeIn: 0 })
})

test('inspector timing and fades preserve locked clips', t => {
  const { editor, clip } = environment(t)
  editor.selectClip('a', clip.id)
  editor.selectedClip.locked = true
  editor.setClipTiming('a', clip.id, { start: 4, offset: 2, duration: 3 })
  editor.setClipFades('a', clip.id, { fadeIn: 2, fadeOut: 0 })
  assert.deepEqual(editor.selectedClip, { ...clip, locked: true })
  assert.equal(editor.canUndo, false)
})

test('splits multiple tracks at one time with one undo and leaves locked clips intact', t => {
  const { editor, clip } = environment(t)
  const [first, second] = editor.session.tracks
  const locked = { ...clip, id: 'locked', locked: true }
  const atBoundary = { ...clip, id: 'boundary', start: 4 }
  first.clips.push(locked, atBoundary)
  editor.selectClip('a', clip.id)
  editor.splitAllClipsAt(2)
  assert.equal(editor.canUndo, false)
  editor.splitAllClipsAt(4)
  assert.equal(first.clips.length, 4)
  assert.equal(second.clips.length, 2)
  assert.deepEqual(first.clips.find(item => item.id === locked.id), locked)
  assert.deepEqual(first.clips.find(item => item.id === atBoundary.id), atBoundary)
  assert.equal(editor.selectedClip.start, 4)
  assert.equal(editor.selectedClip.offset, 3)
  assert.equal(second.clips[1].start, 4)
  editor.undo()
  assert.equal(editor.canUndo, false)
  assert.deepEqual(editor.session.tracks.map(track => track.clips.length), [3, 1])
  assert.equal(editor.selectedClip.id, clip.id)
  editor.redo()
  assert.deepEqual(editor.session.tracks.map(track => track.clips.length), [4, 2])
})

test('undoes every edit back to the opened project', t => {
  const { editor, clip } = environment(t)
  const opened = JSON.stringify(editor.session.tracks)
  for (let index = 0; index < 150; index += 1) editor.setClipMuted('a', clip.id, index % 2 === 0)
  for (let index = 0; index < 150; index += 1) editor.undo()
  assert.equal(editor.canUndo, false)
  assert.equal(JSON.stringify(editor.session.tracks), opened)
})

test('merges a continuous fade adjustment into one undo step', t => {
  const { editor, clip } = environment(t)
  let time = 1000
  t.mock.method(performance, 'now', () => time)
  const fadeIn = () => editor.session.tracks[0].clips[0].fadeIn
  const step = (value, elapsed = 100) => {
    time += elapsed
    editor.setClipFades('a', clip.id, { fadeIn: value })
  }

  step(1)
  assert.equal(editor.canUndo, false, 'An unchanged fade must not add a history step')
  for (let value = 1.1; value < 2; value += 0.1) step(value)
  step(2)
  step(3, 1000)
  editor.undo()
  assert.equal(fadeIn(), 2)
  step(2.5)
  editor.undo()
  assert.equal(fadeIn(), 2, 'A change after undo starts a new step')
  editor.undo()
  assert.equal(fadeIn(), 1)
  assert.equal(editor.canUndo, false)
})

test('keeps an edit between fade adjustments as its own undo step', t => {
  const { editor, clip } = environment(t)
  t.mock.method(performance, 'now', () => 1000)
  editor.setClipFades('a', clip.id, { fadeIn: 1.5 })
  editor.setClipMuted('a', clip.id, true)
  editor.setClipFades('a', clip.id, { fadeIn: 2 })
  editor.undo()
  assert.equal(editor.session.tracks[0].clips[0].fadeIn, 1.5)
  editor.undo()
  assert.equal(editor.session.tracks[0].clips[0].muted, false)
  editor.undo()
  assert.equal(editor.canUndo, false)
})

test('reimporting a source that is removed while metadata is pending creates a fresh source in session', async t => {
  const { editor } = environment(t)
  const source = editor.session.sources[0]
  source.role = 'reference'
  const invoke = window.__TAURI_INTERNALS__.invoke
  const pending = Promise.withResolvers()
  window.__TAURI_INTERNALS__.invoke = async (command, args) => {
    if (command === 'get_audio_metadata') return pending.promise
    return invoke(command, args)
  }
  const importPromise = editor.ensureSourceByPath(source.path)
  editor.removeSource(source.id)
  pending.resolve({ name: 'Keys', duration: 12, sampleRate: 48000, channels: 1 })
  const imported = await importPromise
  assert.ok(editor.session.sources.includes(imported))
})

test('adding a recording clip during an active slider interaction keeps separate undo steps and survives cancel', async t => {
  const { editor } = environment(t)
  const track = editor.session.tracks[0]
  const originalVolume = track.volume
  editor.beginInteraction()
  editor.setTrackVolume(track.id, 0.4)
  const { source } = await editor.addRecordingClip(track.id, {
    path: 'recordings/take-1.wav',
    name: 'take-1.wav',
    duration: 2,
    sampleRate: 48000,
    channels: 1,
  }, 1)
  assert.ok(editor.session.tracks[0].clips.some(clip => clip.assetId === source.id))
  // Cancelling the drag restores pre-drag volume without discarding the recording take.
  editor.commitInteraction(true)
  assert.equal(editor.session.tracks[0].volume, originalVolume)
  assert.ok(editor.session.tracks[0].clips.some(clip => clip.assetId === source.id))
  // Undoing once reverts the recording take cleanly.
  editor.undo()
  assert.equal(editor.session.tracks[0].clips.some(clip => clip.assetId === source.id), false)
})
