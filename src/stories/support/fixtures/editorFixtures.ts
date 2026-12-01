import type { EditorProjectSummary, EditorSession, EditorSource, EditorTrack } from '@/types/editor'
import type { PluginDescriptor, PluginHostCapabilities, PluginParameters, PluginScanReport } from '@/utils/pluginHost'

function makePeaks(seed: number, length = 360, intensity = 0.85): number[] {
  return Array.from({ length }, (_, index) => {
    const t = index / length
    const section = 0.55 + 0.45 * Math.sin(t * Math.PI * 5 + seed)
    const transient = Math.abs(Math.sin(index * 0.21 + seed * 1.7) * Math.cos(index * 0.061 - seed))
    const grit = Math.abs(Math.sin(index * 1.37 + seed)) * 0.18
    return Number(Math.min(1, Math.max(0.03, (transient * section + grit) * intensity)).toFixed(3))
  })
}

const now = Date.now()

export const STORY_EDITOR_CAPABILITIES: PluginHostCapabilities = {
  enabled: true,
  platform: 'windows',
  formats: ['vst3', 'au'],
  nativeEditor: true,
  nativeEditorFormats: ['vst3', 'au'],
  recording: true,
  experimental: true,
  labBuild: false,
  scanControl: true,
  catalogCache: true,
  nativeTransport: true,
  defaultDirectories: [
    'C:/Program Files/Common Files/VST3',
    'D:/AudioPlugins/VST3',
  ],
}

export const STORY_VST_PLUGINS: PluginDescriptor[] = [
  {
    id: 'vst3:fabfilter-pro-q3',
    classId: '5653544651337066616266696c746572',
    name: 'FabFilter Pro-Q 3',
    vendor: 'FabFilter',
    version: '3.24.0',
    path: 'C:/Program Files/Common Files/VST3/FabFilter Pro-Q 3.vst3',
    isInstrument: false,
    format: 'vst3',
    category: 'Fx|EQ',
    subCategories: ['EQ'],
  },
  {
    id: 'vst3:valhalla-vintageverb',
    classId: '5653545656565676616c68616c6c6131',
    name: 'ValhallaVintageVerb',
    vendor: 'Valhalla DSP',
    version: '4.0.5',
    path: 'C:/Program Files/Common Files/VST3/ValhallaVintageVerb.vst3',
    isInstrument: false,
    format: 'vst3',
    category: 'Fx|Reverb',
    subCategories: ['Reverb'],
  },
  {
    id: 'vst3:tdr-kotelnikov',
    classId: '5653545444524b746f6b796f6461776e',
    name: 'TDR Kotelnikov',
    vendor: 'Tokyo Dawn Labs',
    version: '1.6.5',
    path: 'C:/Program Files/Common Files/VST3/TDR Kotelnikov.vst3',
    isInstrument: false,
    format: 'vst3',
    category: 'Fx|Dynamics',
    subCategories: ['Dynamics'],
  },
  {
    id: 'vst3:loudmax-limiter',
    classId: '5653544c4d41586c6f75646d61783134',
    name: 'LoudMax',
    vendor: 'Thomas Mundt',
    version: '1.45.0',
    path: 'D:/AudioPlugins/VST3/LoudMax.vst3',
    isInstrument: false,
    format: 'vst3',
    category: 'Fx|Mastering',
    subCategories: ['Mastering'],
  },
]

export const STORY_PLUGIN_SCAN_REPORT: PluginScanReport = {
  plugins: STORY_VST_PLUGINS,
  failures: [
    {
      path: 'D:/AudioPlugins/VST3/BrokenLegacy32bit.vst3',
      message: 'Failed to load VST3 module: unsupported 32-bit binary architecture.',
    },
  ],
  scanned: 5,
  cached: 4,
  blacklisted: [
    {
      path: 'D:/AudioPlugins/VST3/CrashOnInit.vst3',
      name: 'CrashOnInit',
      reason: 'timeout',
      addedAt: now - 86_400_000,
    },
  ],
  cancelled: false,
}

export const STORY_PLUGIN_PARAMETERS: PluginParameters = {
  projectId: 'edit_story_main',
  sessionId: 'story-plugin-session-1',
  stateRevision: 3,
  position: 4.2,
  playing: false,
  duration: 18,
  params: [
    { id: 'bypass', name: 'Bypass', min: 0, max: 1, default: 0, unit: '', taper: 'Toggle', choices: [] },
    { id: 'mode', name: 'Processing Mode', min: 0, max: 2, default: 0, unit: '', taper: 'Choice', choices: ['Zero Latency', 'Natural Phase', 'Linear Phase'] },
    { id: 'low_cut', name: 'Low Cut Frequency', min: 20, max: 400, default: 80, unit: 'Hz', taper: 'Log', choices: [] },
    { id: 'air_gain', name: 'Air Shelf Gain', min: -12, max: 12, default: 2.5, unit: 'dB', taper: 'Linear', choices: [] },
    { id: 'mix', name: 'Dry/Wet Mix', min: 0, max: 100, default: 100, unit: '%', taper: 'Linear', choices: [] },
  ],
  values: {
    bypass: 0,
    mode: 1,
    low_cut: 95,
    air_gain: 2.4,
    mix: 85,
  },
}

export function createStoryEditorSession(options: {
  id?: string
  withMissingAsset?: boolean
  withPlugins?: boolean
} = {}): EditorSession {
  const id = options.id || 'edit_story_main'
  const withMissing = options.withMissingAsset === true
  const withPlugins = options.withPlugins !== false

  const sources: EditorSource[] = [
    {
      id: 'src-vocals',
      role: 'stem',
      stemKey: 'Vocals',
      path: 'D:/PymssStudio/Outputs/Midnight_City/Midnight_City_(Vocals).wav',
      name: 'Midnight_City_(Vocals).wav',
      duration: 18,
      sampleRate: 44100,
      channels: 2,
      originKind: 'task-result',
      originRoot: 'D:/PymssStudio/Outputs/Midnight_City',
      relativePath: 'Midnight_City_(Vocals).wav',
      peaks: makePeaks(1, 360, 0.88),
      channelPeaks: [makePeaks(1.1, 360, 0.86), makePeaks(1.4, 360, 0.82)],
    },
    {
      id: 'src-inst',
      role: 'stem',
      stemKey: 'Instrumental',
      path: 'D:/PymssStudio/Outputs/Midnight_City/Midnight_City_(Instrumental).wav',
      name: 'Midnight_City_(Instrumental).wav',
      duration: 18,
      sampleRate: 44100,
      channels: 2,
      originKind: 'task-result',
      originRoot: 'D:/PymssStudio/Outputs/Midnight_City',
      relativePath: 'Midnight_City_(Instrumental).wav',
      peaks: makePeaks(2, 360, 0.78),
      channelPeaks: [makePeaks(2.1, 360, 0.77), makePeaks(2.5, 360, 0.75)],
    },
    {
      id: 'src-drums',
      role: 'stem',
      stemKey: 'Drums',
      path: 'D:/PymssStudio/Outputs/Midnight_City/Midnight_City_(Drums).wav',
      name: 'Midnight_City_(Drums).wav',
      duration: 18,
      sampleRate: 44100,
      channels: 2,
      originKind: 'task-result',
      originRoot: 'D:/PymssStudio/Outputs/Midnight_City',
      relativePath: 'Midnight_City_(Drums).wav',
      peaks: makePeaks(3, 360, 0.94),
      channelPeaks: [makePeaks(3.2, 360, 0.94), makePeaks(3.6, 360, 0.91)],
    },
    {
      id: 'src-ref-harmony',
      role: 'reference',
      path: 'D:/Music/References/Backing_Harmony_Take2.wav',
      name: 'Backing_Harmony_Take2.wav',
      duration: 12,
      sampleRate: 48000,
      channels: 1,
      originKind: 'external',
      originRoot: 'D:/Music/References',
      relativePath: 'Backing_Harmony_Take2.wav',
      missing: withMissing,
      peaks: makePeaks(4, 240, 0.66),
    },
    {
      id: 'src-unused-sfx',
      role: 'reference',
      path: 'D:/Music/References/Vinyl_Crackle_Loop.wav',
      name: 'Vinyl_Crackle_Loop.wav',
      duration: 8,
      sampleRate: 44100,
      channels: 2,
      originKind: 'external',
      originRoot: 'D:/Music/References',
      relativePath: 'Vinyl_Crackle_Loop.wav',
      peaks: makePeaks(5, 160, 0.45),
    },
  ]

  const tracks: EditorTrack[] = [
    {
      id: 'trk-vocals',
      sourceId: 'src-vocals',
      role: 'stem',
      name: 'Vocals',
      color: '#7c9ed9',
      volume: 0.94,
      pan: 0,
      muted: false,
      solo: false,
      fadeIn: 0,
      fadeOut: 0,
      pluginChain: withPlugins
        ? [
            {
              id: 'slot-v-eq',
              format: 'vst3',
              pluginId: 'vst3:fabfilter-pro-q3',
              classId: STORY_VST_PLUGINS[0]!.classId,
              name: 'FabFilter Pro-Q 3',
              path: STORY_VST_PLUGINS[0]!.path,
              bypassed: false,
              state: 'base64:eyJsb3dfY3V0Ijo5NX0=',
            },
            {
              id: 'slot-v-rev',
              format: 'vst3',
              pluginId: 'vst3:valhalla-vintageverb',
              classId: STORY_VST_PLUGINS[1]!.classId,
              name: 'ValhallaVintageVerb',
              path: STORY_VST_PLUGINS[1]!.path,
              bypassed: true,
            },
          ]
        : [],
      clips: [
        {
          id: 'clip-vocals-1',
          assetId: 'src-vocals',
          start: 0.4,
          offset: 0.4,
          duration: 8.2,
          volume: 1,
          fadeIn: 0.45,
          fadeOut: 0.35,
          muted: false,
          locked: false,
        },
        {
          id: 'clip-vocals-2',
          assetId: 'src-vocals',
          start: 9.2,
          offset: 9.2,
          duration: 8.4,
          volume: 1,
          fadeIn: 0.25,
          fadeOut: 0.6,
          muted: false,
          locked: true,
        },
      ],
    },
    {
      id: 'trk-inst',
      sourceId: 'src-inst',
      role: 'stem',
      name: 'Instrumental',
      color: '#70b69d',
      volume: 0.82,
      pan: -0.08,
      muted: false,
      solo: false,
      fadeIn: 0,
      fadeOut: 0,
      pluginChain: withPlugins
        ? [
            {
              id: 'slot-i-comp',
              format: 'vst3',
              pluginId: 'vst3:tdr-kotelnikov',
              classId: STORY_VST_PLUGINS[2]!.classId,
              name: 'TDR Kotelnikov',
              path: STORY_VST_PLUGINS[2]!.path,
              bypassed: false,
            },
          ]
        : [],
      clips: [
        {
          id: 'clip-inst-1',
          assetId: 'src-inst',
          start: 0,
          offset: 0,
          duration: 18,
          volume: 1,
          fadeIn: 0.3,
          fadeOut: 1.2,
          muted: false,
          locked: false,
        },
      ],
    },
    {
      id: 'trk-drums',
      sourceId: 'src-drums',
      role: 'stem',
      name: 'Drums',
      color: '#d0ab70',
      volume: 0.88,
      pan: 0.12,
      muted: true,
      solo: false,
      fadeIn: 0,
      fadeOut: 0,
      pluginChain: [],
      clips: [
        {
          id: 'clip-drums-1',
          assetId: 'src-drums',
          start: 0,
          offset: 0,
          duration: 17.5,
          volume: 1,
          fadeIn: 0,
          fadeOut: 0.5,
          muted: false,
          locked: false,
        },
      ],
    },
    {
      id: 'trk-harmony',
      sourceId: 'src-ref-harmony',
      role: 'reference',
      name: 'Backing Harmony',
      color: '#d084ad',
      volume: 0.72,
      pan: -0.25,
      muted: false,
      solo: false,
      fadeIn: 0,
      fadeOut: 0,
      pluginChain: [],
      clips: [
        {
          id: 'clip-harmony-1',
          assetId: 'src-ref-harmony',
          start: 3.5,
          offset: 0,
          duration: 10.5,
          volume: 0.9,
          fadeIn: 0.5,
          fadeOut: 0.8,
          muted: false,
          locked: false,
        },
      ],
    },
  ]

  return {
    id,
    name: 'Midnight City — Vocal Mix',
    sourceTaskId: 'task-done-single',
    sourceResultDir: 'D:/PymssStudio/Outputs/Midnight_City',
    masterVolume: 0.86,
    masterPan: 0,
    masterLimiter: {
      enabled: true,
      gainDb: 1.8,
      ceilingDb: -1.0,
      attackMs: 5,
      releaseMs: 120,
    },
    pluginChain: withPlugins
      ? [
          {
            id: 'slot-master-lim',
            format: 'vst3',
            pluginId: 'vst3:loudmax-limiter',
            classId: STORY_VST_PLUGINS[3]!.classId,
            name: 'LoudMax',
            path: STORY_VST_PLUGINS[3]!.path,
            bypassed: false,
          },
        ]
      : [],
    sources,
    tracks,
    createdAt: now - 3_600_000,
    updatedAt: now - 120_000,
  }
}

export const STORY_EDITOR_PROJECTS: EditorProjectSummary[] = [
  {
    id: 'edit_story_main',
    name: 'Midnight City — Vocal Mix',
    sourceTaskId: 'task-done-single',
    sourceResultDir: 'D:/PymssStudio/Outputs/Midnight_City',
    createdAt: now - 3_600_000,
    updatedAt: now - 120_000,
    type: 'task',
  },
]
