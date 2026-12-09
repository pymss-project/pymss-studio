<script setup lang="ts">
/**
 * Native tool page for plugins that declare `form_operations`: the form is
 * built from each operation's description, so the plugin ships no front end.
 */
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, useId, watch, type Component } from 'vue'
import { useI18n } from 'vue-i18n'
import { invoke } from '@tauri-apps/api/core'
import { getCurrentWebview, type DragDropEvent } from '@tauri-apps/api/webview'
import { open } from '@tauri-apps/plugin-dialog'
import { useMessage } from 'naive-ui'
import { CloseOutline, FolderOpenOutline, RefreshOutline, TerminalOutline } from '@vicons/ionicons5'
import AppSelect from '@/components/AppSelect.vue'
import WorkflowResultPreview from '@/components/workflow/WorkflowResultPreview.vue'
import { useSettingsStore } from '@/stores/settings'
import { createLogger } from '@/utils/logger'
import { registerWindowCloseGuard } from '@/utils/windowCloseGuards'
import type { StemOutput } from '@/utils/stemOutputs'
import { createOperationTasks, tauriTaskBackend, TaskCancelledError, WorkerRequestError, type WorkerEvent } from '../operationTasks'
import { pluginFieldLocale, pluginLocale, pluginViewTitle, type PluginLocales } from '../presentation'
import type { PluginFormView } from '../toolEntries'
import {
  acceptedExtensions, acceptsPath, buildOperationForm, canRunForm, defaultValues, formErrors, humanizeName, isOperationDescription,
  isRecord, operationRequest, restoreValues, summarizeOutputs, type FieldError, type FormField, type FormInput, type OperationDescription,
} from './operationForm'

type StoredState = { operation?: string; values?: Record<string, Record<string, unknown>>; outputDir?: string }
type Activity = { time: string; message: string }
type RunOutcome = { status: 'completed'; outputs: Record<string, unknown>; outputDir: string }
  | { status: 'failed'; message: string; detail?: string }
  | { status: 'cancelled' }

const props = defineProps<{
  pluginName: string
  view: PluginFormView
  locales?: PluginLocales
  operationTitles?: Record<string, string>
  icon: Component
}>()
const emit = defineEmits<{ 'busy-change': [busy: boolean] }>()
const { t, locale } = useI18n()
const settings = useSettingsStore()
const message = useMessage()
const log = createLogger('ui.plugin-form')

const ACTIVITY_LIMIT = 200
const SAVE_DELAY_MS = 400
const ERROR_KEYS = {
  required: 'pluginForm.errorRequired', type: 'pluginForm.errorType', integer: 'pluginForm.errorInteger', choice: 'pluginForm.errorChoice',
} as const

const root = ref<HTMLElement | null>(null)
// Several form tools can stay mounted at once; control ids must not collide between them.
const domId = useId()
const operationId = ref(props.view.operations[0])
const descriptions = shallowRef(new Map<string, OperationDescription>())
// Description requests and their failures belong to one operation each.
const pendingDescriptions = ref(new Set<string>())
const definitionErrors = ref<Record<string, string>>({})
const notice = ref('')
const valuesByOperation = ref<Record<string, Record<string, unknown>>>({})
// Inputs are keyed by port name, so a selected file carries over between operations.
const inputs = ref<Record<string, string>>({})
const inputErrors = ref<Record<string, string>>({})
const touched = ref(new Set<string>())
const submitted = ref(false)
const outputDir = ref('')
const running = ref(false)
const cancelling = ref(false)
const progress = ref<number | null>(null)
const progressMessage = ref('')
const elapsed = ref(0)
const activity = ref<Activity[]>([])
const showActivity = ref(false)
const outcome = ref<RunOutcome | null>(null)
const dropTarget = ref<string | null>(null)
const picking = ref(false)
// Operations switch only after the stored settings are read, so none is described without them.
const settingsLoaded = ref(false)

const tasks = createOperationTasks(tauriTaskBackend(), { prefix: 'plugin_form', onBusyChange: busy => emit('busy-change', busy) })
const unregisterCloseGuard = registerWindowCloseGuard(() => tasks.cancelAll(), 80)
let activeTask: ReturnType<typeof tasks.start> | null = null
let storedValues: StoredState['values'] = {}
let restored = false
let disposed = false
const describeGenerations = new Map<string, number>()
let saveTimer: ReturnType<typeof setTimeout> | undefined
let elapsedTimer: ReturnType<typeof setInterval> | undefined
let unlistenDrop: (() => void) | undefined

const title = computed(() => pluginViewTitle({ locales: props.locales }, props.view, locale.value))
const subtitle = computed(() => pluginLocale(props.locales, locale.value).description || '')
const description = computed(() => descriptions.value.get(operationId.value) || null)
const form = computed(() => description.value
  ? buildOperationForm(description.value, pluginFieldLocale(props.locales, locale.value, operationId.value))
  : null)
const values = computed(() => valuesByOperation.value[operationId.value] || {})
const loading = computed(() => pendingDescriptions.value.has(operationId.value))
const definitionError = computed(() => definitionErrors.value[operationId.value] || '')
const errors = computed(() => form.value ? formErrors(form.value, values.value) : {})
const locked = computed(() => running.value || picking.value)
const percentage = computed(() => progress.value === null ? null : Math.round(progress.value * 100))
const elapsedLabel = computed(() => `${String(Math.floor(elapsed.value / 60)).padStart(2, '0')}:${String(elapsed.value % 60).padStart(2, '0')}`)
const operationOptions = computed(() => props.view.operations.map(id => ({ id, label: operationLabel(id) })))
const runBlocker = computed(() => {
  const current = form.value
  if (!current || current.unsupported) return ''
  const missing = current.inputs.find(input => !inputs.value[input.name]?.trim())
  if (missing) return t('pluginForm.missingInput', { name: inputLabel(missing) })
  const rejected = current.inputs.find(input => !acceptsPath(input, inputs.value[input.name].trim()))
  if (rejected) return t('pluginForm.unsupportedInputFile', { name: inputLabel(rejected) })
  return Object.keys(errors.value).length && submitted.value ? t('pluginForm.fixParameters') : ''
})
// Parameter errors do not disable Run: submitting highlights every field that needs attention.
const ready = computed(() => Boolean(form.value) && !locked.value && !loading.value && !form.value!.unsupported
  && form.value!.inputs.every(input => Boolean(inputs.value[input.name]?.trim()) && acceptsPath(input, inputs.value[input.name].trim())))
const result = computed(() => outcome.value?.status === 'completed' && form.value
  ? summarizeOutputs(form.value, outcome.value.outputs) : null)
const resultFiles = computed<StemOutput[]>(() => (result.value?.files || []).map(file => ({
  stem: file.key === undefined ? outputLabel(file.name) : `${outputLabel(file.name)} · ${file.key}`, path: file.path, ...(file.audio ? {} : { kind: 'file' as const, mediaType: file.mediaType }),
})))

function operationLabel(id: string) {
  // Manifests without a title report the operation id in its place.
  const titled = (title?: string) => (title && title !== id ? title : undefined)
  return pluginLocale(props.locales, locale.value).operations?.[id] || titled(props.operationTitles?.[id])
    || titled(descriptions.value.get(id)?.title) || humanizeName(id.split('.').pop() || id)
}
function inputLabel(input: FormInput) {
  if (input.label) return input.label
  if ((form.value?.inputs.length || 0) > 1) return humanizeName(input.name)
  return t(input.kind === 'audio' ? 'pluginForm.inputAudio' : 'pluginForm.inputFile')
}
function outputLabel(name: string) {
  return form.value?.outputs.find(output => output.name === name)?.label || humanizeName(name)
}
// Typed paths and files kept from another operation are checked like dropped files.
function inputError(input: FormInput) {
  const path = inputs.value[input.name]?.trim()
  return inputErrors.value[input.name]
    || (path && !acceptsPath(input, path) ? t('pluginForm.unsupportedFile', { formats: formatsLabel(input) }) : '')
}
function formatsLabel(input: FormInput) {
  return acceptedExtensions(input).map(extension => extension.toUpperCase()).join(', ')
}
function errorText(error: FieldError) {
  if (error.code !== 'range') return t(ERROR_KEYS[error.code])
  if (error.minimum !== undefined && error.maximum !== undefined) return t('pluginForm.errorRange', { min: error.minimum, max: error.maximum })
  return error.minimum !== undefined ? t('pluginForm.errorMinimum', { min: error.minimum }) : t('pluginForm.errorMaximum', { max: error.maximum })
}
function visibleError(field: FormField) {
  const error = errors.value[field.name]
  return error && (submitted.value || touched.value.has(field.name)) ? errorText(error) : ''
}
/** Optional fields without a default may be left unset; the operation then applies its own behaviour. */
function clearable(field: FormField) {
  return !field.required && field.default === undefined
}
function failureText(failure: unknown) {
  return failure instanceof Error ? failure.message : String(failure)
}

function setValue(name: string, value: unknown) {
  valuesByOperation.value = { ...valuesByOperation.value, [operationId.value]: { ...values.value, [name]: value } }
}
function touch(name: string) {
  touched.value = new Set(touched.value).add(name)
}
function setInput(name: string, path: string) {
  // "Copy as path" in Windows Explorer wraps the path in quotes.
  const quoted = /^\s*"([^"]+)"\s*$/.exec(path)
  inputs.value = { ...inputs.value, [name]: quoted ? quoted[1] : path }
  const { [name]: _removed, ...rest } = inputErrors.value
  inputErrors.value = rest
}
function resetDefaults() {
  if (!form.value) return
  valuesByOperation.value = { ...valuesByOperation.value, [operationId.value]: defaultValues(form.value) }
  touched.value = new Set()
  submitted.value = false
}

function setPending(operation: string, pending: boolean) {
  const next = new Set(pendingDescriptions.value)
  if (pending) next.add(operation)
  else next.delete(operation)
  pendingDescriptions.value = next
}

function setDefinitionError(operation: string, text: string) {
  const next = { ...definitionErrors.value }
  if (text) next[operation] = text
  else delete next[operation]
  definitionErrors.value = next
}

async function describe(operation: string, refresh = false) {
  if (!refresh && (descriptions.value.has(operation) || pendingDescriptions.value.has(operation))) return
  // A refresh supersedes an earlier request for the same operation.
  const generation = (describeGenerations.get(operation) || 0) + 1
  describeGenerations.set(operation, generation)
  const isLatest = () => !disposed && describeGenerations.get(operation) === generation
  setDefinitionError(operation, '')
  setPending(operation, true)
  try {
    const value = await invoke<unknown>('describe_operation', { payload: { operation, ...(refresh ? { refresh: true } : {}) } })
    if (!isLatest()) return
    if (!isOperationDescription(value, operation)) {
      setDefinitionError(operation, t('pluginForm.invalidDefinition'))
      return
    }
    descriptions.value = new Map(descriptions.value).set(operation, value)
    const built = buildOperationForm(value)
    if (built.warnings.length) log.warn(`Ignored presentation hints of ${operation}`, built.warnings.join('; '))
    // Keep values that remain valid; a changed definition drops the others.
    const current = valuesByOperation.value[operation] ?? storedValues?.[operation]
    valuesByOperation.value = { ...valuesByOperation.value, [operation]: restoreValues(built, current) }
  } catch (failure) {
    if (isLatest()) setDefinitionError(operation, t('pluginForm.definitionFailed', { message: failureText(failure) }))
  } finally {
    if (isLatest()) setPending(operation, false)
  }
}

function selectOperation(id: string) {
  if (running.value || !settingsLoaded.value || id === operationId.value) return
  operationId.value = id
}

watch(operationId, (operation) => {
  touched.value = new Set()
  submitted.value = false
  notice.value = ''
  outcome.value = null
  inputErrors.value = {}
  void describe(operation)
  scheduleSave()
})

async function pickInput(input: FormInput) {
  picking.value = true
  try {
    const extensions = [...acceptedExtensions(input)]
    const selected = await open({
      multiple: false, title: inputLabel(input),
      ...(extensions.length ? { filters: [{ name: inputLabel(input), extensions }] } : {}),
    })
    if (!disposed && typeof selected === 'string') setInput(input.name, selected)
  } catch (failure) {
    if (!disposed) message.error(failureText(failure))
  } finally { picking.value = false }
}

async function pickOutputDirectory() {
  picking.value = true
  try {
    const selected = await open({ directory: true, multiple: false, title: t('pluginForm.chooseOutputDirectory') })
    if (!disposed && typeof selected === 'string') outputDir.value = selected
  } catch (failure) {
    if (!disposed) message.error(failureText(failure))
  } finally { picking.value = false }
}

async function reveal(path: string) {
  try { await invoke('reveal_path', { path }) }
  catch (failure) { message.error(failureText(failure)) }
}

function recordActivity(text: string) {
  if (!text || activity.value.at(-1)?.message === text) return
  activity.value = [...activity.value, { time: new Date().toLocaleTimeString([], { hour12: false }), message: text }].slice(-ACTIVITY_LIMIT)
}

function onTaskEvent(event: WorkerEvent) {
  if (event.type !== 'operation_progress' || disposed) return
  const fraction = event.payload.fraction
  if (typeof fraction === 'number' && Number.isFinite(fraction)) {
    progress.value = Math.max(progress.value ?? 0, Math.min(1, Math.max(0, fraction)))
  }
  if (typeof event.payload.message === 'string' && event.payload.message) {
    progressMessage.value = event.payload.message
    recordActivity(event.payload.message)
  }
}

async function run() {
  submitted.value = true
  const current = form.value, definition = description.value
  if (!current || !definition || !ready.value || !canRunForm(current, inputs.value, values.value)) return
  const request = operationRequest(current, definition, inputs.value, values.value, outputDir.value.trim() || settings.outputDir)
  running.value = true
  outcome.value = null
  notice.value = ''
  progress.value = null
  progressMessage.value = ''
  activity.value = []
  recordActivity(t('pluginForm.running'))
  elapsed.value = 0
  const startedAt = Date.now()
  elapsedTimer = setInterval(() => { elapsed.value = Math.floor((Date.now() - startedAt) / 1000) }, 1000)
  activeTask = tasks.start({ kind: 'operation', payload: request, onEvent: onTaskEvent })
  try {
    const response = await activeTask.result
    if (disposed) return
    if (response.operation !== request.operation || !isRecord(response.outputs)) throw new Error(t('pluginForm.unexpectedResult'))
    progress.value = 1
    outcome.value = { status: 'completed', outputs: response.outputs, outputDir: typeof response.outputDir === 'string' ? response.outputDir : '' }
    recordActivity(t('pluginForm.completed'))
  } catch (failure) {
    if (disposed) return
    if (failure instanceof TaskCancelledError) {
      outcome.value = { status: 'cancelled' }
      recordActivity(t('pluginForm.cancelled'))
      return
    }
    const detail = failure instanceof WorkerRequestError && typeof failure.data.detail === 'string' ? failure.data.detail : undefined
    outcome.value = { status: 'failed', message: failureText(failure), detail }
    recordActivity(failureText(failure))
    if (failure instanceof WorkerRequestError && failure.code === 'OPERATION_SPEC_CHANGED') {
      outcome.value = null
      await describe(request.operation, true)
      if (!disposed && !definitionError.value) notice.value = t('pluginForm.definitionChanged')
    }
  } finally {
    clearInterval(elapsedTimer)
    elapsedTimer = undefined
    if (!disposed) {
      elapsed.value = Math.floor((Date.now() - startedAt) / 1000)
      activeTask = null
      running.value = false
      cancelling.value = false
    }
  }
}

async function cancel() {
  if (!activeTask || cancelling.value) return
  cancelling.value = true
  try {
    if (!await activeTask.cancel()) cancelling.value = false
  } catch (failure) {
    cancelling.value = false
    message.error(failureText(failure))
  }
}

function onNativeDrop(payload: DragDropEvent) {
  const current = form.value
  if (disposed || !current || payload.type === 'leave') { dropTarget.value = null; return }
  const x = payload.position.x / window.devicePixelRatio, y = payload.position.y / window.devicePixelRatio
  const element = Number.isFinite(x) && Number.isFinite(y) ? document.elementFromPoint(x, y) : null
  // Hidden tools and drops outside this form never receive files.
  if (!element || !root.value?.contains(element) || running.value || current.unsupported) { dropTarget.value = null; return }
  const named = element.closest<HTMLElement>('[data-form-input]')?.dataset.formInput
  const input = current.inputs.find(item => item.name === named) || (current.inputs.length === 1 ? current.inputs[0] : undefined)
  dropTarget.value = input?.name ?? null
  if (payload.type !== 'drop' || !input) return
  dropTarget.value = null
  const path = payload.paths.find(item => acceptsPath(input, item))
  if (path) setInput(input.name, path)
  else inputErrors.value = { ...inputErrors.value, [input.name]: t('pluginForm.unsupportedFile', { formats: formatsLabel(input) }) }
}

function persistedState(): StoredState {
  return { operation: operationId.value, values: { ...storedValues, ...valuesByOperation.value }, outputDir: outputDir.value }
}
function scheduleSave() {
  if (!restored || disposed) return
  clearTimeout(saveTimer)
  saveTimer = setTimeout(saveState, SAVE_DELAY_MS)
}
function saveState() {
  saveTimer = undefined
  void invoke('save_plugin_tool_settings', { pluginName: props.pluginName, viewId: props.view.id, data: persistedState() })
    .catch(failure => log.warn('Failed to save plugin form settings', failure))
}
watch([valuesByOperation, outputDir], scheduleSave, { deep: true })

onMounted(async () => {
  try {
    const stored = await invoke<unknown>('load_plugin_tool_settings', { pluginName: props.pluginName, viewId: props.view.id })
    if (disposed) return
    if (isRecord(stored)) {
      if (typeof stored.operation === 'string' && props.view.operations.includes(stored.operation)) operationId.value = stored.operation
      if (isRecord(stored.values)) storedValues = Object.fromEntries(Object.entries(stored.values).filter(([, item]) => isRecord(item))) as StoredState['values']
      if (typeof stored.outputDir === 'string') outputDir.value = stored.outputDir
    }
    restored = true
  } catch (failure) {
    // Saving without the stored state would discard other operations' settings.
    log.warn('Failed to load plugin form settings; changes will not be saved', failure)
  }
  if (disposed) return
  settingsLoaded.value = true
  void describe(operationId.value)
  try {
    const remove = await getCurrentWebview().onDragDropEvent(event => onNativeDrop(event.payload))
    if (disposed) remove()
    else unlistenDrop = remove
  } catch (failure) {
    log.warn('Failed to register plugin form file drop events', failure)
  }
})

onBeforeUnmount(() => {
  disposed = true
  unregisterCloseGuard()
  unlistenDrop?.()
  clearInterval(elapsedTimer)
  if (saveTimer !== undefined) {
    clearTimeout(saveTimer)
    saveState()
  }
  tasks.dispose()
})
</script>

<template>
  <div ref="root" class="plugin-form">
    <section class="plugin-form-card plugin-form-main" :aria-busy="running">
      <header class="plugin-form-header">
        <div class="plugin-form-icon"><n-icon :component="icon" /></div>
        <div class="plugin-form-heading">
          <h2>{{ title }}</h2>
          <p v-if="subtitle">{{ subtitle }}</p>
        </div>
        <n-button class="plugin-form-log-button" secondary size="small" :type="running ? 'primary' : 'default'" @click="showActivity = true">
          <template #icon><n-icon :component="TerminalOutline" /></template>
          {{ t('pluginForm.logButton') }}<span v-if="running && percentage !== null" class="plugin-form-percentage">{{ percentage }}%</span>
        </n-button>
      </header>

      <div v-if="operationOptions.length > 1" class="plugin-form-operations" role="radiogroup" :aria-label="t('pluginForm.operation')">
        <button v-for="option in operationOptions" :key="option.id" type="button" role="radio" :aria-checked="option.id === operationId"
          :class="{ active: option.id === operationId }" :disabled="running || !settingsLoaded" @click="selectOperation(option.id)">{{ option.label }}</button>
      </div>

      <div v-if="loading && !form" class="plugin-form-loading" role="status">
        <n-skeleton text :repeat="2" />
        <n-skeleton height="34px" />
        <span class="plugin-form-hint">{{ t('pluginForm.loadingDefinition') }}</span>
      </div>
      <div v-else-if="definitionError" class="plugin-form-definition-error">
        <n-alert type="error" :bordered="false">{{ definitionError }}</n-alert>
        <n-button secondary :loading="loading" @click="describe(operationId, true)">
          <template #icon><n-icon :component="RefreshOutline" /></template>{{ t('common.retry') }}
        </n-button>
      </div>
      <n-alert v-else-if="form?.unsupported" type="info" :bordered="false">
        {{ t(form.unsupported === 'input' ? 'pluginForm.unsupportedInput' : 'pluginForm.unsupportedParameter') }}
      </n-alert>

      <template v-else-if="form">
        <n-alert v-if="notice" type="warning" :bordered="false" class="plugin-form-notice" closable @close="notice = ''">{{ notice }}</n-alert>

        <div v-for="input in form.inputs" :key="input.name" class="plugin-form-field plugin-form-input"
          :class="{ 'plugin-form-input--drop': dropTarget === input.name }" :data-form-input="input.name">
          <label :for="`plugin-form-input-${domId}-${input.name}`">{{ inputLabel(input) }}</label>
          <div class="plugin-form-path">
            <n-input :input-props="{ id: `plugin-form-input-${domId}-${input.name}` }" :value="inputs[input.name] ?? ''" :disabled="locked"
              :placeholder="t(input.kind === 'audio' ? 'pluginForm.chooseAudio' : 'pluginForm.chooseFile')"
              :status="inputError(input) ? 'error' : undefined" @update:value="(value: string) => setInput(input.name, value)">
              <template v-if="inputs[input.name]" #suffix>
                <n-button text :disabled="locked" :aria-label="t('pluginForm.clearInput')" :title="t('pluginForm.clearInput')" @click="setInput(input.name, '')">
                  <template #icon><n-icon :component="CloseOutline" /></template>
                </n-button>
              </template>
            </n-input>
            <n-button secondary :disabled="locked" @click="pickInput(input)">
              <template #icon><n-icon :component="FolderOpenOutline" /></template>{{ t('common.browse') }}
            </n-button>
          </div>
          <small v-if="inputError(input)" class="plugin-form-error" role="alert">{{ inputError(input) }}</small>
          <small v-else-if="input.description" class="plugin-form-hint">{{ input.description }}</small>
          <small v-else-if="acceptedExtensions(input).length" class="plugin-form-hint">{{ t('pluginForm.acceptedFormats', { formats: formatsLabel(input) }) }}</small>
        </div>

        <section v-if="form.fields.length" class="plugin-form-parameters" :aria-label="t('pluginForm.parameters')">
          <div class="plugin-form-section-heading">
            <h3>{{ t('pluginForm.parameters') }}</h3>
            <n-button text size="small" :disabled="locked" @click="resetDefaults">{{ t('pluginForm.resetDefaults') }}</n-button>
          </div>
          <div class="plugin-form-grid">
            <div v-for="field in form.fields" :key="field.name" class="plugin-form-field" :class="{ 'plugin-form-field--wide': field.kind === 'text' }">
              <label v-if="field.kind !== 'boolean'" :for="`plugin-form-param-${domId}-${field.name}`">{{ field.label }}</label>
              <n-input-number v-if="field.kind === 'number'" :input-props="{ id: `plugin-form-param-${domId}-${field.name}` }" :value="values[field.name] as number | null ?? null"
                :min="field.minimum" :max="field.maximum" :step="field.step" :precision="field.integer ? 0 : undefined" :disabled="locked"
                :clearable="clearable(field)" :status="visibleError(field) ? 'error' : undefined"
                @update:value="(value: number | null) => setValue(field.name, value)" @blur="touch(field.name)">
                <template v-if="field.unit" #suffix><span class="plugin-form-unit">{{ field.unit }}</span></template>
              </n-input-number>
              <AppSelect v-else-if="field.kind === 'choice'" :id="`plugin-form-param-${domId}-${field.name}`" :aria-label="field.label"
                :value="values[field.name] as string | number | undefined" :options="field.options" :clearable="clearable(field)" :disabled="locked"
                @update:value="value => { setValue(field.name, value ?? undefined); touch(field.name) }" />
              <n-checkbox v-else-if="field.kind === 'boolean'" :checked="values[field.name] === true" :disabled="locked"
                @update:checked="(value: boolean) => setValue(field.name, value)">{{ field.label }}</n-checkbox>
              <n-input v-else :input-props="{ id: `plugin-form-param-${domId}-${field.name}` }" :value="values[field.name] as string ?? ''" :disabled="locked"
                :clearable="clearable(field)" :status="visibleError(field) ? 'error' : undefined"
                @update:value="(value: string) => setValue(field.name, value)" @blur="touch(field.name)" />
              <small v-if="visibleError(field)" class="plugin-form-error" role="alert">{{ visibleError(field) }}</small>
              <small v-else-if="field.description" class="plugin-form-hint">{{ field.description }}</small>
            </div>
          </div>
        </section>

        <div v-if="form.writesFiles" class="plugin-form-field">
          <label :for="`plugin-form-output-${domId}`">{{ t('pluginForm.outputDirectory') }}</label>
          <div class="plugin-form-path">
            <n-input :input-props="{ id: `plugin-form-output-${domId}` }" v-model:value="outputDir" clearable :disabled="locked" :placeholder="settings.outputDir" />
            <n-button secondary :disabled="locked" :aria-label="t('pluginForm.chooseOutputDirectory')" @click="pickOutputDirectory">
              <template #icon><n-icon :component="FolderOpenOutline" /></template>{{ t('common.browse') }}
            </n-button>
          </div>
          <small class="plugin-form-hint">{{ t('pluginForm.outputDirectoryHint') }}</small>
        </div>

        <footer class="plugin-form-actions">
          <div v-if="running" class="plugin-form-progress" role="status" aria-live="polite">
            <div class="plugin-form-progress-label">
              <strong>{{ t(cancelling ? 'pluginForm.cancelling' : 'pluginForm.running') }}</strong>
              <span>{{ percentage !== null ? `${percentage}%` : '' }}</span>
              <span class="plugin-form-elapsed">{{ t('pluginForm.elapsed', { time: elapsedLabel }) }}</span>
            </div>
            <n-progress type="line" :percentage="percentage ?? 0" :show-indicator="false" :processing="percentage === null" :height="6" />
            <small v-if="progressMessage" :title="progressMessage">{{ progressMessage }}</small>
          </div>
          <span v-else-if="runBlocker" class="plugin-form-blocker">{{ runBlocker }}</span>
          <n-button v-if="running" secondary :loading="cancelling" :disabled="cancelling" @click="cancel">{{ t('common.cancel') }}</n-button>
          <n-button v-else type="primary" :disabled="!ready" @click="run">{{ t('pluginForm.run') }}</n-button>
        </footer>
      </template>
    </section>

    <section v-if="outcome" class="plugin-form-card plugin-form-result" aria-live="polite">
      <n-alert v-if="outcome.status === 'cancelled'" type="info" :bordered="false">{{ t('pluginForm.cancelled') }}</n-alert>
      <div v-else-if="outcome.status === 'failed'" class="plugin-form-failure">
        <n-alert type="error" :title="t('pluginForm.failed')" :bordered="false">{{ outcome.message }}</n-alert>
        <details v-if="outcome.detail">
          <summary>{{ t('pluginForm.errorDetails') }}</summary>
          <pre>{{ outcome.detail }}</pre>
        </details>
      </div>
      <template v-else-if="result">
        <div class="plugin-form-section-heading">
          <h3>{{ t('pluginForm.completed') }}</h3>
          <span class="plugin-form-elapsed">{{ t('pluginForm.elapsed', { time: elapsedLabel }) }}</span>
        </div>
        <WorkflowResultPreview v-if="resultFiles.length" :outputs="resultFiles" :output-directory="outcome.outputDir" @reveal="reveal" />
        <div v-for="entry in result.entries" :key="entry.name" class="plugin-form-output">
          <strong>{{ outputLabel(entry.name) }}</strong>
          <span v-if="entry.kind === 'value'" class="plugin-form-output-value">{{ entry.text }}</span>
          <dl v-else-if="entry.kind === 'table'" class="plugin-form-output-table">
            <template v-for="[key, value] in entry.rows" :key="key"><dt>{{ key }}</dt><dd>{{ value }}</dd></template>
          </dl>
          <pre v-else class="plugin-form-output-document">{{ entry.text }}</pre>
        </div>
        <p v-if="!resultFiles.length && !result.entries.length" class="plugin-form-hint">{{ t('pluginForm.noOutputs') }}</p>
      </template>
    </section>

    <n-modal v-model:show="showActivity" preset="card" :title="t('pluginForm.activityLog')" class="plugin-form-activity-dialog"
      :style="{ width: 'min(720px, calc(100vw - 32px))' }">
      <div class="plugin-form-activity" role="log" aria-live="polite">
        <p v-if="!activity.length">{{ t('pluginForm.noActivity') }}</p>
        <div v-for="(entry, index) in activity" :key="index"><time>{{ entry.time }}</time><span>{{ entry.message }}</span></div>
      </div>
    </n-modal>
  </div>
</template>

<style scoped>
.plugin-form { display: grid; gap: 16px; min-width: 0; container: plugin-form / inline-size; }
.plugin-form-card { min-width: 0; border: 1px solid var(--outline); border-radius: 16px; background: var(--surface-1); box-shadow: var(--shadow-panel); }
.plugin-form-main { padding: 22px; }
.plugin-form-result { display: grid; gap: 12px; padding: 18px 22px; }
.plugin-form-header { display: flex; align-items: center; gap: 12px; margin-bottom: 22px; }
.plugin-form-icon { width: 38px; height: 38px; flex: 0 0 auto; display: grid; place-items: center; border: 1px solid color-mix(in srgb, var(--primary-border) 55%, var(--outline)); border-radius: 11px; background: color-mix(in srgb, var(--primary-soft) 30%, var(--surface-2)); color: var(--primary-strong); font-size: 18px; }
.plugin-form-heading { flex: 1; min-width: 0; }
.plugin-form-heading h2 { margin: 0; font-size: 18px; }
.plugin-form-heading p { margin: 4px 0 0; color: var(--on-surface-muted); font-size: 13px; }
.plugin-form-log-button { flex: 0 0 auto; align-self: flex-start; }
.plugin-form-percentage { margin-left: 7px; font-variant-numeric: tabular-nums; }
.plugin-form-operations { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 20px; padding: 4px; border: 1px solid var(--outline); border-radius: 11px; background: var(--surface-2); width: fit-content; max-width: 100%; }
.plugin-form-operations button { min-height: 30px; padding: 0 14px; border: 1px solid transparent; border-radius: 8px; background: transparent; color: var(--on-surface-muted); font: inherit; font-size: 12px; cursor: pointer; }
.plugin-form-operations button:hover:not(:disabled) { color: var(--on-surface); }
.plugin-form-operations button.active { border-color: color-mix(in srgb, var(--primary-border) 62%, var(--outline)); background: var(--surface-1); color: var(--primary-strong); font-weight: 600; }
.plugin-form-operations button:focus-visible { outline: 2px solid var(--primary-border); outline-offset: 2px; }
.plugin-form-operations button:disabled { cursor: default; opacity: .6; }
.plugin-form-loading { display: grid; gap: 12px; }
.plugin-form-definition-error { display: grid; justify-items: start; gap: 12px; }
.plugin-form-notice { margin-bottom: 18px; }
.plugin-form-field { min-width: 0; margin-bottom: 18px; }
.plugin-form-field > label { display: block; margin-bottom: 7px; color: color-mix(in srgb, var(--on-surface) 88%, var(--on-surface-muted)); font-size: 12px; font-weight: 600; }
.plugin-form-input { margin: -6px -8px 12px; padding: 6px 8px; border-radius: 12px; transition: background-color 120ms ease, outline-color 120ms ease; outline: 2px solid transparent; }
.plugin-form-input--drop { outline-color: var(--primary); background: color-mix(in srgb, var(--primary-soft) 24%, transparent); }
.plugin-form-path { display: flex; gap: 8px; }
.plugin-form-path .n-input { min-width: 0; }
.plugin-form-hint, .plugin-form-error { display: block; margin-top: 6px; font-size: 11px; line-height: 1.55; overflow-wrap: anywhere; }
.plugin-form-hint { color: var(--on-surface-muted); }
.plugin-form-error { color: var(--danger); }
.plugin-form-unit { color: var(--on-surface-muted); font-size: 12px; }
.plugin-form-parameters { margin-top: 6px; }
.plugin-form-section-heading { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; margin-bottom: 12px; }
.plugin-form-section-heading h3 { margin: 0; font-size: 13px; font-weight: 650; }
.plugin-form-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); column-gap: 16px; }
.plugin-form-field--wide { grid-column: 1 / -1; }
.plugin-form-grid .n-input-number { width: 100%; }
.plugin-form-actions { display: flex; align-items: center; justify-content: flex-end; gap: 14px; margin-top: 8px; padding-top: 16px; border-top: 1px solid color-mix(in srgb, var(--outline) 72%, transparent); }
.plugin-form-actions > .n-button { min-width: 132px; }
.plugin-form-blocker { min-width: 0; flex: 1; color: var(--on-surface-muted); font-size: 12px; text-align: right; }
.plugin-form-progress { min-width: 0; flex: 1; display: grid; gap: 6px; }
.plugin-form-progress-label { display: flex; align-items: baseline; gap: 10px; font-size: 12px; }
.plugin-form-progress-label span { color: var(--on-surface-muted); font-variant-numeric: tabular-nums; }
.plugin-form-progress small { overflow: hidden; color: var(--on-surface-muted); font-size: 11px; text-overflow: ellipsis; white-space: nowrap; }
.plugin-form-elapsed { margin-left: auto; color: var(--on-surface-muted); font-size: 11px; font-variant-numeric: tabular-nums; }
.plugin-form-failure { display: grid; gap: 10px; }
.plugin-form-failure summary { color: var(--on-surface-muted); font-size: 12px; cursor: pointer; }
.plugin-form-failure pre, .plugin-form-output-document { max-height: 240px; overflow: auto; margin: 8px 0 0; padding: 10px; border: 1px solid var(--outline); border-radius: 8px; color: var(--on-surface-muted); font: 11px/1.5 var(--font-mono); white-space: pre-wrap; overflow-wrap: anywhere; }
.plugin-form-output { display: grid; gap: 6px; padding: 12px 14px; border: 1px solid color-mix(in srgb, var(--outline) 78%, transparent); border-radius: 12px; background: color-mix(in srgb, var(--surface-2) 44%, transparent); }
.plugin-form-output > strong { font-size: 12px; }
.plugin-form-output-value { font-size: 13px; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.plugin-form-output-table { display: grid; grid-template-columns: minmax(120px, auto) minmax(0, 1fr); gap: 6px 16px; margin: 0; font-size: 12px; }
.plugin-form-output-table dt { color: var(--on-surface-muted); overflow-wrap: anywhere; }
.plugin-form-output-table dd { margin: 0; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.plugin-form-activity { max-height: min(60dvh, 420px); overflow: auto; border: 1px solid var(--outline); border-radius: 9px; padding: 8px 12px; }
.plugin-form-activity p { margin: 6px 0; color: var(--on-surface-muted); font-size: 12px; }
.plugin-form-activity > div { display: grid; grid-template-columns: 72px minmax(0, 1fr); gap: 12px; padding: 7px 0; font-size: 12px; border-bottom: 1px solid var(--outline); }
.plugin-form-activity > div:last-child { border-bottom: 0; }
.plugin-form-activity time { color: var(--on-surface-muted); font-family: var(--font-mono); }
.plugin-form-activity span { white-space: pre-wrap; overflow-wrap: anywhere; }
@container plugin-form (max-width: 559px) {
  .plugin-form-main { padding: 16px; }
  .plugin-form-grid { grid-template-columns: 1fr; }
  .plugin-form-actions { flex-wrap: wrap; }
  .plugin-form-blocker { flex-basis: 100%; text-align: left; }
}
@media (prefers-reduced-motion: reduce) { .plugin-form-input { transition: none; } }
</style>
