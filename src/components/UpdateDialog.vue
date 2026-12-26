<script setup lang="ts">
import { computed, h, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { NButton, useNotification, type NotificationReactive } from 'naive-ui'
import { ChevronForwardOutline, CloseOutline, CloudDownloadOutline, OpenOutline, RefreshOutline } from '@vicons/ionicons5'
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
const visible = computed(() => updates.dialogVisible && !updates.isInstallOverlayVisible)
const language = computed(() => locale.value.startsWith('zh') ? 'zh-CN' : 'en')
const highlights = computed(() => updates.releaseNotes[language.value] || [])
const upgradeNotes = computed(() => updates.upgradeNotes[language.value] || [])
const title = computed(() => {
  if (updates.status === 'checking') return t('settings.updateChecking')
  if (!updates.hasUpdate) return t(updates.status === 'failed' ? 'settings.updateCheckFailed' : 'settings.updateCurrent')
  if (updates.requiresManualInstall) return t('settings.updateManualInstallTitle')
  if (downloaded.value) return t('settings.updateReady')
  return t(downloading.value ? 'settings.updateDownloading' : 'settings.updateAvailable')
})
const statusTone = computed(() => {
  if (!updates.hasUpdate && updates.status === 'failed') return 'error'
  return downloaded.value ? 'success' : 'info'
})
const progressLabel = computed(() => {
  if (updates.downloadTotalBytes <= 0) return formatBytes(updates.downloadDownloadedBytes)
  return `${formatBytes(updates.downloadDownloadedBytes)} / ${formatBytes(updates.downloadTotalBytes)}`
})
const speedLabel = computed(() => updates.downloadSpeedBytesPerSecond > 0 ? `${formatBytes(updates.downloadSpeedBytesPerSecond)}/s` : '')
const notice = computed(() => !updates.hasUpdate ? updates.error : error.value || (downloaded.value ? updates.installationBlockedReason : ''))

async function recheck() {
  error.value = ''
  try { await updates.checkForUpdates(true) }
  catch { /* The store provides the localized check error. */ }
}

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
      action: () => h(NButton, { size: 'small', type: 'primary', onClick: () => { updates.dialogVisible = true } }, { default: () => t('settings.updateRestartOptions') }),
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
        <div class="update-dialog__head-main">
          <div class="update-dialog__version">
            <strong v-if="updates.latestVersion">v{{ updates.latestVersion }}</strong>
            <span class="update-dialog__pill" :class="`update-dialog__pill--${statusTone}`">
              <span class="update-dialog__pill-dot" aria-hidden="true" />
              {{ title }}
            </span>
            <n-tag v-if="updates.updateIsPrerelease" type="warning" size="small" :bordered="false" round>
              {{ t('settings.updatePrereleaseBadge') }}
            </n-tag>
          </div>
          <span class="update-dialog__current">
            {{ t('settings.updateCurrentVersion', { version: updates.currentVersion }) }}
          </span>
        </div>
        <button type="button" class="update-dialog__close" :aria-label="t('common.close')" :disabled="updates.restarting" @click="hide">
          <n-icon :component="CloseOutline" size="18" />
        </button>
      </header>

      <section v-if="highlights.length || upgradeNotes.length" class="update-dialog__notes-box">
        <div class="update-dialog__notes-head">
          <h3>{{ t('settings.updateHighlights') }}</h3>
          <button v-if="!updates.requiresManualInstall" type="button" class="update-dialog__full-link" @click="openReleasePage">
            <span>{{ t('settings.updateFullNotes') }}</span>
            <n-icon :component="OpenOutline" size="12" />
          </button>
        </div>
        <ul v-if="highlights.length">
          <li v-for="(item, index) in highlights" :key="index">{{ item }}</li>
        </ul>
        <details v-if="upgradeNotes.length" class="update-dialog__upgrade">
          <summary>
            <n-icon class="update-dialog__chevron" :component="ChevronForwardOutline" size="13" />
            {{ t('settings.updateUpgradeNotes') }}
          </summary>
          <ul>
            <li v-for="(item, index) in upgradeNotes" :key="index">{{ item }}</li>
          </ul>
        </details>
      </section>
      <button v-else-if="updates.hasUpdate && !updates.requiresManualInstall" type="button" class="update-dialog__full-link" @click="openReleasePage">
        <span>{{ t('settings.updateFullNotes') }}</span>
        <n-icon :component="OpenOutline" size="12" />
      </button>

      <p v-if="updates.requiresManualInstall" class="update-dialog__hint">
        {{ updates.updateMessage || t('settings.updateManualInstallPrompt', { version: updates.latestVersion }) }}
      </p>
      <div v-else-if="downloading" class="update-dialog__progress">
        <div class="update-dialog__progress-head">
          <span>{{ progressLabel }}</span>
          <span>{{ speedLabel || `${updates.downloadProgressPercent}%` }}</span>
        </div>
        <n-progress
          type="line"
          :height="6"
          :border-radius="999"
          :show-indicator="false"
          :percentage="updates.downloadProgressPercent"
          processing
          :aria-label="title"
          :aria-valuetext="`${updates.downloadProgressPercent}%`"
        />
      </div>
      <p v-else-if="downloaded && !notice" class="update-dialog__hint">{{ t('settings.updateReadyHint') }}</p>
      <p v-if="notice" class="update-dialog__notice" role="alert">{{ notice }}</p>

      <template #footer>
        <footer class="update-dialog__actions">
          <template v-if="downloaded">
            <n-button secondary :disabled="updates.restarting" @click="hide">{{ t('settings.updateRestartLater') }}</n-button>
            <n-button type="primary" :loading="updates.restarting" :disabled="Boolean(updates.installationBlockedReason)" @click="restart">
              <template #icon><n-icon :component="RefreshOutline" /></template>
              {{ t('settings.updateRestart') }}
            </n-button>
          </template>
          <n-button v-else-if="downloading" secondary @click="hide">{{ t('settings.updateDownloadInBackground') }}</n-button>
          <template v-else>
            <n-button secondary @click="hide">{{ t('common.close') }}</n-button>
            <n-button v-if="!updates.hasUpdate" type="primary" :loading="updates.status === 'checking'" @click="recheck">
              {{ t('settings.checkForUpdates') }}
            </n-button>
            <n-button v-else-if="updates.requiresManualInstall" type="primary" @click="openReleasePage">
              <template #icon><n-icon :component="OpenOutline" /></template>
              {{ t('settings.updateOpenRelease') }}
            </n-button>
            <n-button v-else type="primary" :disabled="updates.isBusy" @click="download">
              <template #icon><n-icon :component="CloudDownloadOutline" /></template>
              {{ t('settings.updateDownload') }}
            </n-button>
          </template>
        </footer>
      </template>
    </n-card>
  </n-modal>
</template>

<style scoped>
.update-dialog {
  width: min(468px, calc(100vw - 24px));
  border-radius: 16px;
}

.update-dialog.n-card :deep(> .n-card-content) {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 16px;
  padding: 22px 24px 18px;
}

.update-dialog.n-card :deep(> .n-card__footer) {
  padding: 0 24px 22px;
}

.update-dialog__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.update-dialog__head-main {
  display: grid;
  gap: 5px;
  min-width: 0;
}

.update-dialog__version {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.update-dialog__version strong {
  color: var(--on-surface);
  font-size: 22px;
  font-weight: 700;
  line-height: 1.25;
  font-variant-numeric: tabular-nums;
}

.update-dialog__pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 22px;
  padding: 0 9px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  line-height: 1;
}

.update-dialog__pill-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
}

.update-dialog__pill--info {
  color: var(--primary);
  background: color-mix(in srgb, var(--primary-soft) 66%, var(--surface-2));
  border: 1px solid color-mix(in srgb, var(--primary-border) 48%, transparent);
}

:global(.dark-theme .update-dialog__pill--info) {
  color: var(--primary-strong);
}

.update-dialog__pill--error {
  color: var(--danger);
  background: color-mix(in srgb, var(--danger) 13%, var(--surface-2));
  border: 1px solid color-mix(in srgb, var(--danger) 28%, transparent);
}

.update-dialog__pill--success {
  color: var(--success);
  background: color-mix(in srgb, var(--success) 13%, var(--surface-2));
  border: 1px solid color-mix(in srgb, var(--success) 28%, transparent);
}

.update-dialog__current {
  color: var(--on-surface-muted);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

.update-dialog__close {
  flex: 0 0 auto;
  width: 30px;
  height: 30px;
  display: grid;
  place-items: center;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--on-surface-muted);
  cursor: pointer;
  transition: background 150ms ease, color 150ms ease;
}

.update-dialog__close:hover:not(:disabled) {
  color: var(--on-surface);
  background: color-mix(in srgb, var(--surface-2) 80%, transparent);
}

.update-dialog__notes-box {
  display: grid;
  gap: 10px;
  padding: 14px 16px;
  border-radius: 12px;
  background: color-mix(in srgb, var(--surface-2) 72%, transparent);
  border: 1px solid color-mix(in srgb, var(--outline) 48%, transparent);
}

.update-dialog__notes-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.update-dialog__notes-head h3 {
  margin: 0;
  color: var(--on-surface);
  font-size: 12.5px;
  font-weight: 700;
}

.update-dialog__full-link {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  width: fit-content;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--primary);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}

.update-dialog__full-link:hover {
  opacity: 0.82;
}

.update-dialog ul {
  display: grid;
  gap: 7px;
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

.update-dialog__upgrade {
  padding-top: 8px;
  border-top: 1px solid color-mix(in srgb, var(--outline) 45%, transparent);
}

.update-dialog__upgrade summary {
  display: flex;
  align-items: center;
  gap: 6px;
  width: fit-content;
  color: var(--on-surface-muted);
  font-size: 12.5px;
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

.update-dialog__progress {
  display: grid;
  gap: 8px;
  padding: 12px 14px;
  border-radius: 12px;
  background: color-mix(in srgb, var(--surface-2) 64%, transparent);
  border: 1px solid color-mix(in srgb, var(--outline) 44%, transparent);
}

.update-dialog__progress-head {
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
