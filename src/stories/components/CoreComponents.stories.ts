import { defineComponent, ref } from 'vue'
import type { Meta, StoryObj } from '@storybook/vue3-vite'
import AppBrandMark from '@/components/AppBrandMark.vue'
import AppSelect from '@/components/AppSelect.vue'
import AlignedInferenceInputNumber from '@/components/AlignedInferenceInputNumber.vue'
import AudioTrackPicker from '@/components/AudioTrackPicker.vue'
import CustomModelImportDialog from '@/components/CustomModelImportDialog.vue'
import DownloadDetailModal from '@/components/DownloadDetailModal.vue'
import ModelCategorySelect from '@/components/ModelCategorySelect.vue'
import ModelPreparationPanel from '@/components/ModelPreparationPanel.vue'
import ModelProgressBlock from '@/components/ModelProgressBlock.vue'
import ParameterSlider from '@/components/ParameterSlider.vue'
import RuntimeCliSettings from '@/components/RuntimeCliSettings.vue'
import TaskLogConsole from '@/components/TaskLogConsole.vue'
import TaskRecoveryActions from '@/components/TaskRecoveryActions.vue'
import { createStudioHarness } from '../support/studioHarness'
import {
  STORY_AUDIO_TRACKS,
  STORY_DOWNLOAD_TASKS,
  STORY_ERROR_LOGS,
  STORY_LOG_RECORDS,
  STORY_MODELS,
  STORY_TASK_FAILED_OOM,
} from '../support/fixtures'

const meta: Meta = {
  title: 'Components/Core & Models',
}

export default meta
type Story = StoryObj

export const AppSelectAllVariants: Story = {
  render: () =>
    createStudioHarness(
      defineComponent({
        components: { AppSelect },
        setup() {
          const single = ref('wav')
          const multi = ref(['vocals', 'drums'])
          const virtualVal = ref('item-42')
          const basicOptions = [
            { label: 'WAV (32-bit Float)', value: 'wav' },
            { label: 'FLAC (24-bit)', value: 'flac' },
            { label: 'MP3 (320 kbps)', value: 'mp3' },
            { label: 'M4A (AAC)', value: 'm4a' },
          ]
          const stemOptions = [
            { label: 'Vocals', value: 'vocals' },
            { label: 'Instrumental', value: 'inst' },
            { label: 'Drums', value: 'drums' },
            { label: 'Bass', value: 'bass' },
            { label: 'Piano', value: 'piano' },
          ]
          const hugeOptions = Array.from({ length: 160 }, (_, idx) => ({
            label: `Model Preset #${idx + 1}`,
            value: `item-${idx + 1}`,
          }))
          return { single, multi, virtualVal, basicOptions, stemOptions, hugeOptions }
        },
        template: `
          <div style="display: grid; grid-template-columns: repeat(2, minmax(0, 320px)); gap: 16px;">
            <label style="display: grid; gap: 6px; font-size: 12px;">单选 + 可清空
              <AppSelect v-model:value="single" :options="basicOptions" clearable />
            </label>
            <label style="display: grid; gap: 6px; font-size: 12px;">多选 + 可搜索
              <AppSelect v-model:value="multi" :options="stemOptions" multiple filterable clearable />
            </label>
            <label style="display: grid; gap: 6px; font-size: 12px;">160 项虚拟滚动（Virtualizer）
              <AppSelect v-model:value="virtualVal" :options="hugeOptions" filterable />
            </label>
            <label style="display: grid; gap: 6px; font-size: 12px;">加载中 & 禁用态
              <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 8px;">
                <AppSelect :options="[]" loading placeholder="加载中" />
                <AppSelect :value="'wav'" :options="basicOptions" disabled />
              </div>
            </label>
          </div>
        `,
      }),
      { shell: 'none' },
    ),
}

export const BrandMarkCategorySliderAndNumber: Story = {
  render: () =>
    createStudioHarness(
      defineComponent({
        components: { AppBrandMark, ModelCategorySelect, ParameterSlider, AlignedInferenceInputNumber },
        setup() {
          const category = ref('Vocal / Dual')
          const sliderVal = ref(75)
          const chunkVal = ref<number | null>(485100)
          const categoryOptions = [
            { label: '全部类别', value: '' },
            {
              label: '人声',
              value: 'Vocal',
              children: [
                { label: '二分轨', value: 'Vocal / Dual' },
                { label: '伴唱分离', value: 'Vocal / Karaoke' },
              ],
            },
            {
              label: '多轨',
              value: 'Multi-Stem',
              children: [{ label: '六轨分离', value: 'Multi-Stem / 6 Stems' }],
            },
          ]
          return { category, sliderVal, chunkVal, categoryOptions }
        },
        template: `
          <div style="display: grid; gap: 20px; max-width: 560px;">
            <div style="display: flex; align-items: center; gap: 16px;">
              <AppBrandMark :size="28" variant="compact" />
              <AppBrandMark :size="40" shadow />
              <AppBrandMark :size="58" variant="hero" shadow />
            </div>
            <ModelCategorySelect v-model:value="category" :options="categoryOptions" />
            <ParameterSlider v-model:value="sliderVal" :min="0" :max="100" :step="1" label="重叠比例" :value-text="sliderVal + '%'" />
            <AlignedInferenceInputNumber v-model:value="chunkVal" label="分块长度 (samples)" :step="44100" :alignment-step="1024" :min="1025" />
          </div>
        `,
      }),
      { shell: 'none' },
    ),
}

export const AudioTrackPickerStates: Story = {
  render: () =>
    createStudioHarness(
      defineComponent({
        components: { AudioTrackPicker },
        setup() {
          const selectedSingle = ref([0, 1])
          const selectedEmpty = ref<number[]>([])
          return { selectedSingle, selectedEmpty, tracks: STORY_AUDIO_TRACKS }
        },
        template: `
          <div style="display: grid; gap: 20px; max-width: 560px;">
            <AudioTrackPicker v-model="selectedSingle" :tracks="tracks" file-name="Live_Concert_4K.mkv" :batch="false" />
            <AudioTrackPicker v-model="selectedEmpty" :tracks="tracks.slice(0, 3)" file-name="No_Track_Selected.mkv" :batch="false" />
            <AudioTrackPicker :model-value="[0]" :tracks="tracks" file-name="Batch_Item_Collapsed.mkv" :batch="true" disabled />
          </div>
        `,
      }),
      { shell: 'none' },
    ),
}

export const ModelProgressAndPreparation: Story = {
  render: () =>
    createStudioHarness(
      defineComponent({
        components: { ModelProgressBlock, ModelPreparationPanel },
        template: `
          <div style="display: grid; gap: 18px; max-width: 680px;">
            <ModelProgressBlock status="downloading" label="SCNet-XL-Instrumental-v2" message="17.5 MB/s · 204 MB / 318 MB" :progress="64" files-text="1 / 2" />
            <ModelProgressBlock status="paused" label="BandIt-Plus-DnR-Speech" message="已暂停，保留断点续传" :progress="22" files-text="0 / 2" />
            <ModelProgressBlock status="error" label="MDX23C-8KFFT-InstVoc-HQ" message="连接超时（Read timed out）" :progress="38" files-text="1 / 2" />
            <ModelProgressBlock status="done" label="BS-Roformer-Viperx-1297" message="校验完成" :progress="100" files-text="2 / 2" />
            <ModelPreparationPanel />
          </div>
        `,
      }),
      {
        shell: 'none',
        setup: ({ model }) => {
          model.models = STORY_MODELS.map(m => ({ ...m, downloaded: false }))
        },
      },
    ),
}

export const RuntimeCliSettingsVariants: Story = {
  render: () =>
    createStudioHarness(
      defineComponent({
        components: { RuntimeCliSettings },
        template: `
          <div style="display: grid; gap: 18px; max-width: 680px;">
            <RuntimeCliSettings launcher="D:/PymssStudio/bin/pymss-studio.exe" platform="windows" />
            <RuntimeCliSettings launcher="/Applications/Pymss Studio.app/Contents/MacOS/pymss-studio" platform="macos" compact />
            <RuntimeCliSettings launcher="/opt/pymss-studio/pymss-studio.AppImage" platform="linux" :extract-and-run="true" />
          </div>
        `,
      }),
      { shell: 'none' },
    ),
}

export const TaskLogConsoleAndRecovery: Story = {
  render: () =>
    createStudioHarness(
      defineComponent({
        components: { TaskLogConsole, TaskRecoveryActions },
        setup() {
          return {
            logs: [...STORY_LOG_RECORDS, ...STORY_ERROR_LOGS],
            failedTasks: [STORY_TASK_FAILED_OOM],
          }
        },
        template: `
          <div style="display: grid; gap: 16px; max-width: 780px;">
            <TaskRecoveryActions :tasks="failedTasks" />
            <div style="height: 280px;">
              <TaskLogConsole :lines="logs" />
            </div>
            <div style="height: 120px;">
              <TaskLogConsole :lines="[]" compact />
            </div>
          </div>
        `,
      }),
      { shell: 'none' },
    ),
}

export const DownloadDetailModalDownloading: Story = {
  render: () =>
    createStudioHarness(
      defineComponent({
        components: { DownloadDetailModal },
        setup() {
          return { task: STORY_DOWNLOAD_TASKS['SCNet-XL-Instrumental-v2']! }
        },
        template: '<DownloadDetailModal :show="true" :task="task" model-name="SCNet-XL-Instrumental-v2" />',
      }),
      { shell: 'none' },
    ),
}

export const DownloadDetailModalErrorWithLogs: Story = {
  render: () =>
    createStudioHarness(
      defineComponent({
        components: { DownloadDetailModal },
        setup() {
          return { task: STORY_DOWNLOAD_TASKS['MDX23C-8KFFT-InstVoc-HQ']! }
        },
        template: '<DownloadDetailModal :show="true" :task="task" model-name="MDX23C-8KFFT-InstVoc-HQ" />',
      }),
      { shell: 'none' },
    ),
}

export const CustomModelImportDialogStandalone: Story = {
  render: () =>
    createStudioHarness(
      defineComponent({
        components: { CustomModelImportDialog },
        template: '<CustomModelImportDialog :show="true" />',
      }),
      { shell: 'none' },
    ),
}
