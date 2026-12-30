<script setup lang="ts">
import { vSliderA11y } from '@/directives/sliderAccessibility'
import { createLogger } from '@/utils/logger'

import { computed, h, nextTick, onMounted, onBeforeUnmount, ref, watch } from 'vue'
import { storeToRefs } from 'pinia'
import { useI18n } from 'vue-i18n'
import { useNumberInputAccessibility } from '@/composables/useNumberInputAccessibility'
import { useRoute, useRouter } from 'vue-router'
import { useDialog, useMessage, type DropdownOption } from 'naive-ui'
import { convertFileSrc } from '@tauri-apps/api/core'
import { loadPreviewMediaSource, needsBlobMediaSource, releasePreviewMediaSource } from '@/utils/mediaSource'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import type { UnlistenFn } from '@tauri-apps/api/event'
import {
  CubeOutline,
  GitNetworkOutline,
  Checkmark,
  CheckmarkCircle,
  LocateOutline,
  PlayOutline,
  MusicalNotesOutline,
  SearchOutline,
  FolderOutline,
  CloudUploadOutline,
  CloseOutline,
  SettingsOutline,
  OpenOutline,
  PauseOutline,
  TerminalOutline,
  TimeOutline,
  ReorderFourOutline,
  ChevronUpOutline,
  ChevronDownOutline,
  GridOutline,
  ListOutline,
  InformationCircleOutline,
} from '@vicons/ionicons5'
import { useTaskStore, type ModelListSortMode, type OutputLayout, type SeparationJob, type SeparationTask, type StemOutput } from '@/stores/task'
import { formatTaskDuration, isTerminalTaskStatus, taskJobId } from '@/features/tasks/lifecycle'
import {
  activeSeparationTask, groupSeparationTasks, hasNoSeparationResult, newestRunningSeparationId,
} from '@/features/tasks/separationQueue'
import { useWorkflowStore, type WorkflowEntry } from '@/stores/workflow'
import { useWorkflowNodeStore } from '@/stores/workflowNodes'
import { WORKFLOW_FORMAT_VERSION } from '@/workflows/formats'
import {
  getWorkflowDefinitionIssue,
  resolveWorkflowRuntimeDefaults,
  workflowOutputFormats,
} from '@/workflows/runtimeDefinition'
import { useSettingsStore } from '@/stores/settings'
import { useModelStore, type ModelEntry } from '@/stores/model'
import { useAppStore } from '@/stores/app'
import { buildModelCategoryOptionsFromModels, getModelCategoryLabel, getModelCategoryParts, hasModelCategoryOption, matchesModelCategory, type CategoryLikeModel } from '@/utils/modelCategory'
import { compareModelDefaultOrder } from '@/utils/modelSort'
import { buildModelCardNames } from '@/utils/modelName'
import { matchesModelQuery, modelArchitectureLabel } from '@/utils/modelSearch'
import { getSeparateWorkflowInputIssue } from '@/utils/workflowInputs'
import { buildOutputNaming, normalizeStemOrder, parseModelInstruments, sortStemOutputsByOrder } from '@/utils/stemOrder'
import { retainAvailableModelNames } from '@/utils/modelSource'
import { SEPARATE_MODEL_PAGE_SIZES } from '@/utils/pagination'
import { audioTrackLanguageLabel } from '@/utils/audioTracks'
import { useSeparationRail } from '@/composables/useSeparationRail'
import SeparationInputList from '@/components/SeparationInputList.vue'
import SeparationQueuePopover from '@/components/SeparationQueuePopover.vue'
import ModelCategorySelect from '@/components/ModelCategorySelect.vue'
import ModelPreparationPanel from '@/components/ModelPreparationPanel.vue'
import TaskRecoveryActions from '@/components/TaskRecoveryActions.vue'
import { failedTasksToRetry } from '@/features/tasks/recovery'
import TaskLogConsole from '@/components/TaskLogConsole.vue'
import InferenceParameterLesson from '@/components/InferenceParameterLesson.vue'
import { parameterHelpTopics } from '@/features/inference/parameterHelp'
import ParameterFieldGuide from '@/components/ParameterFieldGuide.vue'
import { isTutorialFrame } from '@/features/onboarding/demoContext'
import { useBeginnerGuideStore } from '@/stores/beginnerGuide'
import { visibleParameterGuides } from '@/features/onboarding/parameters'
import InferenceParameterFields from '@/components/InferenceParameterFields.vue'
import InferenceSettingsCard from '@/components/InferenceSettingsCard.vue'
import { findWorkflowModel, workflowParameterTargets } from '@/workflows/inferencePolicy'
import WorkflowDescriptionDialog from '@/components/workflow/WorkflowDescriptionDialog.vue'
import WorkflowDescriptionEditor from '@/components/workflow/WorkflowDescriptionEditor.vue'
import { legacyWorkflowDescription, resolveWorkflowDescription } from '@/workflows/metadata'
import { resolveParameters, type CustomParameterIntent, type ParameterMode, type ResolvedInferenceSnapshot } from '@/features/inference/parameters'
import { INFERENCE_PRESETS, matchingInferencePreset, supportsInferencePresets, type InferencePreset } from '@/features/inference/presets'

const studioLog = createLogger('ui.views.SeparateView')

const { t, locale } = useI18n()
const vNumberA11y = useNumberInputAccessibility()
const message = useMessage()
const dialog = useDialog()
const router = useRouter()
const route = useRoute()
const task = useTaskStore()
const model = useModelStore()
const workflow = useWorkflowStore()
const workflowNodes = useWorkflowNodeStore()
void workflowNodes.load().catch(() => undefined)
const settings = useSettingsStore()
const app = useAppStore()
const beginnerGuide = useBeginnerGuideStore()
const { railRef, outputRef, railStyle, dividerEvents, outputHeight, minOutputHeight, maxOutputHeight } = useSeparationRail()

const {
  inputFiles,
  scanningInput,
  submittingJob,
  usesInputTracks,
  hasVideoInput,
  audioTrackSelectionSupported,
  audioTrackLanguages,
  separateRunMode: runMode,
  ensembleEnabled,
  ensembleModels,
  ensembleStem,
  ensembleModelStems,
  ensembleType,
  ensembleWeights,
  separateTemporaryOutputDir: temporaryOutputDir,
  separateOutputDir: normalizedOutputDir,
  separateOutputLayout: outputLayout,
  separateOutputNamingTemplate: outputNamingTemplate,
  separateCustomStemOrder: customStemOrder,
  selectedStems,
  selectedStemsCleared: persistedOutputStemSelectionCleared,
  modelListViewMode,
  modelListSortMode,
  modelListPageSize: modelPageSize,
} = storeToRefs(task)
const { selectedModel, downloadedModels, models: modelEntries, isLoading, modelsLoaded, detailLoading, modelPreferences, error: modelError } = storeToRefs(model)
const { workflows, selectedWorkflow, selectedWorkflowId } = storeToRefs(workflow)

const isDragging = ref(false)
const showSettingsDrawer = ref(false)
const parameterDraftMode = ref<ParameterMode>('model')
const parameterDraftIntent = ref<CustomParameterIntent>({})
const parameterDraftTta = ref<boolean>()
const applyingParameters = ref(false)
const parameterMetadataError = ref('')
const parameterMetadataLoading = ref(false)
const audioDraft = ref({ wavBitDepth: settings.wavBitDepth, flacBitDepth: settings.flacBitDepth, mp3BitRate: settings.mp3BitRate, m4aBitRate: settings.m4aBitRate, m4aCodec: settings.m4aCodec })
const parameterDraftResolution = computed(() => resolveParameters(parameterReferenceModel.value?.inferenceParamMeta?.resolution, model.getModelInferenceOverrides(parameterReferenceModel.value?.name || ''), parameterDraftMode.value, parameterDraftIntent.value))
const showParameterPresets = computed(() => parameterDraftMode.value === 'custom'
  && supportsInferencePresets(settingsParameterModel.value?.inferenceParamMeta?.resolution))
const parameterPresetsDisabled = computed(() => applyingParameters.value || parameterMetadataLoading.value || Boolean(parameterMetadataError.value))
const selectedParameterPreset = computed(() => matchingInferencePreset(parameterDraftIntent.value))
function applyParameterPreset(preset: InferencePreset) {
  if (!showParameterPresets.value || parameterPresetsDisabled.value) return
  parameterDraftIntent.value = { ...parameterDraftIntent.value,
    chunkMilliseconds: preset.chunkMilliseconds, overlapBasisPoints: preset.overlapBasisPoints }
}
const canResetParameterDraft = computed(() => parameterDraftMode.value !== 'model' || Object.keys(parameterDraftIntent.value).length > 0 || parameterDraftTta.value !== undefined)
const pendingLegacy = computed(() => runMode.value === 'model' && task.pendingLegacyParameters(parameterReferenceModel.value?.name || ''))
const legacyPreview = computed(() => task.previewLegacyParameters(parameterReferenceModel.value?.name || ''))
const legacyComparison = computed(() => {
  const preview = legacyPreview.value
  if (!preview) return []
  const keys = new Set(Object.keys(preview.archived))
  for (const key of Object.keys(preview.imported.parameters)) {
    if (preview.current.parameters[key] !== preview.imported.parameters[key]) keys.add(key)
  }
  return [...keys].map(key => ({ key, old: preview.archived[key as keyof typeof preview.archived], current: preview.current.parameters[key], after: preview.imported.parameters[key] }))
})
function legacyValue(value: unknown) {
  if (value === undefined) return '—'
  if (typeof value === 'boolean') return t(value ? 'parameterEditor.modelLibrary.on' : 'parameterEditor.modelLibrary.off')
  return String(value)
}
let parameterMetadataRun = 0
watch(showSettingsDrawer, async show => {
  const run = ++parameterMetadataRun
  if (!show) return
  parameterDraftMode.value = task.parameterMode
  parameterDraftIntent.value = JSON.parse(JSON.stringify(task.customParameterIntent))
  parameterDraftTta.value = task.ttaOverride
  audioDraft.value = { wavBitDepth: settings.wavBitDepth, flacBitDepth: settings.flacBitDepth, mp3BitRate: settings.mp3BitRate, m4aBitRate: settings.m4aBitRate, m4aCodec: settings.m4aCodec }
  parameterMetadataError.value = ''
  parameterMetadataLoading.value = false
  if (runMode.value !== 'model') return
  parameterMetadataLoading.value = true
  try {
    const names = ensembleEnabled.value ? [...ensembleModels.value] : [selectedModelName.value]
    for (let index = 0; index < names.length; index += 4) await Promise.all(names.slice(index, index + 4).filter(Boolean).map(name => model.ensureModelMetadata(name, true)))
  } catch (error) { if (run === parameterMetadataRun) parameterMetadataError.value = error instanceof Error ? error.message : String(error) }
  finally { if (run === parameterMetadataRun) parameterMetadataLoading.value = false }
})

function resetParameterDraft() {
  parameterDraftMode.value = 'model'
  parameterDraftIntent.value = {}
  parameterDraftTta.value = undefined
}

async function applyParameters() {
  applyingParameters.value = true
  try {
    if (runMode.value === 'model') {
      const names = ensembleEnabled.value ? ensembleModels.value : [selectedModelName.value]
      for (const name of names) {
        if (task.pendingLegacyParameters(name)) throw new Error(t('parameterEditor.migrationRequired'))
        const entry = model.selectedInfo?.name === name ? model.selectedInfo : model.models.find(item => item.name === name)
        const result = resolveParameters(entry?.inferenceParamMeta?.resolution, model.getModelInferenceOverrides(name), parameterDraftMode.value, parameterDraftIntent.value)
        if (result.issues.length) throw new Error(`${name}: ${t(`parameterEditor.error.${result.issues[0]!.code}`, { field: result.issues[0]!.key })}`)
      }
    }
    await task.applyParameterSettings(parameterDraftMode.value, parameterDraftIntent.value, parameterDraftTta.value)
    Object.assign(settings, audioDraft.value)
    showSettingsDrawer.value = false
  } catch (error) { message.error(error instanceof Error ? error.message : String(error)) }
  finally { applyingParameters.value = false }
}

async function resolveLegacy(choice: 'keep' | 'import') {
  const name = parameterReferenceModel.value?.name
  if (!name) return
  applyingParameters.value = true
  try { await task.resolveLegacyParameters(name, choice) }
  catch (error) { message.error(error instanceof Error ? error.message : String(error)) }
  finally { applyingParameters.value = false }
}

async function editModelParameters() {
  const name = parameterReferenceModel.value?.name
  if (!name) return
  const navigate = async () => {
    showSettingsDrawer.value = false
    await router.push({ path: '/models', query: { parameters: name } })
  }
  const changed = parameterDraftMode.value !== task.parameterMode || parameterDraftTta.value !== task.ttaOverride
    || JSON.stringify(parameterDraftIntent.value) !== JSON.stringify(task.customParameterIntent)
    || Object.entries(audioDraft.value).some(([key, value]) => value !== settings[key as keyof typeof audioDraft.value])
  if (changed) {
    dialog.warning({
      title: t('parameterEditor.unsavedTitle'), content: t('parameterEditor.leaveDraftHint'),
      positiveText: t('parameterEditor.discardAndEdit'), negativeText: t('common.cancel'),
      onPositiveClick: navigate,
    })
    return
  }
  await navigate()
}
const parameterHelpPage = ref<number | null>(null)
const expandedInferenceSections = ref<string[]>([])
const settingsCardRef = ref<{ $el: HTMLElement } | null>(null)
const settingsCanScroll = ref(false)
let settingsScrollElement: HTMLElement | null = null
let settingsResizeObserver: ResizeObserver | undefined
function updateSettingsScroll() {
  const element = settingsScrollElement
  settingsCanScroll.value = !!element && element.scrollHeight - element.clientHeight - element.scrollTop > 2
}
function disconnectSettingsScroll() {
  settingsScrollElement?.removeEventListener('scroll', updateSettingsScroll)
  settingsResizeObserver?.disconnect()
  settingsResizeObserver = undefined
  settingsScrollElement = null
  settingsCanScroll.value = false
}
watch(settingsCardRef, card => {
  disconnectSettingsScroll()
  const element = card?.$el.querySelector<HTMLElement>('.n-card__content, .n-card-content')
  if (!element) return
  settingsScrollElement = element
  element.addEventListener('scroll', updateSettingsScroll, { passive: true })
  settingsResizeObserver = new ResizeObserver(updateSettingsScroll)
  settingsResizeObserver.observe(element)
  const content = element.querySelector('.settings-drawer__content')
  if (content) settingsResizeObserver.observe(content)
  updateSettingsScroll()
}, { flush: 'post' })
onBeforeUnmount(disconnectSettingsScroll)
function handleSettingsAfterEnter() {
  settingsCardRef.value?.$el.querySelector<HTMLInputElement>('input[name="inference-parameter-source"]:checked')?.focus({ preventScroll: true })
  void locateGuidedParameter()
}
const fieldGuideRef = ref<{ syncPosition: () => void } | null>(null)
const guideTarget = ref<HTMLElement | null>(null)
let guideOpenedSettings = false
const helpTopics = computed(() => parameterHelpTopics(parameterReferenceModel.value?.modelType))
const guidedParameter = computed(() => beginnerGuide.parameterStep && (!beginnerGuide.demoActive || isTutorialFrame()) ? beginnerGuide.currentParameter : undefined)
const guideRequiresAdvanced = computed(() => guidedParameter.value?.group === 'inference')
watch(showSettingsDrawer, () => { parameterHelpPage.value = null })
const showEnsembleModal = ref(false)
const showNamingModal = ref(false)
const showLogModal = ref(false)
// Reviewing a blend must include selections outside the current search and page.
const catalogFilters = ref({ search: '', category: '', page: 1 })
const reviewFilters = ref<typeof catalogFilters.value | null>(null)
const modelFilters = computed(() => reviewFilters.value ?? catalogFilters.value)
const pageRef = ref<HTMLElement | null>(null)
const modelListRef = ref<HTMLElement | null>(null)
const modelPaneHeading = ref<HTMLElement | null>(null)
const modelSearchInput = ref<{ focus: () => void } | null>(null)
const focusedModelName = ref('')
const keyboardModelHint = ref('')
const workflowSearch = ref('')
const contextMenuX = ref(0)
const contextMenuY = ref(0)
const contextMenuVisible = ref(false)
const contextMenuKind = ref<'model' | 'workflow' | null>(null)
const contextModel = ref<ModelEntry | null>(null)
const contextWorkflow = ref<WorkflowEntry | null>(null)
const showModelNoteEditor = ref(false)
const noteEditorModel = ref<ModelEntry | null>(null)
const noteDraft = ref('')
const showWorkflowMetaEditor = ref(false)
const showQueuePopover = ref(false)
const removingRunRecords = ref(false)
const workflowMetaEditor = ref<WorkflowEntry | null>(null)
const workflowMetaCurrent = computed(() => workflows.value.find(item => item.id === workflowMetaEditor.value?.id))
const workflowNameDraft = ref('')
const workflowMetaSaving = ref(false)
const workflowDescriptionOpen = ref(false)
const workflowDescriptionId = ref('')
const workflowDescriptionEditor = ref<InstanceType<typeof WorkflowDescriptionEditor> | null>(null)
const workflowMetaClosing = ref(false)
let workflowDescriptionFocusRequested = false
let pendingWorkflowDescriptionEdit = ''
let pendingWorkflowNameSave: Promise<boolean> | null = null
if (route.query.mode === 'workflow' && !submittingJob.value) runMode.value = 'workflow'
const focusedSeparationJobId = ref<string | null>(null)
const composingNewJob = ref(false)
const cancellingTaskId = ref<string | null>(null)
const cancellingQueueJobId = ref<string | null>(null)
const audioElements = new Map<string, HTMLAudioElement>()
const audioAccessOrder: string[] = []
const playingOutputPath = ref('')
let previewPlayGeneration = 0
const outputPlayback = ref<Record<string, { currentTime: number; duration: number }>>({})
const inputList = ref<InstanceType<typeof SeparationInputList> | null>(null)
const draggedStemIndex = ref<number | null>(null)
const stemDragPointerId = ref<number | null>(null)
const namingTemplateInputRef = ref<any>(null)
const STEM_ORDER_ROW_HEIGHT = 43
const WINDOWS_RESERVED_FILENAMES = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  ...Array.from({ length: 9 }, (_, index) => `COM${index + 1}`),
  ...Array.from({ length: 9 }, (_, index) => `LPT${index + 1}`),
])
const MAX_FILENAME_PART_BYTES = 200
const PREVIEW_AUDIO_CACHE_LIMIT = 8
const PREVIEW_PAGE_SIZE = 10
const previewPage = ref(1)
let unlistenDragDrop: UnlistenFn | null = null

const formatOptions = [
  { label: 'WAV', value: 'wav' },
  { label: 'FLAC', value: 'flac' },
  { label: 'MP3', value: 'mp3' },
  { label: 'M4A', value: 'm4a' },
]

const wavBitDepthOptions = computed(() => [
  { label: t('audio.pcm16'), value: 'PCM_16' },
  { label: t('audio.pcm24'), value: 'PCM_24' },
  { label: t('audio.float'), value: 'FLOAT' },
])
const flacBitDepthOptions = computed(() => [
  { label: t('audio.pcm16'), value: 'PCM_16' },
  { label: t('audio.pcm24'), value: 'PCM_24' },
])
const bitRateOptions = computed(() => [
  { label: t('audio.bitrate128'), value: '128k' },
  { label: t('audio.bitrate192'), value: '192k' },
  { label: t('audio.bitrate256'), value: '256k' },
  { label: t('audio.bitrate320'), value: '320k' },
  { label: t('audio.bitrate512'), value: '512k' },
])
const mp3BitRateOptions = computed(() => bitRateOptions.value.filter(option => parseInt(option.value, 10) <= 320))
const m4aCodecOptions = computed(() => [
  { label: t('audio.codecAac'), value: 'aac' },
])
const selectedModelName = computed(() => String(selectedModel.value || ''))
const ensembleTypeOptions = [
  'avg_wave', 'median_wave', 'min_wave', 'max_wave',
  'avg_fft', 'median_fft', 'min_fft', 'max_fft',
].map(value => ({ label: value, value }))
const separationMode = computed<'model' | 'ensemble' | 'workflow'>({
  get: () => runMode.value === 'workflow' ? 'workflow' : ensembleEnabled.value ? 'ensemble' : 'model',
  set(mode) {
    if (mode === 'workflow') {
      runMode.value = 'workflow'
      return
    }
    // Set the model variant first so switching from a workflow to an ensemble
    // never briefly enables single-model video probing.
    ensembleEnabled.value = mode === 'ensemble'
    runMode.value = 'model'
  },
})
const modelSortOptions = computed(() => [
  { label: t('separate.modelSortUsage'), value: 'usage' },
  { label: t('separate.modelSortRecent'), value: 'recent' },
  { label: t('separate.modelSortFavorite'), value: 'favorite' },
  { label: t('separate.modelSortNameAsc'), value: 'name-asc' },
  { label: t('separate.modelSortNameDesc'), value: 'name-desc' },
] as Array<{ label: string; value: ModelListSortMode }>)
const saveAsFolder = computed({
  get: () => outputLayout.value === 'folders',
  set: (value: boolean) => {
    outputLayout.value = value ? 'folders' : 'flat'
  },
})
const effectiveOutputLayout = computed<OutputLayout>(() => outputLayout.value)
function compareModelName(a: string, b: string) {
  return a.localeCompare(b, locale.value === 'zh-CN' ? 'zh-CN' : 'en')
}

const listedDownloadedModels = computed(() => {
  return [...downloadedModels.value].sort((a, b) => {
    const prefA = modelPreferences.value[a.name] || {}
    const prefB = modelPreferences.value[b.name] || {}
    const favoriteDelta = Number(Boolean(prefB.favorite)) - Number(Boolean(prefA.favorite))
    const useDelta = Number(prefB.useCount || 0) - Number(prefA.useCount || 0)
    const recentDelta = Number(prefB.lastUsedAt || 0) - Number(prefA.lastUsedAt || 0)
    if (modelListSortMode.value === 'favorite') return favoriteDelta || recentDelta || compareModelName(a.name, b.name)
    if (modelListSortMode.value === 'recent') return recentDelta || useDelta || favoriteDelta || compareModelName(a.name, b.name)
    if (modelListSortMode.value === 'name-desc') return compareModelName(b.name, a.name)
    if (modelListSortMode.value === 'name-asc') return compareModelName(a.name, b.name)
    return useDelta || recentDelta || favoriteDelta || compareModelDefaultOrder(a, b, compareModelName)
  })
})
const selectedModelListItem = computed(() => listedDownloadedModels.value.find(item => item.name === selectedModelName.value) || null)
const modelDownloaded = computed(() => Boolean(selectedModelListItem.value))
const modelPanelHasModels = computed(() => downloadedModels.value.length > 0)
const modelPanelLoading = computed(() => !modelPanelHasModels.value && !modelsLoaded.value && (isLoading.value || app.envLoading) && !modelError.value)
const currentModelInfo = computed(() => {
  if (model.selectedInfo?.name === selectedModelName.value) return model.selectedInfo
  return selectedModelListItem.value
})
const currentModelDefaults = computed(() => currentModelInfo.value?.defaultInferenceParams || {})
const currentModelDefaultsResolved = computed(() => Boolean(currentModelInfo.value?.defaultInferenceParamsResolved))
const currentModelType = computed(() => String(currentModelInfo.value?.modelType || '').trim().toLowerCase())
const shouldPrefetchAdvancedParams = computed(() => (
  Boolean(currentModelInfo.value?.downloaded)
  && (!currentModelDefaultsResolved.value || !String(currentModelInfo.value?.configInstruments || '').trim())
))
const advancedParamsLoading = computed(() => shouldPrefetchAdvancedParams.value && detailLoading.value)

watch(() => beginnerGuide.parameterStep, active => {
  if (beginnerGuide.demoActive && !isTutorialFrame()) return
  if (active && runMode.value === 'model' && !ensembleEnabled.value) {
    guideOpenedSettings = true
    showSettingsDrawer.value = true
    parameterHelpPage.value = null
    expandedInferenceSections.value = ['inference']
  } else if (guideOpenedSettings) {
    guideOpenedSettings = false
    showSettingsDrawer.value = false
  }
}, { immediate: true })
watch(showSettingsDrawer, show => {
  if (!show && guideOpenedSettings && beginnerGuide.parameterStep) beginnerGuide.pause()
})
watch(expandedInferenceSections, names => {
  if (guideRequiresAdvanced.value && showSettingsDrawer.value && parameterHelpPage.value === null && !names.includes('inference')) beginnerGuide.pause()
})

async function locateGuidedParameter() {
  await nextTick()
  if (!beginnerGuide.parameterStep || !showSettingsDrawer.value || parameterHelpPage.value !== null) return
  if (isTutorialFrame() && guideRequiresAdvanced.value
      && guidedParameter.value?.id !== 'parameterSource' && parameterDraftMode.value !== 'custom') {
    parameterDraftMode.value = 'custom'
    await nextTick()
  }
  if (guideRequiresAdvanced.value && !expandedInferenceSections.value.includes('inference')) {
    expandedInferenceSections.value = ['inference']
    await nextTick()
  }
  const field = settingsCardRef.value?.$el.querySelector<HTMLElement>(`[data-parameter-guide="${guidedParameter.value?.id}"]`)
  guideTarget.value = field || null
  field?.scrollIntoView({ block: 'nearest', behavior: 'instant' })
  const input = field?.querySelector<HTMLInputElement>('input')
  if (input && !input.readOnly) input.focus({ preventScroll: true })
  fieldGuideRef.value?.syncPosition()
}
watch([guidedParameter, parameterHelpPage, expandedInferenceSections], () => {
  void locateGuidedParameter()
}, { flush: 'post' })

function openParameterHelp() {
  if (beginnerGuide.parameterStep) return
  parameterHelpPage.value = 0
}

const availableStemNames = computed(() => parseModelInstruments(currentModelInfo.value?.configInstruments))
const ensembleModelEntries = computed(() => ensembleModels.value
  .map(name => listedDownloadedModels.value.find(item => item.name === name))
  .filter((item): item is (typeof listedDownloadedModels.value)[number] => Boolean(item)))
const parameterReferenceModel = computed(() => {
  if (!ensembleEnabled.value) return currentModelInfo.value
  const entries = ensembleModelEntries.value
  return entries.find(item => task.pendingLegacyParameters(item.name))
    || entries.find(item => supportsInferencePresets(item.inferenceParamMeta?.resolution))
    || entries.find(item => item.inferenceParamMeta?.resolution) || entries[0] || null
})
// A workflow with several models has no single sample rate or common native defaults.
const workflowParameterModels = computed(() => {
  if (runMode.value !== 'workflow' || !selectedWorkflow.value) return []
  return workflowParameterTargets(selectedWorkflow.value.definition).map(target => {
    const entry = findWorkflowModel(modelEntries.value, target)
    const type = (target.modelType || entry?.modelType || target.kind).toLowerCase()
    return { kind: type === 'vr' ? 'vr' as const : 'mss' as const, entry, target }
  })
})
const workflowFamilies = computed(() => [...new Set(workflowParameterModels.value.map(item => item.kind))])
const workflowReference = computed(() => {
  const models = workflowParameterModels.value
  const first = models[0]?.entry
  if (!first || !selectedWorkflow.value) return
  const { modelDir } = resolveWorkflowRuntimeDefaults(selectedWorkflow.value.definition, {
    device: 'auto', outputFormat: settings.defaultFormat, modelDir: settings.modelDir || null,
  })
  if (modelDir && modelDir !== settings.modelDir) return
  if (models.every(({ entry, target }) => entry?.name === first.name && !target.modelPath && !target.modelDir)) return first
})
const settingsParameterModel = computed(() => runMode.value === 'workflow' ? workflowReference.value : parameterReferenceModel.value)
const ensembleStemOptionsByModel = computed(() => Object.fromEntries(
  ensembleModelEntries.value.map(item => [
    item.name,
    parseModelInstruments(item.configInstruments).map(stem => ({ label: stem, value: stem })),
  ]),
))
const modelsWithoutStems = computed(() => ensembleEnabled.value
  ? ensembleModels.value.filter(name => !ensembleStemOptionsByModel.value[name]?.length)
  : [])
const ensembleIssue = computed(() => {
  const count = ensembleModels.value.length
  if (!count) return 'separate.ensembleNeedModels'
  if (modelsWithoutStems.value.length) return 'separate.ensembleNoStems'
  if (count === 1) return 'separate.ensemblePickAnother'
  if (!ensembleStem.value.trim()) return 'separate.ensembleNeedName'
  for (const name of ensembleModels.value) {
    const stem = ensembleModelStems.value[name]?.trim().toLowerCase()
    if (!ensembleStemOptionsByModel.value[name].some(option => option.value.toLowerCase() === stem)) {
      return 'separate.ensembleNeedStems'
    }
  }
  return null
})
const ensembleReady = computed(() => ensembleEnabled.value && !ensembleIssue.value)
const outputStemSelectionCleared = ref(false)
const selectedStemSummary = computed(() => {
  if (outputStemSelectionCleared.value) return t('separate.noStemsSelected')
  if (!selectedStems.value.length) return t('separate.allStems')
  return selectedStems.value.join(', ')
})
const checkedOutputStems = computed<string[]>({
  get() {
    if (outputStemSelectionCleared.value) return []
    if (!selectedStems.value.length) return [...availableStemNames.value]
    return selectedStems.value
  },
  set(value) {
    const allowed = new Set(availableStemNames.value)
    const next = value.filter(stem => allowed.has(stem))
    const cleared = next.length === 0
    outputStemSelectionCleared.value = cleared
    persistedOutputStemSelectionCleared.value = cleared
    selectedStems.value = next.length === availableStemNames.value.length ? [] : next
  },
})
const selectedOutputStemCount = computed(() => checkedOutputStems.value.length)
const hasOutputStemSelection = computed(() => (
  !availableStemNames.value.length || selectedOutputStemCount.value > 0
))
function selectAllOutputStems() {
  outputStemSelectionCleared.value = false
  persistedOutputStemSelectionCleared.value = false
  selectedStems.value = []
}
function clearOutputStems() {
  outputStemSelectionCleared.value = true
  persistedOutputStemSelectionCleared.value = true
  selectedStems.value = []
}
const selectedStemDetail = computed(() => {
  if (selectedStems.value.length > 6) {
    return t('separate.selectedStemCount', {
      count: selectedOutputStemCount.value,
      total: availableStemNames.value.length,
    })
  }
  return selectedStemSummary.value
})

const namingTokens = computed(() => [
  { value: '%index%', label: t('separate.namingTokenIndex') },
  { value: '%input_number%', label: t('separate.namingTokenInputNumber') },
  { value: '%filename%', label: t('separate.namingTokenFilename') },
  { value: '%stem%', label: t('separate.namingTokenStem') },
  { value: '%model%', label: t('separate.namingTokenModel') },
  { value: '%yyyyMMdd%', label: t('separate.namingTokenDate') },
  { value: '%hhmmss%', label: t('separate.namingTokenTime') },
  { value: '%ddmmss%', label: t('separate.namingTokenLegacyTime') },
])

const orderedOutputStems = computed(() => runMode.value === 'model' && ensembleEnabled.value
  ? [ensembleStem.value.trim()].filter(Boolean)
  : normalizeStemOrder(customStemOrder.value, checkedOutputStems.value))
const outputNamingConfig = computed(() => buildOutputNaming(outputNamingTemplate.value, orderedOutputStems.value))
const outputNamingSummary = computed(() => outputNamingConfig.value.enabled
  ? outputNamingConfig.value.template
  : t('separate.namingDefaultSummary'))
const usesIndexToken = computed(() => outputNamingTemplate.value.includes('%index%'))
function workflowStructureError(definition: Record<string, unknown>): string {
  const issue = getWorkflowDefinitionIssue(definition, workflowNodes.saveNodeTypes)
  if (issue === 'steps-required') return t('workflows.stepsRequired')
  if (issue === 'no-save-outputs') {
    if (workflowNodes.loading) return t('common.loading')
    if (workflowNodes.error) return t('workflows.nodeMetadataUnavailable', { error: workflowNodes.error })
    return t('workflows.workflowNoSaveOutputs')
  }
  if (issue === 'invalid-definition') return t('workflows.workflowFormatInvalid')
  if (issue === 'invalid-format') return t('workflows.workflowFormatInvalid')
  return ''
}

// Validate each graph once. An input restriction can be handled in Workflows,
// while an invalid definition must remain unavailable.
const workflowIssueMap = computed(() => {
  const issues = new Map<string, { message: string; workbenchHint?: string }>()
  for (const item of workflows.value) {
    const message = workflowStructureError(item.definition)
    if (message) {
      issues.set(item.id, { message })
      continue
    }
    const input = getSeparateWorkflowInputIssue(item.definition)
    if (!input) continue
    const multiple = input.code === 'multiple-inputs'
    issues.set(item.id, {
      message: t(multiple ? 'separate.workflowMultipleInputs' : 'separate.workflowNoInput', { count: input.count }),
      workbenchHint: t(multiple ? 'separate.workflowMultipleInputsSummary' : 'separate.workflowNoInputSummary', { count: input.count }),
    })
  }
  return issues
})

function workflowIssue(item: WorkflowEntry): string {
  return workflowIssueMap.value.get(item.id)?.message || ''
}

const contextMenuOptions = computed<DropdownOption[]>(() => {
  if (contextMenuKind.value === 'model' && contextModel.value) {
    return [{ key: 'edit-model-note', label: t('models.editNote') }]
  }
  if (contextMenuKind.value === 'workflow' && contextWorkflow.value) {
    return [
      { key: 'view-workflow-description', label: t('workflows.viewFullDescription') },
      { key: 'edit-workflow-description', label: t('workflows.editDescription') },
      { key: 'edit-workflow-meta', label: t('workflows.editMeta') },
    ]
  }
  return []
})

function requiresWorkbench(item: WorkflowEntry) {
  return Boolean(workflowIssueMap.value.get(item.id)?.workbenchHint)
}

function openWorkflows(item?: WorkflowEntry | null) {
  if (item && selectedWorkflowId.value !== item.id) workflow.selectWorkflow(item.id)
  void router.push('/workflows')
}

function selectRunnableWorkflow(item: WorkflowEntry) {
  if (requiresWorkbench(item)) return openWorkflows(item)
  if (workflowIssue(item)) return
  workflow.selectWorkflow(item.id)
}

function workflowIssueSummary(item: WorkflowEntry): string {
  return workflowIssueMap.value.get(item.id)?.workbenchHint || workflowIssue(item)
}

function openSeparateContextMenu(
  event: MouseEvent,
  kind: 'model' | 'workflow',
  target: ModelEntry | WorkflowEntry,
) {
  contextMenuKind.value = kind
  contextModel.value = kind === 'model' ? target as ModelEntry : null
  contextWorkflow.value = kind === 'workflow' ? target as WorkflowEntry : null
  contextMenuVisible.value = false
  contextMenuX.value = event.clientX
  contextMenuY.value = event.clientY
  window.requestAnimationFrame(() => {
    contextMenuVisible.value = true
  })
}

function closeSeparateContextMenu() {
  contextMenuVisible.value = false
  contextMenuKind.value = null
  contextModel.value = null
  contextWorkflow.value = null
}

function openModelNoteEditor(item: ModelEntry) {
  noteEditorModel.value = item
  noteDraft.value = modelNote(item.name)
  showModelNoteEditor.value = true
}

function closeModelNoteEditor() {
  showModelNoteEditor.value = false
  noteEditorModel.value = null
}

function handleModelNoteEditorUpdate(value: boolean) {
  showModelNoteEditor.value = value
  if (!value) noteEditorModel.value = null
}

function saveModelNote() {
  const item = noteEditorModel.value
  if (!item) return
  model.setModelNote(item.name, noteDraft.value)
  closeModelNoteEditor()
  message.success(t('models.noteSaved'))
}

async function openWorkflowMetaEditor(item: WorkflowEntry, focusDescription = false) {
  if (showWorkflowMetaEditor.value && workflowMetaEditor.value?.id !== item.id) {
    await closeWorkflowMetaEditor()
    if (showWorkflowMetaEditor.value) return
  }
  const alreadyOpen = showWorkflowMetaEditor.value
  workflowMetaEditor.value = item
  workflowNameDraft.value = item.name
  workflowDescriptionFocusRequested = focusDescription
  showWorkflowMetaEditor.value = true
  if (alreadyOpen) await focusWorkflowDescription()
}

async function closeWorkflowMetaEditor(keepDraft = false) {
  if (workflowMetaClosing.value) return
  workflowMetaClosing.value = true
  try {
    if (!keepDraft && workflowDescriptionEditor.value && !await workflowDescriptionEditor.value.flush()) return
    if (!await saveWorkflowMetaName()) return
    showWorkflowMetaEditor.value = false
    workflowMetaEditor.value = null
  } finally { workflowMetaClosing.value = false }
}

function handleWorkflowMetaEditorUpdate(value: boolean) {
  if (!value) void closeWorkflowMetaEditor()
}

async function focusWorkflowDescription() {
  if (!workflowDescriptionFocusRequested) return
  await workflowDescriptionEditor.value?.focus()
  workflowDescriptionFocusRequested = false
}

async function saveWorkflowMeta() {
  const id = workflowMetaCurrent.value?.id
  if (workflowDescriptionEditor.value && !await workflowDescriptionEditor.value.flush()) return false
  if (workflowMetaCurrent.value?.id !== id) return true
  return saveWorkflowMetaName()
}

function saveWorkflowMetaName(): Promise<boolean> {
  if (pendingWorkflowNameSave) return pendingWorkflowNameSave
  pendingWorkflowNameSave = persistWorkflowMetaName().finally(() => { pendingWorkflowNameSave = null })
  return pendingWorkflowNameSave
}

async function persistWorkflowMetaName() {
  const current = workflowMetaCurrent.value
  if (!current) return true
  const trimmedName = workflowNameDraft.value.trim()
  if (!trimmedName) {
    message.error(t('workflows.nameRequired'))
    return false
  }
  if (trimmedName === current.name) return true

  const selectedIdBeforeSave = selectedWorkflowId.value
  workflowMetaSaving.value = true
  try {
    await workflow.saveWorkflow({
      id: current.id,
      name: trimmedName,
      definition: current.definition,
      format: current.format,
      formatVersion: current.formatVersion,
      expectedUpdatedAt: current.updatedAt,
    })
    // Saving a non-selected workflow should not change the workflow used by the current run.
    if (selectedWorkflowId.value === current.id && selectedIdBeforeSave !== current.id) {
      workflow.selectWorkflow(selectedIdBeforeSave)
    }
    return true
  } catch (error) {
    message.error(error instanceof Error ? error.message : String(error))
    return false
  } finally {
    workflowMetaSaving.value = false
  }
}

function handleSeparateContextMenuSelect(key: string | number) {
  const item = contextMenuKind.value === 'model' ? contextModel.value : contextWorkflow.value
  closeSeparateContextMenu()
  if (!item) return
  if (key === 'edit-model-note' && 'name' in item) {
    openModelNoteEditor(item as ModelEntry)
    return
  }
  if (key === 'edit-workflow-meta' && 'id' in item) {
    openWorkflowMetaEditor(item as WorkflowEntry)
  }
  if ((key === 'view-workflow-description' || key === 'edit-workflow-description') && 'id' in item) {
    openWorkflowDescription(item as WorkflowEntry, key === 'edit-workflow-description')
  }
}

function openWorkflowDescription(item: WorkflowEntry, editing = false) {
  if (editing) {
    if (workflowDescriptionOpen.value) {
      pendingWorkflowDescriptionEdit = item.id
      workflowDescriptionOpen.value = false
    } else void openWorkflowMetaEditor(item, true)
    return
  }
  workflowDescriptionId.value = item.id
  workflowDescriptionOpen.value = true
}

function editWorkflowDescriptionFromReader() {
  const current = workflows.value.find(item => item.id === workflowDescriptionId.value)
  if (current) openWorkflowDescription(current, true)
}

function afterWorkflowDescriptionReaderLeave() {
  const current = workflows.value.find(item => item.id === pendingWorkflowDescriptionEdit)
  pendingWorkflowDescriptionEdit = ''
  if (current) void openWorkflowMetaEditor(current, true)
}

function workflowValidationError() {
  if (runMode.value !== 'workflow' || !selectedWorkflow.value) return ''
  return workflowIssue(selectedWorkflow.value)
}
const modelCategoryOptions = computed(() => buildModelCategoryOptionsFromModels(downloadedModels.value, locale.value, t('common.all')))
const cardNames = computed(() => buildModelCardNames(downloadedModels.value))
const selectedModelNames = computed(() => new Set(ensembleEnabled.value ? ensembleModels.value : [selectedModelName.value]))
watch([separationMode, () => ensembleModels.value.length], ([mode, count]) => {
  if (mode !== 'ensemble' || !count) reviewFilters.value = null
})
watch([modelCategoryOptions, isLoading, modelFilters], () => {
  if (!isLoading.value && !hasModelCategoryOption(modelCategoryOptions.value, modelFilters.value.category)) modelFilters.value.category = ''
}, { immediate: true })
const filteredDownloadedModels = computed(() => {
  const query = modelFilters.value.search.trim().toLowerCase()
  return listedDownloadedModels.value.filter((item) => {
    if (reviewFilters.value && !selectedModelNames.value.has(item.name)) return false
    // Notes are searchable here too: picking a model to run is exactly when "the one that was
    // good for vocals" is how someone remembers it.
    const matchesQuery = matchesModelQuery(item, query, modelNote(item.name))
      || modelTargetSummary(item).toLowerCase().includes(query)
    const matchesCategory = matchesModelCategory(item, modelFilters.value.category)
    return matchesQuery && matchesCategory
  })
})
const pagedDownloadedModels = computed(() => {
  const start = (modelFilters.value.page - 1) * modelPageSize.value
  return filteredDownloadedModels.value.slice(start, start + modelPageSize.value)
})
const selectedModelHidden = computed(() => separationMode.value === 'model' && !!selectedModelListItem.value
  && !pagedDownloadedModels.value.some(item => item.name === selectedModelName.value))

function locateModel(name: string) {
  const selected = (item: ModelEntry) => item.name === name
  let position = filteredDownloadedModels.value.findIndex(selected)
  if (position < 0) {
    modelFilters.value.search = ''
    modelFilters.value.category = ''
    position = filteredDownloadedModels.value.findIndex(selected)
  }
  if (position < 0) return
  modelFilters.value.page = Math.floor(position / modelPageSize.value) + 1
  focusModelOption(position % modelPageSize.value)
}

const modelPageSizeOptions = [...SEPARATE_MODEL_PAGE_SIZES]
const modelTabStop = computed(() => {
  const names = pagedDownloadedModels.value.map(item => item.name)
  return names.includes(focusedModelName.value) ? focusedModelName.value
    : names.find(name => selectedModelNames.value.has(name)) ?? names[0]
})
function focusModelOption(index: number) {
  const item = pagedDownloadedModels.value[index]
  if (!item) return
  focusedModelName.value = item.name
  void nextTick(() => modelListRef.value?.querySelectorAll<HTMLButtonElement>('[role="option"]')[index]?.focus())
}
function onModelFocus(event: FocusEvent, name: string) {
  focusedModelName.value = name
  keyboardModelHint.value = (event.currentTarget as HTMLElement).matches(':focus-visible') ? name : ''
}
function onModelOptionKeydown(event: KeyboardEvent, index: number) {
  if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return
  const columns = event.key.startsWith('Arrow') && modelListViewMode.value === 'card' && modelListRef.value
    ? getComputedStyle(modelListRef.value).gridTemplateColumns.split(' ').length : 1
  let next = index
  switch (event.key) {
    case 'Home': next = 0; break
    case 'End': next = pagedDownloadedModels.value.length - 1; break
    case 'ArrowDown': next += columns; break
    case 'ArrowUp': next -= columns; break
    case 'ArrowLeft': if (columns === 1 || index % columns !== 0) next--; break
    case 'ArrowRight': if (columns === 1 || (index + 1) % columns !== 0) next++; break
    default: return
  }
  event.preventDefault()
  event.stopPropagation()
  if (next !== index) focusModelOption(next)
}
watch(pagedDownloadedModels, (items, previous) => {
  if (!modelListRef.value?.contains(document.activeElement) || items.some(item => item.name === focusedModelName.value)) return
  const index = Math.max(0, previous.findIndex(item => item.name === focusedModelName.value))
  if (items.length) focusModelOption(Math.min(index, items.length - 1))
  else void nextTick(() => {
    if (modelSearchInput.value) modelSearchInput.value.focus()
    else modelPaneHeading.value?.focus()
  })
})

const filteredWorkflows = computed(() => {
  const query = workflowSearch.value.trim().toLowerCase()
  return [...workflows.value]
    .filter((item) => {
      if (!query) return true
    return item.name.toLowerCase().includes(query) || resolveWorkflowDescription(item).toLowerCase().includes(query) || legacyWorkflowDescription(item).toLowerCase().includes(query)
    })
    .sort((a, b) => b.updatedAt - a.updatedAt)
})

const outputDirectoryInput = computed({
  get: () => temporaryOutputDir.value || normalizedOutputDir.value,
  set: (value: string | null) => { temporaryOutputDir.value = value || '' },
})
const outputDirectoryPlatform = computed(() => {
  const reported = String(app.envInfo?.platform || '').trim().toLowerCase()
  if (reported === 'win32' || reported === 'windows') return 'windows' as const
  if (reported === 'darwin' || reported === 'macos' || reported === 'mac') return 'macos' as const
  if (reported === 'linux') return 'linux' as const
  const browserPlatform = String(typeof navigator !== 'undefined' ? navigator.platform : '').toLowerCase()
  if (browserPlatform.includes('win')) return 'windows' as const
  if (browserPlatform.includes('mac')) return 'macos' as const
  return 'linux' as const
})
const outputDirectoryError = computed(() => validateOutputDirectory(normalizedOutputDir.value, outputDirectoryPlatform.value))
const outputPreview = computed(() => {
  const windows = outputDirectoryPlatform.value === 'windows'
  const base = normalizedOutputDir.value.replace(windows ? /[\\/]$/ : /[/]$/, '')
  const separator = windows && base.includes('\\') ? '\\' : '/'
  const previewName = outputNamingPreviewFiles.value[0] || t('separate.outputFilePreview')
  if (effectiveOutputLayout.value === 'flat') {
    return `${base}${separator}${previewName}`
  }
  return `${base}${separator}${t('separate.resultFolderPreview')}${separator}${previewName}`
})
const effectiveFormat = computed(() => {
  if (runMode.value === 'workflow' && selectedWorkflow.value) {
    return resolveWorkflowRuntimeDefaults(selectedWorkflow.value.definition, {
      device: 'auto',
      outputFormat: settings.defaultFormat || 'wav',
      modelDir: settings.modelDir || null,
    }).outputFormat
  }
  return String(settings.defaultFormat || 'wav').trim().toLowerCase() || 'wav'
})
// A workflow default only applies to save nodes that inherit it.
const outputFormats = computed(() => runMode.value === 'workflow' && selectedWorkflow.value
  ? workflowOutputFormats(selectedWorkflow.value.definition, effectiveFormat.value, workflowNodes.saveNodeTypes)
  : [effectiveFormat.value])
const formatLabel = computed(() => {
  const formats = outputFormats.value
  if (formats === null) return t('separate.workflowDefinedFormat')
  if (formats.length > 1) return t('separate.multipleOutputFormats')
  return formats[0]?.toUpperCase() || t('common.notSet')
})
const hasM4aOutput = computed(() => outputFormats.value?.includes('m4a') === true)
const outputTarget = computed(() => {
  if (runMode.value === 'workflow') return selectedWorkflow.value?.name
  if (ensembleEnabled.value) return ensembleStem.value.trim()
  const stems = orderedOutputStems.value
  if (stems.length > 2) return t('separate.stemCount', { count: stems.length })
  return stems.map(stemLabel).join(' / ') || t('separate.allStems')
})
const outputNamingPreviewFiles = computed(() => {
  const stems = orderedOutputStems.value.length ? orderedOutputStems.value : ['vocals']
  return stems.slice(0, 8).map((stem, index) => formatOutputNamingPreviewFile(stem, index))
})
const outputNamingPreviewParts = computed(() => {
  const stems = orderedOutputStems.value.length ? orderedOutputStems.value : ['vocals']
  return stems.slice(0, 8).map((stem, index) => ({
    key: `${stem}-${index}`,
    parts: formatOutputNamingPreviewParts(stem, index),
  }))
})
const outputLocation = computed(() => [
  normalizedOutputDir.value,
  t(saveAsFolder.value ? 'separate.foldersSummary' : 'separate.flatSummary'),
].join(' · '))
const outputSummaryPath = computed(() => runMode.value === 'workflow' ? normalizedOutputDir.value : outputPreview.value)
// Keep the label, explanation and click destination in sync as prerequisites change.
const launch = computed(() => {
  if (scanningInput.value) return { action: 'wait', label: t('separate.startTask'), hint: t('separate.inputScanning') }
  if (task.blockingInputPaths.length) return {
    action: 'tracks', label: t('separate.resolveTracks', { count: task.blockingInputPaths.length }), hint: t('separate.checkInputTracks'),
  }
  if (runMode.value === 'workflow') {
    const error = workflowValidationError()
    if (error || workflows.value.every(item => workflowIssueMap.value.has(item.id))) return {
      action: 'workflows', label: t('separate.openWorkflowPage'),
      hint: error || t(workflows.value.length ? 'separate.startHintNoRunnableWorkflow' : 'separate.workflowEmptyTitle'),
    }
    if (!selectedWorkflow.value) return { action: 'target', label: t('separate.chooseWorkflow'), hint: t('separate.startHintNoWorkflow') }
  } else if (!modelPanelHasModels.value) {
    if (modelPanelLoading.value) return { action: 'wait', label: t('separate.startTask'), hint: t('separate.modelPanelLoadingTitle') }
    return { action: 'models', label: t('separate.modelPanelPrimaryAction'), hint: t('separate.modelPanelEmptyTitle') }
  } else if (ensembleEnabled.value && ensembleIssue.value) {
    if (modelsWithoutStems.value.length) return {
      action: 'locate', label: t('separate.locateModel'), hint: t(ensembleIssue.value),
    }
    if (downloadedModels.value.length < 2) return {
      action: 'models', label: t('separate.modelPanelPrimaryAction'), hint: t('separate.ensembleNeedModels'),
    }
    return ensembleModels.value.length < 2
      ? { action: 'target', label: t('separate.runTarget'), hint: t(ensembleIssue.value) }
      : { action: 'configure', label: t('separate.ensembleConfigure'), hint: t(ensembleIssue.value) }
  } else if (!ensembleEnabled.value && !modelDownloaded.value) {
    return { action: 'target', label: t('separate.runTarget'), hint: t('separate.startHintModelMissing') }
  } else if (!ensembleEnabled.value && !hasOutputStemSelection.value) {
    return { action: 'stems', label: t('separate.chooseStems'), hint: t('separate.startHintNoOutputStems') }
  }
  if (outputDirectoryError.value) return { action: 'output', label: t('separate.fixOutputFolder'), hint: outputDirectoryError.value }
  if (!inputFiles.value.length) return { action: 'wait', label: t('separate.startTask'), hint: t('separate.startHintNoInput') }
  return {
    action: 'start', label: t('separate.startTask'),
    hint: [t('separate.folderFiles', { count: inputFiles.value.length }), outputTarget.value, formatLabel.value].join(' · '),
  }
})
const willRetryTracks = computed(() => launch.value.action === 'start' && usesInputTracks.value
  && hasVideoInput.value && Object.keys(task.audioTrackProbeErrors).length > 0)
const launchTone = computed(() => {
  if (launch.value.action === 'tracks' || launch.value.action === 'locate' || willRetryTracks.value) return 'review'
  return launch.value.action === 'start' ? 'ready' : 'idle'
})
const launchIcon = computed(() => {
  switch (launch.value.action) {
    case 'start':
    case 'wait': return PlayOutline
    case 'configure': return SettingsOutline
    case 'locate': return LocateOutline
    case 'tracks': return InformationCircleOutline
    case 'target': return runMode.value === 'workflow' ? GitNetworkOutline : CubeOutline
    case 'stems': return MusicalNotesOutline
    case 'output': return FolderOutline
    default: return OpenOutline
  }
})
function isSeparationJob(job: SeparationJob) {
  return !job.primary.runConfig?.workbench
}
function isNoResultSeparationJob(job: SeparationJob) {
  return isSeparationJob(job) && hasNoSeparationResult(job.tasks)
}
const separationGroups = computed(() => groupSeparationTasks(task.tasks))
const sessionGroups = computed(() => groupSeparationTasks(task.sessionTasks))
const hasNoResultHistory = computed(() => {
  for (const items of separationGroups.value.values()) {
    if (hasNoSeparationResult(items)) return true
  }
  return false
})
const separationSessionJobs = computed(() => task.sessionJobs.filter(isSeparationJob))
const noResultSeparationJobs = computed(() => task.allJobs.filter(isNoResultSeparationJob)
  .sort((left, right) => right.updatedAt - left.updatedAt))
const newestRunningId = computed(() => newestRunningSeparationId(separationGroups.value))
const newestRunningJob = computed(() => task.getJobById(newestRunningId.value))
const backgroundRunningJobs = computed(() => separationSessionJobs.value
  .filter(job => !['queued', 'done', 'failed', 'cancelled'].includes(job.status))
  .sort((left, right) => right.updatedAt - left.updatedAt))
const backgroundQueuedJobs = computed(() => separationSessionJobs.value
  .filter(job => job.status === 'queued')
  .sort((left, right) => left.createdAt - right.createdAt))
const completedSessionJobs = computed(() => separationSessionJobs.value
  .filter(job => job.status === 'done')
  .sort((left, right) => right.updatedAt - left.updatedAt))
const recentFailedJobs = computed(() => separationSessionJobs.value
  .filter(job => job.status === 'failed')
  .sort((left, right) => right.updatedAt - left.updatedAt))
const cancelledSessionJobs = computed(() => separationSessionJobs.value
  .filter(job => job.status === 'cancelled')
  .sort((left, right) => right.updatedAt - left.updatedAt))
const queueJobs = computed(() => [
  ...backgroundRunningJobs.value,
  ...backgroundQueuedJobs.value,
  ...recentFailedJobs.value,
  ...completedSessionJobs.value,
  ...cancelledSessionJobs.value,
])
const currentJob = computed(() => {
  if (composingNewJob.value) return null
  const focused = task.getJobById(focusedSeparationJobId.value)
  return focused && isSeparationJob(focused) ? focused : newestRunningJob.value
})
const currentBatchTasks = computed(() => currentJob.value?.tasks || [])
const currentTask = computed(() => activeSeparationTask(currentBatchTasks.value) || currentBatchTasks.value[0] || null)
const preparingRerun = computed(() => Boolean(currentJob.value && task.preparingRerunJobs.has(currentJob.value.id)))
const completedActionOptions = computed<DropdownOption[]>(() => [
  { key: 'retry', label: t('separate.runAgain'), disabled: preparingRerun.value },
  ...(currentTask.value?.runConfig?.runMode !== 'workflow' ? [{ key: 'current-parameters', label: t('parameterEditor.rerunCurrent'), disabled: preparingRerun.value }] : []),
  ...(currentTask.value?.logs.length ? [{ key: 'logs', label: t('tasks.logs') }] : []),
])
const currentBatchTotal = computed(() => currentBatchTasks.value.length)
const currentBatchDoneCount = computed(() => currentBatchTasks.value.filter(item => item.status === 'done').length)
const currentBatchFailedCount = computed(() => currentBatchTasks.value.filter(item => item.status === 'failed').length)
const failedBatchTasks = computed(() => currentBatchTasks.value.filter(item => item.status === 'failed'))
const retryableBatchTasks = computed(() => failedTasksToRetry(currentBatchTasks.value, task.tasks))
const retryingFailed = ref(false)
const currentBatchCancelledCount = computed(() => currentBatchTasks.value.filter(item => item.status === 'cancelled').length)
const currentBatchFinishedCount = computed(() => currentBatchDoneCount.value + currentBatchFailedCount.value + currentBatchCancelledCount.value)
const currentBatchIsMulti = computed(() => currentBatchTotal.value > 1)
const currentBatchIsQueued = computed(() => currentBatchTasks.value.length > 0 && currentBatchTasks.value.every(item => item.status === 'queued'))
const taskPanelState = computed<'ready' | 'running' | 'done' | 'failed' | 'cancelled'>(() => {
  const status = currentJob.value?.status
  if (!status) return 'ready'
  return ['done', 'failed', 'cancelled'].includes(status)
    ? status as 'done' | 'failed' | 'cancelled'
    : 'running'
})
const isConfigCompact = computed(() => taskPanelState.value !== 'ready')
const isTerminalState = computed(() => ['done', 'failed', 'cancelled'].includes(taskPanelState.value))
const isRunModeLocked = computed(() => submittingJob.value || taskPanelState.value === 'running')
const inputLocked = computed(() => isRunModeLocked.value || scanningInput.value)
watch(inputLocked, locked => { if (locked) isDragging.value = false })
const inputCompactLine = computed(() => {
  if (currentBatchIsMulti.value && currentBatchTotal.value) return t('separate.batchInputCompact', { count: currentBatchTotal.value })
  if (currentTask.value) return getFileName(currentTask.value.input)
  if (!inputFiles.value.length) return t('separate.noInputSelected')
  const first = getFileName(inputFiles.value[0])
  if (inputFiles.value.length === 1) return first
  return t('separate.inputCompactMultiple', { count: inputFiles.value.length, name: first })
})
const modelCompactLine = computed(() => {
  if (currentTask.value?.model) return currentTask.value.model
  if (runMode.value === 'workflow') return selectedWorkflow.value?.name || t('separate.noWorkflowSelected')
  const name = selectedModelName.value || t('separate.noModelSelected')
  const category = currentModelInfo.value ? categoryLabel(currentModelInfo.value) : ''
  return category ? `${name} · ${category}` : name
})
const currentTaskFileName = computed(() => currentTask.value ? getFileName(currentTask.value.input) : '')
const currentTaskOutputPath = computed(() => currentJob.value?.output || currentTask.value?.output || normalizedOutputDir.value)
const currentTaskOutputSummary = computed(() => shortenMiddle(currentTaskOutputPath.value, 72))
const taskClockNow = ref(Date.now())
let taskClockTimer: ReturnType<typeof setInterval> | null = null
const currentTaskDuration = computed(() => currentTask.value ? formatTaskDuration(currentTask.value, taskClockNow.value) : '')
const currentJobDuration = computed(() => currentJob.value ? formatTaskDuration(currentJob.value, taskClockNow.value) : '')
const logProgressPercent = computed(() => {
  const item = currentTask.value
  if (item?.status === 'done') return 100
  return typeof item?.lastProgressPercent === 'number' && Number.isFinite(item.lastProgressPercent)
    ? Math.round(Math.max(0, Math.min(99, item.lastProgressPercent))) : undefined
})
const logProgressIndeterminate = computed(() => Boolean(currentTask.value
  && !['queued', 'done', 'failed', 'cancelled'].includes(currentTask.value.status)
  && logProgressPercent.value === undefined))
const logProgressUpdateLabel = computed(() => {
  const item = currentTask.value
  if (item?.status !== 'separating') return ''
  if (typeof item.lastProgressAt !== 'number') return t('tasks.progressWaitingFirst')
  const seconds = Math.max(0, Math.floor((taskClockNow.value - item.lastProgressAt) / 1000))
  return t('tasks.progressUpdatedAgo', { seconds })
})

function stopTaskClock() {
  if (taskClockTimer === null) return
  clearInterval(taskClockTimer)
  taskClockTimer = null
}

function syncTaskClock(running: boolean) {
  taskClockNow.value = Date.now()
  if (!running) {
    stopTaskClock()
  } else if (taskClockTimer === null) {
    taskClockTimer = setInterval(() => { taskClockNow.value = Date.now() }, 1000)
  }
}

watch(
  () => Boolean(currentTask.value && !['queued', 'done', 'failed', 'cancelled'].includes(currentTask.value.status)),
  syncTaskClock,
  { immediate: true },
)

function configuredStemOrder(item: SeparationTask) {
  if (item.runConfig?.outputNaming?.stemOrder?.length) return item.runConfig.outputNaming.stemOrder
  if (item.runConfig?.runMode === 'workflow') return []
  const modelEntry = modelEntries.value.find(modelItem => modelItem.name === item.model)
  const configured = parseModelInstruments(modelEntry?.configInstruments)
  const selected = item.runConfig?.selectedStems || []
  if (!configured.length) return selected
  if (!selected.length) return configured

  const selectedKeys = new Set(selected.map(stem => stem.toLowerCase()))
  const configuredKeys = new Set(configured.map(stem => stem.toLowerCase()))
  return [
    ...configured.filter(stem => selectedKeys.has(stem.toLowerCase())),
    ...selected.filter(stem => !configuredKeys.has(stem.toLowerCase())),
  ]
}

const previewJobId = computed(() => currentJob.value?.id)
const previewFiles = computed(() => taskPanelState.value === 'done'
  ? currentBatchTasks.value.filter(item => item.status === 'done' && item.outputs.some(output => output.path))
  : [])
const previewTrackCount = computed(() => {
  let total = 0
  for (const file of previewFiles.value) {
    for (const output of file.outputs) if (output.path) total++
  }
  return total
})
watch([previewJobId, () => previewFiles.value.length], ([id, count], [previous]) => {
  const last = Math.max(1, Math.ceil(count / PREVIEW_PAGE_SIZE))
  previewPage.value = id === previous ? Math.min(previewPage.value, last) : 1
})
const playableOutputGroups = computed(() => {
  const start = (previewPage.value - 1) * PREVIEW_PAGE_SIZE
  return previewFiles.value.slice(start, start + PREVIEW_PAGE_SIZE).map(item => ({
    taskId: item.id,
    input: item.input,
    outputs: sortStemOutputsByOrder(
      item.outputs.filter(output => Boolean(output.path)),
      configuredStemOrder(item),
    ),
  }))
})
const playableOutputs = computed(() => playableOutputGroups.value.flatMap(group => group.outputs))
const currentBatchProgress = computed(() => currentJob.value?.progress ?? 0)
const currentBatchActiveIndex = computed(() => {
  if (!currentBatchTotal.value) return 0
  if (taskPanelState.value !== 'running') return currentBatchFinishedCount.value
  return Math.min(currentBatchTotal.value, currentBatchFinishedCount.value + 1)
})
const currentBatchTitle = computed(() => {
  if (currentBatchIsQueued.value) return t('separate.batchQueuedTitle')
  if (!currentBatchIsMulti.value) return t('separate.taskRunningTitle')
  if (taskPanelState.value === 'running') {
    return t('separate.batchRunningTitle', { current: currentBatchActiveIndex.value, total: currentBatchTotal.value })
  }
  if (taskPanelState.value === 'done') return t('separate.batchDoneTitle', { count: currentBatchDoneCount.value })
  return statusLabel(taskPanelState.value)
})
const currentBatchLine = computed(() => {
  if (currentBatchIsQueued.value) return t('separate.batchQueuedHint')
  if (!currentBatchIsMulti.value) return currentTaskFileName.value
  if (taskPanelState.value === 'running' && currentTask.value) {
    return t('separate.batchCurrentInput', { name: getFileName(currentTask.value.input) })
  }
  return [
    t('separate.batchFinishedSummary', { done: currentBatchDoneCount.value, total: currentBatchTotal.value }),
    currentBatchFailedCount.value && t('separate.failedFiles', { count: currentBatchFailedCount.value }),
    currentBatchCancelledCount.value && t('separate.cancelledFiles', { count: currentBatchCancelledCount.value }),
  ].filter(Boolean).join(' · ')
})

function formatPlaybackTime(value: number) {
  if (!Number.isFinite(value) || value <= 0) return '00:00'
  const total = Math.floor(value)
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}

function getOutputPlayback(path: string) {
  return outputPlayback.value[path] || { currentTime: 0, duration: 0 }
}

function setOutputPlayback(path: string, patch: Partial<{ currentTime: number; duration: number }>) {
  const previous = getOutputPlayback(path)
  outputPlayback.value = {
    ...outputPlayback.value,
    [path]: { ...previous, ...patch },
  }
}

function touchPreviewAudio(path: string) {
  const index = audioAccessOrder.indexOf(path)
  if (index >= 0) audioAccessOrder.splice(index, 1)
  audioAccessOrder.push(path)
}

function releasePreviewAudio(path: string) {
  const audio = audioElements.get(path)
  if (audio) {
    audioElements.delete(path)
    audio.pause()
    releasePreviewMediaSource(audio)
    audio.removeAttribute('src')
    audio.load()
  }
  const accessIndex = audioAccessOrder.indexOf(path)
  if (accessIndex >= 0) audioAccessOrder.splice(accessIndex, 1)
  if (playingOutputPath.value === path) playingOutputPath.value = ''
  if (outputPlayback.value[path]) {
    const { [path]: _, ...rest } = outputPlayback.value
    outputPlayback.value = rest
  }
}

function trimPreviewAudioCache(protectedPath = '') {
  while (audioElements.size > PREVIEW_AUDIO_CACHE_LIMIT) {
    const candidate = audioAccessOrder.find(path => path !== protectedPath && path !== playingOutputPath.value)
      || audioAccessOrder[0]
    if (!candidate) return
    releasePreviewAudio(candidate)
  }
}

function getAudio(path: string) {
  const cached = audioElements.get(path)
  if (cached) {
    touchPreviewAudio(path)
    return cached
  }

  const audio = new Audio()
  audio.preload = 'metadata'
  if (!needsBlobMediaSource()) {
    audio.src = convertFileSrc(path)
    audio.load()
  }
  audio.addEventListener('loadedmetadata', () => {
    if (audioElements.get(path) !== audio) return
    setOutputPlayback(path, { duration: audio.duration || 0 })
  })
  audio.addEventListener('timeupdate', () => {
    if (audioElements.get(path) !== audio) return
    setOutputPlayback(path, { currentTime: audio.currentTime || 0, duration: audio.duration || 0 })
  })
  audio.addEventListener('ended', () => {
    if (audioElements.get(path) !== audio) return
    if (playingOutputPath.value === path) playingOutputPath.value = ''
    setOutputPlayback(path, { currentTime: 0, duration: audio.duration || 0 })
  })
  audio.addEventListener('error', () => {
    if (audioElements.get(path) !== audio) return
    if (playingOutputPath.value === path) playingOutputPath.value = ''
  })
  audioElements.set(path, audio)
  touchPreviewAudio(path)
  trimPreviewAudioCache(path)
  return audio
}

function syncOutputPreviewAudio(outputs: StemOutput[]) {
  const activePaths = new Set(outputs.map(output => output.path).filter(Boolean))
  for (const path of [...audioElements.keys()]) {
    if (!activePaths.has(path)) releasePreviewAudio(path)
  }
  outputs.slice(0, PREVIEW_AUDIO_CACHE_LIMIT).forEach((output) => {
    if (output.path) getAudio(output.path)
  })
}

watch(previewJobId, stopAllPreviewAudio)
watch(playableOutputs, syncOutputPreviewAudio, { immediate: true })

async function toggleOutputPlayback(output: StemOutput) {
  const path = output.path
  if (!path) return
  const audio = getAudio(path)
  const generation = ++previewPlayGeneration
  const isCurrent = () => generation === previewPlayGeneration && audioElements.get(path) === audio
  if (playingOutputPath.value === path && !audio.paused) {
    audio.pause()
    playingOutputPath.value = ''
    return
  }

  audioElements.forEach((item, itemPath) => {
    if (itemPath !== path) {
      item.pause()
      if (!item.src) releasePreviewMediaSource(item)
    }
  })
  playingOutputPath.value = ''
  try {
    if (!await loadPreviewMediaSource(audio, path) || !isCurrent()) return
    await audio.play()
    if (isCurrent()) playingOutputPath.value = path
  } catch (error) {
    if (isCurrent()) message.error(error instanceof Error ? error.message : t('separate.previewPlayFailed'))
  }
}

function seekOutput(path: string, value: number) {
  const audio = getAudio(path)
  const next = Number(value || 0)
  audio.currentTime = next
  setOutputPlayback(path, { currentTime: next, duration: audio.duration || getOutputPlayback(path).duration })
}

function stopAllPreviewAudio() {
  for (const path of [...audioElements.keys()]) releasePreviewAudio(path)
  audioAccessOrder.length = 0
  playingOutputPath.value = ''
  outputPlayback.value = {}
}

function getFileName(path: string) {
  return path.split(/[/\\]/).filter(Boolean).pop() || path
}

function validateOutputDirectory(value: string, platform: 'windows' | 'macos' | 'linux') {
  const path = String(value || '').trim()
  if (!path) return ''
  if (/[\u0000-\u001f]/u.test(path)) {
    return t('separate.outputDirectoryInvalidCharacters')
  }

  if (platform !== 'windows') {
    if (path.includes('\0')) return t('separate.outputDirectoryInvalidCharacters')
    return path.startsWith('/') ? '' : t('separate.outputDirectoryAbsoluteRequired')
  }

  if (/[<>"|?*]/u.test(path)) return t('separate.outputDirectoryInvalidCharacters')
  const normalized = path.replace(/\//g, '\\')
  if (/^[A-Za-z]:[^\\]/u.test(normalized)) return t('separate.outputDirectoryIncomplete')
  const withoutRoot = normalized
    .replace(/^[A-Za-z]:\\/u, '')
    .replace(/^\\\\[^\\]+\\[^\\]+\\?/u, '')
    .replace(/^\\+/u, '')
  const segments = withoutRoot.split(/\\+/u).filter(Boolean)
  if (segments.some(segment => segment.includes(':'))) return t('separate.outputDirectoryInvalidCharacters')
  if (segments.some(segment => /[ .]$/u.test(segment))) return t('separate.outputDirectoryTrailingCharacter')
  if (segments.some(segment => WINDOWS_RESERVED_FILENAMES.has(segment.split('.', 1)[0].toUpperCase()))) {
    return t('separate.outputDirectoryReservedName')
  }
  if (/^[A-Za-z]:$/u.test(path) || /^\\\\[^\\]+$/u.test(path)) return t('separate.outputDirectoryIncomplete')
  const isAbsolute = /^[A-Za-z]:\\/u.test(normalized) || /^\\\\[^\\]+\\[^\\]+(?:\\|$)/u.test(normalized)
  return isAbsolute ? '' : t('separate.outputDirectoryAbsoluteRequired')
}

function stripFileExtension(path: string) {
  return getFileName(path).replace(/\.[^/.\\]+$/, '')
}

function padNumber(value: number) {
  return String(value).padStart(2, '0')
}

function formatDateToken(date = new Date()) {
  return `${date.getFullYear()}${padNumber(date.getMonth() + 1)}${padNumber(date.getDate())}`
}

function formatTimeToken(date = new Date()) {
  return `${padNumber(date.getHours())}${padNumber(date.getMinutes())}${padNumber(date.getSeconds())}`
}

function formatLegacyTimeToken(date = new Date()) {
  return `${padNumber(date.getDate())}${padNumber(date.getMinutes())}${padNumber(date.getSeconds())}`
}

function truncateUtf8(value: string, maxBytes: number) {
  let bytes = 0
  let result = ''
  for (const char of value) {
    const size = new TextEncoder().encode(char).length
    if (bytes + size > maxBytes) break
    bytes += size
    result += char
  }
  return result.replace(/[ ._]+$/u, '')
}

function normalizeFilenameFragment(value: string) {
  return String(value || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/\s*_\s*/g, '_')
}

function safeFilenamePart(value: string) {
  let text = normalizeFilenameFragment(value).replace(/^[ ._]+|[ ._]+$/g, '')
  text = truncateUtf8(text, MAX_FILENAME_PART_BYTES) || 'output'
  const reservedKey = text.split('.', 1)[0].toUpperCase()
  if (WINDOWS_RESERVED_FILENAMES.has(reservedKey) || text === '.' || text === '..') text = `${text}_`
  return text
}

function formatOutputNamingPreviewFile(stem: string, stemIndex: number) {
  return formatOutputNamingPreviewParts(stem, stemIndex).map(part => part.text).join('')
}

function formatOutputNamingPreviewParts(stem: string, stemIndex: number) {
  const inputPath = inputFiles.value[0] || t('separate.resultFolderPreview')
  const modelName = runMode.value === 'workflow'
    ? selectedWorkflow.value?.name || t('separate.workflow')
    : ensembleEnabled.value ? 'Ensemble' : selectedModelName.value || t('separate.model')
  const now = new Date()
  const values: Record<string, string> = {
    '%index%': padNumber(stemIndex + 1),
    '%input_number%': '01',
    '%filename%': stripFileExtension(inputPath),
    '%stem%': stem,
    '%model%': modelName,
    '%yyyyMMdd%': formatDateToken(now),
    '%hhmmss%': formatTimeToken(now),
    '%ddmmss%': formatLegacyTimeToken(now),
  }
  const template = outputNamingConfig.value.enabled ? outputNamingConfig.value.template : '%filename%_%stem%'
  const parts: Array<{ text: string; token: string }> = []
  const tokenPattern = /%(?:index|input_number|filename|stem|model|yyyyMMdd|hhmmss|ddmmss)%/g
  let cursor = 0
  for (const match of template.matchAll(tokenPattern)) {
    const token = match[0]
    const index = match.index ?? 0
    if (index > cursor) parts.push({ text: template.slice(cursor, index), token: 'literal' })
    parts.push({ text: values[token] || token, token })
    cursor = index + token.length
  }
  if (cursor < template.length) parts.push({ text: template.slice(cursor), token: 'literal' })
  const namedParts = parts.length
    ? parts.map(part => ({ ...part, text: normalizeFilenameFragment(part.text) }))
    : [{ text: 'output', token: 'literal' }]
  const firstPart = namedParts[0]
  const lastPart = namedParts[namedParts.length - 1]
  firstPart.text = firstPart.text.replace(/^[ ._]+/g, '')
  lastPart.text = lastPart.text.replace(/[ ._]+$/g, '')
  const fullName = namedParts.map(part => part.text).join('')
  if (!fullName) namedParts.splice(0, namedParts.length, { text: 'output', token: 'literal' })
  else {
    const safeName = safeFilenamePart(fullName)
    if (safeName.startsWith(fullName)) lastPart.text += safeName.slice(fullName.length)
  }
  return [
    ...namedParts.filter(part => part.text),
    { text: `.${effectiveFormat.value || 'wav'}`, token: 'extension' },
  ]
}

function moveItem<T>(items: T[], fromIndex: number, toIndex: number) {
  if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0 || fromIndex >= items.length || toIndex >= items.length) return items
  const next = [...items]
  const [item] = next.splice(fromIndex, 1)
  next.splice(toIndex, 0, item)
  return next
}

function moveStem(fromIndex: number, toIndex: number) {
  customStemOrder.value = moveItem(orderedOutputStems.value, fromIndex, toIndex)
}

function onStemPointerDown(event: PointerEvent, index: number) {
  const target = event.target as HTMLElement | null
  if (target?.closest('.stem-order-row__actions')) return
  draggedStemIndex.value = index
  stemDragPointerId.value = event.pointerId
  ;(event.currentTarget as HTMLElement | null)?.setPointerCapture?.(event.pointerId)
}

function onStemPointerMove(event: PointerEvent) {
  if (stemDragPointerId.value !== event.pointerId || draggedStemIndex.value === null) return
  const list = (event.currentTarget as HTMLElement).parentElement
  const listTop = list?.getBoundingClientRect().top ?? (event.currentTarget as HTMLElement).getBoundingClientRect().top
  const targetIndex = Math.max(0, Math.min(
    orderedOutputStems.value.length - 1,
    Math.trunc((event.clientY - listTop) / STEM_ORDER_ROW_HEIGHT),
  ))
  if (targetIndex === draggedStemIndex.value) return
  moveStem(draggedStemIndex.value, targetIndex)
  draggedStemIndex.value = targetIndex
}

function finishStemPointerDrag(event?: PointerEvent) {
  if (event && stemDragPointerId.value === event.pointerId) {
    ;(event.currentTarget as HTMLElement | null)?.releasePointerCapture?.(event.pointerId)
  }
  stemDragPointerId.value = null
  draggedStemIndex.value = null
}

async function insertNamingToken(token: string) {
  const input = namingTemplateInputRef.value?.inputElRef as HTMLInputElement | undefined
  const current = outputNamingTemplate.value
  const withSeparators = (start: number, end: number) => {
    const before = current.slice(0, start)
    const after = current.slice(end)
    const prefix = before && !before.endsWith('_') ? '_' : ''
    const suffix = after && !after.startsWith('_') ? '_' : ''
    return {
      text: `${before}${prefix}${token}${suffix}${after}`,
      cursor: before.length + prefix.length + token.length,
    }
  }
  if (!input) {
    const next = withSeparators(current.length, current.length)
    outputNamingTemplate.value = next.text
    return
  }
  const start = input.selectionStart ?? current.length
  const end = input.selectionEnd ?? start
  const next = withSeparators(start, end)
  outputNamingTemplate.value = next.text
  await nextTick()
  input.focus()
  input.setSelectionRange(next.cursor, next.cursor)
}

function resetOutputNaming() {
  outputNamingTemplate.value = '%index%_%filename%_%stem%'
  customStemOrder.value = []
}

function categoryLabel(item: CategoryLikeModel | null | undefined) {
  return getModelCategoryLabel(item, locale.value, t('common.notSet'))
}

function categoryLeafLabel(item: CategoryLikeModel | null | undefined) {
  return getModelCategoryParts(item, locale.value).at(-1) || t('common.notSet')
}

function stemLabel(stem: string) {
  switch (stem.trim().toLowerCase()) {
    case 'vocals': return t('editor.stemVocals')
    case 'instrumental': return t('editor.stemAccompaniment')
    case 'drums': return t('editor.stemDrums')
    case 'bass': return t('editor.stemBass')
    case 'other': return t('editor.stemOther')
    default: return stem
  }
}

function modelTargetLabel(item: {
  targetStem?: string
  configTargetInstrument?: string
} | null | undefined) {
  return item?.targetStem || item?.configTargetInstrument || t('common.notSet')
}

// Keep the version visible when space requires a middle ellipsis.
function modelNameParts(name: string) {
  const label = modelListViewMode.value === 'card' ? cardNames.value.get(name) ?? name : name
  const tail = label === name ? 16 : 11
  const chars = Array.from(label)
  return chars.length > tail ? [chars.slice(0, -tail).join(''), chars.slice(-tail).join('')] : [label]
}

function modelTargetSummary(item: ModelEntry, compact = false) {
  const targets = modelTargetLabel(item).split('/')
  if (compact && targets.length > 6) return t('separate.stemCount', { count: targets.length })
  return targets.map(stemLabel).join(' / ')
}

/** The user's own note for a model, kept beside the catalog entry rather than in it. */
function modelNote(name: string) {
  return modelPreferences.value[name]?.note || ''
}

function modelUseCount(name: string) {
  return model.getModelUseCount(name)
}

function modelMetaLine(item: ModelEntry) {
  return `${modelTargetLabel(item)} · ${modelArchitectureLabel(item) || t('common.notSet')}`
}

function shortenMiddle(text: string, maxLength = 48) {
  if (text.length <= maxLength) return text
  const keep = Math.max(8, Math.floor((maxLength - 3) / 2))
  return `${text.slice(0, keep)}...${text.slice(-keep)}`
}

function statusLabel(status: string) {
  const labels: Record<string, string> = {
    queued: t('tasks.statusQueued'),
    preparing: t('tasks.statusPreparing'),
    validating_input: t('tasks.statusValidatingInput'),
    downloading_model: t('tasks.statusCheckingModel'),
    ensuring_model: t('tasks.statusCheckingModel'),
    loading_model: t('tasks.statusLoadingModel'),
    separating: t('tasks.statusSeparating'),
    writing_output: t('tasks.statusWritingOutput'),
    done: t('tasks.statusDone'),
    failed: t('tasks.statusFailed'),
    cancelled: t('tasks.statusCancelled'),
  }
  return labels[status] || status
}

function statusType(status: string) {
  switch (status) {
    case 'done': return 'success' as const
    case 'failed': return 'error' as const
    case 'cancelled': return 'warning' as const
    default: return 'info' as const
  }
}

function normalizeProgressMessage(value?: string) {
  const message = (value || '').trim()
  const key = message.toLowerCase()
  const mapped: Record<string, string> = {
    'task started': t('tasks.progressPreparingTask'),
    'validating input': t('tasks.progressValidatingInput'),
    'checking model files': t('tasks.progressCheckingModel'),
    'loading model': t('tasks.progressLoadingModel'),
    'separating audio': t('tasks.progressSeparatingHint'),
    'processing audio': t('tasks.progressSeparatingHint'),
    'processing audio chunks': t('tasks.progressProcessingChunks'),
    'processing vr batches': t('tasks.progressProcessingVrBatches'),
    'collecting outputs': t('tasks.progressCollectingOutputs'),
  }
  return mapped[key] || message
}

function progressStatus(status: string) {
  switch (status) {
    case 'done': return 'success' as const
    case 'failed': return 'error' as const
    case 'cancelled': return 'warning' as const
    default: return 'info' as const
  }
}

function progressTitle(item: SeparationTask) {
  if (item.status === 'separating') return t('tasks.progressTitleSeparating')
  return statusLabel(item.status)
}

function formatProgressTime(seconds: number) {
  const total = Math.max(0, Math.round(seconds))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const rest = total % 60
  return `${padNumber(hours)}:${padNumber(minutes)}:${padNumber(rest)}`
}

function progressDetail(item: SeparationTask) {
  if (
    item.status === 'separating'
    && typeof item.progressCurrent === 'number'
    && typeof item.progressTotal === 'number'
    && Number.isFinite(item.progressCurrent)
    && Number.isFinite(item.progressTotal)
    && item.progressCurrent >= 0
    && item.progressCurrent <= item.progressTotal
    && item.progressTotal > 0
  ) {
    if (item.progressUnit === 'seconds') return t('tasks.progressAudioAmount', {
      done: formatProgressTime(item.progressCurrent), total: formatProgressTime(item.progressTotal),
    })
    if (item.progressUnit === 'patches') return t('tasks.progressPatchAmount', {
      done: item.progressCurrent, total: item.progressTotal,
    })
    return t('tasks.progressCountAmount', { done: item.progressCurrent, total: item.progressTotal })
  }
  return ''
}

function taskSubMessage(item: SeparationTask) {
  if (item.error) return item.error
  return normalizeProgressMessage(item.progressDetail || item.message)
}

const terminalMessage = computed(() => {
  const item = taskPanelState.value === 'failed' ? failedBatchTasks.value[0]
    : currentBatchTasks.value.find(item => item.status === 'cancelled')
  return item ? taskSubMessage(item) : ''
})

function handleSelectModel(item: (typeof listedDownloadedModels.value)[number]) {
  if (ensembleEnabled.value) {
    const next = ensembleModels.value.includes(item.name)
      ? ensembleModels.value.filter(name => name !== item.name)
      : [...ensembleModels.value, item.name]
    ensembleModels.value = next
    return
  }
  model.selectModel(item).catch(() => {})
}

function prefetchSelectedModelAdvancedParams() {
  if (runMode.value !== 'model') return
  if (!shouldPrefetchAdvancedParams.value || detailLoading.value || isLoading.value || !selectedModelName.value) return
  model.selectModel(selectedModelName.value).catch(() => {})
}

watch(selectedModelName, (name, previousName) => {
  if (previousName && previousName !== name) task.saveCurrentModelState(previousName)
})

watch(
  persistedOutputStemSelectionCleared,
  (cleared) => {
    outputStemSelectionCleared.value = cleared
  },
  { immediate: true },
)

watch(ensembleModels, (models) => {
  const next = { ...ensembleWeights.value }
  const nextStems = { ...ensembleModelStems.value }
  models.forEach(name => {
    if (!Number.isFinite(Number(next[name])) || Number(next[name]) < 0) next[name] = 1
    const options = ensembleStemOptionsByModel.value[name] || []
    if (!options.length) delete nextStems[name]
    else {
      const savedStem = String(nextStems[name] || '').trim()
      const savedOption = options.find(option => option.value.toLowerCase() === savedStem.toLowerCase())
      const legacyStem = ensembleStem.value
      const legacyOption = options.find(option => option.value.toLowerCase() === legacyStem.toLowerCase())
      nextStems[name] = savedOption?.value || legacyOption?.value || options[0].value
    }
  })
  Object.keys(next).forEach(name => {
    if (!models.includes(name)) delete next[name]
  })
  Object.keys(nextStems).forEach(name => {
    if (!models.includes(name)) delete nextStems[name]
  })
  ensembleWeights.value = next
  ensembleModelStems.value = nextStems
  if (!ensembleStem.value.trim()) {
    const firstStem = models.map(name => nextStems[name]).find(Boolean)
    if (firstStem) ensembleStem.value = firstStem
  }
}, { deep: true, immediate: true })

watch(
  [downloadedModels, modelsLoaded],
  ([availableModels, loaded]) => {
    if (!loaded) return
    const validModels = retainAvailableModelNames(
      ensembleModels.value,
      availableModels.map(item => item.name),
    )
    if (validModels.length !== ensembleModels.value.length) ensembleModels.value = validModels
  },
  { deep: true, immediate: true },
)

watch(ensembleStemOptionsByModel, () => {
  const models = ensembleModels.value
  if (!models.length) return
  const nextStems = { ...ensembleModelStems.value }
  let changed = false
  models.forEach((name) => {
    const options = ensembleStemOptionsByModel.value[name] || []
    if (!options.length) {
      if (name in nextStems) {
        delete nextStems[name]
        changed = true
      }
      return
    }
    const savedStem = String(nextStems[name] || '').trim()
    const savedOption = options.find(option => option.value.toLowerCase() === savedStem.toLowerCase())
    if (!savedOption || savedOption.value !== nextStems[name]) {
      const legacyStem = ensembleStem.value
      const legacyOption = options.find(option => option.value.toLowerCase() === legacyStem.toLowerCase())
      nextStems[name] = savedOption?.value || legacyOption?.value || options[0].value
      changed = true
    }
  })
  if (changed) ensembleModelStems.value = nextStems
}, { deep: true, immediate: true })

watch(modelPageSize, () => {
  catalogFilters.value.page = 1
  if (reviewFilters.value) reviewFilters.value.page = 1
})

watch([() => filteredDownloadedModels.value.length, modelFilters], ([count, filters]) => {
  const pageCount = Math.max(1, Math.ceil(count / modelPageSize.value))
  if (filters.page > pageCount) filters.page = pageCount
})

watch(
  availableStemNames,
  (stems) => {
    if (!selectedStems.value.length) return
    const allowed = new Set(stems)
    selectedStems.value = selectedStems.value.filter(stem => allowed.has(stem))
  },
  { immediate: true },
)

watch(
  checkedOutputStems,
  (stems) => {
    customStemOrder.value = normalizeStemOrder(customStemOrder.value, stems)
  },
  { immediate: true },
)

watch(
  [selectedModelName, currentModelInfo],
  ([name, info], previous) => {
    if (!info || !name || info.name !== name) return
    const modelChanged = Boolean(
      (previous?.[0] && previous[0] !== name)
      || (previous?.[1]?.name && previous[1].name !== info.name),
    )
    task.applySelectedModelDefaults(
      model.getModelBaseInferenceDefaults(info.name) || info.defaultInferenceParams,
      info.modelType,
      task.getSavedModelState(info.name),
      model.getModelInferenceOverrides(info.name),
    )
    if (modelChanged) outputStemSelectionCleared.value = persistedOutputStemSelectionCleared.value
  },
  { immediate: true },
)

watch(
  shouldPrefetchAdvancedParams,
  (shouldPrefetch) => {
    if (!shouldPrefetch) return
    prefetchSelectedModelAdvancedParams()
  },
  { immediate: true },
)

watch(
  [listedDownloadedModels, selectedModel, isLoading],
  ([list, current, loading]) => {
    if (loading) return
    if (!list.length) return
    const valid = current && list.some((item) => item.name === current)
    if (!valid) {
      selectedModel.value = list[0].name
      model.selectModel(list[0]).catch(() => {})
    }
  },
  { immediate: true },
)

const availableParameterGuides = computed(() => visibleParameterGuides({
  modelType: currentModelType.value,
  hasModel: Boolean(currentModelInfo.value),
  defaults: currentModelDefaults.value,
  format: effectiveFormat.value,
  canSaveDefaults: false,
  supportsPresets: supportsInferencePresets(currentModelInfo.value?.inferenceParamMeta?.resolution),
}))
watch(availableParameterGuides, items => { if (!beginnerGuide.demoActive || isTutorialFrame()) beginnerGuide.registerParameters(items) }, { immediate: true })

const sections = computed(() => [
  { key: 'inputs', label: t('separate.input') },
  { key: 'target', label: t(runMode.value === 'workflow' ? 'separate.chooseWorkflow' : 'separate.runTarget') },
  { key: 'output', label: t('separate.output') },
  { key: 'submit', label: t('separate.launchSection') },
])

function focusSection(key: string) {
  const area = pageRef.value?.querySelector<HTMLElement>(`[data-section="${key}"]`)
  if (!area) return
  const control = area.querySelector<HTMLElement>('[data-section-entry]:not(:disabled)')
    ?? area.querySelector<HTMLElement>('input:not(:disabled), button:not(:disabled)')
  ;(control ?? area).focus()
}

function cycleSection(event: KeyboardEvent) {
  if (event.key !== 'F6' || event.altKey || event.ctrlKey || event.metaKey || event.defaultPrevented || event.isComposing) return
  if (isConfigCompact.value || showQueuePopover.value || contextMenuVisible.value || beginnerGuide.demoActive) return
  if (document.querySelector('[role="dialog"], [role="menu"], [aria-expanded="true"][role="combobox"]')) return
  const active = document.activeElement?.closest<HTMLElement>('[data-section]')?.dataset.section
  const order = sections.value
  const current = order.findIndex(item => item.key === active)
  const next = current < 0 ? (event.shiftKey ? order.length - 1 : 0)
    : (current + (event.shiftKey ? -1 : 1) + order.length) % order.length
  event.preventDefault()
  focusSection(order[next].key)
}

onMounted(async () => {
  window.addEventListener('keydown', cycleSection)
  if (import.meta.env.DEV && route.query.preview === 'results') {
    const previewJob = task.resultJobs.filter(isSeparationJob).sort((a, b) => b.updatedAt - a.updatedAt)[0]
    if (previewJob) focusedSeparationJobId.value = previewJob.id
  }
  if (!app.envInfo && !app.envLoading) {
    app.checkEnvInBackground().catch(() => {})
  }
  try {
    unlistenDragDrop = await getCurrentWebview().onDragDropEvent(async (event) => {
      if (beginnerGuide.demoActive || inputLocked.value) { isDragging.value = false; return }
      const type = event.payload.type
      if (type === 'over' || type === 'enter') {
        isDragging.value = true
      } else if (type === 'drop') {
        isDragging.value = false
        const paths = (event.payload as { paths?: string[] }).paths || []
        await handleInputs(paths)
      } else {
        isDragging.value = false
      }
    })
  } catch {
    // 非 Tauri 环境静默降级
  }
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', cycleSection)
  stopTaskClock()
  if (unlistenDragDrop) unlistenDragDrop()
  finishStemPointerDrag()
  stopAllPreviewAudio()
})

async function handleInputs(source: 'files' | 'folder' | string[]) {
  if (inputLocked.value) return
  try {
    const result = await (source === 'files' ? task.pickFiles() : source === 'folder' ? task.pickInputFolder() : task.addPaths(source))
    if (!result) return
    const notices = []
    if (result.added) notices.push(t('separate.addedFiles', { count: result.added }))
    if (result.duplicates) notices.push(t('separate.skippedFiles', { count: result.duplicates }))
    if (result.skippedDirectory || result.focusPath) notices.push(t('separate.skippedFolder'))
    if (result.emptyFolders) notices.push(t('separate.emptyFolders', { count: result.emptyFolders }))
    if (notices.length) {
      const summary = notices.join(' · ')
      if (result.added) message.success(summary)
      else message.info(summary)
    } else if (!result.warnings.length) message.warning(t('separate.noAudioAdded'))
    if (result.warnings.length) {
      dialog.warning({
        title: t('separate.scanWarnings', { count: result.warnings.length }),
        content: () => h('pre', { style: 'white-space: pre-wrap; overflow-wrap: anywhere; max-height: 40vh; overflow: auto;' }, result.warnings.join('\n')),
        positiveText: t('common.close'),
      })
    }
    if (result.focusPath) {
      await nextTick()
      void inputList.value?.locate(result.focusPath)
    }
  } catch (error) {
    message.error(error instanceof Error ? error.message : String(error))
  }
}

async function pickTemporaryOutputDir() {
  const folder = await settings.pickFolder()
  if (folder) temporaryOutputDir.value = folder
}

function captureEnsembleSubmission() {
  const runtimeDevice = settings.getRuntimeDeviceConfig(app.envInfo)
  return {
    inputFiles: [...inputFiles.value],
    models: [...ensembleModels.value],
    stems: { ...ensembleModelStems.value },
    weights: { ...ensembleWeights.value },
    outputStem: ensembleStem.value.trim(),
    type: ensembleType.value,
    device: runtimeDevice.device || 'auto',
    deviceIds: String(runtimeDevice.deviceIds.join(',') || '0'),
    downloadSource: settings.downloadSource,
    format: effectiveFormat.value || 'wav',
    outputDir: normalizedOutputDir.value,
    outputLayout: effectiveOutputLayout.value,
    outputNaming: { ...outputNamingConfig.value, stemOrder: [...outputNamingConfig.value.stemOrder] },
  }
}

function buildEnsembleWorkflow(submission: ReturnType<typeof captureEnsembleSubmission>, snapshots: Record<string, ResolvedInferenceSnapshot>): WorkflowEntry {
  const { models, outputStem, device, format: fmt } = submission
  const nodes: any[] = []
  const links: any[] = []
  let nodeId = 1
  let linkId = 1
  const nextId = () => nodeId++
  const link = (srcNode: number, srcSlot: number, dstNode: number, dstSlot: number, type: string) => {
    const id = linkId++
    links.push([id, srcNode, srcSlot, dstNode, dstSlot, type])
    return id
  }

  // 1. load_audio: outputs AUDIO(0), STRING(1)
  const loadId = nextId()
  nodes.push({ id: loadId, type: 'pymss_load_audio', pos: [72, 210], size: [220, 80], flags: {}, order: nodes.length, mode: 0, properties: { audio: 'input.wav' }, widgets_values: ['input.wav'], inputs: [{ name: 'audio', type: 'COMBO', widget: { name: 'audio' }, link: null }], outputs: [{ name: 'audio', type: 'AUDIO', links: [] }, { name: 'audio_name', type: 'STRING', links: [] }] })

  // 2. per model: mss_params + mss_separate
  const separateIds: number[] = []
  const separateStemOutSlots: number[] = [] // the AUDIO slot for the chosen stem
  models.forEach((modelName, index) => {
    const stem = String(submission.stems[modelName] || '').trim() || 'vocals'
    const paramsId = nextId()
    nodes.push({ id: paramsId, type: 'pymss_mss_params', pos: [300, 100 + index * 160], size: [220, 120], flags: {}, order: nodes.length, mode: 0, properties: {}, widgets_values: [snapshots[modelName]?.parameters.batch_size ?? 1, snapshots[modelName]?.parameters.overlap_size ?? 'Default', snapshots[modelName]?.parameters.chunk_size ?? 'Default', snapshots[modelName]?.parameters.standardize ?? false, snapshots[modelName]?.parameters.normalize ?? false, snapshots[modelName]?.useTta ?? false], inputs: [], outputs: [{ name: 'mss_params', type: 'PYMSS_MSS_PARAMS', links: [] }] })
    const sepId = nextId()
    // stem outputs: pairs of (stem Audio, stem String); find the Audio slot index
    const audioSlot = index * 2 // we connect load.audio(0) -> sep.audio(0), params(0) -> sep.params(1)
    const sepOutputs: any[] = [
      { name: `${stem} (Audio)`, type: 'AUDIO', links: [] },
      { name: `${stem} (String)`, type: 'STRING', links: [] },
    ]
    nodes.push({ id: sepId, type: 'pymss_mss_separate', pos: [560, 100 + index * 160], size: [240, 100], flags: {}, order: nodes.length, mode: 0, properties: {}, widgets_values: [modelName, device, true, submission.downloadSource, submission.deviceIds, false], inputs: [{ name: 'audio', type: 'AUDIO', link: null }, { name: 'params', type: 'PYMSS_MSS_PARAMS', shape: 7, link: null }], outputs: sepOutputs })
    separateIds.push(sepId)
    separateStemOutSlots.push(index) // stem Audio is output slot 0 of each sep (only one stem)
    // wire load.audio -> sep.audio, params -> sep.params
    const la = link(loadId, 0, sepId, 0, 'AUDIO')
    nodes[nodes.length - 1].inputs[0].link = la
    const lp = link(paramsId, 0, sepId, 1, 'PYMSS_MSS_PARAMS')
    nodes[nodes.length - 1].inputs[1].link = lp
    nodes[nodes.length - 1].outputs[0].links = []
    void audioSlot
  })

  // 3. audio_ensemble: inputs audio_1..audio_N (slot 0..N-1), output audio(0)
  const ensId = nextId()
  const ensInputs: any[] = []
  models.forEach((_, index) => ensInputs.push({ name: `audio_${index + 1}`, type: 'AUDIO', link: null }))
  nodes.push({ id: ensId, type: 'pymss_audio_ensemble', pos: [900, 210], size: [220, 120], flags: {}, order: nodes.length, mode: 0, properties: {}, widgets_values: [models.length, submission.type, ...models.map(m => { const w = Number(submission.weights[m]); return Number.isFinite(w) ? w : 1 })], inputs: ensInputs, outputs: [{ name: 'audio', type: 'AUDIO', links: [] }] })
  // wire each sep stem Audio -> ensemble input slot index
  models.forEach((_, index) => {
    const lid = link(separateIds[index], 0, ensId, index, 'AUDIO')
    nodes[nodes.length - 1].inputs[index].link = lid
    // record outgoing link on sep output[0]
    const sepNode = nodes.find((n) => n.id === separateIds[index])
    if (sepNode) sepNode.outputs[0].links = [lid]
  })

  // 4. save_audio: input audio(0), filename(1)
  const saveId = nextId()
  nodes.push({ id: saveId, type: 'pymss_save_audio', pos: [1180, 210], size: [240, 120], flags: {}, order: nodes.length, mode: 0, properties: {}, widgets_values: [fmt, 'Default', '44100', 'FLOAT', 'PCM_24', '320k'], inputs: [{ name: 'audio', type: 'AUDIO', link: null }, { name: 'filename', type: 'STRING', shape: 7, link: null }], outputs: [] })
  const lsave = link(ensId, 0, saveId, 0, 'AUDIO')
  nodes[nodes.length - 1].inputs[0].link = lsave
  nodes[nodes.length - 1].outputs = []
  nodes.find((n) => n.id === ensId)!.outputs[0].links = [lsave]

  return {
    id: 'temporary-ensemble',
    name: t('separate.ensembleWorkflowName'),
    description: t('separate.ensembleWorkflowDescription'),
    format: 'graph',
    formatVersion: WORKFLOW_FORMAT_VERSION,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    definition: {
      last_node_id: nodeId - 1,
      last_link_id: linkId - 1,
      nodes,
      links,
      version: 1,
      extra: { appDefaults: { device, output_format: fmt }, studioEnsemble: { outputStem } },
    } as Record<string, unknown>,
  }
}

async function startEnsembleJob() {
  const submission = captureEnsembleSubmission()
  const snapshots = await task.prepareInferenceSnapshots(submission.models)
  const result = await task.startWorkflowInference(buildEnsembleWorkflow(submission, snapshots), {
    inputFiles: submission.inputFiles,
    outputDir: submission.outputDir, outputLayout: submission.outputLayout,
    outputNaming: submission.outputNaming, resolvedInferences: snapshots,
  })
  if (result) submission.models.forEach(name => model.recordModelUse(name))
  return result
}

function focusOutputStems() {
  const stems = outputRef.value?.querySelector<HTMLElement>('.ofield--stems')
  stems?.scrollIntoView({ block: 'nearest' })
  stems?.querySelector<HTMLElement>('.stem-chips [role="checkbox"], .stem-chips input')?.focus()
}

async function handleLaunch() {
  if (inputLocked.value) return
  switch (launch.value.action) {
    case 'models': return router.push('/models')
    case 'workflows': return openWorkflows(selectedWorkflow.value)
    case 'output': return focusSection('output')
    case 'locate': return locateModel(modelsWithoutStems.value[0])
    case 'target': {
      if (reviewFilters.value) {
        reviewFilters.value = null
        await nextTick()
      }
      const option = pageRef.value?.querySelector<HTMLElement>(runMode.value === 'workflow'
        ? '.workflow-target:not(.target-row--unavailable)' : '.target-list--models [aria-selected="false"]')
      if (option) option.focus()
      else focusSection('target')
      return
    }
    case 'configure': showEnsembleModal.value = true; return
    case 'stems': return focusOutputStems()
    case 'tracks': return inputList.value?.locateIssue(task.blockingInputPaths[0])
    case 'start': {
      await start()
      // A file can finish probing while submission is waiting for metadata.
      if (task.blockingInputPaths.length) {
        await nextTick()
        await inputList.value?.locateIssue(task.blockingInputPaths[0])
      }
    }
  }
}

async function start() {
  if (inputLocked.value) return
  if (outputDirectoryError.value) {
    message.warning(outputDirectoryError.value)
    return
  }
  if (runMode.value === 'model' && ensembleEnabled.value && !ensembleReady.value) {
    message.warning(t('separate.ensembleNotReady'))
    return
  }
  if (runMode.value === 'workflow' && !selectedWorkflow.value) {
    message.warning(t('separate.startHintNoWorkflow'))
    return
  }
  const validationError = workflowValidationError()
  if (validationError) {
    message.warning(validationError)
    return
  }
  if (!inputFiles.value.length) {
    message.warning(t('separate.startHintNoInput'))
    return
  }
  if (runMode.value === 'model' && !ensembleEnabled.value && !modelDownloaded.value) {
    message.warning(t('separate.startHintModelMissing'))
    return
  }
  if (runMode.value === 'model' && !ensembleEnabled.value && !hasOutputStemSelection.value) {
    message.warning(t('separate.startHintNoOutputStems'))
    return
  }
  submittingJob.value = true
  try {
    const result = runMode.value === 'workflow' && selectedWorkflow.value
      ? await task.startWorkflowInference(selectedWorkflow.value, { outputDir: normalizedOutputDir.value, outputLayout: effectiveOutputLayout.value })
      : ensembleEnabled.value
        ? await startEnsembleJob()
        : await task.startSeparation({ outputDir: normalizedOutputDir.value, outputLayout: effectiveOutputLayout.value, outputNaming: outputNamingConfig.value })
    focusedSeparationJobId.value = result?.jobId || newestRunningJob.value?.id || focusedSeparationJobId.value
    composingNewJob.value = false
    if (settings.clearInputAfterSubmit && result) task.clearInputFiles(result.tasks.map(item => item.input))
    if (result && result.failed > 0) {
      message.warning(t('separate.batchPartial', { succeeded: result.succeeded, failed: result.failed }))
    } else {
      message.success(t('separate.batchStarted', { count: result?.succeeded ?? 1 }))
    }
  } catch (err) {
    message.error(err instanceof Error ? err.message : t('toast.taskFailed'))
  } finally {
    submittingJob.value = false
  }
}

function beginNextSeparation() {
  stopAllPreviewAudio()
  showLogModal.value = false
  focusedSeparationJobId.value = null
  composingNewJob.value = true
}

function focusQueueJob(target: SeparationJob) {
  if (!isSeparationJob(target)) return false
  composingNewJob.value = false
  focusedSeparationJobId.value = target.id
  showQueuePopover.value = false
  return true
}

function viewQueueJobLogs(target: SeparationJob) {
  if (!focusQueueJob(target)) return
  void nextTick(() => { showLogModal.value = true })
}

function dismissQueueJob(target: SeparationJob) {
  if (!isSeparationJob(target)) return
  task.removeSessionJob(target.id)
  if (focusedSeparationJobId.value === target.id) focusedSeparationJobId.value = null
}

function clearFinishedQueueJobs() {
  task.clearFinishedSessionJobs(separationSessionJobs.value.map(job => job.id))
}

function removeSeparationRunRecords(jobs: SeparationJob[]) {
  if (removingRunRecords.value || !jobs.length || jobs.some(job => !isNoResultSeparationJob(job))) return
  const ids = jobs.map(job => job.id)
  dialog.warning({
    title: t('workbench.removeRun'), content: t('separate.removeRunRecordsContent', { count: ids.length }),
    positiveText: t('results.removeAction'), negativeText: t('common.cancel'), positiveButtonProps: { type: 'error' },
    onPositiveClick: async () => {
      removingRunRecords.value = true
      try {
        await task.removeSeparationRuns(ids)
        if (focusedSeparationJobId.value && ids.includes(focusedSeparationJobId.value)) {
          showLogModal.value = false
          focusedSeparationJobId.value = null
        }
      } catch (error) { message.error(error instanceof Error ? error.message : String(error)); return false }
      finally { removingRunRecords.value = false }
    },
  })
}

function queueJobInputSummary(job: SeparationJob) {
  const first = getFileName(job.primary.input)
  return job.inputCount > 1
    ? t('separate.queueBatchInputs', { count: job.inputCount, name: first })
    : first
}

async function cancelQueueJob(job: SeparationJob) {
  if (!isSeparationJob(job) || cancellingQueueJobId.value) return false
  const liveJob = task.getJobById(job.id) || job
  const targets = liveJob.tasks.filter(item => !['done', 'failed', 'cancelled'].includes(item.status))
  if (!targets.length) return false
  cancellingQueueJobId.value = job.id
  try {
    const { cancelled } = await task.cancelTasks(targets.map(item => item.id))
    // A batch shares one Worker process. Cancelling its primary task can stop
    // the whole Worker, so later child cancellations may legitimately return
    // false even though the batch cancellation succeeded.
    return cancelled > 0 || targets.every(item => ['done', 'failed', 'cancelled'].includes(item.status))
  } finally {
    cancellingQueueJobId.value = null
  }
}

function requestCancelQueueJob(job: SeparationJob) {
  if (!isSeparationJob(job)) return
  dialog.warning({
    title: t('separate.cancelBatchTitle'),
    content: t('separate.cancelBatchHint', { name: queueJobInputSummary(job) }),
    positiveText: t('tasks.cancelAction'),
    negativeText: t('common.cancel'),
    positiveButtonProps: { type: 'error' },
    onPositiveClick: () => cancelQueueJob(job),
  })
}

/** Avoid computing full job summaries while the queue is closed. */
const queuePopover = computed(() => ({
  show: showQueuePopover.value,
  sessionGroups: sessionGroups.value,
  hasNoResultHistory: taskPanelState.value === 'ready' && !sessionGroups.value.size && hasNoResultHistory.value,
  jobs: showQueuePopover.value ? queueJobs.value : [],
  noResultJobs: showQueuePopover.value ? noResultSeparationJobs.value : [],
  cancellingId: cancellingQueueJobId.value,
  removingRecords: removingRunRecords.value,
  inputSummary: queueJobInputSummary,
  statusLabel,
  'onUpdate:show': (show: boolean) => { showQueuePopover.value = show },
  onOpen: focusQueueJob,
  onLogs: viewQueueJobLogs,
  onCancel: requestCancelQueueJob,
  onDismiss: dismissQueueJob,
  onClearFinished: clearFinishedQueueJobs,
  onRemoveRecords: removeSeparationRunRecords,
}))

function goToResults() {
  router.push('/results')
}

function openCurrentLogs() {
  if (!currentTask.value) return
  if (currentJob.value) focusedSeparationJobId.value = currentJob.value.id
  showLogModal.value = true
}


function handleCompletedAction(key: string | number) {
  if (key === 'retry') {
    void retryCurrentTask()
  } else if (key === 'logs') {
    openCurrentLogs()
  } else if (key === 'current-parameters') {
    void rerunCurrentParameters()
  }
}

async function rerunCurrentParameters() {
  if (preparingRerun.value || retryingFailed.value) return
  if (taskPanelState.value === 'failed' && currentBatchIsMulti.value) {
    const result = await task.rerunFailedTasksWithCurrentParameters(retryableBatchTasks.value.map(item => item.id))
    if (result.tasks.length) {
      focusedSeparationJobId.value = result.tasks[0]!.jobId || result.tasks[0]!.id
      message.success(t('separate.batchStarted', { count: result.tasks.length }))
    }
    if (result.errors.length) message.error(t('taskRecovery.retryFailedCount', {
      count: result.errors.length, detail: result.errors[0]!.message,
    }))
    return
  }
  const item = currentTask.value
  if (!item) return
  try {
    const next = await task.rerunTaskWithCurrentParameters(item.id)
    if (!next) return
    focusedSeparationJobId.value = next.jobId || next.id
    message.success(t('separate.batchStarted', { count: 1 }))
  } catch (error) { message.error(error instanceof Error ? error.message : String(error)) }
}

function handleCancelCurrentTask() {
  const jobId = currentJob.value?.id
  const targetIds = currentBatchTasks.value
    .filter(item => !isTerminalTaskStatus(item.status))
    .map(item => item.id)
  if (!targetIds.length) return
  dialog.warning({
    title: t('tasks.cancelConfirmTitle'),
    content: t('tasks.cancelConfirmContent'),
    positiveText: t('tasks.cancelAction'),
    negativeText: t('common.cancel'),
    positiveButtonProps: { type: 'error' },
    negativeButtonProps: { secondary: true },
    onPositiveClick: async () => {
      if (cancellingTaskId.value) return
      const targets = targetIds.filter(id => {
        const item = task.getTaskById(id)
        return item && taskJobId(item) === jobId && !isTerminalTaskStatus(item.status)
      })
      if (!targets.length) return
      cancellingTaskId.value = targets.length > 1 ? 'batch' : targets[0]
      try {
        const { cancelled } = await task.cancelTasks(targets)
        if (cancelled > 0) message.success(t('tasks.cancelSuccess'))
      } catch (error) {
        message.error(error instanceof Error ? error.message : String(error))
      } finally {
        cancellingTaskId.value = null
      }
    },
  })
}

async function retryCurrentTask() {
  const item = currentTask.value
  if (!item) return
  dialog.warning({
    title: t('tasks.confirmRetryTitle'),
    content: t('tasks.confirmRetry'),
    positiveText: t('common.retry'),
    negativeText: t('common.cancel'),
    negativeButtonProps: { secondary: true },
    onPositiveClick: async () => {
      stopAllPreviewAudio()
      try {
        const next = await task.retryTask(item.id)
        focusedSeparationJobId.value = next?.jobId || next?.id || focusedSeparationJobId.value
        message.success(t('toast.taskRetried'))
      } catch (error) {
        message.error(error instanceof Error ? error.message : String(error))
      }
    },
  })
}

async function retryFailedBatch() {
  if (retryingFailed.value) return
  const ids = retryableBatchTasks.value.map(item => item.id)
  if (!ids.length) return
  retryingFailed.value = true
  try {
    const result = task.retryFailedTasks(ids)
    if (result.tasks.length) message.success(t('taskRecovery.retriedCount', { count: result.tasks.length }))
    if (result.errors.length) message.error(t('taskRecovery.retryFailedCount', {
      count: result.errors.length, detail: result.errors[0]!.message,
    }))
    if (result.tasks.length) { stopAllPreviewAudio(); showQueuePopover.value = true }
  } finally { retryingFailed.value = false }
}
</script>

<template>
  <div ref="pageRef" class="page separate-page">
    <header class="console-topbar">
      <h1>{{ t('separate.title') }}</h1>
      <n-radio-group
        v-model:value="separationMode"
        class="mode-switch"
        :aria-label="t('separate.modelModeLabel')"
        :disabled="isRunModeLocked"
        data-guide="separation-modes"
      >
        <n-radio-button value="model">{{ t('separate.singleModelMode') }}</n-radio-button>
        <n-radio-button value="ensemble" data-guide="model-mode">{{ t('separate.ensembleMode') }}</n-radio-button>
        <n-radio-button value="workflow">{{ t('separate.runModeWorkflow') }}</n-radio-button>
      </n-radio-group>
      <n-dropdown v-if="!isConfigCompact" trigger="click" :options="sections" @select="focusSection">
        <button type="button" class="section-jump" aria-keyshortcuts="F6 Shift+F6"
          :title="t('separate.sectionHint')" :aria-description="t('separate.sectionHint')">
          {{ t('separate.jumpSection') }} <kbd>F6</kbd><n-icon :component="ChevronDownOutline" />
        </button>
      </n-dropdown>
      <SeparationQueuePopover v-bind="queuePopover" :text="isConfigCompact" />
    </header>

    <div class="console" :class="[`console--${taskPanelState}`, { 'console--busy': isConfigCompact }]">
      <aside ref="railRef" class="console__rail" :style="railStyle">
        <section class="rail-card rail-card--input" data-guide="input" data-section="inputs">
          <div class="rail-card__head">
            <div class="rail-card__label">
              <strong>{{ t('separate.input') }}</strong>
              <small aria-live="polite">{{ task.canUndoInputClear ? t('separate.inputsCleared') : t('separate.candidateCount', { count: inputFiles.length }) }}</small>
            </div>
            <div class="rail-card__actions rail-card__actions--input">
              <label class="input-retention-toggle input-retention-toggle--head">
                <span>{{ t('separate.clearInputAfterSubmit') }}</span>
                <n-switch :aria-label="t('separate.clearInputAfterSubmit')" v-model:value="settings.clearInputAfterSubmit" size="small" :disabled="isRunModeLocked" />
              </label>
              <n-button
                v-if="inputFiles.length"
                text
                size="tiny"
                class="rail-card__clear"
                :disabled="isRunModeLocked"
                :aria-label="t('separate.clearAll')"
                @click="task.clearInputsWithUndo()"
              >
                {{ t('separate.clearInputs') }}
              </n-button>
              <n-button v-else-if="task.canUndoInputClear" type="primary" text size="small" class="rail-card__undo"
                :disabled="isRunModeLocked" @click="task.undoInputClear()">
                {{ t('common.undo') }}
              </n-button>
            </div>
          </div>
          <div class="rail-card__body">
            <div class="picker-buttons">
              <button type="button" class="picker-btn" data-section-entry :disabled="inputLocked" @click="handleInputs('files')">
                <n-icon :component="MusicalNotesOutline" />
                <span>{{ t('separate.chooseFiles') }}</span>
              </button>
              <button type="button" class="picker-btn" :disabled="inputLocked" @click="handleInputs('folder')">
                <n-icon :component="FolderOutline" />
                <span>{{ t('separate.chooseFolder') }}</span>
              </button>
            </div>

            <div v-if="usesInputTracks && audioTrackLanguages.length" class="track-batch">
              <span class="track-batch__label">{{ t('separate.audioTracksAllFiles') }}</span>
              <n-checkbox
                v-for="item in audioTrackLanguages"
                :key="item.language"
                size="small"
                :checked="item.checked"
                :indeterminate="item.indeterminate"
                :disabled="inputLocked"
                :label="audioTrackLanguageLabel(item.language, locale, t('separate.audioTrackLanguageUntagged'))"
                :title="item.language"
                @update:checked="(value: boolean) => task.setAudioTrackLanguage(item.language, value)"
              />
            </div>
            <p v-if="hasVideoInput && !usesInputTracks" class="track-probe-note" role="status">
              {{ t('separate.videoModeHint') }}
            </p>
            <p v-else-if="usesInputTracks && hasVideoInput && audioTrackSelectionSupported === false" class="track-probe-note">
              {{ t('separate.audioTrackSelectionUnavailable') }}
            </p>

            <div
              class="dropzone"
              :class="{ 'dropzone--dragging': isDragging, 'dropzone--filled': inputFiles.length, 'dropzone--clickable': !inputFiles.length && !inputLocked }"
            >
              <div v-if="scanningInput" class="dropzone__empty" role="status">
                <n-spin size="small" />
                <strong>{{ t('separate.inputScanning') }}</strong>
                <n-button size="small" @click.stop="task.cancelInputScan()">{{ t('separate.cancelScan') }}</n-button>
              </div>
              <SeparationInputList v-if="inputFiles.length" v-show="!scanningInput" ref="inputList" :disabled="inputLocked" />
              <button v-else-if="!scanningInput" class="dropzone__empty" type="button"
                :disabled="inputLocked" @click="handleInputs('files')">
                <span class="dropzone__glyph"><n-icon :component="CloudUploadOutline" /></span>
                <strong>{{ isDragging ? t('separate.dropHere') : t('separate.candidateEmpty') }}</strong>
              </button>
            </div>
          </div>
        </section>

        <div class="rail-divider" role="separator" tabindex="0" aria-orientation="horizontal"
          aria-controls="separation-output" :aria-label="t('separate.resizeOutput')"
          :title="t('separate.resizeOutputHint')" :aria-description="t('separate.resizeOutputHint')"
          :aria-valuemin="minOutputHeight" :aria-valuemax="maxOutputHeight" :aria-valuenow="outputHeight"
          v-on="dividerEvents" />

        <section id="separation-output" ref="outputRef" class="rail-card rail-card--output" data-guide="output" data-section="output">
          <div class="rail-card__head">
            <div class="rail-card__label">
              <strong>{{ t('separate.output') }}</strong>
              <button v-if="usesInputTracks && availableStemNames.length > 2" type="button" class="stem-count"
                :disabled="isRunModeLocked" :title="t('separate.chooseStems')" @click="focusOutputStems">
                {{ t('separate.audioTracksSelected', { count: selectedOutputStemCount, total: availableStemNames.length }) }}
                <n-icon :component="ChevronDownOutline" />
              </button>
            </div>
            <n-button text size="tiny" class="rail-card__more" :disabled="isRunModeLocked" @click="showSettingsDrawer = true">
              <template #icon><n-icon :component="SettingsOutline" /></template>
              {{ t('separate.configParams') }}
            </n-button>
          </div>
          <div class="rail-card__body rail-card__body--output">
            <label class="ofield" data-guide="output-location">
              <span class="ofield__label">{{ t('separate.temporaryOutputDir') }}</span>
              <div class="dir-input">
                <n-input :input-props="{ 'data-section-entry': '' }" v-model:value="outputDirectoryInput" size="small" :status="outputDirectoryError ? 'error' : undefined" :placeholder="t('separate.outputDefault')" :disabled="isRunModeLocked" clearable />
                <n-button secondary size="small" class="dir-input__browse" :title="t('separate.chooseOutput')" :disabled="isRunModeLocked" @click="pickTemporaryOutputDir">
                  <template #icon><n-icon :component="FolderOutline" /></template>
                </n-button>
              </div>
              <small v-if="outputDirectoryError" class="output-directory-error">{{ outputDirectoryError }}</small>
            </label>

            <div class="ofield-row" data-guide="output-format">
              <label class="ofield">
                <span class="ofield__label">{{ t('separate.currentFormat') }}</span>
                <AppSelect :aria-label="t('settings.defaultFormat')" v-if="runMode === 'model'" v-model:value="settings.defaultFormat" size="small" :options="formatOptions" :disabled="isRunModeLocked" />
                <div v-else class="ofield__static" :title="outputFormats?.join(' / ').toUpperCase()">{{ formatLabel }}</div>
              </label>
              <div class="ofield">
                <span class="ofield__label" :title="t('separate.saveMode')">{{ t('separate.saveField') }}</span>
                <div class="seg" :class="{ 'seg--locked': isRunModeLocked }">
                  <button
                    type="button"
                    class="seg__btn"
                    :class="{ 'seg__btn--active': !saveAsFolder }"
                    :disabled="isRunModeLocked"
                    @click="saveAsFolder = false"
                  >{{ t('separate.saveModeFlatName') }}</button>
                  <button
                    type="button"
                    class="seg__btn"
                    :class="{ 'seg__btn--active': saveAsFolder }"
                    :disabled="isRunModeLocked"
                    @click="saveAsFolder = true"
                  >{{ t('separate.saveModeFolderName') }}</button>
                </div>
              </div>
            </div>

            <div v-if="runMode === 'model'" class="ofield naming-field" data-guide="output-naming">
              <span class="ofield__label">{{ t('separate.namingRule') }}</span>
              <button type="button" class="naming-summary" :title="outputSummaryPath" :disabled="isRunModeLocked" @click="showNamingModal = true">
                <span>{{ outputNamingSummary }}</span>
                <small>{{ t('separate.namingRuleAction') }}</small>
              </button>
            </div>

            <div v-if="runMode === 'model'" class="ofield ofield--stems" :class="{ 'ofield--many': !ensembleEnabled && availableStemNames.length > 2 }" data-guide="output-stems">
              <div class="ofield__heading">
                <span class="ofield__label">{{ t('separate.outputStems') }}</span>
                <div v-if="!ensembleEnabled && availableStemNames.length > 2" class="stem-selection-actions">
                  <button
                    type="button"
                    :disabled="isRunModeLocked || selectedOutputStemCount === availableStemNames.length"
                    @click="selectAllOutputStems"
                  >{{ t('separate.selectAllStems') }}</button>
                  <span aria-hidden="true">·</span>
                  <button
                    type="button"
                    :disabled="isRunModeLocked || selectedOutputStemCount === 0"
                    @click="clearOutputStems"
                  >{{ t('separate.clearStemSelection') }}</button>
                </div>
              </div>
              <button v-if="ensembleEnabled" type="button" class="naming-summary" :disabled="isRunModeLocked || !ensembleModels.length"
                :title="t('separate.ensembleConfigure')" @click="showEnsembleModal = true">
                <span>{{ ensembleStem.trim() || t(ensembleModels.length ? 'separate.ensembleMissingName' : 'separate.ensemblePendingStem') }}</span>
                <small v-if="ensembleModels.length">{{ t('separate.namingRuleAction') }}</small>
              </button>
              <div v-else-if="availableStemNames.length" class="stem-chips">
                <n-checkbox-group v-model:value="checkedOutputStems" :disabled="isRunModeLocked">
                  <n-checkbox
                    v-for="stem in availableStemNames"
                    :key="stem"
                    :value="stem"
                    :label="stem"
                  />
                </n-checkbox-group>
              </div>
              <div v-else class="ofield__static ofield__static--muted">{{ t('separate.allStems') }}</div>
            </div>
          </div>
        </section>
      </aside>

      <div class="console__stage">
        <transition name="stage-swap" mode="out-in">
          <section v-if="taskPanelState === 'running' && currentTask" key="running" class="stage-view stage-view--running">
            <div class="stage-hero">
              <div class="stage-hero__top">
                <span class="stage-badge stage-badge--running">
                  <span class="stage-badge__dot"></span>
                  {{ statusLabel(currentTask.status) }}
                </span>
                <div class="stage-hero__top-actions">
                  <n-button text size="small" :disabled="!currentTask.logs.length" @click="openCurrentLogs">
                    <template #icon><n-icon :component="TerminalOutline" /></template>
                    {{ t('tasks.logs') }}
                  </n-button>
                </div>
              </div>
              <div class="stage-hero__title">
                <h2>{{ currentBatchTitle }}</h2>
                <p>{{ currentBatchLine }}</p>
              </div>
              <div class="progress-ring-block">
                <div class="progress-ring" :style="{ '--pct': currentBatchProgress }">
                  <div class="progress-ring__center">
                    <strong>{{ currentBatchProgress }}</strong>
                    <span>%</span>
                  </div>
                </div>
                <div class="progress-ring__meta">
                  <div class="progress-meta-line">
                    <span class="progress-meta-line__label">
                      {{ currentBatchIsMulti ? t('separate.batchOverallProgress') : progressTitle(currentTask) }}
                    </span>
                    <span v-if="!currentBatchIsMulti && progressDetail(currentTask)" class="progress-meta-line__detail">{{ progressDetail(currentTask) }}</span>
                  </div>
                  <p v-if="taskSubMessage(currentTask)" class="progress-submessage">{{ taskSubMessage(currentTask) }}</p>
                  <div class="progress-facts">
                    <span><n-icon :component="TimeOutline" /> {{ currentJobDuration }}</span>
                    <span :title="currentTaskOutputPath">{{ t('separate.outputTo') }} {{ currentTaskOutputSummary }}</span>
                  </div>
                </div>
              </div>
            </div>
            <div class="stage-actions">
              <n-button
                secondary
                strong
                size="large"
                @click="beginNextSeparation"
              >
                {{ t('separate.addNextBatch') }}
              </n-button>
              <n-button
                strong
                size="large"
                type="error"
                secondary
                class="stage-actions__primary"
                :loading="cancellingTaskId === currentTask.id || cancellingTaskId === 'batch'"
                :disabled="cancellingTaskId === currentTask.id || cancellingTaskId === 'batch'"
                @click="handleCancelCurrentTask"
              >
                {{ t('tasks.cancelAction') }}
              </n-button>
            </div>
          </section>

          <section v-else-if="isTerminalState && currentTask" key="terminal" :class="['stage-view', 'stage-view--terminal', `stage-view--${taskPanelState}`]">
            <div class="stage-hero stage-hero--result">
              <div v-if="taskPanelState === 'done'" class="completed-summary">
                <div class="completed-summary__text">
                  <h2>
                    <n-icon :component="CheckmarkCircle" />
                    {{ currentBatchIsMulti ? currentBatchTitle : statusLabel('done') }}
                    <span v-if="previewTrackCount">· {{ t('separate.stemCount', { count: previewTrackCount }) }}</span>
                  </h2>
                  <p v-if="!currentBatchIsMulti" :title="currentTask.input">{{ currentTaskFileName }} · {{ currentTaskDuration }}</p>
                  <p v-else-if="!previewTrackCount" :title="currentTaskOutputPath">{{ currentTaskOutputSummary }}</p>
                </div>
                <n-button size="small" secondary :title="currentTaskOutputPath"
                  @click="task.revealPath(currentBatchIsMulti ? currentTaskOutputPath : currentTask.outputs[0]?.path || currentTask.output)">
                  <template #icon><n-icon :component="FolderOutline" /></template>
                  {{ t('separate.openOutput') }}
                </n-button>
              </div>
              <template v-else>
                <div class="stage-hero__top">
                  <h2 class="stage-badge" :class="`stage-badge--${taskPanelState}`">
                    <n-icon :component="taskPanelState === 'failed' ? CloseOutline : PauseOutline" />
                    {{ statusLabel(taskPanelState) }}
                  </h2>
                  <n-button v-if="currentTask.logs.length" text size="small" @click="openCurrentLogs">
                    <template #icon><n-icon :component="TerminalOutline" /></template>
                    {{ t('tasks.logs') }}
                  </n-button>
                </div>
                <div class="stage-hero__title"><p>{{ currentBatchLine }}</p></div>
                <div v-if="terminalMessage" class="result-note">{{ terminalMessage }}</div>
              </template>
              <TaskRecoveryActions v-if="taskPanelState === 'failed'" :tasks="failedBatchTasks" @select-input="beginNextSeparation" />
              <section v-if="taskPanelState === 'done' && previewTrackCount" class="result-preview-panel">
                <div class="result-preview-panel__head">
                  <strong>{{ t('separate.previewTitle') }}</strong>
                  <n-pagination
                    v-if="previewFiles.length > PREVIEW_PAGE_SIZE"
                    v-model:page="previewPage"
                    :page-size="PREVIEW_PAGE_SIZE"
                    :item-count="previewFiles.length"
                    :aria-label="t('separate.previewTitle')"
                    simple size="small"
                  />
                </div>
                <div :key="`${previewJobId}-${previewPage}`" class="preview-output-groups">
                  <div v-for="group in playableOutputGroups" :key="group.taskId" class="preview-output-group">
                    <div v-if="currentBatchIsMulti" class="preview-output-group__head">
                      <strong :title="group.input">{{ getFileName(group.input) }}</strong>
                      <span>{{ t('separate.stemCount', { count: group.outputs.length }) }}</span>
                    </div>
                    <div class="preview-track-list">
                      <div v-for="output in group.outputs" :key="`${group.taskId}:${output.path}`" class="preview-track">
                        <div class="preview-track__title">
                          <strong :title="output.path">{{ getFileName(output.path) }}</strong>
                          <small :title="output.path">{{ output.stem }}</small>
                        </div>
                        <n-button
                          circle
                          secondary
                          size="small"
                          :aria-label="`${playingOutputPath === output.path ? t('common.pause') : t('workbench.playAudio')} · ${getFileName(output.path)}`"
                          @click="toggleOutputPlayback(output)"
                        >
                          <template #icon>
                            <n-icon :component="playingOutputPath === output.path ? PauseOutline : PlayOutline" />
                          </template>
                        </n-button>
                        <n-slider
                          class="preview-track__slider"
                          v-slider-a11y="{ label: t('workbench.playbackPosition') + ' · ' + getFileName(output.path), valueText: formatPlaybackTime(getOutputPlayback(output.path).currentTime) + ' / ' + formatPlaybackTime(getOutputPlayback(output.path).duration) }"
                          :value="getOutputPlayback(output.path).currentTime"
                          :min="0"
                          :max="Math.max(getOutputPlayback(output.path).duration, 1)"
                          :step="0.1"
                          :tooltip="false"
                          @update:value="(value: number) => seekOutput(output.path, value)"
                        />
                        <span class="preview-track__time">
                          {{ formatPlaybackTime(getOutputPlayback(output.path).currentTime) }} / {{ formatPlaybackTime(getOutputPlayback(output.path).duration) }}
                        </span>
                      </div>
                    </div>
                  </div>
                </div>
              </section>
            </div>
            <div class="stage-actions">
              <template v-if="taskPanelState === 'done'">
                <n-dropdown :options="completedActionOptions" placement="top-end" @select="handleCompletedAction">
                  <n-button secondary size="large">
                    {{ t('separate.moreActions') }}
                    <n-icon :component="ChevronDownOutline" />
                  </n-button>
                </n-dropdown>
                <n-button secondary size="large" @click="goToResults">
                  {{ t('separate.viewResults') }}
                </n-button>
                <n-button type="primary" size="large" class="stage-actions__primary" @click="beginNextSeparation">
                  {{ t('separate.newSeparation') }}
                </n-button>
              </template>
              <template v-else-if="taskPanelState === 'failed'">
                <n-button v-if="currentBatchIsMulti" type="primary" size="large" :loading="retryingFailed"
                  :disabled="preparingRerun || !retryableBatchTasks.length" @click="retryFailedBatch">
                  {{ t('taskRecovery.retryFailedItems', { count: retryableBatchTasks.length }) }}
                </n-button>
                <n-button secondary size="large" @click="beginNextSeparation">
                  {{ t('separate.newSeparation') }}
</n-button>
                <n-button v-if="currentTask?.runConfig?.runMode !== 'workflow'" secondary size="large" :title="t('parameterEditor.rerunCurrentHint')"
                  :loading="preparingRerun" :disabled="retryingFailed || (currentBatchIsMulti && !retryableBatchTasks.length)" @click="rerunCurrentParameters">{{ t('parameterEditor.rerunCurrent') }}</n-button>
                <n-button v-if="!currentBatchIsMulti" type="primary" size="large" class="stage-actions__primary" :disabled="preparingRerun" @click="retryCurrentTask">
                  <template #icon><n-icon :component="PlayOutline" /></template>
                  {{ t('common.retry') }}
                </n-button>
              </template>
              <template v-else>
                <n-button secondary size="large" @click="retryCurrentTask">
                  <template #icon><n-icon :component="PlayOutline" /></template>
                  {{ t('separate.runAgain') }}
                </n-button>
                <n-button type="primary" size="large" class="stage-actions__primary" @click="beginNextSeparation">
                  {{ t('separate.newSeparation') }}
                </n-button>
              </template>
            </div>
          </section>

          <section v-else key="ready" class="stage-view stage-view--ready" data-section="target" tabindex="-1">
            <div class="stage-head">
              <div class="stage-head__label">
                <h2 ref="modelPaneHeading" tabindex="-1" data-model-list-fallback>{{ t(runMode === 'workflow' ? 'separate.chooseWorkflow' : 'separate.runTarget') }}</h2>
                <p v-if="runMode === 'workflow'">{{ t('separate.workflowPanelHint') }}</p>
                <p v-else-if="modelPanelHasModels">{{ t('separate.modelPageSummary', { total: filteredDownloadedModels.length }) }}</p>
                <button
                  v-if="selectedModelHidden"
                  class="model-locate"
                  type="button"
                  :title="t('separate.locateSelectedModel', { name: selectedModelName })"
                  :aria-label="t('separate.locateSelectedModel', { name: selectedModelName })"
                  @click="locateModel(selectedModelName)"
                >
                  <n-icon :component="LocateOutline" />
                  <span>{{ t('separate.selectedModel', { name: selectedModelName }) }}</span>
                </button>
              </div>
              <div v-if="runMode === 'model' && modelPanelHasModels" class="view-toggle" role="group" :aria-label="t('models.viewMode')">
                <button
                  type="button"
                  class="view-toggle__button"
                  :class="{ 'view-toggle__button--active': modelListViewMode === 'list' }"
                  :aria-pressed="modelListViewMode === 'list'"
                  :title="t('models.viewList')"
                  @click="modelListViewMode = 'list'"
                >
                  <n-icon :component="ListOutline" />
                </button>
                <button
                  type="button"
                  class="view-toggle__button"
                  :class="{ 'view-toggle__button--active': modelListViewMode === 'card' }"
                  :aria-pressed="modelListViewMode === 'card'"
                  :title="t('models.viewCard')"
                  @click="modelListViewMode = 'card'"
                >
                  <n-icon :component="GridOutline" />
                </button>
              </div>
            </div>

            <transition name="stage-swap" mode="out-in">
              <div v-if="runMode === 'model'" key="model" class="target-pane" :class="{ 'target-pane--ensemble': ensembleEnabled }">
                <template v-if="modelPanelHasModels">
                  <div class="target-toolbar" data-guide="separation-models">
                    <n-input
                      ref="modelSearchInput"
                      :input-props="{ 'aria-label': t('separate.modelSearchPlaceholder'), 'data-section-entry': '' }"
                      v-model:value="modelFilters.search"
                      @update:value="modelFilters.page = 1"
                      clearable
                      :placeholder="t('separate.modelSearchPlaceholder')"
                    >
                      <template #prefix><n-icon :component="SearchOutline" /></template>
                    </n-input>
                    <ModelCategorySelect
                      class="target-toolbar__filter"
                      v-model:value="modelFilters.category"
                      @update:value="modelFilters.page = 1"
                      :options="modelCategoryOptions"
                    />
                    <AppSelect
                      v-model:value="modelListSortMode"
                      class="target-toolbar__sort"
                      :options="modelSortOptions"
                      :aria-label="t('separate.modelSortLabel')"
                    />
                  </div>
                  <div v-if="ensembleEnabled" class="ensemble-summary-bar">
                    <div class="ensemble-summary-bar__info">
                      <button
                        class="ensemble-review"
                        type="button"
                        :disabled="!ensembleModels.length"
                        :aria-pressed="Boolean(reviewFilters)"
                        @click="reviewFilters = reviewFilters ? null : { search: '', category: '', page: 1 }"
                      >
                        <strong>{{ t('separate.ensembleSelectedCount', { count: ensembleModels.length }) }}</strong>
                        <span v-if="ensembleModels.length">{{ t(reviewFilters ? 'separate.backToModels' : 'separate.onlySelectedModels') }}</span>
                      </button>
                      <span v-if="ensembleModels.length">{{ t('separate.ensembleType') }} · {{ ensembleType }}</span>
                    </div>
                    <n-button size="small" secondary :disabled="!ensembleModels.length" @click="showEnsembleModal = true">
                      <template #icon><n-icon :component="SettingsOutline" /></template>
                      {{ t('separate.ensembleConfigure') }}
                    </n-button>
                  </div>
                  <div
                    v-if="pagedDownloadedModels.length"
                    ref="modelListRef"
                    class="target-list target-list--models"
                    :class="`target-list--${modelListViewMode}`"
                    role="listbox"
                    :aria-multiselectable="ensembleEnabled"
                    :aria-label="t('separate.model')"
                  >
                    <button
                      v-for="(item, modelIndex) in pagedDownloadedModels"
                      :key="item.name"
                      type="button"
                      role="option"
                      :tabindex="modelTabStop === item.name ? 0 : -1"
                      @focus="onModelFocus($event, item.name)"
                      @blur="keyboardModelHint = ''"
                      @keydown.esc="keyboardModelHint = ''"
                      @pointerdown="keyboardModelHint = ''"
                      @keydown="onModelOptionKeydown($event, modelIndex)"
                      :aria-selected="selectedModelNames.has(item.name)"
                      class="target-row"
                      :title="`${item.name}\n${categoryLabel(item)} · ${modelMetaLine(item)}`"
                      :aria-label="[item.name, categoryLabel(item), modelMetaLine(item), modelNote(item.name)].filter(Boolean).join(' · ')"
                      :aria-description="modelsWithoutStems.includes(item.name) ? t('separate.noAvailableStems') : undefined"
                      :class="{ 'target-row--active': selectedModelNames.has(item.name) }"
                      @click="handleSelectModel(item)"
                      @contextmenu.stop.prevent="openSeparateContextMenu($event, 'model', item)"
                    >
                      <span v-if="ensembleEnabled" class="target-row__check" aria-hidden="true">
                        <n-icon v-if="selectedModelNames.has(item.name)" :component="Checkmark" />
                      </span>
                      <span v-else class="target-row__radio"></span>
                      <n-popover
                        v-if="modelListViewMode === 'card' && keyboardModelHint === item.name"
                        trigger="manual" :show="true" :animated="false" placement="bottom-start"
                        style="max-width: min(440px, 85vw); overflow-wrap: anywhere; pointer-events: none"
                      >
                        <template #trigger><span class="model-hint-anchor" aria-hidden="true"></span></template>
                        <strong>{{ item.name }}</strong>
                        <div>{{ modelTargetSummary(item, true) }}</div>
                      </n-popover>
                      <span class="target-row__body">
                        <span class="target-row__name">
                          <span v-for="(part, i) in modelNameParts(item.name)" :key="i">{{ part }}</span>
                        </span>
                        <span class="target-row__meta">
                          <span v-if="modelsWithoutStems.includes(item.name)" class="target-row__tag target-row__tag--missing">
                            {{ t('separate.noAvailableStems') }}
                          </span>
                          <span v-else class="target-row__tag">{{ categoryLeafLabel(item) }}</span>
                          <span class="target-row__desc">{{ modelListViewMode === 'list' ? modelTargetSummary(item) : modelArchitectureLabel(item) }}</span>
                          <span v-if="modelListViewMode === 'list'" class="target-row__usage">{{ t('models.useCountValue', { count: modelUseCount(item.name) }) }}</span>
                        </span>
                        <!-- Shown because it is searchable: matching on text the user cannot see
                             would make the result list look wrong. -->
                        <span
                          v-if="modelNote(item.name)"
                          class="target-row__note"
                          :title="modelNote(item.name)"
                        >{{ modelNote(item.name) }}</span>
                      </span>
                    </button>
                  </div>
                  <div v-else class="stage-empty">
                    <div class="stage-empty__glyph"><n-icon :component="SearchOutline" /></div>
                    <strong>{{ t('separate.modelSearchEmpty') }}</strong>
                  </div>
                  <div v-if="filteredDownloadedModels.length > modelPageSize" class="model-pagination">
                    <n-pagination
                      :page-slot="5"
                      v-model:page="modelFilters.page"
                      v-model:page-size="modelPageSize"
                      :item-count="filteredDownloadedModels.length"
                      :page-sizes="modelPageSizeOptions"
                      show-size-picker
                      size="small"
                    />
                  </div>
                  <div v-if="selectedModelName && !modelDownloaded" class="stage-alert">
                    {{ t('separate.startHintModelMissing') }}
                  </div>
                </template>
                <div v-else class="stage-empty" :class="{ 'stage-empty--loading': modelPanelLoading }">
                  <div class="stage-empty__glyph">
                    <n-spin v-if="modelPanelLoading" size="medium" />
                    <n-icon v-else :component="CubeOutline" />
                  </div>
                  <strong>{{ modelPanelLoading ? t('separate.modelPanelLoadingTitle') : t('separate.modelPanelEmptyTitle') }}</strong>
                  <p>{{ modelPanelLoading ? t('separate.modelPanelLoadingDesc') : t('separate.modelPanelEmptyDesc') }}</p>
                  <ModelPreparationPanel v-if="!modelPanelLoading" />
                </div>
              </div>

              <div v-else key="workflow" class="target-pane">
                <div class="target-toolbar target-toolbar--single">
                  <n-input
                    v-model:value="workflowSearch"
                    :input-props="{ 'aria-label': t('separate.workflowSearchPlaceholder'), 'data-section-entry': '' }"
                    clearable
                    :placeholder="t('separate.workflowSearchPlaceholder')"
                  >
                    <template #prefix><n-icon :component="SearchOutline" /></template>
                  </n-input>
                </div>
                <div v-if="filteredWorkflows.length" class="target-list" role="list" :aria-label="t('separate.workflow')">
                  <div v-for="item in filteredWorkflows" :key="item.id" class="workflow-target-item" role="listitem">
                  <button
                    type="button"
                    :aria-pressed="requiresWorkbench(item) ? undefined : selectedWorkflowId === item.id"
                    :aria-label="requiresWorkbench(item) ? `${item.name} · ${t('separate.openWorkflowPage')}` : item.name"
                    :aria-disabled="Boolean(workflowIssue(item)) && !requiresWorkbench(item)"
                    :title="workflowIssue(item) || item.name"
                    class="target-row workflow-target"
                    :class="{
                      'target-row--active': selectedWorkflowId === item.id && !workflowIssue(item),
                      'target-row--unavailable': Boolean(workflowIssue(item)),
                      'workflow-target--restricted': requiresWorkbench(item),
                    }"
                    @click="selectRunnableWorkflow(item)"
                    @contextmenu.stop.prevent="openSeparateContextMenu($event, 'workflow', item)"
                  >
                    <n-icon v-if="requiresWorkbench(item)" :component="OpenOutline" />
                    <span v-else class="target-row__radio"></span>
                    <span class="target-row__body">
                      <span class="target-row__heading">
                        <span class="target-row__name" :title="item.name">{{ item.name }}</span>
                        <span v-if="workflowIssue(item)" class="target-row__unavailable">
                          {{ t(requiresWorkbench(item) ? 'separate.workflowPageRequired' : 'separate.workflowUnavailable') }}
                        </span>
                      </span>
                      <span class="target-row__meta">
                        <span class="target-row__tag">{{ t('separate.workflow') }}</span>
                        <span v-if="workflowIssue(item)" class="target-row__issue">{{ workflowIssueSummary(item) }}</span>
                        <span v-else class="target-row__desc">{{ resolveWorkflowDescription(item) || t('separate.workflowNoDescription') }}</span>
                      </span>
                    </span>
                  </button>
                  <n-button class="workflow-target-info" quaternary circle size="small" :aria-label="`${t('workflows.viewFullDescription')} · ${item.name}`" :title="t('workflows.viewFullDescription')" @click.stop="openWorkflowDescription(item)"><template #icon><n-icon :component="InformationCircleOutline" /></template></n-button>
                  </div>
                </div>
                <div v-else-if="workflows.length" class="stage-empty">
                  <div class="stage-empty__glyph"><n-icon :component="SearchOutline" /></div>
                  <strong>{{ t('workflows.noMatchTitle') }}</strong>
                  <p>{{ t('workflows.noMatchHint') }}</p>
                </div>
                <div v-else class="stage-empty">
                  <div class="stage-empty__glyph"><n-icon :component="GitNetworkOutline" /></div>
                  <strong>{{ t('separate.workflowEmptyTitle') }}</strong>
                  <p>{{ t('separate.workflowEmptyDesc') }}</p>
                  <n-button secondary @click="router.push('/workflows')">
                    {{ t('separate.workflowCreateAction') }}
                  </n-button>
                </div>
              </div>
            </transition>

            <footer class="launch-bar" :class="`launch-bar--${launchTone}`" data-section="submit" tabindex="-1">
              <div class="launch-bar__status">
                <span class="launch-bar__glyph"><n-icon :component="launchTone === 'ready' ? CheckmarkCircle : InformationCircleOutline" /></span>
                <div class="launch-bar__text" role="status">
                  <strong :title="launch.hint">{{ launch.hint }}</strong>
                  <span v-if="willRetryTracks">{{ t('separate.trackRetryHint') }}</span>
                  <span v-else-if="launch.action === 'start' || launch.action === 'output'" :title="outputSummaryPath">{{ outputLocation }}</span>
                </div>
              </div>
              <div class="launch-bar__actions">
                <n-button quaternary class="launch-bar__reveal" :aria-label="t('separate.openOutput')" :title="t('separate.openOutput')" @click="task.revealPath(currentTask?.outputs[0]?.path || normalizedOutputDir)">
                  <template #icon><n-icon :component="OpenOutline" /></template>
                  {{ t('separate.openOutput') }}
                </n-button>
                <n-button type="primary" size="large" class="launch-bar__go" data-section-entry data-guide="start-separation"
                  :data-action="launch.action" :loading="submittingJob" :disabled="inputLocked || launch.action === 'wait'" @click="handleLaunch">
                  <template #icon><n-icon :component="launchIcon" /></template>
                  {{ launch.label }}
                </n-button>
              </div>
            </footer>
          </section>
        </transition>
      </div>
    </div>

    <n-dropdown
      placement="bottom-start"
      trigger="manual"
      :x="contextMenuX"
      :y="contextMenuY"
      :options="contextMenuOptions"
      :show="contextMenuVisible"
      @clickoutside="closeSeparateContextMenu"
      @select="handleSeparateContextMenuSelect"
    />

    <n-modal
      :show="showModelNoteEditor"
      @update:show="handleModelNoteEditorUpdate"
    >
      <n-card :aria-label="t('models.editNote')"
        class="separate-note-modal"
        :title="t('models.editNote')"
        :bordered="false"
        closable
        role="dialog"
        aria-modal="true"
        @close="closeModelNoteEditor"
      >
        <div v-if="noteEditorModel" class="separate-note-modal__body">
          <strong class="separate-note-modal__name">{{ noteEditorModel.name }}</strong>
          <n-input
            v-model:value="noteDraft"
            type="textarea"
            :autosize="{ minRows: 4, maxRows: 8 }"
            clearable
            :maxlength="240"
            show-count
            :placeholder="t('models.notePlaceholder')"
          />
        </div>
        <template #footer>
          <div class="separate-note-modal__footer">
            <n-button secondary @click="closeModelNoteEditor">{{ t('common.cancel') }}</n-button>
            <n-button type="primary" :disabled="!noteEditorModel" @click="saveModelNote">{{ t('common.save') }}</n-button>
          </div>
        </template>
      </n-card>
    </n-modal>

    <n-modal
      :show="showWorkflowMetaEditor"
      :mask-closable="!workflowMetaClosing" :close-on-esc="!workflowMetaClosing"
      @update:show="handleWorkflowMetaEditorUpdate"
      @after-enter="focusWorkflowDescription"
    >
      <n-card
        class="separate-workflow-meta-modal"
        :title="t('workflows.settingsTitle')"
        :aria-label="t('workflows.settingsTitle')"
        :bordered="false"
        :closable="!workflowMetaClosing"
        role="dialog"
        aria-modal="true"
        @close="closeWorkflowMetaEditor()"
      >
        <div v-if="workflowMetaEditor" class="separate-workflow-meta-modal__body">
          <p class="text-sm text-muted">{{ t('workflows.settingsAutosave') }}</p>
          <label class="separate-workflow-meta-modal__field">
            <span>{{ t('workflows.name') }}</span>
            <n-input
              v-model:value="workflowNameDraft"
              :disabled="workflowMetaSaving || workflowMetaClosing"
              :placeholder="t('workflows.namePlaceholder')"
              maxlength="120"
              show-count
              @blur="saveWorkflowMeta" @keydown.enter="(event: KeyboardEvent) => (event.target as HTMLElement)?.blur()"
            />
          </label>
          <WorkflowDescriptionEditor v-if="showWorkflowMetaEditor && workflowMetaCurrent" :key="workflowMetaCurrent.id" ref="workflowDescriptionEditor" :workflow-id="workflowMetaCurrent.id" :disabled="workflowMetaClosing" @keep-draft="closeWorkflowMetaEditor(true)" />
        </div>
        <template #footer>
          <div class="separate-workflow-meta-modal__footer">
            <n-button secondary :disabled="workflowMetaClosing" @click="closeWorkflowMetaEditor()">
              {{ t('common.close') }}
            </n-button>
          </div>
        </template>
      </n-card>
    </n-modal>

    <WorkflowDescriptionDialog v-model:show="workflowDescriptionOpen" :workflow-id="workflowDescriptionId" @edit="editWorkflowDescriptionFromReader" @after-leave="afterWorkflowDescriptionReaderLeave" />

    <n-modal v-model:show="showEnsembleModal" :mask-closable="true">
      <n-card :aria-label="t('separate.ensembleConfigureTitle')"
        class="ensemble-modal"
        :title="t('separate.ensembleConfigureTitle')"
        :bordered="false"
        closable
        role="dialog"
        aria-modal="true"
        @close="showEnsembleModal = false"
      >
        <div class="ensemble-modal__intro">
          <span>{{ t('separate.ensembleHint') }}</span>
          <strong>{{ t('separate.ensembleSelectedCount', { count: ensembleModels.length }) }}</strong>
        </div>
        <div class="ensemble-config__fields">
          <label>
            <span>{{ t('separate.ensembleStem') }}</span>
            <n-input v-model:value="ensembleStem" :placeholder="t('separate.ensembleStemPlaceholder')" />
          </label>
          <label>
            <span>{{ t('separate.ensembleType') }}</span>
            <AppSelect :aria-label="t('separate.ensembleType')" v-model:value="ensembleType" :options="ensembleTypeOptions" />
          </label>
        </div>
        <n-divider title-placement="left">{{ t('separate.ensembleWeights') }}</n-divider>
        <div class="ensemble-modal__weights">
          <div v-for="name in ensembleModels" :key="name" class="ensemble-modal__weight">
            <span class="ensemble-modal__model-name" :title="name">{{ name }}</span>
            <AppSelect :aria-label="`${name} · ${t('separate.ensembleModelStemPlaceholder')}`"
              v-model:value="ensembleModelStems[name]"
              size="small"
              :options="ensembleStemOptionsByModel[name] || []"
              :placeholder="t('separate.ensembleModelStemPlaceholder')"
              :disabled="!(ensembleStemOptionsByModel[name] || []).length"
            />
            <n-slider v-slider-a11y="{ label: name + ' · ' + t('separate.ensembleWeights'), valueText: (ensembleWeights[name] ?? 0).toLocaleString(locale, { maximumFractionDigits: 6 }) }" v-model:value="ensembleWeights[name]" :min="0" :max="1" :step="0.05" />
            <n-input-number v-number-a11y="name + ' · ' + t('separate.ensembleWeights')" v-model:value="ensembleWeights[name]" class="ensemble-modal__weight-input" size="small" :min="0" :max="1" :step="0.05" />
          </div>
        </div>
        <template #footer>
          <n-button type="primary" @click="showEnsembleModal = false">{{ t('common.close') }}</n-button>
        </template>
      </n-card>
    </n-modal>

    <n-modal v-model:show="showSettingsDrawer" :auto-focus="runMode !== 'model'" @after-enter="handleSettingsAfterEnter">
      <InferenceParameterLesson
        v-if="parameterHelpPage !== null" :topic="helpTopics[parameterHelpPage]!" :topics="helpTopics" :progress="`${parameterHelpPage + 1} / ${helpTopics.length}`"
        :close-label="t('parameterHelp.backToParameters')" :next-label="parameterHelpPage === helpTopics.length - 1 ? t('parameterHelp.done') : undefined"
        @select="topic => parameterHelpPage = helpTopics.indexOf(topic)"
        @close="parameterHelpPage = null" @previous="parameterHelpPage > 0 ? parameterHelpPage-- : parameterHelpPage = null"
        @next="parameterHelpPage < helpTopics.length - 1 ? parameterHelpPage++ : parameterHelpPage = null"
      />
      <InferenceSettingsCard
        v-else
        ref="settingsCardRef"
        :presets="showParameterPresets ? INFERENCE_PRESETS : undefined"
        :active-preset="selectedParameterPreset" :presets-disabled="parameterPresetsDisabled"
        :tta="parameterDraftMode === 'custom' ? parameterDraftTta === true : undefined"
        :tta-disabled="applyingParameters" :tta-guided="guidedParameter?.id === 'tta'"
        :reset-disabled="!canResetParameterDraft" :applying="applyingParameters"
        :apply-disabled="runMode === 'model' && (parameterMetadataLoading || !!parameterMetadataError || !!pendingLegacy || parameterDraftResolution.issues.length > 0)"
        @close="showSettingsDrawer = false"
        @preset="applyParameterPreset" @update:tta="(value: boolean) => parameterDraftTta = value"
        @reset="resetParameterDraft" @apply="applyParameters"
      >
        <template #source>
          <n-radio-group class="parameter-source-switch" :value="parameterDraftMode" name="inference-parameter-source" size="small" :disabled="applyingParameters" :aria-label="t('parameterEditor.parameterSource')" @update:value="(value: 'model' | 'custom') => parameterDraftMode = value">
            <n-radio-button value="model">{{ t('parameterEditor.followModel') }}</n-radio-button>
            <n-radio-button value="custom">{{ t('parameterEditor.source.custom') }}</n-radio-button>
          </n-radio-group>
          <n-button quaternary circle size="small" :aria-label="t('parameterHelp.label')" @click="openParameterHelp"><n-icon :component="InformationCircleOutline" /></n-button>
        </template>
        <template #context>
          <p>{{ t(parameterDraftMode === 'model' ? 'parameterEditor.followHint' : 'parameterEditor.modeHint') }}</p>
          <n-button v-if="runMode === 'model' && parameterDraftMode === 'model' && parameterReferenceModel" text type="primary" size="tiny" class="parameter-model-link" :disabled="applyingParameters" @click="editModelParameters">{{ t('parameterEditor.editModelSettings') }}<template #icon><n-icon :component="OpenOutline" /></template></n-button>
        </template>
        <n-alert v-if="pendingLegacy" type="warning" :bordered="false">
          {{ t('parameterEditor.migrationHint') }}
          <div v-if="legacyPreview" class="parameter-migration-values">
            <n-table size="small" :bordered="false" :single-line="false">
              <thead><tr><th>{{ t('parameterEditor.batch.columnField') }}</th><th>{{ t('parameterEditor.migrationCurrent') }}</th><th>{{ t('parameterEditor.migrationPrevious') }}</th><th>{{ t('parameterEditor.migrationAfter') }}</th></tr></thead>
              <tbody><tr v-for="row in legacyComparison" :key="row.key"><td>{{ row.key }}</td><td>{{ legacyValue(row.current) }}</td><td>{{ legacyValue(row.old) }}</td><td>{{ legacyValue(row.after) }}</td></tr></tbody>
            </n-table>
            <p v-if="legacyPreview.imported.issues.length">{{ t('parameterEditor.modelLibrary.draftInvalid') }}</p>
          </div>
          <n-space>
            <n-button size="small" :disabled="applyingParameters" @click="resolveLegacy('keep')">{{ t('parameterEditor.keepModelSettings') }}</n-button>
            <n-button size="small" :disabled="applyingParameters || parameterMetadataLoading || !legacyPreview || legacyPreview.imported.issues.length > 0" @click="resolveLegacy('import')">{{ t('parameterEditor.importLegacy') }}</n-button>
          </n-space>
        </n-alert>
        <n-alert v-if="parameterMetadataError" type="error" :bordered="false">{{ parameterMetadataError }}</n-alert>
        <InferenceParameterFields
          v-if="runMode === 'model' || parameterDraftMode === 'custom'"
          :metadata="settingsParameterModel?.inferenceParamMeta?.resolution"
          :workflow-families="runMode === 'workflow' && !settingsParameterModel?.inferenceParamMeta?.resolution ? workflowFamilies : undefined"
          :library="model.getModelInferenceOverrides(settingsParameterModel?.name || '')"
          :mode="parameterDraftMode" v-model:intent="parameterDraftIntent"
          :loading="parameterMetadataLoading" :disabled="applyingParameters"
        />
        <template #output>
          <section class="settings-output">
            <div class="settings-subhead">
              <h3>{{ runMode === 'model' ? t('parameterEditor.runtimeGroup') : `${t('separate.audioQualityTitle')} · ${formatLabel}` }}</h3>
              <span v-if="runMode === 'workflow'">{{ t(hasM4aOutput
                ? 'separate.audioQualityEditable' : 'separate.workflowAudioQualityHint') }}</span>
            </div>
            <div v-if="runMode === 'model' || hasM4aOutput" class="settings-list">
              <div v-if="runMode === 'model' && effectiveFormat === 'wav'" class="settings-row field-block" data-parameter-guide="wavBitDepth" :class="{ 'parameter-guide-target--active': guidedParameter?.id === 'wavBitDepth' }">
                <label for="separate-wav-bit-depth">{{ t('audio.wavBitDepth') }}</label>
                <AppSelect id="separate-wav-bit-depth" v-model:value="audioDraft.wavBitDepth" size="small" :label="t('audio.wavBitDepth')" :options="wavBitDepthOptions" :disabled="applyingParameters" />
              </div>
              <div v-if="runMode === 'model' && effectiveFormat === 'flac'" class="settings-row field-block" data-parameter-guide="flacBitDepth" :class="{ 'parameter-guide-target--active': guidedParameter?.id === 'flacBitDepth' }">
                <label for="separate-flac-bit-depth">{{ t('audio.flacBitDepth') }}</label>
                <AppSelect id="separate-flac-bit-depth" v-model:value="audioDraft.flacBitDepth" size="small" :label="t('audio.flacBitDepth')" :options="flacBitDepthOptions" :disabled="applyingParameters" />
              </div>
              <div v-if="runMode === 'model' && effectiveFormat === 'mp3'" class="settings-row field-block" data-parameter-guide="mp3BitRate" :class="{ 'parameter-guide-target--active': guidedParameter?.id === 'mp3BitRate' }">
                <label for="separate-mp3-bit-rate">{{ t('audio.mp3BitRate') }}</label>
                <AppSelect id="separate-mp3-bit-rate" v-model:value="audioDraft.mp3BitRate" size="small" :label="t('audio.mp3BitRate')" :options="mp3BitRateOptions" :disabled="applyingParameters" />
              </div>
              <div v-if="hasM4aOutput" class="settings-row field-block" data-parameter-guide="m4aBitRate" :class="{ 'parameter-guide-target--active': guidedParameter?.id === 'm4aBitRate' }">
                <label for="separate-m4a-bit-rate">{{ t('audio.m4aBitRate') }}</label>
                <AppSelect id="separate-m4a-bit-rate" v-model:value="audioDraft.m4aBitRate" size="small" :label="t('audio.m4aBitRate')" :options="bitRateOptions" :disabled="applyingParameters" />
              </div>
              <div v-if="hasM4aOutput" class="settings-row field-block" data-parameter-guide="m4aCodec" :class="{ 'parameter-guide-target--active': guidedParameter?.id === 'm4aCodec' }">
                <label for="separate-m4a-codec">{{ t('audio.m4aCodec') }}</label>
                <AppSelect id="separate-m4a-codec" v-model:value="audioDraft.m4aCodec" size="small" :label="t('audio.m4aCodec')" :options="m4aCodecOptions" :disabled="applyingParameters" />
              </div>
            </div>
          </section>
        </template>
        <template #overlay>
          <ParameterFieldGuide v-if="guidedParameter" ref="fieldGuideRef" :parameter="guidedParameter" :target="guideTarget" />
        </template>
        <template #footer-hint>
          <div v-if="settingsCanScroll" class="settings-scroll-hint" aria-hidden="true">{{ t('parameterEditor.scrollMore') }}<n-icon :component="ChevronDownOutline" /></div>
        </template>
      </InferenceSettingsCard>
    </n-modal>
    <n-modal v-model:show="showNamingModal" style="width:var(--modal-width-sm)">
      <n-card :aria-label="t('separate.namingModalTitle')"
        class="naming-modal"
        :title="t('separate.namingModalTitle')"
        :bordered="false"
        closable
        role="dialog"
        aria-modal="true"
        @close="showNamingModal = false"
      >
        <div class="naming-modal__content">
          <div class="naming-section naming-section--main">
            <div class="naming-section__head">
              <strong>{{ t('separate.namingTemplate') }}</strong>
              <span>{{ t('separate.namingTemplateHint') }}</span>
            </div>
            <n-input
              ref="namingTemplateInputRef"
              v-model:value="outputNamingTemplate"
              placeholder="%index%_%filename%_%stem%"
            />
            <div class="naming-preview-inline">
              <span>{{ t('separate.namingPreview') }}</span>
              <div v-for="row in outputNamingPreviewParts" :key="row.key" class="naming-preview-file">
                <span
                  v-for="(part, partIndex) in row.parts"
                  :key="`${row.key}-${partIndex}`"
                  class="naming-preview-part"
                  :class="`naming-preview-part--${part.token.replace(/[%_]/g, '')}`"
                >{{ part.text }}</span>
              </div>
            </div>
          </div>

          <div class="naming-section">
            <div class="naming-section__head">
              <strong>{{ t('separate.namingVariables') }}</strong>
              <span>{{ t('separate.namingVariablesHint') }}</span>
            </div>
            <div class="token-grid">
              <button
                v-for="token in namingTokens"
                :key="token.value"
                type="button"
                class="token-chip"
                :title="token.value"
                @click="insertNamingToken(token.value)"
              >
                <span>{{ token.label }}</span>
                <code>{{ token.value }}</code>
              </button>
            </div>
          </div>

          <div v-if="usesIndexToken" class="naming-section">
            <div class="naming-section__head">
              <strong>{{ t('separate.namingNumberOrder') }}</strong>
              <span>{{ t('separate.namingNumberOrderHint') }}</span>
            </div>
            <div v-if="orderedOutputStems.length" class="stem-order-list">
              <div
                v-for="(stem, index) in orderedOutputStems"
                :key="stem"
                class="stem-order-row"
                :class="{ 'stem-order-row--dragging': draggedStemIndex === index }"
                @pointerdown="onStemPointerDown($event, index)"
                @pointermove="onStemPointerMove"
                @pointerup="finishStemPointerDrag"
                @pointercancel="finishStemPointerDrag"
              >
                <n-icon :component="ReorderFourOutline" />
                <span>{{ padNumber(index + 1) }}</span>
                <strong>{{ stem }}</strong>
                <div class="stem-order-row__actions">
                  <n-button quaternary circle size="tiny" :disabled="index === 0" :title="t('separate.moveUp')" @click="moveStem(index, index - 1)">
                    <template #icon><n-icon :component="ChevronUpOutline" /></template>
                  </n-button>
                  <n-button quaternary circle size="tiny" :disabled="index === orderedOutputStems.length - 1" :title="t('separate.moveDown')" @click="moveStem(index, index + 1)">
                    <template #icon><n-icon :component="ChevronDownOutline" /></template>
                  </n-button>
                </div>
              </div>
            </div>
            <n-empty v-else size="small" :description="t('separate.namingNoStems')" />
          </div>
          <div v-else class="naming-section naming-section--muted">
            {{ t('separate.namingNumberOrderDisabled') }}
          </div>
        </div>

        <template #footer>
          <div class="drawer-footer">
            <n-button secondary @click="resetOutputNaming">{{ t('separate.namingReset') }}</n-button>
            <n-button type="primary" @click="showNamingModal = false">{{ t('common.close') }}</n-button>
          </div>
        </template>
      </n-card>
    </n-modal>
    <n-modal v-model:show="showLogModal" style="width:var(--modal-width-lg)">
      <n-card :aria-label="currentTask ? `${currentTaskFileName} - ${t('tasks.logs')}` : t('tasks.logs')"
        class="task-log-modal"
        :title="currentTask ? `${currentTaskFileName} - ${t('tasks.logs')}` : t('tasks.logs')"
        :bordered="false"
        size="small"
        role="dialog"
        aria-modal="true"
      >
        <TaskLogConsole :lines="currentTask?.logs || []" />
        <template v-if="currentTask" #footer>
          <div class="task-log-progress" :class="`task-log-progress--${currentTask.status}`">
            <div class="task-log-progress__row">
              <div
                class="task-log-progress__rail"
                :class="{ 'task-log-progress__rail--indeterminate': logProgressIndeterminate }"
                role="progressbar"
                :aria-label="statusLabel(currentTask.status)"
                :aria-valuenow="logProgressIndeterminate ? undefined : logProgressPercent"
                :aria-valuetext="[logProgressPercent === undefined ? '' : logProgressPercent + '%', statusLabel(currentTask.status), progressDetail(currentTask)].filter(Boolean).join(' · ')"
                :aria-valuemin="0"
                :aria-valuemax="100"
              >
                <span :style="{ width: logProgressIndeterminate ? '35%' : `${logProgressPercent ?? 0}%` }" />
              </div>
              <span v-if="logProgressPercent !== undefined" class="task-log-progress__percentage">{{ logProgressPercent }}%</span>
            </div>
            <div class="task-log-progress__details">
              <strong>{{ statusLabel(currentTask.status) }}</strong>
              <span v-if="progressDetail(currentTask)" :title="progressDetail(currentTask)">{{ progressDetail(currentTask) }}</span>
              <span :title="t('tasks.progressElapsed', { duration: currentTaskDuration })">{{ t('tasks.progressElapsed', { duration: currentTaskDuration }) }}</span>
              <span v-if="logProgressUpdateLabel" :title="logProgressUpdateLabel">{{ logProgressUpdateLabel }}</span>
            </div>
          </div>
        </template>
      </n-card>
    </n-modal>
  </div>
</template>


<style scoped>
.task-log-modal { max-height: calc(100dvh - 48px); }
.task-log-modal :deep(.n-card__content) { min-height: 0; overflow: hidden; display: flex; flex-direction: column; }
.task-log-modal :deep(.log-console) { min-height: 0; }
.task-log-modal :deep(.n-card-header),
.task-log-modal :deep(.n-card__footer) { flex-shrink: 0; }
.task-log-progress { display: grid; gap: 7px; font-variant-numeric: tabular-nums; }
.task-log-progress__row { display: flex; align-items: center; gap: 10px; min-height: 14px; }
.task-log-progress__percentage { flex-shrink: 0; min-width: 3ch; text-align: right; color: var(--on-surface-muted); font-size: 12px; }
.task-log-progress__rail { flex: 1; min-width: 0; height: 5px; overflow: hidden; border-radius: 999px; background: var(--surface-2); }
.task-log-progress__rail > span { display: block; height: 100%; border-radius: inherit; background: var(--primary); transition: width 180ms ease; }
.task-log-progress--failed .task-log-progress__rail > span { background: var(--danger, #d94848); }
.task-log-progress--cancelled .task-log-progress__rail > span { background: var(--warning, #d69e2e); }
.task-log-progress--done .task-log-progress__rail > span { background: var(--success, #18a058); }
.task-log-progress__rail--indeterminate > span { animation: task-log-progress-loading 1.8s ease-in-out infinite; }
.task-log-progress__details { display: flex; align-items: center; gap: 12px; min-width: 0; color: var(--on-surface-muted); font-size: 12px; line-height: 1.6; }
.task-log-progress__details > strong { flex-shrink: 0; }
.task-log-progress__details > span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
@keyframes task-log-progress-loading {
  from { transform: translateX(-100%); }
  to { transform: translateX(300%); }
}
@media (prefers-reduced-motion: reduce) {
  .task-log-progress__rail > span { animation: none; transition: none; }
}

/* ============ Workstation shell ============ */
.separate-page {
  max-width: var(--page-max-width);
  margin: 0 auto;
  height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.console-topbar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 20px;
}

.console-topbar h1 {
  margin: 0;
  font-size: 19px;
  font-weight: 600;
  letter-spacing: -0.02em;
  line-height: 1.2;
}

.console-topbar .mode-switch { margin-right: auto; }
.section-jump {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 7px;
  background: transparent;
  color: var(--on-surface-muted);
  border: 0;
  border-radius: 7px;
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.section-jump:hover, .section-jump:focus-visible { background: var(--surface-2); color: var(--on-surface); }
.section-jump kbd { border: 1px solid var(--outline-strong); padding: 0 4px; border-radius: 4px; font: inherit; }
.section-jump .n-icon { font-size: 12px; }


/* segmented mode switch */
.mode-switch {
  display: inline-flex;
  padding: 3px;
  border-radius: 12px;
  background: color-mix(in srgb, var(--surface-2) 60%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--outline) 90%, transparent);
}

.mode-switch :deep(.n-radio-button) {
  height: 30px;
  line-height: 30px;
  padding: 0 16px;
  border: 0;
  border-radius: 9px;
  background: transparent;
  font-size: 12.5px;
  color: var(--on-surface-muted);
  transition: color 160ms ease, background 200ms ease, box-shadow 200ms ease;
}

.mode-switch :deep(.n-radio-group__splitor) { display: none; }
.mode-switch :deep(.n-radio-button__state-border) { display: none; }

.mode-switch :deep(.n-radio-button--checked) {
  color: var(--on-surface);
  background: var(--segment-active);
  box-shadow:
    0 1px 2px rgba(0,0,0,0.28),
    inset 0 0 0 1px color-mix(in srgb, var(--primary-border) 40%, transparent);
}

/* ============ Console grid: rail + stage ============ */
.console {
  flex: 1 1 auto;
  min-height: 0;
  display: grid;
  /* The rail grows with the window instead of staying at 480px: on a wide screen a fixed rail
     leaves the input panel cramped next to a stage several times its width. The cap keeps it from
     taking over once the stage has all the room it needs. */
  grid-template-columns: minmax(420px, 0.42fr) minmax(0, 1fr);
  gap: 16px;
}

.console__rail {
  min-width: 0;
  min-height: 0;
  display: grid;
  grid-template-rows: minmax(0, 1fr) var(--divider-height) var(--output-height, auto);
}

.rail-divider {
  display: grid;
  place-items: center;
  cursor: row-resize;
  touch-action: none;
  user-select: none;
  border-radius: 6px;
}
.rail-divider::after {
  content: '';
  width: 40px;
  height: 4px;
  border-radius: 2px;
  background: var(--outline-strong);
}
.rail-divider:is(:hover, :focus-visible, :active)::after { background: var(--primary); }
.rail-divider:focus-visible { outline: 2px solid var(--primary); }

.console__stage {
  min-height: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
}

/* ============ Rail cards ============ */
.rail-card {
  min-height: 0;
  display: grid;
  grid-template-rows: auto minmax(0, 1fr);
  gap: 12px;
  min-width: 0;
  padding: 15px 16px;
  border-radius: 15px;
  background: color-mix(in srgb, var(--surface-1) 78%, transparent);
  box-shadow:
    inset 0 0 0 1px color-mix(in srgb, var(--outline) 80%, transparent),
    inset 0 1px 0 rgba(255,255,255,0.03),
    var(--shadow-panel);
}

.rail-card--output {
  min-height: var(--output-min);
  max-height: var(--output-max);
}

.rail-card__head, .rail-card__label {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 10px;
}
.rail-card__label { flex: 1; }

.rail-card__label strong {
  flex: none;
  font-size: 15px;
  font-weight: 600;
  letter-spacing: -0.01em;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.rail-card__label small {
  font-size: 12px;
  color: var(--on-surface-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.rail-card__actions {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.rail-card__actions--input {
  flex: 0 0 auto;
  align-self: center;
  margin-left: auto;
  justify-content: flex-end;
}

.rail-card__clear, .rail-card__more {
  color: var(--on-surface-muted);
  font-size: 12px;
}
.rail-card__clear:hover { color: var(--danger); }
.rail-card__body {
  min-height: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

/* pick buttons */
.picker-buttons {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}

.picker-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  height: 36px;
  border: 0;
  border-radius: 11px;
  background: color-mix(in srgb, var(--surface-2) 62%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--outline) 88%, transparent);
  color: var(--on-surface);
  font-size: 12.5px;
  font-family: inherit;
  cursor: pointer;
  transition: background 150ms ease, box-shadow 150ms ease, transform 120ms ease;
}

.picker-btn .n-icon { font-size: 15px; color: var(--primary-strong); }
.picker-btn:hover:not(:disabled) {
  background: color-mix(in srgb, var(--primary-soft) 26%, var(--surface-2));
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--primary-border) 52%, transparent);
}
.picker-btn:active:not(:disabled) { transform: translateY(1px); }
.picker-btn:disabled { opacity: 0.5; cursor: not-allowed; }

.input-retention-toggle {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--on-surface-muted);
  font-size: 12px;
}

.input-retention-toggle--head {
  flex: 0 0 auto;
  justify-content: flex-end;
  min-width: 0;
  gap: 6px;
  font-size: 11px;
  white-space: nowrap;
}

.input-retention-toggle--head span {
  min-width: 0;
  line-height: 1.25;
  text-align: right;
}

/* dropzone / file list */
.dropzone {
  flex: 1 1 auto;
  min-height: 0;
  border-radius: 13px;
  border: 1px dashed var(--outline-strong);
  background: color-mix(in srgb, var(--surface) 40%, transparent);
  transition: border-color 150ms ease, background 150ms ease, box-shadow 150ms ease;
  overflow: hidden;
}

.dropzone--filled {
  border-style: solid;
  border-color: color-mix(in srgb, var(--outline) 45%, transparent);
}

.dropzone--dragging {
  border-color: var(--primary);
  background: color-mix(in srgb, var(--primary-soft) 18%, var(--surface-1));
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--primary-border) 60%, transparent);
}

.dropzone--clickable { cursor: pointer; }
.dropzone--clickable:hover {
  border-color: color-mix(in srgb, var(--primary) 70%, var(--outline));
  background: color-mix(in srgb, var(--primary-soft) 12%, var(--surface));
}
.dropzone--clickable:hover .dropzone__glyph {
  color: var(--primary);
  background: color-mix(in srgb, var(--primary-soft) 46%, var(--surface-2));
}

.track-probe-note { margin: 0; font-size: 11px; color: var(--on-surface-muted); }

.track-batch {
  display: flex;
  max-height: 58px;
  overflow: auto;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 12px;
  padding: 6px 10px;
  border-radius: 10px;
  font-size: 11px;
  background: color-mix(in srgb, var(--primary-soft) 30%, var(--surface-2));
}

.track-batch__label { color: var(--on-surface-muted); }

.dropzone__empty {
  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 18px;
  text-align: center;
}

button.dropzone__empty {
  border: 0;
  font: inherit;
  color: inherit;
  background: transparent;
  cursor: inherit;
}

.dropzone__glyph {
  width: 44px;
  height: 44px;
  display: grid;
  place-items: center;
  border-radius: 13px;
  font-size: 21px;
  color: var(--primary-strong);
  background: color-mix(in srgb, var(--primary-soft) 34%, var(--surface-2));
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--primary-border) 30%, transparent);
  margin-bottom: 2px;
}

.dropzone__empty strong { font-size: 13px; color: color-mix(in srgb, var(--on-surface) 72%, var(--on-surface-muted)); font-weight: 500; max-width: 240px; }

/* output fields */
.rail-card__body--output {
  gap: 9px;
  overflow-y: auto;
  scrollbar-width: thin;
  overscroll-behavior: contain;
}
.rail-card__body--output > * { flex: none; }
.ofield {
  display: grid;
  grid-template-columns: 60px minmax(0, 1fr);
  align-items: center;
  gap: 7px;
  min-width: 0;
}
.ofield__label {
  font-size: 12px;
  color: var(--on-surface-muted);
  font-weight: 500;
  line-height: 1.25;
}
.ofield--many { grid-template-columns: minmax(0, 1fr); }
.ofield-row .ofield:last-child { grid-template-columns: max-content minmax(0, 1fr); }
.ofield .output-directory-error { grid-column: 1 / -1; margin-top: 0; }

.ofield__heading {
  display: flex;
  min-width: 0;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.stem-count {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 2px;
  border: 0;
  background: transparent;
  font: inherit;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  color: var(--primary-strong);
  white-space: nowrap;
  cursor: pointer;
}
.stem-count:disabled { color: var(--on-surface-muted); cursor: default; }

.stem-selection-actions {
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 5px;
  color: color-mix(in srgb, var(--on-surface-muted) 70%, transparent);
  font-size: 11px;
}

.stem-selection-actions button {
  padding: 0;
  border: 0;
  color: var(--primary-strong);
  background: transparent;
  font: inherit;
  cursor: pointer;
}

.stem-selection-actions button:hover:not(:disabled) {
  color: var(--primary);
  text-decoration: underline;
  text-underline-offset: 2px;
}

.stem-selection-actions button:disabled {
  color: color-mix(in srgb, var(--on-surface-muted) 52%, transparent);
  cursor: default;
}

.ofield__static {
  min-height: 30px;
  display: flex;
  align-items: center;
  padding: 0 11px;
  border-radius: 9px;
  font-size: 12.5px;
  font-weight: 600;
  background: color-mix(in srgb, var(--surface-2) 56%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--outline) 80%, transparent);
}
.ofield__static--muted { font-weight: 400; color: var(--on-surface-muted); }

.ofield-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1.1fr);
  gap: 10px;
  align-items: center;
}

.dir-input {
  display: flex;
  gap: 8px;
}
.dir-input .n-input { flex: 1 1 auto; min-width: 0; }
.dir-input__browse { flex: 0 0 auto; }

.naming-field { margin-top: -2px; }

.naming-summary {
  width: 100%;
  min-width: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  min-height: 32px;
  border: 0;
  border-radius: 9px;
  padding: 6px 10px;
  background: color-mix(in srgb, var(--surface-2) 48%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--outline) 82%, transparent);
  color: var(--on-surface);
  font-family: inherit;
  cursor: pointer;
}

.naming-summary:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.naming-summary span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
}

.naming-summary small {
  flex: 0 0 auto;
  color: var(--primary-strong);
  font-size: 11px;
}

/* save-mode segmented control */
.seg {
  display: inline-flex;
  width: 100%;
  padding: 2px;
  border-radius: 9px;
  background: color-mix(in srgb, var(--surface-2) 46%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--outline) 82%, transparent);
}
.seg--locked { opacity: 0.55; pointer-events: none; }

.seg__btn {
  flex: 1 1 0;
  min-width: 0;
  height: 28px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--on-surface-muted);
  font-family: inherit;
  font-size: 12px;
  cursor: pointer;
  transition: color 140ms ease, background 180ms ease, box-shadow 180ms ease;
}
.seg__btn--active {
  color: var(--on-surface);
  background: var(--segment-active);
  box-shadow:
    0 1px 2px rgba(0,0,0,0.24),
    inset 0 0 0 1px color-mix(in srgb, var(--primary-border) 38%, transparent);
}

.ofield--stems .stem-chips {
  min-width: 0;
  max-height: 108px;
  overflow-y: auto;
  padding: 0;
  overscroll-behavior: contain;
  scrollbar-gutter: stable;
  scrollbar-width: thin;
  scrollbar-color: color-mix(in srgb, var(--on-surface-muted) 44%, transparent) transparent;
}

.ofield--stems .stem-chips::-webkit-scrollbar {
  width: 9px;
}

.ofield--stems .stem-chips::-webkit-scrollbar-track {
  border-radius: 999px;
  background: transparent;
}

.ofield--stems .stem-chips::-webkit-scrollbar-thumb {
  min-height: 28px;
  border: 2px solid transparent;
  border-radius: 999px;
  background: color-mix(in srgb, var(--on-surface-muted) 44%, transparent) padding-box;
}

.ofield--stems .stem-chips::-webkit-scrollbar-thumb:hover {
  background: color-mix(in srgb, var(--primary) 64%, transparent) padding-box;
}

.ofield--stems .stem-chips::-webkit-scrollbar-button,
.ofield--stems .stem-chips::-webkit-scrollbar-corner {
  display: none;
  width: 0;
  height: 0;
  background: transparent;
}

.stem-chips :deep(.n-checkbox-group) {
  display: flex;
  flex-wrap: wrap;
  gap: 7px;
}

.stem-chips :deep(.n-checkbox) {
  max-width: 100%;
  overflow-wrap: anywhere;
  min-height: 28px;
  align-items: center;
  padding: 4px 10px 4px 8px;
  border-radius: 9px;
  background: color-mix(in srgb, var(--surface-2) 52%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--outline) 78%, transparent);
  font-size: 12px;
  transition: background 140ms ease, box-shadow 140ms ease;
}
.stem-chips :deep(.n-checkbox:hover) {
  background: color-mix(in srgb, var(--primary-soft) 22%, var(--surface-2));
}
.stem-chips :deep(.n-checkbox--checked) {
  background: color-mix(in srgb, var(--primary-soft) 34%, var(--surface-2));
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--primary-border) 60%, transparent);
}

/* ============ Launch bar (stage bottom) ============ */
.launch-bar {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 12px 14px;
  border-radius: 15px;
  background:
    linear-gradient(180deg, color-mix(in srgb, var(--primary-soft) 12%, transparent), transparent),
    color-mix(in srgb, var(--surface-2) 34%, transparent);
  box-shadow:
    inset 0 0 0 1px color-mix(in srgb, var(--outline) 84%, transparent),
    inset 0 1px 0 rgba(255,255,255,0.04);
}
.launch-bar--ready {
  box-shadow:
    inset 0 0 0 1px color-mix(in srgb, var(--success) 30%, transparent),
    inset 0 1px 0 rgba(255,255,255,0.04);
}

.launch-bar__status {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 11px;
}

.launch-bar__glyph {
  flex: 0 0 auto;
  width: 34px;
  height: 34px;
  display: grid;
  place-items: center;
  border-radius: 10px;
  font-size: 19px;
  color: var(--success);
  background: color-mix(in srgb, var(--success) 14%, var(--surface-2));
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--success) 32%, transparent);
}
.launch-bar--idle .launch-bar__glyph {
  color: var(--on-surface-muted);
  background: color-mix(in srgb, var(--surface-2) 60%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--outline) 80%, transparent);
}
.launch-bar--review .launch-bar__glyph {
  color: var(--warning);
  background: color-mix(in srgb, var(--warning) 12%, var(--surface-2));
  box-shadow: none;
}
.launch-bar--review .launch-bar__text span { color: var(--danger); }

.launch-bar__text {
  min-width: 0;
  display: grid;
  gap: 1px;
}

.launch-bar__text strong {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  font-size: 14px;
  font-weight: 600;
  overflow: hidden;
  overflow-wrap: anywhere;
}
.launch-bar--idle .launch-bar__text strong { color: var(--on-surface-muted); }

.launch-bar__text span {
  font-size: 12px;
  color: var(--on-surface-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}

.launch-bar__actions {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 10px;
}

.launch-bar__reveal { color: var(--on-surface-muted); }

.launch-bar__go {
  min-width: 156px;
  font-weight: 600;
  box-shadow:
    inset 0 1px 0 rgba(255,255,255,0.2),
    0 12px 28px color-mix(in srgb, var(--primary-glow) 42%, transparent);
}

/* ============ Stage ============ */
.stage-view {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 18px;
  border-radius: 20px;
  background:
    radial-gradient(120% 90% at 50% -10%, color-mix(in srgb, var(--primary-glow) 10%, transparent), transparent 60%),
    color-mix(in srgb, var(--surface-1) 74%, transparent);
  box-shadow:
    inset 0 0 0 1px color-mix(in srgb, var(--outline) 76%, transparent),
    inset 0 1px 0 rgba(255,255,255,0.03),
    var(--shadow-panel);
}

.stage-view--ready { gap: 12px; padding: 15px 16px; border-radius: 15px; }

.stage-view--running {
  box-shadow:
    inset 0 0 0 1px color-mix(in srgb, var(--primary-border) 48%, transparent),
    0 0 0 1px color-mix(in srgb, var(--primary-glow) 16%, transparent),
    var(--shadow-panel);
}
.stage-view--done { box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--success) 40%, transparent), var(--shadow-panel); }
.stage-view--failed { box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--danger) 40%, transparent), var(--shadow-panel); }
.stage-view--cancelled { box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--warning) 40%, transparent), var(--shadow-panel); }

.dark-theme .rail-card,
.dark-theme .stage-view {
  background: var(--surface-1);
}
.dark-theme .rail-card,
.dark-theme .stage-view--ready {
  box-shadow: inset 0 0 0 1px var(--outline);
}
.dark-theme .launch-bar__go { box-shadow: none; }

.stage-swap-enter-active { transition: opacity 260ms cubic-bezier(0.22,1,0.36,1), transform 300ms cubic-bezier(0.22,1,0.36,1); }
.stage-swap-leave-active { transition: opacity 160ms ease, transform 160ms ease; }
.stage-swap-enter-from { opacity: 0; transform: translateY(10px) scale(0.99); }
.stage-swap-leave-to { opacity: 0; transform: translateY(-6px) scale(0.995); }

/* stage: ready target selection */
.stage-head {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.stage-head__label {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
}

.stage-head__label h2 {
  flex: none;
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  letter-spacing: -0.02em;
}

.stage-head__label p {
  margin: 0;
  font-size: 12px;
  color: var(--on-surface-muted);
  line-height: 1.4;
}
.stage-head__label p:has(+ .model-locate) { flex: none; }

.model-locate,
.ensemble-review {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--primary-strong);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.model-locate span {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.model-locate:hover span,
.ensemble-review:hover span { text-decoration: underline; }
.ensemble-review {
  justify-self: start;
  flex-wrap: wrap;
  gap: 2px 10px;
  min-height: 24px;
}
.ensemble-review strong { color: var(--on-surface); }
.ensemble-review:disabled { cursor: default; }

.target-pane {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.view-toggle {
  display: inline-flex;
  flex-shrink: 0;
  padding: 2px;
  border-radius: 8px;
  background: color-mix(in srgb, var(--surface-2) 60%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--outline) 55%, transparent);
}

.view-toggle__button {
  display: grid;
  place-items: center;
  width: 28px;
  height: 24px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--on-surface-muted);
  cursor: pointer;
  font-size: 14px;
  transition: background 150ms ease, color 150ms ease;
}

.view-toggle__button:hover { color: var(--on-surface); }

.view-toggle__button:focus-visible {
  outline: 2px solid var(--primary);
  outline-offset: 2px;
}

.view-toggle__button--active {
  background: var(--segment-active);
  color: var(--primary);
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.12);
}

.model-mode-control {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, auto));
  gap: 2px;
  padding: 3px;
  border: 1px solid var(--outline);
  border-radius: 8px;
  background: color-mix(in srgb, var(--surface-2) 72%, transparent);
}
.model-mode-control__tab {
  min-width: 86px;
  min-width: 0;
  padding: 6px 10px;
  border: 1px solid transparent;
  border-radius: 6px;
  color: var(--on-surface-muted);
  background: transparent;
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
  cursor: pointer;
  transition: background 180ms ease, border-color 180ms ease, color 180ms ease, transform 180ms ease;
}
.model-mode-control__tab:hover { color: var(--on-surface); background: color-mix(in srgb, var(--surface-1) 72%, transparent); }
.model-mode-control__tab:active { transform: translateY(1px); }
.model-mode-control__tab:focus-visible { outline: 2px solid var(--primary); outline-offset: 2px; }
.model-mode-control__tab--active {
  color: var(--on-surface);
  border-color: color-mix(in srgb, var(--primary) 42%, var(--outline));
  background: var(--segment-active);
  box-shadow: 0 1px 4px color-mix(in srgb, var(--primary) 12%, transparent);
}

.target-toolbar {
  flex: 0 0 auto;
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(110px, 21%) minmax(118px, 22%);
  align-items: center;
  gap: 10px;
}
.target-toolbar--single { grid-template-columns: minmax(0, 1fr); }
.target-toolbar__filter,
.target-toolbar__sort { min-width: 0; }

.target-pane--ensemble { gap: 10px; }
.ensemble-summary-bar {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 12px;
}
.ensemble-summary-bar__info { display: flex; align-items: center; flex-wrap: wrap; gap: 2px 16px; min-width: 0; }
.ensemble-summary-bar__info > span,
.ensemble-weights > span { color: var(--on-surface-muted); font-size: 12px; }
.model-pagination {
  display: flex;
  justify-content: flex-end;
  flex: none;
  overflow-x: auto;
}
.model-pagination :deep(.n-pagination) { margin-left: auto; }
.ensemble-config__fields { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 10px; }
.ensemble-config__fields label { display: grid; gap: 5px; }
.ensemble-config__fields label > span { color: var(--on-surface-muted); font-size: 12px; }
.ensemble-weights { display: grid; gap: 5px; max-height: 78px; overflow-y: auto; padding-right: 4px; }
.ensemble-weight { display: grid; grid-template-columns: minmax(0, 1fr) 120px; align-items: center; gap: 10px; }
.separate-note-modal,
.separate-workflow-meta-modal {
  width: min(520px, calc(100vw - 48px));
  border-radius: 18px;
}
.separate-note-modal__body,
.separate-workflow-meta-modal__body {
  display: grid;
  gap: 12px;
  min-width: 0;
}
.separate-note-modal__name {
  overflow: hidden;
  color: var(--on-surface-muted);
  font-size: 12px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.separate-workflow-meta-modal__field {
  display: grid;
  gap: 6px;
  min-width: 0;
}
.separate-workflow-meta-modal__field > span {
  color: var(--on-surface-muted);
  font-size: 12px;
}
.separate-note-modal__body :deep(.n-input),
.separate-workflow-meta-modal__field :deep(.n-input) {
  width: 100%;
  max-width: 100%;
  box-sizing: border-box;
}
.separate-note-modal__footer,
.separate-workflow-meta-modal__footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
.ensemble-modal { width: min(720px, 92vw); }
.ensemble-modal__intro { display: flex; justify-content: space-between; gap: 16px; margin-bottom: 16px; color: var(--on-surface-muted); font-size: 12px; }
.ensemble-modal__intro strong { color: var(--primary-strong); white-space: nowrap; }
.ensemble-modal__weights { display: grid; gap: 12px; max-height: 220px; overflow-y: auto; padding-right: 5px; }
.ensemble-modal__weight { display: grid; grid-template-columns: minmax(130px, 0.9fr) minmax(120px, 0.8fr) minmax(120px, 1fr) 96px; align-items: center; gap: 10px; }
.ensemble-modal__weight-input { width: 96px; }
.ensemble-modal__model-name {
  min-width: 0;
  overflow: hidden;
  color: var(--on-surface);
  font-size: 12px;
  font-weight: 600;
  line-height: 1.35;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.output-directory-error { display: block; margin-top: 5px; color: var(--danger); font-size: 11px; line-height: 1.35; }

.target-list {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  /* Wraps into columns once there is room. A single column of very wide rows wastes the space
     and makes each entry harder to scan, since the name and its tags drift far apart. */
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
  align-content: start;
  gap: 6px;
  padding: 2px;
  padding-right: 6px;
}
.target-list--list {
  grid-template-columns: minmax(0, 1fr);
  gap: 3px;
}

.target-list {
  scrollbar-width: thin;
  scrollbar-color: color-mix(in srgb, var(--on-surface-muted) 44%, transparent) transparent;
}

@supports selector(::-webkit-scrollbar) {
  .target-list {
    scrollbar-width: auto;
    scrollbar-color: auto;
  }
}

.target-list::-webkit-scrollbar {
  width: 9px;
}

.target-list::-webkit-scrollbar-track {
  border-radius: 999px;
  background: transparent;
}

.target-list::-webkit-scrollbar-thumb {
  min-height: 28px;
  border: 2px solid transparent;
  border-radius: 999px;
  background: color-mix(in srgb, var(--on-surface-muted) 44%, transparent) padding-box;
}

.target-list::-webkit-scrollbar-thumb:hover {
  background: color-mix(in srgb, var(--primary) 64%, transparent) padding-box;
}

.target-list::-webkit-scrollbar-button,
.target-list::-webkit-scrollbar-corner {
  display: none;
  width: 0;
  height: 0;
  background: transparent;
}

.target-row {
  display: flex;
  align-items: center;
  gap: 12px;
  width: 100%;
  padding: 11px 14px;
  border-radius: 12px;
  border: 0;
  text-align: left;
  cursor: pointer;
  background: color-mix(in srgb, var(--surface-2) 38%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--outline) 78%, transparent);
  transition: background 150ms ease, box-shadow 150ms ease;
  font-family: inherit;
  color: inherit;
}

.target-row:hover {
  background: color-mix(in srgb, var(--surface-2) 62%, transparent);
  box-shadow: inset 0 0 0 1px var(--outline-strong);
}

.target-row--active {
  background: color-mix(in srgb, var(--surface-2) 82%, var(--surface-1));
  box-shadow: inset 0 0 0 1px var(--outline-strong);
}

.target-row--unavailable,
.target-row--unavailable:hover {
  cursor: not-allowed;
  opacity: 0.72;
  background: color-mix(in srgb, var(--surface-2) 34%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--danger) 24%, var(--outline));
}

.workflow-target { height: 68px; min-width: 0; }
.workflow-target--restricted,
.workflow-target--restricted:hover {
  cursor: pointer;
  opacity: 1;
  box-shadow: inset 0 0 0 1px var(--outline);
}
.workflow-target--restricted:hover { box-shadow: inset 0 0 0 1px var(--primary-border); }
.workflow-target--restricted .target-row__unavailable {
  color: var(--primary-strong);
  background: var(--primary-soft);
}
.workflow-target--restricted .target-row__issue { color: var(--on-surface-muted); }

.target-row__radio,
.target-row__check {
  flex: 0 0 auto;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  box-shadow: inset 0 0 0 1.5px color-mix(in srgb, var(--on-surface-muted) 60%, transparent);
  transition: box-shadow 150ms ease, background 150ms ease;
}
.target-row__check {
  display: grid;
  place-items: center;
  border-radius: 4px;
  font-size: 14px;
}
.target-row--active .target-row__check {
  background: var(--primary);
  color: var(--surface-1);
  box-shadow: none;
}
.target-row--active .target-row__radio {
  background: var(--primary);
  box-shadow:
    inset 0 0 0 1.5px var(--primary),
    inset 0 0 0 4px var(--surface-1);
}

.target-row__body {
  min-width: 0;
  flex: 1;
  display: grid;
  gap: 3px;
}

.target-row__heading {
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 8px;
}

.target-row__name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13.5px;
  font-weight: 600;
  letter-spacing: -0.01em;
}
.target-row--active .target-row__name { color: var(--on-surface); }

.target-row__unavailable {
  flex: 0 0 auto;
  padding: 2px 7px;
  border-radius: 999px;
  color: var(--danger);
  background: color-mix(in srgb, var(--danger) 10%, var(--surface-2));
  font-size: 10px;
  font-weight: 650;
  line-height: 1.35;
}

.target-row__meta {
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 8px;
}

.target-row__tag {
  flex: 0 0 auto;
  max-width: 40%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  padding: 2px 7px;
  border-radius: 7px;
  font-size: 12px;
  color: var(--on-surface-muted);
  background: var(--surface-2);
}
.target-row--active .target-row__tag { color: var(--primary-strong); background: var(--primary-soft); }

.target-row__desc {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11px;
  color: var(--on-surface-muted);
  line-height: 1.4;
}
.workflow-target-item { position: relative; min-width: 0; }
.workflow-target-item .workflow-target { padding-right: 46px; }
.workflow-target-info { position: absolute; top: 50%; right: 10px; transform: translateY(-50%); }

.target-row__issue {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--danger);
  font-size: 10.5px;
  line-height: 1.4;
}

.target-row__usage {
  flex: 0 0 auto;
  font-size: 12px;
  color: var(--on-surface-muted);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

/* The user's own note. Distinguished from the generated meta line by the accent bar, so a row
   with a note reads as annotated rather than as having an extra field. */
.target-row__note {
  display: block;
  min-width: 0;
  margin-top: 3px;
  padding-left: 6px;
  border-left: 2px solid color-mix(in srgb, var(--primary) 55%, transparent);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11px;
  line-height: 1.4;
  color: color-mix(in srgb, var(--on-surface) 72%, transparent);
  text-align: left;
}

.target-list--card .target-row {
  position: relative;
  min-height: 72px;
  gap: 10px;
  padding: 10px 12px;
}
.model-hint-anchor { position: absolute; inset: 0; pointer-events: none; }
.target-list--card .target-row__body { gap: 5px; }
.target-list--card .target-row__name { line-height: 20px; }
.target-list--card .target-row__meta { gap: 9px; }
.target-list--card .target-row__tag {
  max-width: 68%;
  padding-inline: 6px;
  line-height: 18px;
}
.target-list--card .target-row--active .target-row__tag { background: var(--surface-1); }
.target-list--models .target-row--active .target-row__tag--missing {
  background: color-mix(in srgb, var(--danger) 10%, var(--surface-1));
  color: var(--danger);
}
.target-list--card .target-row__desc {
  font-size: 12px;
  line-height: 18px;
}
.target-list--list .target-row {
  min-height: 43px;
  padding: 7px 11px;
  border-radius: 8px;
  background: transparent;
  box-shadow: none;
}
.target-list--list .target-row:not(.target-row--active):hover {
  background: color-mix(in srgb, var(--surface-2) 76%, transparent);
}
.target-list--models .target-row--active {
  background: var(--primary-soft);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--primary) 58%, transparent);
}
.target-list--list .target-row__body {
  grid-template-columns: minmax(0, 1.28fr) minmax(246px, 1fr);
  align-items: center;
  gap: 4px 14px;
}
.target-list--list .target-row__name { font-size: 13px; }
.target-list--models .target-row__name {
  display: flex;
  font-weight: 500;
  letter-spacing: normal;
}
.target-list--models .target-row__name > span:first-child { overflow: hidden; text-overflow: ellipsis; }
.target-list--list .target-row:is(:focus-visible, .target-row--active) .target-row__name {
  display: block;
  white-space: normal;
  overflow-wrap: anywhere;
}
/* Keep the version and extension together when the full name wraps. */
.target-list--models .target-row__name > span + span {
  flex: none;
  display: inline-block;
  max-width: 100%;
}
.target-list--models .target-row--active .target-row__name { font-weight: 600; }
.target-list--list .target-row__meta {
  display: grid;
  grid-template-columns: minmax(100px, 1fr) minmax(65px, .85fr) max-content;
  gap: 7px;
}
.target-list--list .target-row__tag {
  justify-self: start;
  max-width: 100%;
  padding: 2px 6px;
}
.target-list--list .target-row__desc { font-size: 12px; }
.target-list--list .target-row__usage { text-align: right; min-width: 42px; }
.target-list--list .target-row__note {
  grid-column: 1 / -1;
  margin-top: 0;
}

.stage-empty {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  text-align: center;
  padding: 32px;
}

.stage-empty__glyph {
  width: 56px;
  height: 56px;
  display: grid;
  place-items: center;
  border-radius: 16px;
  font-size: 26px;
  color: var(--primary-strong);
  background: color-mix(in srgb, var(--primary-soft) 30%, var(--surface-2));
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--primary-border) 26%, transparent);
  margin-bottom: 4px;
}

.stage-empty strong { font-size: 14px; }
.stage-empty p { margin: 0; font-size: 12px; color: var(--on-surface-muted); line-height: 1.5; max-width: 320px; }
.stage-empty .n-button { margin-top: 8px; }

.stage-alert {
  flex: 0 0 auto;
  padding: 11px 13px;
  border-radius: 12px;
  font-size: 12px;
  line-height: 1.5;
  color: color-mix(in srgb, var(--warning) 78%, var(--on-surface));
  background: color-mix(in srgb, var(--warning) 12%, var(--surface-2));
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--warning) 34%, transparent);
}

/* stage: hero (running + terminal) */
.stage-hero {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.stage-hero__top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.stage-hero__top-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  flex-wrap: wrap;
}

.stage-badge {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 5px 12px 5px 10px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
  letter-spacing: -0.01em;
}
.stage-badge .n-icon { font-size: 14px; }

.stage-badge--running {
  color: var(--primary-strong);
  background: var(--primary-soft);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--primary-border) 50%, transparent);
}
.stage-badge--failed {
  color: color-mix(in srgb, var(--danger) 84%, var(--on-surface));
  background: color-mix(in srgb, var(--danger) 14%, var(--surface-2));
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--danger) 40%, transparent);
}
.stage-badge--cancelled {
  color: color-mix(in srgb, var(--warning) 84%, var(--on-surface));
  background: color-mix(in srgb, var(--warning) 14%, var(--surface-2));
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--warning) 40%, transparent);
}

.stage-badge__dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--primary);
  box-shadow: 0 0 0 0 color-mix(in srgb, var(--primary) 60%, transparent);
  animation: pulse-dot 1.6s ease-out infinite;
}

@keyframes pulse-dot {
  0% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--primary) 55%, transparent); }
  70% { box-shadow: 0 0 0 7px transparent; }
  100% { box-shadow: 0 0 0 0 transparent; }
}

.stage-hero__title h2 {
  margin: 0;
  font-size: 22px;
  font-weight: 600;
  letter-spacing: -0.03em;
  line-height: 1.15;
}

.stage-hero__title p {
  margin: 5px 0 0;
  font-size: 13px;
  color: var(--on-surface-muted);
  line-height: 1.45;
}

/* progress ring */
.progress-ring-block {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  align-items: center;
  gap: 28px;
  padding: 8px 0;
}

.progress-ring {
  --pct: 0;
  flex: 0 0 auto;
  width: 148px;
  height: 148px;
  border-radius: 50%;
  display: grid;
  place-items: center;
  background:
    radial-gradient(closest-side, var(--surface-1) 74%, transparent 75% 100%),
    conic-gradient(
      var(--primary) calc(var(--pct) * 1%),
      color-mix(in srgb, var(--outline) 130%, transparent) 0
    );
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--outline) 60%, transparent);
  transition: background 500ms cubic-bezier(0.22,1,0.36,1);
}

.progress-ring__center {
  display: flex;
  align-items: baseline;
  gap: 2px;
  color: var(--on-surface);
}
.progress-ring__center strong {
  font-size: 40px;
  font-weight: 600;
  letter-spacing: -0.04em;
  font-variant-numeric: tabular-nums;
}
.progress-ring__center span { font-size: 16px; color: var(--on-surface-muted); }

.progress-ring__meta {
  flex: 1 1 auto;
  min-width: 0;
  display: grid;
  gap: 10px;
  align-content: center;
}

.progress-meta-line {
  display: grid;
  gap: 2px;
}
.progress-meta-line__label { font-size: 13px; font-weight: 600; }
.progress-meta-line__detail { font-size: 12px; color: var(--on-surface-muted); }

.progress-submessage {
  margin: 0;
  font-size: 12px;
  color: var(--on-surface-muted);
  line-height: 1.5;
  overflow: hidden;
  text-overflow: ellipsis;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
}

.progress-facts {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 18px;
  padding-top: 4px;
  border-top: 1px solid color-mix(in srgb, var(--outline) 70%, transparent);
}
.progress-facts span {
  min-width: 0;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  color: var(--on-surface-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.progress-facts .n-icon { flex: 0 0 auto; }

/* result path / note */
.stage-hero--result { justify-content: flex-start; gap: 14px; }

.completed-summary {
  display: flex;
  gap: 10px;
  justify-content: space-between;
  align-items: center;
}
.completed-summary__text { min-width: 0; }
.completed-summary h2 {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 7px;
  font-size: 16px;
  line-height: 1.4;
  margin: 0;
}
.completed-summary .n-icon { color: var(--success); }
.completed-summary h2 span { font-size: 13px; font-weight: 500; color: var(--on-surface-muted); }
.completed-summary p { margin: 4px 0 0; font-size: 12px; text-overflow: ellipsis; white-space: nowrap; overflow: hidden; }
.stage-hero h2.stage-badge { margin: 0; }

.result-note {
  padding: 12px 14px;
  border-radius: 13px;
  font-size: 12.5px;
  line-height: 1.55;
  color: var(--on-surface-muted);
  background: color-mix(in srgb, var(--surface-2) 34%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--outline) 76%, transparent);
}

.result-preview-panel {
  flex: 1 1 auto;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 8px;
  min-height: 0;
  grid-template-rows: auto minmax(0, 1fr);
  padding: 10px 12px;
  overflow: hidden;
  border: 1px solid color-mix(in srgb, var(--outline) 80%, transparent);
  border-radius: 16px;
  background: color-mix(in srgb, var(--surface-2) 32%, transparent);
}

.result-preview-panel__head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 12px;
}

.result-preview-panel__head :deep(.n-pagination) {
  margin-left: auto;
}

.result-preview-panel__head strong {
  font-size: 14px;
}

.result-preview-panel__head span,
.preview-track__title small,
.preview-track__time {
  color: var(--on-surface-muted);
  font-size: 11px;
}

.preview-output-groups {
  min-height: 0;
  display: grid;
  align-content: start;
  gap: 12px;
  overflow-y: auto;
  padding-right: 2px;
}

.preview-output-group {
  min-width: 0;
  display: grid;
  gap: 6px;
}

.preview-output-group__head {
  min-width: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 0 4px;
}

.preview-output-group__head strong {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  font-weight: 600;
  color: var(--on-surface-heading);
}

.preview-output-group__head span {
  flex: 0 0 auto;
  color: var(--on-surface-muted);
  font-size: 11px;
}

.preview-track-list {
  min-width: 0;
  min-height: 0;
  display: grid;
  align-content: start;
  gap: 8px;
}

.preview-track {
  display: grid;
  grid-template-columns: minmax(160px, 0.9fr) auto minmax(180px, 1fr) auto;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--surface-2);
}

.preview-track__title {
  min-width: 0;
  display: grid;
  gap: 2px;
}

.preview-track__title strong,
.preview-track__title small {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.preview-track__title strong {
  font-size: 13px;
  font-weight: 500;
}

.preview-track__title small {
  width: fit-content;
  max-width: 100%;
  padding: 2px 6px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--primary-soft) 58%, transparent);
  color: var(--primary-strong);
  font-size: 11px;
  font-weight: 500;
}

.preview-track__slider {
  min-width: 0;
}

.preview-track__time {
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}

/* stage action bar */
.stage-actions {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 10px;
  padding-top: 4px;
}
.stage-actions__primary { min-width: 150px; font-weight: 600; }
.stage-view--running .stage-actions { justify-content: flex-end; }



.naming-modal {
  max-height: min(620px, var(--modal-max-height));
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-radius: 16px;
}

.naming-modal :deep(.n-card-header) {
  padding: 16px 20px 10px;
}

.naming-modal :deep(.n-card-footer),
.naming-modal :deep(.n-card__footer) {
  padding: 10px 20px 14px;
}

.naming-modal :deep(.n-card-content),
.naming-modal :deep(.n-card__content) {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  padding: 8px 20px 12px;
}

.naming-modal__content {
  display: grid;
  gap: 10px;
}

.naming-section {
  display: grid;
  gap: 8px;
  padding: 11px 12px;
  border-radius: 12px;
  background: color-mix(in srgb, var(--surface-2) 56%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--outline) 82%, transparent);
}

.naming-section__head {
  display: grid;
  gap: 3px;
}

.naming-section--muted {
  color: var(--on-surface-muted);
  font-size: 12px;
  line-height: 1.45;
}

.naming-section strong,
.naming-section__head strong {
  font-size: 12.5px;
}

.naming-section span,
.naming-section__head span {
  color: var(--on-surface-muted);
  font-size: 11.5px;
  line-height: 1.35;
}

.token-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 7px;
}

.token-chip {
  flex: 0 0 auto;
  display: inline-grid;
  grid-template-columns: auto auto;
  align-items: center;
  gap: 6px;
  border: 0;
  border-radius: 8px;
  padding: 5px 5px 5px 8px;
  background: color-mix(in srgb, var(--surface) 68%, var(--surface-1));
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--outline) 78%, transparent);
  color: var(--on-surface);
  font-family: inherit;
  cursor: pointer;
  text-align: left;
}

.token-chip code {
  padding: 1px 5px;
  border-radius: 5px;
  font-family: inherit;
  font-size: 10px;
  font-weight: 600;
  color: color-mix(in srgb, var(--primary-strong) 82%, var(--on-surface-muted));
  background: color-mix(in srgb, var(--primary-soft) 34%, transparent);
}

.token-chip span {
  font-size: 12px;
  font-weight: 600;
  color: var(--on-surface);
}

.stem-order-list,
.naming-preview-list {
  display: grid;
  gap: 6px;
}

.naming-preview-inline {
  display: grid;
  gap: 6px;
}

.naming-preview-inline > span {
  color: var(--on-surface-muted);
  font-size: 11px;
}

.naming-preview-file {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  padding: 8px 10px;
  border-radius: 9px;
  background: color-mix(in srgb, var(--surface) 68%, var(--surface-1));
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--outline) 78%, transparent);
  font-family: inherit;
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  color: color-mix(in srgb, var(--on-surface) 86%, var(--on-surface-muted));
}

.naming-preview-part {
  border-radius: 5px;
  padding: 0 2px;
}

.naming-preview-part--literal,
.naming-preview-part--extension {
  color: color-mix(in srgb, var(--on-surface-muted) 88%, var(--on-surface));
}

.naming-preview-part--index,
.naming-preview-part--inputnumber {
  color: color-mix(in srgb, #2f6fed 78%, var(--on-surface));
  background: color-mix(in srgb, #2f6fed 10%, transparent);
}

.naming-preview-part--filename {
  color: color-mix(in srgb, #0f8a6b 78%, var(--on-surface));
  background: color-mix(in srgb, #0f8a6b 10%, transparent);
}

.naming-preview-part--stem {
  color: color-mix(in srgb, #9a5a00 78%, var(--on-surface));
  background: color-mix(in srgb, #d08400 12%, transparent);
}

.naming-preview-part--model {
  color: color-mix(in srgb, #7a4ed8 78%, var(--on-surface));
  background: color-mix(in srgb, #7a4ed8 10%, transparent);
}

.naming-preview-part--yyyyMMdd,
.naming-preview-part--hhmmss,
.naming-preview-part--ddmmss {
  color: color-mix(in srgb, #b54274 78%, var(--on-surface));
  background: color-mix(in srgb, #b54274 10%, transparent);
}

.stem-order-row {
  display: grid;
  grid-template-columns: auto 30px minmax(0, 1fr) auto;
  align-items: center;
  gap: 9px;
  padding: 7px 9px;
  border-radius: 9px;
  background: color-mix(in srgb, var(--surface) 68%, var(--surface-1));
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--outline) 78%, transparent);
  cursor: grab;
  user-select: none;
  touch-action: none;
}

.stem-order-row--dragging { opacity: 0.55; }

.stem-order-row .n-icon { color: var(--on-surface-muted); }
.stem-order-row span { font-variant-numeric: tabular-nums; color: var(--primary-strong); }
.stem-order-row strong { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.stem-order-row__actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
}

.naming-preview-list code,
.naming-preview-inline code {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  padding: 8px 10px;
  border-radius: 9px;
  background: color-mix(in srgb, var(--surface) 68%, var(--surface-1));
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--outline) 78%, transparent);
  font-family: inherit;
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  color: color-mix(in srgb, var(--on-surface) 86%, var(--on-surface-muted));
}

.field-block {
  display: grid;
  gap: 6px;
}

.parameter-guide-target--active { position: relative; }
.field-block.parameter-guide-target--active > label { color: var(--primary-strong); }

.field-block label {
  font-size: 12px;
  color: var(--on-surface-muted);
}

.field-block--inline-check {
  min-height: 56px;
  align-content: end;
  padding-bottom: 7px;
}

.summary-static-value {
  min-height: 34px;
  display: flex;
  align-items: center;
  padding: 0 12px;
  border: 1px solid color-mix(in srgb, var(--outline) 46%, transparent);
  border-radius: 12px;
  background: color-mix(in srgb, var(--surface-2) 64%, transparent);
  color: var(--on-surface);
  font-size: 13px;
  font-weight: 700;
}

.field-block__hint {
  font-size: 11px;
  line-height: 1.45;
  color: var(--on-surface-muted);
}

.output-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 180px;
  gap: 12px;
}

.settings-output { display: grid; gap: 10px; min-width: 0; }
.settings-subhead { display: flex; align-items: center; flex-wrap: wrap; justify-content: space-between; gap: 6px 12px; min-height: 28px; }
.settings-subhead h3 { margin: 0; font-size: 14px; font-weight: 600; color: var(--on-surface-heading); }
.parameter-source-switch { display: inline-flex; overflow: hidden; padding: 0; border: 1px solid var(--outline); border-radius: 9px; background: var(--surface-2); }
.parameter-source-switch :deep(.n-radio-button) { height: 28px; line-height: 28px; padding: 0 13px; border: 0; border-radius: 0; background: transparent; box-shadow: none; font-size: 12px; color: var(--on-surface-muted); transition: color 160ms ease, background 200ms ease, box-shadow 200ms ease; }
.parameter-source-switch :deep(.n-radio-group__splitor), .parameter-source-switch :deep(.n-radio-button__state-border) { display: none; }
.parameter-source-switch :deep(.n-radio-button ~ .n-radio-button) { border-left: 1px solid var(--outline); }
.parameter-source-switch :deep(.n-radio-button--checked) { color: var(--primary-strong); background: var(--primary-soft); }
.parameter-source-switch :deep(.n-radio-button:not(.n-radio-button--checked):not(.n-radio-button--disabled):hover) { color: var(--on-surface); background: var(--surface-3); }
.parameter-source-switch :deep(.n-radio-button:has(input:focus-visible)) { box-shadow: inset 0 -2px var(--primary); }
.parameter-source-switch :deep(.n-radio-button--disabled) { opacity: .55; }
.settings-subhead span { font-size: 11px; line-height: 1.4; color: var(--on-surface-muted); }
.settings-list { display: grid; min-width: 0; padding: 2px 16px; border-radius: 12px; background: color-mix(in srgb, var(--surface-2) 65%, var(--surface-1)); }
.settings-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-height: 44px; }
.settings-row + .settings-row { border-top: 1px solid color-mix(in srgb, var(--outline) 80%, transparent); }
.settings-row > label { font-size: 13px; font-weight: 500; color: var(--on-surface); white-space: nowrap; }
.settings-row :deep(.app-select) { width: 150px; }
.parameter-model-link { font-size: 11px; }
.settings-scroll-hint { position: absolute; inset: auto 0 100%; height: 27px; display: flex; align-items: end; justify-content: center; gap: 4px; padding-bottom: 3px; pointer-events: none; background: linear-gradient(transparent, var(--surface-1) 85%); color: var(--on-surface-muted); font-size: 10px; }
.parameter-migration-values { overflow-x: auto; margin: 12px 0; }
.parameter-migration-values th, .parameter-migration-values td { white-space: nowrap; }

.output-preview {
  display: grid;
  gap: 4px;
  padding: 12px 14px;
  border: 1px solid var(--outline);
  border-radius: 12px;
  background: var(--surface-1);
}

.output-preview span {
  color: var(--on-surface-muted);
  font-size: 12px;
}

.output-preview code {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
}

.advanced-loading,
.advanced-empty {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0 0 12px;
  color: var(--on-surface-muted);
  font-size: 12px;
  line-height: 1.5;
}

.advanced-empty {
  margin-top: 14px;
}

.advanced-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 10px;
  margin-top: 16px;
}

.check-list {
  display: flex;
  flex-wrap: wrap;
  gap: 14px 18px;
}

.check-list--spaced {
  margin-top: 14px;
}

.drawer-footer {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
}

/* ============ Responsive ============ */
@media (max-width: 1200px), (max-height: 760px) {
  .console {
    grid-template-columns: clamp(360px, 35vw, 420px) minmax(0, 1fr);
    gap: 12px;
  }
  .rail-card, .stage-view--ready { padding: 12px; gap: 9px; }
  .rail-card__head, .rail-card__label, .rail-card__actions { gap: 6px; }
  .ofield { grid-template-columns: 54px minmax(0, 1fr); }
  .ofield--many { grid-template-columns: minmax(0, 1fr); }
  .target-toolbar { gap: 7px; }
  .launch-bar__actions { gap: 4px; }
  .launch-bar__go { min-width: 118px; }
  .stage-empty { padding: 16px; overflow: auto; justify-content: safe center; }
}

@media (max-width: 1160px) {
  .target-list--list .target-row__body { grid-template-columns: minmax(0, 1fr) 116px; }
  .target-list--list .target-row__meta { grid-template-columns: minmax(0, 1fr); }
  .target-list--list .target-row__usage, .target-list--list .target-row__desc, .launch-bar__glyph { display: none; }
  .console-topbar { column-gap: 10px; }
  .launch-bar { padding: 10px; gap: 8px; }
  .launch-bar__go { padding-inline: 12px; }
  .launch-bar__reveal :deep(.n-button__content) { display: none; }
  .launch-bar__reveal :deep(.n-button__icon) { margin: 0; }
  .launch-bar__reveal { padding: 0 8px; }
  .stage-view--running, .stage-view--terminal { overflow-y: auto; }
  .stage-view--failed .stage-hero { flex-shrink: 0; }
  .preview-track {
    grid-template-columns: minmax(0, .9fr) auto minmax(90px, 1fr) auto;
    gap: 6px;
    padding: 5px 8px;
  }
  .preview-track-list { gap: 5px; }
  .stage-view--done { padding: 12px; gap: 10px; }
  .completed-summary h2 { font-size: 15px; }
  .stage-view--done .stage-actions { gap: 6px; }
  .stage-view--done .stage-actions__primary { min-width: 0; }
}

@media (max-width: 929px) {
  .separate-page { height: auto; }
  .console { grid-template-columns: minmax(0, 1fr); }
  .console__rail { grid-template-rows: 350px auto; gap: 12px; }
  .rail-divider { display: none; }
  .rail-card--output { max-height: none; }
  .stage-view { min-height: 440px; }
  .target-list { max-height: 450px; }
  .progress-ring-block { flex-direction: column; align-items: flex-start; gap: 18px; }
}
@media (min-width: 930px) and (max-height: 590px) {
  .console { min-height: 448px; }
}

@media (max-width: 640px) {
  .console-topbar { gap: 6px; }
  .mode-switch :deep(.n-radio-button) { padding: 0 8px; }
  .ofield-row { grid-template-columns: minmax(0, 1fr); }
  .naming-grid,
  .token-grid {
    grid-template-columns: minmax(0, 1fr);
  }
  .launch-bar {
    flex-direction: column;
    align-items: stretch;
    gap: 10px;
  }
  .launch-bar__actions { justify-content: flex-end; }
  .launch-bar__go { flex: 1 1 auto; }
  .picker-buttons {
    grid-template-columns: 1fr;
  }
  .target-toolbar {
    grid-template-columns: minmax(0, 1fr);
  }
  .target-list--list .target-row__body {
    grid-template-columns: minmax(0, 1fr);
    gap: 3px;
  }
  .model-mode-control {
    grid-template-columns: minmax(0, 1fr);
  }
  .ensemble-config__fields {
    grid-template-columns: minmax(0, 1fr);
  }
  .ensemble-summary-bar { grid-template-columns: minmax(0, 1fr); }
  .model-pagination { align-items: flex-start; flex-direction: column; }
  .ensemble-modal__weight { grid-template-columns: minmax(0, 1fr) 96px; }
  .ensemble-modal__weight .app-select { grid-column: 1 / -1; }
  .ensemble-modal__weight .n-slider { grid-column: 1 / -1; }
  .stage-actions { justify-content: stretch; }
  .stage-actions .n-button { flex: 1 1 160px; }
  .preview-track { grid-template-columns: minmax(0, 1fr) auto; }
  .preview-track__slider,
  .preview-track__time { grid-column: 1 / -1; }
  .progress-ring { width: 120px; height: 120px; }
  .progress-ring__center strong { font-size: 32px; }
}

@media (prefers-reduced-motion: reduce) {
  .stage-swap-enter-active,
  .stage-swap-leave-active {
    transition: none;
  }
  .stage-badge__dot { animation: none; }
  .progress-ring { transition: none; }
}
</style>
