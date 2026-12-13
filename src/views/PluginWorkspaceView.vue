<script setup lang="ts">
/**
 * Plugin workspace view: opens a plugin-contributed page (protocol v1 view
 * with placement "workspace") as a full page, e.g. a dedicated editor for one
 * plugin's DAG. Entry: /plugin-view/:plugin/:viewId
 */
import { computed, onMounted, ref } from 'vue'
import { useRoute } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { usePluginMarketplace } from '@/features/plugin-marketplace/composable'
import PluginViewHost from '@/features/plugin-marketplace/PluginViewHost.vue'
import { isPluginFormView } from '@/features/plugin-marketplace/toolEntries'

const route = useRoute()
const { t } = useI18n()
const pluginMarket = usePluginMarketplace()
const loading = ref(true)

const pluginName = computed(() => String(route.params.plugin || ''))
const viewId = computed(() => String(route.params.viewId || ''))

const entry = computed(() => {
  const plugin = pluginMarket.snapshot.value?.installed.find(p => p.name === pluginName.value)
  const view = plugin?.contributions?.views?.find(v => v.id === viewId.value)
  // Form tools are rendered on the tools page; workspaces host plugin pages only.
  return plugin && view && !isPluginFormView(view) ? { plugin, view } : null
})

onMounted(async () => {
  if (!pluginMarket.snapshot.value) {
    await pluginMarket.refresh().catch(() => undefined)
  }
  loading.value = false
})
</script>

<template>
  <div class="page plugin-workspace-page">
    <div class="page-header-compact">
      <div>
        <h1>{{ entry?.view.title || viewId }}</h1>
        <p>{{ entry ? t('plugins.workspaceSubtitle', { plugin: entry.view.title || viewId }) : '' }}</p>
      </div>
    </div>
    <n-spin v-if="loading && !entry" />
    <n-alert v-else-if="!entry" type="warning">{{ t('plugins.workspaceMissing') }}</n-alert>
    <PluginViewHost
      v-if="entry"
      :key="`${pluginMarket.snapshot.value?.pluginsDir}/${pluginName}/${viewId}`"
      :plugin-name="pluginName"
      :plugins-root="pluginMarket.snapshot.value?.pluginsDir || ''"
      :view="entry.view"
    />
  </div>
</template>

<style scoped>
.plugin-workspace-page { display: flex; flex-direction: column; gap: 12px; height: 100%; }
</style>
