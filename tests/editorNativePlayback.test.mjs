import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { createPinia } from 'pinia'
import { createServer } from 'vite'
import { createRenderer, reactive } from 'vue'

const vite = await createServer({
  configFile: false,
  server: { middlewareMode: true, watch: null, hmr: false, preTransformRequests: false },
  appType: 'custom',
  optimizeDeps: { noDiscovery: true },
  resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
})
after(() => vite.close())

globalThis.window = { __TAURI_INTERNALS__: {}, matchMedia: () => ({ matches: false }), addEventListener() {}, removeEventListener() {} }
Object.defineProperty(globalThis, 'navigator', { value: { language: 'en' }, configurable: true })
const { useEditorPlayback } = await vite.ssrLoadModule('/src/features/editor/composables/useEditorPlayback.ts')
const { useEditorNativePlayback } = await vite.ssrLoadModule('/src/features/editor/composables/useEditorNativePlayback.ts')
const { useEditorPlaybackStore } = await vite.ssrLoadModule('/src/features/editor/stores/editorPlayback.ts')
const { useEditorStore } = await vite.ssrLoadModule('/src/features/editor/stores/editor.ts')
const { currentPluginSession, ensurePluginSession, unloadPendingPluginLoad, unloadPluginSession } = await vite.ssrLoadModule('/src/features/editor/utils/pluginHost.ts')

const renderer = createRenderer({
  patchProp() {}, insert() {}, remove() {}, setText() {}, setElementText() {},
  createElement: () => ({}), createText: () => ({}), createComment: () => ({}),
  parentNode: () => null, nextSibling: () => null,
})
const slot = id => ({ id, format: 'vst3', pluginId: id, name: id, path: `C:/Plugins/${id}.vst3`, bypassed: false })

async function waitFor(condition) {
  const deadline = Date.now() + 3000
  while (!condition() && Date.now() < deadline) await delay(10)
  assert.ok(condition(), 'Expected transport transition did not occur')
}

function setup(t, modalOp, deferredError, tempoOnly = false, scrollEl = null) {
  const calls = []
  const playRequests = []
  const received = []
  let playing = false
  let position = 0
  let dismissed = false
  let deferred = null
  const project = { id: 'project', sources: [], tracks: [], pluginChain: tempoOnly ? [] : [slot('first')], masterVolume: 1, masterPan: 0 }
  const execute = request => {
    received.push(request.op)
    if (request.op === 'play') { playing = true; playRequests.push(request) }
    if (request.op === 'pause') playing = false
    if (request.op === 'play' || request.op === 'seek') position = request.position
    return { projectId: project.id, sessionId: 'host', duration: 60, playing, position }
  }
  window.__TAURI_INTERNALS__.invoke = async (command, { request } = {}) => {
    if (command === 'plugin_host_capabilities') return { enabled: true, formats: ['vst3'], recording: true }
    assert.equal(command, 'plugin_host_request')
    calls.push(request.op)
    if (deferred) {
      if (!dismissed) throw 'PLUGIN_HOST_DIALOG_PENDING: plugin dialog'
      const completed = deferred
      deferred = null
      if (deferredError) throw new Error(deferredError)
      execute(completed)
    }
    if (request.op === modalOp && !dismissed) {
      deferred = request
      throw 'PLUGIN_HOST_DIALOG_PENDING: plugin dialog'
    }
    return execute(request)
  }
  const editor = reactive({
    session: project, duration: 60, pixelsPerSecond: 100, missingSourcesInUse: () => [],
    async releasePluginSession() {
      if (!await unloadPendingPluginLoad(project.id)) {
        await unloadPluginSession(project.id, { discardUnsaved: true })
      }
    },
  })
  let native
  const pinia = createPinia()
  const playback = useEditorPlaybackStore(pinia)
  const app = renderer.createApp({
    setup() {
      native = scrollEl
        ? useEditorPlayback({ editor, scrollEl })
        : useEditorNativePlayback(editor, () => {}, () => tempoOnly ? 0.75 : 1, () => tempoOnly)
      return () => null
    },
  })
  app.use(pinia).mount({})
  t.after(async () => {
    dismissed = true
    app.unmount()
    await waitFor(() => received.includes('unload'))
  })
  return { native, editor, playback, calls, received, playRequests, dismiss: () => { dismissed = true } }
}

test('capability queries retry a transient IPC failure and cache a successful response', async () => {
  const { pluginHostCapabilities } = await vite.ssrLoadModule('/src/features/editor/utils/pluginHost.ts?capability-retry')
  let calls = 0
  window.__TAURI_INTERNALS__.invoke = async command => {
    assert.equal(command, 'plugin_host_capabilities')
    if (++calls === 1) throw new Error('IPC unavailable')
    return { enabled: true, formats: ['vst3'] }
  }
  const [first, concurrent] = await Promise.all([pluginHostCapabilities(), pluginHostCapabilities()])
  assert.equal(first.enabled, false)
  assert.equal(concurrent.enabled, false)
  assert.equal(calls, 1)
  assert.equal((await pluginHostCapabilities()).enabled, true)
  assert.equal((await pluginHostCapabilities()).enabled, true)
  assert.equal(calls, 2)
})

test('a plugin-free tempo preview uses source positions and recording plays at unity', async t => {
  const { native, editor, playback, playRequests } = setup(t, null, null, true)
  assert.equal(native.required.value, true)
  assert.equal(await native.play(9), true)
  assert.equal(playRequests[0].position, 9)
  assert.equal(playRequests[0].playbackRate, 0.75)
  assert.equal(currentPluginSession().dirty, false)
  assert.equal(await native.pause(), true)
  playback.setRecordingProjectId(editor.session.id)
  playback.setLoop(true)
  assert.equal(await native.play(9), true)
  assert.equal(playRequests.at(-1).playbackRate, 1)
  assert.equal(playRequests.at(-1).loop, false)
})

test('a seek during startup preserves the play request and uses the new position', async t => {
  const { native, playback, calls, received, dismiss } = setup(t, 'monitor')
  void native.play(1)
  await waitFor(() => calls.includes('monitor'))
  native.seek(9)
  dismiss()
  await waitFor(() => playback.status === 'playing')
  assert.equal(playback.currentTime, 9)
  assert.equal(received.filter(op => op === 'play').length, 1)
})

test('a handoff keeps the current transport playing until the native graph is ready', async t => {
  const { native, editor, playback, calls, received, dismiss } = setup(t, 'monitor')
  const webRequest = playback.beginRequest('play', 'starting')
  playback.setCurrentTime(1)
  playback.finishPlay(webRequest)
  const started = native.play(1, {
    isCurrent: () => playback.requestId === webRequest,
    takePosition: () => playback.currentTime,
  })
  await waitFor(() => calls.includes('monitor'))
  assert.equal(playback.requestId, webRequest)
  assert.equal(playback.status, 'playing')
  assert.ok(!received.includes('play'))
  editor.session.pluginChain.push(slot('second'))
  playback.setCurrentTime(9)
  dismiss()
  assert.equal(await started, true)
  assert.equal(playback.currentTime, 9)
  assert.ok(received.includes('update'))
  assert.ok(received.indexOf('update') < received.indexOf('play'))
})

test('a seek during a deferred pause stays paused and applies the plugin update only once', async t => {
  const { native, editor, playback, calls, received, dismiss } = setup(t, 'update')
  assert.equal(await native.play(1), true)
  editor.session.pluginChain.push(slot('second'))
  await waitFor(() => calls.includes('update'))
  native.pause()
  await waitFor(() => calls.includes('pause'))
  native.seek(9)
  dismiss()
  await waitFor(() => playback.status === 'paused' && received.includes('seek'))
  assert.equal(playback.currentTime, 9)
  assert.ok(received.includes('pause'))
  assert.ok(received.indexOf('pause') < received.indexOf('seek'))
  assert.equal(received.filter(op => op === 'update').length, 1)
})

test('removing the last plugin after cancelling the initial play releases its deferred load', async t => {
  const { native, editor, playback, calls, received, dismiss } = setup(t, 'load')
  const play = native.play(1)
  await waitFor(() => calls.includes('load'))
  native.pause()
  editor.session.pluginChain = []
  await waitFor(() => calls.includes('unload'))
  assert.ok(!received.includes('unload'))
  dismiss()
  await waitFor(() => received.includes('unload'))
  assert.equal(await play, false)
  assert.equal(playback.status, 'paused')
  assert.ok(!received.includes('play'))
})

test('a rejected deferred load does not prevent a replacement chain from loading', async t => {
  const { editor, calls, received, dismiss } = setup(t, 'load', 'Original plugin failed')
  await assert.rejects(ensurePluginSession(editor.session), { name: 'PluginHostDialogPendingError' })
  editor.session.pluginChain = [slot('replacement')]
  dismiss()
  await ensurePluginSession(editor.session)
  assert.equal(calls.filter(op => op === 'load').length, 2)
  assert.equal(received.filter(op => op === 'load').length, 1)
})

test('a rejected deferred load is reported without reopening the same chain', async t => {
  const { editor, calls, dismiss } = setup(t, 'load', 'Original plugin failed')
  editor.session.pluginChain[0].updatedAt = 100
  await assert.rejects(ensurePluginSession(editor.session), { name: 'PluginHostDialogPendingError' })
  editor.session.masterVolume = 0.8
  dismiss()
  try {
    await assert.rejects(ensurePluginSession(editor.session), /Original plugin failed/)
    assert.equal(calls.filter(op => op === 'load').length, 1)
  } finally {
    await ensurePluginSession(editor.session)
  }
})

test('relinking an asset keeps the live project and its unsaved plugin chain', async t => {
  const editor = useEditorStore(createPinia())
  t.after(() => editor.$dispose())
  const source = {
    id: 'asset', role: 'stem', name: 'Audio', path: 'C:/Audio/missing.wav', missing: true,
    duration: 3, sampleRate: 48000, channels: 2, peaks: [0.2], channelPeaks: [[0.2], [0.2]],
  }
  const saved = {
    id: 'project', name: 'Project', masterVolume: 1, masterPan: 0,
    pluginChain: [], sources: [source], tracks: [], createdAt: 1, updatedAt: 1,
  }
  editor.session = { ...saved, pluginChain: [slot('live')] }
  const project = editor.session
  const updatedSource = { ...source, path: 'C:/Audio/relinked.wav', missing: false, originRoot: 'C:/Audio' }
  window.__TAURI_INTERNALS__.invoke = async (command, args) => {
    if (command === 'relink_editor_sources') {
      assert.equal(args.payload.matchByName, false)
      return { project: { ...saved, sources: [updatedSource] }, relinked: 1, unresolved: [] }
    }
    if (command === 'get_audio_metadata') return { ...updatedSource, name: 'Audio' }
    if (command === 'generate_waveform_peaks') return { ...updatedSource, peaksPath: '' }
    if (command === 'save_editor_project') return args.project
    throw new Error(`Unexpected command: ${command}`)
  }

  await editor.relinkSource(source.id, updatedSource.path)
  assert.equal(editor.session, project)
  assert.equal(project.sources[0].path, updatedSource.path)
  assert.equal(project.sources[0].missing, false)
  assert.deepEqual(project.pluginChain.map(plugin => plugin.id), ['live'])
  await editor.flushSave()
})

test('bulk relinking uses a search location without assigning the chosen file to the first missing source', async t => {
  const editor = useEditorStore(createPinia())
  t.after(() => editor.$dispose())
  const source = { id: 'missing', role: 'reference', path: 'old.wav', missing: true, peaks: [], channelPeaks: [] }
  const other = { ...source, id: 'second', path: 'missing.wav' }
  editor.session = { id: 'project', sources: [source, other], tracks: [], pluginChain: [] }
  let byName = true
  window.__TAURI_INTERNALS__.invoke = async (command, args) => {
    if (command === 'get_audio_metadata') return { duration: 2, channels: 1, sampleRate: 48000 }
    if (command === 'relink_editor_sources') {
      assert.deepEqual(args.payload, {
        projectId: 'project',
        sourceId: 'missing',
        pickedPath: 'other.wav',
        matchByName: byName,
        missingSourceIds: byName ? ['missing', 'second'] : ['missing'],
      })
      return { project: editor.session, relinked: 0, unresolved: editor.session.sources.map(item => item.id) }
    }
    if (command === 'save_editor_project') return args.project
    throw new Error(command)
  }
  const result = await editor.relinkMissingSources('other.wav')
  assert.deepEqual(result.unresolved, ['missing', 'second'])
  assert.equal(editor.session.sources[0].path, 'old.wav')
  editor.session.sources.pop()
  byName = false
  await editor.relinkMissingSources('other.wav')
  await editor.flushSave()
})

test('plugin loading is reported until the session is ready', async t => {
  const { native, playback } = setup(t)
  const invoke = window.__TAURI_INTERNALS__.invoke
  let release
  const gate = new Promise(resolve => { release = resolve })
  window.__TAURI_INTERNALS__.invoke = async (command, args) => {
    if (args?.request?.op === 'load') await gate
    return invoke(command, args)
  }
  assert.equal(native.loadingPlugins.value, false)
  const played = native.play(1)
  await waitFor(() => native.loadingPlugins.value)
  assert.equal(playback.status, 'starting')
  release()
  assert.equal(await played, true)
  assert.equal(native.loadingPlugins.value, false)
})

function setupPreload(t) {
  const ops = []
  let sessions = 0
  let gate = Promise.resolve()
  window.__TAURI_INTERNALS__.invoke = async (command, args) => {
    if (command === 'plugin_host_capabilities') return { enabled: true, formats: ['vst3'], recording: true }
    if (command === 'save_editor_project') { ops.push('save'); return args.project }
    assert.equal(command, 'plugin_host_request')
    const { request } = args
    ops.push(`${request.op}:${request.projectId}`)
    if (request.op === 'load') { sessions += 1; await gate }
    return { projectId: request.projectId, sessionId: `host-${sessions}`, stateRevision: 0, duration: 60,
      playing: request.op === 'play', position: request.position ?? 0, states: { first: 'captured' } }
  }
  const pinia = createPinia()
  const editor = useEditorStore(pinia)
  const open = id => ({ id, name: id, masterVolume: 1, masterPan: 0, pluginChain: [{ ...slot('first'), state: 'saved' }],
    sources: [], tracks: [], createdAt: 1, updatedAt: 1 })
  editor.session = open('one')
  const mount = (tempoOnly = false) => {
    let native
    const app = renderer.createApp({ setup() {
      native = useEditorNativePlayback(editor, () => {}, () => tempoOnly ? 1.25 : 1, () => tempoOnly)
      return () => null
    } })
    app.use(pinia).mount({})
    return { native, app }
  }
  t.after(async () => {
    await waitFor(() => !currentPluginSession())
    editor.$dispose()
  })
  return { editor, ops, open, mount, hold() { let release; gate = new Promise(resolve => { release = resolve }); return release } }
}

test('an offline replacement can be saved and relinked with a live plugin session', async t => {
  const { editor, mount } = setupPreload(t)
  const source = { id: 'audio', role: 'reference', path: 'original.wav', name: 'Audio', duration: 12, sampleRate: 48000, channels: 1 }
  editor.session.sources = [source]
  editor.session.tracks = [{ id: 'track', sourceId: source.id, volume: 1, pan: 0, muted: false, solo: false,
    clips: [{ id: 'clip', assetId: source.id, start: 0, offset: 6, duration: 2, volume: 1, muted: false }] }]
  const invoke = window.__TAURI_INTERNALS__.invoke
  let failSnapshot = false, matches = 0, saved, updated
  window.__TAURI_INTERNALS__.invoke = async (command, args) => {
    if (command === 'import_editor_assets') return { files: [{ path: source.path }], warnings: [] }
    if (command === 'get_audio_metadata') return { ...source, duration: args.payload.path === 'fixed.wav' ? 12 : 3 }
    if (command === 'generate_waveform_peaks') return { ...source, peaks: [0.5] }
    if (command === 'save_editor_project') saved = args.project
    if (command === 'relink_editor_sources') {
      matches++
      assert.equal(saved.sources[0].missing, true)
      return { project: { sources: [{ ...source, missing: false, path: 'fixed.wav' }] }, relinked: 1, unresolved: [] }
    }
    if (args?.request?.op === 'snapshot' && failSnapshot) throw Error('Snapshot failed')
    if (args?.request?.op === 'update') {
      if (args.request.project.sources[0].missing) throw Error('Offline source')
      updated = args.request.project
    }
    return invoke(command, args)
  }
  const { native, app } = mount()
  try {
    assert.equal(await native.play(0), true)
    await native.pause()
    const result = await editor.scanAssets([source.path], { addTracks: false })
    assert.equal(result.warnings.length, 1)
    assert.equal(saved.pluginChain[0].state, 'captured')
    failSnapshot = true
    await assert.rejects(editor.flushSave(), /Snapshot failed/)
    await assert.rejects(editor.relinkSource(source.id, 'fixed.wav'), /Snapshot failed/)
    assert.equal(matches, 0)
    failSnapshot = false
    await editor.relinkSource(source.id, 'fixed.wav')
    assert.equal(matches, 1)
    // Relinking starts background waveform generation. Flush its scheduled save before teardown.
    await new Promise(resolve => setImmediate(resolve))
    await editor.flushSave()
    assert.equal(updated.sources[0].path, 'fixed.wav')
    assert.equal(saved.sources[0].missing, false)
    assert.equal(saved.tracks[0].clips[0].offset, 6)
    assert.equal(saved.pluginChain[0].state, 'captured')
  } finally {
    failSnapshot = false
    app.unmount()
  }
})

for (const tempoOnly of [true, false]) {
  test(`same-path reimport updates the native ${tempoOnly ? 'tempo preview' : 'plugin session'} without persisting a revision`, async t => {
    const { editor, ops, mount } = setupPreload(t)
    const source = { id: 'asset', name: 'Audio', role: 'reference', path: 'C:/Music/song.wav',
      duration: 2, sampleRate: 48000, channels: 1, peaks: [0.1] }
    editor.session.sources = [source]
    if (tempoOnly) editor.session.pluginChain = []
    const invoke = window.__TAURI_INTERNALS__.invoke
    let saved, updated
    window.__TAURI_INTERNALS__.invoke = async (command, args) => {
      if (command === 'get_audio_metadata') return source
      if (command === 'generate_waveform_peaks') return { ...source, peaks: [0.8] }
      if (command === 'save_editor_project') saved = args.project.sources[0]
      if (args?.request?.op === 'update') updated = args.request
      const result = await invoke(command, args)
      return command === 'plugin_host_request' && updated ? { ...result, sessionId: 'rebuilt' } : result
    }
    const { native, app } = mount(tempoOnly)
    try {
      assert.equal(await native.play(0), true)
      assert.equal(await native.pause(), true)
      await editor.ensureSourceByPath(source.path)
      await editor.ensurePeaks(source.id)
      await waitFor(() => currentPluginSession()?.sessionId === 'rebuilt')
      assert.equal(updated?.project.sources[0].audioRevision, 1)
      assert.equal(ops.filter(op => op === 'load:one').length, 1)
      assert.equal(ops.filter(op => op === 'update:one').length, 1)
      assert.equal(currentPluginSession().dirty, !tempoOnly)
      await editor.flushSave()
      assert.equal('audioRevision' in saved, false)
      if (!tempoOnly) assert.equal(editor.session.pluginChain[0].state, 'captured')
    } finally {
      app.unmount()
    }
  })
}

test('opening a project loads its plugins without a notice or a save', async t => {
  const { ops, mount } = setupPreload(t)
  const { native, app } = mount()
  await waitFor(() => currentPluginSession())
  assert.equal(native.loadingPlugins.value, false)
  await delay(1100)
  app.unmount()
  await waitFor(() => !currentPluginSession())
  assert.deepEqual(ops.filter(op => op !== 'status:one'), ['load:one', 'unload:one'])
})

test('playback during a preload shows the notice, reuses the load and saves on release', async t => {
  const { editor, ops, mount, hold } = setupPreload(t)
  const release = hold()
  const { native, app } = mount()
  await waitFor(() => ops.includes('load:one'))
  const played = native.play(1)
  await waitFor(() => native.loadingPlugins.value)
  release()
  assert.equal(await played, true)
  assert.equal(ops.filter(op => op === 'load:one').length, 1)
  app.unmount()
  await waitFor(() => !currentPluginSession())
  assert.ok(ops.includes('save'))
  assert.equal(editor.session.pluginChain[0].state, 'captured')
})

test('a project opened during a preload waits for the previous release', async t => {
  const { editor, ops, open, mount, hold } = setupPreload(t)
  const release = hold()
  const { native, app } = mount()
  await waitFor(() => ops.includes('load:one'))
  editor.session = open('two')
  await delay(20)
  release()
  await waitFor(() => currentPluginSession()?.project.id === 'two')
  assert.equal(native.preloadingPlugins.value, false)
  assert.deepEqual(ops.filter(op => !op.startsWith('status')), ['load:one', 'unload:one', 'load:two'])
  app.unmount()
})

test('switching to a project without plugins during a preload ends the preload state', async t => {
  const { editor, ops, open, mount, hold } = setupPreload(t)
  const release = hold()
  const { native, app } = mount()
  await waitFor(() => ops.includes('load:one'))
  editor.session = { ...open('two'), pluginChain: [] }
  await delay(20)
  release()
  await waitFor(() => ops.includes('unload:one'))
  assert.equal(native.preloadingPlugins.value, false)
  app.unmount()
})

test('reopening a project while its preload is released keeps the new session', async t => {
  const { ops, mount, hold } = setupPreload(t)
  const release = hold()
  const first = mount()
  await waitFor(() => ops.includes('load:one'))
  assert.equal(first.native.preloadingPlugins.value, true)
  first.app.unmount()
  const second = mount()
  release()
  await waitFor(() => ops.filter(op => op === 'load:one').length === 2 && currentPluginSession())
  assert.deepEqual(ops.filter(op => !op.startsWith('status')), ['load:one', 'unload:one', 'load:one'])
  second.app.unmount()
})

test('ruler scrubbing updates playhead without IPC spam and resumes playback on release', async t => {
  const { native, playback, received, playRequests } = setup(t)
  assert.equal(await native.play(1), true)
  const initialPlayCount = playRequests.length

  native.beginScrub(4)
  assert.equal(playback.intent, 'play')
  assert.equal(playback.currentTime, 4)
  const callsAfterBegin = received.length

  native.updateScrub(8)
  native.updateScrub(12.5)
  assert.equal(playback.currentTime, 12.5)
  assert.equal(received.length, callsAfterBegin, 'Dragging the ruler must not emit host IPC on every move')

  native.endScrub(15)
  await waitFor(() => playRequests.length === initialPlayCount + 1 && playback.status === 'playing')
  assert.equal(playRequests.at(-1).position, 15)
  assert.equal(playback.currentTime, 15)

  assert.equal(await native.pause(), true)
  const seeksBefore = received.filter(op => op === 'seek').length
  native.beginScrub(3)
  native.updateScrub(6)
  native.updateScrub(9)
  assert.equal(playback.currentTime, 9)
  assert.equal(received.filter(op => op === 'seek').length, seeksBefore)
  native.endScrub(9)
  await waitFor(() => received.filter(op => op === 'seek').length === seeksBefore + 1)
  assert.equal(playback.status, 'paused')
  assert.equal(playback.currentTime, 9)
})

function mockAnimationFrames(t) {
  const frames = new Map()
  let id = 0
  globalThis.requestAnimationFrame = callback => { frames.set(++id, callback); return id }
  globalThis.cancelAnimationFrame = handle => frames.delete(handle)
  t.after(() => {
    delete globalThis.requestAnimationFrame
    delete globalThis.cancelAnimationFrame
  })
  return frames
}

test('native ruler scrubbing cancels a pending timeline page turn', async t => {
  const viewport = { scrollLeft: 0, clientWidth: 1000, scrollWidth: 6000 }
  const { native, playRequests } = setup(t, null, null, false, { value: viewport })
  const frames = mockAnimationFrames(t)
  assert.equal(await native.requestPlay(9.7), true)
  assert.equal(frames.size, 2, 'Both playhead and page turn should have scheduled a frame')
  native.beginScrub(2)
  for (const callback of [...frames.values()]) callback()
  assert.equal(viewport.scrollLeft, 0)
  native.endScrub((200 + viewport.scrollLeft) / 100)
  await waitFor(() => playRequests.length === 2)
  assert.equal(playRequests.at(-1).position, 2)
})

test('scrubbing during a plugin handoff starts native playback only at the release position', async t => {
  const { native: transport, editor, calls, playRequests, playback, dismiss } = setup(t, 'monitor', null, true, { value: null })
  mockAnimationFrames(t)
  assert.equal(await transport.requestPlay(1), true)
  editor.session.pluginChain.push(slot('first'))
  await waitFor(() => calls.includes('monitor'))
  transport.beginScrub(4)
  transport.updateScrub(7)
  dismiss()
  await delay(250)
  assert.equal(playRequests.length, 0)
  transport.updateScrub(9)
  assert.equal(playback.currentTime, 9)
  transport.endScrub(12)
  await waitFor(() => playRequests.length === 1 && playback.status === 'playing')
  assert.equal(playRequests[0].position, 12)
  assert.equal(playback.currentTime, 12)
})

async function scrubDuringPluginUpdate(t) {
  const fixture = setup(t, 'update')
  const { native, editor, calls } = fixture
  assert.equal(await native.play(1), true)
  editor.session.pluginChain.push(slot('second'))
  await waitFor(() => calls.includes('update'))
  native.beginScrub(4)
  await waitFor(() => calls.includes('pause'))
  return fixture
}

test('a held ruler scrub pauses native playback after the plugin dialog closes', async t => {
  const { native, playback, received, dismiss } = await scrubDuringPluginUpdate(t)
  native.updateScrub(7)
  dismiss()
  await waitFor(() => received.includes('pause'))
  assert.equal(playback.currentTime, 7)
  assert.equal(playback.intent, 'play')
})

test('releasing the ruler cancels a pending native scrub pause', async t => {
  const { native, received, playRequests, dismiss } = await scrubDuringPluginUpdate(t)
  native.endScrub(9)
  dismiss()
  await waitFor(() => playRequests.length === 2)
  await delay(250)
  assert.equal(playRequests.at(-1).position, 9)
  assert.ok(!received.includes('pause'))
})

test('closing the project cancels a pending native scrub pause', async t => {
  const { editor, calls, received, dismiss } = await scrubDuringPluginUpdate(t)
  editor.session = null
  dismiss()
  await waitFor(() => received.includes('unload'))
  await delay(250)
  assert.equal(calls.filter(op => op === 'pause').length, 1)
})

for (const failure of ['IPC', 'status']) {
  test(`a failed native scrub pause reports the ${failure} error`, async t => {
    const { native, playback, calls, playRequests } = setup(t)
    assert.equal(await native.play(1), true)
    const invoke = window.__TAURI_INTERNALS__.invoke
    window.__TAURI_INTERNALS__.invoke = async (command, args) => {
      if (args?.request?.op !== 'pause') return invoke(command, args)
      if (failure === 'IPC') throw new Error('Audio host unavailable')
      return { error: 'Audio host unavailable' }
    }
    native.beginScrub(4)
    await waitFor(() => playback.status === 'error')
    native.updateScrub(7)
    native.endScrub(9)
    await delay(0)
    assert.equal(playback.status, 'error')
    assert.match(playback.error, /Audio host unavailable/)
    assert.equal(playback.currentTime, 4)
    assert.ok(!calls.includes('seek'))
    assert.equal(playRequests.length, 1)
  })
}
