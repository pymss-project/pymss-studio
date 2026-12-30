import { defineStore } from 'pinia'
import { masterLimiterRenderRate, normalizeMasterLimiter } from '../utils/masterLimiter'
import { invalidateWaveformDetail } from '../utils/editorWaveformDetail'
import { advanceAudioRevision, audioRevisionFor, normalizePathKey } from '../utils/editorSourceRevision'
import { createLogger } from '@/utils/logger'
import { normalizeTrackHeight } from '../utils/editorTrackHeight'
import { clonePluginChain, hasEditorPlugins, neutralPluginRenderProject, normalizePluginChain, pluginProcessingProject, projectPluginSlots, pluginProjectVersion } from '../utils/editorPlugins'
import { assertPluginProjectSupported, currentPluginSession, discardUnavailablePluginSession, observePluginSession, PluginHostDialogPendingError, pluginHostCapabilities, reloadPluginSession, snapshotPluginStates, unloadPendingPluginLoad, unloadPluginSession, type PluginSessionState } from '../utils/pluginHost'
import { computed, onScopeDispose, ref, watch } from 'vue'
import { convertFileSrc, invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import i18n, { getCurrentLocale } from '@/i18n'
import {
  allTracksMoveBounds,
  clampTrackMove,
  clipColor,
  clipsForTrack,
  coversClipEnds,
  coversClipStarts,
  fitClipToSource,
  fitClipsToSource,
  fitClipsToSources,
  hasLockedClipInRange,
  overwriteClipsInRange,
  replaceTrackClips,
  syncSingleClipFadeCompatibility,
  timelineDuration,
} from '../utils/editorClips'
import { registerWindowCloseGuard, WindowClosePersistenceError } from '@/utils/windowCloseGuards'
import { isTauriRuntime } from '@/utils/appStore'
import type { SeparationTask, StemOutput } from '@/stores/task'
import { isAudioOutput } from '@/utils/stemOutputs'
import type {
  EditorMasterLimiter,
  EditorPluginSlot,
  EditorExportFormat,
  EditorExportOptions,
  EditorProjectSummary,
  EditorSession,
  EditorSource,
  EditorSourceRole,
  EditorClip,
  EditorClipDrop,
  EditorTrack,
  EditorAssetTreeNode,
} from '../types'

const studioLog = createLogger('ui.stores.editor')

export type {
  EditorExportFormat,
  EditorExportOptions,
  EditorProjectSummary,
  EditorSession,
  EditorSource,
  EditorSourceRole,
  EditorTrack,
  EditorAssetTreeNode,
} from '../types'

type HistorySnapshot = {
  tracks: EditorTrack[]
  sourceChange?: { id: string; index: number; source?: EditorSource }
  masterVolume: number
  masterPan: number
  masterLimiter?: EditorMasterLimiter
  pluginChain?: EditorPluginSlot[]
  selectedTrackId: string | null
  selectedClipId: string | null
}

type HistorySelection = Pick<HistorySnapshot, 'selectedTrackId' | 'selectedClipId'>

type ScanAudioPathsResult = {
  files: string[]
  warnings: string[]
}

type LinkedEditorAsset = {
  path: string
  name: string
  originKind: string
  originRoot?: string | null
  relativePath?: string | null
  missing?: boolean
}

type ImportEditorAssetsResult = {
  files: LinkedEditorAsset[]
  warnings: string[]
}

type EditorProjectCleanupResult = {
  deletedProjectIds: string[]
  missingProjectIds: string[]
  blockedProjectIds: string[]
  failedProjectIds: string[]
}

export type OrphanedEditorProject = {
  projectId: string
  sourceTaskId: string
  name: string
}

type RelinkEditorSourcesResult = {
  project: PersistedSession
  relinked: number
  unresolved: string[]
}

type PickFileResult = string | null

type WaveformSourceStamp = {
  sourceSize?: number
  sourceMtimeNs?: number
}

type AudioMetadata = WaveformSourceStamp & {
  path: string
  name: string
  duration: number
  sampleRate: number
  channels: number
}

type WaveformPeaks = WaveformSourceStamp & {
  path: string
  peaksPath: string
  peaks: number[]
  channelPeaks?: number[][]
  duration: number
  sampleRate: number
  channels: number
}

type WaveformInfo = WaveformSourceStamp & { duration?: number }

type LoadedWaveformPeaks = WaveformInfo & {
  peaks: number[]
  channelPeaks: number[][]
}

type ExportResult = {
  path: string
  paths: string[]
  duration: number
  sampleRate: number
  channels: number
  format: string
  peakProtectionApplied?: boolean
  peakAdjustmentDb?: number
  pluginTailLimited?: boolean
}

export type EditorExportProgress = {
  phase: 'preparing' | 'rendering' | 'finalizing' | 'writing' | 'completed'
  completed: number
  total: number
  current: string
}

type EditorExportWorkerEvent = {
  type: string
  taskId?: string | null
  requestId?: string | null
  payload?: Record<string, unknown>
}

type PendingEditorExport = {
  id: string
  projectId: string
  exportDir?: string
  progressOffset?: number
  resolve: (result: ExportResult) => void
  reject: (error: Error) => void
}

export class EditorExportCancelledError extends Error {
  constructor(message = 'Editor export cancelled') {
    super(message)
    this.name = 'EditorExportCancelledError'
  }
}

type PersistedSession = EditorSession & { version?: number }

/** Repeated changes to one value within this interval, such as a held stepper button, form one undo step. */
const HISTORY_MERGE_INTERVAL_MS = 500
const AUTO_SAVE_DELAY = 420
const NATIVE_RENDER_PROGRESS_WEIGHT = 75
const WAVEFORM_FULL_RESOLUTION = 2200
const COLOR_BY_STEM: Record<string, string> = {
  vocals: '#ff6b7c',
  vocal: '#ff6b7c',
  voice: '#ff6b7c',
  accompaniment: '#5d8dff',
  instrumental: '#5d8dff',
  instruments: '#5d8dff',
  drums: '#f2b45a',
  drum: '#f2b45a',
  bass: '#4fc58f',
  other: '#b08cff',
}

function makeId(prefix: string) {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
}

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value))
}

function fileName(path: string) {
  return path.split(/[/\\]/).pop() || path
}

function stripExt(name: string) {
  return name.replace(/\.[^/.\\]+$/, '')
}

function safeProjectToken(value: string) {
  const normalized = String(value || '')
    .split('')
    .map((ch) => (/^[a-zA-Z0-9._-]$/.test(ch) ? ch : '_'))
    .join('')
    .replace(/^_+|_+$/g, '')
  const trimmed = normalized || 'project'
  return trimmed.slice(0, 96)
}

function projectIdForTaskId(taskId: string) {
  return `edit_${safeProjectToken(taskId)}`
}

function blankProjectName() {
  const locale = getCurrentLocale()
  return String(i18n.global.t('projects.blankProjectDefaultName', {}, { locale }))
}

export function isDefaultBlankProjectName(name: string) {
  const normalized = String(name || '').trim()
  if (!normalized) return true
  return normalized === '未命名工程'
    || normalized === '未命名空工程'
    || normalized === 'Untitled Project'
    || normalized === 'Untitled Blank Project'
}

function stemKeyFromOutput(output: StemOutput | { stem?: string; path?: string }) {
  const raw = String(output.stem || stripExt(fileName(output.path || ''))).trim().toLowerCase()
  if (!raw) return 'other'
  if (raw.includes('vocal') || raw.includes('voice')) return 'vocals'
  if (raw.includes('instrument') || raw.includes('accompaniment') || raw.includes('karaoke')) return 'accompaniment'
  if (raw.includes('drum')) return 'drums'
  if (raw.includes('bass')) return 'bass'
  if (raw.includes('other')) return 'other'
  return raw
}

const STEM_NAME_KEYS: Record<string, string> = {
  vocals: 'editor.stemVocals',
  accompaniment: 'editor.stemAccompaniment',
  drums: 'editor.stemDrums',
  bass: 'editor.stemBass',
  other: 'editor.stemOther',
}

const LEGACY_STEM_NAMES: Record<string, string[]> = {
  vocals: ['vocals', 'vocal', 'voice', '人声'],
  accompaniment: ['instrumental', 'instrument', 'accompaniment', 'karaoke', '伴奏'],
  drums: ['drums', 'drum', '鼓组'],
  bass: ['bass', '贝斯'],
  other: ['other', '其他'],
}

const EXACT_STEM_KEYS = new Map(
  Object.entries(LEGACY_STEM_NAMES).flatMap(([stemKey, names]) => (
    names
      .filter(name => /^[a-z]+$/i.test(name))
      .map(name => [normalizedDefaultName(name), stemKey] as const)
  )),
)

function normalizedDefaultName(value: string | null | undefined) {
  return String(value || '').trim().toLowerCase().replace(/[\s_-]+/g, ' ')
}

function localizedStemName(stemKey: string | null | undefined, fallback: string) {
  if (!stemKey) return fallback
  const exactStemKey = EXACT_STEM_KEYS.get(normalizedDefaultName(stemKey))
  const broadStemKey = stemKeyFromOutput({ stem: stemKey })
  const fallbackIsLegacyName = (LEGACY_STEM_NAMES[broadStemKey] || [])
    .some(name => normalizedDefaultName(name) === normalizedDefaultName(fallback))
  const canonicalKey = exactStemKey || (fallbackIsLegacyName ? broadStemKey : '')
  const translationKey = STEM_NAME_KEYS[canonicalKey]
  return translationKey ? String(i18n.global.t(translationKey)) : fallback
}

function recordingTrackIndex(name: string) {
  const match = name.trim().match(/^(?:recording|录音)\s*(\d+)$/i)
  return match ? Math.max(1, Number(match[1])) : null
}

function isLegacyAutoTrackName(name: string, role: EditorSourceRole, stemKey?: string | null) {
  if (role === 'recording') return recordingTrackIndex(name) !== null
  if (role !== 'stem' || !stemKey) return false
  const canonicalKey = stemKeyFromOutput({ stem: stemKey || '' })
  const candidates = [stemKey || '', ...(LEGACY_STEM_NAMES[canonicalKey] || [])]
  const normalizedName = normalizedDefaultName(name)
  return candidates.some((candidate) => normalizedDefaultName(candidate) === normalizedName)
}

function localizedAutoTrackName(
  name: string,
  role: EditorSourceRole,
  stemKey?: string | null,
) {
  if (role === 'recording') {
    const index = recordingTrackIndex(name)
    return index === null ? name : String(i18n.global.t('editor.recordingTrackName', { index }))
  }
  if (role === 'stem') return localizedStemName(stemKey, name)
  return name
}

function trackColor(role: EditorSourceRole, stemKey?: string | null) {
  if (role === 'recording') return '#e76f91'
  if (role === 'reference') return '#93a1b6'
  return COLOR_BY_STEM[String(stemKey || '').toLowerCase()] || '#7aa2ff'
}

function duplicatedTrackColor(source: EditorSource) {
  if (source.role === 'stem') return trackColor('stem', source.stemKey)
  return trackColor(source.role, source.stemKey)
}

function cloneLegacyTrackEffects(effects: unknown): EditorTrack['effects'] {
  return effects && typeof effects === 'object' && !Array.isArray(effects)
    ? JSON.parse(JSON.stringify(effects)) as Record<string, unknown>
    : undefined
}

function cloneTrack(track: EditorTrack): EditorTrack {
  return {
    ...track,
    effects: cloneLegacyTrackEffects(track.effects),
    pluginChain: clonePluginChain(track.pluginChain),
    clips: track.clips?.map((clip) => ({ ...clip })),
  }
}

function normalizeSource(source: Partial<EditorSource>): EditorSource {
  const channelPeaks = Array.isArray(source.channelPeaks)
    ? source.channelPeaks
        .filter((channel) => Array.isArray(channel))
        .map((channel) => channel.map((value) => Number(value || 0)))
    : []
  const channelCount = Math.max(Number(source.channels || 0), channelPeaks.length)
  return {
    id: String(source.id || makeId('source')),
    role: source.role === 'reference' || source.role === 'recording' ? source.role : 'stem',
    stemKey: source.stemKey ? String(source.stemKey) : null,
    path: String(source.path || ''),
    name: String(source.name || fileName(String(source.path || '')) || 'Untitled'),
    duration: Number(source.duration || 0),
    sampleRate: Number(source.sampleRate || 0),
    channels: channelCount,
    peaksPath: source.peaksPath ? String(source.peaksPath) : null,
    peaks: Array.isArray(source.peaks) ? source.peaks.map((value) => Number(value || 0)) : [],
    channelPeaks,
    originKind: source.originKind ? String(source.originKind) : undefined,
    originRoot: source.originRoot ? String(source.originRoot) : null,
    relativePath: source.relativePath ? String(source.relativePath) : null,
    missing: Boolean(source.missing),
  }
}

function sourceDisplayGroup(source: EditorSource) {
  if (source.role === 'recording') return String(i18n.global.t('editor.assetGroupRecordings'))
  if (source.originKind === 'task-result' || source.role === 'stem') {
    return String(i18n.global.t('editor.assetGroupSeparationResults'))
  }
  return String(i18n.global.t('editor.assetGroupExternal'))
}

function resolveAssetUrl(path: string) {
  try {
    return convertFileSrc(path)
  } catch {
    const normalized = path.replace(/\\/g, '/')
    if (/^[a-zA-Z]:\//.test(normalized)) return `file:///${normalized}`
    return path
  }
}

async function loadPeaksFromCache(path?: string | null, sourcePath?: string | null) {
  if (!path) return null
  try {
    const response = await fetch(resolveAssetUrl(path))
    if (!response.ok) return null
    const data = await response.json() as WaveformInfo & { path?: unknown, peaks?: unknown, channelPeaks?: unknown }
    if (sourcePath && typeof data.path === 'string' && normalizePathKey(data.path) !== normalizePathKey(sourcePath)) {
      return null
    }
    if (!Array.isArray(data.peaks)) return null
    return {
      sourceSize: data.sourceSize,
      sourceMtimeNs: data.sourceMtimeNs,
      duration: data.duration,
      peaks: data.peaks.map((value) => Number(value || 0)),
      channelPeaks: Array.isArray(data.channelPeaks)
        ? data.channelPeaks
            .filter((channel) => Array.isArray(channel))
            .map((channel) => channel.map((value) => Number(value || 0)))
        : [],
    }
  } catch {
    return null
  }
}

function normalizeClip(clip: Partial<EditorClip>, source?: EditorSource): EditorClip {
  const offset = clamp(Number(clip.offset || 0), 0, Math.max(0, Number(source?.duration || Infinity)))
  const availableDuration = Math.max(0, Number(source?.duration || 0) - offset)
  const requestedDuration = Math.max(0, Number(clip.duration ?? availableDuration))
  const duration = availableDuration > 0 ? Math.min(requestedDuration, availableDuration) : requestedDuration
  return {
    id: String(clip.id || makeId('clip')),
    assetId: String(clip.assetId || source?.id || ''),
    ...(typeof clip.color === 'string' && clip.color.trim() ? { color: clip.color.trim() } : {}),
    start: Math.max(0, Number(clip.start || 0)),
    offset,
    duration,
    volume: clamp(Number(clip.volume ?? 1), 0, 2),
    fadeIn: clamp(Number(clip.fadeIn || 0), 0, duration),
    fadeOut: clamp(Number(clip.fadeOut || 0), 0, duration),
    muted: Boolean(clip.muted),
    locked: Boolean(clip.locked),
  }
}

function normalizeTrack(
  track: Partial<EditorTrack>,
  sources: Map<string, EditorSource>,
  clipFadesCanonical: boolean,
): EditorTrack {
  const source = sources.get(String(track.sourceId || ''))
  const role = track.role === 'reference' || track.role === 'recording'
    ? track.role
    : (source?.role || 'stem')
  const stemKey = source?.stemKey || null
  const storedName = String(track.name || source?.name || 'Track')
  const autoName = typeof track.autoName === 'boolean'
    ? track.autoName
    : isLegacyAutoTrackName(storedName, role, stemKey)
  const clips = Array.isArray(track.clips)
    ? track.clips
        .map((clip) => normalizeClip(clip, sources.get(String(clip.assetId || track.sourceId || ''))))
        .filter((clip) => clip.assetId && clip.duration > 0)
    : []
  if (!clips.length && source && source.duration > 0) {
    clips.push(normalizeClip({
      id: `clip_${String(track.id || source.id)}`,
      assetId: source.id,
      duration: source.duration,
      fadeIn: Number(track.fadeIn || 0),
      fadeOut: Number(track.fadeOut || 0),
    }, source))
  }
  let fadeIn = Math.max(0, Number(track.fadeIn || 0))
  let fadeOut = Math.max(0, Number(track.fadeOut || 0))
  if (clips.length === 1) {
    const clip = clips[0]
    if (clipFadesCanonical) {
      fadeIn = clip.fadeIn
      fadeOut = clip.fadeOut
    } else {
      clip.fadeIn = clamp(fadeIn, 0, clip.duration)
      clip.fadeOut = clamp(fadeOut, 0, clip.duration)
      fadeIn = clip.fadeIn
      fadeOut = clip.fadeOut
    }
  }
  return {
    id: String(track.id || makeId('track')),
    sourceId: String(track.sourceId || source?.id || ''),
    role,
    name: autoName ? localizedAutoTrackName(storedName, role, stemKey) : storedName,
    autoName,
    color: String(track.color || trackColor(role, stemKey)),
    volume: clamp(Number(track.volume ?? 1), 0, 2),
    pan: clamp(Number(track.pan ?? 0), -1, 1),
    muted: Boolean(track.muted),
    solo: Boolean(track.solo),
    fadeIn,
    fadeOut,
    height: normalizeTrackHeight(track.height),
    effects: cloneLegacyTrackEffects(track.effects),
    pluginChain: normalizePluginChain(track.pluginChain),
    type: track.type === 'recording' || role === 'recording'
      ? 'recording'
      : (track.type === 'audio' ? 'audio' : role),
    clips,
  }
}

function normalizeSession(session: PersistedSession): EditorSession {
  const sources = Array.isArray(session.sources)
    ? session.sources.map(normalizeSource)
    : []
  const sourceMap = new Map(sources.map((source) => [source.id, source]))
  const clipFadesCanonical = Number(session.version || 0) >= 3
  const tracks = Array.isArray(session.tracks)
    ? session.tracks.map((track) => normalizeTrack(track, sourceMap, clipFadesCanonical))
    : []

  return {
    id: String(session.id || makeId('session')),
    name: String(session.name || 'Untitled Session'),
    sourceTaskId: session.sourceTaskId ? String(session.sourceTaskId) : undefined,
    sourceResultDir: session.sourceResultDir ? String(session.sourceResultDir) : undefined,
    masterVolume: clamp(Number(session.masterVolume ?? 1), 0, 2),
    masterPan: clamp(Number(session.masterPan ?? 0), -1, 1),
    masterLimiter: session.masterLimiter ? normalizeMasterLimiter(session.masterLimiter) : undefined,
    pluginChain: normalizePluginChain(session.pluginChain),
    sources,
    tracks,
    createdAt: Number(session.createdAt || Date.now()),
    updatedAt: Number(session.updatedAt || Date.now()),
  }
}

const hasPeaks = (p?: number[]) => p !== undefined && p.length > 0 && !(p.length === 1 && p[0] === -1)

function hasRenderablePeaks(source: EditorSource) {
  return hasPeaks(source.peaks) && (source.channels < 2 || (source.channelPeaks?.length || 0) >= 2)
}

function cachedPeaksMatchSource(source: EditorSource, peaks: LoadedWaveformPeaks) {
  return source.channels < 2 || peaks.channelPeaks.length >= 2
}

function sourceToExportAsset(source: EditorSource) {
  return {
    id: source.id,
    path: source.path,
    name: source.name,
    duration: source.duration,
    sampleRate: source.sampleRate,
    channels: source.channels,
    peaksPath: source.peaksPath || null,
    peaks: [],
  }
}

function runLimited<T>(items: T[], limit: number, runner: (item: T) => Promise<void>) {
  let index = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const item = items[index]
      index += 1
      await runner(item)
    }
  })
  return Promise.all(workers)
}

function trackToExportTrack(track: EditorTrack, sources: Map<string, EditorSource>) {
  return {
    id: track.id,
    sourceId: track.sourceId,
    name: track.name,
    type: track.role,
    volume: track.volume,
    pan: track.pan,
    muted: track.muted,
    solo: track.solo,
    clips: clipsForTrack(track, sources),
  }
}

export const useEditorStore = defineStore('editor', () => {
  const session = ref<EditorSession | null>(null)
  const loading = ref(false)
  const saving = ref(false)
  const exporting = ref(false)
  const exportCancelling = ref(false)
  const exportProgress = ref<EditorExportProgress | null>(null)
  const lastExport = ref<ExportResult | null>(null)
  const lastError = ref<string | null>(null)
  const pluginStateDirty = ref(false)
  const pluginStateError = ref<string | null>(null)
  const pluginStateUnavailable = ref(false)
  const selectedTrackId = ref<string | null>(null)
  const selectedClipId = ref<string | null>(null)
  const clipClipboard = ref<EditorClip | null>(null)
  const pixelsPerSecond = ref(96)
  const exportFormats = ref<EditorExportFormat[]>(['wav'])
  const projectSummaries = ref<EditorProjectSummary[]>([])

  const undoStack = ref<HistorySnapshot[]>([])
  const redoStack = ref<HistorySnapshot[]>([])
  const interactionDepth = ref(0)
  let interactionStart: HistorySnapshot | null = null
  let lastHistoryMerge: { key: string; time: number } | null = null
  // Reimport can reuse an ID while an older waveform request is still running.
  const pendingPeaks = new Map<EditorSource, Promise<EditorSource | null>>()
  // Keep cache metadata out of project files and undo snapshots.
  const waveformInfo = new WeakMap<EditorSource, WaveformInfo>()
  const probedFiles = new WeakMap<EditorSource, WaveformSourceStamp>()

  function sameFile(a: WaveformSourceStamp | undefined, b: WaveformSourceStamp) {
    return a && a.sourceSize !== undefined && a.sourceMtimeNs !== undefined
      && a.sourceSize === b.sourceSize && a.sourceMtimeNs === b.sourceMtimeNs
  }

  // MP3 and Opus container durations can include padding beyond the decoded frames.
  // Reuse the measured duration only for the file that produced these peaks.
  function currentWaveform(source: EditorSource, metadata: AudioMetadata) {
    const info = waveformInfo.get(source)
    return sameFile(info, metadata) ? info : undefined
  }

  function applyWaveform(source: EditorSource, data: LoadedWaveformPeaks | WaveformPeaks) {
    source.peaks = data.peaks?.length ? data.peaks : [-1]
    source.channelPeaks = data.channelPeaks || []
    waveformInfo.set(source, { sourceSize: data.sourceSize, sourceMtimeNs: data.sourceMtimeNs, duration: data.duration })
  }

  function sourceAudioRevision(path: string) {
    return audioRevisionFor(session.value, path)
  }

  function invalidateSourceAudio(path: string) {
    invalidateWaveformDetail(path)
    if (session.value) advanceAudioRevision(session.value, path)
  }

  // Reserve the source while the picker is open, then its target while metadata is loading.
  const manualRelinks = new Map<EditorSource, string | null>()
  let pendingExport: PendingEditorExport | null = null
  let exportUnlisten: UnlistenFn | null = null
  let exportListenerPromise: Promise<void> | null = null
  let exportStartPromise: Promise<void> | null = null
  let exportCancelRequested = false
  let exportRenderController: AbortController | null = null
  let exportRequestSequence = 0
  let nativeRenderTaskId: string | null = null

  const canUndo = computed(() => interactionDepth.value === 0 && undoStack.value.length > 0)
  const canRedo = computed(() => interactionDepth.value === 0 && redoStack.value.length > 0)
  const masterVolume = computed(() => session.value?.masterVolume ?? 1)
  const masterPan = computed(() => session.value?.masterPan ?? 0)

  const sourceMap = computed(() => {
    const map = new Map<string, EditorSource>()
    session.value?.sources.forEach((source) => map.set(source.id, source))
    return map
  })

  const selectedTrack = computed(() => {
    if (!session.value || !selectedTrackId.value) return null
    return session.value.tracks.find((track) => track.id === selectedTrackId.value) || null
  })

  const selectedClip = computed(() => {
    const track = selectedTrack.value
    if (!track || !selectedClipId.value) return null
    return track.clips?.find((clip) => clip.id === selectedClipId.value) || null
  })

  const canCopyClip = computed(() => !!selectedClip.value && !interactionDepth.value)
  const canCutClip = computed(() => canCopyClip.value && !selectedClip.value?.locked)
  const pasteableClip = computed(() => {
    const clip = clipClipboard.value
    if (!clip) return null
    const source = sourceMap.value.get(clip.assetId)
    if (!source) return null
    return source.duration > 0 ? fitClipToSource(clip, source.duration) : clip
  })
  const canPasteClip = computed(() => (
    interactionDepth.value === 0 && selectedTrack.value !== null && pasteableClip.value !== null
  ))

  const selectedSource = computed(() => {
    const track = selectedTrack.value
    if (!track) return null
    return sourceMap.value.get(selectedClip.value?.assetId || '')
      || sourceMap.value.get(track.sourceId)
      || sourceMap.value.get(track.clips?.[track.clips.length - 1]?.assetId || '')
      || null
  })

  const stemTracks = computed(() => session.value?.tracks.filter((track) => track.role === 'stem') || [])
  const referenceTracks = computed(() => session.value?.tracks.filter((track) => track.role === 'reference') || [])
  const assetTree = computed<EditorAssetTreeNode[]>(() => {
    if (!session.value) return []
    const rootName = String(i18n.global.t('editor.assets'))
    const root: EditorAssetTreeNode = {
      key: '__root__',
      name: rootName,
      path: '',
      expanded: true,
      children: [],
      assets: [],
    }
    const folderMap = new Map<string, EditorAssetTreeNode>([[root.key, root]])

    const ensureFolder = (parts: string[]) => {
      let current = root
      let currentPath = ''
      for (const part of parts) {
        if (!part) continue
        currentPath = currentPath ? `${currentPath}/${part}` : part
        const key = `folder:${currentPath.toLowerCase()}`
        let next = folderMap.get(key)
        if (!next) {
          next = {
            key,
            name: part,
            path: currentPath,
            expanded: currentPath.split('/').length <= 1,
            children: [],
            assets: [],
          }
          folderMap.set(key, next)
          current.children.push(next)
        }
        current = next
      }
      return current
    }

    for (const source of session.value.sources) {
      const groupName = sourceDisplayGroup(source)
      const relative = String(source.relativePath || '').replace(/\\/g, '/')
      const parts = [groupName, ...relative.split('/').slice(0, -1).filter(Boolean)]
      ensureFolder(parts).assets.push(source)
    }

    const sortTree = (node: EditorAssetTreeNode) => {
      node.children.sort((a, b) => a.name.localeCompare(b.name))
      node.assets.sort((a, b) => a.name.localeCompare(b.name))
      node.children.forEach(sortTree)
    }
    sortTree(root)
    return root.children.length ? root.children : [{ ...root, name: rootName }]
  })

  const duration = computed(() => {
    return session.value ? timelineDuration(session.value.tracks, sourceMap.value) : 0
  })

  // The playback graph includes a provisional recording track. Saves and unrelated
  // mixer edits must only see committed tracks until capture actually starts.
  let recordingPreparation: {
    track: EditorTrack
    previousSelection: HistorySelection
    beforeDrag?: EditorTrack
  } | null = null

  function committedTracks(tracks: EditorTrack[]) {
    const pendingId = recordingPreparation?.track.id
    return (pendingId ? tracks.filter(track => track.id !== pendingId) : tracks).map(cloneTrack)
  }

  function committedSelection(): HistorySelection {
    if (recordingPreparation && selectedTrackId.value === recordingPreparation.track.id) {
      return recordingPreparation.previousSelection
    }
    return { selectedTrackId: selectedTrackId.value, selectedClipId: selectedClipId.value }
  }

  function restoreSelection(selection: HistorySelection) {
    selectedTrackId.value = selection.selectedTrackId
    selectedClipId.value = selectedTrack.value?.clips?.some(clip => clip.id === selection.selectedClipId) ? selection.selectedClipId : null
  }

  function toPersistedSession(project: EditorSession) {
    return {
      ...project,
      version: pluginProjectVersion(project),
      pluginChain: clonePluginChain(project.pluginChain),
      tracks: committedTracks(project.tracks),
      sources: project.sources.map((source) => ({
        ...source,
        peaks: [],
        channelPeaks: [],
      })),
    }
  }

  function snapshot(sourceId?: string): HistorySnapshot | null {
    if (!session.value) return null
    // A removal changes one asset. Keep unrelated imports, relinks and waveform caches live.
    const sources = session.value.sources
    const index = sourceId ? sources.findIndex(source => source.id === sourceId) : -1
    return {
      tracks: committedTracks(session.value.tracks),
      sourceChange: sourceId ? { id: sourceId, index, source: sources[index] } : undefined,
      masterVolume: session.value.masterVolume,
      masterPan: session.value.masterPan,
      masterLimiter: session.value.masterLimiter ? { ...session.value.masterLimiter } : undefined,
      pluginChain: clonePluginChain(session.value.pluginChain),
      ...committedSelection(),
    }
  }

  function applySnapshot(next: HistorySnapshot) {
    if (!session.value) return
    const change = next.sourceChange
    if (change) {
      const sources = session.value.sources
      if (change.source) {
        sources.splice(change.index, 0, change.source)
        // A background decode may have completed while the source was removed.
        if (!change.source.missing && !hasRenderablePeaks(change.source)) ensurePeaksInBackground(change.id)
      } else session.value.sources = sources.filter(source => source.id !== change.id)
    }
    // Relinking keeps the new source live when an earlier edit is undone or redone.
    const tracks = next.tracks.map(cloneTrack)
    const sources = sourceMap.value
    fitClipsToSources(tracks, id => sources.get(id)?.duration || undefined)
    session.value.tracks = tracks
    session.value.masterVolume = next.masterVolume
    session.value.masterPan = next.masterPan
    session.value.masterLimiter = next.masterLimiter ? { ...next.masterLimiter } : undefined
    session.value.pluginChain = clonePluginChain(next.pluginChain)
    restoreSelection(next)
  }

  function recordHistory(previous: HistorySnapshot) {
    undoStack.value.push(previous)
    redoStack.value = []
    lastHistoryMerge = null
  }

  function pushHistory(mergeKey?: string) {
    if (interactionDepth.value > 0) return
    const time = performance.now()
    const merges = mergeKey !== undefined && lastHistoryMerge?.key === mergeKey
      && time - lastHistoryMerge.time < HISTORY_MERGE_INTERVAL_MS
    if (!merges) {
      const previous = snapshot()
      if (previous) recordHistory(previous)
    }
    lastHistoryMerge = mergeKey === undefined ? null : { key: mergeKey, time }
  }

  function undo() {
    if (!session.value || !canUndo.value) return
    const previous = undoStack.value.pop()!
    const current = snapshot(previous.sourceChange?.id)
    lastHistoryMerge = null
    if (current) redoStack.value.push(current)
    applySnapshot(previous)
    scheduleSave()
  }

  function redo() {
    if (!session.value || !canRedo.value) return
    const next = redoStack.value.pop()!
    const current = snapshot(next.sourceChange?.id)
    lastHistoryMerge = null
    if (current) undoStack.value.push(current)
    applySnapshot(next)
    scheduleSave()
  }

  function beginInteraction() {
    if (!session.value) return
    if (interactionDepth.value === 0) {
      interactionStart = snapshot()
      if (recordingPreparation) recordingPreparation.beforeDrag = cloneTrack(recordingPreparation.track)
    }
    interactionDepth.value += 1
  }

  function commitInteraction(cancelled = false) {
    if (!interactionDepth.value) return
    interactionDepth.value -= 1
    if (interactionDepth.value > 0) return

    const previous = interactionStart
    interactionStart = null
    const current = snapshot()
    if (!previous || !current) return
    current.selectedTrackId = previous.selectedTrackId
    current.selectedClipId = previous.selectedClipId
    if (JSON.stringify(current) === JSON.stringify(previous)) return

    if (cancelled) applySnapshot(previous)
    else recordHistory(previous)
    scheduleSave()
  }

  function clearHistory() {
    undoStack.value = []
    redoStack.value = []
    interactionDepth.value = 0
    interactionStart = null
    lastHistoryMerge = null
  }

  let pluginSaveTimer: ReturnType<typeof setTimeout> | null = null
  let saveTimer: ReturnType<typeof setTimeout> | null = null
  let saveDrainTask: Promise<EditorSession | null> | null = null
  const pendingProjectSaves = new Map<string, PersistedSession>()
  const suspendedProjectSaves = new Set<string>()
  let discardingWindowChanges = false

  function queueSessionSave() {
    if (!session.value || discardingWindowChanges) return null
    const project = toPersistedSession(session.value)
    if (suspendedProjectSaves.has(project.id)) return null
    pendingProjectSaves.set(project.id, project)
    return project.id
  }

  async function capturePluginState(project: EditorSession, force = false, recovery = false) {
    try {
      // The host cannot load an audible offline source. Capture the surviving graph
      // so the project can still be saved before relinking, without replacing edited slots.
      const offline = project === session.value && missingSourcesInUse({ skipZeroGain: true }).length > 0
      return await snapshotPluginStates(project, { force, recovery: recovery || offline })
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : String(cause)
      const error = cause instanceof PluginHostDialogPendingError ? detail : String(i18n.global.t('editor.plugins.stateCaptureFailed', { detail }))
      if (session.value?.id === project.id || currentPluginSession()?.project === project) {
        pluginStateDirty.value = true
        pluginStateError.value = error
        if (!(cause instanceof PluginHostDialogPendingError)) lastError.value = error
      }
      if (cause instanceof PluginHostDialogPendingError) throw cause
      throw new Error(error)
    }
  }

  function schedulePluginStateSave(project: EditorSession, attempt = 0) {
    if (discardingWindowChanges) return
    if (pluginSaveTimer) clearTimeout(pluginSaveTimer)
    pluginSaveTimer = setTimeout(async () => {
      pluginSaveTimer = null
      if (session.value !== project) return
      try {
        await capturePluginState(project)
        if (discardingWindowChanges || session.value !== project) return
        queueSessionSave()
        await drainPendingSaves()
      } catch {
        // One automatic retry handles transient capture/storage failures; further retries are explicit.
        if (attempt === 0 && session.value === project) schedulePluginStateSave(project, 1)
      }
    }, attempt === 0 ? 900 : 2000)
  }

  let pendingDialogMessage: string | null = null
  const stopObservingPlugins = observePluginSession(host => {
    if (!host || host.project !== session.value) return
    pluginStateUnavailable.value = host.unavailable
    if (host.error) {
      pluginStateDirty.value = true
      pluginStateError.value = host.interactionRequired ? host.error : String(i18n.global.t('editor.plugins.stateCaptureFailed', { detail: host.error }))
      pendingDialogMessage = host.interactionRequired ? pluginStateError.value : null
      if (!host.interactionRequired) lastError.value = pluginStateError.value
      return
    }
    if (pendingDialogMessage) {
      if (pluginStateError.value === pendingDialogMessage) pluginStateError.value = null
      if (lastError.value === pendingDialogMessage) lastError.value = null
      pendingDialogMessage = null
    }
    if (host.dirty) {
      pluginStateDirty.value = true
      schedulePluginStateSave(host.project)
    }
  })
  watch(() => session.value?.id, () => { clipClipboard.value = null }, { flush: 'sync' })
  watch(() => session.value?.id, () => {
    pendingDialogMessage = null
    if (pluginSaveTimer) clearTimeout(pluginSaveTimer)
    pluginSaveTimer = null
    pluginStateDirty.value = false
    pluginStateError.value = null
    pluginStateUnavailable.value = false
  })
  onScopeDispose(() => {
    stopObservingPlugins()
    if (pluginSaveTimer) clearTimeout(pluginSaveTimer)
  })

  async function retryPluginStateSave() { return saveProject() }

  async function restoreSavedPluginSession() {
    const project = session.value
    if (!project) return
    const persisted = await invoke<PersistedSession>('load_editor_project', { projectId: project.id })
    if (session.value !== project) throw new Error(String(i18n.global.t('editor.plugins.stateCaptureSuperseded')))
    const savedSlots = projectPluginSlots(persisted)
    for (const slot of projectPluginSlots(project)) {
      const saved = savedSlots.find(item => item.id === slot.id && item.path === slot.path && item.pluginId === slot.pluginId)
      if (saved?.state !== undefined) slot.state = saved.state
      else delete slot.state
    }
    await reloadPluginSession(project)
    await saveProject()
  }


  async function releasePluginSession(project: EditorSession) {
    if (await unloadPendingPluginLoad(project.id)) return
    const host = currentPluginSession()
    if (host?.project.id !== project.id) return
    // A tempo-only preview or an unused preload has no plugin state to capture or persist.
    if ((!hasEditorPlugins(project) || host.preloaded) && !host.dirty && !host.error) {
      await drainPendingSaves()
      await unloadPluginSession(project.id)
      return
    }
    if (pluginSaveTimer) clearTimeout(pluginSaveTimer)
    pluginSaveTimer = null
    await capturePluginState(project, true)
    pendingProjectSaves.set(project.id, toPersistedSession(project))
    await drainPendingSaves()
    await unloadPluginSession(project.id)
  }

  async function drainPendingSaves() {
    if (discardingWindowChanges) return null
    if (saveDrainTask) return saveDrainTask
    const task = (async () => {
      saving.value = true
      try {
        while (pendingProjectSaves.size) {
          if (discardingWindowChanges) return null
          const next = pendingProjectSaves.entries().next().value as [string, PersistedSession] | undefined
          if (!next) break
          const [projectId, project] = next
          pendingProjectSaves.delete(projectId)
          try {
            const target = session.value?.id === projectId ? session.value : project
            if (hasEditorPlugins(target)) await capturePluginState(target)
            if (discardingWindowChanges) return null
            const captured = toPersistedSession(target)
            const result = await invoke<PersistedSession>('save_editor_project', { project: captured })
            if (session.value?.id === projectId) {
              if (result.updatedAt) session.value.updatedAt = Number(result.updatedAt)
              const host = currentPluginSession()
              pluginStateDirty.value = Boolean(host?.project === session.value && host.dirty)
              pluginStateError.value = null
              lastError.value = null
              if (!pluginStateDirty.value && pluginSaveTimer) { clearTimeout(pluginSaveTimer); pluginSaveTimer = null }
            }
          } catch (error) {
            // Keep a newer snapshot if edits arrived while this save was in flight.
            if (!discardingWindowChanges && !pendingProjectSaves.has(projectId)) pendingProjectSaves.set(projectId, toPersistedSession(session.value?.id === projectId ? session.value : project))
            const detail = error instanceof Error ? error.message : String(error)
            if (!(error instanceof PluginHostDialogPendingError)) lastError.value = detail
            if (session.value?.id === projectId && hasEditorPlugins(project)) {
              pluginStateDirty.value = true
              pluginStateError.value = detail
            }
            throw error
          }
        }
        return session.value
      } finally {
        saving.value = false
      }
    })()
    saveDrainTask = task
    try {
      return await task
    } finally {
      if (saveDrainTask === task) saveDrainTask = null
    }
  }

  function scheduleSave() {
    if (!queueSessionSave()) return
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = setTimeout(() => {
      saveTimer = null
      void drainPendingSaves().catch(() => undefined)
    }, AUTO_SAVE_DELAY)
  }

  async function flushSave() {
    queueSessionSave()
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null }
    if (pluginSaveTimer) { clearTimeout(pluginSaveTimer); pluginSaveTimer = null }
    const host = currentPluginSession()
    if (host && host.project !== session.value && (host.dirty || host.error)) await releasePluginSession(host.project)
    if (session.value && hasEditorPlugins(session.value)) await capturePluginState(session.value, true)
    return drainPendingSaves()
  }

  // The store outlives the editor route. Keeping persistence here ensures a
  // delayed autosave is still flushed when the user closes from another page.
  onScopeDispose(registerWindowCloseGuard(async () => {
    const closingProject = session.value
    try {
      await flushSave()
      const host = currentPluginSession()
      if (host?.project === closingProject) await unloadPluginSession(host.project.id)
      else if (host) await releasePluginSession(host.project)
    } catch (cause) {
      throw new WindowClosePersistenceError(cause, async () => {
        if (session.value !== closingProject) throw new Error(String(i18n.global.t('editor.plugins.stateCaptureSuperseded')))
        discardingWindowChanges = true
        try {
          if (saveTimer) { clearTimeout(saveTimer); saveTimer = null }
          if (pluginSaveTimer) { clearTimeout(pluginSaveTimer); pluginSaveTimer = null }
          await saveDrainTask?.catch(() => undefined)
          if (session.value !== closingProject) throw new Error(String(i18n.global.t('editor.plugins.stateCaptureSuperseded')))
          const host = currentPluginSession()
          if (host && host.project !== closingProject) throw new Error(String(i18n.global.t('editor.plugins.stateCaptureSuperseded')))
          if (host) await unloadPluginSession(host.project.id, { discardUnsaved: true })
          pendingProjectSaves.clear()
        } finally {
          discardingWindowChanges = false
        }
      })
    }
  }, -100))

  onScopeDispose(registerWindowCloseGuard(async () => {
    if (exporting.value) await cancelExport()
  }, 100))

  function selectTrack(trackId: string | null, selectFirstClip = true) {
    selectedTrackId.value = trackId
    const track = session.value?.tracks.find((item) => item.id === trackId)
    if (!selectFirstClip) {
      selectedClipId.value = null
    } else if (!track?.clips?.some((clip) => clip.id === selectedClipId.value)) {
      selectedClipId.value = track?.clips?.[0]?.id || null
    }
  }

  function selectClip(trackId: string, clipId: string) {
    const track = session.value?.tracks.find((item) => item.id === trackId)
    if (!track?.clips?.some((clip) => clip.id === clipId)) return
    selectedTrackId.value = trackId
    selectedClipId.value = clipId
  }

  async function requestProjectFromTask(task: SeparationTask) {
    const outputs = task.outputs.filter(isAudioOutput)
    if (task.outputs.length && !outputs.length) throw new Error(i18n.global.t('editor.importEmpty'))
    return invoke<PersistedSession>('create_editor_project_from_task', {
      payload: {
        taskId: task.id,
        input: task.input,
        outputDir: task.output,
        outputs,
      },
    })
  }

  async function createFromTask(task: SeparationTask) {
    loading.value = true
    lastError.value = null
    try {
      const result = await requestProjectFromTask(task)
      session.value = normalizeSession(result)
      selectTrack(session.value.tracks[0]?.id || null)
      await hydratePeaksFromCache(session.value.id)
      const metadataChanged = await hydrateSourceMetadataState(session.value.id)
      clearHistory()
      const currentProjectId = session.value.id
      if (metadataChanged) await saveProject()
      hydrateSessionSourcesInBackground(currentProjectId)
      return session.value
    } catch (error) {
      lastError.value = error instanceof Error ? error.message : String(error)
      throw error
    } finally {
      loading.value = false
    }
  }

  async function openProjectWindow(projectId: string) {
    return invoke('open_editor_window', { payload: { projectId } })
  }

  async function projectExists(projectId: string) {
    return invoke<boolean>('editor_project_exists', { projectId })
  }

  async function ensureProjectForTask(task: SeparationTask, options?: { loadIntoSession?: boolean }) {
    const loadIntoSession = options?.loadIntoSession ?? true
    const projectId = projectIdForTaskId(task.id)
    const exists = await projectExists(projectId)
    if (exists) {
      return { id: projectId }
    }
    if (!loadIntoSession) {
      const result = await requestProjectFromTask(task)
      const normalized = normalizeSession(result)
      return { id: normalized.id }
    }
    return createFromTask(task)
  }

  async function listProjects() {
    const result = await invoke<EditorProjectSummary[]>('list_editor_projects')
    projectSummaries.value = [...(result || [])].sort((a, b) => b.updatedAt - a.updatedAt)
    return projectSummaries.value
  }

  async function refreshProjects() {
    return listProjects()
  }

  // Keep this interface for the future import-first editor flow. The visible
  // blank-project entry is hidden until external audio import has clear UI.
  async function createBlankProject(name?: string) {
    const locale = getCurrentLocale()
    const result = await invoke<PersistedSession>('create_blank_editor_project', {
      payload: {
        name: name?.trim() || blankProjectName(),
        locale,
      },
    })
    const normalized = normalizeSession(result)
    const summary: EditorProjectSummary = {
      id: normalized.id,
      name: normalized.name,
      sourceTaskId: normalized.sourceTaskId,
      sourceResultDir: normalized.sourceResultDir,
      createdAt: normalized.createdAt,
      updatedAt: normalized.updatedAt,
      type: normalized.sourceTaskId ? 'task' : 'blank',
    }
    projectSummaries.value = [summary, ...projectSummaries.value.filter((item) => item.id !== summary.id)]
      .sort((a, b) => b.updatedAt - a.updatedAt)
    return normalized
  }

  async function deleteProject(projectId: string) {
    // Serialize deletion after queued writes so a delayed autosave cannot
    // recreate the project after the backend removes it.
    await drainPendingSaves()
    suspendedProjectSaves.add(projectId)
    pendingProjectSaves.delete(projectId)
    let result: boolean
    try {
      result = await invoke<boolean>('delete_editor_project', { projectId })
    } catch (error) {
      suspendedProjectSaves.delete(projectId)
      if (session.value?.id === projectId) scheduleSave()
      throw error
    }
    projectSummaries.value = projectSummaries.value.filter((item) => item.id !== projectId)
    if (session.value?.id === projectId) {
      session.value = null
      selectedTrackId.value = null
      selectedClipId.value = null
      clearHistory()
    }
    suspendedProjectSaves.delete(projectId)
    return result
  }

  async function deleteProjectsForTasks(taskIds: string[]) {
    const uniqueTaskIds = [...new Set(taskIds.map(id => id.trim()).filter(Boolean))]
    const projectIds = uniqueTaskIds.map(projectIdForTaskId)
    const emptyResult = (): EditorProjectCleanupResult => ({
      deletedProjectIds: [],
      missingProjectIds: [],
      blockedProjectIds: [],
      failedProjectIds: [],
    })
    if (!projectIds.length) return emptyResult()
    if (!isTauriRuntime()) {
      return { ...emptyResult(), missingProjectIds: projectIds }
    }

    await drainPendingSaves()
    projectIds.forEach((projectId) => {
      suspendedProjectSaves.add(projectId)
      pendingProjectSaves.delete(projectId)
    })
    try {
      const result = await invoke<EditorProjectCleanupResult>('delete_editor_projects_for_tasks', {
        taskIds: uniqueTaskIds,
      })
      const removedProjectIds = new Set([
        ...(result.deletedProjectIds || []),
        ...(result.missingProjectIds || []),
      ])
      projectSummaries.value = projectSummaries.value.filter(item => !removedProjectIds.has(item.id))
      if (session.value && removedProjectIds.has(session.value.id)) clearSession()
      return {
        deletedProjectIds: result.deletedProjectIds || [],
        missingProjectIds: result.missingProjectIds || [],
        blockedProjectIds: result.blockedProjectIds || [],
        failedProjectIds: result.failedProjectIds || [],
      }
    } finally {
      projectIds.forEach(projectId => suspendedProjectSaves.delete(projectId))
    }
  }

  async function listOpenProjectsForTasks(taskIds: string[]) {
    const uniqueTaskIds = [...new Set(taskIds.map(id => id.trim()).filter(Boolean))]
    if (!uniqueTaskIds.length || !isTauriRuntime()) return []
    const backendOpenProjectIds = await invoke<string[]>('list_open_editor_projects_for_tasks', {
      taskIds: uniqueTaskIds,
    })
    return [...new Set(backendOpenProjectIds || [])]
  }

  async function listOrphanedProjects(activeTaskIds: string[]) {
    if (!isTauriRuntime()) return [] as OrphanedEditorProject[]
    return invoke<OrphanedEditorProject[]>('list_orphaned_editor_projects', {
      activeTaskIds: [...new Set(activeTaskIds.map(id => id.trim()).filter(Boolean))],
    })
  }

  async function deleteOrphanedProjects(activeTaskIds: string[], confirmedProjects: Record<string, string>) {
    const emptyResult = (): EditorProjectCleanupResult => ({
      deletedProjectIds: [],
      missingProjectIds: [],
      blockedProjectIds: [],
      failedProjectIds: [],
    })
    if (!isTauriRuntime()) return emptyResult()
    const projectIds = Object.keys(confirmedProjects)
    if (!projectIds.length) return emptyResult()
    await drainPendingSaves()
    projectIds.forEach((projectId) => {
      suspendedProjectSaves.add(projectId)
      pendingProjectSaves.delete(projectId)
    })
    try {
      const result = await invoke<EditorProjectCleanupResult>('delete_orphaned_editor_projects', {
        confirmedProjects,
        activeTaskIds: [...new Set(activeTaskIds.map(id => id.trim()).filter(Boolean))],
      })
      const removedProjectIds = new Set([
        ...(result.deletedProjectIds || []),
        ...(result.missingProjectIds || []),
      ])
      projectSummaries.value = projectSummaries.value.filter(item => !removedProjectIds.has(item.id))
      if (session.value && removedProjectIds.has(session.value.id)) clearSession()
      return {
        deletedProjectIds: result.deletedProjectIds || [],
        missingProjectIds: result.missingProjectIds || [],
        blockedProjectIds: result.blockedProjectIds || [],
        failedProjectIds: result.failedProjectIds || [],
      }
    } finally {
      projectIds.forEach(projectId => suspendedProjectSaves.delete(projectId))
    }
  }

  function clearSession() {
    session.value = null
    selectedTrackId.value = null
    selectedClipId.value = null
    clearHistory()
  }

  async function loadProject(projectId: string) {
    loading.value = true
    lastError.value = null
    try {
      const result = await invoke<PersistedSession>('load_editor_project', { projectId })
      session.value = normalizeSession(result)
      await hydratePeaksFromCache(session.value.id)
      const metadataChanged = await hydrateSourceMetadataState(session.value.id)
      selectTrack(session.value.tracks[0]?.id || null)
      clearHistory()
      const currentProjectId = session.value.id
      if (metadataChanged) await saveProject()
      hydrateSessionSourcesInBackground(currentProjectId)
      return session.value
    } catch (error) {
      lastError.value = error instanceof Error ? error.message : String(error)
      throw error
    } finally {
      loading.value = false
    }
  }

  async function saveProject() {
    if (!queueSessionSave() && !pendingProjectSaves.size) return null
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null }
    if (pluginSaveTimer) { clearTimeout(pluginSaveTimer); pluginSaveTimer = null }
    const host = currentPluginSession()
    if (host && host.project !== session.value && (host.dirty || host.error)) await releasePluginSession(host.project)
    if (session.value && hasEditorPlugins(session.value)) await capturePluginState(session.value, true)
    return drainPendingSaves()
  }

  async function getMetadata(path: string) {
    return invoke<AudioMetadata>('get_audio_metadata', { payload: { path } })
  }

  function hasUsableAudioMetadata(metadata: AudioMetadata | EditorSource | null | undefined) {
    return Boolean(metadata && [metadata.duration, metadata.sampleRate, metadata.channels]
      .every((value) => Number.isFinite(value) && value > 0))
  }

  function measuredDuration(source: EditorSource, duration: number) {
    return source.sampleRate > 0 && Math.abs(source.duration - duration) * source.sampleRate < 0.5
      ? source.duration : duration
  }

  function checkedMetadataDuration(
    source: EditorSource,
    metadata: AudioMetadata,
    current: WaveformInfo | undefined,
    mode: 'metadata' | 'reimport',
  ) {
    const measured = measuredDuration(source, current?.duration || metadata.duration)
    // Re-adding the same file must keep the same padding policy as reopening it.
    const decoded = current?.duration && measuredDuration(source, metadata.duration) >= source.duration
    return checkedSourceDuration(source, measured, decoded ? 'decoded' : mode)
  }

  function checkedSourceDuration(
    source: EditorSource,
    duration: number,
    mode: 'metadata' | 'decoded' | 'reimport',
    tracks = session.value?.tracks,
  ) {
    if (!duration) return source.duration
    if (!tracks || duration >= source.duration) return duration
    // Undo can restore a clip even when no current track references the file.
    // Resolve encoder padding before accepting a shorter decoded duration.
    const lostSamples = (source.duration - duration) * source.sampleRate
    if (mode === 'decoded' && /\.(mp3|opus|ogg|aac|m4a)$/i.test(source.path)
      && lostSamples > 0 && lostSamples <= 2 * 1152 && coversClipStarts(tracks, source.id, duration)) {
      return source.duration
    }
    // Only an explicit reimport may trim existing clips to fit the replacement.
    const covers = mode === 'reimport' ? coversClipStarts : coversClipEnds
    if (covers(tracks, source.id, duration)) return duration
    if (!source.missing) clearReplacedAudio(source)
    source.missing = true
    return null
  }

  function clearReplacedAudio(source: EditorSource) {
    invalidateSourceAudio(source.path)
    pendingPeaks.delete(source)
    waveformInfo.delete(source)
    source.peaksPath = null
    source.peaks = []
    source.channelPeaks = []
  }

  // Opening a project can still be probing the old file when the user reimports it.
  function sourceReadGuard(source: EditorSource) {
    const path = source.path
    const revision = sourceAudioRevision(path)
    return () => sourceMap.value.get(source.id) === source && source.path === path && sourceAudioRevision(path) === revision
  }

  // `refresh` rebuilds through the worker, which reuses its cache only while the file is unchanged.
  async function ensurePeaks(sourceId: string, { refresh = false } = {}) {
    if (!session.value) return null
    const source = session.value.sources.find((item) => item.id === sourceId)
    if (!source || source.missing || (!refresh && hasRenderablePeaks(source))) return source || null

    if (refresh) clearReplacedAudio(source)
    const isCurrent = sourceReadGuard(source)
    const pending = pendingPeaks.get(source)
    if (pending) return pending
    const projectId = session.value.id
    const task = (async () => {
      try {
        const result = await invoke<WaveformPeaks>('generate_waveform_peaks', {
          payload: {
            projectId,
            path: source.path,
            resolution: WAVEFORM_FULL_RESOLUTION,
          },
        })
        if (!isCurrent()) return source
        const decoded = sameFile(probedFiles.get(source), result)
        const duration = checkedSourceDuration(source, measuredDuration(source, result.duration), decoded ? 'decoded' : 'metadata')
        if (duration === null) return source
        applyWaveform(source, result)
        source.peaksPath = result.peaksPath
        source.duration = duration
        source.sampleRate = Number(result.sampleRate || source.sampleRate)
        source.channels = Number(result.channels || source.channels)
        return source
      } catch {
        if (isCurrent()) source.peaks = [-1]
        return source
      }
    })().finally(() => {
      if (pendingPeaks.get(source) === task) pendingPeaks.delete(source)
    })
    pendingPeaks.set(source, task)
    return task
  }

  function ensurePeaksInBackground(sourceId: string, options?: { refresh?: boolean }) {
    void ensurePeaks(sourceId, options)
      .then(() => {
        if (!session.value) return
        scheduleSave()
      })
      .catch(() => {})
  }

  async function ensurePeaksForAllSources(projectId = session.value?.id || '') {
    if (!session.value || !projectId || session.value.id !== projectId) return
    const sources = [...session.value.sources]
    await runLimited(sources, 2, async (source) => {
      if (!session.value || session.value.id !== projectId) return
      if (hasPeaks(source.peaks)) return
      await ensurePeaks(source.id)
    })
  }

  function hydrateSessionSourcesInBackground(projectId: string) {
    void hydrateSessionSources(projectId)
      .then((changed) => {
        if (!changed) return
        if (session.value?.id !== projectId) return
        void saveProject()
      })
      .catch(() => {})
  }

  function applySourceMetadata(source: EditorSource, metadata: AudioMetadata | null) {
    if (!metadata) {
      source.missing = true
      return
    }
    const current = currentWaveform(source, metadata)
    const duration = checkedMetadataDuration(source, metadata, current, 'metadata')
    if (duration === null) return
    if (!current && (
      (waveformInfo.has(source) && metadata.sourceMtimeNs !== undefined)
      || (duration > 0 && Math.abs(duration - source.duration) * metadata.sampleRate >= 0.5)
    )) clearReplacedAudio(source)
    probedFiles.set(source, metadata)
    source.missing = false
    source.name = metadata.name || source.name
    source.duration = duration
    source.sampleRate = Number(metadata.sampleRate || source.sampleRate)
    const peakChannels = source.channelPeaks?.filter(channel => channel.length).length || 0
    source.channels = Math.max(Number(metadata.channels || source.channels || 0), peakChannels)
  }

  async function hydrateSourceMetadataState(projectId = session.value?.id || '') {
    if (!session.value || !projectId || session.value.id !== projectId) return false

    let changed = false
    const sources = [...session.value.sources]

    await runLimited(sources, 4, async (source) => {
      if (!session.value || session.value.id !== projectId) return
      const before = {
        name: source.name,
        duration: source.duration,
        sampleRate: source.sampleRate,
        channels: source.channels,
        missing: Boolean(source.missing),
      }
      const isCurrent = sourceReadGuard(source)
      const metadata = await getMetadata(source.path).catch(() => null)
      if (!isCurrent()) return
      applySourceMetadata(source, metadata)
      if (
        source.name !== before.name
        || source.duration !== before.duration
        || source.sampleRate !== before.sampleRate
        || source.channels !== before.channels
        || Boolean(source.missing) !== before.missing
      ) {
        changed = true
      }
    })

    return changed
  }

  async function hydrateSessionSources(projectId = session.value?.id || '') {
    if (!session.value || !projectId || session.value.id !== projectId) return false

    let changed = false
    const sources = [...session.value.sources]

    await runLimited(sources, 2, async (source) => {
      if (!session.value || session.value.id !== projectId) return

      const before = {
        name: source.name,
        duration: source.duration,
        sampleRate: source.sampleRate,
        channels: source.channels,
        peaksPath: source.peaksPath || null,
        peaksCount: source.peaks?.length || 0,
        missing: Boolean(source.missing),
      }

      const isCurrent = sourceReadGuard(source)
      const metadata = await getMetadata(source.path).catch(() => null)
      if (!isCurrent()) return
      applySourceMetadata(source, metadata)
      if (!source.missing && !hasPeaks(source.peaks)) {
        await ensurePeaks(source.id)
      }

      if (
        source.name !== before.name
        || source.duration !== before.duration
        || source.sampleRate !== before.sampleRate
        || source.channels !== before.channels
        || (source.peaksPath || null) !== before.peaksPath
        || (source.peaks?.length || 0) !== before.peaksCount
        || Boolean(source.missing) !== before.missing
      ) {
        changed = true
      }
    })

    return changed
  }

  async function hydratePeaksFromCache(projectId = session.value?.id || '') {
    if (!session.value || !projectId || session.value.id !== projectId) return
    const sources = [...session.value.sources]
    await Promise.allSettled(sources.map(async (source) => {
      if (hasRenderablePeaks(source)) return
      const isCurrent = sourceReadGuard(source)
      const cachedPeaks = await loadPeaksFromCache(source.peaksPath, source.path)
      if (isCurrent() && cachedPeaks?.peaks.length && cachedPeaksMatchSource(source, cachedPeaks)) {
        applyWaveform(source, cachedPeaks)
      }
    }))
  }

  async function addReferenceSourceByPath(path: string) {
    if (!session.value) throw new Error('Editor session is not loaded')
    const source = await ensureSourceByPath(path, {
      originKind: 'external',
      originRoot: path.replace(/[/\\][^/\\]+$/, '') || null,
      relativePath: fileName(path),
    })
    addTrackFromSourceId(source.id)
    return source
  }

  function referenceIdForImport(pathKey: string, duration: number) {
    // Reimport makes the reference live independently of its previous removal.
    // Keep its ID for older track snapshots, but undo/redo must now only change tracks.
    for (let index = undoStack.value.length - 1; index >= 0; index--) {
      const snapshot = undoStack.value[index]
      const removed = snapshot.sourceChange?.source
      if (removed?.role === 'reference' && normalizePathKey(removed.path) === pathKey) {
        // An undo must still be able to restore the original clips if the replacement is too short.
        if (checkedSourceDuration(removed, duration, 'reimport', snapshot.tracks) === null) {
          throw new Error(String(i18n.global.t('editor.assetReimportTooShort')))
        }
        invalidateSourceAudio(removed.path)
        delete snapshot.sourceChange
        return removed.id
      }
    }
    return makeId('source')
  }

  async function ensureSourceByPath(path: string, options?: Partial<EditorSource>) {
    if (!session.value) throw new Error('Editor session is not loaded')
    const targetSession = session.value
    const normalized = normalizePathKey(path)
    const metadata = await getMetadata(path)
    if (session.value !== targetSession) throw new Error('Editor project changed during asset import')
    if (!hasUsableAudioMetadata(metadata)) throw new Error(String(i18n.global.t('editor.assetMetadataInvalid')))
    const existing = targetSession.sources.find((source) => normalizePathKey(source.path) === normalized)
    if (existing) {
      // The file at this path may have been replaced since the asset was first imported.
      const current = currentWaveform(existing, metadata)
      const duration = checkedMetadataDuration(existing, metadata, current, 'reimport')
      if (duration === null) {
        scheduleSave()
        throw new Error(String(i18n.global.t('editor.assetReimportTooShort')))
      }
      const sampleRate = Number(metadata.sampleRate)
      const channels = Number(metadata.channels)
      // Durations stored by older projects can differ from a fresh probe by less than a sample.
      const durationChanged = Math.abs(existing.duration - duration) * Math.max(sampleRate, 1) >= 0.5
      if (durationChanged || existing.sampleRate !== sampleRate || existing.channels !== channels) {
        existing.duration = duration
        existing.sampleRate = sampleRate
        existing.channels = channels
        fitClipsToSource(session.value.tracks, existing)
        scheduleSave()
      }
      probedFiles.set(existing, metadata)
      existing.missing = false
      if (current && hasRenderablePeaks(existing)) invalidateSourceAudio(existing.path)
      else ensurePeaksInBackground(existing.id, { refresh: true })
      return existing
    }
    const source: EditorSource = {
      id: referenceIdForImport(normalized, metadata.duration),
      role: 'reference',
      stemKey: null,
      path,
      name: metadata.name || fileName(path),
      duration: Number(metadata.duration || 0),
      sampleRate: Number(metadata.sampleRate || 0),
      channels: Number(metadata.channels || 0),
      peaksPath: null,
      peaks: [],
      originKind: options?.originKind || 'external',
      originRoot: options?.originRoot ? String(options.originRoot) : null,
      relativePath: options?.relativePath ? String(options.relativePath) : fileName(path),
      missing: !metadata || Boolean(options?.missing),
    }
    const index = session.value.sources.push(source) - 1
    probedFiles.set(session.value.sources[index], metadata)
    if (!source.missing) ensurePeaksInBackground(source.id)
    scheduleSave()
    return source
  }

  function addTrackFromSourceId(sourceId: string) {
    if (!session.value) throw new Error('Editor session is not loaded')
    const source = session.value.sources.find((item) => item.id === sourceId)
    if (!source) throw new Error('Source asset not found')

    const track = createReferenceTrack(source, normalizeClip({
      id: makeId('clip'),
      assetId: source.id,
      duration: source.duration,
    }, source))
    pushHistory()
    session.value.tracks.push(track)
    selectTrack(track.id)
    scheduleSave()
    return track
  }

  function createReferenceTrack(source: EditorSource, clip: EditorClip): EditorTrack {
    return {
      id: makeId('track'),
      sourceId: source.id,
      role: 'reference',
      name: stripExt(source.name),
      color: duplicatedTrackColor(source),
      volume: 1,
      pan: 0,
      muted: false,
      solo: false,
      fadeIn: clip.fadeIn,
      fadeOut: clip.fadeOut,
      type: 'reference',
      clips: [clip],
    }
  }

  function newRecordingTrack(tracks: readonly EditorTrack[]): EditorTrack {
    const index = tracks.filter(track => track.role === 'recording').length + 1
    return {
      id: makeId('track'),
      sourceId: '',
      role: 'recording',
      type: 'recording',
      name: String(i18n.global.t('editor.recordingTrackName', { index })),
      autoName: true,
      color: trackColor('recording'),
      volume: 1,
      pan: 0,
      muted: false,
      solo: false,
      fadeIn: 0,
      fadeOut: 0,
      clips: [],
    }
  }

  function addEmptyTrack() {
    if (!session.value) throw new Error('Editor session is not loaded')
    pushHistory()
    const track: EditorTrack = {
      id: makeId('track'),
      sourceId: '',
      role: 'reference',
      type: 'audio',
      name: String(i18n.global.t('editor.emptyTrackName', { index: session.value.tracks.length + 1 })),
      autoName: false,
      color: trackColor('reference'),
      volume: 1,
      pan: 0,
      muted: false,
      solo: false,
      fadeIn: 0,
      fadeOut: 0,
      clips: [],
    }
    session.value.tracks.push(track)
    selectTrack(track.id)
    scheduleSave()
    return track
  }

  // The native graph needs the target before playback starts. Commit the edit only once
  // the input and accompaniment are ready, without undoing unrelated changes on failure.
  function prepareRecordingTrack() {
    const project = session.value
    if (!project) throw new Error('Editor session is not loaded')
    const previousSelection = committedSelection()
    const track = newRecordingTrack(project.tracks)
    recordingPreparation = { track, previousSelection }
    project.tracks.push(track)
    return {
      track,
      commit() {
        if (interactionStart) {
          // Start the track's undo step before the drag, then keep it in the drag's baseline.
          // Neither undo should restore a volume sampled halfway through the gesture.
          recordHistory(interactionStart)
          interactionStart = {
            ...interactionStart,
            tracks: [...interactionStart.tracks, recordingPreparation?.beforeDrag ?? cloneTrack(track)],
            selectedTrackId: track.id,
            selectedClipId: null,
          }
        } else pushHistory()
        recordingPreparation = null
        selectTrack(track.id)
        scheduleSave()
      },
      cancel() {
        recordingPreparation = null
        const index = project.tracks.indexOf(track)
        if (index < 0 || track.clips?.length || track.pluginChain?.length) return
        project.tracks.splice(index, 1)
        if (project === session.value && selectedTrackId.value === track.id) restoreSelection(previousSelection)
      },
    }
  }

  function addRecordingTrack() {
    if (!session.value) throw new Error('Editor session is not loaded')
    pushHistory()
    const track = newRecordingTrack(session.value.tracks)
    session.value.tracks.push(track)
    selectTrack(track.id)
    scheduleSave()
    return track
  }

  async function addRecordingClip(
    trackId: string,
    recording: AudioMetadata,
    start: number,
  ) {
    if (!session.value) throw new Error('Editor session is not loaded')
    const source: EditorSource = {
      id: makeId('source'),
      role: 'recording',
      stemKey: null,
      path: recording.path,
      name: recording.name || fileName(recording.path),
      duration: Math.max(0, Number(recording.duration || 0)),
      sampleRate: Math.max(0, Number(recording.sampleRate || 0)),
      channels: Math.max(1, Number(recording.channels || 1)),
      peaksPath: null,
      peaks: [],
      channelPeaks: [],
      originKind: 'recording',
      relativePath: `recordings/${recording.name || fileName(recording.path)}`,
      missing: false,
    }
    const clip = normalizeClip({
      id: makeId('clip'),
      assetId: source.id,
      start: Math.max(0, Number(start || 0)),
      duration: source.duration,
    }, source)
    const target = session.value.tracks.find(item => item.id === trackId)
    const lockedOverlap = hasLockedClipInRange(target?.clips || [], clip.start, clip.duration)
    const activeInteraction = interactionStart
    if (activeInteraction) recordHistory(activeInteraction)
    else pushHistory()
    const createdTrack = !target || lockedOverlap
    let track = target
    if (createdTrack) {
      track = newRecordingTrack(session.value.tracks)
      session.value.tracks.push(track)
    }
    session.value.sources.push(source)
    track!.role = 'recording'
    track!.type = 'recording'
    track!.sourceId = source.id
    const currentClips = track!.clips || []
    track!.clips = [
      ...overwriteClipsInRange(currentClips, clip.start, clip.duration, () => makeId('clip')),
      clip,
    ].sort((left, right) => left.start - right.start)
    syncSingleClipFadeCompatibility(track!)
    if (activeInteraction) {
      // Keep the recording take in its own undo step and include it in the active drag's baseline
      // so committing or cancelling the drag never merges or drops the recorded clip.
      const nextBaselineTracks = createdTrack
        ? [...activeInteraction.tracks, cloneTrack(track!)]
        : activeInteraction.tracks.map(baseline => {
          if (baseline.id !== track!.id) return baseline
          const updated = cloneTrack(baseline)
          updated.role = 'recording'
          updated.type = 'recording'
          updated.sourceId = source.id
          updated.clips = [
            ...overwriteClipsInRange(updated.clips || [], clip.start, clip.duration, () => makeId('clip')),
            { ...clip },
          ].sort((left, right) => left.start - right.start)
          syncSingleClipFadeCompatibility(updated)
          return updated
        })
      interactionStart = {
        ...activeInteraction,
        tracks: nextBaselineTracks,
        selectedTrackId: track!.id,
        selectedClipId: clip.id,
      }
    }
    selectClip(track!.id, clip.id)
    scheduleSave()
    ensurePeaksInBackground(source.id)
    return { source, lockedOverlap }
  }

  async function scanAssets(paths: string[], options?: { addTracks?: boolean }) {
    if (!session.value) throw new Error('Editor session is not loaded')
    const targetSession = session.value
    const imported = await invoke<ImportEditorAssetsResult>('import_editor_assets', {
      projectId: targetSession.id,
      paths,
    })
    if (session.value !== targetSession) throw new Error('Editor project changed during asset import')
    const sourcePaths = new Map<string, string>()
    const warnings = [...(imported.warnings || [])]
    for (const asset of imported.files || []) {
      if (session.value !== targetSession) throw new Error('Editor project changed during asset import')
      try {
        const source = await ensureSourceByPath(asset.path, {
          originKind: asset.originKind,
          originRoot: asset.originRoot || null,
          relativePath: asset.relativePath || fileName(asset.path),
          missing: asset.missing,
        })
        if (source.missing || !hasUsableAudioMetadata(source)) {
          throw new Error(String(i18n.global.t('editor.assetMetadataInvalid')))
        }
        if (!sourcePaths.has(source.id)) sourcePaths.set(source.id, asset.path)
      } catch (error) {
        if (session.value !== targetSession) throw error
        const detail = error instanceof Error ? error.message : String(error)
        warnings.push(String(i18n.global.t('editor.assetImportFailed', { name: fileName(asset.path), detail })))
      }
    }
    // Metadata can finish while a slider or clip is being dragged. Keep the
    // imported tracks in their own undo action after that interaction ends.
    while (options?.addTracks && sourcePaths.size && interactionDepth.value > 0 && session.value === targetSession) {
      await new Promise<void>((resolve) => {
        const stop = watch([interactionDepth, session], () => {
          if (interactionDepth.value > 0 && session.value === targetSession) return
          stop()
          resolve()
        }, { flush: 'sync' })
      })
    }
    if (session.value !== targetSession) throw new Error('Editor project changed during asset import')
    const currentSources = new Map(targetSession.sources.map((source) => [source.id, source]))
    for (const [sourceId, path] of sourcePaths) {
      const source = currentSources.get(sourceId)
      if (source && !source.missing && hasUsableAudioMetadata(source)) continue
      sourcePaths.delete(sourceId)
      const detail = String(i18n.global.t(source ? 'editor.assetMetadataInvalid' : 'editor.assetRemovedDuringImport'))
      warnings.push(String(i18n.global.t('editor.assetImportFailed', { name: fileName(path), detail })))
    }
    if (options?.addTracks && sourcePaths.size) {
      beginInteraction()
      try {
        for (const sourceId of sourcePaths.keys()) addTrackFromSourceId(sourceId)
      } finally {
        commitInteraction()
      }
    }
    await saveProject()
    return {
      files: [...sourcePaths.values()],
      warnings,
    } satisfies ScanAudioPathsResult
  }

  function missingSources() {
    return session.value?.sources.filter((source) => source.missing) || []
  }

  function missingSourcesInUse({ suppressedTrackIds, skipZeroGain = false }: {
    suppressedTrackIds?: readonly string[]
    skipZeroGain?: boolean
  } = {}) {
    const missing = missingSources()
    if (!session.value || !missing.length) return missing
    const tracks = session.value.tracks
    const hasSolo = tracks.some(track => track.solo)
    const usedSourceIds = new Set<string>()
    for (const track of tracks) {
      if (track.muted || (hasSolo && !track.solo) || suppressedTrackIds?.includes(track.id)
        || (skipZeroGain && track.volume <= 0)) continue
      for (const clip of clipsForTrack(track, sourceMap.value)) {
        if (!clip.muted && clip.duration > 0 && (!skipZeroGain || clip.volume > 0)) {
          usedSourceIds.add(clip.assetId)
        }
      }
    }
    return missing.filter(source => usedSourceIds.has(source.id))
  }

  async function pickRelinkFile() {
    return invoke<PickFileResult>('pick_single_audio_file')
  }

  async function relinkSource(sourceId: string, pickedPath?: string | null, matchByName = false) {
    const project = session.value
    if (!project) throw new Error('Editor session is not loaded')
    const source = project.sources.find(item => item.id === sourceId)
    if (!source) throw new Error('Source asset not found')
    if (!source.missing || (!matchByName && manualRelinks.has(source))) return null
    if (!matchByName) manualRelinks.set(source, null)
    try {
      const resolvedPath = pickedPath ?? await pickRelinkFile()
      if (!resolvedPath || session.value !== project || sourceMap.value.get(sourceId) !== source) return null
      if (!matchByName) manualRelinks.set(source, normalizePathKey(resolvedPath))
      return await applyRelink(project, source, resolvedPath, matchByName)
    } finally {
      if (!matchByName) manualRelinks.delete(source)
    }
  }

  async function applyRelink(project: EditorSession, source: EditorSource, resolvedPath: string, matchByName: boolean) {
    const sourceId = source.id
    const offline = (matchByName ? missingSources() : [source]).map(item => ({ item, path: item.path }))
    const selected = matchByName ? null : await getMetadata(resolvedPath)
    if (session.value !== project) return null
    if (!matchByName && !hasUsableAudioMetadata(selected)) throw new Error(String(i18n.global.t('editor.assetMetadataInvalid')))
    if (selected && !coversClipStarts(project.tracks, sourceId, selected.duration)) {
      throw new Error(String(i18n.global.t('editor.assetRelinkTooShort')))
    }
    // The Rust matcher reads project.json. Finish pending edits (including undo) before it looks up IDs.
    if (saveDrainTask || pendingProjectSaves.has(project.id)) {
      await drainPendingSaves()
      if (session.value !== project) return null
    }
    const result = await invoke<RelinkEditorSourcesResult>('relink_editor_sources', {
      payload: {
        projectId: project.id,
        sourceId,
        pickedPath: resolvedPath,
        matchByName,
        missingSourceIds: offline.map(({ item }) => item.id),
      },
    })
    if (session.value !== project) return null
    const sources = new Map(result.project.sources.map(item => [item.id, item]))
    // Manual selection and removal are available while batch probes are queued or running.
    const pending = ({ item, path }: typeof offline[number]) =>
      session.value === project && sourceMap.value.get(item.id) === item && item.missing && item.path === path
      && (!matchByName || !manualRelinks.has(item))
    const verified = new Map<EditorSource, AudioMetadata>()
    await runLimited(offline, 4, async entry => {
      const linked = sources.get(entry.item.id)
      if (!linked || linked.missing || !pending(entry)) return
      const metadata = selected ?? await getMetadata(linked.path).catch(() => null)
      if (metadata && hasUsableAudioMetadata(metadata)) verified.set(entry.item, metadata)
    })
    if (session.value !== project) return null

    // Recheck ownership once after all reads. A manual relink may have claimed a candidate.
    const occupied = new Set<string>()
    if (matchByName) {
      for (const item of project.sources) {
        const path = item.missing ? manualRelinks.get(item) : normalizePathKey(item.path)
        if (path) occupied.add(path)
      }
    }
    let trimmed = false
    let relinked = 0
    for (const entry of offline) {
      const { item } = entry
      const linked = sources.get(item.id)
      const metadata = verified.get(item)
      if (!linked || !metadata || !pending(entry) || occupied.has(normalizePathKey(linked.path))) continue
      if (!coversClipStarts(project.tracks, item.id, metadata.duration)) {
        if (matchByName) continue
        throw new Error(String(i18n.global.t('editor.assetRelinkTooShort')))
      }
      // Relinking can replace a file in place or reuse a path viewed in a previous session.
      if (entry.path !== linked.path) invalidateSourceAudio(linked.path)
      clearReplacedAudio(item)
      probedFiles.set(item, metadata)
      Object.assign(item, {
        path: linked.path,
        missing: false,
        originKind: linked.originKind,
        originRoot: linked.originRoot,
        relativePath: linked.relativePath,
        name: metadata.name || item.name,
        duration: metadata.duration,
        sampleRate: metadata.sampleRate,
        channels: metadata.channels,
      })
      relinked++
      if (fitClipsToSource(project.tracks, item)) trimmed = true
    }
    const unresolved = offline.filter(pending).map(({ item }) => item.id)
    if (!relinked && !unresolved.length) return null
    if (relinked) {
      await saveProject()
      if (session.value !== project) return null
      void ensurePeaksForAllSources(project.id).then(() => {
        if (session.value === project) scheduleSave()
      })
    }
    return { relinked, unresolved, trimmed }
  }

  async function relinkMissingSources(pickedPath?: string | null) {
    const missing = missingSources()
    if (!missing.length) return null
    return relinkSource(missing[0].id, pickedPath, missing.length > 1)
  }

  function renameTrack(trackId: string, name: string, commit = true) {
    const track = session.value?.tracks.find((item) => item.id === trackId)
    if (!track) return
    const currentName = track.name
    const trimmedName = name.trim()
    const resolvedName = trimmedName || currentName

    if (!commit) {
      if (resolvedName === currentName) return
      track.name = resolvedName
      return
    }

    if (resolvedName === currentName) {
      scheduleSave()
      return
    }

    const provisional = recordingPreparation?.track.id === trackId
    if (!provisional) pushHistory()
    track.name = resolvedName
    track.autoName = false
    if (!provisional) scheduleSave()
  }

  function localizeDefaultTrackNames() {
    if (!session.value) return
    for (const track of session.value.tracks) {
      if (!track.autoName) continue
      const source = sourceMap.value.get(track.sourceId)
      track.name = localizedAutoTrackName(track.name, track.role, source?.stemKey)
    }
  }

  function toggleTrackFlag(trackId: string, flag: 'muted' | 'solo') {
    const track = session.value?.tracks.find((item) => item.id === trackId)
    if (!track) return
    const provisional = recordingPreparation?.track.id === trackId
    if (!provisional) pushHistory()
    track[flag] = !track[flag]
    if (!provisional) scheduleSave()
  }

  function setTrackVolume(trackId: string, value: number) {
    const track = session.value?.tracks.find((item) => item.id === trackId)
    if (!track) return
    track.volume = clamp(Number(value), 0, 2)
    if (interactionDepth.value === 0) scheduleSave()
  }

  /** Sets row heights by track; `null` returns a track to the automatic height. */
  function setTrackHeights(heights: Record<string, number | null>) {
    const tracks = session.value?.tracks
    if (!tracks) return
    const changes = tracks.flatMap((track) => {
      if (!(track.id in heights)) return []
      const height = normalizeTrackHeight(heights[track.id])
      return height === track.height ? [] : [{ track, height }]
    })
    if (!changes.length) return
    pushHistory(`height:${changes.map(({ track }) => track.id).join()}`)
    for (const { track, height } of changes) {
      if (height === undefined) delete track.height
      else track.height = height
    }
    if (interactionDepth.value === 0) scheduleSave()
  }

  function setTrackPan(trackId: string, value: number) {
    const track = session.value?.tracks.find((item) => item.id === trackId)
    if (!track) return
    track.pan = clamp(Number(value), -1, 1)
    if (interactionDepth.value === 0) scheduleSave()
  }

  function setClipFades(
    trackId: string,
    clipId: string,
    patch: { fadeIn?: number; fadeOut?: number },
  ) {
    const track = session.value?.tracks.find((item) => item.id === trackId)
    const clip = track?.clips?.find((item) => item.id === clipId)
    if (!track || !clip || clip.locked) return
    const maxDuration = Math.max(0, Number(clip.duration || 0))
    const fadeIn = patch.fadeIn === undefined ? clip.fadeIn : clamp(Number(patch.fadeIn || 0), 0, maxDuration)
    const fadeOut = patch.fadeOut === undefined ? clip.fadeOut : clamp(Number(patch.fadeOut || 0), 0, maxDuration)
    if (fadeIn === clip.fadeIn && fadeOut === clip.fadeOut) return
    pushHistory(`fade:${clipId}:${Object.keys(patch).join()}`)
    clip.fadeIn = fadeIn
    clip.fadeOut = fadeOut
    syncSingleClipFadeCompatibility(track)
    scheduleSave()
  }

  function setClipTiming(
    trackId: string,
    clipId: string,
    patch: Partial<Pick<EditorClip, 'start' | 'offset' | 'duration'>>,
  ) {
    const track = session.value?.tracks.find((item) => item.id === trackId)
    const clip = track?.clips?.find((item) => item.id === clipId)
    if (!track || !clip || clip.locked) return
    const source = sourceMap.value.get(clip.assetId)
    const sourceDuration = Math.max(0, Number(source?.duration || 0))
    const minDuration = Math.min(1 / (source?.sampleRate || 48000), clip.duration)
    const maxOffset = sourceDuration > 0 ? Math.max(0, sourceDuration - minDuration) : Number.MAX_SAFE_INTEGER
    const nextOffset = clamp(Number(patch.offset ?? clip.offset), 0, maxOffset)
    const availableDuration = sourceDuration > 0
      ? Math.max(minDuration, sourceDuration - nextOffset)
      : Number.MAX_SAFE_INTEGER
    const nextStart = Math.max(0, Number(patch.start ?? clip.start))
    const nextDuration = clamp(Number(patch.duration ?? clip.duration), minDuration, availableDuration)
    const original = interactionStart?.tracks.find(item => item.id === trackId)?.clips?.find(item => item.id === clipId)
    const nextFadeIn = clamp(original?.fadeIn ?? clip.fadeIn, 0, nextDuration)
    const nextFadeOut = clamp(original?.fadeOut ?? clip.fadeOut, 0, nextDuration)
    if (nextStart === clip.start && nextOffset === clip.offset && nextDuration === clip.duration
      && nextFadeIn === clip.fadeIn && nextFadeOut === clip.fadeOut) return
    pushHistory(`timing:${clipId}:${Object.keys(patch).join()}`)
    clip.start = nextStart
    clip.offset = nextOffset
    clip.duration = nextDuration
    clip.fadeIn = nextFadeIn
    clip.fadeOut = nextFadeOut
    syncSingleClipFadeCompatibility(track)
    if (interactionDepth.value === 0) scheduleSave()
  }

  function setMasterVolume(value: number) {
    if (!session.value) return
    session.value.masterVolume = clamp(Number(value), 0, 2)
    if (interactionDepth.value === 0) scheduleSave()
  }

  function setMasterLimiter(patch: Partial<EditorMasterLimiter>) {
    if (!session.value) return
    const previous = normalizeMasterLimiter(session.value.masterLimiter)
    const next = normalizeMasterLimiter({ ...previous, ...patch })
    if (JSON.stringify(previous) === JSON.stringify(next)) return
    pushHistory()
    session.value.masterLimiter = next
    if (interactionDepth.value === 0) scheduleSave()
  }

  function setMasterPan(value: number) {
    if (!session.value) return
    session.value.masterPan = clamp(Number(value), -1, 1)
    if (interactionDepth.value === 0) scheduleSave()
  }

  function removeTrack(trackId: string) {
    if (!session.value) return
    const track = session.value.tracks.find((item) => item.id === trackId)
    if (!track) return
    pushHistory()
    session.value.tracks = session.value.tracks.filter((item) => item.id !== trackId)
    if (selectedTrackId.value === trackId) {
      selectTrack(session.value.tracks[0]?.id || null)
    }
    scheduleSave()
  }

  function moveAllTracks(delta: number) {
    if (!session.value || interactionDepth.value || !Number.isFinite(delta)) return
    const { tracks } = session.value
    const sources = sourceMap.value
    const shift = clampTrackMove(delta, allTracksMoveBounds(tracks, sources))
    if (!shift) return

    pushHistory()
    for (const track of tracks) {
      const clips = clipsForTrack(track, sources)
      for (const clip of clips) {
        if (!clip.locked) clip.start += shift
      }
      if (!track.clips?.length && clips.length) track.clips = clips
    }
    scheduleSave()
  }

  function dropClip(drop: EditorClipDrop) {
    if (!session.value || interactionDepth.value || !Number.isFinite(drop.start) || drop.start < 0) return
    const origin = session.value.tracks.find((track) => track.id === drop.fromTrackId)
    const destination = drop.toTrackId === null ? null : session.value.tracks.find((track) => track.id === drop.toTrackId)
    const clip = origin?.clips?.find((item) => item.id === drop.clipId)
    if (!origin?.clips || !clip || destination === undefined) return
    const source = sourceMap.value.get(clip.assetId)
    if (!source) return
    if (!drop.copy && (clip.locked || (origin === destination && clip.start === drop.start))) return

    const destinationClips = destination ? clipsForTrack(destination, sourceMap.value).filter(
      (item) => drop.copy || item.id !== clip.id,
    ) : []
    if (hasLockedClipInRange(destinationClips, drop.start, clip.duration)) return 'locked'

    const moved = {
      ...clip,
      id: drop.copy ? makeId('clip') : clip.id,
      start: drop.start,
      locked: !drop.copy && clip.locked,
    }
    if (origin !== destination) moved.color = clipColor(clip, origin)
    const remaining = overwriteClipsInRange(destinationClips, moved.start, moved.duration, () => makeId('clip'), 0)
    pushHistory(!drop.copy && origin === destination ? `move:${clip.id}` : undefined)
    if (!drop.copy && origin !== destination) {
      replaceTrackClips(origin, origin.clips.filter((item) => item.id !== clip.id))
    }
    const target = destination ?? createReferenceTrack(source, moved)
    if (destination) replaceTrackClips(destination, [...remaining, moved].sort((a, b) => a.start - b.start))
    else session.value.tracks.push(target)
    selectClip(target.id, moved.id)
    scheduleSave()
  }

  function setClipMuted(trackId: string, clipId: string, muted: boolean) {
    if (interactionDepth.value) return
    const track = session.value?.tracks.find(item => item.id === trackId)
    const clip = track?.clips?.find(item => item.id === clipId)
    if (!clip || clip.locked || clip.muted === muted) return

    pushHistory()
    clip.muted = muted
    scheduleSave()
  }

  function setClipLocked(trackId: string, clipId: string, locked: boolean) {
    if (interactionDepth.value) return
    const track = session.value?.tracks.find(item => item.id === trackId)
    const clip = track?.clips?.find(item => item.id === clipId)
    if (!clip || clip.locked === locked) return

    pushHistory()
    clip.locked = locked
    scheduleSave()
  }

  function deleteSelectedClip() {
    const track = selectedTrack.value
    const clip = selectedClip.value
    if (!track?.clips || !clip || !canCutClip.value) return

    pushHistory()
    replaceTrackClips(track, track.clips.filter((item) => item.id !== clip.id))
    selectedClipId.value = null
    scheduleSave()
  }

  function copySelectedClip() {
    const clip = selectedClip.value
    if (clip && canCopyClip.value) clipClipboard.value = { ...clip, locked: false }
  }

  function cutSelectedClip() {
    if (!canCutClip.value) return
    copySelectedClip()
    deleteSelectedClip()
  }

  function pasteClipAt(time: number) {
    const track = selectedTrack.value
    const copied = pasteableClip.value
    if (!track || !copied || !canPasteClip.value || !Number.isFinite(time) || time < 0) return null

    const clip = { ...copied, id: makeId('clip'), start: time }
    pushHistory()
    replaceTrackClips(track, [...clipsForTrack(track, sourceMap.value), clip].sort((a, b) => a.start - b.start))
    selectClip(track.id, clip.id)
    scheduleSave()
    return clip
  }

  function clipCanSplitAt(clip: EditorClip, time: number) {
    if (clip.locked) return false
    // Each half must contain at least one source sample.
    const sample = 1 / (sourceMap.value.get(clip.assetId)?.sampleRate || 48000)
    return time - clip.start >= sample && clip.start + clip.duration - time >= sample
  }

  function canSplitClipAt(time: number) {
    const clip = selectedClip.value
    return clip !== null && !interactionDepth.value && clipCanSplitAt(clip, time)
  }

  function canSplitAllClipsAt(time: number) {
    return !interactionDepth.value && Boolean(session.value?.tracks.some((track) =>
      clipsForTrack(track, sourceMap.value).some((clip) => clipCanSplitAt(clip, time)),
    ))
  }

  function splitClipsAt(time: number, tracks: EditorTrack[], onlyClipId?: string) {
    if (interactionDepth.value) return false
    let nextSelectedClipId = selectedClipId.value
    const changes: { track: EditorTrack; clips: EditorClip[] }[] = []

    for (const track of tracks) {
      let changed = false
      const clips = clipsForTrack(track, sourceMap.value).flatMap((clip) => {
        if ((onlyClipId && clip.id !== onlyClipId) || !clipCanSplitAt(clip, time)) return [clip]

        const leftDuration = time - clip.start
        const rightDuration = clip.duration - leftDuration
        const right: EditorClip = {
          ...clip,
          id: makeId('clip'),
          start: time,
          offset: clip.offset + leftDuration,
          duration: rightDuration,
          fadeIn: 0,
          fadeOut: Math.min(clip.fadeOut, rightDuration),
        }
        if (track.id === selectedTrackId.value && clip.id === selectedClipId.value) nextSelectedClipId = right.id
        changed = true
        return [
          { ...clip, duration: leftDuration, fadeIn: Math.min(clip.fadeIn, leftDuration), fadeOut: 0 },
          right,
        ]
      })
      if (changed) changes.push({ track, clips: clips.sort((a, b) => a.start - b.start) })
    }

    if (!changes.length) return false
    pushHistory()
    for (const { track, clips } of changes) replaceTrackClips(track, clips)
    selectedClipId.value = nextSelectedClipId
    scheduleSave()
    return true
  }

  function splitClipAt(trackId: string, clipId: string, time: number) {
    if (interactionDepth.value) return 'unavailable'
    const track = session.value?.tracks.find(item => item.id === trackId)
    if (!track) return 'unavailable'
    const clip = clipsForTrack(track, sourceMap.value).find(item => item.id === clipId)
    if (!clip) return 'unavailable'
    if (clip.locked) return 'locked'
    return splitClipsAt(time, [track], clipId) ? 'split' : 'outside'
  }

  function splitSelectedClipAt(time: number) {
    if (!selectedTrack.value || !selectedClip.value) return
    splitClipsAt(time, [selectedTrack.value], selectedClip.value.id)
  }

  function splitAllClipsAt(time: number) {
    if (session.value) splitClipsAt(time, session.value.tracks)
  }

  function removeSource(sourceId: string) {
    if (!session.value || interactionDepth.value) return { removedSource: false, removedTracks: 0 }
    const source = session.value.sources.find((item) => item.id === sourceId)
    if (!source) return { removedSource: false, removedTracks: 0 }
    if (source.role === 'stem') return { removedSource: false, removedTracks: 0 }

    const previous = snapshot(sourceId)
    if (previous) recordHistory(previous)
    const removedTrackIds: string[] = []
    session.value.tracks = session.value.tracks.flatMap((track) => {
      const nextClips = (track.clips || []).filter((clip) => clip.assetId !== sourceId)
      const usedByTrack = track.sourceId === sourceId || nextClips.length !== (track.clips || []).length
      if (!usedByTrack) return [track]
      if (!nextClips.length) {
        removedTrackIds.push(track.id)
        return []
      }
      const nextTrack = { ...track, sourceId: nextClips[nextClips.length - 1].assetId, clips: nextClips }
      syncSingleClipFadeCompatibility(nextTrack)
      return [nextTrack]
    })
    session.value.sources = session.value.sources.filter((item) => item.id !== sourceId)

    if (selectedTrackId.value && removedTrackIds.includes(selectedTrackId.value)) {
      selectTrack(session.value.tracks[0]?.id || null)
    } else if (selectedClipId.value && !selectedTrack.value?.clips?.some((clip) => clip.id === selectedClipId.value)) {
      selectTrack(selectedTrackId.value)
    }

    scheduleSave()
    return { removedSource: true, removedTracks: removedTrackIds.length }
  }

  async function ensureEditorExportListener() {
    if (!isTauriRuntime() || exportUnlisten) return
    if (!exportListenerPromise) {
      exportListenerPromise = listen<EditorExportWorkerEvent>('pymss://worker-event', (event) => {
        const workerEvent = event.payload
        const pending = pendingExport
        const eventId = workerEvent.taskId || workerEvent.requestId
        if (workerEvent.type === 'editor_plugin_render_progress') {
          if (!nativeRenderTaskId || eventId !== nativeRenderTaskId || exportCancelRequested) return
          const payload = workerEvent.payload || {}
          const total = Number(payload.total)
          const completed = Number(payload.completed)
          if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(completed) || completed < 0 || completed > total) return
          const next = completed / total * NATIVE_RENDER_PROGRESS_WEIGHT
          const previous = exportProgress.value
          if (previous && next < previous.completed / Math.max(1, previous.total) * 100) return
          const phase = payload.phase === 'preparing' ? 'preparing'
            : payload.phase === 'rendering' ? 'rendering' : 'finalizing'
          exportProgress.value = { phase, completed: next, total: 100, current: '' }
          return
        }
        if (!pending || eventId !== pending.id) return

        if (workerEvent.type === 'editor_export_progress') {
          const payload = workerEvent.payload || {}
          const total = Number(payload.total ?? 100)
          const completed = Number(payload.completed ?? 0)
          if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(completed) || completed < 0 || completed > total) return
          const offset = pending.progressOffset || 0
          const nextCompleted = offset ? offset + completed / total * (100 - offset) : completed
          const nextTotal = offset ? 100 : total
          const previous = exportProgress.value
          if (previous && nextCompleted / nextTotal < previous.completed / Math.max(1, previous.total)) return
          exportProgress.value = {
            phase: String(payload.phase || 'preparing') as EditorExportProgress['phase'],
            completed: nextCompleted,
            total: nextTotal,
            current: String(payload.current || ''),
          }
          return
        }

        if (workerEvent.type === 'editor_mix_exported') {
          pendingExport = null
          pending.resolve(workerEvent.payload as ExportResult)
          return
        }

        if (workerEvent.type === 'task_cancelled') {
          pendingExport = null
          pending.reject(new EditorExportCancelledError())
          return
        }

        if (workerEvent.type === 'error') {
          pendingExport = null
          const message = workerEvent.payload?.code === 'EDITOR_EXPORT_PEAK_EXCEEDED'
            ? String(i18n.global.t('editor.exportPeakExceeded'))
            : String(workerEvent.payload?.message || 'Editor export failed')
          pending.reject(new Error(message))
        }
      }).then((unlisten) => {
        exportUnlisten = unlisten
      }).finally(() => {
        exportListenerPromise = null
      })
    }
    await exportListenerPromise
  }

  async function exportMix(options?: EditorExportFormat | EditorExportOptions) {
    const exportProject = session.value
    if (!exportProject) throw new Error('Editor session is not loaded')
    if (exporting.value) throw new Error('Editor export is already running')
    const pluginRenderRequired = projectPluginSlots(exportProject).some(slot => !slot.bypassed) || normalizeMasterLimiter(exportProject.masterLimiter).enabled
    if (missingSourcesInUse({ skipZeroGain: true }).length) {
      throw new Error(String(i18n.global.t('editor.assetOfflineBlocked')))
    }
    const normalized = typeof options === 'string'
      ? { formats: [options], audioParams: undefined }
      : (options || {})
    const formats = normalized.formats || exportFormats.value
    const taskId = `editor_export_${Date.now().toString(36)}_${++exportRequestSequence}_${Math.random().toString(36).slice(2, 8)}`
    let snapshot = JSON.parse(JSON.stringify(exportProject)) as EditorSession
    const renderController = new AbortController()
    exportRenderController = renderController
    let pluginTailLimited = false
    exporting.value = true
    exportCancelling.value = false
    exportCancelRequested = false
    exportProgress.value = { phase: 'preparing', completed: 0, total: 100, current: '' }
    lastError.value = null
    try {
      await ensureEditorExportListener()
      if (exportCancelRequested) throw new EditorExportCancelledError()
      const prepared = pluginRenderRequired
        ? await (async () => {
            const hostCapabilities = await pluginHostCapabilities()
            if (!hostCapabilities.enabled) throw new Error(String(i18n.global.t('editor.plugins.unavailable')))
            assertPluginProjectSupported(exportProject, hostCapabilities.formats || ['vst3'])
            if (projectPluginSlots(exportProject).some(slot => !slot.bypassed)) await capturePluginState(exportProject, true)
            if (exportCancelRequested) throw new EditorExportCancelledError()
            // Capture can wait while the project is edited. Freeze its complete
            // post-capture version instead of mixing fresh plugin states into an older mix.
            snapshot = JSON.parse(JSON.stringify(exportProject)) as EditorSession
            assertPluginProjectSupported(snapshot, hostCapabilities.formats || ['vst3'])
            nativeRenderTaskId = taskId
            exportProgress.value = { phase: 'preparing', completed: 0, total: 100, current: '' }
            try {
              const rendered = await invoke<{ path: string; duration: number; sampleRate: number; channels: number; tailLimited?: boolean }>('plugin_host_render', {
                project: pluginProcessingProject(snapshot), taskId,
                sampleRate: normalizeMasterLimiter(snapshot.masterLimiter).enabled
                  ? masterLimiterRenderRate(snapshot, normalized.audioParams?.sampleRate) : undefined,
              })
              exportProgress.value = { phase: 'finalizing', completed: NATIVE_RENDER_PROGRESS_WEIGHT, total: 100, current: '' }
              pluginTailLimited = rendered.tailLimited === true
              return { session: neutralPluginRenderProject(snapshot, rendered), sourceSampleRate: rendered.sampleRate }
            } finally {
              nativeRenderTaskId = null
            }
          })()
        : { session: snapshot, sourceSampleRate: undefined }
      exportRenderController = null
      if (exportCancelRequested) throw new EditorExportCancelledError()
      const project = prepared.session
      const exportSources = new Map(project.sources.map(source => [source.id, source]))
      const completion = new Promise<ExportResult>((resolve, reject) => {
        pendingExport = {
          id: taskId,
          projectId: snapshot.id,
          exportDir: normalized.exportDir,
          progressOffset: prepared.session !== snapshot ? NATIVE_RENDER_PROGRESS_WEIGHT : 0,
          resolve,
          reject,
        }
      })
      exportStartPromise = invoke<{ taskId: string; started: boolean }>('start_editor_mix_export', {
        payload: {
          taskId,
          formats,
          exportDir: normalized.exportDir,
          fileName: normalized.fileName,
          audioParams: normalized.audioParams || {},
          project: {
            id: project.id,
            name: project.name,
            masterVolume: project.masterVolume,
            masterPan: project.masterPan,
            sourceSampleRate: prepared.sourceSampleRate,
            assets: project.sources.map(sourceToExportAsset),
            tracks: project.tracks.map((track) => trackToExportTrack(track, exportSources)),
          },
        },
      }).then(() => undefined)
      await exportStartPromise
      exportStartPromise = null
      const result = await completion
      if (pluginTailLimited) result.pluginTailLimited = true
      lastExport.value = result
      return result
    } catch (error) {
      if (pendingExport?.id === taskId) pendingExport = null
      const failure = renderController.signal.aborted ? new EditorExportCancelledError() : error
      lastError.value = failure instanceof EditorExportCancelledError
        ? null
        : failure instanceof Error ? failure.message : String(failure)
      throw failure
    } finally {
      if (pluginRenderRequired) {
        await invoke('plugin_host_cleanup_render', { taskId }).catch(error => {
          studioLog.warn('Failed to clean up plugin render files', error)
        })
      }
      exporting.value = false
      exportCancelling.value = false
      exportProgress.value = null
      exportStartPromise = null
      exportCancelRequested = false
      exportRenderController = null
    }
  }

  async function cancelPendingExportTask(pending: PendingEditorExport | null) {
    if (!pending) return false
    const accepted = await invoke<boolean>('cancel_editor_mix_export', {
      taskId: pending.id,
      projectId: pending.projectId,
      exportDir: pending.exportDir,
    })
    return accepted
  }

  async function cancelExport() {
    if (!exporting.value || exportCancelling.value) return false
    exportCancelling.value = true
    exportCancelRequested = true
    try {
      if (exportRenderController) {
        exportRenderController.abort()
        if (nativeRenderTaskId) await invoke('plugin_host_cancel_render', { taskId: nativeRenderTaskId })
        return true
      }
      if (exportStartPromise) await exportStartPromise
      if (!pendingExport) return true
      return cancelPendingExportTask(pendingExport)
    } catch (error) {
      exportCancelling.value = false
      throw error
    }
  }

  function setPluginChain(trackId: string | null, chain: EditorPluginSlot[]) {
    if (!session.value) return
    const target = trackId ? session.value.tracks.find(track => track.id === trackId) : session.value
    if (!target) return
    pushHistory()
    target.pluginChain = clonePluginChain(chain)
    scheduleSave()
  }

  async function recoverPluginChain(options: {
    project: EditorSession; trackId: string | null; chain: EditorPluginSlot[];
    host: PluginSessionState; sessionId: string; signature: string;
  }) {
    const { project, trackId, host, sessionId, signature } = options
    const validate = () => {
      const target = trackId === null ? project : project.tracks.find(track => track.id === trackId)
      if (session.value !== project || !target || JSON.stringify(target.pluginChain || []) !== signature) {
        throw new Error(String(i18n.global.t('editor.plugins.stateCaptureSuperseded')))
      }
    }
    const clearTimers = () => {
      if (saveTimer) { clearTimeout(saveTimer); saveTimer = null }
      if (pluginSaveTimer) { clearTimeout(pluginSaveTimer); pluginSaveTimer = null }
    }
    validate()
    const resumeProjectSave = saveTimer !== null || pendingProjectSaves.has(project.id)
    const resumePluginSave = pluginSaveTimer !== null
    clearTimers()
    try {
      if (saveDrainTask) await saveDrainTask.catch(() => undefined)
      validate()
      await discardUnavailablePluginSession(project, host, sessionId)
      validate()
      clearTimers()
      const previousError = pluginStateError.value
      setPluginChain(trackId, options.chain)
      pluginStateDirty.value = false
      pluginStateError.value = null
      pluginStateUnavailable.value = false
      if (lastError.value === previousError) lastError.value = null
      await flushSave()
    } catch (cause) {
      // A rejected recovery must not cancel edits that were already waiting for autosave.
      if (!discardingWindowChanges && session.value === project) {
        if (saveTimer === null && (resumeProjectSave || pendingProjectSaves.has(project.id))) scheduleSave()
        if (pluginSaveTimer === null && resumePluginSave) schedulePluginStateSave(project)
      }
      throw cause
    }
  }

  function setZoom(value: number) {
    pixelsPerSecond.value = clamp(Number(value), 4, 240)
  }

  function zoomIn() {
    setZoom(pixelsPerSecond.value + 18)
  }

  function zoomOut() {
    setZoom(pixelsPerSecond.value - 18)
  }

  return {
    session,
    setPluginChain,
    recoverPluginChain,
    pluginStateDirty,
    pluginStateError,
    pluginStateUnavailable,
    restoreSavedPluginSession,
    capturePluginState,
    retryPluginStateSave,
    releasePluginSession,
    loading,
    saving,
    exporting,
    exportCancelling,
    exportProgress,
    lastExport,
    lastError,
    projectSummaries,
    selectedTrackId,
    selectedClipId,
    exportFormats,
    selectedTrack,
    selectedClip,
    selectedSource,
    sourceMap,
    stemTracks,
    referenceTracks,
    assetTree,
    pixelsPerSecond,
    masterVolume,
    masterPan,
    canUndo,
    canRedo,
    duration,
    selectTrack,
    selectClip,
    undo,
    redo,
    beginInteraction,
    commitInteraction,
    clearHistory,
    scheduleSave,
    flushSave,
    createFromTask,
    ensureProjectForTask,
    listProjects,
    refreshProjects,
    createBlankProject,
    deleteProject,
    deleteProjectsForTasks,
    listOpenProjectsForTasks,
    listOrphanedProjects,
    deleteOrphanedProjects,
    clearSession,
    openProjectWindow,
    projectExists,
    loadProject,
    saveProject,
    getMetadata,
    ensurePeaks,
    ensurePeaksInBackground,
    hydratePeaksFromCache,
    hydrateSessionSources,
    hydrateSessionSourcesInBackground,
    ensureSourceByPath,
    sourceAudioRevision,
    addReferenceSourceByPath,
    addTrackFromSourceId,
    addEmptyTrack,
    prepareRecordingTrack,
    addRecordingTrack,
    addRecordingClip,
    scanAssets,
    relinkSource,
    relinkMissingSources,
    pickRelinkFile,
    missingSources,
    missingSourcesInUse,
    renameTrack,
    localizeDefaultTrackNames,
    toggleTrackFlag,
    setTrackVolume,
    setTrackPan,
    setTrackHeights,
    setClipFades,
    setClipTiming,
    setClipMuted,
    setClipLocked,
    setMasterVolume,
    setMasterPan,
    setMasterLimiter,
    removeTrack,
    canCopyClip,
    canCutClip,
    canPasteClip,
    canSplitClipAt,
    canSplitAllClipsAt,
    copySelectedClip,
    cutSelectedClip,
    deleteSelectedClip,
    moveAllTracks,
    dropClip,
    pasteClipAt,
    splitClipAt,
    splitSelectedClipAt,
    splitAllClipsAt,
    removeSource,
    exportMix,
    cancelExport,
    setZoom,
    zoomIn,
    zoomOut,
  }
})
