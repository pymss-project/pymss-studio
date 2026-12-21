<script setup lang="ts">
import { computed } from 'vue'
import { useRoute } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { useAppStore } from '@/stores/app'
import { useUpdateStore } from '@/stores/update'
import { focusUpdateTarget, useUpdateAvailability } from '@/composables/useUpdateAvailability'
import { useSettingsStore } from '@/stores/settings'
import {
  CloudDownloadOutline,
  MusicalNotesOutline,
  CubeOutline,
  GitNetworkOutline,
  FolderOpenOutline,
  ConstructOutline,
  ExtensionPuzzleOutline,
  SettingsOutline,
  TerminalOutline,
} from '@vicons/ionicons5'

const route = useRoute()
const { t } = useI18n()
const settings = useSettingsStore()
const updates = useUpdateStore()
const availability = useUpdateAvailability(useAppStore(), updates)
const updateTarget = computed(() => {
  const { core, software } = availability.value
  return core && software ? '#update-summary' : core ? '#core-update' : '#software-update'
})
const updateHint = computed(() => {
  const { software, core, version } = availability.value
  if (software && core) return t(availability.value.combinedHint)
  if (software) return t(updates.status === 'downloaded' ? 'settings.updateReady' : 'settings.softwareUpdateHint')
  return t(version ? 'settings.coreUpdateHint' : 'settings.coreSyncHint')
})
// Vue Router skips the route watcher when the same shortcut is clicked again.
function refocusUpdates(event: MouseEvent) {
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
  if (route.path !== '/settings' || route.query.section !== 'updates' || route.hash !== updateTarget.value) return
  focusUpdateTarget(updateTarget.value)
}

const mainItems = computed(() => [
  { name: 'separate', path: '/', icon: MusicalNotesOutline, label: t('nav.separate') },
  { name: 'models', path: '/models', icon: CubeOutline, label: t('nav.models') },
  { name: 'workflows', path: '/workflows', icon: GitNetworkOutline, label: t('nav.workflows') },
  { name: 'results', path: '/results', icon: FolderOpenOutline, label: t('nav.results') },
  { name: 'tools', path: '/tools', icon: ConstructOutline, label: t('nav.tools') },
  { name: 'plugins', path: '/plugins', icon: ExtensionPuzzleOutline, label: t('nav.plugins') },
])
const bottomItems = computed(() => [
  ...(settings.developerMode ? [{ name: 'debug', path: '/debug', icon: TerminalOutline, label: t('nav.debug') }] : []),
  { name: 'settings', path: '/settings', icon: SettingsOutline, label: t('nav.settings') },
])
</script>

<template>
  <nav class="side-nav" data-guide="workspace-navigation" :aria-label="t('accessibility.primaryNavigation')">
    <div class="side-nav__main">
      <router-link
        v-for="item in mainItems"
        :key="item.name"
        class="nav-item"
        :class="{ active: route.name === item.name }"
        :to="item.path"
        :title="item.label"
      >
        <span class="nav-icon" aria-hidden="true">
          <n-icon :component="item.icon" :size="18" />
        </span>
        <span>{{ item.label }}</span>
      </router-link>
    </div>
    <router-link
      v-if="availability.count"
      class="nav-item nav-item--updates"
      :to="{ path: '/settings', query: { section: 'updates' }, hash: updateTarget }"
      :title="updateHint"
      :aria-label="updateHint"
      @click="refocusUpdates"
    >
      <span class="nav-icon" aria-hidden="true">
        <n-icon :component="CloudDownloadOutline" :size="18" />
        <span v-if="availability.count > 1" class="update-count">{{ availability.count }}</span>
      </span>
      <span>{{ t('settings.update') }}</span>
    </router-link>
    <div class="side-nav__bottom">
      <router-link
        v-for="item in bottomItems"
        :key="item.name"
        class="nav-item"
        :class="[
          { active: route.name === item.name },
          'nav-item--utility',
          item.name === 'debug' ? 'nav-item--debug' : '',
        ]"
        :to="item.path"
        :title="item.label"
      >
        <span class="nav-icon" aria-hidden="true">
          <n-icon :component="item.icon" :size="18" />
        </span>
        <span>{{ item.label }}</span>
      </router-link>
    </div>
  </nav>
</template>

<style scoped>
.nav-item--updates {
  flex-shrink: 0;
  color: var(--primary);
}
:global(.dark-theme .nav-item--updates) {
  color: var(--primary-strong);
}
.nav-item--updates:hover {
  background: color-mix(in srgb, currentColor 10%, transparent);
}
.nav-item--updates .nav-icon {
  position: relative;
}
.update-count {
  position: absolute;
  top: -5px;
  left: 18px;
  font-size: 10px;
  min-width: 14px;
  line-height: 14px;
  padding: 0 3px;
  border-radius: 999px;
  text-align: center;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  background: var(--primary);
  color: #fff;
}
</style>
