<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  AlertCircleOutline,
  CheckmarkCircleOutline,
  ChevronBackOutline,
  ChevronForwardOutline,
  ListOutline,
  RemoveCircleOutline,
  SyncOutline,
  TimeOutline,
} from '@vicons/ionicons5'
import type { SeparationJob, SeparationTask } from '@/stores/task'
import { runningSeparationProgress } from '@/features/tasks/separationQueue'

defineOptions({ inheritAttrs: false })

const props = defineProps<{
  show: boolean
  sessionGroups: Map<string, SeparationTask[]>
  hasNoResultHistory: boolean
  jobs: SeparationJob[]
  noResultJobs: SeparationJob[]
  /** Renders the trigger as a text link with the job count in parentheses. */
  text?: boolean
  cancellingId: string | null
  removingRecords: boolean
  inputSummary: (job: SeparationJob) => string
  statusLabel: (status: string) => string
}>()

const emit = defineEmits<{
  'update:show': [show: boolean]
  open: [job: SeparationJob]
  logs: [job: SeparationJob]
  cancel: [job: SeparationJob]
  dismiss: [job: SeparationJob]
  clearFinished: []
  removeRecords: [jobs: SeparationJob[]]
}>()

const { t } = useI18n()
const trigger = ref<HTMLElement | null>(null)
const panel = ref<HTMLElement | null>(null)
const showingNoResults = ref(false)

const visibleJobs = computed(() => showingNoResults.value ? props.noResultJobs : props.jobs)
const noResultIds = computed(() => new Set(props.noResultJobs.map(job => job.id)))
const hasFinishedJobs = computed(() => props.jobs.some(isFinished))
const runningProgress = computed(() => runningSeparationProgress(props.sessionGroups))

function isFinished(job: SeparationJob) {
  return job.status === 'done' || job.status === 'failed' || job.status === 'cancelled'
}

function isRunning(job: SeparationJob) {
  return job.status !== 'queued' && !isFinished(job)
}

function statusIcon(job: SeparationJob) {
  if (job.status === 'done') return CheckmarkCircleOutline
  if (job.status === 'failed') return AlertCircleOutline
  if (job.status === 'cancelled') return RemoveCircleOutline
  return job.status === 'queued' ? TimeOutline : SyncOutline
}

function removeJob(job: SeparationJob) {
  if (noResultIds.value.has(job.id)) emit('removeRecords', [job])
  else emit('dismiss', job)
}

function showNoResults(show: boolean) {
  showingNoResults.value = show
  void nextTick(() => panel.value?.focus())
}

function closeFromOutside(event: MouseEvent) {
  const target = event.target
  // The trigger toggles the panel itself, and confirmations opened from the panel belong to it.
  if (target instanceof Element && (trigger.value?.contains(target) || target.closest('.n-modal-container'))) return
  emit('update:show', false)
}

function closeFromKeyboard() {
  if (!props.show) return
  emit('update:show', false)
  trigger.value?.querySelector('button')?.focus()
}

watch(() => props.show, show => {
  showingNoResults.value = false
  if (show) void nextTick(() => panel.value?.focus({ preventScroll: true }))
})

// Removing entries also removes the focused button; keep keyboard focus inside the panel.
watch(() => visibleJobs.value.length, () => {
  if (props.show && document.activeElement === document.body) panel.value?.focus({ preventScroll: true })
}, { flush: 'post' })
</script>

<template>
  <n-popover
    trigger="manual"
    placement="bottom-end"
    :show="show"
    :show-arrow="false"
    raw
    style="border-radius: 14px"
    @clickoutside="closeFromOutside"
  >
    <template #trigger>
      <span ref="trigger" class="queue-trigger" :class="{ 'queue-trigger--text': text }" @keydown.esc="closeFromKeyboard">
        <n-button
          v-bind="$attrs"
          size="small"
          :text="text"
          :secondary="!text"
          data-guide="task-queue"
          aria-haspopup="dialog"
          :aria-expanded="show"
          @click="emit('update:show', !show)"
        >
          <template v-if="!text" #icon><n-icon :component="ListOutline" /></template>
          {{ t('separate.batchQueue') }}<template v-if="text"> ({{ sessionGroups.size }})</template>
          <span v-else class="queue-trigger__count" :class="{ 'queue-trigger__count--active': sessionGroups.size || hasNoResultHistory }">{{ sessionGroups.size }}</span>
        </n-button>
        <span v-if="!text && runningProgress !== null" class="queue-trigger__progress" aria-hidden="true">
          <span :style="{ width: `${runningProgress}%` }" />
        </span>
      </span>
    </template>

    <section
      ref="panel"
      class="queue-panel"
      role="dialog"
      tabindex="-1"
      :aria-label="showingNoResults ? t('separate.queueNoResultHistory') : t('separate.batchQueue')"
      @keydown.esc.stop="closeFromKeyboard"
    >
      <header class="queue-panel__head">
        <n-button
          v-if="showingNoResults"
          size="tiny"
          quaternary
          circle
          :title="t('separate.queueCurrent')"
          :aria-label="t('separate.queueCurrent')"
          @click="showNoResults(false)"
        >
          <template #icon><n-icon :component="ChevronBackOutline" /></template>
        </n-button>
        <strong>{{ showingNoResults ? t('separate.queueNoResultHistory') : t('separate.batchQueue') }}</strong>
        <n-button
          v-if="showingNoResults && noResultJobs.length"
          size="tiny"
          quaternary
          type="error"
          :loading="removingRecords"
          :disabled="removingRecords"
          @click="emit('removeRecords', noResultJobs)"
        >
          {{ t('separate.clearNoResultHistory') }}
        </n-button>
        <n-button v-else-if="!showingNoResults && hasFinishedJobs" size="tiny" quaternary @click="emit('clearFinished')">
          {{ t('separate.clearFinishedTasks') }}
        </n-button>
      </header>

      <ul v-if="visibleJobs.length" class="queue-panel__list">
        <li
          v-for="job in visibleJobs"
          :key="job.id"
          class="queue-job"
          :class="[`queue-job--${job.status}`, { 'queue-job--running': isRunning(job) }]"
        >
          <button type="button" class="queue-job__main" :title="job.primary.input" @click="emit('open', job)">
            <n-icon class="queue-job__icon" :component="statusIcon(job)" aria-hidden="true" />
            <span class="queue-job__name">{{ inputSummary(job) }}</span>
            <span class="queue-job__model">{{ job.model }}</span>
          </button>
          <div class="queue-job__side">
            <span class="queue-job__status">
              {{ isRunning(job) ? `${statusLabel(job.status)} ${Math.round(job.progress)}%` : statusLabel(job.status) }}
            </span>
            <div class="queue-job__actions">
              <n-button
                v-if="!isFinished(job)"
                size="tiny"
                quaternary
                type="error"
                :loading="cancellingId === job.id"
                :disabled="Boolean(cancellingId)"
                @click="emit('cancel', job)"
              >
                {{ t('tasks.cancelAction') }}
              </n-button>
              <template v-else>
                <n-button
                  class="queue-job__remove"
                  size="tiny"
                  quaternary
                  :type="noResultIds.has(job.id) ? 'error' : 'default'"
                  :disabled="noResultIds.has(job.id) && removingRecords"
                  @click="removeJob(job)"
                >
                  {{ noResultIds.has(job.id) ? t('workbench.removeRun') : t('common.remove') }}
                </n-button>
                <n-button v-if="job.status === 'failed'" size="tiny" quaternary @click="emit('logs', job)">
                  {{ t('tasks.logs') }}
                </n-button>
              </template>
            </div>
          </div>
          <n-progress
            v-if="isRunning(job)"
            class="queue-job__progress"
            type="line"
            color="var(--primary)"
            :percentage="job.progress"
            :show-indicator="false"
            :height="4"
            :border-radius="2"
            :aria-label="`${inputSummary(job)} · ${job.model}`"
            :aria-valuetext="`${Math.round(job.progress)}% · ${statusLabel(job.status)}`"
          />
        </li>
      </ul>
      <p v-else class="queue-panel__empty">{{ t(showingNoResults ? 'separate.queueNoResultEmpty' : 'separate.queueEmpty') }}</p>

      <button v-if="!showingNoResults && noResultJobs.length" type="button" class="queue-panel__history" @click="showNoResults(true)">
        <span>{{ t('separate.queueNoResultHistory') }}</span>
        <span class="queue-panel__history-count">{{ noResultJobs.length }}</span>
        <n-icon :component="ChevronForwardOutline" aria-hidden="true" />
      </button>
    </section>
  </n-popover>
</template>

<style scoped>
.queue-trigger {
  position: relative;
  display: inline-flex;
  flex: 0 0 auto;
}

.queue-trigger__count {
  min-width: 20px;
  height: 20px;
  display: inline-grid;
  place-items: center;
  margin-left: 6px;
  padding: 0 6px;
  border-radius: 999px;
  color: var(--on-surface-muted);
  background: color-mix(in srgb, var(--outline) 42%, transparent);
  font-size: 10px;
  font-variant-numeric: tabular-nums;
}

.queue-trigger__count--active {
  color: var(--primary-strong);
  background: var(--primary-soft);
}

.queue-trigger__progress {
  position: absolute;
  right: 8px;
  bottom: 1px;
  left: 8px;
  height: 2px;
  overflow: hidden;
  border-radius: 999px;
  pointer-events: none;
}

.queue-trigger__progress > span {
  display: block;
  height: 100%;
  border-radius: inherit;
  background: var(--primary);
  transition: width 180ms ease;
}

.queue-panel {
  width: min(420px, calc(100vw - 24px));
  overflow: hidden;
  border: 1px solid var(--outline-strong);
  border-radius: 14px;
  outline: none;
  color: var(--on-surface);
  background: var(--queue-surface);
  box-shadow: var(--shadow-soft);
  --queue-surface: var(--surface-1);
  --queue-hover: var(--surface-2);
}

/* Dark cards share surface-1, so the floating panel needs the next level to stand apart. */
:global(.dark-theme .queue-panel) {
  --queue-surface: var(--surface-2);
  --queue-hover: var(--surface-3);
}

.queue-panel__head {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 44px;
  padding: 8px 10px 8px 16px;
}

.queue-panel__head > strong {
  flex: 1;
  min-width: 0;
  font-size: 14px;
}

.queue-panel__list {
  display: grid;
  gap: 2px;
  max-height: min(60vh, 420px);
  margin: 0;
  padding: 0 6px 6px;
  overflow: auto;
  overscroll-behavior: contain;
  list-style: none;
}

.queue-job {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 0 10px;
  padding: 8px 10px;
  border-radius: 10px;
  --job-color: var(--on-surface-muted);
}

.queue-job--running { --job-color: var(--primary); }
.queue-job--done { --job-color: var(--success); }
.queue-job--failed { --job-color: var(--danger); }
.queue-job--cancelled { --job-color: var(--warning); }

.queue-job:hover,
.queue-job:focus-within {
  background: var(--queue-hover);
}

.queue-job__main {
  min-width: 0;
  display: grid;
  grid-template: 22px 22px / 18px minmax(0, 1fr);
  align-items: center;
  gap: 0 10px;
  padding: 0;
  border: 0;
  border-radius: 6px;
  color: inherit;
  background: transparent;
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.queue-job__main:focus-visible,
.queue-panel__history:focus-visible {
  outline: 2px solid var(--primary);
  outline-offset: 2px;
}

.queue-panel__history:focus-visible {
  outline-offset: -2px;
}

.queue-job__icon {
  color: var(--job-color);
  font-size: 18px;
}

.queue-job--running .queue-job__icon { animation: queue-job-spin 1.6s linear infinite; }

.queue-job__name,
.queue-job__model {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.queue-job__name {
  font-size: 13px;
  font-weight: 600;
}

:global(.dark-theme .queue-job__name) {
  font-weight: 500;
}

.queue-job__model {
  grid-column: 2;
  color: var(--on-surface-muted);
  font-size: 12px;
}

.queue-job__side {
  display: grid;
  grid-template-rows: 22px 22px;
  align-items: center;
  justify-items: end;
}

.queue-job__status {
  padding: 0 8px;
  border-radius: 999px;
  color: color-mix(in srgb, var(--job-color) 72%, var(--on-surface));
  background: color-mix(in srgb, var(--job-color) 16%, transparent);
  font-size: 11px;
  line-height: 20px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.queue-job__actions {
  display: flex;
}

@media (hover: hover) {
  .queue-job__remove { opacity: 0; }
  .queue-job:hover .queue-job__remove,
  .queue-job:focus-within .queue-job__remove { opacity: 1; }
}

.queue-job__progress {
  grid-column: 1 / -1;
  margin-top: 6px;
  padding-left: 28px;
}

.queue-panel__empty {
  margin: 0;
  padding: 18px 16px 30px;
  color: var(--on-surface-muted);
  font-size: 13px;
  text-align: center;
}

.queue-panel__history {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 11px 16px;
  border: 0;
  border-top: 1px solid var(--outline);
  color: var(--on-surface-muted);
  background: transparent;
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}

.queue-panel__history:hover {
  color: var(--on-surface);
  background: var(--queue-hover);
}

.queue-panel__history-count {
  margin-left: auto;
  font-variant-numeric: tabular-nums;
}

@keyframes queue-job-spin {
  to { transform: rotate(360deg); }
}

@media (max-width: 640px) {
  .queue-trigger:not(.queue-trigger--text) { flex: 1 1 auto; }
  .queue-trigger:not(.queue-trigger--text) > :deep(.n-button) { width: 100%; }
}

@media (prefers-reduced-motion: reduce) {
  .queue-job--running .queue-job__icon { animation: none; }
  .queue-trigger__progress > span { transition: none; }
}
</style>
