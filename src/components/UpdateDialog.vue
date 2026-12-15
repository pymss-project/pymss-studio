<script setup lang="ts">
import { computed, h, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { NButton, useNotification, type NotificationReactive } from 'naive-ui'
import { ChevronForwardOutline } from '@vicons/ionicons5'
import { open } from '@tauri-apps/plugin-shell'
import { useUpdateStore } from '@/stores/update'
import { formatBytes } from '@/utils/format'

const { t, locale } = useI18n()
const notification = useNotification()
const updates = useUpdateStore()
const error = ref('')
let readyNotification: NotificationReactive | undefined

const downloading = computed(() => updates.status === 'downloading')
const downloaded = computed(() => updates.status === 'downloaded')
// Installation progress and failures are shown by the blocking installation dialog.
const visible = computed(() => updates.dialogVisible && !updates.isInstallOverlayVisible && Boolean(updates.availableUpdate))
const language = computed(() => locale.value.startsWith('zh') ? 'zh-CN' : 'en')
const highlights = computed(() => updates.releaseNotes[language.value] || [])
const upgradeNotes = computed(() => updates.upgradeNotes[language.value] || [])
const title = computed(() => t(downloaded.value ? 'settings.updateReady' : downloading.value ? 'settings.updateDownloading' : 'settings.updateAvailable'))
const progressLabel = computed(() => {
  if (updates.downloadTotalBytes <= 0) return formatBytes(updates.downloadDownloadedBytes)
  return `${formatBytes(updates.downloadDownloadedBytes)} / ${formatBytes(updates.downloadTotalBytes)}`
})
const speedLabel = computed(() => updates.downloadSpeedBytesPerSecond > 0 ? `${formatBytes(updates.downloadSpeedBytesPerSecond)}/s` : '')
const notice = computed(() => error.value || (downloaded.value ? updates.installationBlockedReason : ''))

function report(cause: unknown) {
  error.value = cause instanceof Error ? cause.message : String(cause)
}

function hide() {
  updates.dialogVisible = false
}

function closeReadyNotification() {
  readyNotification?.destroy()
  readyNotification = undefined
}

async function remindLater() {
  error.value = ''
  try {
    await updates.deferUntilNextLaunch()
    hide()
  } catch (cause) {
    report(cause)
  }
}

async function download() {
  error.value = ''
  try {
    await updates.downloadAndInstall()
  } catch (cause) {
    // A failed download or installation opens the installation dialog with its details.
    if (!updates.isInstallOverlayVisible) report(cause)
  }
}

async function restart() {
  error.value = ''
  try {
    await updates.restartToUpdate()
  } catch (cause) {
    report(cause)
  }
}

async function openReleasePage() {
  error.value = ''
  try {
    await open(updates.manualInstallUrl || `https://github.com/pymss-project/pymss-studio/releases/tag/v${encodeURIComponent(updates.latestVersion)}`)
  } catch (cause) {
    report(cause)
  }
}

watch(() => updates.dialogVisible, (shown) => {
  error.value = ''
  if (shown) closeReadyNotification()
})

watch(() => updates.status, (status) => {
  if (status !== 'downloaded') closeReadyNotification()
  else if (!updates.dialogVisible && !readyNotification) {
    readyNotification = notification.info({
      title: t('settings.updateReady'),
      content: t('settings.updateReadyNotification', { version: updates.latestVersion }),
      action: () => h(NButton, { size: 'small', type: 'primary', onClick: () => { updates.dialogVisible = true } }, { default: () => t('settings.updateView') }),
      onClose: () => { readyNotification = undefined },
    })
  }
})

onBeforeUnmount(closeReadyNotification)
</script>

<template>
  <n-modal :show="visible" :mask-closable="false" :auto-focus="false" @esc="hide">
    <n-card class="update-dialog" :bordered="false" size="small" role="dialog" aria-modal="true" :aria-label="title">
      <header class="update-dialog__head">
        <span class="update-dialog__status">{{ title }}</span>
        <div class="update-dialog__version">
          <strong>{{ updates.latestVersion }}</strong>
          <n-tag v-if="updates.updateIsPrerelease" type="warning" size="small" :bordered="false">{{ t('settings.updatePrereleaseBadge') }}</n-tag>
        </div>
        <span class="update-dialog__current">{{ t('settings.updateCurrentVersion', { version: updates.currentVersion }) }}</span>
      </header>

      <section v-if="highlights.length" class="update-dialog__notes">
        <h3>{{ t('settings.updateHighlights') }}</h3>
        <ul>
          <li v-for="(item, index) in highlights" :key="index">{{ item }}</li>
        </ul>
      </section>
      <details v-if="upgradeNotes.length" class="update-dialog__upgrade">
        <summary>
          <n-icon class="update-dialog__chevron" :component="ChevronForwardOutline" size="13" />
          {{ t('settings.updateUpgradeNotes') }}
        </summary>
        <ul>
          <li v-for="(item, index) in upgradeNotes" :key="index">{{ item }}</li>
        </ul>
      </details>
      <n-button class="update-dialog__link" text type="primary" size="small" @click="openReleasePage">{{ t('settings.updateFullNotes') }}</n-button>

      <div v-if="downloading" class="update-dialog__progress">
        <n-progress type="line" :height="4" :show-indicator="false" :percentage="updates.downloadProgressPercent" :aria-label="title" :aria-valuetext="`${updates.downloadProgressPercent}%`" />
        <div><span>{{ progressLabel }}</span><span>{{ speedLabel }}</span></div>
      </div>
      <p v-else-if="downloaded && !notice" class="update-dialog__hint">{{ t('settings.updateReadyHint') }}</p>
      <p v-if="notice" class="update-dialog__notice" role="alert">{{ notice }}</p>

      <template #footer>
        <footer class="update-dialog__actions">
          <template v-if="downloaded">
            <n-button secondary :disabled="updates.restarting" @click="hide">{{ t('settings.updateRestartLater') }}</n-button>
            <n-button type="primary" :loading="updates.restarting" :disabled="Boolean(updates.installationBlockedReason)" @click="restart">{{ t('settings.updateRestart') }}</n-button>
          </template>
          <n-button v-else-if="downloading" secondary @click="hide">{{ t('settings.updateDownloadInBackground') }}</n-button>
          <template v-else>
            <n-button secondary @click="remindLater">{{ t('settings.updateRemindLater') }}</n-button>
            <n-button type="primary" @click="download">{{ t('settings.updateDownload') }}</n-button>
          </template>
        </footer>
      </template>
    </n-card>
  </n-modal>
</template>

<style scoped>
.update-dialog {
  width: min(440px, calc(100vw - 24px));
}

.update-dialog.n-card :deep(> .n-card-content) {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 16px;
  padding: 24px;
}

.update-dialog__head {
  display: grid;
  gap: 4px;
}

.update-dialog__status,
.update-dialog__current {
  color: var(--on-surface-muted);
  font-size: 12px;
}

.update-dialog__version {
  display: flex;
  align-items: center;
  gap: 8px;
}

.update-dialog__version strong {
  color: var(--on-surface);
  font-size: 22px;
  font-weight: 600;
  line-height: 1.3;
}

.update-dialog.n-card :deep(> .n-card__footer) {
  padding: 0 24px 24px;
}

.update-dialog__notes h3 {
  margin: 0 0 8px;
  color: var(--on-surface);
  font-size: 13px;
  font-weight: 600;
}

.update-dialog ul {
  display: grid;
  gap: 8px;
  margin: 0;
  padding: 0 0 0 18px;
  color: var(--on-surface);
  font-size: 13px;
  line-height: 1.6;
  overflow-wrap: anywhere;
}

.update-dialog li::marker {
  color: var(--on-surface-muted);
}

.update-dialog__upgrade summary {
  display: flex;
  align-items: center;
  gap: 6px;
  width: fit-content;
  color: var(--on-surface);
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  list-style: none;
}

.update-dialog__upgrade summary::-webkit-details-marker {
  display: none;
}

.update-dialog__chevron {
  color: var(--on-surface-muted);
  transition: transform 0.15s ease;
}

.update-dialog__upgrade[open] .update-dialog__chevron {
  transform: rotate(90deg);
}

.update-dialog__upgrade ul {
  margin-top: 8px;
}

.update-dialog__link {
  justify-self: start;
}

.update-dialog__progress {
  display: grid;
  gap: 8px;
}

.update-dialog__progress > div:last-child {
  display: flex;
  justify-content: space-between;
  color: var(--on-surface-muted);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

.update-dialog__hint,
.update-dialog__notice {
  margin: 0;
  color: var(--on-surface-muted);
  font-size: 12px;
  line-height: 1.6;
}

.update-dialog__notice {
  color: var(--danger);
  overflow-wrap: anywhere;
}

.update-dialog__actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 8px;
}
</style>
