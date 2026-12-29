<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChevronDownOutline, CloseOutline, FolderOutline, ReorderFourOutline, SearchOutline } from '@vicons/ionicons5'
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
const searchOpen = ref(false)
const filter = ref<'all' | 'tracks' | 'issues'>('all')
const retrying = ref(new Set<string>())

function needsAttention(path: string) {
  return retrying.value.has(path) || task.audioTrackProbeState[path] === 'failed' || task.inputTrackSelection[path]?.length === 0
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
const expandedRow = computed(() => rows.value.find(row => row.entry.path === expanded.value))
const folder = computed(() => {
  const entry = expandedRow.value?.entry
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
const showTrackFilter = computed(() => task.usesInputTracks && !!expandedRow.value?.counts?.videos)
const showFolderTools = computed(() => searchOpen.value || showTrackFilter.value)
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
watch(showTrackFilter, visible => {
  if (!visible) filter.value = 'all'
})
watch([search, filter], async () => {
  memberPage.value = 1
  await nextTick()
  if (expandedRow.value) scrollToRow(expandedRow.value.index)
})
watch(() => members.value.length, count => {
  memberPage.value = Math.min(memberPage.value, Math.max(1, Math.ceil(count / PAGE_SIZE)))
})

function scrollToRow(index: number, focus = false) {
  const row = list.value?.querySelector<HTMLElement>(`[data-source-index="${index}"]`)
  if (!row || !list.value) return
  // A sticky header no longer marks the start of the source when scrolled.
  const source = row.closest('.input-source')!
  list.value.scrollTop += source.getBoundingClientRect().top - list.value.getBoundingClientRect().top
  if (focus) focusControl(row.querySelector<HTMLElement>('.folder-toggle, .file-chip__handle, .file-chip__remove'))
}

function revealControl(target: HTMLElement) {
  const viewport = list.value
  if (!viewport) return
  const source = target.closest('.input-source--open')
  const bounds = viewport.getBoundingClientRect()
  let top = bounds.top
  // In short lists only the chip sticks. Shift+Tab can otherwise focus a covered control.
  if (source && !target.closest('.file-chip')) {
    const head = source.querySelector('.source-head')!
    const sticky = head.getClientRects().length ? head : source.querySelector('.file-chip')!
    if (!sticky.contains(target)) top = Math.max(top, sticky.getBoundingClientRect().bottom)
  }
  const rect = target.getBoundingClientRect()
  if (rect.top < top) viewport.scrollTop += rect.top - top
  else if (rect.bottom > bounds.bottom) viewport.scrollTop += rect.bottom - bounds.bottom
}

function focusControl(target?: HTMLElement | null) {
  if (!target) return
  target.focus({ preventScroll: true })
  revealControl(target)
}

function revealFolderControl(event: FocusEvent) {
  const target = event.target as HTMLElement
  if (target.matches(':focus-visible')) revealControl(target)
}

const rowSelector = '.file-chip, .folder-file'
const rowControls = ['.file-chip__remove', '.file-chip__handle', '.folder-toggle']

function navigateRows(event: KeyboardEvent) {
  if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !list.value) return
  const target = event.target as HTMLElement
  const control = rowControls.find(selector => target.matches(selector))
  if (!control) return
  const items = Array.from(list.value.querySelectorAll<HTMLElement>(rowSelector))
  const index = items.indexOf(target.closest<HTMLElement>(rowSelector)!)
  const next = items[index + (event.key === 'ArrowDown' ? 1 : -1)]
  event.preventDefault()
  focusControl(next?.querySelector<HTMLElement>(`${control}:not([disabled])`)
    ?? next?.querySelector<HTMLElement>('.folder-toggle, .file-chip__remove:not([disabled])'))
}

async function toggleSearch(index: number) {
  searchOpen.value = !searchOpen.value
  if (!searchOpen.value) search.value = ''
  await nextTick()
  scrollToRow(index)
  const selector = searchOpen.value ? '.folder-filters input' : '.folder-search'
  list.value?.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true })
}

async function locate(path: string) {
  const index = task.inputEntries.findIndex(item => item.path === path)
  if (index < 0) return
  page.value = Math.floor(index / PAGE_SIZE) + 1
  await nextTick()
  scrollToRow(index, true)
}

function fileRow(path: string) {
  return Array.from(list.value?.querySelectorAll<HTMLElement>(rowSelector) ?? [])
    .find(row => row.dataset.path === path)
}

function focusIssue(path: string) {
  const row = fileRow(path)
  focusControl(row?.querySelector<HTMLElement>('.file-error button, .file-loading')
    ?? row?.querySelector<HTMLElement>('.audio-track-picker__toggle, .file-chip__remove'))
}

// Loose files have no issue filter. Only advance from the explicitly located file.
let locatedIssue = ''
watch([page, expanded, filter, searchOpen], () => { locatedIssue = '' })

function handlingIssue(path: string) {
  if (path === locatedIssue) return true
  return filter.value === 'issues' && (expanded.value === path || folder.value?.files.includes(path))
}

async function locateIssue(path: string) {
  const index = task.inputEntries.findIndex(entry => entry.kind === 'file' ? entry.path === path : entry.files.includes(path))
  if (index < 0) return
  const entry = task.inputEntries[index]
  page.value = Math.floor(index / PAGE_SIZE) + 1
  // Page changes collapse the folder, and changing the filter resets its page.
  await nextTick()
  if (entry.kind === 'directory') {
    await toggleFolder(entry.path, index, true)
    const position = members.value.indexOf(path)
    if (position < 0) return
    memberPage.value = Math.floor(position / PAGE_SIZE) + 1
    await nextTick()
  } else {
    locatedIssue = path
    scrollToRow(index)
  }
  focusIssue(path)
}

defineExpose({ locate, locateIssue })

async function toggleFolder(path: string, index: number, issuesOnly = false) {
  if (expanded.value === path && !issuesOnly) {
    expanded.value = ''
    await nextTick()
    scrollToRow(index)
    return
  }
  expanded.value = path
  searchOpen.value = false
  search.value = ''
  filter.value = issuesOnly ? 'issues' : 'all'
  memberPage.value = 1
  await nextTick()
  scrollToRow(index)
}

async function continueIssues(path: string, start: number) {
  // Locating another issue resets the folder search.
  if (path !== locatedIssue && searchOpen.value) return false
  locatedIssue = ''
  const remaining = task.blockingInputPaths
  if (!remaining.length) return false
  const blocked = new Set(remaining)
  const next = task.inputFiles.find((path, index) => index >= start && blocked.has(path))
  await locateIssue(next ?? remaining[0])
  return true
}

// A batch language change can resolve the last issue outside of this list.
// Keep a deliberately empty query or filter intact.
watch(() => filter.value === 'issues' && folder.value?.files.some(needsAttention), (hasIssues, hadIssues) => {
  if (hadIssues && hasIssues === false && filter.value === 'issues') filter.value = 'all'
})

async function resolved(path: string) {
  if (!handlingIssue(path)) return
  if (await continueIssues(path, task.inputFiles.indexOf(path) + 1)) return
  await nextTick()
  if (folder.value?.files.includes(path)) {
    const position = members.value.indexOf(path)
    if (position < 0) {
      if (visibleMembers.value.length) focusIssue(visibleMembers.value[0])
      else focusControl(fileRow(folder.value.path)?.querySelector<HTMLElement>('.folder-toggle'))
      return
    }
    memberPage.value = Math.floor(position / PAGE_SIZE) + 1
    await nextTick()
  }
  focusIssue(path)
}

async function retry(path: string) {
  if (!task.retryAudioTrackProbe(path)) return
  retrying.value.add(path)
  await nextTick()
  focusIssue(path)
}

watch(() => Array.from(retrying.value).filter(path => task.audioTrackProbeState[path] !== 'loading'), completed => {
  for (const path of completed) {
    retrying.value.delete(path)
    const active = fileRow(path)?.querySelector('.file-loading') === document.activeElement
    if (active && (needsAttention(path) || !handlingIssue(path))) void nextTick(() => focusIssue(path))
    else if (active) void resolved(path)
  }
})

async function remove(path: string, index: number, directory = false) {
  const dropzone = list.value?.closest('.dropzone')
  const entry = task.inputEntries[index]
  const memberIndex = directory ? -1 : members.value.indexOf(path)
  const previousFilter = filter.value
  const removed = directory && entry.kind === 'directory' ? entry.files : [path]
  const issue = task.usesInputTracks && handlingIssue(path) && removed.some(needsAttention)
  const start = issue ? task.inputFiles.indexOf(removed[0]) : -1
  if (directory) task.removeInputEntry(path)
  else task.removeInputFile(path)
  if (issue && await continueIssues(path, start)) return
  await nextTick()
  if (!task.inputEntries.length) {
    dropzone?.querySelector<HTMLElement>('button.dropzone__empty')?.focus()
    return
  }
  // A member index no longer identifies a neighbour after its folder or filter disappears.
  const memberListChanged = memberIndex >= 0 && (!folder.value || filter.value !== previousFilter)
  if (memberListChanged || (issue && filter.value !== 'issues')) {
    const toggle = memberIndex >= 0 && folder.value
      ? fileRow(folder.value.path)?.querySelector<HTMLElement>('.folder-toggle') : null
    focusControl(toggle ?? list.value)
    return
  }
  if (memberIndex >= 0 && folder.value && members.value.length) {
    const position = Math.min(memberIndex, members.value.length - 1)
    memberPage.value = Math.floor(position / PAGE_SIZE) + 1
    await nextTick()
    const next = members.value[position]
    if (issue && needsAttention(next)) focusIssue(next)
    else focusControl(fileRow(next)?.querySelector<HTMLElement>('.file-chip__remove'))
    return
  }
  await locate(task.inputEntries[Math.min(index, task.inputEntries.length - 1)].path)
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
let pointer: { id: number; path: string; y: number; originalRow?: DOMRect } | null = null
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
      const row = (event.currentTarget as HTMLElement).closest<HTMLElement>('[data-source-index]')!
      start.originalRow = row.getBoundingClientRect()
      dropIndex.value = Number(row.dataset.sourceIndex)
      expanded.value = ''
      await nextTick()
      if (pointer !== start || !list.value) return
      list.value.scrollTop += row.getBoundingClientRect().top - start.originalRow.top
    }
  }
  // Ignore the collapse under a stationary pointer only until it leaves the original row.
  if (start.originalRow) {
    if (event.clientY >= start.originalRow.top && event.clientY < start.originalRow.bottom) return
    start.originalRow = undefined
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
    const path = dragging.value
    const from = task.inputEntries.findIndex(entry => entry.path === path)
    task.moveInputEntry(from, dropIndex.value)
    void nextTick(() => focusControl(fileRow(path)?.querySelector<HTMLElement>('.file-chip__handle')))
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
    <div ref="list" class="file-list" role="list" tabindex="-1" :aria-label="t('workbench.selectedFiles')" @keydown="navigateRows">
      <div v-for="{ entry, index, counts } in rows" :key="entry.path" role="listitem"
        :aria-posinset="index + 1" :aria-setsize="task.inputEntries.length" class="input-source"
        :class="{ 'input-source--open': expanded === entry.path }"
        @focusin="expanded === entry.path && revealFolderControl($event)">
        <div class="source-head">
          <div class="file-chip" :data-source-index="index" :data-path="entry.path" :class="{
            'file-chip--dragging': dragging === entry.path,
            'file-chip--target': dropIndex === index && dragging !== entry.path,
          }">
            <button v-if="task.inputEntries.length > 1" type="button" class="file-chip__handle" :disabled="disabled"
              :title="t('separate.inputReorder')" :aria-label="t('separate.moveInput', { name: inputName(entry.path) })"
              @pointerdown="pressHandle($event, entry.path)" @pointermove="dragHandle" @pointerup="releaseHandle"
              @pointercancel="resetDrag" @lostpointercapture="resetDrag" @click="clickHandle($event, entry.path, index)">
              <n-icon :component="ReorderFourOutline" />
            </button>
            <SeparationInputFile v-if="entry.kind === 'file'" :path="entry.path" :disabled="disabled"
              @remove="remove(entry.path, index)" @retry="retry(entry.path)" @resolved="resolved(entry.path)" />
            <template v-else-if="counts">
              <button type="button" class="folder-toggle" :title="entry.path" :aria-expanded="expanded === entry.path"
                @click="toggleFolder(entry.path, index)">
                <n-icon class="chevron" :component="ChevronDownOutline" />
                <span class="folder-glyph"><n-icon :component="FolderOutline" /></span>
                <span class="folder-summary" :class="{ 'folder-summary--paged': expanded === entry.path && entry.files.length > PAGE_SIZE }">
                  <strong>{{ inputName(entry.path) }}</strong>
                  <span class="folder-counts">
                    <span v-if="expanded === entry.path && members.length !== entry.files.length">
                      {{ t('separate.folderMatches', { matched: members.length, total: entry.files.length }) }}
                    </span>
                    <span v-else>{{ t('separate.folderFiles', { count: entry.files.length }) }}</span>
                    <span v-if="counts.videos">{{ t('separate.folderVideos', { count: counts.videos }) }}</span>
                    <span v-if="counts.pending">{{ t('separate.folderPending', { count: counts.pending }) }}</span>
                    <span v-if="entry.skippedDuplicates">{{ t('separate.skippedFiles', { count: entry.skippedDuplicates }) }}</span>
                    <span v-if="entry.skippedDuplicateDir">{{ t('separate.skippedFolder') }}</span>
                    <span v-if="entry.warnings.length" class="warning">{{ t('separate.scanWarnings', { count: entry.warnings.length }) }}</span>
                  </span>
                </span>
              </button>
              <button v-if="counts.issues" type="button" class="issue-button" @click="toggleFolder(entry.path, index, true)">
                {{ t('separate.folderIssues', { count: counts.issues }) }}
              </button>
              <n-pagination v-if="expanded === entry.path && !showFolderTools && members.length > PAGE_SIZE"
                v-model:page="memberPage" simple size="small" v-number-a11y="t('separate.folderPage')"
                class="folder-pager" :page-size="PAGE_SIZE" :item-count="members.length" @update:page="scrollToRow(index)" />
              <button v-if="expanded === entry.path" type="button"
                class="folder-search" :aria-expanded="searchOpen" :aria-label="t('separate.searchFolder')"
                :title="t(searchOpen ? 'common.close' : 'separate.searchFolder')" @click="toggleSearch(index)">
                <n-icon :component="SearchOutline" />
              </button>
              <n-button class="file-chip__remove" :aria-label="`${t('separate.remove')} ${inputName(entry.path)}`" quaternary circle size="tiny"
                :title="t('separate.remove')" :disabled="disabled" @click="remove(entry.path, index, true)">
                <template #icon><n-icon :component="CloseOutline" /></template>
              </n-button>
            </template>
          </div>
          <div v-if="folder && expanded === entry.path && showFolderTools" class="folder-tools">
            <div class="folder-filters">
              <n-input v-if="searchOpen" v-model:value="search" class="folder-query" size="small" :clearable="!!search"
                :placeholder="t('separate.searchFiles')" :title="t('separate.searchFolder')"
                @keydown.esc="!$event.isComposing && toggleSearch(index)"
                :input-props="{ 'aria-label': t('separate.searchFolder') }">
                <template #prefix><n-icon :component="SearchOutline" /></template>
              </n-input>
              <AppSelect v-if="showTrackFilter" v-model:value="filter" size="small" :consistent-menu-width="false"
                class="folder-filter" :class="{ 'folder-filter--active': filter !== 'all' }"
                :aria-label="t('separate.inputFilter')" :options="[
                  { label: t('separate.allInputs'), value: 'all' },
                  { label: t('separate.multipleTracks'), value: 'tracks' },
                  { label: t('separate.inputIssues'), value: 'issues' },
                ]" />
            </div>
            <n-pagination v-if="members.length > PAGE_SIZE" v-model:page="memberPage" simple size="small"
              v-number-a11y="t('separate.folderPage')" class="folder-pager" :page-size="PAGE_SIZE" :item-count="members.length"
              @update:page="scrollToRow(index)" />
          </div>
        </div>
        <div v-if="folder && expanded === entry.path" class="folder-members">
          <details v-if="folder.warnings.length" class="warning">
            <summary>{{ t('separate.scanWarnings', { count: folder.warnings.length }) }}</summary>
            <pre>{{ folder.warnings.join('\n') }}</pre>
          </details>
          <div v-for="path in visibleMembers" :key="path" class="folder-file" :data-path="path">
            <SeparationInputFile :path="path" :folder="folder.path" :disabled="disabled"
              @remove="remove(path, index)" @retry="retry(path)" @resolved="resolved(path)" />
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
  container-type: size;
}
.input-source + .input-source { border-top: 1px solid var(--outline); }
.input-source--open .source-head {
  position: sticky;
  top: 0;
  z-index: 2;
  background: var(--surface-2);
}
.file-chip, .folder-file {
  display: flex;
  align-items: center;
  box-sizing: border-box;
  min-height: 34px;
  gap: 6px;
  padding: 4px 8px;
}
.file-chip--dragging { opacity: 0.5; }
.file-chip--target { box-shadow: inset 0 0 0 2px var(--primary); }
.file-chip__handle, .folder-toggle, .folder-search, .issue-button {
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
  height: 26px;
  width: 18px;
  justify-content: center;
  color: var(--on-surface-muted);
  touch-action: none;
  cursor: grab;
}
.file-chip__handle:disabled { opacity: 0.4; cursor: default; }
.file-chip__handle:enabled:hover { color: var(--primary-strong); background: var(--primary-soft); }
.file-chip__handle:enabled:active { cursor: grabbing; }
.folder-toggle { min-width: 0; flex: 1; text-align: left; gap: 8px; }
.folder-toggle:hover strong { color: var(--primary-strong); }
.folder-glyph { display: grid; place-items: center; flex: none; width: 20px; color: var(--primary-strong); font-size: 16px; }
.folder-summary { display: flex; align-items: center; min-width: 0; gap: 0 10px; }
.folder-summary strong, .moving-name { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-size: 13px; }
.folder-counts { display: flex; flex: none; gap: 0 9px; flex-wrap: wrap; font-size: 12px; color: var(--on-surface-muted); }
.folder-summary--paged,
.folder-summary:has(.folder-counts > :nth-child(2)) { flex-direction: column; align-items: flex-start; }
.folder-summary strong, .folder-counts { max-width: 100%; }
.folder-toggle .chevron { flex: none; }
.folder-toggle[aria-expanded=false] .chevron { transform: rotate(-90deg); }
.folder-search { flex: none; justify-content: center; width: 24px; height: 24px; color: var(--on-surface-muted); }
.folder-search:hover, .folder-search[aria-expanded=true] { color: var(--primary-strong); background: var(--primary-soft); }
.file-chip button:focus-visible { outline: 2px solid var(--primary); outline-offset: 1px; }
.issue-button { flex: none; font-size: 11px; padding: 4px; color: var(--danger); }
.warning { color: var(--warning); font-size: 11px; }
.warning summary { cursor: pointer; }
.warning pre { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 100px; overflow: auto; }
.folder-members { padding: 0 9px; }
.folder-tools, .source-pages { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
.folder-tools {
  padding: 6px 8px;
  background: var(--surface-1);
  border-bottom: 1px solid var(--outline);
}
.folder-filters { display: flex; align-items: center; gap: 4px; min-width: 0; flex: 1 1 190px; }
.folder-query { min-width: 0; flex: 1; font-size: 13px; }
.folder-query :deep(.n-input-wrapper) { padding-inline: 6px; }
.folder-query :deep(.n-icon) { color: var(--on-surface-muted); }
.folder-filter { flex: 0 0 94px; --app-select-font: 13px; }
.folder-filter :deep(.app-select__control) {
  gap: 3px;
  padding: 0 5px 0 8px;
  border-radius: 7px;
  border-color: transparent;
  background: transparent;
}
.folder-filter :deep(.app-select__control:hover) { background: var(--surface-2); }
.folder-filter--active :deep(.app-select__control) { background: var(--primary-soft); color: var(--primary-strong); }
.folder-pager { margin-left: auto; color: var(--on-surface-muted); font-variant-numeric: tabular-nums; }
.folder-pager :deep(> *) { margin: 0; }
.folder-pager :deep(.n-pagination-quick-jumper .n-input) { width: 32px; }
.folder-pager :deep(.n-input-wrapper) { padding: 0 2px; }
.folder-pager :deep(input) { text-align: center; }
.folder-pager :deep(.n-pagination-item.n-pagination-item--button) {
  width: 26px;
  height: 28px;
  border: none;
  border-radius: 7px;
  background: transparent;
}
.folder-pager :deep(.n-pagination-item--button:not(.n-pagination-item--disabled):hover) { background: var(--surface-2); }
.source-pages { justify-content: space-between; color: var(--on-surface-muted); border-top: 1px solid var(--outline); padding: 4px 10px; }
.folder-file { padding: 4px 0 4px 22px; }
.folder-file + .folder-file { border-top: 1px solid var(--outline); }
@container (max-height: 180px) {
  /* Keep the collapse control reachable while leaving room for members. */
  .input-source--open .source-head { display: contents; }
  .input-source--open .file-chip { position: sticky; top: 0; z-index: 2; background: var(--surface-2); }
}
@container (max-width: 350px) {
  .file-chip:has(.folder-pager), .folder-toggle { gap: 4px; }
}
@container (max-width: 300px) {
  .folder-summary { flex-direction: column; align-items: flex-start; }
  .folder-file { padding-left: 4px; }
}
.folder-empty { text-align: center; color: var(--on-surface-muted); font-size: 12px; }
.moving-name { margin-bottom: 10px; }
.move-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 18px; }
</style>
