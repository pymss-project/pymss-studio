<script setup lang="ts">
import { computed, h, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  CheckmarkOutline,
  ChevronDownOutline,
  FolderOpenOutline,
  FolderOutline,
  DocumentTextOutline,
  ColorWandOutline,
  SearchOutline,
  SwapVerticalOutline,
  TimeOutline,
  TrashOutline,
} from '@vicons/ionicons5'
import { useTaskStore, type SeparationJob, type SeparationTask } from '@/stores/task'
import { useEditorStore, type OrphanedEditorProject } from '@/features/editor'
import {
  clampResultDetailPage, firstResultMatch, getFileName, RESULT_DETAIL_PAGE_SIZE, resultDetailItems, resultDetailPage,
} from '@/features/tasks/resultDetails'
import { usePagedSelection } from '@/composables/usePagedSelection'
import { segmentIntersectsRect, type SelectionPoint } from '@/utils/selection'
import { resultType, RESULT_TYPE_KEYS, type ResultType } from '@/utils/resultType'
import { isAudioOutput } from '@/utils/stemOutputs'
import { createLogger } from '@/utils/logger'
import { NCheckbox, useDialog, useMessage } from 'naive-ui'

type ResultSort = 'time_desc' | 'time_asc' | 'name_asc' | 'name_desc'
type ResultGroup = SeparationJob & { items: SeparationTask[]; resultType: ResultType }

const { t } = useI18n()
const task = useTaskStore()
const editor = useEditorStore()
const message = useMessage()
const studioLog = createLogger('ui.results')
const dialog = useDialog()

const search = ref('')
const typeFilter = ref<ResultType | 'all'>('all')
const typeOptions = computed(() => [
  { label: t('results.typeAll'), value: 'all' },
  ...Object.entries(RESULT_TYPE_KEYS).filter(([value]) => value !== 'unknown' || resultGroups.value.some(group => group.resultType === 'unknown'))
    .map(([value, key]) => ({ label: t(key), value })),
])
const sortBy = ref<ResultSort>('time_desc')
const expandedIds = ref<string[]>([])
const orphanedEditorProjects = ref<OrphanedEditorProject[]>([])
const orphanedProjectsLoading = ref(false)
const orphanedProjectsCleaning = ref(false)
const orphanedProjectsNeedScan = ref(false)

const sortOptions = [
  { label: t('results.sortTimeDesc'), value: 'time_desc' },
  { label: t('results.sortTimeAsc'), value: 'time_asc' },
  { label: t('results.sortNameAsc'), value: 'name_asc' },
  { label: t('results.sortNameDesc'), value: 'name_desc' },
]

const resultGroups = computed<ResultGroup[]>(() => {
  return task.resultJobs.map((job) => ({ ...job, items: job.tasks, resultType: resultType(job.primary) }))
})
const keyword = computed(() => search.value.trim().toLowerCase())
const matches = computed(() => {
  const indices = new Map<string, number | null>()
  for (const group of resultGroups.value) {
    if (typeFilter.value !== 'all' && group.resultType !== typeFilter.value) continue
    const index = firstResultMatch(group, keyword.value)
    if (index !== -1) indices.set(group.id, index)
  }
  return indices
})
const filteredResults = computed(() => {
  const list = resultGroups.value.filter(group => matches.value.has(group.id))

  return list.sort((a, b) => {
    switch (sortBy.value) {
      case 'time_asc':
        return a.updatedAt - b.updatedAt
      case 'name_asc':
        return getGroupTitle(a).localeCompare(getGroupTitle(b), 'zh-CN')
      case 'name_desc':
        return getGroupTitle(b).localeCompare(getGroupTitle(a), 'zh-CN')
      case 'time_desc':
      default:
        return b.updatedAt - a.updatedAt
    }
  })
})
const pagedSelection = usePagedSelection(filteredResults, {
  initialPageSize: 24,
  pageSizeOptions: [12, 24, 48, 96],
})
const {
  selecting,
  selectedIds: selectedResultIds,
  selectedSet: selectedResultSet,
  page,
  pageSize,
  pageSizeOptions,
  allSelected: allResultsSelected,
  someSelected: someResultsSelected,
  toggleSelecting,
  toggleSelection: toggleResultSelection,
  toggleSelectPage: toggleSelectAllResults,
  ensureItemPage,
} = pagedSelection
const pagedResults = computed(() => pagedSelection.pagedItems.value)

const resultList = ref<HTMLElement | null>(null)
type ResultDragSelection = {
  pointerId: number
  startId: string
  origin: SelectionPoint
  previous: SelectionPoint
  targetSelected: boolean
  active: boolean
  visited: Set<string>
}

let resultDragSelection: ResultDragSelection | null = null
let suppressNextResultClick = false

watch([search, sortBy, typeFilter, pageSize], () => {
  page.value = 1
})

watch(selecting, (value) => {
  if (!value) finishResultDragSelection()
})
watch(() => JSON.stringify(pagedResults.value.map(item => item.id)), () => finishResultDragSelection())

const detailPages = ref(new Map<string, number>())

function detailPage(group: ResultGroup) {
  return detailPages.value.get(group.id) ?? resultDetailPage(matches.value.get(group.id) ?? 0)
}

watch([keyword, typeFilter], () => detailPages.value.clear())
watch(() => new Map(resultGroups.value.map(group => [group.id, group.items.length])), (counts) => {
  for (const [id, current] of detailPages.value) {
    const count = counts.get(id)
    if (!count) detailPages.value.delete(id)
    else detailPages.value.set(id, clampResultDetailPage(current, count))
  }
})

function getGroupTitle(group: ResultGroup) {
  if (group.inputCount === 1) return getFileName(group.primary.input) || group.model
  return t('results.groupTitle', { count: group.inputCount, name: getFileName(group.primary.input) })
}

function resultCardId(item: Pick<ResultGroup, 'id'>) {
  return `result-card-${item.id}`
}

function openResultDir(group: ResultGroup) {
  task.revealPath(group.primary.outputs[0]?.path || group.output)
}

async function openInEditor(item: SeparationTask) {
  try {
    const project = await editor.ensureProjectForTask(item, { loadIntoSession: false })
    await editor.openProjectWindow(project.id)
  } catch (error) {
    message.error(error instanceof Error ? error.message : t('editor.notFound'))
  }
}

// 删除结果时回收当前结果对应的输出文件；分层输出的结果目录仅在已空时清理。
function trashEmptyDirs(item: SeparationTask) {
  return task.resultTrashEmptyDirs(item)
}

function groupTaskIds(group: ResultGroup) {
  return group.items.map(item => item.id)
}

function groupTaskIdTitle(group: ResultGroup) {
  const ids = group.items.slice(0, 3).map(item => item.id)
  if (group.items.length > ids.length) ids.push('…')
  return ids.join('\n')
}

function removalItems(ids: string[]) {
  try { return task.getRemovalTasks(ids) }
  catch (error) { message.warning(String(error instanceof Error ? error.message : error)); return null }
}

async function cleanupLinkedEditorProjects(ids: string[]) {
  try {
    const result = await editor.deleteProjectsForTasks(ids)
    if (!result.blockedProjectIds.length && !result.failedProjectIds.length) return true
  } catch (error) {
    studioLog.warn('Could not finish linked project cleanup', error)
  }
  // Keep manual scanning available until leaving the page. A locked manifest can be
  // absent from several successful scans, even when other projects were cleaned.
  await refreshOrphanedEditorProjects(true)
  orphanedProjectsNeedScan.value = true
  message.warning(t('results.removedProjectsPending'))
  return false
}

async function ensureLinkedEditorProjectsClosed(items: SeparationTask[]) {
  try {
    const openProjectIds = await editor.listOpenProjectsForTasks(items.map(item => item.id))
    if (!openProjectIds.length) return true
    message.warning(t('results.removeEditorProjectsOpen', { count: openProjectIds.length }))
  } catch {
    message.error(t('results.checkEditorProjectsFailed'))
  }
  return false
}

async function refreshOrphanedEditorProjects(force = false) {
  if (orphanedProjectsLoading.value || (!force && orphanedProjectsCleaning.value)) return
  if (!task.initialized) {
    orphanedEditorProjects.value = []
    return
  }
  orphanedProjectsLoading.value = true
  try {
    orphanedEditorProjects.value = await editor.listOrphanedProjects(task.resultTasks.map(item => item.id))
    return true
  } catch {
    orphanedEditorProjects.value = []
    orphanedProjectsNeedScan.value = true
    return false
  } finally {
    orphanedProjectsLoading.value = false
  }
}

async function handleCleanupOrphanedEditorProjects() {
  if (orphanedProjectsCleaning.value || orphanedProjectsLoading.value) return
  if (orphanedProjectsNeedScan.value && !await refreshOrphanedEditorProjects()) {
    message.error(t('results.scanEditorProjectsFailed'))
    return
  }
  const projects = orphanedEditorProjects.value
  const count = projects.length
  if (!count) {
    message.info(t('results.noEditorProjectsToClean'))
    return
  }
  const confirmed = Object.fromEntries(projects.map(project => [project.projectId, project.sourceTaskId]))
  const previewProjects = projects.slice(0, 6)
  dialog.warning({
    title: t('results.cleanupEditorProjectsTitle'),
    content: () => h('div', { style: 'display:grid;gap:10px;' }, [
      h('span', t('results.cleanupEditorProjectsContent', { count })),
      h('ul', { style: 'margin:0;padding-left:20px;color:var(--on-surface-muted);' }, previewProjects.map(project => (
        h('li', { key: project.projectId }, project.name)
      ))),
      count > previewProjects.length
        ? h('span', { style: 'color:var(--on-surface-muted);font-size:12px;' }, t('results.cleanupEditorProjectsMore', {
            count: count - previewProjects.length,
          }))
        : null,
    ]),
    positiveText: t('results.cleanupEditorProjectsAction'),
    negativeText: t('common.cancel'),
    positiveButtonProps: { type: 'error' },
    onPositiveClick: async () => {
      orphanedProjectsCleaning.value = true
      try {
        const result = await editor.deleteOrphanedProjects(task.resultTasks.map(item => item.id), confirmed)
        if (result.blockedProjectIds.length) {
          message.warning(t('results.removeEditorProjectsOpen', { count: result.blockedProjectIds.length }))
          return false
        }
        if (result.failedProjectIds.length) {
          orphanedProjectsNeedScan.value = true
          await refreshOrphanedEditorProjects(true)
          message.error(t('results.cleanupEditorProjectsFailed'))
          return
        }
        const removedCount = result.deletedProjectIds.length
        await refreshOrphanedEditorProjects(true)
        message.success(t('results.cleanupEditorProjectsSuccess', { count: removedCount }))
      } catch {
        message.error(t('results.cleanupEditorProjectsFailed'))
        return false
      } finally {
        orphanedProjectsCleaning.value = false
      }
    },
  })
}

function trashTargetsForItems(items: SeparationTask[]) {
  return task.resultTrashTargetsForTasks(items)
}

function trashEmptyDirsForItems(items: SeparationTask[]) {
  return new Set(items.flatMap(item => trashEmptyDirs(item)))
}

type RemoveMessageMode = 'single' | 'multiple'

function confirmRemovalAfterTrashFailure(failed: number | null, total: number, folders: number) {
  const content = failed === null ? t('results.trashOutcomeUnknown')
    : folders && !failed ? t('results.trashFoldersOnlyConfirm', { count: folders })
    : folders ? t('results.trashFailureWithFolders', { failed, total, folders })
    : t('results.trashFailureConfirm', { failed, total })
  return new Promise<boolean>((resolve) => {
    dialog.warning({
      title: t('results.removeFilesConfirmTitle'),
      content,
      positiveText: t('results.deleteRecordsAndProjects'),
      negativeText: t('results.keepRecordsAndProjects'),
      positiveButtonProps: { type: 'error' },
      negativeButtonProps: { secondary: true },
      autoFocus: false,
      onPositiveClick: () => resolve(true),
      onNegativeClick: () => resolve(false),
      onClose: () => resolve(false),
      onMaskClick: () => resolve(false),
      onEsc: () => resolve(false),
    })
  })
}

async function removeResultRecords(items: SeparationTask[], mode: RemoveMessageMode, deleteFiles: boolean, successMessage: string) {
  if (!await ensureLinkedEditorProjectsClosed(items)) return false
  const { paths, retained } = deleteFiles ? trashTargetsForItems(items) : { paths: [], retained: 0 }
  let failed: number | null = 0
  let failedFolders = 0
  if (paths.length) {
    const folders = trashEmptyDirsForItems(items)
    try {
      const result = await task.trashResultPaths(paths, [...folders])
      failedFolders = result.failed.filter(path => folders.has(path)).length
      failed = result.failed.length - failedFolders
    } catch (error) {
      studioLog.warn('Could not confirm the result of moving output files to trash', error)
      failed = null
    }
    if ((failed !== 0 || failedFolders > 0) && !await confirmRemovalAfterTrashFailure(failed, paths.length, failedFolders)) {
      message.warning(t('results.recordsAndProjectsKept'))
      return
    }
  }

  // Only the reversible trash operation may precede the history write.
  // A failed write restores task records, but it cannot restore deleted project files.
  const ids = items.map(item => item.id)
  try {
    await task.removeResults(ids)
  } catch (error) {
    message.error(error instanceof Error ? error.message : t('results.removeRecordsFailed'))
    if (failed === null || paths.length > failed) message.warning(t('results.recordsAndProjectsKept'))
    return false
  }
  if (mode === 'multiple') {
    selectedResultIds.value = []
    selecting.value = false
  }
  if (!await cleanupLinkedEditorProjects(ids)) return
  if (!deleteFiles) message.success(successMessage)
  else if (failed === null) message.warning(t('results.removedTrashUnknown'))
  else if (failedFolders) {
    const files = failed + retained
    message.warning(files ? t('results.removedWithFoldersRemaining', { files, folders: failedFolders })
      : t('results.removedOnlyFoldersRemaining', { count: failedFolders }))
  } else if (failed) message.warning(t('results.removedWithFilesRemaining', { count: failed + retained }))
  else if (retained) message.success(t('results.removeFilesRetained', { count: retained }))
  else if (!paths.length) message.warning(t(mode === 'single' ? 'results.removeNoFilesSingle' : 'results.removeNoFilesMultiple'))
  else message.success(t(mode === 'single' ? 'results.removeFilesSuccessSingle' : 'results.removeFilesSuccessMultiple'))
}

function handleRemoveResult(group: ResultGroup) {
  const ids = groupTaskIds(group)
  const items = removalItems(ids)
  if (!items?.length) return
  const deleteFiles = ref(false)
  dialog.warning({
    title: t('results.removeTitle'),
    content: () => h('div', { style: 'display:grid;gap:12px;' }, [
      h('span', t('results.removeContent')),
      h('span', { class: 'result-remove__editor-hint' }, t('results.removeEditorProjectHint')),
      h(NCheckbox, {
        checked: deleteFiles.value,
        'onUpdate:checked': (value: boolean) => { deleteFiles.value = value },
      }, { default: () => t('results.removeDeleteFiles') }),
    ]),
    positiveText: t('results.removeAction'),
    negativeText: t('common.cancel'),
    positiveButtonProps: { type: 'error' },
    onPositiveClick: () => removeResultRecords(items, 'single', deleteFiles.value, t('results.removeSuccess')),
  })
}

function handleRemoveSelected() {
  const ids = [...selectedResultIds.value]
  if (!ids.length) return
  const groups = resultGroups.value.filter((group) => ids.includes(group.id))
  const taskIds = groups.flatMap(groupTaskIds)
  const items = removalItems(taskIds)
  if (!items?.length) return
  const deleteFiles = ref(false)
  dialog.warning({
    title: t('results.removeSelectedTitle'),
    content: () => h('div', { style: 'display:grid;gap:12px;' }, [
      h('span', t('results.removeSelectedContent', { count: ids.length })),
      h('span', { class: 'result-remove__editor-hint' }, t('results.removeEditorProjectHint')),
      h(NCheckbox, {
        checked: deleteFiles.value,
        'onUpdate:checked': (value: boolean) => { deleteFiles.value = value },
      }, { default: () => t('results.removeDeleteFiles') }),
    ]),
    positiveText: t('results.removeSelectedPositive'),
    negativeText: t('common.cancel'),
    positiveButtonProps: { type: 'error' },
    onPositiveClick: () => removeResultRecords(items, 'multiple', deleteFiles.value,
      t('results.removeSelectedSuccess', { count: ids.length })),
  })
}

function handleClearResults() {
  const groups = [...resultGroups.value]
  if (!groups.length) return
  const items = removalItems(groups.flatMap(groupTaskIds))
  if (!items?.length) return
  const deleteFiles = ref(false)
  dialog.warning({
    title: t('results.clearTitle'),
    content: () => h('div', { style: 'display:grid;gap:12px;' }, [
      h('span', t('results.clearContent', { count: groups.length })),
      h('span', { class: 'result-remove__editor-hint' }, t('results.removeEditorProjectHint')),
      h(NCheckbox, {
        checked: deleteFiles.value,
        'onUpdate:checked': (value: boolean) => { deleteFiles.value = value },
      }, { default: () => t('results.removeDeleteFiles') }),
    ]),
    positiveText: t('results.clearPositive'),
    negativeText: t('common.cancel'),
    positiveButtonProps: { type: 'error' },
    onPositiveClick: () => removeResultRecords(items, 'multiple', deleteFiles.value,
      t('results.clearSuccess', { count: groups.length })),
  })
}

function handleResultIconPointerDown(event: PointerEvent, id: string) {
  if (event.pointerType !== 'mouse' || event.button !== 0) return
  event.preventDefault()
  finishResultDragSelection()
  suppressNextResultClick = false
  window.getSelection()?.removeAllRanges()
  const origin = { x: event.clientX, y: event.clientY }
  resultDragSelection = {
    pointerId: event.pointerId,
    startId: id,
    origin,
    previous: origin,
    targetSelected: selecting.value ? !selectedResultSet.value.has(id) : true,
    active: false,
    visited: new Set(),
  }
}

function handleResultsPointerMove(event: PointerEvent) {
  const state = resultDragSelection
  if (!state || event.pointerId !== state.pointerId) return
  if ((event.buttons & 1) === 0 || document.querySelector('[role="dialog"], .n-modal-mask')) {
    finishResultDragSelection()
    return
  }
  const point = { x: event.clientX, y: event.clientY }
  if (!state.active && Math.hypot(point.x - state.origin.x, point.y - state.origin.y) < 5) return
  state.active = true
  selecting.value = true
  event.preventDefault()
  window.getSelection()?.removeAllRanges()
  document.documentElement.classList.add('results-drag-selecting')

  // Follow the whole path between events, including rows skipped by a fast mouse movement.
  const next = new Set(selectedResultIds.value)
  let changed = false
  const apply = (id: string) => {
    if (state.visited.has(id)) return
    state.visited.add(id)
    if (next.has(id) === state.targetSelected) return
    if (state.targetSelected) next.add(id)
    else next.delete(id)
    changed = true
  }
  apply(state.startId)
  const viewport = resultList.value?.closest('.app-content')?.getBoundingClientRect()
  for (const element of resultList.value?.querySelectorAll<HTMLElement>('[data-result-id]') ?? []) {
    const id = element.dataset.resultId!
    if (state.visited.has(id)) continue
    const bounds = element.getBoundingClientRect()
    const rect = { left: Math.max(bounds.left, viewport?.left ?? 0), top: Math.max(bounds.top, viewport?.top ?? 0),
      right: Math.min(bounds.right, viewport?.right ?? window.innerWidth), bottom: Math.min(bounds.bottom, viewport?.bottom ?? window.innerHeight) }
    if (rect.right > rect.left && rect.bottom > rect.top && segmentIntersectsRect(state.previous, point, rect)) apply(id)
  }
  if (changed) selectedResultIds.value = [...next]
  state.previous = point
}

function finishResultDragSelection(event?: PointerEvent) {
  const state = resultDragSelection
  if (!state || (event && event.pointerId !== state.pointerId)) return
  if (state.active || event?.type !== 'pointerup') suppressNextResultClick = true
  resultDragSelection = null
  document.documentElement.classList.remove('results-drag-selecting')
}

function hasSelectedResultText() {
  const selection = window.getSelection()
  return Boolean(selection && !selection.isCollapsed && selection.toString())
}

function resetResultClickSuppression() { suppressNextResultClick = false }

function handleResultRowClick(event: MouseEvent, id: string) {
  const suppressed = suppressNextResultClick && event.detail > 0
  suppressNextResultClick = false
  if (suppressed) return
  if (hasSelectedResultText()) return
  if (selecting.value) toggleResultSelection(id)
  else toggleExpanded(id)
}

function handleResultsKeydown(event: KeyboardEvent) {
  if (event.defaultPrevented || event.key !== 'Escape' || !selecting.value) return
  if (document.querySelector('[role="dialog"], .n-modal-mask')) return
  event.preventDefault()
  finishResultDragSelection()
  toggleSelecting()
}

function handleResultsWindowChange() {
  finishResultDragSelection()
}

function isExpanded(id: string) {
  return expandedIds.value.includes(id)
}

function toggleExpanded(id: string) {
  if (isExpanded(id)) {
    expandedIds.value = expandedIds.value.filter((item) => item !== id)
    return
  }
  if (keyword.value) detailPages.value.delete(id)
  ensureExpanded(id)
  if (matches.value.get(id) != null) void scrollToFileMatch(id)
}

function confirmSearch(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return
  const group = filteredResults.value.find(item => matches.value.get(item.id) != null)
  if (!group) return
  ensureItemPage(group.id)
  detailPages.value.delete(group.id)
  ensureExpanded(group.id)
  void scrollToFileMatch(group.id)
}

async function scrollToFileMatch(id: string) {
  const query = keyword.value
  await nextTick()
  const row = document.getElementById(resultCardId({ id }))
  const collapse = row?.querySelector('.result-row__collapse')
  if (!collapse) return

  // The collapse clips its contents until the height transition finishes.
  await Promise.allSettled(collapse.getAnimations().map(animation => animation.finished))
  if (keyword.value !== query || !isExpanded(id) || !collapse.isConnected) return
  collapse.querySelector('.result-detail-card--match')?.scrollIntoView({ block: 'nearest' })
}

function ensureExpanded(id: string) {
  if (!isExpanded(id)) {
    expandedIds.value = [...expandedIds.value, id]
  }
}

function shortenPath(value: string) {
  if (value.length <= 92) return value
  return `${value.slice(0, 34)}…${value.slice(-44)}`
}

async function copyNodeValue(value: string) {
  try {
    await navigator.clipboard.writeText(value)
    message.success(t('common.copied'))
  } catch {
    message.error(t('common.copyFailed'))
  }
}

function outputFileName(value: string) {
  return getFileName(value) || shortenPath(value)
}

function scrollToFocusedResult(id: string | null) {
  if (!id) return
  const group = resultGroups.value.find(group => group.id === id || group.items.some(item => item.id === id))
  const groupId = group?.id || id
  if (group) {
    const index = group.items.findIndex(item => item.id === id)
    if (index >= 0) detailPages.value.set(groupId, resultDetailPage(index))
  }
  ensureExpanded(groupId)
  ensureItemPage(groupId)
  nextTick(() => {
    const target = document.getElementById(resultCardId({ id: groupId }))
    target?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  })
}

watch(() => task.focusedResultTaskId, (value) => {
  if (value) {
    scrollToFocusedResult(value)
    task.focusResultTask(null)
  }
})

onMounted(() => {
  window.addEventListener('keydown', handleResultsKeydown)
  window.addEventListener('pointermove', handleResultsPointerMove, { passive: false })
  window.addEventListener('pointerup', finishResultDragSelection)
  window.addEventListener('pointercancel', finishResultDragSelection)
  window.addEventListener('blur', handleResultsWindowChange)
  window.addEventListener('resize', handleResultsWindowChange)
  void refreshOrphanedEditorProjects()
  if (task.focusedResultTaskId) {
    scrollToFocusedResult(task.focusedResultTaskId)
    task.focusResultTask(null)
  }
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', handleResultsKeydown)
  window.removeEventListener('pointermove', handleResultsPointerMove)
  window.removeEventListener('pointerup', finishResultDragSelection)
  window.removeEventListener('pointercancel', finishResultDragSelection)
  window.removeEventListener('blur', handleResultsWindowChange)
  window.removeEventListener('resize', handleResultsWindowChange)
  finishResultDragSelection()
})

function formatTime(value: number) {
  return new Date(value).toLocaleString()
}

function taskDurationMs(item: SeparationTask) {
  if (typeof item.durationMs === 'number' && Number.isFinite(item.durationMs) && item.durationMs >= 0) return item.durationMs
  if (item.startedAt && item.finishedAt) return Math.max(0, item.finishedAt - item.startedAt)
  return Math.max(0, item.updatedAt - item.createdAt)
}

function formatDurationMs(value: number | undefined) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return t('results.durationUnknown')
  return t('results.durationSeconds', { seconds: Math.max(0, Math.round(value / 1000)) })
}
</script>

<template>
  <div class="page results-page">
    <div class="page-header-compact results-page__header">
      <div>
        <h1>{{ t('results.title') }}</h1>
        <p>{{ t('results.subtitle') }}</p>
      </div>
      <div
        class="results-page__header-actions" data-guide="result-management"
        :class="{ 'results-page__header-actions--selecting': selecting }"
      >
        <template v-if="selecting">
          <n-checkbox
            :checked="allResultsSelected"
            :indeterminate="someResultsSelected"
            @update:checked="toggleSelectAllResults"
          >
            {{ t('results.selectPage') }}
          </n-checkbox>
          <span class="results-page__selection-count" aria-live="polite">
            {{ t('results.selectedCount', { count: selectedResultIds.length }) }}
          </span>
          <n-button
            secondary
            type="error"
            :disabled="!selectedResultIds.length"
            @click="handleRemoveSelected"
          >
            <template #icon><n-icon :component="TrashOutline" /></template>
            {{ t('results.removeSelectedCount', { count: selectedResultIds.length }) }}
          </n-button>
          <n-button secondary data-guide-action="result-exit" @click="toggleSelecting">
            {{ t('results.batchExit') }}
          </n-button>
        </template>
        <template v-else>
          <n-button
            v-if="orphanedEditorProjects.length || orphanedProjectsNeedScan"
            secondary
            type="warning"
            :loading="orphanedProjectsCleaning || orphanedProjectsLoading"
            @click="handleCleanupOrphanedEditorProjects"
          >
            <template #icon><n-icon :component="TrashOutline" /></template>
            {{ t('results.cleanupEditorProjectsAction') }}
            <span v-if="orphanedEditorProjects.length" class="results-page__cleanup-count">{{ orphanedEditorProjects.length }}</span>
          </n-button>
          <n-button v-if="task.resultTasks.length" secondary @click="toggleSelecting">
            {{ t('results.batchSelect') }}
          </n-button>
          <n-button
            v-if="task.resultTasks.length"
            secondary
            type="error"
            @click="handleClearResults"
          >
            <template #icon><n-icon :component="TrashOutline" /></template>
            {{ t('results.clearAction') }}
          </n-button>
        </template>
      </div>
    </div>

    <div v-if="task.resultTasks.length" class="results-toolbar">
      <n-input
        v-model:value="search"
        class="results-toolbar__search"
        clearable
        @keydown.enter="confirmSearch"
        :placeholder="t('results.searchPlaceholder')"
      >
        <template #prefix><n-icon :component="SearchOutline" /></template>
      </n-input>

      <AppSelect v-model:value="typeFilter" class="results-toolbar__type" size="small" :options="typeOptions" :aria-label="t('results.typeFilter')" />
      <AppSelect :aria-label="t('results.sortLabel')"
        v-model:value="sortBy"
        class="results-toolbar__sort"
        size="small"
        :options="sortOptions"
      >
        <template #arrow><n-icon :component="SwapVerticalOutline" /></template>
      </AppSelect>

      <span class="results-toolbar__count">{{ filteredResults.length }} / {{ resultGroups.length }}</span>
    </div>

    <div v-if="!task.resultTasks.length" class="results-empty" data-guide="results-empty">
      <n-icon :component="FolderOutline" size="46" />
      <strong>{{ t('results.empty') }}</strong>
      <span>{{ t('results.emptyHint') }}</span>
    </div>

    <div v-else-if="!filteredResults.length" class="results-empty" data-guide="results-empty">
      <n-icon :component="SearchOutline" size="42" />
      <strong>{{ t('results.noMatchTitle') }}</strong>
      <span>{{ t('results.noMatchHint') }}</span>
    </div>

    <div v-else ref="resultList" class="results-list" :class="{ 'results-list--selecting': selecting }" @pointerdown.capture="resetResultClickSuppression">
      <section
        v-for="item in pagedResults"
        :id="resultCardId(item)"
        :key="item.id"
        class="result-row" data-guide="result-item"
        :class="{ 'result-row--selected': selectedResultSet.has(item.id) }"
      >
        <button
          class="result-row__main"
          :data-result-id="item.id"
          :class="{ 'result-row__main--selecting': selecting }"
          :aria-pressed="selecting ? selectedResultSet.has(item.id) : undefined"
          type="button"
          @click="handleResultRowClick($event, item.id)"
        >
          <span
            class="result-row__icon"
            @pointerdown="handleResultIconPointerDown($event, item.id)"
          >
            <span
              v-if="selecting"
              class="result-row__selection-marker"
              :class="{ 'result-row__selection-marker--checked': selectedResultSet.has(item.id) }"
              aria-hidden="true"
            >
              <n-icon v-if="selectedResultSet.has(item.id)" :component="CheckmarkOutline" size="14" />
            </span>
            <n-icon v-else :component="DocumentTextOutline" size="18" />
          </span>

          <span class="result-row__body">
            <strong data-result-text>{{ getGroupTitle(item) }}</strong>
            <span class="result-row__meta">
              <span data-result-text class="result-row__type">{{ t(RESULT_TYPE_KEYS[item.resultType]) }}</span>
              <span data-result-text class="result-row__model" :title="groupTaskIdTitle(item)">{{ item.model }}</span>
              <span data-result-text>{{ item.inputCount }} {{ t('results.inputUnit') }}</span>
              <span data-result-text>{{ item.outputCount }} {{ t(item.outputCount && item.items.every(result => result.outputs.every(isAudioOutput)) ? 'results.stemUnit' : 'results.fileUnit') }}</span>
              <span data-result-text>{{ formatDurationMs(item.durationMs) }}</span>
              <span data-result-text class="result-row__time"><n-icon :component="TimeOutline" /> {{ formatTime(item.updatedAt) }}</span>
            </span>
            <span data-result-text class="result-row__path">{{ shortenPath(item.output) }}</span>
          </span>

          <span
            v-if="!selecting"
            class="result-row__toggle"
            :class="{ 'result-row__toggle--open': isExpanded(item.id) }"
          >
            <n-icon :component="ChevronDownOutline" />
          </span>
        </button>

        <div v-if="!selecting" class="result-row__actions" data-guide="result-actions">
          <n-button v-if="item.inputCount === 1 && item.primary.outputs.some(isAudioOutput)" size="small" type="primary" @click.stop="openInEditor(item.primary)">
            <template #icon><n-icon :component="ColorWandOutline" /></template>
            {{ t('results.openInEditor') }}
          </n-button>
          <n-button size="small" type="primary" secondary @click.stop="openResultDir(item)">
            <template #icon><n-icon :component="FolderOpenOutline" /></template>
            {{ t('results.openDirectory') }}
          </n-button>
          <n-button size="small" quaternary type="error" @click.stop="handleRemoveResult(item)">
            <template #icon><n-icon :component="TrashOutline" /></template>
            {{ t('results.removeAction') }}
          </n-button>
        </div>

        <n-collapse-transition class="result-row__collapse" :show="isExpanded(item.id)">
          <div class="result-row__details">
            <div v-if="item.items.length > RESULT_DETAIL_PAGE_SIZE" class="results-pagination" @click.stop @pointerdown.stop>
              <n-pagination
                size="small"
                :page="detailPage(item)"
                :page-size="RESULT_DETAIL_PAGE_SIZE"
                :item-count="item.items.length"
                :page-slot="5"
                @update:page="detailPages.set(item.id, $event)"
              />
            </div>
            <section
              v-for="result in resultDetailItems(item.items, detailPage(item))"
              :key="result.id"
              class="result-detail-card"
              :class="{
                'result-detail-card--compact': item.items.length === 1,
                'result-detail-card--match': result === item.items[matches.get(item.id) ?? -1],
              }"
            >
              <div v-if="item.items.length > 1" class="result-detail-card__head">
                <div>
                  <strong :title="result.id">{{ getFileName(result.input) }}</strong>
                  <span>{{ result.outputs.length }} {{ t(result.outputs.length && result.outputs.every(isAudioOutput) ? 'results.stemUnit' : 'results.fileUnit') }} · {{ formatDurationMs(taskDurationMs(result)) }}</span>
                </div>
                <div class="result-detail-card__actions">
                  <n-button v-if="result.outputs.some(isAudioOutput)" size="tiny" secondary @click.stop="openInEditor(result)">
                    <template #icon><n-icon :component="ColorWandOutline" /></template>
                    {{ t('results.openInEditor') }}
                  </n-button>
                  <n-button size="tiny" tertiary @click.stop="task.revealPath(result.outputs[0]?.path || result.output)">
                    <template #icon><n-icon :component="FolderOpenOutline" /></template>
                    {{ t('results.openDirectory') }}
                  </n-button>
                </div>
              </div>
              <div class="result-detail-card__stems">
                <div v-for="output in result.outputs" :key="output.path" class="stem-line" :title="output.path">
                  <span class="stem-line__stem">{{ output.stem }}</span>
                  <span class="stem-line__path">{{ outputFileName(output.path) }}</span>
                </div>
              </div>
              <div v-if="result.nodeValues?.length" class="result-detail-card__node-values">
                <div class="node-value-line__header">{{ t('results.nodeValues') }}</div>
                <div
                  v-for="(entry, index) in result.nodeValues"
                  :key="`${entry.nodeId}-${entry.slot}-${index}`"
                  class="node-value-line"
                >
                  <span class="node-value-line__label">{{ entry.nodeType }}</span>
                  <span class="node-value-line__value">{{ entry.value }}</span>
                  <n-button size="tiny" tertiary @click.stop="copyNodeValue(entry.value)">
                    {{ t('common.copy') }}
                  </n-button>
                </div>
              </div>
            </section>
          </div>
        </n-collapse-transition>
      </section>
    </div>

    <div v-if="filteredResults.length" class="results-pagination">
      <n-pagination
        v-model:page="page"
        v-model:page-size="pageSize"
        :item-count="filteredResults.length"
        :page-sizes="pageSizeOptions"
        show-size-picker
      />
    </div>
  </div>
</template>

<style scoped>
.results-page {
  display: grid;
  gap: 12px;
}

.results-page__header {
  margin-bottom: 4px;
}

.results-page__header-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 8px;
}

.results-page__header-actions--selecting {
  padding: 8px 10px;
  border: 1px solid color-mix(in srgb, var(--primary-border) 52%, var(--outline));
  border-radius: 12px;
  background: color-mix(in srgb, var(--primary-softer) 42%, var(--surface-1));
}

.results-page__selection-count {
  min-width: 72px;
  color: var(--on-surface-muted);
  font-size: 13px;
  font-variant-numeric: tabular-nums;
}

.result-remove__editor-hint {
  color: var(--on-surface-muted);
  font-size: 12px;
  line-height: 1.55;
}

.results-page__cleanup-count {
  min-width: 18px;
  padding: 0 5px;
  border-radius: 999px;
  background: color-mix(in srgb, currentColor 12%, transparent);
  font-size: 11px;
  line-height: 18px;
  text-align: center;
}

.results-toolbar {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 160px 190px auto;
  align-items: center;
  gap: 10px;
}

.results-toolbar__count {
  min-width: 66px;
  text-align: right;
  font-size: 12px;
  color: var(--on-surface-muted);
}

.results-list {
  display: grid;
  gap: 8px;
}

.results-pagination {
  display: flex;
  justify-content: flex-end;
}

.result-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 10px;
  align-items: center;
  padding: 10px 12px;
  border: 1px solid color-mix(in srgb, var(--outline) 54%, transparent);
  border-radius: 14px;
  background:
    linear-gradient(180deg, rgba(255,255,255,0.018), transparent 58%),
    color-mix(in srgb, var(--surface-1) 70%, transparent);
  transition: border-color 160ms ease, background 160ms ease;
}

.result-row--selected {
  border-color: color-mix(in srgb, var(--primary-border) 76%, transparent);
  background: color-mix(in srgb, var(--primary-softer) 48%, var(--surface-1));
}

.result-row:hover {
  border-color: color-mix(in srgb, var(--primary) 22%, var(--outline));
  background:
    linear-gradient(180deg, color-mix(in srgb, var(--primary-soft) 10%, transparent), transparent 58%),
    color-mix(in srgb, var(--surface-1) 74%, transparent);
}

.result-row__type { padding: 1px 6px; border-radius: 5px; background: color-mix(in srgb, var(--primary-soft) 50%, transparent); color: var(--primary-strong); font-size: 10px; white-space: nowrap; }

.result-row--selected:hover {
  border-color: color-mix(in srgb, var(--primary-border) 88%, transparent);
  background: color-mix(in srgb, var(--primary-softer) 58%, var(--surface-1));
}

.result-row__main {
  min-width: 0;
  display: grid;
  grid-template-columns: 36px minmax(0, 1fr) 26px;
  align-items: center;
  gap: 12px;
  border: 0;
  padding: 0;
  color: inherit;
  background: transparent;
  text-align: left;
  cursor: pointer;
}

.result-row__main--selecting {
  grid-template-columns: 36px minmax(0, 1fr);
}

.result-row__icon {
  width: 36px;
  height: 36px;
  display: grid;
  place-items: center;
  border-radius: 11px;
  color: color-mix(in srgb, var(--primary-strong) 78%, var(--on-surface-muted));
  background: color-mix(in srgb, var(--primary-soft) 34%, var(--surface-2));
}

.result-row__selection-marker {
  width: 20px;
  height: 20px;
  display: grid;
  place-items: center;
  border: 1px solid color-mix(in srgb, var(--outline) 78%, transparent);
  border-radius: 999px;
  color: transparent;
  background: var(--surface-1);
  transition: border-color 140ms ease, color 140ms ease, background 140ms ease;
}

.result-row__selection-marker--checked {
  border-color: var(--primary-strong);
  color: var(--surface-1);
  background: var(--primary-strong);
}

.results-list--selecting .result-row,
.results-list--selecting .result-row__selection-marker {
  transition: none;
}

.result-row__body {
  min-width: 0;
  display: grid;
  gap: 5px;
}

.result-row__body strong {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  line-height: 1.25;
}

[data-result-text] {
  cursor: text;
  user-select: text;
}

.result-row__path {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--on-surface-muted);
  font-size: 11px;
  font-family: inherit;
}

:global(html.results-drag-selecting),
:global(html.results-drag-selecting *) {
  cursor: pointer !important;
  user-select: none !important;
}

.result-row__meta {
  display: flex;
  flex-wrap: wrap;
  gap: 7px 10px;
  color: var(--on-surface-muted);
  font-size: 11px;
}

.result-row__time {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.result-row__toggle {
  width: 26px;
  height: 26px;
  display: grid;
  place-items: center;
  border-radius: 999px;
  color: var(--on-surface-muted);
  background: color-mix(in srgb, var(--surface-2) 68%, transparent);
  transition: transform 180ms ease, color 180ms ease, background 180ms ease;
}

.result-row__toggle--open {
  color: var(--primary-strong);
  background: var(--primary-soft);
  transform: rotate(180deg);
}

.result-row__actions {
  display: flex;
  gap: 8px;
  justify-content: flex-end;
}

.result-row__collapse {
  grid-column: 1 / -1;
  min-width: 0;
}

.result-row__details {
  display: grid;
  gap: 10px;
  padding: 12px 0 2px 54px;
}

.result-detail-card {
  display: grid;
  gap: 10px;
  padding: 10px;
  border: 1px solid color-mix(in srgb, var(--outline) 48%, transparent);
  border-radius: 13px;
  background: color-mix(in srgb, var(--surface) 28%, transparent);
}

.result-detail-card--match {
  border-color: var(--primary-strong);
}

.result-detail-card--compact {
  gap: 8px;
  max-width: 760px;
  padding: 0;
  border: 0;
  background: transparent;
}

.result-detail-card__head {
  min-width: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.result-detail-card__head > div:first-child {
  min-width: 0;
  display: grid;
  gap: 3px;
}

.result-detail-card__head strong {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
}

.result-detail-card__head span {
  color: var(--on-surface-muted);
  font-size: 12px;
}

.result-detail-card__actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 8px;
}

.result-detail-card__stems {
  display: grid;
  gap: 8px;
}

.stem-line {
  display: grid;
  grid-template-columns: minmax(92px, 132px) minmax(0, 1fr);
  gap: 12px;
  align-items: center;
  padding: 8px 10px;
  border-radius: 10px;
  background: color-mix(in srgb, var(--surface-2) 54%, transparent);
}

.stem-line span {
  font-size: 12px;
}

.stem-line__stem {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--primary-strong);
  font-weight: 700;
}

.node-value-line__header {
  color: var(--on-surface-muted);
  font-size: 12px;
  margin: 4px 0 2px;
}

.node-value-line {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 2px 0;
  font-size: 13px;
}

.node-value-line__label {
  color: var(--on-surface-muted);
  min-width: 120px;
}

.node-value-line__value {
  flex: 1;
  word-break: break-all;
}

.stem-line__path {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--on-surface-muted);
  font-size: 12px;
  font-family: inherit;
}

.results-empty {
  min-height: 260px;
  display: grid;
  place-items: center;
  align-content: center;
  gap: 10px;
  border: 1px dashed color-mix(in srgb, var(--outline) 64%, transparent);
  border-radius: 18px;
  color: var(--on-surface-muted);
  background: color-mix(in srgb, var(--surface-1) 58%, transparent);
}

.results-empty strong {
  color: var(--on-surface);
  font-size: 15px;
}

.results-empty span {
  font-size: 13px;
}

@media (max-width: 860px) {
  .results-toolbar {
    grid-template-columns: 1fr;
  }

  .results-toolbar__count {
    text-align: left;
  }

  .results-pagination {
    justify-content: flex-start;
  }

  .result-row {
    grid-template-columns: 1fr;
  }

  .result-row--selectable {
    grid-template-columns: auto minmax(0, 1fr);
  }

  .result-row__actions {
    justify-content: flex-start;
    padding-left: 54px;
  }

  .result-row__details {
    padding-left: 0;
  }
}

@media (max-width: 640px) {
  .results-page__header {
    align-items: flex-start;
    flex-direction: column;
  }

  .results-page__header-actions {
    justify-content: flex-start;
    width: 100%;
  }

  .result-row__main {
    grid-template-columns: 36px minmax(0, 1fr) 28px;
  }

  .result-row__icon {
    width: 36px;
    height: 36px;
    border-radius: 12px;
  }

  .result-row__actions {
    padding-left: 0;
  }

  .result-detail-card__head {
    align-items: flex-start;
    flex-direction: column;
  }

  .result-detail-card__actions {
    justify-content: flex-start;
  }

  .stem-line {
    grid-template-columns: 1fr;
    gap: 5px;
  }
}
</style>
