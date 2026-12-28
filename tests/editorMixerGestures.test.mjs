import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer, transformWithEsbuild } from 'vite'
import { compileScript, parse } from 'vue/compiler-sfc'
import { createRenderer, nextTick, reactive } from 'vue'
import { createI18n } from 'vue-i18n'

// Exercise the mixer's actual pointer handlers with a controlled viewport and clock.
const vite = await createServer({
  configFile: false,
  server: { middlewareMode: true, watch: null, hmr: false, preTransformRequests: false },
  appType: 'custom',
  optimizeDeps: { noDiscovery: true },
  resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
  plugins: [{
    name: 'mixer-setup',
    async transform(source, id) {
      if (!id.endsWith('.vue')) return
      if (!id.endsWith('/EditorMixer.vue')) return 'export default {}'
      const script = compileScript(parse(source, { filename: id }).descriptor, { id: 'mixer' })
      return transformWithEsbuild(script.content, id, { loader: 'ts' })
    },
  }],
})
after(() => vite.close())
const { default: Mixer } = await vite.ssrLoadModule('/src/features/editor/components/EditorMixer.vue')
const renderer = createRenderer({
  patchProp() {}, insert() {}, remove() {}, setText() {}, setElementText() {},
  createElement: () => ({}), createText: () => ({}), createComment: () => ({}),
  parentNode: () => null, nextSibling: () => null,
})

function setup(t) {
  globalThis.window = new EventTarget()
  let frame
  globalThis.requestAnimationFrame = fn => { frame = fn; return 1 }
  globalThis.cancelAnimationFrame = () => { frame = null }
  const clip = { id: 'moving', assetId: 'audio', start: 2, duration: 2, offset: 0 }
  const locked = { ...clip, id: 'locked', start: 6, locked: true }
  const track = { id: 'track', clips: [clip, locked] }
  const props = reactive({
    allTracksSelected: true, timelineTool: 'selection', snappingEnabled: true, headerWidth: 100,
    tracks: [track, { id: 'other', clips: [{ ...clip, start: 1, id: 'second' }] }],
    pixelsPerSecond: 100, duration: 8, currentTime: 0, sourceMap: new Map(),
  })
  const events = []
  let mixer
  const app = renderer.createApp({
    setup() {
      mixer = Mixer.setup(props, { emit: (...args) => events.push(args), expose() {} })
      return () => null
    },
  })
  app.use(createI18n({ legacy: false, locale: 'en' }))
  app.mount({})
  const scroll = { clientWidth: 700, clientHeight: 300, scrollLeft: 0, getBoundingClientRect: () => ({ left: 0, top: 0 }) }
  const target = Object.assign(new EventTarget(), {
    setPointerCapture() {}, hasPointerCapture: () => true, releasePointerCapture() {},
    getBoundingClientRect: () => ({ left: 100 - scroll.scrollLeft }),
  })
  mixer.rulerTrackEl.value = target
  mixer.scrollEl.value = scroll
  const pointer = (clientX, type = 'pointerdown') => ({
    type, pointerId: 1, button: 0, currentTarget: target, clientX, clientY: 80, shiftKey: false,
    preventDefault() {}, stopPropagation() {},
  })
  const shift = down => window.dispatchEvent(Object.assign(new Event(down ? 'keydown' : 'keyup'), {
    key: 'Shift', shiftKey: down,
  }))
  t.after(() => {
    app.unmount()
    delete globalThis.window
    delete globalThis.requestAnimationFrame
    delete globalThis.cancelAnimationFrame
  })
  return { mixer, props, events, pointer, shift, track, clip, locked, scroll, tick: () => frame(performance.now() + 50) }
}

test('Shift changes the snap preview at a stationary pointer and listeners stop on release', t => {
  const { mixer, events, pointer, shift } = setup(t)
  mixer.beginRulerScrub(pointer(304))
  assert.deepEqual(events.at(-1), ['beginScrub', 2.04])
  shift(true)
  assert.deepEqual(events.at(-1), ['updateScrub', 2])
  shift(false)
  assert.deepEqual(events.at(-1), ['updateScrub', 2.04])
  mixer.finishRulerScrub(pointer(304, 'pointerup'))
  shift(true)
  assert.deepEqual(events.at(-1), ['endScrub', 2.04])
})

test('edge scrolling uses the current modifier after the last pointer movement', t => {
  const { mixer, events, pointer, shift, locked, scroll, tick } = setup(t)
  locked.start = 6.2
  mixer.beginRulerScrub(pointer(500))
  mixer.handleRulerPointerMove(pointer(690, 'pointermove'))
  shift(true)
  tick()
  assert.equal(scroll.scrollLeft, 28)
  assert.deepEqual(events.at(-1), ['updateScrub', 6.2])
  shift(false)
  assert.deepEqual(events.at(-1), ['updateScrub', 6.18])
  mixer.cancelRulerScrub()
  assert.deepEqual(events.at(-1), ['endScrub', 0])
})

test('group drag previews a single constrained delta, keeps locks fixed and commits once', async t => {
  const { mixer, events, pointer, track, clip, locked, props } = setup(t)
  mixer.beginClipPointer(pointer(340), track, clip, 'move')
  await mixer.handleClipPointerMove(pointer(640, 'pointermove'))
  assert.equal(mixer.clipStyle(clip).transform, 'translateX(400px)')
  assert.equal(mixer.clipStyle(props.tracks[1].clips[0]).transform, 'translateX(300px)')
  assert.equal(mixer.clipStyle(locked).transform, 'translateX(600px)')
  assert.equal(clip.start, 2)
  assert.equal(events.some(([name]) => name === 'selectClip'), false)
  mixer.finishClipPointer(pointer(640, 'pointerup'))
  assert.deepEqual(events.filter(([name]) => name !== 'scroll-ready'), [['moveAllTracks', 2]])
  assert.equal(mixer.groupMoveDelta.value, 0)
})

test('Escape cancels the drag without committing, and a click returns to one clip', async t => {
  const { mixer, events, pointer, track, clip } = setup(t)
  mixer.beginClipPointer(pointer(340), track, clip, 'move')
  await mixer.handleClipPointerMove(pointer(200, 'pointermove'))
  assert.equal(mixer.groupMoveDelta.value, -1)
  mixer.interceptKeydown({ key: 'Escape', preventDefault() {} })
  mixer.finishClipPointer(pointer(200, 'pointerup'))
  assert.equal(mixer.groupMoveDelta.value, 0)
  mixer.beginClipPointer(pointer(340), track, clip, 'move')
  mixer.finishClipPointer(pointer(340, 'pointerup'))
  assert.deepEqual(events.filter(([name]) => name !== 'scroll-ready'), [['selectClip', { trackId: 'track', clipId: 'moving' }]])
})

test('disabling edits during a drag discards its preview and ignores the pending release', async t => {
  const { mixer, events, pointer, track, clip, props } = setup(t)
  mixer.beginClipPointer(pointer(340), track, clip, 'move')
  await mixer.handleClipPointerMove(pointer(440, 'pointermove'))
  props.editingDisabled = true
  await nextTick()
  assert.equal(mixer.groupMoveDelta.value, 0)
  mixer.finishClipPointer(pointer(440, 'pointerup'))
  assert.equal(events.some(([name]) => name === 'moveAllTracks'), false)
})

test('select all cannot detach an active fade handle, and Escape cancels the edit once', t => {
  const { mixer, props, track, clip, pointer, events } = setup(t)
  props.allTracksSelected = false
  const press = pointer(320)
  mixer.beginFadeDrag(press, track, clip, 'fadeIn')
  const key = { key: 'a', ctrlKey: true, preventDefault() { this.defaultPrevented = true } }
  assert.equal(mixer.interceptKeydown(key), true)
  assert.equal(key.defaultPrevented, true)
  assert.equal(mixer.interceptKeydown({ key: 'Escape', preventDefault() {} }), true)
  press.currentTarget.dispatchEvent(new Event('pointerup'))
  assert.deepEqual(events.filter(([name]) => name === 'commitClipEdit'), [['commitClipEdit', true]])
  assert.equal(mixer.interceptKeydown(key), false)
})

test('a quick group move after wheel resizing records two independent edits', async t => {
  const { mixer, events, track, clip, pointer } = setup(t)
  mixer.handleTimelineWheel({ altKey: true, deltaY: -100 })
  mixer.beginClipPointer(pointer(340), track, clip, 'move')
  await mixer.handleClipPointerMove(pointer(440, 'pointermove'))
  mixer.finishClipPointer(pointer(440, 'pointerup'))
  assert.deepEqual(events.map(([name]) => name).filter(name => name !== 'scroll-ready'),
    ['beginTrackResize', 'setTrackHeights', 'commitTrackResize', 'moveAllTracks'])
})
