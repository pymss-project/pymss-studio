import type {
  BusinessDiagnosticSnapshot,
  OutputDiagnosticSnapshot,
  RendererDiagnosticSnapshot,
} from '@/features/diagnostics/businessDiagnostics'
import type { NetworkDiagnosticSnapshot } from '@/features/diagnostics/networkDiagnostics'
import type { PluginDiagnosticSnapshot } from '@/features/diagnostics/pluginDiagnostics'
import type { StorageDiagnosticSnapshot } from '@/features/diagnostics/storageDiagnostics'
import { buildUpdateDiagnosticSnapshot, type UpdateDiagnosticSnapshot } from '@/utils/updateDiagnostics'
import type { WorkflowResultSnapshot } from '@/utils/workflowResultDiagnostics'

const nowIso = new Date().toISOString()

export const STORY_UPDATE_DIAGNOSTIC_IDLE: UpdateDiagnosticSnapshot = buildUpdateDiagnosticSnapshot({
  status: 'idle',
  currentVersion: '0.0.12',
  latestVersion: '0.0.12',
  selectedSource: 'github',
  lastCheckedAt: nowIso,
  error: '',
  downloadDownloadedBytes: 0,
  downloadTotalBytes: 0,
  downloadSpeedBytesPerSecond: 0,
  downloadProgressPercent: null,
  restartRequired: false,
  installFailed: false,
  integrity: { supported: true, valid: true, repairSupported: true, detail: 'Signed release bundle verified.' },
  integrityError: '',
  integrityChecking: false,
  repairing: false,
  downloadLogs: [],
})

export const STORY_UPDATE_DIAGNOSTIC_DOWNLOADING: UpdateDiagnosticSnapshot = buildUpdateDiagnosticSnapshot({
  status: 'downloading',
  currentVersion: '0.0.12',
  latestVersion: '0.0.14',
  selectedSource: 'modelscope',
  lastCheckedAt: nowIso,
  error: '',
  downloadDownloadedBytes: 58_400_000,
  downloadTotalBytes: 94_200_000,
  downloadSpeedBytesPerSecond: 14_200_000,
  downloadProgressPercent: 62,
  restartRequired: false,
  installFailed: false,
  integrity: null,
  integrityError: '',
  integrityChecking: false,
  repairing: false,
  downloadLogs: [
    { at: '00:21:14', message: 'Selected mirror source: modelscope' },
    { at: '00:21:15', message: 'Downloading pymss-studio-0.0.14-win64.7z (89.8 MB)' },
    { at: '00:21:19', message: 'Downloaded 62% at 13.5 MB/s' },
  ],
})

export const STORY_UPDATE_DIAGNOSTIC_ERROR: UpdateDiagnosticSnapshot = buildUpdateDiagnosticSnapshot({
  status: 'failed',
  currentVersion: '0.0.12',
  latestVersion: '0.0.14',
  selectedSource: 'github',
  lastCheckedAt: nowIso,
  error: 'SHA256 verification failed after download.',
  downloadDownloadedBytes: 94_200_000,
  downloadTotalBytes: 94_200_000,
  downloadSpeedBytesPerSecond: 0,
  downloadProgressPercent: 100,
  restartRequired: false,
  installFailed: true,
  integrity: { supported: true, valid: false, repairSupported: true, detail: 'Bundle signature mismatch in Contents/MacOS/pymss-studio' },
  integrityError: '',
  integrityChecking: false,
  repairing: false,
  downloadLogs: [
    { at: '00:21:14', message: 'Selected mirror source: github' },
    { at: '00:21:31', message: 'Checksum mismatch: expected e3b0c442, got 9a8b7c6d' },
  ],
})

export const STORY_BUSINESS_DIAGNOSTIC: BusinessDiagnosticSnapshot = {
  checkedAt: nowIso,
  requestId: 'diag-req-01',
  windows: {
    status: 'observed',
    expected: ['editor-1', 'workflow-simple-editor-1'],
    missing: [],
    observed: [
      {
        windowLabel: 'editor-1',
        observedAt: nowIso,
        requestId: 'diag-req-01',
        kind: 'editor',
        projectId: 'edit_story_main',
        dirty: true,
        saving: false,
        playbackStatus: 'playing',
        recordingState: 'idle',
        exporting: false,
        lastExportPath: 'D:/PymssStudio/Outputs/Midnight_City/mix.wav',
        pluginStateDirty: true,
        pluginStateUnavailable: false,
      },
      {
        windowLabel: 'workflow-simple-editor-1',
        observedAt: nowIso,
        requestId: 'diag-req-01',
        kind: 'workflow',
        workflowId: 'wf-simple-vocal',
        dirty: false,
        saving: false,
        revisionConflict: true,
        error: 'Workflow was modified by another window.',
      },
    ],
  },
  nativeHost: {
    capabilities: {
      enabled: true,
      platform: 'windows',
      formats: ['vst3'],
      nativeEditor: true,
      nativeTransport: true,
    },
    stopping: false,
    session: { status: 'loaded', projectId: 'edit_story_main', openEditors: 1 },
    scan: { status: 'idle', completed: 5, total: 5 },
    renders: { status: 'idle', activeCount: 0 },
    storage: { status: 'ok', cachedPlugins: 4, blacklisted: 1 },
  },
}

export const STORY_NETWORK_DIAGNOSTIC: NetworkDiagnosticSnapshot = {
  checkedAt: nowIso,
  observedProxyMode: 'system',
  configuration: {
    modelSource: 'modelscope',
    pluginSource: 'auto',
    proxyMode: 'system',
    updateSource: 'auto',
    channel: 'stable',
    locale: 'zh-CN',
    customUpdateEndpoint: false,
  },
  checks: [
    { id: 'models', status: 'ok', source: 'modelscope', host: 'modelscope.cn', httpStatus: 200, elapsedMs: 142 },
    { id: 'pypi', status: 'ok', source: 'ustc', host: 'mirrors.ustc.edu.cn', httpStatus: 200, elapsedMs: 96 },
    { id: 'plugins', status: 'ok', source: 'github', sourcePreference: 'auto', gitAvailable: true, catalogCount: 12, elapsedMs: 418 },
    { id: 'updates', status: 'timeout', source: 'github', host: 'api.github.com', elapsedMs: 15_000, error: 'Request timed out after 15s' },
  ],
}

export const STORY_PLUGIN_DIAGNOSTIC: PluginDiagnosticSnapshot = {
  checkedAt: nowIso,
  runtime: {
    pythonPath: 'D:/PymssStudio/runtime-envs/cuda/Scripts/python.exe',
    configuredPythonPath: 'D:/PymssStudio/runtime-envs/cuda/Scripts/python.exe',
    interpreterMatches: true,
    bindingDir: 'D:/PymssStudio/Plugins/.bindings/cuda-py312-win64',
    bindingError: null,
    identity: 'cuda-py312-win64',
    pymssVersion: '2.1.8',
    managementSupported: true,
    pluginApisSupported: true,
    apiError: null,
  },
  plugins: [
    { name: 'pymss.convert', version: '0.3.2', enabled: true, path: 'D:/PymssStudio/Plugins/pymss.convert', loaded: true, error: null },
    { name: 'pymss.analyze', version: '0.2.4', enabled: true, path: 'D:/PymssStudio/Plugins/pymss.analyze', loaded: true, error: null },
    { name: 'community.pitch-shift', version: '1.0.2', enabled: true, path: 'E:/DevPlugins/community.pitch-shift', loaded: false, error: 'Missing native binary rubberband-cli' },
    { name: 'community.midi-extract', version: '0.5.0', enabled: false, path: 'D:/PymssStudio/Plugins/community.midi-extract', loaded: null, error: null },
  ],
  verification: { performed: true, error: null },
}

export const STORY_STORAGE_DIAGNOSTIC: StorageDiagnosticSnapshot = {
  checkedAt: nowIso,
  writeProbe: true,
  directories: [
    { id: 'data', path: 'D:/PymssStudio', state: 'directory', availableBytes: 124 * 1024 ** 3, writeStatus: 'ok' },
    { id: 'models', path: 'D:/PymssStudio/Models', state: 'directory', availableBytes: 124 * 1024 ** 3, writeStatus: 'ok' },
    { id: 'outputs', path: 'D:/PymssStudio/Outputs', state: 'directory', availableBytes: 124 * 1024 ** 3, writeStatus: 'ok' },
    { id: 'settings', path: 'D:/PymssStudio/Settings', state: 'directory', availableBytes: 124 * 1024 ** 3, writeStatus: 'ok' },
    { id: 'editor', path: 'D:/PymssStudio/EditorProjects', state: 'directory', availableBytes: 124 * 1024 ** 3, writeStatus: 'cleanup_failed', cleanupError: 'File locked by antivirus scanner', probePath: 'D:/PymssStudio/EditorProjects/.write_probe_8a91.tmp' },
    { id: 'logs', path: 'D:/PymssStudio/Logs', state: 'directory', availableBytes: 124 * 1024 ** 3, writeStatus: 'ok' },
    { id: 'temp', path: 'D:/PymssStudio/Temp', state: 'missing', availableBytes: null, writeStatus: 'failed', writeError: 'Directory does not exist' },
  ],
}

export const STORY_RENDER_DIAGNOSTIC: RendererDiagnosticSnapshot = {
  checkedAt: nowIso,
  requestId: 'render-req-01',
  webviewVersion: '134.0.3124.93',
  webviewError: null,
  os: 'windows',
  arch: 'x86_64',
  windows: {
    status: 'observed',
    expected: ['main'],
    missing: [],
    observed: [
      {
        windowLabel: 'main',
        observedAt: nowIso,
        kind: 'renderer',
        rendering: {
          checkedAt: nowIso,
          configuredTheme: 'dark',
          configuredAnimations: true,
          resolvedTheme: 'dark',
          configuredScale: 1,
          configuredLocale: 'zh-CN',
          resolvedLocale: 'zh-CN',
          routePath: '/debug',
          userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 WebView2',
          platform: 'Win32',
          language: 'zh-CN',
          documentLanguage: 'zh-CN',
          visibility: 'visible',
          themeClass: 'dark',
          animationsDisabled: false,
          devicePixelRatio: 1.5,
          viewportWidth: 1440,
          viewportHeight: 900,
          prefersDark: true,
          prefersReducedMotion: false,
          surfaceColor: '#191c21',
          textColor: '#c9cdd4',
          pageRoots: 1,
          visiblePageRoots: 1,
          modalRoots: 0,
          visibleModalRoots: 0,
          sampleLimit: 32,
          viewTransitionsAvailable: true,
        },
        changes: [
          { at: nowIso, theme: 'dark', resolvedTheme: 'dark', animations: true, scale: 1, locale: 'zh-CN', resolvedLocale: 'zh-CN', routePath: '/debug' },
        ],
      },
    ],
  },
}

export const STORY_WORKFLOW_RESULT_DIAGNOSTIC: WorkflowResultSnapshot = {
  workflow: {
    initialized: true,
    count: 5,
    selectedWorkflowId: 'wf-simple-vocal',
    isSaving: false,
    recoveryBackupPath: '',
    lastMutationError: null,
    editors: [{ label: 'workflow-simple-editor-1', workflowId: 'wf-simple-vocal', kind: 'simple' }],
  },
  results: {
    completedCount: 4,
    visibleCount: 4,
    hiddenCount: 0,
    omittedTasks: 0,
    tasks: [
      { id: 'task-done-single', visible: true, resultHidden: false, outputCount: 2, fileCount: 2, nodeValueCount: 0, reason: 'visible' },
      { id: 'task-wf-batch-1', visible: true, resultHidden: false, outputCount: 2, fileCount: 2, nodeValueCount: 2, reason: 'visible' },
    ],
    paths: [
      'D:/PymssStudio/Outputs/Midnight_City/Midnight_City_(Vocals).wav',
      'D:/PymssStudio/Outputs/Midnight_City/Midnight_City_(Instrumental).wav',
    ],
    omittedPaths: 0,
  },
}

export const STORY_OUTPUT_DIAGNOSTIC: OutputDiagnosticSnapshot = {
  checkedAt: nowIso,
  files: [
    { path: 'D:/PymssStudio/Outputs/Midnight_City/Midnight_City_(Vocals).wav', state: 'present', bytes: 38_420_000 },
    { path: 'D:/PymssStudio/Outputs/Midnight_City/Midnight_City_(Instrumental).wav', state: 'present', bytes: 38_420_000 },
    { path: 'D:/PymssStudio/Outputs/Old_Mix/Removed_Stem.wav', state: 'missing', error: 'File no longer exists on disk' },
  ],
}
