<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useMessage } from 'naive-ui'
import { CopyOutline, SearchOutline, ListOutline, CheckmarkCircleOutline, AlertCircleOutline, StopCircleOutline } from '@vicons/ionicons5'
import TaskLogConsole from '@/components/TaskLogConsole.vue'
import PluginTaskStatus from './PluginTaskStatus.vue'
import { pluginLogLabels, pluginLogName } from './presentation'
import { logClock, type LogRecord } from '@/utils/logRecord'
import { getLogLineLevels } from '@/utils/taskLog'
import { pluginPhases, type PluginActivity, type PluginPhase } from './composable'

const props = defineProps<{ show: boolean; records: readonly LogRecord[]; task: PluginActivity | null; tasks?: readonly PluginActivity[]; initialTaskId?: string }>()
const emit = defineEmits<{ 'update:show': [value: boolean]; cancel: [id?: string] }>()
const { t } = useI18n()
const message = useMessage()
const search = ref('')
const selectedId = ref<string>()
watch([() => props.show, () => props.initialTaskId], ([show]) => {
  if (!show) return
  selectedId.value = props.initialTaskId
  search.value = ''
}, { immediate: true })

function displayTask(task: PluginActivity) {
  return { ...task, name: pluginLogName(task.name) }
}
const tasks = computed(() => {
  const tasks = props.tasks || []
  const labels = pluginLogLabels(tasks)
  return tasks.map((task, index) => ({ ...task, name: labels[index], shortName: pluginLogName(task.name) })).reverse()
})
const byId = computed(() => new Map(tasks.value.map(task => [task.id, task])))
const selected = computed(() => selectedId.value ? byId.value.get(selectedId.value) : undefined)
const active = (task: PluginActivity) => task.status === 'running' || task.status === 'cancelling'
const statusTask = computed(() => {
  const current = selected.value || tasks.value.find(active)
  if (current || !props.task) return current
  return byId.value.get(props.task.id) ?? displayTask(props.task)
})
const action = (task: PluginActivity) => t(`plugins.actions.${task.action}`)
const phaseLabels = computed(() => new Map(pluginPhases.map(phase => [phase, t(`plugins.phases.${phase}`)])))
const sourceLabels = computed(() => new Map(tasks.value.map(task => [task.id, task.name || action(task)])))
function taskCaption(task: PluginActivity) {
  if (task.status === 'running') return phaseLabels.value.get(task.phase)
  if (task.status === 'succeeded' && task.name) return action(task)
  return t(`plugins.taskStates.${task.status}`)
}

function source(record: LogRecord) {
  return sourceLabels.value.get(record.taskId) || ''
}

const localized = computed(() => {
  const records = selected.value
    ? props.records.filter(record => record.context.pluginTaskId === selected.value?.id)
    : props.records
  // Traceback severity belongs to one task, even when multiple installs interleave.
  const messages = new Map<string, string[]>()
  for (const record of records) {
    const id = String(record.context.pluginTaskId)
    if (!messages.has(id)) messages.set(id, [])
    messages.get(id)!.push(record.message)
  }
  const levels = new Map([...messages].map(([id, lines]) => [id, getLogLineLevels(lines).reverse()]))
  return records.map(record => {
    const taskId = String(record.context.pluginTaskId)
    const level = levels.get(taskId)!.pop()
    const phase = phaseLabels.value.get(record.context.pluginPhase as PluginPhase)
    const name = typeof record.context.pluginName === 'string' ? pluginLogName(record.context.pluginName) : ''
    const outcome = record.context.pluginOutcome
    const showName = name && (selected.value || name !== byId.value.get(taskId)?.shortName)
    const text = phase
      ? `${phase}${showName ? ` · ${name}` : ''}`
      : outcome === 'cancelled' || outcome === 'succeeded' ? t(`plugins.taskStates.${outcome}`) : record.message
    return { ...record, taskId, message: text, level: record.level === 'error' ? 'error' as const : level ?? null }
  })
})
const visible = computed(() => {
  const query = search.value.trim().toLowerCase()
  return query ? localized.value.filter(record =>
    `${source(record)} ${record.message} ${record.detail || ''}`.toLowerCase().includes(query)) : localized.value
})
async function copy() {
  try {
    await navigator.clipboard.writeText(visible.value.map(record => {
      const prefix = (!selected.value || selected.value.name !== selected.value.shortName) && source(record) ? `[${source(record)}] ` : ''
      return `${logClock(record.timestamp)} ${prefix}${record.message}${record.detail ? `\n${record.detail}` : ''}`
    }).join('\n'))
    message.success(t('plugins.logCopied'))
  } catch (error) { message.error(t('plugins.logCopyFailed', { error: String(error) })) }
}
</script>

<template>
  <n-modal :aria-label="t('plugins.operationLog')" :show="show" preset="card" :title="t('plugins.operationLog')"
    style="width: min(1020px, calc(100vw - 32px)); max-height: calc(100dvh - 32px); overflow: auto"
    @update:show="emit('update:show', $event)">
    <div class="plugin-log-body">
      <nav class="history console-scrollbar" :aria-label="t('plugins.logTask')">
        <button class="entry all" :aria-pressed="!selected" @click="selectedId = undefined">
          <n-icon :component="ListOutline" :size="18" />
          {{ t('plugins.allActivity') }} <span>{{ tasks.length }}</span>
        </button>
        <button v-for="item in tasks" :key="item.id" class="entry" :class="item.status"
          :aria-pressed="item === selected" :title="[item.name, action(item), taskCaption(item)].filter(Boolean).join(' · ')" @click="selectedId = item.id">
          <n-spin v-if="active(item)" :size="15" />
          <n-icon v-else :size="16" :component="item.status === 'failed' ? AlertCircleOutline : item.status === 'cancelled' ? StopCircleOutline : CheckmarkCircleOutline"
            :aria-label="t(`plugins.taskStates.${item.status}`)" />
          <span class="entry-text">
            <strong>{{ item.name || action(item) }}</strong>
            <small><span>{{ taskCaption(item) }}</span>
              <time>{{ logClock(new Date(item.startedAt).toISOString()).slice(0, 8) }}</time>
            </small>
          </span>
        </button>
      </nav>
      <section class="output">
        <PluginTaskStatus v-if="statusTask" :task="statusTask" @cancel="emit('cancel', statusTask?.id)" />
        <div class="toolbar">
          <n-input v-model:value="search" clearable :placeholder="t('plugins.logSearch')" :aria-label="t('plugins.logSearch')" size="small"><template #prefix><n-icon :component="SearchOutline" /></template></n-input>
          <n-button size="small" :disabled="!visible.length" @click="copy"><template #icon><n-icon :component="CopyOutline" /></template>{{ t('plugins.copyLog') }}</n-button>
        </div>
        <TaskLogConsole :key="selected?.id" :lines="visible" compact>
          <template #prefix="{ record }"><span v-if="!selected && source(record)" class="source">{{ source(record) }} </span></template>
        </TaskLogConsole>
        <div class="footer"><span>{{ t('plugins.logCount', { visible: visible.length, total: localized.length }) }}</span><span>{{ t('plugins.logOriginalOutput') }}</span></div>
      </section>
    </div>
  </n-modal>
</template>

<style scoped>
.plugin-log-body { display: grid; grid-template-columns: 230px minmax(0, 1fr); gap: 18px; height: clamp(340px, 68dvh, 590px); }
.history { overflow: auto; padding-right: 12px; border-right: 1px solid var(--outline); scrollbar-width: thin; }
.entry { display: flex; align-items: center; gap: 10px; width: 100%; padding: 10px; border: 0; border-radius: 9px; background: transparent; font: inherit; font-size: 13px; color: inherit; cursor: pointer; text-align: left; }
.entry:hover { background: var(--surface-1); }
.entry[aria-pressed="true"] { color: var(--primary); background: color-mix(in srgb, var(--primary) 11%, transparent); }
.entry:focus-visible { outline: 2px solid var(--primary); outline-offset: -2px; }
.all { font-weight: 600; margin-bottom: 6px; }
.all span { margin-left: auto; font-variant-numeric: tabular-nums; }
.entry-text { flex: 1; min-width: 0; }
.entry-text strong, small span { display: block; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.entry-text small { display: flex; justify-content: space-between; gap: 6px; margin-top: 3px; font-size: 11px; color: var(--on-surface-muted); }
time { font-variant-numeric: tabular-nums; }
.succeeded > :first-child { color: var(--primary); }
.failed > :first-child, .failed small span { color: var(--danger); }
.cancelled > :first-child { color: var(--on-surface-muted); }
.output { min-height: 0; display: flex; flex-direction: column; gap: 12px; }
.output :deep(.plugin-activity) { padding: 10px 12px; }
.toolbar, .footer { display: flex; align-items: center; gap: 10px; }
.toolbar > .n-input { flex: 1; min-width: 0; }
.footer { justify-content: space-between; color: var(--on-surface-muted); font-size: 11px; }
.output :deep(.log-console), .output :deep(.log-empty) { flex: 1; min-height: 0; max-height: none; border-radius: 10px; padding: 10px; font-size: 12px; }
.output :deep(.log-empty) { display: grid; place-items: center; background: var(--surface-1); }
.output :deep(.log-line) { width: auto; }
.output :deep(.log-line-text), .output :deep(.log-line-exception) { white-space: pre-wrap; overflow-wrap: anywhere; }
.source { color: #75d9c6; margin-right: 5px; }
@media (max-width: 760px) {
  .plugin-log-body { grid-template-columns: minmax(0, 1fr); grid-template-rows: auto minmax(0, 1fr); gap: 10px; height: max(440px, 74dvh); }
  .history { display: flex; padding: 0 0 6px; border: 0; }
  .entry { flex: none; width: auto; max-width: 210px; white-space: nowrap; margin: 0; }
  .footer span:last-child { display: none; }
}
</style>
