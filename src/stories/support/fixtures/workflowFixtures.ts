import type { WorkflowEntry } from '@/stores/workflow'
import type { PluginNodeDecl } from '@/litegraph/nodeSpecs'
import type { WorkflowNodeState } from '@/workflows/workbench'
import type { WorkflowNodeLogs } from '@/workflows/nodeLogs'
import { STORY_LOG_RECORDS, STORY_ERROR_LOGS } from './taskFixtures'

const now = Date.now()

export const STORY_SIMPLE_WORKFLOW_DEF: Record<string, unknown> = {
  version: 1,
  defaults: {
    device: 'cuda',
    output_format: 'wav',
    wav_bit_depth: 'FLOAT',
    normalize: false,
  },
  steps: [
    {
      id: 'step_vocals',
      model: 'BS-Roformer-Viperx-1297',
      input: 'input',
      stems: ['Vocals', 'Instrumental'],
      save: { Instrumental: '{name}_inst' },
      inference_params: { chunk_size: 352800, overlap_size: 88200 },
    },
    {
      id: 'step_dereverb',
      model: 'UVR-DeEcho-DeReverb-VR',
      input: 'step_vocals.Vocals',
      stems: ['No Reverb', 'Reverb'],
      save: { 'No Reverb': '{name}_dry_vocals' },
    },
  ],
  ensembles: [
    {
      id: 'ens_mix',
      algorithm: 'avg_wave',
      output_stem: 'Clean_Vocal_Blend',
      inputs: [
        { source: 'step_vocals.Vocals', weight: 0.35 },
        { source: 'step_dereverb.No Reverb', weight: 0.65 },
      ],
      save: '{name}_clean_blend',
    },
    {
      id: 'op_residual',
      algorithm: 'subtract',
      output_stem: 'Reverb_Tail_Only',
      inputs: [
        { source: 'step_vocals.Vocals', weight: 1 },
        { source: 'step_dereverb.No Reverb', weight: 1 },
      ],
    },
  ],
}

export const STORY_COMFY_WORKFLOW_DEF: Record<string, unknown> = {
  id: '09d578b1-3208-4480-8bf6-3de9e057058d',
  revision: 0,
  last_node_id: 14,
  last_link_id: 18,
  nodes: [
    {
      id: 2,
      type: 'pymss_load_audio',
      pos: [80, 120],
      size: [250, 100],
      flags: {},
      order: 0,
      mode: 0,
      inputs: [{ name: 'audio', type: 'COMBO', widget: { name: 'audio' }, link: null }],
      outputs: [
        { name: 'audio', label: 'audio', type: 'AUDIO', links: [1] },
        { name: 'audio_name', label: 'audio_name', type: 'STRING', links: [4] },
      ],
      widgets_values: ['D:/Music/Midnight_City.flac', 'main_mix'],
    },
    {
      id: 4,
      type: 'pymss_mss_params',
      pos: [80, 280],
      size: [250, 178],
      flags: {},
      order: 1,
      mode: 0,
      inputs: [],
      outputs: [{ name: 'mss_params', label: 'mss_params', type: 'PYMSS_MSS_PARAMS', links: [2] }],
      widgets_values: [1, '97020', '485100', false, true, true],
    },
    {
      id: 1,
      type: 'mss_separate',
      pos: [410, 140],
      size: [360, 250],
      flags: {},
      order: 2,
      mode: 0,
      inputs: [
        { name: 'audio', label: 'audio', type: 'AUDIO', link: 1 },
        { name: 'params', label: 'params', type: 'PYMSS_MSS_PARAMS', shape: 7, link: 2 },
      ],
      outputs: [
        { name: 'Vocals (Audio)', label: 'Vocals (Audio)', type: 'AUDIO', links: [3] },
        { name: 'Vocals (String)', label: 'Vocals (String)', type: 'STRING', links: [] },
        { name: 'Instrumental (Audio)', label: 'Instrumental (Audio)', type: 'AUDIO', links: [5] },
        { name: 'Instrumental (String)', label: 'Instrumental (String)', type: 'STRING', links: [] },
      ],
      widgets_values: ['BS-Roformer-Viperx-1297', 'cuda', false, 'modelscope', '0', false],
    },
    {
      id: 12,
      type: 'pymss_save_audio',
      pos: [860, 110],
      size: [260, 160],
      flags: {},
      order: 3,
      mode: 0,
      inputs: [
        { name: 'audio', label: 'audio', type: 'AUDIO', link: 3 },
        { name: 'filename', label: 'filename', type: 'STRING', shape: 7, link: 4 },
      ],
      outputs: [],
      widgets_values: ['wav', 'Default', '44100', 'FLOAT', 'PCM_24', '320k'],
    },
    {
      id: 13,
      type: 'pymss_save_audio',
      pos: [860, 310],
      size: [260, 160],
      flags: {},
      order: 4,
      mode: 0,
      inputs: [
        { name: 'audio', label: 'audio', type: 'AUDIO', link: 5 },
        { name: 'filename', label: 'filename', type: 'STRING', shape: 7, link: null },
      ],
      outputs: [],
      widgets_values: ['flac', 'Default', '44100', 'FLOAT', 'PCM_24', '320k'],
    },
  ],
  links: [
    [1, 2, 0, 1, 0, 'AUDIO'],
    [2, 4, 0, 1, 1, 'PYMSS_MSS_PARAMS'],
    [3, 1, 0, 12, 0, 'AUDIO'],
    [4, 2, 1, 12, 1, 'STRING'],
    [5, 1, 2, 13, 0, 'AUDIO'],
  ],
  groups: [],
  config: {},
  extra: { ds: { scale: 0.9, offset: [20, 20] } },
  version: 0.4,
}

export const STORY_COMFY_MULTI_INPUT_DEF: Record<string, unknown> = {
  ...STORY_COMFY_WORKFLOW_DEF,
  id: 'multi-input-graph-02',
  nodes: [
    ...(STORY_COMFY_WORKFLOW_DEF.nodes as Record<string, unknown>[]),
    {
      id: 15,
      type: 'pymss_load_audio',
      pos: [80, 490],
      size: [250, 100],
      flags: {},
      order: 5,
      mode: 0,
      inputs: [],
      outputs: [{ name: 'audio', label: 'audio', type: 'AUDIO', links: [] }],
      widgets_values: ['D:/Music/Reference_Guide.wav', 'reference_mix'],
    },
    {
      id: 16,
      type: 'plugin.missing_reverb_remover',
      pos: [430, 460],
      size: [260, 100],
      flags: {},
      order: 6,
      mode: 0,
      inputs: [{ name: 'audio', label: 'audio', type: 'AUDIO', link: null }],
      outputs: [{ name: 'audio', label: 'audio', type: 'AUDIO', links: [] }],
      widgets_values: [],
    },
  ],
}

export const STORY_WORKFLOWS: WorkflowEntry[] = [
  {
    id: 'wf-simple-vocal',
    name: '人声提取与去混响工作流',
    description: '第一步用 BS-Roformer 提取人声并直接输出伴奏；第二步将人声送入 VR 去混响模型，最后按 35%/65% 融合出自然贴耳的干声。\n\n适合处理现场演出录音、二次元翻唱和空间混响较重的流行人声。',
    definition: STORY_SIMPLE_WORKFLOW_DEF,
    metadata: {
      guid: '8f2c1b4a-9d3e-4f10-a2b5-6c7d8e9f0123',
      author: 'Floratina',
      version: '1.2.0',
      studioVersion: '0.0.12',
      notes: '第一步用 BS-Roformer 提取人声并直接输出伴奏；第二步将人声送入 VR 去混响模型，最后按 35%/65% 融合出自然贴耳的干声。\n\n适合处理现场演出录音、二次元翻唱和空间混响较重的流行人声。',
      legacyDescription: '旧版说明：初始版本仅包含人声提取与去混响两步，尚未加入干湿融合节点。',
    },
    format: 'simple',
    formatVersion: 1,
    createdAt: now - 86_400_000 * 5,
    updatedAt: now - 1_800_000,
  },
  {
    id: 'wf-comfy-vocal',
    name: 'Comfy-MSS 双路高清导出图',
    description: '使用 Comfy-MSS 节点图同时以 WAV Float 与 FLAC 24-bit 导出分离结果，并挂载自定义推理参数节点。',
    definition: STORY_COMFY_WORKFLOW_DEF,
    metadata: {
      guid: '09d578b1-3208-4480-8bf6-3de9e057058d',
      author: 'pymss-project',
      version: '2.0.1',
      studioVersion: '0.0.12',
      notes: '使用 Comfy-MSS 节点图同时以 WAV Float 与 FLAC 24-bit 导出分离结果，并挂载自定义推理参数节点。',
    },
    format: 'graph',
    formatVersion: 1,
    createdAt: now - 86_400_000 * 12,
    updatedAt: now - 7_200_000,
  },
  {
    id: 'wf-comfy-multi-input',
    name: '双输入参考对比节点图（缺失插件）',
    description: '包含两个音频输入节点和一个尚未安装的插件节点，用于测试多输入受限与缺失插件高亮。',
    definition: STORY_COMFY_MULTI_INPUT_DEF,
    format: 'graph',
    formatVersion: 1,
    createdAt: now - 86_400_000 * 3,
    updatedAt: now - 36_000_000,
  },
  {
    id: 'wf-missing-model',
    name: 'SCNet 伴奏强化链（缺少模型）',
    description: '引用尚未下载的 SCNet-XL-Instrumental-v2，用来展示缺失模型提示和一键下载按钮。',
    definition: {
      version: 1,
      defaults: { device: 'auto', output_format: 'flac' },
      steps: [
        {
          id: 'step_scnet',
          model: 'SCNet-XL-Instrumental-v2',
          input: 'input',
          stems: ['Vocals', 'Instrumental'],
          save: { Instrumental: 'Default' },
        },
      ],
    },
    format: 'simple',
    formatVersion: 1,
    createdAt: now - 86_400_000 * 2,
    updatedAt: now - 54_000_000,
  },
  {
    id: 'wf-invalid-no-save',
    name: '未配置保存节点的草稿（无效）',
    description: '故意缺少保存输出节点，用于展示工作流校验告警与阻断提示。',
    definition: {
      version: 1,
      defaults: { device: 'auto', output_format: 'wav' },
      steps: [
        {
          id: 'step_empty',
          model: 'BS-Roformer-Viperx-1297',
          input: 'input',
          stems: ['Vocals', 'Instrumental'],
          save: {},
        },
      ],
    },
    format: 'simple',
    formatVersion: 1,
    createdAt: now - 86_400_000,
    updatedAt: now - 86_400_000,
  },
]

export const STORY_PLUGIN_NODES: PluginNodeDecl[] = [
  {
    type: 'pymss.plugin.loudness_normalize',
    title: 'Loudness Normalize (LUFS)',
    category: 'pymss/plugins',
    description: 'Normalize stem loudness to target LUFS.',
    registered: true,
    pluginId: 'pymss.edit',
    inputs: [{ name: 'audio', type: 'AUDIO' }],
    outputs: [{ name: 'audio', type: 'AUDIO' }],
    widgets: [
      { name: 'target_lufs', type: 'number', default: -14, min: -36, max: -6, step: 0.5 },
      { name: 'true_peak', type: 'toggle', default: true },
    ],
  },
  {
    type: 'plugin.missing_reverb_remover',
    title: 'Missing Reverb Remover',
    category: 'pymss/plugins',
    registered: false,
    unavailableReason: 'Plugin pymss.reverb is not installed.',
    inputs: [{ name: 'audio', type: 'AUDIO' }],
    outputs: [{ name: 'audio', type: 'AUDIO' }],
    widgets: [],
  },
]

export const STORY_WORKFLOW_NODE_STATES: Record<string, WorkflowNodeState> = {
  input: { status: 'done', progress: 100 },
  step_vocals: { status: 'done', progress: 100 },
  step_dereverb: { status: 'running', progress: 68, message: 'Processing chunks…' },
  ens_mix: { status: 'queued', progress: 0 },
  save: { status: 'queued', progress: 0 },
  '2': { status: 'done', progress: 100 },
  '1': { status: 'running', progress: 54, message: 'Separating stems…' },
  '12': { status: 'queued', progress: 0 },
}

export const STORY_WORKFLOW_NODE_LOGS: WorkflowNodeLogs = {
  step_vocals: STORY_LOG_RECORDS,
  step_dereverb: STORY_LOG_RECORDS.slice(0, 3),
  ens_mix: STORY_ERROR_LOGS,
  '1': STORY_LOG_RECORDS.slice(0, 3),
}
