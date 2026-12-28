<script setup lang="ts">
import { isTutorialFrame } from '@/features/onboarding/demoContext'
import { computed, nextTick, onScopeDispose, ref, watch } from 'vue'
import { onBeforeRouteLeave, useRoute, useRouter } from 'vue-router'
import { useDialog, useMessage } from 'naive-ui'
import { useI18n } from 'vue-i18n'
import { FolderOpenOutline, MusicalNotesOutline } from '@vicons/ionicons5'
import { useEditorStore } from './stores/editor'
import { currentPluginSession, observePluginTransport } from './utils/pluginHost'
import { useTaskStore } from '@/stores/task'
import { useSettingsStore } from '@/stores/settings'
import EditorAssetPanel from './components/EditorAssetPanel.vue'
import EditorExportDialog from './components/EditorExportDialog.vue'
import EditorShortcutsDialog from './components/EditorShortcutsDialog.vue'
import EditorInspectorPanel from './components/EditorInspectorPanel.vue'
import EditorMixer from './components/EditorMixer.vue'
import EditorMixerConsole from './components/EditorMixerConsole.vue'
import EditorPluginPanel from './components/EditorPluginPanel.vue'
import EditorStatusToasts from './components/EditorStatusToasts.vue'
import EditorTransportBar from './components/EditorTransportBar.vue'
import { useEditorAssetDrag } from './composables/useEditorAssetDrag'
import { useEditorAssets } from './composables/useEditorAssets'
import { useEditorExport } from './composables/useEditorExport'
import { TRACK_HEADER_DEFAULT_WIDTH, useEditorLayout } from './composables/useEditorLayout'
import { useEditorMixerView } from './composables/useEditorMixerView'
import { provideEditorInsertHost } from './composables/useEditorInsertHost'
import { useEditorPlayback } from './composables/useEditorPlayback'
import { useEditorProjectBridge } from './composables/useEditorProjectBridge'
import { useEditorRecording } from './composables/useEditorRecording'
import { useDiagnosticWindowState } from '@/features/diagnostics/windowState'
import { adjacentClipEdge, timelineClipEdges, tracksInMix } from './utils/editorClips'
import type { EditorClipDrop, EditorMasterLimiter, EditorPanel, EditorTimelineTool } from './types'
import type { EditorClipCommand } from './utils/editorClipShortcuts'
import { useEditorShortcuts } from './composables/useEditorShortcuts'

const route = useRoute()
const router = useRouter()
const message = useMessage()
const dialog = useDialog()
const { t, locale } = useI18n()
const editor = useEditorStore()
// The plugin manager stays mounted with the editor so inspector and mixer inserts share one host.
const pluginPanel = ref<InstanceType<typeof EditorPluginPanel> | null>(null)
provideEditorInsertHost(computed(() => pluginPanel.value?.insertHost ?? null))
const task = useTaskStore()
const settings = useSettingsStore()

// Panels are toggled from the transport bar, so neither side keeps a launcher rail.
const ASSET_RAIL_WIDTH = 0
const INSPECTOR_RAIL_WIDTH = 0
const ASSET_PANEL_WIDTH = 218
const RESIZER_WIDTH = 10
const hasTauriApis = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
const shellEl = ref<HTMLElement | null>(null)
const mixerScrollEl = ref<HTMLElement | null>(null)
const assetPanelEl = ref<HTMLElement | null>(null)
const mixerRef = ref<InstanceType<typeof EditorMixer> | null>(null)
const statusToasts = ref<InstanceType<typeof EditorStatusToasts> | null>(null)

const session = computed(() => editor.session)
const routeProjectId = computed(() => String(route.query.projectId || ''))
const sessionName = computed(() => session.value?.name || t('editor.fallbackTitle'))
// Track colors per source, so the asset list can show where each file is used.
const sourceTrackColors = computed(() => {
  const colors: Record<string, string[]> = {}
  for (const track of session.value?.tracks || []) {
    const sourceIds = new Set((track.clips || []).map(clip => clip.assetId))
    for (const sourceId of sourceIds) (colors[sourceId] ||= []).push(track.color || 'var(--primary)')
  }
  return colors
})
const {
  activeResize,
  assetPanelVisible,
  assetResizerVisible,
  inspectorVisible,
  inspectorPanelVisible,
  inspectorPanelWidth,
  shellStyle,
  startResize,
  toggleAssetPanel,
  toggleInspectorPanel,
  mixerPanelVisible,
  toggleMixerPanel,
  trackHeaderWidth,
  setTrackHeaderWidth,
  mixerPanelHeight,
  setMixerPanelHeight,
  followPlayback,
  setFollowPlayback,
} = useEditorLayout({
  shellEl,
  assetRailWidth: ASSET_RAIL_WIDTH,
  inspectorRailWidth: INSPECTOR_RAIL_WIDTH,
  resizerWidth: RESIZER_WIDTH,
  minAssetWidth: 180,
  maxAssetWidth: 320,
  minCenterWidth: 520,
  minInspectorWidth: 240,
  maxInspectorWidth: 340,
  initialAssetWidth: ASSET_PANEL_WIDTH,
  initialInspectorWidth: 268,
})
const {
  draggingSourceName,
  draggingGhost,
  clearAssetPointerDrag,
  handleAssetPointerGrab,
} = useEditorAssetDrag({
  mixerRef,
})
const {
  librarySources,
  addSourceAsReference,
  addTrackFromAsset,
  revealSource,
  relinkSource,
  reportRelink,
  revealTrackSource,
  openExportDir,
  removeSource,
} = useEditorAssets({
  editor,
  task,
  message,
  dialog,
  t,
  session,
  clearAssetPointerDrag,
  canRemoveSource: () => !recordingBusy.value,
})
const { isDraggingExternal, isDraggingExternalOnMixer, isImportingExternal, importAudioFiles } = useEditorProjectBridge({
  routeProjectId,
  hasTauriApis,
  editor,
  assetPanelEl,
  mixerRef,
  canDropToMixer: () => !recordingBusy.value,
  zoomFactor: computed(() => settings.scaleFactor),
  message,
  t,
})
const {
  showExportDialog,
  exportFormatsDraft,
  exportWavBitDepthDraft,
  exportFlacBitDepthDraft,
  exportMp3BitRateDraft,
  exportM4aBitRateDraft,
  exportSampleRateDraft,
  exportPeakProtectionDraft,
  exportFileNameDraft,
  exportDirDraft,
  exportDirPicking,
  exportProgressPercentage,
  exportProgressText,
  openExportDialog,
  setExportDialogVisible,
  setExportFormats,
  setExportWavBitDepth,
  setExportFlacBitDepth,
  setExportMp3BitRate,
  setExportM4aBitRate,
  setExportSampleRate,
  setExportPeakProtection,
  setExportFileName,
  setExportDir,
  pickExportDir,
  exportMix,
  cancelExport,
} = useEditorExport({
  editor,
  settings,
  message,
  t,
})
const mixedTrackCount = computed(() => editor.session ? tracksInMix(editor.session.tracks, editor.sourceMap).length : 0)
const playback = useEditorPlayback({ editor, scrollEl: mixerScrollEl, trackHeaderWidth, followPlayback })
const {
  transportVisualState,
  transportPendingAction,
  transportCanToggle,
  shouldFollowPlayhead,
  currentTime: playbackCurrentTime,
  loop: playbackLoop,
  playbackRate,
  setPlaybackRate,
  trackLevels,
  playbackError,
  loadingPlugins,
  preloadingPlugins,
  stop: playbackStop,
  requestPlay: playbackRequestPlay,
  requestPause: playbackRequestPause,
  toggleTransport,
  seek: playbackSeek,
  beginScrub: playbackBeginScrub,
  updateScrub: playbackUpdateScrub,
  endScrub: playbackEndScrub,
  followPlayhead: playbackFollowPlayhead,
} = playback
const {
  devices: recordingDevices,
  selectedDeviceId: recordingDeviceId,
  state: recordingState,
  isPartial: recordingPartial,
  isRecording,
  isBusy: recordingBusy,
  inputLevel: recordingInputLevel,
  elapsed: recordingElapsed,
  preview: recordingPreview,
  error: recordingError,
  refreshDevices: refreshRecordingDevices,
  selectDevice: selectRecordingDevice,
  startRecording,
  stopRecording,
  cancelRecording,
  keepRecordingFile,
} = useEditorRecording({
  editor,
  currentTime: playbackCurrentTime,
  requestPlayback: offset => {
    setPlaybackRate(1)
    return playbackRequestPlay(offset)
  },
  pausePlayback: () => playbackRequestPause(false),
  followPlayhead: () => playbackFollowPlayhead('recording'),
  onCaptureError: detail => message.error(t('editor.recordingFailed', { detail })),
  onInputEnded: (take, detail) => {
    const notice = t('editor.recordingInputEnded')
    if (take) {
      const saved = t(take.lockedOverlap ? 'editor.recordingSavedOnSeparateTrack' : 'editor.recordingSaved')
      message.warning(`${notice} ${saved}`)
    } else message.error(detail ? `${notice} ${detail}` : notice)
  },
})
useDiagnosticWindowState('editor', () => ({
  kind: 'editor', projectId: editor.session?.id || '', loading: editor.loading, saving: editor.saving,
  exporting: editor.exporting, exportCancelling: editor.exportCancelling,
  exportPhase: editor.exportProgress?.phase || '', exportCompleted: editor.exportProgress?.completed,
  exportTotal: editor.exportProgress?.total, hasLastExport: Boolean(editor.lastExport), error: editor.lastError,
  lastExportPath: editor.lastExport?.path || '',
  playbackStatus: playback.status.value, playbackError: playbackError.value,
  recordingState: recordingState.value, recordingError: recordingError.value,
  pluginStateDirty: editor.pluginStateDirty, pluginStateError: editor.pluginStateError,
  pluginStateUnavailable: editor.pluginStateUnavailable,
}))
const displayedTimelineDuration = computed(() => (
  recordingPreview.value ? Math.max(editor.duration, playbackCurrentTime.value) : editor.duration
))
const relinkingMissingAssets = ref(false)
const missingSources = computed(() => editor.missingSources())
const missingAssetPreview = computed(() => missingSources.value.slice(0, 3).map((source) => source.name))
const {
  zoomFit,
  zoomAt,
  zoomIn,
  zoomOut,
  updatePlaybackLoop,
  handleMixerScrollReady,
} = useEditorMixerView({
  editor,
  trackHeaderWidth,
  scrollEl: mixerScrollEl,
  playbackLoop,
})

async function relinkMissingAssets() {
  try {
    relinkingMissingAssets.value = true
    reportRelink(await editor.relinkMissingSources())
  } catch (error) {
    message.error(error instanceof Error ? error.message : t('editor.assetRelinkFailed'))
  } finally {
    relinkingMissingAssets.value = false
  }
}

let pendingInitialZoomFitSessionId = ''
let appliedInitialZoomFitSessionId = ''

function scheduleInitialZoomFit(sessionId: string) {
  if (!sessionId || appliedInitialZoomFitSessionId === sessionId) return
  pendingInitialZoomFitSessionId = sessionId
  void nextTick(() => {
    requestAnimationFrame(() => {
      if (pendingInitialZoomFitSessionId !== sessionId) return
      if (editor.session?.id !== sessionId || editor.duration <= 0 || !mixerScrollEl.value) return
      zoomFit()
      appliedInitialZoomFitSessionId = sessionId
    })
  })
}

async function togglePlayback() {
  if (isRecording.value) return false
  return toggleTransport()
}

// Some plugins take several seconds to start, while most sessions are ready at once.
watch(loadingPlugins, (loading, _, onCleanup) => {
  if (!loading) return
  let notice: ReturnType<typeof message.loading> | null = null
  const timer = setTimeout(() => {
    notice = message.loading(t('editor.plugins.loadingPlugins'), { duration: 0 })
  }, 300)
  onCleanup(() => {
    clearTimeout(timer)
    notice?.destroy()
  })
})
watch(playbackError, error => {
  if (error && !recordingBusy.value) message.error(error)
}, { flush: 'sync' })

let nativeShortcutDisposed = false
let nativeShortcutQueue = Promise.resolve()
const stopNativeShortcuts = observePluginTransport(request => {
  nativeShortcutQueue = nativeShortcutQueue.then(async () => {
    const current = currentPluginSession()
    if (nativeShortcutDisposed || editor.session !== request.project || current !== request.session
      || current.sessionId !== request.sessionId || current.transportOwner !== request.owner) return
    await togglePlayback()
  }).catch(cause => { if (!nativeShortcutDisposed) message.error(String(cause)) })
})
onScopeDispose(() => { nativeShortcutDisposed = true; stopNativeShortcuts() })

async function handleRecordingToggle() {
  if (recordingState.value === 'discard-failed') return handleRecordingCancel()
  if (recordingState.value === 'idle' && isImportingExternal.value) {
    message.warning(t('editor.recordingImportPending'))
    return
  }
  const savingTake = isRecording.value || recordingState.value === 'unsaved'
  const completed = savingTake ? await stopRecording() : null
  const ok = savingTake ? completed !== null : await startRecording()
  if (!ok && recordingError.value) {
    message.error(t('editor.recordingFailed', { detail: recordingError.value }))
    return
  }
  if (completed) {
    const saved = t(completed.lockedOverlap ? 'editor.recordingSavedOnSeparateTrack' : 'editor.recordingSaved')
    if (completed.partial) message.warning(`${saved} ${t('editor.recordingPartialSaved')}`)
    else message.success(saved)
  }
}

async function handleRecordingCancel() {
  try {
    if (await cancelRecording()) message.info(t('editor.recordingCancelled'))
  } catch {
    message.error(recordingError.value || t('editor.recordingDiscardFailed'))
  }
}

async function handleRecordingDevicesRefresh() {
  try {
    await refreshRecordingDevices(true)
  } catch (error) {
    message.error(t('editor.recordingDeviceFailed', {
      detail: error instanceof Error ? error.message : String(error),
    }))
  }
}

function handleAddRecordingTrack() {
  const track = editor.addRecordingTrack()
  message.success(t('editor.recordingTrackAdded', { name: track.name }))
}

function toggleTrackFlag(trackId: string, flag: 'muted' | 'solo') {
  const track = session.value?.tracks.find((item) => item.id === trackId)
  if (!track) return
  editor.toggleTrackFlag(trackId, flag)
  const enabled = track[flag]
  const key = flag === 'muted'
    ? (enabled ? 'editor.status.trackMuted' : 'editor.status.trackUnmuted')
    : (enabled ? 'editor.status.trackSolo' : 'editor.status.trackUnsolo')
  statusToasts.value?.show(t(key, { name: track.name }), enabled)
}

function toggleSelectedTrackFlag(flag: 'muted' | 'solo') {
  if (editor.selectedTrackId) toggleTrackFlag(editor.selectedTrackId, flag)
}

function setPlaybackLoop(enabled: boolean) {
  if (playbackLoop.value === enabled) return
  updatePlaybackLoop(enabled)
  statusToasts.value?.show(t(enabled ? 'editor.status.loopOn' : 'editor.status.loopOff'), enabled)
}

function setMasterLimiter(patch: Partial<EditorMasterLimiter>) {
  const wasEnabled = session.value?.masterLimiter?.enabled === true
  editor.setMasterLimiter(patch)
  const enabled = session.value?.masterLimiter?.enabled === true
  if (enabled === wasEnabled) return
  statusToasts.value?.show(t(enabled ? 'editor.status.limiterOn' : 'editor.status.limiterOff'), enabled)
}

const timelineTool = ref<EditorTimelineTool>('selection')
const allTracksSelected = ref(false)
const snappingEnabled = ref(true)
const clipEdges = computed(() => timelineClipEdges(session.value?.tracks ?? [], editor.sourceMap))

function selectAllTracks() {
  if (recordingBusy.value || !session.value?.tracks.length) return
  timelineTool.value = 'selection'
  editor.selectTrack(null, false)
  allTracksSelected.value = true
  mixerRef.value?.focusTimeline()
}

watch([() => session.value?.id, () => session.value?.tracks.length, () => editor.selectedTrackId, timelineTool, recordingBusy], () => {
  allTracksSelected.value = false
}, { flush: 'sync' })

function toggleSnapping() {
  snappingEnabled.value = !snappingEnabled.value
  statusToasts.value?.show(t(snappingEnabled.value ? 'editor.status.snapOn' : 'editor.status.snapOff'), snappingEnabled.value)
}

function seekClipEdge(direction: -1 | 1) {
  if (recordingBusy.value) return
  const edge = adjacentClipEdge(clipEdges.value, playbackCurrentTime.value, direction)
  if (edge === null) {
    statusToasts.value?.show(t(direction < 0 ? 'editor.status.noPreviousEdge' : 'editor.status.noNextEdge'))
    return
  }
  seekTimeline(edge)
  if (playback.intent.value === 'pause') playbackFollowPlayhead('seek')
}

function setTimelineTool(tool: EditorTimelineTool) {
  timelineTool.value = tool
  const label = t(tool === 'selection' ? 'editor.selectionTool' : 'editor.razorTool')
  statusToasts.value?.show(label)
}

function splitAtPointer({ trackId, clipId, time }: { trackId: string; clipId: string; time: number }) {
  if (recordingBusy.value) return
  const result = editor.splitClipAt(trackId, clipId, time)
  if (result === 'locked') statusToasts.value?.show(t('editor.status.clipLocked'))
  if (result === 'outside') statusToasts.value?.show(t('editor.status.cutInsideClip'))
}

function dropClip(drop: EditorClipDrop) {
  if (recordingBusy.value) return
  if (editor.dropClip(drop) === 'locked') statusToasts.value?.show(t('editor.status.overwriteLockedClip'))
}

function moveClipOnTrack({ trackId, clipId, start }: { trackId: string; clipId: string; start: number }) {
  dropClip({ fromTrackId: trackId, toTrackId: trackId, clipId, start, copy: false })
}

function setClipLocked(trackId: string, clipId: string, locked: boolean) {
  if (!recordingBusy.value) editor.setClipLocked(trackId, clipId, locked)
}

function setClipMuted(trackId: string, clipId: string, muted: boolean) {
  if (!recordingBusy.value) editor.setClipMuted(trackId, clipId, muted)
}

const clipCommandState = computed(() => {
  const ready = !recordingBusy.value && !editor.loading && !showExportDialog.value
  return {
    cut: ready && editor.canCutClip,
    copy: ready && editor.canCopyClip,
    paste: ready && editor.canPasteClip,
    split: ready && editor.canSplitClipAt(playbackCurrentTime.value),
    splitAll: ready && editor.canSplitAllClipsAt(playbackCurrentTime.value),
    delete: ready && editor.canCutClip,
  }
})

function showUnavailableClipCommand(command: EditorClipCommand) {
  if (recordingBusy.value) {
    statusToasts.value?.show(t('editor.status.recordingEditsUnavailable'))
  } else if (command === 'splitAll') {
    statusToasts.value?.show(t('editor.status.noClipsAtPlayhead'))
  } else if (command === 'paste') {
    statusToasts.value?.show(t(editor.selectedTrackId ? 'editor.status.clipboardEmpty' : 'editor.status.selectTrackToPaste'))
  } else if (!editor.selectedClip) {
    statusToasts.value?.show(t('editor.status.selectClipToEdit'))
  } else if (editor.selectedClip.locked) {
    statusToasts.value?.show(t('editor.status.clipLocked'))
  } else if (command === 'split') {
    statusToasts.value?.show(t('editor.status.splitInsideClip'))
  }
}

function runClipCommand(command: EditorClipCommand) {
  if (!clipCommandState.value[command]) {
    showUnavailableClipCommand(command)
    return
  }
  switch (command) {
    case 'copy':
      editor.copySelectedClip()
      statusToasts.value?.show(t('editor.status.clipCopied'))
      break
    case 'cut':
      mixerRef.value?.focusTimeline()
      editor.cutSelectedClip()
      break
    case 'delete':
      mixerRef.value?.focusTimeline()
      editor.deleteSelectedClip()
      break
    case 'split':
      editor.splitSelectedClipAt(playbackCurrentTime.value)
      break
    case 'splitAll':
      editor.splitAllClipsAt(playbackCurrentTime.value)
      break
    case 'paste': {
      const clip = editor.pasteClipAt(playbackCurrentTime.value)
      if (clip && playback.intent.value === 'pause') seekTimeline(clip.start + clip.duration)
      break
    }
  }
}

function removeTrack(trackId: string) {
  if (recordingBusy.value) return
  const project = editor.session
  const track = project?.tracks.find(item => item.id === trackId)
  if (!track) return
  if (!track.clips?.some(clip => clip.locked)) {
    editor.removeTrack(trackId)
    return
  }
  dialog.warning({
    title: t('editor.removeTrack'),
    content: t('editor.removeLockedTrackConfirm', { name: track.name }),
    positiveText: t('editor.removeTrack'),
    negativeText: t('common.cancel'),
    onPositiveClick: () => {
      if (!recordingBusy.value && editor.session === project) editor.removeTrack(trackId)
    },
  })
}

function undoEditor() {
  if (recordingBusy.value) return
  editor.undo()
}

function redoEditor() {
  if (recordingBusy.value) return
  editor.redo()
}

function openSelectedTrackInspector() {
  toggleInspectorPanel(true)
}

// The console keeps at least this much timeline above it.
const MIN_TIMELINE_HEIGHT = 200
let consoleResize: { startY: number; startHeight: number; maxHeight: number } | null = null

function currentConsoleHeight(resizer: HTMLElement) {
  return mixerPanelHeight.value ?? (resizer.nextElementSibling as HTMLElement | null)?.offsetHeight ?? 0
}

function beginConsoleResize(event: PointerEvent) {
  if (event.button !== 0) return
  event.preventDefault()
  const resizer = event.currentTarget as HTMLElement
  resizer.setPointerCapture(event.pointerId)
  const centerHeight = resizer.parentElement?.clientHeight || 0
  consoleResize = { startY: event.clientY, startHeight: currentConsoleHeight(resizer), maxHeight: Math.max(0, centerHeight - MIN_TIMELINE_HEIGHT) }
}

function updateConsoleResize(event: PointerEvent) {
  if (!consoleResize) return
  setMixerPanelHeight(Math.min(consoleResize.maxHeight, consoleResize.startHeight + consoleResize.startY - event.clientY))
}

function finishConsoleResize() {
  consoleResize = null
}

function nudgeConsoleHeight(event: KeyboardEvent) {
  const direction = event.key === 'ArrowUp' ? 1 : event.key === 'ArrowDown' ? -1 : 0
  if (!direction) return
  event.preventDefault()
  event.stopPropagation()
  const resizer = event.currentTarget as HTMLElement
  const maxHeight = Math.max(0, (resizer.parentElement?.clientHeight || 0) - MIN_TIMELINE_HEIGHT)
  setMixerPanelHeight(Math.min(maxHeight, currentConsoleHeight(resizer) + direction * 20))
}

function togglePanel(panel: EditorPanel) {
  if (panel === 'assets') toggleAssetPanel()
  else if (panel === 'inspector') toggleInspectorPanel()
  else toggleMixerPanel()
}

function handleTransportToggleRequest() {
  void togglePlayback()
}

function stopPlayback() {
  playbackStop(false)
}

function stopPlaybackAndReset() {
  playbackStop(true)
}

function resetPlayhead() {
  if (isRecording.value) return
  playbackSeek(0)
}

function seekTimeline(time: number) {
  if (isRecording.value) return
  playbackSeek(time)
}

function beginScrubTimeline(time: number) {
  if (isRecording.value) return
  playbackBeginScrub(time)
}

function updateScrubTimeline(time: number) {
  if (isRecording.value) return
  playbackUpdateScrub(time)
}

function endScrubTimeline(time: number) {
  if (isRecording.value) return
  playbackEndScrub(time)
}

function seekBy(delta: number) {
  playbackSeek(Math.max(0, playbackCurrentTime.value + delta))
}

function setTrackVolume(trackId: string, value: number) {
  editor.setTrackVolume(trackId, value)
}

function setTrackPan(trackId: string, value: number) {
  editor.setTrackPan(trackId, value)
}

function setMasterVolume(value: number) {
  editor.setMasterVolume(value)
}

function setMasterPan(value: number) {
  editor.setMasterPan(value)
}

function setClipFades(payload: {
  trackId: string
  clipId: string
  patch: { fadeIn?: number; fadeOut?: number }
}) {
  editor.setClipFades(payload.trackId, payload.clipId, payload.patch)
}

const inspectorFocus = ref<{ tab: 'track' | 'clip'; serial: number }>({ tab: 'track', serial: 0 })

function focusInspector(tab: 'track' | 'clip') {
  inspectorFocus.value = { tab, serial: inspectorFocus.value.serial + 1 }
}

function handleSelectClip(payload: { trackId: string; clipId: string }) {
  editor.selectClip(payload.trackId, payload.clipId)
  focusInspector('clip')
}

function handleSelectTrack(trackId: string) {
  editor.selectTrack(trackId, false)
  focusInspector('track')
}

function handleClipTiming(payload: {
  trackId: string
  clipId: string
  patch: { start?: number; offset?: number; duration?: number }
}) {
  editor.setClipTiming(payload.trackId, payload.clipId, payload.patch)
}

async function save() {
  try {
    await editor.saveProject()
    message.success(t('editor.saved'))
  } catch (cause) { if (!editor.pluginStateError) message.error(editor.lastError || String(cause)) }
}

watch(() => editor.pluginStateError, error => {
  const host = currentPluginSession()
  if (error && !(host?.project === editor.session && host.interactionRequired)) message.error(error, { duration: 10000 })
})

onBeforeRouteLeave(async () => {
  if (recordingBusy.value) {
    message.warning(t('editor.recordingFinishFirst'))
    return false
  }
  // Plugins that are still loading have nothing to save; they are released in the background.
  if (preloadingPlugins.value) return true
  try {
    if (editor.session) await editor.releasePluginSession(editor.session)
    return true
  } catch (cause) {
    if (!editor.pluginStateError) message.error(editor.lastError || String(cause))
    return false
  }
})

const showShortcutsDialog = ref(false)
useEditorShortcuts({
  interceptKeydown: event => mixerRef.value?.interceptKeydown(event) ?? false,
  canUseTimeline: () => Boolean(session.value) && !editor.loading && !showExportDialog.value,
  togglePlay: togglePlayback,
  stop: () => {
    if (allTracksSelected.value) allTracksSelected.value = false
    else stopPlayback()
  },
  selectAllTracks,
  undo: undoEditor,
  redo: redoEditor,
  zoomIn,
  zoomOut,
  save,
  toHome: resetPlayhead,
  seek: seekBy,
  toggleMute: () => toggleSelectedTrackFlag('muted'),
  toggleSolo: () => toggleSelectedTrackFlag('solo'),
  clipCommand: runClipCommand,
  setTimelineTool,
  toggleSnapping,
  seekClipEdge,
  togglePanel,
  showShortcuts: () => { showShortcutsDialog.value = true },
})

watch(() => editor.session?.id, () => {
  stopPlaybackAndReset()
  statusToasts.value?.clear()
})
watch(locale, () => editor.localizeDefaultTrackNames(), { immediate: true })
watch(routeProjectId, (value) => {
  if (!value) {
    editor.clearSession()
  }
})
watch(
  () => [editor.session?.id || '', editor.duration, Boolean(mixerScrollEl.value)] as const,
  ([sessionId]) => scheduleInitialZoomFit(sessionId),
  { immediate: true },
)
</script>

<template>
  <div class="editor-view">
    <div
      ref="shellEl"
      class="editor-shell"
      :class="{
        'editor-shell--resizing': Boolean(activeResize),
        'editor-shell--playback-following': shouldFollowPlayhead,
      }"
      :style="shellStyle"
      @contextmenu.prevent
    >
      <EditorTransportBar data-guide="demo-editor-transport"
        :session-name="sessionName"
        :track-count="session?.tracks.length || 0"
        :current-time="playbackCurrentTime"
        :duration="displayedTimelineDuration"
        :transport-visual-state="transportVisualState"
        :transport-pending-action="transportPendingAction"
        :transport-can-toggle="transportCanToggle"
        :loop="playbackLoop"
        :playback-rate="playbackRate"
        :follow-playback="followPlayback"
        :master-volume="editor.masterVolume"
        :master-pan="editor.masterPan"
        :saving="editor.saving"
        :exporting="editor.exporting"
        :can-undo="editor.canUndo"
        :can-redo="editor.canRedo"
        :disabled="!session"
        :missing-asset-count="missingSources.length"
        :missing-asset-preview="missingAssetPreview"
        :relinking-missing-assets="relinkingMissingAssets"
        :recording-state="recordingState"
        :recording-partial="recordingPartial"
        :recording-start-disabled="isImportingExternal || isTutorialFrame()"
        :recording-devices="recordingDevices"
        :recording-device-id="recordingDeviceId"
        :recording-input-level="recordingInputLevel"
        :recording-elapsed="recordingElapsed"
        :recording-error="recordingError"
        :timeline-tool="timelineTool"
        :snapping-enabled="snappingEnabled"
        :panels="{ assets: assetPanelVisible, mixer: mixerPanelVisible, inspector: inspectorPanelVisible }"
        @set-tool="setTimelineTool"
        @toggle-snapping="toggleSnapping"
        @toggle-panel="togglePanel"
        @show-shortcuts="showShortcutsDialog = true"
        @reset="resetPlayhead"
        @stop="stopPlaybackAndReset"
        @toggle-transport="handleTransportToggleRequest"
        @update:loop="setPlaybackLoop"
        @update:playback-rate="setPlaybackRate"
        @update:follow-playback="setFollowPlayback"
        @update:master-volume="setMasterVolume"
        @begin-master-volume="editor.beginInteraction"
        @commit-master-volume="editor.commitInteraction"
        @update:master-pan="setMasterPan"
        @begin-master-pan="editor.beginInteraction"
        @commit-master-pan="editor.commitInteraction"
        @undo="undoEditor"
        @redo="redoEditor"
        @save="save"
        @export="openExportDialog"
        @relink-missing-assets="relinkMissingAssets"
        @toggle-recording="handleRecordingToggle"
        @cancel-recording="handleRecordingCancel"
        @keep-recording-file="keepRecordingFile"
        @refresh-recording-devices="handleRecordingDevicesRefresh"
        @add-recording-track="handleAddRecordingTrack"
        @update:recording-device-id="selectRecordingDevice"
      />

      <div v-if="editor.loading" class="editor-state">{{ t('editor.loading') }}</div>
      <div v-else-if="!routeProjectId" class="editor-empty-state">
        <span class="editor-empty-state__icon">
          <n-icon :component="FolderOpenOutline" />
        </span>
        <strong>{{ t('editor.noProjectSelected') }}</strong>
        <p>{{ t('editor.noProjectSelectedHint') }}</p>
        <div class="editor-empty-state__actions">
          <n-button type="primary" @click="router.push('/results')">
            <template #icon><n-icon :component="MusicalNotesOutline" /></template>
            {{ t('editor.openResultsList') }}
          </n-button>
        </div>
      </div>
      <div v-else-if="!session" class="editor-state">{{ t('editor.notFound') }}</div>
      <template v-else>
        <aside
          class="editor-shell__assets"
          :class="{ 'editor-shell__assets--collapsed': !assetPanelVisible }"
        >
          <div ref="assetPanelEl" class="editor-shell__asset-panel" :inert="!assetPanelVisible" :aria-hidden="!assetPanelVisible">
            <EditorAssetPanel
              :sources="librarySources"
              :track-colors="sourceTrackColors"
              :importing="isImportingExternal"
              :removal-disabled="recordingBusy"
              :tree="editor.assetTree"
              :external-dragging="isDraggingExternal"
              @source-add="addSourceAsReference"
              @source-pointer-grab="handleAssetPointerGrab"
              @source-reveal="revealSource"
              @source-relink="relinkSource"
              @source-remove="removeSource"
              @import="importAudioFiles(false)"
            />
          </div>
        </aside>

        <div
          class="editor-shell__resizer editor-shell__resizer--left"
          :class="{ 'editor-shell__resizer--hidden': !assetResizerVisible }"
          @mousedown="startResize('assets', $event)"
        >
          <span />
        </div>

        <div class="editor-shell__center">
          <EditorMixer data-guide="demo-editor-mixer"
            ref="mixerRef"
            :tracks="session.tracks"
            :source-map="editor.sourceMap"
            :selected-track-id="editor.selectedTrackId"
            :selected-clip-id="editor.selectedClipId"
            :all-tracks-selected="allTracksSelected"
            :current-time="playbackCurrentTime"
            :duration="displayedTimelineDuration"
            :pixels-per-second="editor.pixelsPerSecond"
            :track-levels="trackLevels"
            :clip-command-state="clipCommandState"
            :timeline-tool="timelineTool"
            :header-width="trackHeaderWidth"
            :snapping-enabled="snappingEnabled"
            :editing-disabled="recordingBusy"
            :external-dragging="isDraggingExternalOnMixer"
            :external-importing="isImportingExternal"
            :recording-preview="recordingPreview"
            @scroll-ready="handleMixerScrollReady"
            @select-track="handleSelectTrack"
            @select-clip="handleSelectClip"
            @begin-clip-edit="editor.beginInteraction"
            @update-clip-timing="handleClipTiming"
            @commit-clip-edit="editor.commitInteraction"
            @set-clip-fades="setClipFades"
            @toggle-mute="(id) => toggleTrackFlag(id, 'muted')"
            @toggle-solo="(id) => toggleTrackFlag(id, 'solo')"
            @seek="seekTimeline"
            @begin-scrub="beginScrubTimeline"
            @update-scrub="updateScrubTimeline"
            @end-scrub="endScrubTimeline"
            @remove-track="removeTrack"
            @clip-command="runClipCommand"
            @import-tracks="importAudioFiles(true)"
            @resize-header="setTrackHeaderWidth"
            @reset-header-width="setTrackHeaderWidth(TRACK_HEADER_DEFAULT_WIDTH)"
            @rename-track="editor.renameTrack"
            @add-recording-track="handleAddRecordingTrack"
            @add-empty-track="editor.addEmptyTrack()"
            @split-at="splitAtPointer"
            @drop-clip="dropClip"
            @move-all-tracks="editor.moveAllTracks"
            @set-clip-locked="setClipLocked"
            @set-clip-muted="setClipMuted"
            @reveal-track="revealTrackSource"
            @zoom-in="editor.zoomIn"
            @zoom-out="editor.zoomOut"
            @zoom-fit="zoomFit"
            @zoom-at="zoomAt"
            @set-track-heights="editor.setTrackHeights"
            @begin-track-resize="editor.beginInteraction"
            @commit-track-resize="editor.commitInteraction()"
            @add-track-from-asset="addTrackFromAsset"
            @show-inspector="openSelectedTrackInspector"
          />
          <div
            v-if="mixerPanelVisible"
            class="editor-shell__console-resizer"
            role="separator"
            aria-orientation="horizontal"
            tabindex="0"
            :aria-label="t('editor.mixerPanelResize')"
            :aria-valuenow="mixerPanelHeight ?? undefined"
            :title="t('editor.panelResizeHint')"
            @pointerdown="beginConsoleResize"
            @pointermove="updateConsoleResize"
            @pointerup="finishConsoleResize"
            @lostpointercapture="finishConsoleResize"
            @dblclick="setMixerPanelHeight(null)"
            @keydown="nudgeConsoleHeight"
          />
          <EditorMixerConsole
            v-if="mixerPanelVisible"
            data-guide="demo-editor-console"
            :height="mixerPanelHeight"
            :tracks="session.tracks"
            :master-volume="editor.masterVolume"
            :master-pan="editor.masterPan"
            :master-plugin-chain="session.pluginChain"
            :selected-track-id="editor.selectedTrackId"
            :disabled="recordingBusy"
            @select-track="(id) => editor.selectTrack(id, false)"
            @toggle-track-flag="toggleTrackFlag"
            @set-track-volume="setTrackVolume"
            @set-track-pan="setTrackPan"
            @set-master-volume="setMasterVolume"
            @set-master-pan="setMasterPan"
            @begin-edit="editor.beginInteraction"
            @commit-edit="editor.commitInteraction()"
          />
        </div>

        <div
          class="editor-shell__resizer editor-shell__resizer--right"
          :class="{ 'editor-shell__resizer--hidden': !inspectorPanelVisible }"
          @mousedown="startResize('inspector', $event)"
        >
          <span />
        </div>

        <aside
          v-if="inspectorVisible"
          class="editor-shell__inspector"
          :class="{ 'editor-shell__inspector--collapsed': !inspectorPanelVisible }"
        >
          <div class="editor-shell__inspector-panel" :inert="!inspectorPanelVisible" :aria-hidden="!inspectorPanelVisible">
            <EditorInspectorPanel
              :session="session"
              :selected-track-id="editor.selectedTrackId"
              :selected-clip-id="editor.selectedClipId"
              :selected-source="editor.selectedSource"
              :duration="displayedTimelineDuration"
              :last-export-path="editor.lastExport?.path || null"
              :compact="inspectorPanelWidth <= 248"
              :focus-request="inspectorFocus"
              @select-track="editor.selectTrack"
              @set-master-volume="setMasterVolume"
              @set-master-pan="setMasterPan"
              @set-master-limiter="setMasterLimiter"
              @begin-master-limiter="editor.beginInteraction"
              @commit-master-limiter="editor.commitInteraction"
              @begin-master-volume="editor.beginInteraction"
              @commit-master-volume="editor.commitInteraction"
              @begin-master-pan="editor.beginInteraction"
              @commit-master-pan="editor.commitInteraction"
              @rename-track="editor.renameTrack"
              @toggle-track-flag="toggleTrackFlag"
              @set-track-volume="setTrackVolume"
              @set-track-pan="setTrackPan"
              @begin-track-volume="editor.beginInteraction"
              @commit-track-volume="editor.commitInteraction"
              @begin-track-pan="editor.beginInteraction"
              @commit-track-pan="editor.commitInteraction"
              @set-clip-fades="setClipFades"
              @set-clip-timing="handleClipTiming"
              @move-clip="moveClipOnTrack"
              @begin-clip-timing="editor.beginInteraction"
              @commit-clip-timing="editor.commitInteraction"
              @open-location="openExportDir"
              @relink-source="() => editor.selectedSource && relinkSource(editor.selectedSource)"
            />
          </div>
        </aside>
        <EditorPluginPanel
          ref="pluginPanel"
          :session="session"
          :selected-track-id="editor.selectedTrackId"
          @select-target="editor.selectTrack"
          @toggle-playback="togglePlayback"
        />
      </template>
    </div>
    <div
      v-if="draggingSourceName && draggingGhost"
      class="editor-drag-ghost"
      :style="{ left: `${draggingGhost.x + 18}px`, top: `${draggingGhost.y + 18}px` }"
    >
      {{ draggingSourceName }}
    </div>

    <EditorStatusToasts ref="statusToasts" :animate="settings.animationsEnabled" />
    <EditorShortcutsDialog v-model:show="showShortcutsDialog" />

    <EditorExportDialog
      :show="showExportDialog"
      :session-name="sessionName"
      :duration="displayedTimelineDuration"
      :track-count="session?.tracks.length || 0"
      :mixed-track-count="mixedTrackCount"
      :exporting="editor.exporting"
      :export-cancelling="editor.exportCancelling"
      :export-progress="exportProgressPercentage"
      :export-progress-indeterminate="!editor.exportProgress || (editor.exportProgress.phase === 'preparing' && editor.exportProgress.completed === 0)"
      :export-progress-text="exportProgressText"
      :formats="exportFormatsDraft"
      :wav-bit-depth="exportWavBitDepthDraft"
      :flac-bit-depth="exportFlacBitDepthDraft"
      :mp3-bit-rate="exportMp3BitRateDraft"
      :m4a-bit-rate="exportM4aBitRateDraft"
      :sample-rate="exportSampleRateDraft"
      :peak-protection="exportPeakProtectionDraft"
      :file-name="exportFileNameDraft"
      :export-dir="exportDirDraft"
      :export-dir-resolving="exportDirPicking"
      @update:show="setExportDialogVisible"
      @update:formats="setExportFormats"
      @update:wav-bit-depth="setExportWavBitDepth"
      @update:flac-bit-depth="setExportFlacBitDepth"
      @update:mp3-bit-rate="setExportMp3BitRate"
      @update:m4a-bit-rate="setExportM4aBitRate"
      @update:sample-rate="setExportSampleRate"
      @update:peak-protection="setExportPeakProtection"
      @update:file-name="setExportFileName"
      @update:export-dir="setExportDir"
      @pick-export-dir="pickExportDir"
      @confirm="exportMix"
      @cancel-export="cancelExport"
    />
  </div>
</template>

<style scoped>
.editor-view {
  position: relative;
}

.editor-shell {
  --asset-rail-width: 34px;
  --asset-panel-width: 218px;
  --asset-resizer-width: 10px;
  --inspector-rail-width: 34px;
  --inspector-resizer-width: 10px;
  --inspector-width: 268px;
  position: relative;
  height: calc(100vh - 40px);
  height: calc(100dvh - 40px);
  container-type: inline-size;
  container-name: editor-shell;
  display: grid;
  grid-template-columns:
    calc(var(--asset-rail-width) + var(--asset-panel-width))
    var(--asset-resizer-width)
    minmax(0, 1fr)
    var(--inspector-resizer-width)
    calc(var(--inspector-rail-width) + var(--inspector-width));
  grid-template-rows: auto minmax(0, 1fr);
  background: var(--surface);
  color: var(--on-surface);
  overflow: hidden;
  user-select: none;
  -webkit-user-select: none;
  transition: grid-template-columns 180ms ease;
}

.editor-shell :deep(input),
.editor-shell :deep(textarea),
.editor-shell :deep([contenteditable='true']),
.editor-shell :deep(.n-input__input-el),
.editor-shell :deep(.app-select__input) {
  user-select: text;
  -webkit-user-select: text;
}

.editor-shell :deep(.editor-transport) {
  grid-column: 1 / -1;
}

.editor-shell__assets {
  grid-column: 1;
  grid-row: 2;
  min-width: 0;
  min-height: 0;
  display: grid;
  grid-template-columns: minmax(0, var(--asset-panel-width));
  border-right: 1px solid var(--outline);
  background: color-mix(in srgb, var(--surface) 90%, var(--surface-1));
  transition: grid-template-columns 220ms ease, border-color 180ms ease;
}

.editor-shell__assets--collapsed {
  border-right-color: color-mix(in srgb, var(--outline) 46%, transparent);
}

.editor-shell__assets--collapsed .editor-shell__asset-panel {
  visibility: hidden;
  pointer-events: none;
}

.editor-shell__asset-panel {
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}

.editor-shell__center {
  grid-column: 3;
  grid-row: 2;
  min-width: 0;
  min-height: 0;
  display: grid;
  grid-template-rows: minmax(0, 1fr) auto auto;
  overflow: hidden;
  background: var(--surface-1);
}

.editor-shell__console-resizer {
  position: relative;
  z-index: 4;
  height: 6px;
  margin-block: -3px;
  cursor: row-resize;
  touch-action: none;
}

.editor-shell__console-resizer::after {
  content: '';
  position: absolute;
  inset: 2px 0;
  background: transparent;
  transition: background 120ms ease;
}

.editor-shell__console-resizer:hover::after,
.editor-shell__console-resizer:focus-visible::after {
  background: var(--primary);
}

.editor-shell__console-resizer:focus-visible {
  outline: none;
}

.editor-shell__inspector {
  grid-column: 5;
  grid-row: 2;
  min-width: 0;
  min-height: 0;
  position: relative;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  border-left: 1px solid var(--outline);
  z-index: 5;
}

.editor-shell__inspector--collapsed {
  border-left-color: color-mix(in srgb, var(--outline) 48%, transparent);
}

.editor-shell__inspector-panel {
  position: relative;
  display: grid;
  grid-template-rows: minmax(0, 1fr);
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}

.editor-shell__inspector--collapsed .editor-shell__inspector-panel {
  visibility: hidden;
  pointer-events: none;
}

.editor-shell__resizer {
  position: relative;
  grid-row: 2;
  width: 10px;
  cursor: col-resize;
  background: color-mix(in srgb, var(--surface-2) 86%, transparent);
  user-select: none;
  z-index: 6;
}

.editor-shell__resizer::before {
  content: '';
  position: absolute;
  inset: 0;
  background: color-mix(in srgb, var(--primary-soft) 28%, transparent);
  opacity: 0;
  transition: opacity 140ms ease;
}

.editor-shell__resizer--left {
  grid-column: 2;
  background: transparent;
  border-left: 1px solid transparent;
  border-right: 1px solid transparent;
}

.editor-shell__resizer--right {
  grid-column: 4;
  background: transparent;
  border-left: 1px solid transparent;
  border-right: 1px solid transparent;
}

.editor-shell__resizer--right span {
  width: 2px;
  height: 38px;
  opacity: 1;
  background: color-mix(in srgb, var(--on-surface-muted) 38%, transparent);
}

.editor-shell__resizer--right:hover {
  background: color-mix(in srgb, var(--surface-2) 42%, transparent);
  border-left-color: color-mix(in srgb, var(--outline) 40%, transparent);
  border-right-color: color-mix(in srgb, var(--outline) 40%, transparent);
}

.editor-shell__resizer--right:hover span,
.editor-shell--resizing .editor-shell__resizer--right span {
  opacity: 1;
  height: 56px;
  background: color-mix(in srgb, var(--primary) 52%, var(--on-surface-muted));
}

.editor-shell__resizer--left span {
  width: 2px;
  height: 38px;
  opacity: 1;
  background: color-mix(in srgb, var(--on-surface-muted) 38%, transparent);
}

.editor-shell__resizer--left:hover {
  background: color-mix(in srgb, var(--surface-2) 42%, transparent);
  border-left-color: color-mix(in srgb, var(--outline) 40%, transparent);
  border-right-color: color-mix(in srgb, var(--outline) 40%, transparent);
}

.editor-shell__resizer--left:hover span,
.editor-shell--resizing .editor-shell__resizer--left span {
  opacity: 1;
  height: 56px;
  background: color-mix(in srgb, var(--primary) 52%, var(--on-surface-muted));
}

.editor-shell__resizer--hidden {
  pointer-events: none;
}

.editor-shell__resizer--hidden span,
.editor-shell__resizer--hidden::before {
  opacity: 0;
}

.editor-shell__resizer span {
  position: absolute;
  top: 50%;
  left: 50%;
  width: 3px;
  height: 48px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--on-surface-muted) 32%, transparent);
  transform: translate(-50%, -50%);
  transition: background 140ms ease, height 140ms ease;
}

.editor-shell__resizer:hover::before,
.editor-shell--resizing .editor-shell__resizer::before {
  opacity: 1;
}

.editor-shell__resizer:hover span,
.editor-shell--resizing .editor-shell__resizer span {
  height: 72px;
  background: color-mix(in srgb, var(--primary) 66%, var(--on-surface-muted));
}

.editor-state {
  grid-column: 1 / -1;
  grid-row: 2;
  display: grid;
  place-items: center;
  color: var(--on-surface-muted);
}

.editor-empty-state {
  grid-column: 1 / -1;
  grid-row: 2;
  height: 100%;
  display: grid;
  place-items: center;
  align-content: center;
  gap: 12px;
  padding: 24px;
  color: var(--on-surface-muted);
  text-align: center;
}

.editor-empty-state__icon {
  width: 62px;
  height: 62px;
  display: grid;
  place-items: center;
  border-radius: 18px;
  font-size: 28px;
  color: var(--primary-strong);
  background: var(--primary-soft);
}

.editor-empty-state strong {
  color: var(--on-surface);
  font-size: 18px;
}

.editor-empty-state p {
  margin: 0;
  max-width: 460px;
  font-size: 13px;
  line-height: 1.7;
}

.editor-empty-state__actions {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  justify-content: center;
}

.editor-shell--resizing {
  cursor: col-resize;
  /* Disable the column animation while dragging so the divider stays flush with
     the cursor instead of lerping and momentarily overlapping the mixer. */
  transition: none;
}

.editor-shell--playback-following .editor-shell__center {
  overflow: hidden;
}

.editor-drag-ghost {
  position: fixed;
  z-index: 9999;
  pointer-events: none;
  max-width: 260px;
  padding: 8px 12px;
  border: 1px solid color-mix(in srgb, var(--primary) 28%, transparent);
  border-radius: 8px;
  background: color-mix(in srgb, var(--surface-2) 96%, transparent);
  color: var(--on-surface);
  font-size: 12px;
  line-height: 1.2;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

@media (max-width: 920px) {
  .editor-shell__assets {
    grid-template-columns: var(--asset-rail-width);
  }

  .editor-shell__asset-panel {
    display: none;
  }
}
</style>
