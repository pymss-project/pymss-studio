import { defineComponent, ref } from 'vue'
import type { Meta, StoryObj } from '@storybook/vue3-vite'
import { NAlert, NButton, NCard, NInput, NProgress, NSwitch, NTag } from 'naive-ui'
import { useI18n } from 'vue-i18n'
import AppBrandMark from '@/components/AppBrandMark.vue'
import AppSelect from '@/components/AppSelect.vue'

const FoundationsOverview = defineComponent({
  name: 'FoundationsOverview',
  components: { AppBrandMark, AppSelect, NAlert, NButton, NCard, NInput, NProgress, NSwitch, NTag },
  setup() {
    const { t } = useI18n()
    const format = ref('wav')
    const query = ref('')
    const enabled = ref(true)
    const formatOptions = [
      { label: 'WAV (32-bit Float)', value: 'wav' },
      { label: 'FLAC (24-bit Lossless)', value: 'flac' },
      { label: 'MP3 (320 kbps)', value: 'mp3' },
      { label: 'M4A (AAC 256 kbps)', value: 'm4a' },
    ]
    const surfaces = [
      { name: '--surface', cssVar: 'var(--surface)' },
      { name: '--surface-1', cssVar: 'var(--surface-1)' },
      { name: '--surface-2', cssVar: 'var(--surface-2)' },
      { name: '--surface-3', cssVar: 'var(--surface-3)' },
      { name: '--primary', cssVar: 'var(--primary)' },
      { name: '--primary-strong', cssVar: 'var(--primary-strong)' },
      { name: '--primary-soft', cssVar: 'var(--primary-soft)' },
      { name: '--success', cssVar: 'var(--success)' },
      { name: '--warning', cssVar: 'var(--warning)' },
      { name: '--danger', cssVar: 'var(--danger)' },
    ]
    return { t, format, query, enabled, formatOptions, surfaces }
  },
  template: `
    <div style="display: grid; gap: 20px; max-width: 920px;">
      <section style="display: flex; align-items: center; gap: 14px;">
        <AppBrandMark :size="44" shadow />
        <div style="display: grid; gap: 4px;">
          <h2 style="margin: 0; font-size: 18px; color: var(--on-surface-heading);">
            Pymss Studio — Design Foundations
          </h2>
          <p style="margin: 0; font-size: 13px; color: var(--on-surface-muted);">
            通过顶部工具栏可实时切换 Dark / Light 主题、Blue / Pink / Sky / Teal 强调色、简体中文 / English 语言、动效开关与响应式视口。
          </p>
        </div>
      </section>

      <section style="display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 10px;">
        <div
          v-for="item in surfaces"
          :key="item.name"
          style="display: grid; gap: 6px; padding: 10px; border: 1px solid var(--outline); border-radius: 10px; background: var(--surface-1);"
        >
          <div :style="{ height: '32px', borderRadius: '6px', background: item.cssVar, border: '1px solid var(--outline)' }" />
          <code style="font-size: 12px; color: var(--on-surface-muted);">{{ item.name }}</code>
        </div>
      </section>

      <n-card size="small" :title="t('nav.separate')">
        <div style="display: grid; gap: 14px;">
          <div style="display: flex; flex-wrap: wrap; align-items: center; gap: 10px;">
            <n-button type="primary">{{ t('common.confirm') }}</n-button>
            <n-button secondary>{{ t('common.cancel') }}</n-button>
            <n-button type="warning" secondary>{{ t('common.retry') }}</n-button>
            <n-button type="error" secondary>{{ t('common.remove') }}</n-button>
            <n-button quaternary>{{ t('common.close') }}</n-button>
            <n-button disabled>{{ t('common.loading') }}</n-button>
          </div>
          <div style="display: flex; flex-wrap: wrap; align-items: center; gap: 8px;">
            <n-tag type="info">Info</n-tag>
            <n-tag type="success">{{ t('tasks.statusDone') }}</n-tag>
            <n-tag type="warning">{{ t('tasks.statusCancelled') }}</n-tag>
            <n-tag type="error">{{ t('tasks.statusFailed') }}</n-tag>
            <n-switch v-model:value="enabled" />
            <div style="width: 210px;">
              <n-input v-model:value="query" :placeholder="t('models.search')" clearable />
            </div>
            <div style="width: 220px;">
              <AppSelect v-model:value="format" :options="formatOptions" :aria-label="t('tools.outputFormat')" />
            </div>
          </div>
          <n-progress type="line" :percentage="68" processing />
          <div style="display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px;">
            <n-alert type="info" :bordered="false">Info alert token preview</n-alert>
            <n-alert type="success" :bordered="false">Success alert token preview</n-alert>
            <n-alert type="warning" :bordered="false">Warning alert token preview</n-alert>
            <n-alert type="error" :bordered="false">Error alert token preview</n-alert>
          </div>
        </div>
      </n-card>
    </div>
  `,
})

const meta: Meta<typeof FoundationsOverview> = {
  title: 'Foundations/Overview',
  component: FoundationsOverview,
}

export default meta

type Story = StoryObj<typeof FoundationsOverview>

export const Default: Story = {}
