import { defineComponent, ref } from 'vue'
import type { Meta, StoryObj } from '@storybook/vue3-vite'
import AudioParameterDiagram from '@/components/AudioParameterDiagram.vue'
import InferenceChunkPreview from '@/components/InferenceChunkPreview.vue'
import InferenceParameterDiagram from '@/components/InferenceParameterDiagram.vue'
import InferenceParameterFields from '@/components/InferenceParameterFields.vue'
import InferenceParameterHelp from '@/components/InferenceParameterHelp.vue'
import InferenceParameterLesson from '@/components/InferenceParameterLesson.vue'
import InferenceSettingsCard from '@/components/InferenceSettingsCard.vue'
import { INFERENCE_PRESETS } from '@/features/inference/presets'
import type { ParameterHelpTopic } from '@/features/inference/parameterHelp'
import type { CustomParameterIntent } from '@/features/inference/parameters'
import { createStudioHarness } from '../support/studioHarness'
import { STORY_INFERENCE_META_MSS, STORY_INFERENCE_META_VR } from '../support/fixtures'

const meta: Meta = {
  title: 'Components/Inference & Parameter Help',
}

export default meta
type Story = StoryObj

export const InferenceParameterFieldsMSSAndVR: Story = {
  render: () =>
    createStudioHarness(
      defineComponent({
        components: { InferenceParameterFields },
        setup() {
          const mssIntent = ref<CustomParameterIntent>({
            chunkMilliseconds: 11000,
            overlapBasisPoints: 2500,
            batchSize: 2,
          })
          const vrIntent = ref<CustomParameterIntent>({
            batchSize: 2,
            vr: { window_size: 512, aggression: 10, enable_post_process: true },
          })
          return {
            mssIntent,
            vrIntent,
            mssMeta: STORY_INFERENCE_META_MSS.resolution,
            vrMeta: STORY_INFERENCE_META_VR.resolution,
          }
        },
        template: `
          <div style="display: grid; gap: 24px; max-width: 720px;">
            <section style="display: grid; gap: 10px;">
              <h3 style="margin: 0;">MSS 自定义编辑态</h3>
              <InferenceParameterFields v-model:intent="mssIntent" :metadata="mssMeta" mode="custom" />
            </section>
            <section style="display: grid; gap: 10px;">
              <h3 style="margin: 0;">VR 架构编辑态</h3>
              <InferenceParameterFields v-model:intent="vrIntent" :metadata="vrMeta" mode="custom" />
            </section>
            <section style="display: grid; gap: 10px;">
              <h3 style="margin: 0;">加载骨架 & 元数据缺失告警</h3>
              <InferenceParameterFields :loading="true" />
              <InferenceParameterFields />
            </section>
          </div>
        `,
      }),
      { shell: 'none' },
    ),
}

export const AllParameterDiagramsGallery: Story = {
  render: () =>
    createStudioHarness(
      defineComponent({
        components: { InferenceParameterDiagram, AudioParameterDiagram, InferenceChunkPreview },
        setup() {
          const topics: ParameterHelpTopic[] = [
            'chunk',
            'overlap',
            'vrWindow',
            'vrAggression',
            'tta',
            'vrTta',
            'standardize',
            'normalize',
            'batch',
            'bitDepth',
            'bitRate',
          ]
          return { topics }
        },
        template: `
          <div style="display: grid; gap: 18px; max-width: 960px;">
            <InferenceChunkPreview :chunk="485100" :overlap="97020" :sample-rate="44100" />
            <div style="display: grid; grid-template-columns: repeat(auto-fill, minmax(360px, 1fr)); gap: 16px;">
              <div
                v-for="topic in topics"
                :key="topic"
                style="padding: 14px; border-radius: 12px; border: 1px solid var(--outline); background: var(--surface-1);"
              >
                <div style="font-size: 12px; color: var(--primary-strong); margin-bottom: 8px; font-weight: 600;">
                  topic: {{ topic }}
                </div>
                <InferenceParameterDiagram :topic="topic" />
              </div>
            </div>
          </div>
        `,
      }),
      { shell: 'none' },
    ),
}

export const InferenceParameterHelpModal: Story = {
  render: () =>
    createStudioHarness(
      defineComponent({
        components: { InferenceParameterHelp },
        template: '<InferenceParameterHelp :show="true" model-type="bs_roformer" />',
      }),
      { shell: 'none' },
    ),
}

export const InferenceParameterLessonVR: Story = {
  render: () =>
    createStudioHarness(
      defineComponent({
        components: { InferenceParameterLesson },
        template: `
          <div style="max-width: 680px;">
            <InferenceParameterLesson
              topic="vrAggression"
              progress="2 / 5"
              :topics="['vrWindow', 'vrAggression', 'vrTta', 'batch', 'normalize']"
            />
          </div>
        `,
      }),
      { shell: 'none' },
    ),
}

export const InferenceSettingsCardWrapper: Story = {
  render: () =>
    createStudioHarness(
      defineComponent({
        components: { InferenceSettingsCard, InferenceParameterFields },
        setup() {
          const tta = ref(true)
          const intent = ref<CustomParameterIntent>({ chunkMilliseconds: 11000, overlapBasisPoints: 2000 })
          return { tta, intent, presets: INFERENCE_PRESETS, meta: STORY_INFERENCE_META_MSS.resolution }
        },
        template: `
          <div style="max-width: 680px;">
            <InferenceSettingsCard v-model:tta="tta" :presets="presets" active-preset="balanced">
              <InferenceParameterFields v-model:intent="intent" :metadata="meta" mode="custom" />
            </InferenceSettingsCard>
          </div>
        `,
      }),
      { shell: 'none' },
    ),
}
