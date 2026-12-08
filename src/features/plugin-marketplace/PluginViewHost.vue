<script setup lang="ts">
/**
 * Plugin view host: loads a plugin-contributed page inside a sandboxed iframe
 * and bridges the pymss Studio SDK
 * (JSON-RPC over postMessage) to Tauri commands.
 *
 * Security posture: the iframe is sandboxed (no same-origin), only manifest
 * allowlisted SDK methods pass, and every incoming message is checked against
 * "source must be this iframe".
 */
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { convertFileSrc, invoke } from '@tauri-apps/api/core'
import type { UnlistenFn } from '@tauri-apps/api/event'
import { getCurrentWebview, type DragDropEvent } from '@tauri-apps/api/webview'
import { createLogger } from '@/utils/logger'
import { open } from '@tauri-apps/plugin-dialog'
import { open as openExternal } from '@tauri-apps/plugin-shell'
import { pluginViewUrl } from './viewUrl'
import type { PluginPageView } from './toolEntries'
import { useSettingsStore } from '@/stores/settings'
import { useAppStore } from '@/stores/app'
import { registerWindowCloseGuard } from '@/utils/windowCloseGuards'
import { getThemeOverrides } from '@/utils/theme'
import { pluginSdkCapabilities, pluginSdkVersion, supportsPluginCapability } from './sdkContract'
import { isTutorialFrame, tutorialAdapter } from '@/features/onboarding/demoContext'
import { createOperationTasks, tauriTaskBackend, TaskCancelledError, WorkerRequestError, type TaskHandle, type TaskKind, type WorkerEvent } from './operationTasks'


// Last reported content height per view, so reopening a tool starts at its real size.
const lastViewHeights = new Map<string, number>()

const props = defineProps<{ pluginName: string; pluginsRoot: string; view: PluginPageView }>()
const emit = defineEmits<{ 'busy-change': [busy: boolean] }>()
const { t, locale } = useI18n()
const settings = useSettingsStore()
const app = useAppStore()
const log = createLogger('ui.plugin-view')

const frame = ref<HTMLIFrameElement | null>(null)
const status = ref<'loading' | 'ready' | 'error'>('loading')
const errorText = ref('')
const src = ref('')
const viewKey = `${props.pluginName}/${props.view.id}`
const measuredHeight = ref(lastViewHeights.get(viewKey) ?? 640)
const overlayOpen = ref(false)
const frameLoaded = ref(false)
// The frame stays transparent until the page has rendered with the host theme.
const revealed = ref(false)
let revealTimer: ReturnType<typeof setTimeout> | undefined
let pendingOverlayGeneration = 0
let disposed = false
let dropHovered = false

function clearFileDropHover() {
  if (!dropHovered) return
  dropHovered = false
  postToFrame({ jsonrpc: '2.0', method: 'host.filesDrop', params: { type: 'leave' } })
}

function onNativeFileDrop(payload: DragDropEvent) {
  const element = frame.value
  if (disposed || !element || !frameLoaded.value || status.value !== 'ready' || !allowed('files.drop') || payload.type === 'leave') {
    clearFileDropHover()
    return
  }
  const x = payload.position.x / window.devicePixelRatio
  const y = payload.position.y / window.devicePixelRatio
  // Hidden tools and drops over navigation or host dialogs must not reach a plugin.
  if (!Number.isFinite(x) || !Number.isFinite(y) || document.elementFromPoint(x, y) !== element) {
    clearFileDropHover()
    return
  }
  const bounds = element.getBoundingClientRect()
  dropHovered = payload.type !== 'drop'
  postToFrame({ jsonrpc: '2.0', method: 'host.filesDrop', params: {
    type: payload.type, position: { x: x - bounds.left, y: y - bounds.top },
    ...('paths' in payload ? { paths: payload.paths } : {}),
  } })
}

// Pages that never report readiness or size are still shown once loading has settled.
const REVEAL_FALLBACK_MS = 1500

function reveal() {
  if (revealTimer !== undefined) clearTimeout(revealTimer)
  revealTimer = undefined
  revealed.value = true
}

function onFrameLoad() {
  frameLoaded.value = true
  pushTheme()
  if (!revealed.value) revealTimer = setTimeout(reveal, REVEAL_FALLBACK_MS)
}

const MIN_VIEW_HEIGHT = 120
const MAX_VIEW_HEIGHT = 20_000

const permissions = () => props.view.permissions
const sdkInfo = () => ({ sdkVersion: pluginSdkVersion, capabilities: pluginSdkCapabilities })

function allowed(method: string): boolean {
  if (!supportsPluginCapability(method)) return false
  const family = method.split('.')[0]
  const list = permissions()
  return list.includes(method) || list.includes(family)
}

// Plugin pages address their tasks by JSON-RPC id; the lifecycle lives in operationTasks.
const tasks = createOperationTasks(tauriTaskBackend(), { prefix: 'plugin_view', onBusyChange: busy => emit('busy-change', busy) })
const rpcTasks = new Map<number, TaskHandle>()

function plainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function boundedPath(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096) throw new Error(`INVALID_${label.toUpperCase()}`)
  return value.trim()
}

function boundedPaths(value: unknown): string[] {
  if (!Array.isArray(value) || !value.length || value.length > 256) throw new Error('INVALID_PATHS')
  return value.map(path => boundedPath(path, 'path'))
}

function isAllowedExternalUrl(value: unknown) {
  try {
    const url = new URL(String(value || ''))
    const host = url.hostname.toLowerCase()
    return url.protocol === 'https:' && ['github.com', 'huggingface.co', 'modelscope.cn']
      .some(domain => host === domain || host.endsWith(`.${domain}`))
  } catch { return false }
}

function forwardTaskEvent(rpcId: number, kind: TaskKind, event: WorkerEvent) {
  const requestId = event.requestId || event.taskId || ''
  if (event.type === 'operation_progress') {
    postToFrame({ jsonrpc: '2.0', method: 'task.progress', params: { ...(event.payload || {}), requestId, id: rpcId } })
  } else if (kind === 'package' && ['optional_package_stage', 'optional_package_log'].includes(event.type)) {
    postToFrame({ jsonrpc: '2.0', method: 'task.progress', params: {
      requestId, id: rpcId, event: { type: event.type, payload: event.payload },
    } })
  }
}

async function startBackground(rpcId: number, kind: TaskKind, payload: Record<string, unknown>) {
  const task = tasks.start({ kind, payload, onEvent: event => forwardTaskEvent(rpcId, kind, event) })
  rpcTasks.set(rpcId, task)
  try {
    return await task.result
  } finally {
    // A page may reuse an id; never drop the handle of a later task.
    if (rpcTasks.get(rpcId) === task) rpcTasks.delete(rpcId)
  }
}

const unregisterCloseGuard = registerWindowCloseGuard(() => tasks.cancelAll(), 80)

async function handleCall(id: number, method: string, params: Record<string, unknown>) {
  if (!supportsPluginCapability(method)) throw new Error(`UNSUPPORTED_CAPABILITY: ${method}`)
  if (!allowed(method)) throw new Error(`PERMISSION_DENIED: ${method}`)
  switch (method) {
    case 'app.info': {
      const build = await invoke<{ version: string }>('get_build_info')
      const runtime = app.runtimeInfo
      return {
        studio: 'pymss-studio', version: build.version, locale: String(locale.value),
        ...sdkInfo(),
        defaultOutputDir: settings.outputDir, defaultModelDir: settings.modelDir,
        runtimeInfo: runtime ? {
          platform: runtime.platform,
          machine: runtime.machine,
          backend: runtime.torchBackend,
          packages: runtime.packageVersions || runtime.packages,
        } : null,
      }
    }
    case 'operations.describe':
      return await invoke('describe_operation', { payload: { operation: params.operation, ...(params.refresh === true ? { refresh: true } : {}) } })
    case 'operations.start': {
      if (params.expectedSpecDigest !== undefined && (typeof params.expectedSpecDigest !== 'string' || !/^[0-9a-f]{64}$/.test(params.expectedSpecDigest))) throw new Error('INVALID_OPERATION_DIGEST')
      return await startBackground(id, 'operation', {
        operation: params.operation, inputs: params.inputs || {}, params: params.params || {},
        ...(typeof params.expectedSpecDigest === 'string' ? { expectedSpecDigest: params.expectedSpecDigest } : {}),
        ...(typeof params.outputDir === 'string' && params.outputDir.trim() ? { outputDir: params.outputDir.trim() } : {}),
      })
    }
    case 'operations.cancel': {
      const rpcId = Number(params.id)
      if (!Number.isSafeInteger(rpcId)) throw new Error('INVALID_OPERATION_ID')
      const task = rpcTasks.get(rpcId)
      if (!task) throw new Error('OPERATION_NOT_OWNED')
      return await task.cancel()
    }
    case 'files.pickAudio': {
      const multiple = params.multiple === true
      const selected = await open({ multiple, title: 'Audio' })
      if (multiple) return Array.isArray(selected) ? { paths: selected } : { paths: [] }
      return typeof selected === 'string' ? { path: selected } : null
    }
    case 'files.pickFile': {
      const extensions = params.extensions
      if (extensions !== undefined && (!Array.isArray(extensions) || extensions.length > 32
        || !extensions.every(value => typeof value === 'string' && /^[a-z0-9]{1,12}$/.test(value)))) {
        throw new Error('INVALID_FILE_EXTENSIONS')
      }
      const title = typeof params.title === 'string' && params.title.length <= 200 ? params.title : undefined
      const multiple = params.multiple === true
      const selected = await open({ multiple, title,
        ...(Array.isArray(extensions) && extensions.length ? { filters: [{ name: title || 'Files', extensions }] } : {}),
      })
      if (multiple) return Array.isArray(selected) ? { paths: selected } : { paths: [] }
      return typeof selected === 'string' ? { path: selected } : null
    }
    case 'files.pickDirectory': {
      const selected = await open({ directory: true, multiple: false, title: 'Directory' })
      return typeof selected === 'string' ? { path: selected } : null
    }
    case 'files.pickModel': {
      const title = typeof params.title === 'string' && params.title.length <= 200 ? params.title : undefined
      const selected = await invoke<string | null>('pick_model_weights_file', title ? { title } : {})
      return typeof selected === 'string' ? { path: selected } : null
    }
    case 'files.scanAudio':
      return await invoke('scan_audio_paths_with_options', {
        paths: boundedPaths(params.paths), recursive: params.recursive !== false, sortFiles: true,
      })
    case 'files.reveal':
      await invoke('reveal_path', { path: boundedPath(params.path, 'path') })
      return { ok: true }
    case 'clipboard.writeText': {
      if (typeof params.text !== 'string' || params.text.length > 1024 * 1024) throw new Error('INVALID_CLIPBOARD_TEXT')
      await navigator.clipboard.writeText(params.text)
      return { ok: true }
    }
    case 'shell.openExternal':
      if (!isAllowedExternalUrl(params.url)) throw new Error('EXTERNAL_URL_NOT_ALLOWED')
      await openExternal(String(params.url))
      return { ok: true }
    case 'settings.read': {
      const value = await invoke<unknown>('load_plugin_tool_settings', {
        pluginName: props.pluginName, viewId: props.view.id,
      })
      return plainObject(value) ? value : {}
    }
    case 'settings.write': {
      if (!plainObject(params.data)) throw new Error('INVALID_SETTINGS')
      let value: unknown
      try {
        value = JSON.parse(JSON.stringify(params.data))
      } catch {
        throw new Error('INVALID_SETTINGS')
      }
      if (!plainObject(value)) throw new Error('INVALID_SETTINGS')
      await invoke('save_plugin_tool_settings', {
        pluginName: props.pluginName, viewId: props.view.id, data: value,
      })
      return value
    }
    case 'audio.analyze': {
      // Compatibility for previously installed pages. Analysis itself belongs
      // to the tempo_key plugin and follows the normal Operation lifecycle.
      const payload = params.payload
      if (!plainObject(payload) || (payload.operation !== 'tempo_key' && !(payload.operation === 'midi' && payload.action === 'detect_bpm'))) {
        throw new Error('AUDIO_ANALYSIS_NOT_ALLOWED')
      }
      const inputs = boundedPaths(payload.inputs)
      const bpmOnly = payload.operation === 'midi'
      if (!inputs.length || (bpmOnly && inputs.length !== 1)) throw new Error('INVALID_AUDIO_INPUTS')
      const operation = bpmOnly ? 'pymss.tempo_key.detect_bpm' : 'pymss.tempo_key.tool'
      const response = await startBackground(id, 'operation', {
        operation, inputs: bpmOnly ? { audio: inputs[0] } : { request: { ...payload, inputs } }, params: {},
      })
      if (!plainObject(response) || response.operation !== operation || !plainObject(response.outputs)
        || !plainObject(response.outputs.report) || !plainObject(response.outputs.report.value)) throw new Error('INVALID_ANALYSIS_REPORT')
      const report = response.outputs.report.value
      return bpmOnly ? { ...report, operation: 'midi', action: 'detect_bpm' } : report
    }
    case 'runtime.packageStatus': {
      if (params.package !== 'funasr') throw new Error('PACKAGE_NOT_ALLOWED')
      return await invoke('optional_runtime_package_status', { package: 'funasr' })
    }
    case 'runtime.managePackage': {
      const payload = params.payload
      if (!plainObject(payload) || payload.package !== 'funasr' || !['install', 'uninstall'].includes(String(payload.action))) {
        throw new Error('PACKAGE_NOT_ALLOWED')
      }
      return await startBackground(id, 'package', payload)
    }
    case 'models.deleteTool': {
      const payload = params.payload
      if (!plainObject(payload) || payload.tool !== 'asr') throw new Error('TOOL_MODEL_NOT_ALLOWED')
      return await invoke('delete_tool_model', { payload })
    }
    default:
      throw new Error(`UNKNOWN_METHOD: ${method}`)
  }
}

function postToFrame(message: Record<string, unknown>) {
  if (disposed) return
  const target = frame.value?.contentWindow
  if (!target) return
  // Store values can contain Vue proxies; the public bridge transports JSON.
  target.postMessage(JSON.parse(JSON.stringify(message)), '*')
}

const THEME_TOKENS = [
  '--surface', '--surface-1', '--surface-2', '--surface-3',
  '--on-surface', '--on-surface-heading', '--on-surface-muted',
  '--outline', '--outline-strong',
  '--primary', '--primary-strong', '--primary-soft', '--primary-border',
  '--danger', '--success', '--warning', '--radius', '--radius-small',
  '--shadow-panel', '--font-mono',
]

/** Capture Studio's live design tokens and push them into the plugin iframe. */
function pushTheme() {
  const rootStyle = getComputedStyle(document.documentElement)
  const cssVariables: Record<string, string> = {}
  for (const token of THEME_TOKENS) {
    const value = rootStyle.getPropertyValue(token).trim()
    if (value) cssVariables[token] = value
  }
  postToFrame({
    jsonrpc: '2.0',
    method: 'host.theme',
    params: {
      cssVariables,
      colorMode: document.documentElement.classList.contains('light-theme') ? 'light' : 'dark',
      fontFamily: getComputedStyle(document.body).fontFamily,
      locale: locale.value,
      componentTheme: getThemeOverrides(settings.themeMode, settings.themeAccent),
    },
  })
}

watch(locale, pushTheme)

function overlayLayout() {
  const bounds = frame.value?.parentElement?.getBoundingClientRect()
  return bounds ? {
    bounds: { left: bounds.left, top: bounds.top, width: bounds.width },
    viewport: { width: window.innerWidth, height: window.innerHeight },
  } : null
}

function syncOverlayLayout() {
  if (!overlayOpen.value) return
  const layout = overlayLayout()
  if (!layout) return
  postToFrame({ jsonrpc: '2.0', method: 'host.overlay', params: {
    open: true, ...layout,
  } })
}

function onWindowMessage(event: MessageEvent) {
  if (disposed) return
  const frameWindow = frame.value?.contentWindow
  if (!frameWindow || event.source !== frameWindow) return
  const data = event.data
  if (!data || typeof data !== 'object' || data.jsonrpc !== '2.0') return
  if (data.method === 'pymss.overlay') {
    if (allowed('ui.overlay') && typeof data.params?.open === 'boolean') {
      const params = data.params
      if ('prepared' in params) {
        if (params.open && params.prepared === pendingOverlayGeneration && pendingOverlayGeneration > 0) {
          pendingOverlayGeneration = 0
          overlayOpen.value = true
          syncOverlayLayout()
        }
      } else if (params.open && params.synchronized === true) {
        const layout = overlayLayout()
        if (!layout || !Number.isSafeInteger(params.generation) || params.generation <= 0) return
        pendingOverlayGeneration = params.generation
        postToFrame({ jsonrpc: '2.0', method: 'host.overlay', params: {
          open: true, prepare: true, generation: params.generation, ...layout,
        } })
      } else {
        pendingOverlayGeneration = 0
        overlayOpen.value = params.open
        if (overlayOpen.value) syncOverlayLayout()
        else postToFrame({ jsonrpc: '2.0', method: 'host.overlay', params: { open: false } })
      }
    }
    return
  }
  if (data.method === 'pymss.resize') {
    const height = data.params?.height
    if (!overlayOpen.value && typeof height === 'number' && Number.isFinite(height) && height >= MIN_VIEW_HEIGHT && height <= MAX_VIEW_HEIGHT) {
      measuredHeight.value = Math.round(height)
      lastViewHeights.set(viewKey, measuredHeight.value)
      // The page mounts after host.ready; its first size report means content is laid out.
      if (status.value === 'ready' && !revealed.value) reveal()
    }
    return
  }
  // Page signals readiness; the host may pre-send cached state in response.
  if (typeof data.method === 'string' && data.method === 'pymss.ready') {
    status.value = 'ready'
    // Theme first: the page mounts as soon as it receives host.ready.
    pushTheme()
    postToFrame({ jsonrpc: '2.0', method: 'host.ready', params: sdkInfo() })
    return
  }
  const id = Number(data.id)
  if (!Number.isFinite(id) || typeof data.method !== 'string') return
  handleCall(id, data.method, data.params || {})
    .then(result => postToFrame({ jsonrpc: '2.0', id, result }))
    .catch(failure => postToFrame({
      jsonrpc: '2.0',
      id,
      error: {
        code: -32000,
        message: failure instanceof Error ? failure.message : String(failure),
        ...(failure instanceof TaskCancelledError ? { data: { code: failure.code } }
          : failure instanceof WorkerRequestError ? { data: failure.data } : {}),
      },
    }))
}

let unlistenDrop: UnlistenFn | undefined
let themeObserver: MutationObserver | undefined

onMounted(async () => {
  window.addEventListener('message', onWindowMessage)
  window.addEventListener('resize', syncOverlayLayout)
  window.addEventListener('scroll', syncOverlayLayout, true)
  // theme.ts flips .dark-theme/.light-theme on <html> and rewrites token
  // properties via element style; observe class + inline style so plugin
  // pages follow light/dark and accent changes without reloading.
  themeObserver = new MutationObserver(() => pushTheme())
  themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style'] })
  try {
    if (props.view.sdkVersion !== pluginSdkVersion) {
      throw new Error(t('plugins.sdkVersionUnsupported', { required: props.view.sdkVersion ?? t('common.notSet'), current: pluginSdkVersion }))
    }
    const missingCapabilities = (props.view.requiredCapabilities || []).filter(capability => !supportsPluginCapability(capability))
    if (missingCapabilities.length) {
      throw new Error(t('plugins.sdkCapabilitiesUnavailable', { capabilities: missingCapabilities.join(', ') }))
    }
    if (!props.view.entryPath && !props.view.entry) throw new Error('view entry not found')
    if (!props.pluginsRoot) throw new Error('plugins root not ready')
    await invoke('set_plugin_view_root', { root: props.pluginsRoot })
    if (disposed) return
    src.value = isTutorialFrame() ? tutorialAdapter().assetUrl(`pymss-tutorial-plugin:${props.pluginName}/${props.view.id}`) : pluginViewUrl(
      props.pluginName, props.view.id, props.view.entryPath || props.view.entry, convertFileSrc,
    )
    status.value = 'loading'
    if (allowed('files.drop')) {
      try {
        const removeDrop = await getCurrentWebview().onDragDropEvent(event => onNativeFileDrop(event.payload))
        if (disposed) { removeDrop(); return }
        unlistenDrop = removeDrop
      } catch (failure) {
        log.warn('Failed to register plugin file drop events', failure)
      }
    }
  } catch (failure) {
    if (disposed) return
    status.value = 'error'
    errorText.value = String(failure)
  }
})

onBeforeUnmount(() => {
  unregisterCloseGuard()
  pendingOverlayGeneration = 0
  overlayOpen.value = false
  disposed = true
  if (revealTimer !== undefined) clearTimeout(revealTimer)
  window.removeEventListener('message', onWindowMessage)
  window.removeEventListener('resize', syncOverlayLayout)
  window.removeEventListener('scroll', syncOverlayLayout, true)
  unlistenDrop?.()
  themeObserver?.disconnect()
  tasks.dispose()
})
</script>

<template>
  <div class="plugin-view-host" :style="overlayOpen ? { minHeight: `${measuredHeight}px` } : undefined">
    <n-alert v-if="status === 'error'" type="error">{{ errorText }}</n-alert>
    <iframe
      v-if="src && status !== 'error'"
      ref="frame"
      class="plugin-view-frame"
      :class="{ 'plugin-view-frame--overlay': overlayOpen, 'plugin-view-frame--loaded': revealed }"
      :style="{ height: overlayOpen ? '100dvh' : `${measuredHeight}px` }"
      :src="src"
      sandbox="allow-scripts allow-forms"
      :title="view.title || pluginName"
      @load="onFrameLoad"
    />
  </div>
</template>

<style scoped>
.plugin-view-host { min-width: 0; }
.plugin-view-frame--overlay { position: fixed; inset: 0; z-index: 3000; width: 100vw !important; }
.plugin-view-frame { display: block; width: 100%; border: 0; background: transparent; opacity: 0; }
.plugin-view-frame:not(.plugin-view-frame--loaded) { pointer-events: none; }
.plugin-view-frame--loaded { opacity: 1; animation: plugin-frame-enter 180ms ease-out; }
@keyframes plugin-frame-enter { from { opacity: 0; } to { opacity: 1; } }
@media (prefers-reduced-motion: reduce) { .plugin-view-frame--loaded { animation: none; } }
/* Match the child document so the browser keeps its canvas transparent. */
.plugin-view-frame { color-scheme: light; }
:global(.dark-theme .plugin-view-frame) { color-scheme: dark; }
</style>
