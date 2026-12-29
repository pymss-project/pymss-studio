<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChevronDownOutline, CloseOutline, FolderOutline, ReorderFourOutline } from '@vicons/ionicons5'
import { useTaskStore } from '@/stores/task'
import { useNumberInputAccessibility } from '@/composables/useNumberInputAccessibility'
import { inputName, isVideoInput, relativeInput, type InputFolder } from '@/features/tasks/inputSources'
import SeparationInputFile from './SeparationInputFile.vue'

const props = defineProps<{ disabled: boolean }>()
const { t } = useI18n()
const task = useTaskStore()
const vNumberA11y = useNumberInputAccessibility()
const PAGE_SIZE = 25
const list = ref<HTMLElement | null>(null)
const page = ref(1)
const pageStart = computed(() => (page.value - 1) * PAGE_SIZE)
const expanded = ref('')
const memberPage = ref(1)
const search = ref('')
const filter = ref<'all' | 'tracks' | 'issues'>('all')

function needsAttention(path: string) {
  return task.audioTrackProbeState[path] === 'failed' || task.inputTrackSelection[path]?.length === 0
}

function summary(folder: InputFolder) {
  let videos = 0, issues = 0, pending = 0
  for (const path of folder.files) {
    if (!isVideoInput(path)) continue
    videos++
    if (!task.usesInputTracks) continue
    if (task.audioTrackProbeState[path] === 'loading') pending++
    else if (needsAttention(path)) issues++
  }
  return { videos, issues, pending }
}

const rows = computed(() => task.inputEntries.slice(pageStart.value, pageStart.value + PAGE_SIZE)
  .map((entry, offset) => ({ entry, index: pageStart.value + offset,
    counts: entry.kind === 'directory' ? summary(entry) : null })))
const folder = computed(() => {
  const entry = rows.value.find(row => row.entry.path === expanded.value)?.entry
  return entry?.kind === 'directory' ? entry : null
})
const members = computed(() => {
  const current = folder.value
  if (!current) return []
  const query = search.value.trim().toLowerCase()
  if (!query && filter.value === 'all') return current.files
  return current.files.filter(path => {
    if (filter.value === 'issues' && !needsAttention(path)) return false
    if (filter.value === 'tracks' && !(task.inputAudioTracks[path]?.length > 1)) return false
    return !query || relativeInput(path, current.path).toLowerCase().includes(query)
  })
})
const visibleMembers = computed(() => members.value.slice((memberPage.value - 1) * PAGE_SIZE, memberPage.value * PAGE_SIZE))

watch(() => task.inputEntries.length, count => {
  page.value = Math.min(page.value, Math.max(1, Math.ceil(count / PAGE_SIZE)))
})
watch(page, () => {
  resetDrag()
  expanded.value = ''
  if (list.value) list.value.scrollTop = 0
})
watch(folder, current => { if (!current) expanded.value = '' })
watch(() => task.usesInputTracks && rows.value.find(row => row.entry.path === expanded.value)?.counts?.videos, videos => {
  if (!videos) filter.value = 'all'
})
watch([search, filter], () => { memberPage.value = 1 })
watch(() => members.value.length, count => {
  memberPage.value = Math.min(memberPage.value, Math.max(1, Math.ceil(count / PAGE_SIZE)))
})

function scrollToRow(index: number, focus = false) {
  const row = list.value?.querySelector<HTMLElement>(`[data-source-index="${index}"]`)
  if (!row || !list.value) return
  list.value.scrollTop += row.getBoundingClientRect().top - list.value.getBoundingClientRect().top - 8
  if (focus) row.querySelector<HTMLElement>('.folder-toggle, .file-chip__handle')?.focus({ preventScroll: true })
}

async function locate(path: string) {
  const index = task.inputEntries.findIndex(item => item.path === path)
  if (index < 0) return
  page.value = Math.floor(index / PAGE_SIZE) + 1
  await nextTick()
  scrollToRow(index, true)
}

defineExpose({ locate })

async function toggleFolder(path: string, index: number, issuesOnly = false) {
  if (expanded.value === path && !issuesOnly) { expanded.value = ''; return }
  expanded.value = path
  search.value = ''
  filter.value = issuesOnly ? 'issues' : 'all'
  memberPage.value = 1
  await nextTick()
  scrollToRow(index)
}

const movingPath = ref('')
const targetPosition = ref<number | null>(null)
function confirmMove() {
  const path = movingPath.value
  const index = task.inputEntries.findIndex(item => item.path === path)
  const pos = targetPosition.value
  if (props.disabled || index < 0 || !pos || !Number.isInteger(pos) || pos > task.inputEntries.length) return
  expanded.value = ''
  task.moveInputEntry(index, pos - 1)
  movingPath.value = ''
  void locate(path)
}

// Keep the source fixed until release. The drop indicator uses global source positions.
let pointer: { id: number; path: string; y: number } | null = null
const dragging = ref('')
const dropIndex = ref(-1)
let suppressClick = false
function resetDrag() {
  pointer = null
  dragging.value = ''
  dropIndex.value = -1
}
watch(() => props.disabled, disabled => {
  if (disabled) { resetDrag(); movingPath.value = '' }
})
function pressHandle(event: PointerEvent, path: string) {
  if (props.disabled || event.button !== 0 || !event.isPrimary) return
  suppressClick = false
  pointer = { id: event.pointerId, path, y: event.clientY }
  ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
}
async function dragHandle(event: PointerEvent) {
  const start = pointer
  if (!start || start.id !== event.pointerId || !list.value) return
  if (!dragging.value) {
    if (Math.abs(event.clientY - start.y) < 4) return
    suppressClick = true
    dragging.value = start.path
    if (expanded.value) {
      expanded.value = ''
      await nextTick()
      if (pointer !== start || !list.value) return
    }
  }
  const targets = list.value.querySelectorAll<HTMLElement>('[data-source-index]')
  for (const target of targets) {
    const rect = target.getBoundingClientRect()
    dropIndex.value = Number(target.dataset.sourceIndex)
    if (event.clientY < rect.bottom) break
  }
}
function releaseHandle(event: PointerEvent) {
  if (pointer?.id !== event.pointerId) return
  if (dragging.value && !props.disabled) {
    const from = task.inputEntries.findIndex(entry => entry.path === dragging.value)
    task.moveInputEntry(from, dropIndex.value)
  }
  resetDrag()
}
function clickHandle(event: MouseEvent, path: string, index: number) {
  if (props.disabled || (event.detail && suppressClick)) return
  movingPath.value = path
  targetPosition.value = index + 1
}
</script>

<template>
  <div class="input-sources">
    <div ref="list" class="file-list" role="list" :aria-label="t('workbench.selectedFiles')">
      <div v-for="{ entry, index, counts } in rows" :key="entry.path" role="listitem"
        :aria-posinset="index + 1" :aria-setsize="task.inputEntries.length" class="input-source"
        :class="{ 'input-source--open': expanded === entry.path }">
        <div class="file-chip" :data-source-index="index" :class="{
          'file-chip--dragging': dragging === entry.path,
          'file-chip--target': dropIndex === index && dragging !== entry.path,
        }">
          <button type="button" class="file-chip__handle" :disabled="disabled || task.inputEntries.length === 1"
            :title="t('separate.inputReorder')" :aria-label="t('separate.moveInput', { name: inputName(entry.path) })"
            @pointerdown="pressHandle($event, entry.path)" @pointermove="dragHandle" @pointerup="releaseHandle"
            @pointercancel="resetDrag" @lostpointercapture="resetDrag" @click="clickHandle($event, entry.path, index)">
            <n-icon :component="ReorderFourOutline" />
          </button>
          <SeparationInputFile v-if="entry.kind === 'file'" :path="entry.path" :disabled="disabled" />
          <template v-else-if="counts">
            <button type="button" class="folder-toggle" :title="entry.path" :aria-expanded="expanded === entry.path"
              @click="toggleFolder(entry.path, index)">
              <span class="folder-glyph"><n-icon :component="FolderOutline" /></span>
              <span class="folder-summary">
                <strong>{{ inputName(entry.path) }}</strong>
                <span class="folder-counts">
                  <span>{{ t('separate.folderFiles', { count: entry.files.length }) }}</span>
                  <span v-if="counts.videos">{{ t('separate.folderVideos', { count: counts.videos }) }}</span>
                  <span v-if="counts.pending">{{ t('separate.folderPending', { count: counts.pending }) }}</span>
                  <span v-if="entry.skippedDuplicates">{{ t('separate.skippedFiles', { count: entry.skippedDuplicates }) }}</span>
                  <span v-if="entry.skippedDuplicateDir">{{ t('separate.skippedFolder') }}</span>
                  <span v-if="entry.warnings.length" class="warning">{{ t('separate.scanWarnings', { count: entry.warnings.length }) }}</span>
                </span>
              </span>
              <n-icon class="chevron" :component="ChevronDownOutline" />
            </button>
            <button v-if="counts.issues" type="button" class="issue-button" @click="toggleFolder(entry.path, index, true)">
              {{ t('separate.folderIssues', { count: counts.issues }) }}
            </button>
            <n-button :aria-label="`${t('separate.remove')} ${inputName(entry.path)}`" quaternary circle size="tiny"
              :title="t('separate.remove')" :disabled="disabled" @click="task.removeInputEntry(entry.path)">
              <template #icon><n-icon :component="CloseOutline" /></template>
            </n-button>
          </template>
        </div>
        <div v-if="folder && expanded === entry.path" class="folder-members">
          <div class="folder-tools">
            <div class="folder-filters">
              <n-input v-model:value="search" size="small" clearable :placeholder="t('separate.searchFolder')"
                :input-props="{ 'aria-label': t('separate.searchFolder') }" />
              <AppSelect v-if="counts?.videos && task.usesInputTracks" v-model:value="filter" size="small"
                :aria-label="t('separate.inputFilter')" class="folder-filter" :options="[
                  { label: t('separate.allInputs'), value: 'all' },
                  { label: t('separate.multipleTracks'), value: 'tracks' },
                  { label: t('separate.inputIssues'), value: 'issues' },
                ]" />
            </div>
            <div v-if="members.length > PAGE_SIZE || members.length !== folder.files.length" class="input-pages">
              <small>{{ t('separate.folderFiles', { count: members.length }) }}</small>
              <n-pagination v-if="members.length > PAGE_SIZE" v-model:page="memberPage" simple size="small"
                :page-size="PAGE_SIZE" :item-count="members.length" :aria-label="t('separate.folderPage')"
                @update:page="scrollToRow(index)" />
            </div>
          </div>
          <details v-if="folder.warnings.length" class="warning">
            <summary>{{ t('separate.scanWarnings', { count: folder.warnings.length }) }}</summary>
            <pre>{{ folder.warnings.join('\n') }}</pre>
          </details>
          <div v-for="path in visibleMembers" :key="path" class="folder-file">
            <SeparationInputFile :path="path" :folder="folder.path" :disabled="disabled" />
          </div>
          <p v-if="!members.length" class="folder-empty">{{ t('separate.folderNoMatches') }}</p>
        </div>
      </div>
    </div>
    <div v-if="task.inputEntries.length > PAGE_SIZE" class="input-pages source-pages">
      <small>{{ t('separate.sourceCount', { count: task.inputEntries.length }) }}</small>
      <n-pagination v-model:page="page" simple size="small" :page-size="PAGE_SIZE" :item-count="task.inputEntries.length"
        :aria-label="t('separate.input')" />
    </div>
    <n-modal :show="!!movingPath" preset="card" class="input-position-modal" :title="t('separate.moveInputTitle')"
      style="width: min(360px, calc(100vw - 32px))" @update:show="movingPath = ''">
      <form @submit.prevent="confirmMove">
        <div class="moving-name" :title="movingPath">{{ inputName(movingPath) }}</div>
        <n-input-number v-number-a11y="t('separate.moveInputTitle')" v-model:value="targetPosition"
          :min="1" :max="task.inputEntries.length" :precision="0" :placeholder="`1 – ${task.inputEntries.length}`" />
        <div class="move-actions">
          <n-button @click="movingPath = ''">{{ t('common.cancel') }}</n-button>
          <n-button attr-type="submit" type="primary" :disabled="disabled || !targetPosition">{{ t('common.confirm') }}</n-button>
        </div>
      </form>
    </n-modal>
  </div>
</template>

<style scoped>
.input-sources { display: flex; flex-direction: column; height: 100%; min-height: 0; }
.file-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  scrollbar-width: thin;
  scrollbar-color: var(--outline-strong) transparent;
  padding: 8px;
}
.input-source {
  border-radius: 10px;
  background: color-mix(in srgb, var(--surface-2) 50%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--outline) 76%, transparent);
}
.input-source + .input-source { margin-top: 6px; }
.input-source--open { box-shadow: inset 0 0 0 1px var(--primary-border); }
.file-chip, .folder-file { display: flex; align-items: flex-start; gap: 8px; padding: 7px 8px; border-radius: inherit; }
.file-chip--dragging { opacity: 0.5; }
.file-chip--target { box-shadow: inset 0 0 0 2px var(--primary); }
.file-chip__handle, .folder-toggle, .issue-button {
  display: flex;
  align-items: center;
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
  border-radius: 6px;
}
.file-chip__handle {
  flex: none;
  height: 32px;
  width: 18px;
  justify-content: center;
  color: var(--on-surface-muted);
  touch-action: none;
  cursor: grab;
}
.file-chip__handle:disabled { opacity: 0.4; cursor: default; }
.file-chip__handle:enabled:hover { color: var(--primary-strong); background: var(--primary-soft); }
.file-chip__handle:enabled:active { cursor: grabbing; }
.folder-toggle { min-width: 0; flex: 1; text-align: left; gap: 9px; }
.folder-toggle:hover strong { color: var(--primary-strong); }
.folder-glyph {
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  flex: none;
  color: var(--primary-strong);
  background: var(--primary-soft);
  font-size: 16px;
  border-radius: 8px;
}
.folder-summary { flex: 1; display: grid; min-width: 0; grid-template-columns: minmax(0, 1fr); gap: 2px; }
.folder-summary strong, .moving-name { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-size: 13px; }
.folder-counts { display: flex; gap: 1px 9px; flex-wrap: wrap; font-size: 11px; color: var(--on-surface-muted); }
.folder-toggle[aria-expanded=true] .chevron { transform: rotate(180deg); }
.issue-button { font-size: 11px; padding: 4px; color: var(--danger); align-self: center; }
.warning { color: var(--warning); font-size: 11px; }
.warning summary { cursor: pointer; }
.warning pre { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 100px; overflow: auto; }
.folder-members { padding: 0 10px 6px; }
.folder-tools { position: sticky; top: -8px; background: var(--surface-1); padding: 6px; border-radius: 8px; z-index: 2; }
.folder-filters, .input-pages { display: flex; gap: 8px; align-items: center; }
.folder-filters > :first-child { min-width: 0; flex: 1; }
.folder-filter { flex: 0 0 116px; }
.input-pages { justify-content: space-between; color: var(--on-surface-muted); margin-top: 6px; }
.source-pages { margin: 0; border-top: 1px solid var(--outline); padding: 6px 10px; }
.folder-file { padding: 7px 0 7px 6px; }
.folder-file + .folder-file { border-top: 1px solid var(--outline); }
.folder-empty { text-align: center; color: var(--on-surface-muted); font-size: 12px; }
.moving-name { margin-bottom: 10px; }
.move-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 18px; }
</style>
