import {
  emitMockTauriEvent,
  getMockAppStore,
  getMockPlatform,
  registerDefaultMockHandlers,
  setMockAppStore,
  type MockInvokeHandler,
} from './tauriMockController'
import {
  createStoryEditorSession,
  STORY_APP_PATHS,
  STORY_APP_PATHS_MAC,
  STORY_BUSINESS_DIAGNOSTIC,
  STORY_CORE_VERSIONS_LATEST,
  STORY_CUSTOM_MODEL_INSPECTION,
  STORY_EDITOR_CAPABILITIES,
  STORY_EDITOR_PROJECTS,
  STORY_ENV_CUDA,
  STORY_ENV_MAC_MLX,
  STORY_GPU_PROBE_REPORT,
  STORY_LOG_RECORDS,
  STORY_MIGRATION_PREPARATION,
  STORY_MODELS,
  STORY_NETWORK_DIAGNOSTIC,
  STORY_OUTPUT_DIAGNOSTIC,
  STORY_PLUGIN_DIAGNOSTIC,
  STORY_PLUGIN_MARKETPLACE,
  STORY_PLUGIN_NODES,
  STORY_PLUGIN_PARAMETERS,
  STORY_PLUGIN_SCAN_REPORT,
  STORY_RENDER_DIAGNOSTIC,
  STORY_ROCM_INVENTORY,
  STORY_ROCM_PLAN,
  STORY_RUNTIME_CUDA,
  STORY_RUNTIME_MAC_MLX,
  STORY_STORAGE_DIAGNOSTIC,
  STORY_STORAGE_SUMMARY,
  STORY_WORKFLOWS,
} from './fixtures'

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

const editorSessions = new Map<string, ReturnType<typeof createStoryEditorSession>>()
function getOrCreateSession(projectId: string) {
  const id = projectId || 'edit_story_main'
  if (!editorSessions.has(id)) {
    editorSessions.set(id, createStoryEditorSession({ id }))
  }
  return clone(editorSessions.get(id)!)
}

export function resetDefaultEditorSessions() {
  editorSessions.clear()
  editorSessions.set('edit_story_main', createStoryEditorSession({ id: 'edit_story_main' }))
}

let initialized = false

export function installDefaultMockHandlers() {
  if (initialized) return
  initialized = true

  const handlers: Record<string, MockInvokeHandler> = {
    // Build & Paths
    get_build_info: () => ({
      version: '0.0.12',
      variant: 'cuda',
      official: true,
      updateSupported: true,
      target: getMockPlatform() === 'macos' ? 'macos-arm64' : 'windows-x64',
      buildKind: 'official',
      fingerprint: 'SHA256:9f86d081884c7d659a2feaa0c55ad015',
    }),
    get_app_paths: () => clone(getMockPlatform() === 'macos' ? STORY_APP_PATHS_MAC : STORY_APP_PATHS),

    // Runtime & Environment
    runtime_info: () => clone(getMockPlatform() === 'macos' ? STORY_RUNTIME_MAC_MLX : STORY_RUNTIME_CUDA),
    get_env_info: () => clone(getMockPlatform() === 'macos' ? STORY_ENV_MAC_MLX : STORY_ENV_CUDA),
    env_info: () => clone(getMockPlatform() === 'macos' ? STORY_ENV_MAC_MLX : STORY_ENV_CUDA),
    start_env_check: (args) => {
      const env = clone(getMockPlatform() === 'macos' ? STORY_ENV_MAC_MLX : STORY_ENV_CUDA)
      setTimeout(() => {
        emitMockTauriEvent('pymss://worker-event', { type: 'env_info', requestId: args.requestId, payload: env })
      }, 20)
      return { started: true }
    },
    runtime_core_versions: () => clone(STORY_CORE_VERSIONS_LATEST),
    runtime_env_sizes: () => ({
      sizes: { cuda: 4_820_000_000, cpu: 1_150_000_000 },
      rollbackBytes: { cuda: 640_000_000 },
      incompleteBackends: [],
    }),
    runtime_hardware_inventory: () => clone(STORY_ROCM_INVENTORY),
    runtime_install_plan: () => clone(STORY_ROCM_PLAN),
    activate_runtime: () => clone(STORY_RUNTIME_CUDA),
    delete_runtime: () => clone(STORY_RUNTIME_CUDA),
    recover_runtime: () => clone(STORY_RUNTIME_CUDA),
    start_runtime_install: () => ({ taskId: 'rt-install-story', started: true }),
    cancel_runtime_install: () => true,
    start_runtime_gpu_probe: () => ({ taskId: 'rt-gpu-probe-story', report: clone(STORY_GPU_PROBE_REPORT) }),
    cancel_runtime_gpu_probe: () => true,
    start_runtime_rollback: () => ({ taskId: 'rt-rollback-story', started: true }),
    start_runtime_core_update: () => ({ taskId: 'rt-core-story', started: true }),
    cancel_runtime_core_update: () => true,
    manage_cli_path: (args) => {
      const action = String(args.action || 'status')
      if (action === 'diagnostics') {
        return {
          platform: 'windows',
          launcherPath: STORY_APP_PATHS.cliPath,
          launcherExists: true,
          userPathHasDir: true,
          systemPathHasDir: false,
          status: 'enabled',
          registration: { owned: true, path: 'HKCU\\Environment\\Path' },
        }
      }
      return {
        status: action === 'disable' ? 'available' : 'enabled',
        changed: action === 'enable' || action === 'disable',
        launcher: STORY_APP_PATHS.cliPath,
        registration: action === 'disable' ? null : { owned: true, path: 'HKCU\\Environment\\Path' },
      }
    },

    // Updates
    get_managed_update_state: () => ({ restartRequired: false }),
    check_managed_update: () => null,
    check_application_integrity: () => ({
      supported: getMockPlatform() === 'macos',
      valid: true,
      repairSupported: getMockPlatform() === 'macos',
      detail: 'Application signature verified.',
    }),
    start_managed_update: () => ({ started: true }),
    start_application_repair: () => ({ started: true }),

    // Models
    list_models: () => ({
      models: clone(STORY_MODELS),
      categories: ['Vocal', 'Multi-Stem', 'Restoration', 'Instrumental', 'Dialogue', 'Custom', 'Legacy'],
      categoriesCn: ['人声', '多轨', '修复', '伴奏', '对话', '自定义', '旧版模型'],
      count: STORY_MODELS.length,
      modelDir: STORY_APP_PATHS.modelsDir,
    }),
    get_model_info: (args) => {
      const payload = (args.payload || {}) as Record<string, unknown>
      const name = String(payload.model || args.model || '')
      return clone(STORY_MODELS.find(m => m.name === name) || STORY_MODELS[0])
    },
    get_model_storage_summary: () => clone(STORY_STORAGE_SUMMARY),
    start_model_download: (args) => {
      const payload = (args.payload || {}) as Record<string, unknown>
      return { taskId: String(payload.taskId || `dl-${Date.now()}`), started: true }
    },
    start_model_delete: (args) => {
      const payload = (args.payload || {}) as Record<string, unknown>
      return { taskId: String(payload.taskId || `del-${Date.now()}`), started: true }
    },
    start_cleanup_model_residual_files: (args) => {
      const payload = (args.payload || {}) as Record<string, unknown>
      return { taskId: String(payload.taskId || `clean-${Date.now()}`), started: true }
    },
    delete_tool_model: () => ({ deleted: true }),
    inspect_custom_model: () => clone(STORY_CUSTOM_MODEL_INSPECTION),
    start_custom_model_import: (args) => {
      const payload = (args.payload || {}) as Record<string, unknown>
      return { taskId: String(payload.taskId || `imp-${Date.now()}`), started: true }
    },
    unregister_custom_model: (args) => {
      const payload = (args.payload || {}) as Record<string, unknown>
      return {
        name: String(payload.name || ''),
        filesDeleted: [],
        deletedFiles: false,
        fileDeletionSupported: false,
        errors: [],
      }
    },
    relink_custom_model: () => clone(STORY_MODELS.find(m => m.source === 'user') || STORY_MODELS[0]),
    prepare_model_dir_change: () => clone(STORY_MIGRATION_PREPARATION),
    start_model_dir_migration: () => ({ taskId: 'migration-story-1', started: true }),
    respond_model_dir_migration_conflict: () => ({ ok: true }),
    confirm_model_dir_migration_switch: () => ({ ok: true }),
    cancel_model_dir_migration: () => true,

    // Pickers & Media scanning
    pick_media_files: () => ['D:/Music/Midnight_City.flac'],
    pick_audio_files: () => ['D:/Music/References/New_Harmony_Take.wav'],
    pick_single_audio_file: () => 'D:/Music/Midnight_City.flac',
    pick_input_folder: () => 'D:/Music/Album',
    pick_output_folder: () => 'D:/PymssStudio/Outputs',
    pick_model_weights_file: () => 'E:/CustomWeights/my_vocal_roformer.ckpt',
    pick_model_config_file: () => 'E:/CustomWeights/my_vocal_roformer.yaml',
    scan_media_paths: (args) => {
      const paths = Array.isArray(args.paths) ? args.paths.map(String) : ['D:/Music/Midnight_City.flac']
      return { files: paths, warnings: [] }
    },
    scan_audio_paths_with_options: () => ({ files: ['D:/Music/Midnight_City.flac'], warnings: [] }),
    move_paths_to_trash: (args) => ({
      trashed: Array.isArray(args.paths) ? args.paths : [],
      failed: [],
    }),

    // Separation & Tasks
    start_separation: (args) => {
      const payload = (args.payload || {}) as Record<string, unknown>
      return { taskId: String(payload.taskId || `sep-${Date.now()}`), started: true }
    },
    start_workflow_inference: (args) => {
      const payload = (args.payload || {}) as Record<string, unknown>
      return { taskId: String(payload.taskId || `wf-run-${Date.now()}`), started: true }
    },
    cancel_task: () => true,

    // Workflows
    list_nodes: () => ({ nodes: clone(STORY_PLUGIN_NODES) }),
    get_workflow_editors: () => ({ revision: 1, editors: [] }),
    open_workflow_simple_editor_window: () => ({ editorSnapshot: { revision: 1, editors: [] } }),
    open_workflow_node_editor_window: () => ({ editorSnapshot: { revision: 1, editors: [] } }),
    mutate_workflow_store: (args) => {
      const payload = (args.payload || {}) as Record<string, unknown>
      const current = (getMockAppStore('workflow-state') as { workflows?: unknown[]; selectedWorkflowId?: string } | null)
        || { workflows: clone(STORY_WORKFLOWS), selectedWorkflowId: STORY_WORKFLOWS[0]!.id }
      const list = Array.isArray(current.workflows) ? [...current.workflows] as Array<Record<string, unknown>> : []
      if (payload.action === 'select' && typeof payload.workflowId === 'string') {
        current.selectedWorkflowId = payload.workflowId
      } else if (payload.action === 'delete' && typeof payload.workflowId === 'string') {
        current.workflows = list.filter(w => w.id !== payload.workflowId)
      } else if (payload.action === 'upsert' && payload.entry && typeof payload.entry === 'object') {
        const entry = { ...(payload.entry as Record<string, unknown>), updatedAt: Date.now() } as Record<string, unknown>
        current.workflows = [entry, ...list.filter(w => w.id !== entry.id)]
        current.selectedWorkflowId = String(entry.id || '')
      }
      setMockAppStore('workflow-state', current)
      return { state: current }
    },

    // Plugins & Operations
    plugin_marketplace: () => clone(STORY_PLUGIN_MARKETPLACE),
    manage_plugin: () => ({ taskId: `plug-task-${Date.now()}`, started: true }),
    describe_operation: () => ({ id: 'audio.convert', title: 'Audio Convert', params: [] }),
    start_operation_task: () => ({ taskId: `op-${Date.now()}`, started: true }),
    optional_runtime_package_status: () => ({
      package: 'funasr',
      requirement: 'funasr>=1.1.0',
      installed: true,
      present: true,
      version: '1.2.4',
      issue: null,
    }),
    manage_optional_runtime_package: () => ({ taskId: `opt-${Date.now()}`, started: true }),
    load_plugin_tool_settings: () => ({}),
    save_plugin_tool_settings: () => undefined,

    // Audio Editor & Native VST3/AU Host
    open_editor_window: () => undefined,
    editor_project_exists: () => true,
    load_editor_project: (args) => getOrCreateSession(String(args.projectId || 'edit_story_main')),
    save_editor_project: (args) => {
      const project = args.project as ReturnType<typeof createStoryEditorSession> | undefined
      if (project?.id) editorSessions.set(project.id, clone(project))
      return clone(project || getOrCreateSession('edit_story_main'))
    },
    create_editor_project_from_task: (args) => {
      const payload = (args.payload || {}) as Record<string, unknown>
      return getOrCreateSession(`edit_${String(payload.taskId || 'story_main')}`)
    },
    create_blank_editor_project: () => getOrCreateSession(`edit_blank_${Date.now()}`),
    list_editor_projects: () => clone(STORY_EDITOR_PROJECTS),
    delete_editor_project: () => true,
    delete_editor_projects_for_tasks: () => ({ deleted: [], failed: [] }),
    list_open_editor_projects_for_tasks: () => [],
    list_orphaned_editor_projects: () => [],
    delete_orphaned_editor_projects: () => ({ deleted: [], failed: [] }),
    get_audio_metadata: (args) => {
      const payload = (args.payload || args) as Record<string, unknown>
      const path = String(payload.path || 'D:/Music/Midnight_City.flac')
      return {
        path,
        name: path.split(/[\\/]/).pop() || 'audio.wav',
        duration: 18,
        sampleRate: 44100,
        channels: 2,
      }
    },
    generate_waveform_peaks: (args) => {
      const payload = (args.payload || args) as Record<string, unknown>
      const session = getOrCreateSession('edit_story_main')
      return {
        path: String(payload.path || ''),
        peaksPath: '',
        peaks: session.sources[0]!.peaks,
        channelPeaks: session.sources[0]!.channelPeaks,
        duration: 18,
        sampleRate: 44100,
        channels: 2,
      }
    },
    import_editor_assets: () => ({ sources: [], warnings: [] }),
    relink_editor_sources: () => ({ relinked: [], missing: [] }),
    start_editor_mix_export: (args) => {
      const payload = (args.payload || {}) as Record<string, unknown>
      return { taskId: String(payload.taskId || 'exp-story-1'), started: true }
    },
    cancel_editor_mix_export: () => true,
    begin_editor_recording: () => ({ recordingId: 'rec-story-1', path: 'D:/PymssStudio/EditorProjects/take_01.wav' }),
    append_editor_recording_chunk: () => undefined,
    finish_editor_recording: () => ({ path: 'D:/PymssStudio/EditorProjects/take_01.wav', duration: 6.4, sampleRate: 48000, channels: 1 }),
    cancel_editor_recording: () => undefined,
    discard_editor_recording: () => undefined,

    // Native Plugin Host (Option 2: Default ON)
    plugin_host_capabilities: () => clone(STORY_EDITOR_CAPABILITIES),
    plugin_host_cached_scan_report: () => clone(STORY_PLUGIN_SCAN_REPORT),
    plugin_host_scan_report: () => clone(STORY_PLUGIN_SCAN_REPORT),
    plugin_host_scan_blacklist: () => clone(STORY_PLUGIN_SCAN_REPORT.blacklisted || []),
    plugin_host_remove_scan_blacklist: () => [],
    plugin_host_scan_status: () => ({
      scanId: 'scan-1',
      phase: 'finished',
      currentPath: null,
      currentName: null,
      elapsedMs: 1200,
      completed: 5,
      total: 5,
      canSkip: false,
    }),
    plugin_host_skip_scan: () => true,
    plugin_host_cancel_scan: () => true,
    plugin_host_render: () => ({ path: 'D:/PymssStudio/Outputs/Midnight_City/mix.wav', tailLimited: false }),
    plugin_host_cancel_render: () => true,
    plugin_host_cleanup_render: () => undefined,
    plugin_host_request: (args) => {
      const request = (args.request || {}) as Record<string, unknown>
      const op = String(request.op || 'status')
      if (op === 'parameters') return clone(STORY_PLUGIN_PARAMETERS)
      if (op === 'param') {
        return {
          projectId: request.projectId || 'edit_story_main',
          sessionId: 'story-plugin-session-1',
          stateRevision: 4,
          value: request.value,
        }
      }
      if (op === 'editor') return { open: request.open !== false }
      if (op === 'snapshot') return { projectId: request.projectId || 'edit_story_main', sessionId: 'story-plugin-session-1', stateRevision: 3, states: {} }
      if (op === 'unload') return { closed: true, superseded: false, generation: 1 }
      return {
        projectId: request.projectId || 'edit_story_main',
        sessionId: 'story-plugin-session-1',
        stateRevision: 3,
        position: 4.2,
        playing: op === 'play',
        duration: 18,
        openEditors: [],
        unavailablePlugins: [],
        masterLevel: [0.42, 0.38],
        levels: { 'trk-vocals': [0.55, 0.52], 'trk-inst': [0.35, 0.34] },
      }
    },

    // Diagnostics & Debug
    test_proxy_connection: () => ({ ok: true, status: 200, elapsedMs: 118, host: 'modelscope.cn' }),
    begin_business_diagnostics: () => ({ started: true }),
    get_business_diagnostics: () => clone(STORY_BUSINESS_DIAGNOSTIC),
    get_renderer_diagnostics: () => clone(STORY_RENDER_DIAGNOSTIC),
    inspect_diagnostic_outputs: () => clone(STORY_OUTPUT_DIAGNOSTIC),
    inspect_diagnostic_storage: () => clone(STORY_STORAGE_DIAGNOSTIC),
    network_diagnostics: () => ({
      proxyMode: 'system',
      checks: clone(STORY_NETWORK_DIAGNOSTIC.checks.filter(c => c.id === 'models' || c.id === 'pypi')),
    }),
    plugin_diagnostics: () => clone(STORY_PLUGIN_DIAGNOSTIC),
    debug_plugin_source: () => ({
      override: null,
      error: null,
      effective: {
        mode: 'repository',
        origin: 'default',
        repositoryUrl: 'https://github.com/pymss-project/pymss-plugins',
        registryRef: 'main',
        localPath: '',
        registryPath: 'D:/PymssStudio/Cache/plugin-registry.json',
        settingsPath: 'D:/PymssStudio/Settings/plugin-source.json',
        installRoot: 'D:/PymssStudio/Plugins',
      },
    }),
    debug_save_plugin_source: () => ({ ok: true }),
    debug_catalog_info: () => ({
      catalogPath: 'D:/PymssStudio/Debug/models_override.json',
      debugDir: 'D:/PymssStudio/Debug',
      active: true,
      rawJson: JSON.stringify({ models: STORY_MODELS.slice(0, 2) }, null, 2),
      models: clone(STORY_MODELS.slice(0, 3)),
      changedModels: ['BS-Roformer-Viperx-1297'],
      addedModels: ['Experimental-Apollo-Restore-Debug'],
    }),
    debug_catalog_save: () => ({ ok: true }),
    debug_catalog_reset: () => ({ ok: true }),
    debug_model_config: () => ({
      model: 'BS-Roformer-Viperx-1297',
      readOnly: false,
      configPath: 'D:/PymssStudio/Models/bs_roformer_1297.yaml',
      baseConfigPath: 'D:/PymssStudio/Models/bs_roformer_1297.yaml',
      content: 'audio:\n  chunk_size: 485100\n  num_channels: 2\n  sample_rate: 44100\ninference:\n  batch_size: 1\n  num_overlap: 4\n',
    }),
    debug_log_info: () => ({
      logsDir: 'D:/PymssStudio/Logs',
      activeFile: 'D:/PymssStudio/Logs/studio-2026-12-01.jsonl',
      sizeBytes: 184_320,
      lineCount: 642,
      updatedAt: new Date().toISOString(),
    }),
    debug_log_read: () => ({
      lines: STORY_LOG_RECORDS.map(r => JSON.stringify(r)),
      truncated: false,
      totalLines: STORY_LOG_RECORDS.length,
    }),
    debug_log_clear: () => ({ ok: true }),
    debug_log_create_report: () => ({ path: 'D:/PymssStudio/Logs/diagnostic-report-20261201.zip' }),
    debug_runtime_pointers: () => ({
      activeRuntimeFile: 'D:/PymssStudio/runtime-envs/active-runtime.json',
      bootstrapPython: 'D:/PymssStudio/bootstrap/python.exe',
      runtimeEnvsDir: 'D:/PymssStudio/runtime-envs',
      editableFiles: [
        {
          id: 'active-runtime',
          label: 'active-runtime.json',
          path: 'D:/PymssStudio/runtime-envs/active-runtime.json',
          content: JSON.stringify({ backend: 'cuda', pythonPath: 'D:/PymssStudio/runtime-envs/cuda/Scripts/python.exe' }, null, 2),
          hasBackup: true,
        },
        {
          id: 'cuda-pyvenv',
          label: 'cuda/pyvenv.cfg',
          path: 'D:/PymssStudio/runtime-envs/cuda/pyvenv.cfg',
          content: 'home = D:/PymssStudio/bootstrap\ninclude-system-site-packages = false\nversion = 3.12.9\n',
          hasBackup: false,
        },
      ],
    }),
    debug_runtime_write_file: () => ({ ok: true }),
    debug_runtime_restore_file: () => ({ ok: true }),
    debug_runtime_override_active: () => ({ ok: true }),
  }

  registerDefaultMockHandlers(handlers)
}
