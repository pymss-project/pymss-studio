import { computed, onBeforeUnmount, ref, watch } from 'vue'
import i18n from '@/i18n'
import type { useEditorStore } from '../stores/editor'
import { useEditorPlaybackStore } from '../stores/editorPlayback'
import { hasEditorPlugins, pluginProjectSignature } from '../utils/editorPlugins'
import { correctTransportAnchor, extrapolateTransportPosition, type TransportAnchor } from '../utils/editorTime'
import { ensurePluginSession, preloadPluginSession, PluginHostDialogPendingError, pluginHostCapabilities, pluginHostRequest, type PluginHostStatus } from '../utils/pluginHost'

// Level meters need a steady report while audio plays; a paused host is only observed.
const PLAYING_POLL_MS = 33
const PAUSED_POLL_MS = 100

// A closing editor may still be releasing its plugins when the next one opens.
let releaseTask: Promise<void> | null = null

type PlaybackHandoff = {
  isCurrent: () => boolean
  takePosition: () => number
}

export function useEditorNativePlayback(
  editor: ReturnType<typeof useEditorStore>,
  followPlayhead: () => void,
  playbackRate = () => 1,
  preferNativeTempo = () => false,
) {
  const playback = useEditorPlaybackStore()
  // The native graph can finish the current playback after its last plugin is removed.
  const playingProjectId = ref<string | null>(null)
  const hasPlugins = computed(() => hasEditorPlugins(editor.session))
  const required = computed(() => hasPlugins.value || preferNativeTempo()
    || (playingProjectId.value !== null && playingProjectId.value === editor.session?.id
      && (playback.intent === 'play' || playback.status === 'pausing')))
  const pendingLoads = ref(0)
  const pendingPreloads = ref(0)
  const preloadingPlugins = computed(() => pendingPreloads.value > 0)
  const loadingPlugins = computed(() => hasPlugins.value && pendingLoads.value > 0)
  let activeProjectId: string | null = null
  let failedProjectId: string | null = null
  let generation = 0
  let mixGeneration = 0
  let disposed = false
  let polling = false
  let pollingEnabled = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let anchor: TransportAnchor | null = null
  let frame: number | null = null
  let scrubbing = false

  function clearPoll() {
    if (timer) clearTimeout(timer)
    timer = null
  }

  function stopPoll() {
    pollingEnabled = false
    clearPoll()
    stopFrame()
  }

  function stopFrame() {
    anchor = null
    if (frame !== null) cancelAnimationFrame(frame)
    frame = null
  }

  function advanceFrame() {
    frame = null
    if (!anchor || disposed || playback.intent !== 'play' || playback.status !== 'playing') return
    playback.setCurrentTime(extrapolateTransportPosition(anchor, performance.now(), playback.loop))
    followPlayhead()
    frame = requestAnimationFrame(advanceFrame)
  }

  async function retryAfterDialog<T>(current: () => boolean, operation: () => Promise<T>) {
    while (current()) {
      try { return await operation() }
      catch (cause) {
        if (!(cause instanceof PluginHostDialogPendingError)) throw cause
        if (current()) await new Promise<void>(resolve => setTimeout(resolve, 200))
      }
    }
  }

  function fail(id: number, cause: unknown) {
    if (cause instanceof PluginHostDialogPendingError) {
      if (!disposed && playback.requestId === id && activeProjectId) {
        pollingEnabled = true
        schedulePoll()
      } else if (!disposed && playback.requestId === id) playback.finishPause(id)
      return
    }
    stopPoll()
    if (!disposed && playback.requestId === id) failedProjectId = editor.session?.id || null
    playback.fail(id, cause instanceof Error ? cause.message : String(cause))
  }

  function recordingOwnsPosition(projectId: string) {
    return playback.recordingProjectId === projectId
  }

  async function syncMonitor(projectId: string, current: () => boolean) {
    if (!current()) return false
    const capabilities = await pluginHostCapabilities()
    if (!current()) return false
    const suppressedTrackIds = [...playback.suppressedTrackIds]
    if (capabilities.recording !== true) {
      if (suppressedTrackIds.length) throw new Error(String(i18n.global.t('editor.plugins.recordingBlocked')))
      return true
    }
    await pluginHostRequest({ op: 'monitor', projectId, suppressedTrackIds })
    return current()
  }

  function releaseSession(project: NonNullable<typeof editor.session>, pauseFirst = false) {
    const previous = releaseTask
    const task = (async () => {
      await previous
      if (pauseFirst) await pluginHostRequest({ op: 'pause', projectId: project.id }).catch(() => undefined)
      await editor.releasePluginSession(project).catch(() => undefined)
    })()
    releaseTask = task
    void task.then(() => { if (releaseTask === task) releaseTask = null })
  }

  async function ensureSession(project: NonNullable<typeof editor.session>, current: () => boolean) {
    pendingLoads.value += 1
    try {
      await releaseTask
      if (current()) await ensurePluginSession(project)
    } finally { pendingLoads.value -= 1 }
  }

  async function preloadSession() {
    const project = editor.session
    if (!project || !hasPlugins.value) return
    pendingPreloads.value += 1
    try {
      await releaseTask
      if (!disposed && editor.session === project) await preloadPluginSession(project)
    } catch { /* Playback loads the plugins again and reports the failure. */ }
    finally { pendingPreloads.value -= 1 }
  }

  async function ensureLatestProject(project: NonNullable<typeof editor.session>, current: () => boolean) {
    const canRetry = (signature: string) => current()
      && required.value && signature !== pluginProjectSignature(project)
    let signature: string
    do {
      signature = pluginProjectSignature(project)
      try { await ensureSession(project, current) }
      catch (cause) {
        if (!canRetry(signature)) throw cause
      }
      // The first load can still be in flight when the chain is edited again.
    } while (canRetry(signature))
    return signature
  }

  function applyStatus(result: PluginHostStatus, id: number, projectId: string, serial: number, preservePosition = false) {
    if (disposed || generation !== serial || playback.requestId !== id || editor.session?.id !== projectId) return
    if (result.projectId && result.projectId !== projectId) return
    if (result.error) { fail(id, new Error(result.error)); return }
    failedProjectId = null
    playback.clearError()
    const recording = recordingOwnsPosition(projectId)
    playback.setMasterLevel(result.masterLevel || [0, 0])
    playback.setTrackLevels(result.levels || {})
    const master = result.masterLevel || [0, 0]
    playback.setLevel((master[0] + master[1]) / 2)
    if (result.playing || (recording && playback.intent === 'play')) playback.finishPlay(id)
    else playback.finishPause(id)
    // The host reports from its UI thread, which a plugin window can block while it is dragged.
    // The playhead follows elapsed time between reports, and each report corrects it.
    if (result.playing && !recording && !preservePosition && playback.status === 'playing') {
      const now = performance.now()
      anchor = correctTransportAnchor(anchor,
        { position: result.position, duration: result.duration, at: now, rate: result.playbackRate ?? 1 }, playback.loop)
      playback.setCurrentTime(anchor.position)
      if (frame === null && typeof requestAnimationFrame === 'function') frame = requestAnimationFrame(advanceFrame)
    } else {
      stopFrame()
      if (!recording && !preservePosition) playback.setCurrentTime(result.position)
    }
    followPlayhead()
  }

  function schedulePoll() {
    clearPoll()
    if (disposed || !activeProjectId || !pollingEnabled) return
    timer = setTimeout(async () => {
      if (polling || !activeProjectId || disposed) return
      polling = true
      const projectId = activeProjectId
      const serial = generation
      const id = playback.requestId
      const mix = mixGeneration
      try {
        const result = await pluginHostRequest<PluginHostStatus>({ op: 'status', projectId })
        if (mix === mixGeneration && failedProjectId !== projectId) applyStatus(result, id, projectId, serial)
      } catch (cause) {
        if (serial === generation && projectId === activeProjectId && mix === mixGeneration && failedProjectId !== projectId) fail(id, cause)
      } finally {
        polling = false
        if (pollingEnabled && playback.status !== 'error') schedulePoll()
      }
    }, playback.status === 'playing' ? PLAYING_POLL_MS : PAUSED_POLL_MS)
  }

  async function play(position = playback.currentTime, handoff?: PlaybackHandoff) {
    scrubbing = false
    const project = editor.session
    if (!project || disposed) return false
    const serial = ++generation
    stopPoll()
    const begin = () => {
      playingProjectId.value = project.id
      return playback.beginRequest('play', 'starting')
    }
    let id = handoff ? undefined : begin()
    const current = () => !disposed && serial === generation && editor.session === project
      && (id !== undefined || !handoff || handoff.isCurrent())
    try {
      let preparedSignature: string | undefined
      do {
        preparedSignature = await retryAfterDialog(current, () => ensureLatestProject(project, current))
        if (!current()) return false
        // A direct play request can be paused as soon as the graph is loaded.
        // A handoff leaves transport with Web Audio through monitor setup.
        if (!handoff) activeProjectId = project.id
        if (!await retryAfterDialog(current, () => syncMonitor(project.id, current)) || !current()) return false
      } while (handoff && preparedSignature !== pluginProjectSignature(project))
      if (handoff) position = handoff.takePosition()
      activeProjectId = project.id
      id ??= begin()
      const result = await retryAfterDialog(current, () => pluginHostRequest<PluginHostStatus>({
        op: 'play', projectId: project.id, position,
        playbackRate: recordingOwnsPosition(project.id) ? 1 : playbackRate(),
        loop: recordingOwnsPosition(project.id) ? false : playback.loop,
      }))
      if (!result || !current()) return false
      applyStatus(result, id, project.id, serial)
      pollingEnabled = playback.status !== 'error'
      schedulePoll()
      return playback.status === 'playing'
    } catch (cause) {
      if (!current()) return false
      if (id === undefined) throw cause
      fail(id, cause)
      return false
    }
  }

  async function pause(reset = false) {
    scrubbing = false
    const preservePosition = playback.recordingProjectId !== null
      && playback.recordingProjectId === (activeProjectId || editor.session?.id)
    if (disposed) {
      const id = playback.beginRequest('pause', 'paused')
      if (reset && !preservePosition) playback.setCurrentTime(0)
      playback.finishPause(id)
      return true
    }
    const projectId = activeProjectId
    const serial = ++generation
    const id = playback.beginRequest('pause', 'pausing')
    stopPoll()
    if (!projectId) {
      if (reset && !preservePosition) playback.setCurrentTime(0)
      playback.finishPause(id)
      return true
    }
    const project = editor.session
    const current = () => !disposed && serial === generation && editor.session === project
    try {
      let result = await retryAfterDialog(current, () => pluginHostRequest<PluginHostStatus>({ op: 'pause', projectId }))
      if (reset && result && current()) result = await retryAfterDialog(current, () => pluginHostRequest<PluginHostStatus>({ op: 'seek', projectId, position: 0 }))
      if (!result || !current()) return false
      if (!required.value && editor.session?.id === projectId) {
        const paused = playback.finishPause(id)
        if (paused) playback.clearError()
        return paused
      }
      applyStatus(result, id, projectId, serial, preservePosition)
      if (current() && !preservePosition) {
        pollingEnabled = playback.status !== 'error'
        schedulePoll()
      }
      return playback.requestId === id && playback.status === 'paused'
    } catch (cause) {
      if (!current()) return false
      if (!required.value && editor.session?.id === projectId) {
        const paused = playback.finishPause(id)
        if (paused) playback.clearError()
        return paused
      }
      fail(id, cause)
      return false
    }
  }

  function beginScrub(position: number) {
    const project = editor.session
    if (!project || disposed) return
    scrubbing = true
    const serial = ++generation
    stopPoll()
    if (playback.intent === 'play') {
      playback.setLevel(0)
      playback.setMasterLevel([0, 0])
      playback.clearTrackLevels()
      if (activeProjectId === project.id) {
        const id = playback.requestId
        const current = () => !disposed && scrubbing && serial === generation && editor.session === project && playback.requestId === id
        void retryAfterDialog(current, async () => {
          const result = await pluginHostRequest<PluginHostStatus>({ op: 'pause', projectId: project.id })
          if (result.error) throw new Error(result.error)
        }).catch(cause => {
          if (!current()) return
          scrubbing = false
          fail(id, cause)
        })
      }
    }
    playback.setCurrentTime(position)
  }

  function updateScrub(position: number) {
    if (!scrubbing || disposed) return
    playback.setCurrentTime(position)
  }

  function endScrub(position: number) {
    if (!scrubbing) return
    scrubbing = false
    if (disposed) return
    if (playback.intent === 'play') {
      playback.setCurrentTime(position)
      void play(position)
      return
    }
    seek(position)
  }

  function seek(position: number) {
    scrubbing = false
    const project = editor.session
    if (!project) return
    const playing = playback.intent === 'play'
    if (playing && (playback.status === 'starting' || activeProjectId !== project.id)) {
      playback.setCurrentTime(position)
      void play(position)
      return
    }
    const pausing = playback.status === 'pausing'
    const serial = ++generation
    stopPoll()
    const id = playback.beginRequest(playing ? 'play' : 'pause', playing ? 'starting' : pausing ? 'pausing' : 'paused')
    const current = () => !disposed && serial === generation && editor.session === project
    playback.setCurrentTime(position)
    void (async () => {
      try {
        await retryAfterDialog(current, () => ensureLatestProject(project, current))
        if (!current()) return
        activeProjectId = project.id
        if (!await retryAfterDialog(current, () => syncMonitor(project.id, current)) || !current()) return
        if (pausing) {
          await retryAfterDialog(current, () => pluginHostRequest({ op: 'pause', projectId: project.id }))
          if (!current()) return
        }
        const result = await retryAfterDialog(current, () => pluginHostRequest<PluginHostStatus>({ op: 'seek', projectId: project.id, position }))
        if (!result || !current()) return
        applyStatus(result, id, project.id, serial)
        pollingEnabled = playback.status !== 'error'
        schedulePoll()
      } catch (cause) {
        if (serial === generation && !disposed) fail(id, cause)
      }
    })()
  }

  watch(() => editor.session && pluginProjectSignature(editor.session), async () => {
    const update = ++mixGeneration
    const project = editor.session
    if (!project || (project.id !== activeProjectId && project.id !== failedProjectId) || !required.value) return
    const serial = generation
    const id = playback.requestId
    const current = () => !disposed && update === mixGeneration && serial === generation && editor.session === project && playback.requestId === id
    try {
      await ensureSession(project, current)
      if (!current()) return
      const recovering = failedProjectId === project.id
      if (recovering) activeProjectId = project.id
      if (!await syncMonitor(project.id, current) || !current()) return
      if (recovering) {
        const result = await pluginHostRequest<PluginHostStatus>({ op: 'status', projectId: project.id })
        if (!current()) return
        applyStatus(result, id, project.id, serial)
        pollingEnabled = playback.status !== 'error'
        schedulePoll()
      }
    } catch (cause) {
      if (!current()) return
      if (!(cause instanceof PluginHostDialogPendingError)) {
        void pluginHostRequest({ op: 'pause', projectId: project.id }).catch(() => undefined)
      }
      fail(id, cause)
    }
  })
  watch(() => playback.suppressedTrackIds, async () => {
    const projectId = activeProjectId
    if (!projectId || editor.session?.id !== projectId || disposed) return
    const serial = generation
    const current = () => !disposed && serial === generation && activeProjectId === projectId && editor.session?.id === projectId
    try { await syncMonitor(projectId, current) }
    catch (cause) { if (current()) fail(playback.requestId, cause) }
  })
  watch(() => playback.loop, loop => {
    if (activeProjectId && playback.intent === 'play' && !recordingOwnsPosition(activeProjectId)) void play(playback.currentTime)
  })
  watch(() => editor.session, (project, oldProject) => {
    if (project?.id === oldProject?.id) return
    scrubbing = false
    generation += 1
    stopPoll()
    playingProjectId.value = null
    activeProjectId = null
    failedProjectId = null
    if (oldProject) releaseSession(oldProject)
  })
  // Opening a project can still save it, and that save would wait for the plugins.
  watch(() => editor.loading ? null : editor.session?.id, id => { if (id) void preloadSession() }, { immediate: true })
  watch([required, hasPlugins], ([needed, plugins], [wasNeeded, hadPlugins]) => {
    if (!plugins && hadPlugins && failedProjectId === editor.session?.id && playback.status === 'error') {
      playback.finishPause(playback.requestId)
      playback.clearError()
    }
    if (!needed && wasNeeded) {
      generation += 1
      stopPoll()
      playingProjectId.value = null
      activeProjectId = null
      failedProjectId = null
      const project = editor.session
      if (project) releaseSession(project)
    }
  })
  onBeforeUnmount(() => {
    disposed = true
    generation += 1
    stopPoll()
    const project = editor.session
    if (project) releaseSession(project, activeProjectId !== null)
    activeProjectId = null
  })

  return { required, loadingPlugins, preloadingPlugins, play, pause, seek, beginScrub, updateScrub, endScrub }
}
