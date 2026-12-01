import { computed, defineComponent, ref } from 'vue'
import type { Meta, StoryObj } from '@storybook/vue3-vite'
import EditorAssetPanel from '@/components/editor/EditorAssetPanel.vue'
import EditorChannelStrip from '@/components/editor/EditorChannelStrip.vue'
import EditorExportDialog from '@/components/editor/EditorExportDialog.vue'
import EditorInsertList from '@/components/editor/EditorInsertList.vue'
import EditorInspectorPanel from '@/components/editor/EditorInspectorPanel.vue'
import EditorLevelMeter from '@/components/editor/EditorLevelMeter.vue'
import EditorMasterLimiter from '@/components/editor/EditorMasterLimiter.vue'
import EditorMixerConsole from '@/components/editor/EditorMixerConsole.vue'
import EditorPanBar from '@/components/editor/EditorPanBar.vue'
import EditorParameterSlider from '@/components/editor/EditorParameterSlider.vue'
import EditorPluginPanel from '@/components/editor/EditorPluginPanel.vue'
import EditorPluginParameters from '@/components/editor/EditorPluginParameters.vue'
import EditorShortcutsDialog from '@/components/editor/EditorShortcutsDialog.vue'
import EditorStatusToasts from '@/components/editor/EditorStatusToasts.vue'
import EditorTransportBar from '@/components/editor/EditorTransportBar.vue'
import EditorWaveform from '@/components/editor/EditorWaveform.vue'
import { provideEditorInsertHost } from '@/composables/useEditorInsertHost'
import { createStudioHarness } from '../support/studioHarness'
import { createStoryEditorSession } from '../support/fixtures'

const meta: Meta = {
  title: 'Components/Editor',
}

export default meta
type Story = StoryObj

export const TransportBarStates: Story = {
  render: () =>
    createStudioHarness(
      defineComponent({
        components: { EditorTransportBar },
        setup() {
          const tool = ref<'selection' | 'razor'>('selection')
          const snap = ref(true)
          return { tool, snap }
        },
        template: `
          <div style="display: grid; gap: 18px;">
            <EditorTransportBar
              project-name="Midnight City — Vocal Mix"
              :track-count="4"
              :current-time="4.85"
              :duration="18"
              transport-visual-state="pause"
              :transport-can-toggle="true"
              :loop="true"
              :follow-playback="true"
              :timeline-tool="tool"
              :snapping-enabled="snap"
              :can-undo="true"
              :can-redo="true"
              :asset-panel-visible="true"
              :mixer-panel-visible="true"
              :inspector-panel-visible="true"
              :master-volume="0.86"
              :master-pan="0"
              :missing-asset-count="2"
              :missing-asset-preview="['Backing_Harmony_Take2.wav', 'Strings_Pad.wav']"
              recording-state="recording"
              :recording-elapsed="12.4"
              :recording-input-level="0.62"
              :recording-devices="[{ deviceId: 'mic-1', label: 'Shure MV7 USB Podcast Microphone' }]"
              @update:timeline-tool="tool = $event"
              @toggle-snapping="snap = !snap"
            />
          </div>
        `,
      }),
      { shell: 'none' },
    ),
}

export const MixerConsoleAndMeters: Story = {
  render: () =>
    createStudioHarness(
      defineComponent({
        components: { EditorMixerConsole, EditorChannelStrip, EditorPanBar, EditorLevelMeter, EditorParameterSlider },
        setup() {
          const session = createStoryEditorSession()
          const pan = ref(-0.25)
          const vol = ref(0.82)
          return {
            session,
            pan,
            vol,
            trackLevels: {
              'trk-vocals': [0.76, 0.72] as [number, number],
              'trk-inst': [0.58, 0.54] as [number, number],
              'trk-drums': [0.0, 0.0] as [number, number],
              'trk-harmony': [0.95, 0.91] as [number, number],
            },
          }
        },
        template: `
          <div style="display: grid; gap: 20px;">
            <div style="height: 310px; border: 1px solid var(--outline); border-radius: 12px; overflow: hidden;">
              <EditorMixerConsole
                :tracks="session.tracks"
                selected-track-id="trk-vocals"
                :master-volume="session.masterVolume"
                :master-pan="session.masterPan"
                :track-levels="trackLevels"
                :master-level="[0.84, 0.8]"
                :height="310"
              />
            </div>
            <div style="display: flex; flex-wrap: wrap; gap: 24px; align-items: center; padding: 16px; border: 1px solid var(--outline); border-radius: 12px; background: var(--surface-1);">
              <div style="width: 140px;"><EditorPanBar :value="pan" label="Pan" @update:value="pan = $event" /></div>
              <div style="width: 220px;"><EditorParameterSlider :value="vol" :min="0" :max="1.5" :step="0.01" :default-value="1" label="Gain" @update:value="vol = $event" /></div>
              <div style="width: 180px;"><EditorLevelMeter :levels="[0.72, 1.05]" orientation="horizontal" label="Clipping Stereo Meter" /></div>
            </div>
          </div>
        `,
      }),
      { shell: 'none' },
    ),
}

export const InspectorAndMasterLimiter: Story = {
  render: () =>
    createStudioHarness(
      defineComponent({
        components: { EditorInspectorPanel, EditorMasterLimiter },
        setup() {
          const session = createStoryEditorSession({ withMissingAsset: false })
          return {
            session,
            track: session.tracks[0]!,
            clip: session.tracks[0]!.clips![0]!,
            source: session.sources[0]!,
          }
        },
        template: `
          <div style="display: grid; grid-template-columns: 320px 320px; gap: 20px; align-items: start;">
            <div style="height: 640px; border: 1px solid var(--outline); border-radius: 12px; overflow: hidden;">
              <EditorInspectorPanel
                :tracks="session.tracks"
                :selected-track="track"
                :selected-clip="clip"
                :selected-source="source"
                :master-volume="session.masterVolume"
                :master-pan="session.masterPan"
                :master-limiter="session.masterLimiter!"
                :master-level="[0.65, 0.62]"
                :track-level="[0.74, 0.71]"
                :duration="18"
                :asset-count="session.sources.length"
                :last-export="{ path: 'D:/PymssStudio/Outputs/Midnight_City/mix.wav', format: 'wav', duration: 18, sampleRate: 44100, channels: 2 }"
              />
            </div>
            <div style="height: 640px; border: 1px solid var(--outline); border-radius: 12px; overflow: hidden;">
              <EditorInspectorPanel
                :tracks="session.tracks"
                :selected-track="null"
                :selected-clip="null"
                :selected-source="null"
                :master-volume="session.masterVolume"
                :master-pan="session.masterPan"
                :master-limiter="session.masterLimiter!"
                :master-level="[0.65, 0.62]"
                :track-level="[0, 0]"
                :duration="18"
                :asset-count="session.sources.length"
                :last-export="{ path: 'D:/PymssStudio/Outputs/Midnight_City/mix.wav', format: 'wav', duration: 18, sampleRate: 44100, channels: 2 }"
              />
            </div>
          </div>
        `,
      }),
      { shell: 'none' },
    ),
}

export const AssetPanelAndWaveform: Story = {
  render: () =>
    createStudioHarness(
      defineComponent({
        components: { EditorAssetPanel, EditorWaveform },
        setup() {
          const session = createStoryEditorSession({ withMissingAsset: true })
          const tree = [
            {
              key: 'stems',
              name: 'Midnight_City (Stems)',
              path: 'D:/PymssStudio/Outputs/Midnight_City',
              expanded: true,
              children: [],
              assets: session.sources.filter(s => s.role === 'stem'),
            },
            {
              key: 'refs',
              name: 'References',
              path: 'D:/Music/References',
              expanded: true,
              children: [],
              assets: session.sources.filter(s => s.role === 'reference'),
            },
          ]
          return {
            session,
            tree,
            trackColors: {
              'src-vocals': ['#7c9ed9'],
              'src-inst': ['#70b69d'],
              'src-drums': ['#d0ab70'],
              'src-ref-harmony': ['#d084ad'],
            },
          }
        },
        template: `
          <div style="display: grid; grid-template-columns: 280px 1fr; gap: 20px; align-items: start;">
            <div style="height: 520px; border: 1px solid var(--outline); border-radius: 12px; overflow: hidden;">
              <EditorAssetPanel :sources="session.sources" :tree="tree" :track-colors="trackColors" />
            </div>
            <div style="display: grid; gap: 14px;">
              <div style="height: 92px; border-radius: 10px; overflow: hidden; background: var(--surface-2); border: 1px solid var(--outline);">
                <EditorWaveform
                  :peaks="session.sources[0]!.peaks!"
                  :channel-peaks="session.sources[0]!.channelPeaks"
                  color="#7c9ed9"
                  :width="640"
                  :height="92"
                  :duration="18"
                  :fade-in="1.6"
                  :fade-out="2.2"
                />
              </div>
              <div style="height: 68px; border-radius: 10px; overflow: hidden; background: var(--surface-2); border: 1px solid var(--outline);">
                <EditorWaveform
                  :peaks="session.sources[3]!.peaks!"
                  color="#d084ad"
                  :width="640"
                  :height="68"
                  :duration="12"
                  :fade-in="0.8"
                  :fade-out="1.2"
                />
              </div>
            </div>
          </div>
        `,
      }),
      { shell: 'none' },
    ),
}

export const ExportDialogExportingProgress: Story = {
  render: () =>
    createStudioHarness(
      defineComponent({
        components: { EditorExportDialog },
        template: `
          <EditorExportDialog
            :show="true"
            format="flac"
            wav-bit-depth="FLOAT"
            flac-bit-depth="PCM_24"
            :sample-rate="48000"
            :peak-protection="true"
            file-name="Midnight_City_Final_Mix"
            export-dir="D:/PymssStudio/Outputs/Midnight_City"
            :exporting="true"
            :export-cancelling="false"
            :export-progress-percentage="68"
            export-progress-phase="Rendering tracks through VST3 chain…"
            :duration="18"
            :track-count="4"
          />
        `,
      }),
      { shell: 'none' },
    ),
}

export const ShortcutsDialogStandalone: Story = {
  render: () =>
    createStudioHarness(
      defineComponent({
        components: { EditorShortcutsDialog },
        template: '<EditorShortcutsDialog :show="true" />',
      }),
      { shell: 'none' },
    ),
}

export const StatusToastsStandalone: Story = {
  render: () =>
    createStudioHarness(
      defineComponent({
        components: { EditorStatusToasts },
        setup() {
          const toastsRef = ref<InstanceType<typeof EditorStatusToasts> | null>(null)
          setTimeout(() => {
            toastsRef.value?.show('吸附已开启 (S)', true)
            toastsRef.value?.show('已切换为剪刀工具 (C)')
            toastsRef.value?.show('吸附已关闭', false)
          }, 80)
          return { toastsRef }
        },
        template: '<div style="min-height: 220px;"><EditorStatusToasts ref="toastsRef" :animate="true" /></div>',
      }),
      { shell: 'none' },
    ),
}

export const InsertListAndPluginManager: Story = {
  render: () =>
    createStudioHarness(
      defineComponent({
        components: { EditorInsertList, EditorPluginPanel },
        setup() {
          const session = createStoryEditorSession({ withPlugins: true })
          const panelRef = ref<InstanceType<typeof EditorPluginPanel> | null>(null)
          provideEditorInsertHost(computed(() => panelRef.value?.insertHost ?? null))
          return { session, panelRef, chain: session.tracks[0]!.pluginChain! }
        },
        template: `
          <div style="display: grid; grid-template-columns: 320px 140px; gap: 20px; align-items: start;">
            <div style="padding: 14px; border: 1px solid var(--outline); border-radius: 12px; background: var(--surface-1);">
              <EditorInsertList track-id="trk-vocals" :chain="chain" />
            </div>
            <div style="padding: 10px; border: 1px solid var(--outline); border-radius: 12px; background: var(--surface-1);">
              <EditorInsertList track-id="trk-vocals" :chain="chain" compact :rows="4" />
            </div>
            <EditorPluginPanel ref="panelRef" :session="session" selected-track-id="trk-vocals" />
          </div>
        `,
      }),
      {
        shell: 'none',
        setup: ({ editor }) => {
          editor.session = createStoryEditorSession({ withPlugins: true })
        },
      },
    ),
}

export const PluginParametersStandalone: Story = {
  render: () =>
    createStudioHarness(
      defineComponent({
        components: { EditorPluginParameters },
        setup() {
          const session = createStoryEditorSession({ withPlugins: true })
          return { session }
        },
        template: `
          <div style="max-width: 560px; padding: 16px; border: 1px solid var(--outline); border-radius: 12px; background: var(--surface-1);">
            <EditorPluginParameters :session="session" slot-id="slot-v-eq" />
          </div>
        `,
      }),
      { shell: 'none' },
    ),
}
