import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createPinia, disposePinia } from 'pinia'
import { createRenderer, ref } from 'vue'
import { createServer } from 'vite'

const vite = await createServer({
  configFile: false,
  server: { middlewareMode: true, watch: null, hmr: false },
  appType: 'custom',
  optimizeDeps: { noDiscovery: true },
  resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
})
after(() => vite.close())
globalThis.window = { matchMedia: () => ({ matches: false }), addEventListener() {}, removeEventListener() {} }
Object.defineProperty(globalThis, 'navigator', { value: { language: 'en' }, configurable: true })
globalThis.requestAnimationFrame = () => 1
globalThis.cancelAnimationFrame = () => {}
const { useEditorRecording } = await vite.ssrLoadModule('/src/features/editor/composables/useEditorRecording.ts')
const { useEditorAssets } = await vite.ssrLoadModule('/src/features/editor/composables/useEditorAssets.ts')
const { useEditorStore } = await vite.ssrLoadModule('/src/features/editor/stores/editor.ts')
const { runWindowCloseGuards } = await vite.ssrLoadModule('/src/utils/windowCloseGuards.ts')
const renderer = createRenderer({
  patchProp() {}, insert() {}, remove() {}, setText() {}, setElementText() {},
  createElement: () => ({}), createText: () => ({}), createComment: () => ({}),
  parentNode: () => null, nextSibling: () => null,
})

async function capture(t, failure, configure, { feedFirst = true, duringPlayback } = {}) {
  const calls = []
  const captureErrors = []
  const interruptions = []
  const inputs = []
  let writes = 0
  let processor
  const node = () => ({ connect() {}, disconnect() {}, gain: { value: 0 } })
  window.AudioContext = class {
    sampleRate = 48000
    async resume() {}
    async close() {}
    createMediaStreamSource() { return node() }
    createScriptProcessor() { processor = node(); return processor }
    createGain() { return node() }
  }
  navigator.mediaDevices = {
    enumerateDevices: async () => [],
    getUserMedia: async () => {
      const track = Object.assign(new EventTarget(), {
        readyState: 'live',
        stop() { this.readyState = 'ended'; calls.push('release') },
        disconnect() { this.readyState = 'ended'; this.dispatchEvent(new Event('ended')) },
      })
      inputs.push(track)
      return { getTracks: () => [track], getAudioTracks: () => [track] }
    },
  }
  const pinia = createPinia()
  const editor = useEditorStore(pinia)
  editor.session = {
    id: 'project', tracks: [{ id: 'track', role: 'recording', clips: [] }], pluginChain: [], sources: [],
  }
  configure?.(editor)
  editor.selectTrack('track')
  editor.$onAction(({ name }) => {
    if (name !== 'addRecordingClip') return
    calls.push('attach')
    if (failure === 'attach') throw new Error('Cannot attach')
  })
  const projects = []
  window.__TAURI_INTERNALS__ = {
    async invoke(command, args) {
      if (command === 'plugin_host_capabilities') return { enabled: true, recording: true, formats: ['vst3'] }
      if (command === 'generate_waveform_peaks') return { peaks: [0.2] }
      if (command === 'save_editor_project') {
        if (failure === 'save') throw new Error('Project save failed')
        projects.push(args.project)
        return args.project
      }
      calls.push(command)
      if (command === 'begin_editor_recording') return { recordingId: 'take' }
      assert.equal(args.recordingId, 'take')
      if (command === 'append_editor_recording_chunk') {
        writes++
        if (failure === 'first-append' || (failure === 'append' && writes === 2)) throw new Error('Write interrupted')
      }
      if (command === 'finish_editor_recording') {
        if (failure === 'finish') throw new Error('Disk full')
        return { path: 'take.wav', duration: 1, sampleRate: 48000, channels: 1 }
      }
    },
  }
  let recording
  const app = renderer.createApp({
    setup() {
      recording = useEditorRecording({
        editor, currentTime: ref(0), pausePlayback: () => true,
        requestPlayback: async () => {
          if (duringPlayback) await duringPlayback(editor)
          if (failure === 'input-ended') inputs.at(-1).disconnect()
          return failure !== 'playback'
        },
        onCaptureError: detail => captureErrors.push(detail),
        onInputEnded: (result, detail) => interruptions.push({ result, detail }),
      })
      return () => null
    },
  })
  app.use(pinia)
  app.mount({})
  t.after(() => {
    app.unmount()
    disposePinia(pinia)
  })
  const started = await recording.startRecording()
  assert.equal(started, failure !== 'input-ended' && failure !== 'playback', recording.error.value)
  const feed = () => processor.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(4096).fill(0.2) } })
  if (feedFirst) feed()
  return { editor, recording, calls, projects, feed, captureErrors, inputs, interruptions, recover: () => { failure = null } }
}

function prepareAccompaniment(editor) {
  editor.session.masterVolume = 1
  Object.assign(editor.session.tracks[0], { role: 'stem', muted: false, solo: false })
  editor.session.pluginChain = [{ id: 'slot', path: 'effect.vst3', pluginId: 'fx', format: 'vst3', bypassed: false }]
}

test('selecting the provisional track never leaves a dangling selection when undoing a take', async t => {
  const { editor, recording } = await capture(t, null, prepareAccompaniment, {
    duringPlayback: async editor => editor.selectTrack(editor.session.tracks[1].id, false),
  })
  const target = recording.targetTrackId.value
  await recording.stopRecording()
  editor.undo()
  assert.equal(editor.selectedTrack?.id, target)
  editor.undo()
  assert.equal(editor.session.tracks.length, 1)
  assert.equal(editor.selectedTrack?.id, 'track')
  assert.equal(editor.selectedClipId, null)
  editor.redo()
  assert.equal(editor.selectedTrack?.id, target)
  editor.redo()
  assert.equal(editor.selectedTrack.clips.length, 1)
})

test('only editing a provisional track cannot clear redo when recording fails to start', async t => {
  const { editor } = await capture(t, 'input-ended', editor => {
    prepareAccompaniment(editor)
    editor.selectTrack('track', false)
    editor.toggleTrackFlag('track', 'muted')
    editor.undo()
  }, {
    feedFirst: false,
    duringPlayback: async editor => {
      const temp = editor.session.tracks[1]
      editor.selectTrack(temp.id, false)
      editor.toggleTrackFlag(temp.id, 'solo')
      editor.renameTrack(temp.id, 'Take')
    },
  })
  assert.equal(editor.selectedTrack?.id, 'track')
  assert.equal(editor.canUndo, false)
  assert.equal(editor.canRedo, true)
  editor.redo()
  assert.equal(editor.selectedTrack.muted, true)
  assert.equal(editor.session.tracks.length, 1)
})

test('mix edits made while a provisional track is selected restore the previous clip', async t => {
  const { editor } = await capture(t, 'playback', editor => {
    prepareAccompaniment(editor)
    editor.session.sources.push({ id: 'source', path: 'mix.wav', role: 'stem', duration: 4, sampleRate: 48000, channels: 2 })
    editor.session.tracks[0].sourceId = 'source'
    editor.session.tracks[0].clips = ['one', 'two'].map((id, index) => ({
      id, assetId: 'source', offset: index * 2, start: index * 2, duration: 2,
    }))
    editor.selectClip('track', 'two')
  }, {
    feedFirst: false,
    duringPlayback: async editor => {
      editor.selectTrack(editor.session.tracks[1].id, false)
      editor.toggleTrackFlag('track', 'muted')
    },
  })
  assert.equal(editor.selectedClipId, 'two')
  editor.undo()
  assert.equal(editor.selectedTrackId, 'track')
  assert.equal(editor.selectedClipId, 'two')
  assert.equal(editor.session.tracks[0].muted, false)
})

for (const [field, setter, initial] of [['volume', 'setTrackVolume', 1], ['pan', 'setTrackPan', 0]]) {
  test(`dragging the provisional track's ${field} across startup restores its pre-drag value`, async t => {
    const { editor, recording } = await capture(t, null, prepareAccompaniment, {
      feedFirst: false,
      duringPlayback: async editor => {
        const temp = editor.session.tracks[1]
        editor.selectTrack(temp.id, false)
        editor.beginInteraction()
        editor[setter](temp.id, 0.45)
      },
    })
    editor[setter](recording.targetTrackId.value, 0.6)
    editor.commitInteraction()
    await recording.cancelRecording()
    editor.undo()
    assert.equal(editor.selectedTrack[field], initial)
    editor.undo()
    assert.equal(editor.selectedTrackId, 'track')
    editor.redo()
    assert.equal(editor.selectedTrack[field], initial)
    editor.redo()
    assert.equal(editor.selectedTrack[field], 0.6)
  })
}

for (const save of [false, true]) {
  test(`volume drag across recording start stays separate from track creation (${save ? 'save' : 'discard'})`, async t => {
    const { editor, recording } = await capture(t, null, prepareAccompaniment, {
      duringPlayback: async editor => {
        editor.beginInteraction()
        editor.setMasterVolume(0.45)
      },
    })
    const target = recording.targetTrackId.value
    editor.setMasterVolume(0.6)
    editor.commitInteraction()
    if (save) {
      await recording.stopRecording()
      editor.undo()
    } else await recording.cancelRecording()
    assert.equal(editor.session.masterVolume, 0.6)
    editor.undo()
    assert.equal(editor.session.masterVolume, 1)
    assert.equal(editor.selectedTrack?.id, target)
    assert.equal(editor.session.tracks.length, 2)
    editor.undo()
    assert.equal(editor.session.tracks.length, 1)
    assert.equal(editor.session.masterVolume, 1)
    assert.equal(editor.selectedTrack?.id, 'track')
    assert.equal(editor.canUndo, false)
    editor.redo()
    assert.equal(editor.session.tracks.length, 2)
    assert.equal(editor.session.masterVolume, 1)
    editor.redo()
    assert.equal(editor.session.masterVolume, 0.6)
    if (save) editor.redo()
    assert.equal(editor.session.tracks[1].clips.length, save ? 1 : 0)
    assert.equal(editor.canRedo, false)
  })
}

for (const failure of ['input-ended', 'playback']) {
  for (const existing of [false, true]) {
    test(`failed recording preparation (${failure}) preserves ${existing ? 'an existing recording' : 'the original non-recording'} track and history`, async t => {
      const { editor, recording, projects, calls } = await capture(t, failure, editor => {
        if (!existing) editor.session.tracks[0].role = 'stem'
        editor.session.pluginChain = [{ id: 'slot', path: 'effect.vst3', pluginId: 'fx', format: 'vst3', bypassed: false }]
      }, { feedFirst: false })
      assert.equal(recording.state.value, 'idle')
      assert.equal(recording.targetTrackId.value, null)
      assert.equal(calls.filter(cmd => cmd === 'cancel_editor_recording').length, 1)
      await editor.flushSave()
      assert.deepEqual(projects.at(-1).tracks.map(track => track.id), ['track'])
      assert.equal(editor.selectedTrackId, 'track')
      assert.equal(editor.canUndo, false)
    })
  }
}

for (const failure of ['input-ended', null]) {
  test(`mix edits during ${failure ? 'failed' : 'successful'} preparation keep their own undo step`, async t => {
    const { editor, recording, projects } = await capture(t, failure, editor => {
      Object.assign(editor.session.tracks[0], { role: 'stem', muted: false })
      editor.session.pluginChain = [{ id: 'slot', path: 'effect.vst3', pluginId: 'fx', format: 'vst3', bypassed: false }]
    }, { feedFirst: false, duringPlayback: async editor => {
      editor.toggleTrackFlag('track', 'muted')
      await editor.flushSave()
    } })
    assert.equal(projects[0].tracks.length, 1)
    assert.equal(projects[0].tracks[0].muted, true)
    if (!failure) {
      await recording.cancelRecording()
      editor.undo()
    }
    assert.equal(editor.session.tracks.length, 1)
    assert.equal(editor.session.tracks[0].muted, true)
    editor.undo()
    assert.equal(editor.session.tracks[0].muted, false)
    assert.equal(editor.session.tracks.length, 1)
    assert.equal(editor.canUndo, false)
  })
}

test('a new recording track is committed once when preparation succeeds', async t => {
  const { editor, recording } = await capture(t, null, editor => {
    editor.session.tracks[0].role = 'stem'
    editor.session.pluginChain = [{ id: 'slot', path: 'effect.vst3', pluginId: 'fx', format: 'vst3', bypassed: false }]
  })
  assert.equal(editor.session.tracks.length, 2)
  assert.equal(editor.selectedTrackId, recording.targetTrackId.value)
  const result = await recording.stopRecording()
  assert.equal(result.partial, false)
  assert.equal(editor.session.tracks[1].clips.length, 1)
  editor.undo()
  assert.equal(editor.session.tracks[1].clips.length, 0)
  editor.undo()
  assert.deepEqual(editor.session.tracks.map(track => track.id), ['track'])
})

for (const native of [false, true]) {
  test(`ending the active input flushes the last partial chunk once with ${native ? 'native' : 'web'} playback`, async t => {
    const { recording, calls, projects, inputs, interruptions, feed } = await capture(t, null, editor => {
      if (native) editor.session.pluginChain = [{ id: 'slot', path: 'effect.vst3', pluginId: 'fx', format: 'vst3', bypassed: false }]
    })
    for (let i = 0; i < 4; i++) feed()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(calls.filter(call => call === 'append_editor_recording_chunk').length, 1)
    inputs[0].disconnect()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(recording.state.value, 'idle')
    assert.equal(calls.filter(call => call === 'append_editor_recording_chunk').length, 2)
    assert.equal(calls.filter(call => call === 'attach').length, 1)
    assert.equal(projects.at(-1).tracks[0].clips.length, 1)
    assert.equal(interruptions.length, 1)
    assert.equal(interruptions[0].result.path, 'take.wav')
    assert.equal(interruptions[0].detail, null)
    assert.ok(await recording.startRecording())
    inputs[0].disconnect()
    assert.equal(recording.state.value, 'recording')
    await recording.cancelRecording()
    assert.equal(interruptions.length, 1)
  })
}

test('loss of input preserves a failed save for retry', async t => {
  const { recording, calls, inputs, interruptions, recover } = await capture(t, 'finish')
  inputs[0].disconnect()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(recording.state.value, 'unsaved')
  assert.equal(interruptions[0].result, null)
  assert.match(interruptions[0].detail, /Disk full/)
  assert.ok(!calls.includes('cancel_editor_recording'))
  recover()
  await recording.stopRecording()
  assert.equal(calls.filter(call => call === 'attach').length, 1)
})

test('loss of input before the first audio frame reports the empty take without publishing a WAV', async t => {
  const { recording, calls, inputs, captureErrors } = await capture(t, null, undefined, { feedFirst: false })
  inputs[0].disconnect()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(recording.state.value, 'idle')
  assert.equal(captureErrors.length, 1)
  assert.ok(!calls.includes('finish_editor_recording'))
  assert.equal(calls.filter(call => call === 'cancel_editor_recording').length, 1)
})

test('removing the only reference cannot delete the recording target, even from a pending confirmation', async t => {
  let assets, source, confirm, busy = false
  const { editor, recording, projects, recover } = await capture(t, 'finish', editor => {
    source = { id: 'ref', role: 'reference', path: 'ref.wav', name: 'Ref', duration: 3, sampleRate: 48000, channels: 1, peaks: [0.2] }
    editor.session.sources.push(source)
    editor.addTrackFromSourceId(source.id)
    const origin = editor.session.tracks.find(track => track.id !== 'track')
    editor.dropClip({ fromTrackId: origin.id, toTrackId: 'track', clipId: origin.clips[0].id, copy: false, start: 0 })
    assets = useEditorAssets({
      editor, session: ref(editor.session), task: {}, message: { success() {} }, t: key => key,
      dialog: { warning(options) { confirm = options.onPositiveClick } },
      canRemoveSource: () => !busy, clearAssetPointerDrag() {},
    })
    assets.removeSource(source)
    busy = true
  })
  assert.equal(recording.targetTrackId.value, 'track')
  assert.equal(editor.session.tracks.find(track => track.id === 'track').clips[0].assetId, 'ref')
  confirm()
  assert.ok(editor.sourceMap.has('ref'))
  confirm = undefined
  assets.removeSource(source)
  assert.equal(confirm, undefined)
  await recording.stopRecording()
  assert.equal(recording.state.value, 'unsaved')
  assets.removeSource(source)
  assert.equal(confirm, undefined)
  recover()
  await runWindowCloseGuards()
  assert.equal(projects.at(-1).sources.filter(item => item.role === 'recording').length, 1)
  busy = false
  assets.removeSource(source)
  confirm()
  assert.equal(editor.sourceMap.has('ref'), false)
  assert.ok(editor.session.tracks.some(track => track.id === 'track'))
})

for (const [stage, command] of [['finish', 'cancel_editor_recording'], ['attach', 'discard_editor_recording']]) {
  test(`an explicit discard waiting for a failed stop deletes once via ${command}`, async t => {
    const { recording, calls } = await capture(t, stage)
    const stop = recording.stopRecording()
    const discard = recording.cancelRecording()
    assert.equal(await stop, null)
    assert.equal(await discard, true)
    assert.equal(recording.state.value, 'idle')
    assert.equal(calls.filter(call => call === command).length, 1)
  })

  test(`closing during ${command} reports a deletion failure without retrying it`, async t => {
    const { recording } = await capture(t, stage)
    await recording.stopRecording()
    const invoke = window.__TAURI_INTERNALS__.invoke
    const started = Promise.withResolvers()
    const blocked = Promise.withResolvers()
    let attempts = 0
    window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
      if (cmd !== command) return invoke(cmd, args)
      attempts++
      started.resolve()
      return blocked.promise
    }
    const discard = assert.rejects(recording.cancelRecording(), /File locked/)
    await started.promise
    let operation
    const closing = runWindowCloseGuards(async error => {
      operation = error.operation
      return 'discard'
    })
    blocked.reject(Error('File locked'))
    await Promise.all([discard, closing])
    assert.equal(operation, 'delete-recording')
    assert.equal(attempts, 1)
    assert.equal(recording.state.value, 'idle')
  })

  test(`a failed ${command} can be retried without saving the discarded audio`, async t => {
    const { recording, calls } = await capture(t, stage)
    await recording.stopRecording()
    const invoke = window.__TAURI_INTERNALS__.invoke
    let blocked = true
    window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
      if (cmd === command && blocked) throw Error('Access denied')
      return invoke(cmd, args)
    }
    await assert.rejects(recording.cancelRecording(), /Access denied/)
    assert.equal(recording.state.value, 'discard-failed')
    assert.equal(recording.preview.value, null)
    assert.match(recording.error.value, /Access denied/)
    assert.equal(await recording.startRecording(), false)
    blocked = false
    await recording.cancelRecording()
    assert.equal(recording.state.value, 'idle')
    assert.equal(recording.error.value, null)
    assert.equal(calls.at(-1), command)
    assert.equal(calls.filter(call => call === 'finish_editor_recording').length, 1)
  })
}

test('a stop that already saved the take cannot be reported as discarded', async t => {
  const { recording, calls, projects } = await capture(t, null)
  const stop = recording.stopRecording()
  const discard = recording.cancelRecording()
  assert.ok(await stop)
  assert.equal(await discard, false)
  assert.equal(projects.at(-1).sources.length, 1)
  assert.ok(!calls.some(call => /^(cancel|discard)_editor_recording$/.test(call)))
})

test('failed discard during close stops the close guard and retains the cleanup request', async t => {
  const { recording, calls } = await capture(t, 'finish')
  const invoke = window.__TAURI_INTERNALS__.invoke
  window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
    if (cmd === 'cancel_editor_recording') throw Error('File locked')
    return invoke(cmd, args)
  }
  await assert.rejects(runWindowCloseGuards(async () => 'discard'), /File locked/)
  assert.equal(recording.state.value, 'discard-failed')
  window.__TAURI_INTERNALS__.invoke = invoke
  await runWindowCloseGuards()
  assert.equal(recording.state.value, 'idle')
  assert.equal(calls.at(-1), 'cancel_editor_recording')
  assert.equal(calls.filter(call => call === 'finish_editor_recording').length, 1)
})

test('retry from the recording cleanup prompt deletes once without saving the discarded take', async t => {
  const { recording, calls, projects } = await capture(t, 'attach')
  await recording.stopRecording()
  const invoke = window.__TAURI_INTERNALS__.invoke
  let locked = true
  window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
    if (cmd === 'discard_editor_recording' && locked) throw Error('File locked')
    return invoke(cmd, args)
  }
  await assert.rejects(recording.cancelRecording(), /File locked/)
  await runWindowCloseGuards(async error => {
    assert.equal(error.operation, 'delete-recording')
    locked = false
    return 'retry'
  })
  assert.equal(calls.filter(command => command === 'discard_editor_recording').length, 1)
  assert.equal(calls.filter(command => command === 'finish_editor_recording').length, 1)
  assert.equal(projects.at(-1).sources.length, 0)
  assert.equal(recording.state.value, 'idle')
})

test('a persistent cleanup error only releases the editor after acknowledging the retained file', async t => {
  const { recording, calls, projects } = await capture(t, 'finish')
  await recording.stopRecording()
  const invoke = window.__TAURI_INTERNALS__.invoke
  window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
    if (cmd === 'cancel_editor_recording') throw Error('File locked')
    return invoke(cmd, args)
  }
  await assert.rejects(recording.cancelRecording(), /File locked/)
  await assert.rejects(runWindowCloseGuards(async () => 'cancel'), /File locked/)
  assert.equal(recording.state.value, 'discard-failed')
  let confirmations = 0
  await runWindowCloseGuards(async error => {
    assert.match(error.message, /File locked/)
    assert.equal(error.operation, 'delete-recording')
    confirmations++
    return 'discard'
  })
  assert.equal(confirmations, 1)
  assert.equal(recording.state.value, 'idle')
  assert.ok(projects.length > 0)
  assert.equal(projects.at(-1).sources.length, 0)
  assert.ok(!calls.includes('attach'))
})

test('a failed WAV write releases the microphone and retains the take for retry', async t => {
  const { recording, calls, projects, recover } = await capture(t, 'finish')
  assert.equal(recording.preview.value.trackId, 'track')
  assert.equal(await recording.stopRecording(), null)
  assert.equal(recording.state.value, 'unsaved')
  assert.equal(recording.preview.value, null)
  assert.equal(await recording.startRecording(), false)
  assert.deepEqual(calls, ['begin_editor_recording', 'release', 'append_editor_recording_chunk', 'finish_editor_recording'])
  recover()
  assert.equal((await recording.stopRecording()).path, 'take.wav')
  assert.deepEqual(calls.slice(4), ['finish_editor_recording', 'attach'])
  assert.equal(projects.at(-1).sources[0].path, 'take.wav')
  assert.equal(recording.state.value, 'idle')
  assert.equal(recording.error.value, null)
})

test('closing with an unsaved recording allows cancelling close and retrying', async t => {
  const { recording, calls, recover } = await capture(t, 'finish')
  await assert.rejects(runWindowCloseGuards(async () => 'cancel'), /Disk full/)
  assert.equal(recording.state.value, 'unsaved')
  assert.ok(!calls.includes('cancel_editor_recording'))
  recover()
  await runWindowCloseGuards()
  assert.equal(recording.state.value, 'idle')
  assert.equal(calls.filter(call => call === 'attach').length, 1)
})

test('only explicitly discarding the failed take requests PCM cleanup', async t => {
  const { calls, recording } = await capture(t, 'finish')
  let prompts = 0
  await runWindowCloseGuards(async () => {
    prompts++
    assert.ok(!calls.includes('cancel_editor_recording'))
    return 'discard'
  })
  assert.equal(prompts, 1)
  assert.equal(recording.state.value, 'idle')
  assert.equal(calls.filter(call => call === 'cancel_editor_recording').length, 1)
})

test('retrying from the close dialog saves a single clip without replaying PCM', async t => {
  const { calls, recording, projects, recover } = await capture(t, 'finish')
  await runWindowCloseGuards(async error => {
    assert.match(error.message, /Disk full/)
    recover()
    return 'retry'
  })
  assert.equal(recording.state.value, 'idle')
  assert.deepEqual(calls, [
    'begin_editor_recording', 'release', 'append_editor_recording_chunk',
    'finish_editor_recording', 'finish_editor_recording', 'attach',
  ])
  assert.equal(projects.at(-1).tracks[0].clips.length, 1)
  assert.equal(projects.at(-1).sources.length, 1)
})

test('automatic stop on the first failed chunk reports the error once without offering a retry', async t => {
  const { recording, calls, feed, captureErrors } = await capture(t, 'first-append')
  for (let i = 0; i < 3; i++) feed()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(recording.state.value, 'idle')
  assert.deepEqual(captureErrors, ['Write interrupted'])
  assert.deepEqual(calls, ['begin_editor_recording', 'append_editor_recording_chunk', 'release', 'cancel_editor_recording'])
})

test('an explicit stop leaves reporting of its first write error to the caller', async t => {
  const { recording, captureErrors } = await capture(t, 'first-append')
  assert.equal(await recording.stopRecording(), null)
  assert.match(recording.error.value, /Write interrupted/)
  assert.deepEqual(captureErrors, [])
})

for (const decision of ['cancel', 'discard']) {
  test(`a first write failure during close requires acknowledgement (${decision})`, async t => {
    const { recording, calls, captureErrors, projects } = await capture(t, 'first-append')
    let prompts = 0
    const closing = runWindowCloseGuards(async error => {
      prompts++
      assert.equal(error.operation, 'empty-recording')
      assert.match(error.message, /Write interrupted/)
      assert.equal(error.discardAndRelease, undefined)
      return decision
    })
    if (decision === 'cancel') {
      await assert.rejects(closing, /Write interrupted/)
      await runWindowCloseGuards()
    } else await closing
    assert.equal(prompts, 1)
    assert.deepEqual(captureErrors, [])
    assert.equal(recording.state.value, 'idle')
    assert.equal(calls.filter(call => call === 'cancel_editor_recording').length, 1)
    assert.ok(!calls.includes('finish_editor_recording'))
    assert.equal(projects.at(-1).sources.length, 0)
  })
}

test('closing joins the first failed write already being stopped, without prompting on the next close', async t => {
  const { recording } = await capture(t, 'first-append')
  const stopping = recording.stopRecording()
  const closing = runWindowCloseGuards(async error => {
    assert.equal(error.operation, 'empty-recording')
    return 'cancel'
  })
  await assert.rejects(closing, /Write interrupted/)
  assert.equal(await stopping, null)
  await runWindowCloseGuards()
})

for (const duringClose of [false, true]) {
  test(`a partial recording requires explicit confirmation ${duringClose ? 'during close' : 'after capture stops'}`, async t => {
    const { calls, recording, feed, recover, projects } = await capture(t, 'append')
    for (let i = 0; i < (duringClose ? 4 : 7); i++) feed()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(recording.state.value, duringClose ? 'recording' : 'unsaved')
    const decisions = []
    await assert.rejects(runWindowCloseGuards(async error => {
      decisions.push(error.operation)
      return 'cancel'
    }), /Write interrupted/)
    assert.deepEqual(decisions, ['partial-recording'])
    assert.equal(recording.state.value, 'unsaved')
    assert.equal(recording.isPartial.value, true)
    assert.ok(!calls.includes('finish_editor_recording'))
    recover()
    await runWindowCloseGuards(async error => {
      decisions.push(error.operation)
      assert.equal(decisions.length, 2)
      return 'retry'
    })
    assert.deepEqual(decisions, ['partial-recording', 'partial-recording'])
    assert.equal(recording.state.value, 'idle')
    assert.equal(recording.isPartial.value, false)
    assert.equal(projects.at(-1).tracks[0].clips.length, 1)
    assert.equal(calls.filter(call => call === 'append_editor_recording_chunk').length, 2)
    assert.equal(calls.filter(call => call === 'finish_editor_recording').length, 1)
  })
}

test('discarding a partial recording from close never publishes a WAV', async t => {
  const { recording, feed, calls } = await capture(t, 'append')
  for (let i = 0; i < 4; i++) feed()
  await runWindowCloseGuards(async error => {
    assert.equal(error.operation, 'partial-recording')
    return 'discard'
  })
  assert.equal(recording.state.value, 'idle')
  assert.ok(!calls.includes('finish_editor_recording'))
  assert.equal(calls.at(-1), 'cancel_editor_recording')
})

test('a failed later chunk allows saving the audio already written', async t => {
  const { calls, recording, feed, recover } = await capture(t, 'append')
  for (let i = 0; i < 4; i++) feed()
  await recording.stopRecording()
  assert.equal(recording.state.value, 'unsaved')
  assert.match(recording.error.value, /Write interrupted/)
  assert.ok(!calls.includes('cancel_editor_recording'))
  recover()
  const [saved] = await Promise.all([recording.stopRecording(), recording.stopRecording()])
  assert.equal(saved.partial, true)
  assert.equal(calls.filter(call => call === 'append_editor_recording_chunk').length, 2)
  assert.deepEqual(calls.slice(-2), ['finish_editor_recording', 'attach'])
  assert.equal(calls.filter(call => call === 'attach').length, 1)
})

test('retrying an attachment reuses the WAV and does not encode or delete it again', async t => {
  const { calls, recording, projects, recover } = await capture(t, 'attach')
  await recording.stopRecording()
  assert.equal(recording.state.value, 'unsaved')
  recover()
  await recording.stopRecording()
  assert.equal(calls.filter(call => call === 'finish_editor_recording').length, 1)
  assert.equal(calls.filter(call => call === 'attach').length, 2)
  assert.equal(projects.at(-1).sources.length, 1)
  assert.equal(projects.at(-1).tracks[0].clips.length, 1)
  assert.ok(!calls.includes('discard_editor_recording'))
  assert.equal(recording.state.value, 'idle')
})

test('discarding an unattached WAV clears it before starting another take', async t => {
  const { calls, recording, recover, feed } = await capture(t, 'attach')
  await recording.stopRecording()
  assert.ok(!calls.includes('discard_editor_recording'))
  await recording.cancelRecording()
  assert.equal(calls.at(-1), 'discard_editor_recording')
  assert.ok(!calls.includes('cancel_editor_recording'))
  recover()
  assert.ok(await recording.startRecording())
  feed()
  await recording.stopRecording()
  assert.deepEqual(calls.slice(-3), ['append_editor_recording_chunk', 'finish_editor_recording', 'attach'])
})

test('a project save failure lets the editor close guard save the attached clip without recording again', async t => {
  const { calls, recording, projects, recover } = await capture(t, 'save')
  assert.equal(await recording.stopRecording(), null)
  assert.match(recording.error.value, /Project save failed/)
  assert.equal(recording.state.value, 'idle')
  assert.equal(calls.at(-1), 'attach')
  assert.equal(projects.length, 0)
  await assert.rejects(runWindowCloseGuards(async () => 'cancel'), /Project save failed/)
  recover()
  await runWindowCloseGuards()
  assert.equal(projects.length, 1)
  assert.equal(projects[0].sources[0].path, 'take.wav')
  assert.equal(projects[0].tracks[0].clips[0].assetId, projects[0].sources[0].id)
  assert.equal(calls.filter(call => call === 'attach').length, 1)
  assert.ok(!calls.includes('discard_editor_recording'))
})

test('a normal close saves one take and an explicit cancellation never encodes it', async t => {
  const { calls, recording, projects } = await capture(t)
  await runWindowCloseGuards()
  assert.equal(projects.at(-1).tracks[0].clips.length, 1)
  assert.ok(await recording.startRecording())
  await recording.cancelRecording()
  assert.equal(calls.at(-1), 'cancel_editor_recording')
  assert.equal(calls.filter(call => call === 'finish_editor_recording').length, 1)
})
