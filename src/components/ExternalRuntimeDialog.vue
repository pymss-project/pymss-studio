<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useMessage } from 'naive-ui'
import { invoke } from '@tauri-apps/api/core'
import {
  AlertCircleOutline, CheckmarkCircleOutline, CloseCircleOutline, EllipseOutline, FolderOpenOutline,
  InformationCircleOutline, RemoveCircleOutline,
} from '@vicons/ionicons5'
import { useAppStore, type AcceleratorInfo, type ExternalRuntimeProbe } from '@/stores/app'
import { acceleratorLabel } from '@/utils/accelerators'
import { knownRuntimeErrorSummary, runtimeErrorCode, runtimeErrorDetails, runtimeOperationError } from '@/utils/runtimeErrors'

export type ExternalRuntimeTarget = { pythonPath: string; initScript: string }

const props = defineProps<{
  show: boolean
  /** An environment to check again; the dialog opens with its detection running. */
  recheck?: ExternalRuntimeTarget | null
  mirror: string
  locale: string
  /** Another runtime operation holds the runtime state. */
  busy: boolean
}>()
const emit = defineEmits<{
  (e: 'update:show', value: boolean): void
  (e: 'reveal', path: string): void
}>()

const { t, te } = useI18n()
const message = useMessage()
const app = useAppStore()

const STEP_SELECT = 0
const STEP_CHECK = 1
const STEP_INSTALL = 2
const STAGES = ['probe', 'resolve', 'install', 'verify', 'activate'] as const

const step = ref(STEP_SELECT)
const pythonPath = ref('')
const initScript = ref('')
const probing = ref(false)
const probe = ref<ExternalRuntimeProbe | null>(null)
const probeFailure = ref<unknown>(null)
const cancelling = ref(false)
let probeRun = 0

const initScriptSupported = computed(() => !['win32', 'windows'].includes(String(app.runtimeInfo?.platform || '').toLowerCase()))
const requestedInitScript = computed(() => initScriptSupported.value ? initScript.value.trim() : '')
const installing = computed(() => app.externalRuntimeStatus === 'running')
// A check this dialog has moved on from still holds the runtime queue until it ends.
const blocked = computed(() => props.busy || (!probing.value && app.externalRuntimeProbing))
const cancellable = computed(() => Boolean(app.externalRuntimeTaskId) && app.externalRuntimeStage !== 'activate')

watch(() => props.show, (visible) => {
  if (!visible) return
  if (installing.value) {
    step.value = STEP_INSTALL
  } else if (props.recheck) {
    app.clearExternalRuntimeResult()
    pythonPath.value = props.recheck.pythonPath
    initScript.value = props.recheck.initScript
    void runProbe()
  } else if (app.externalRuntimeStatus === 'error') {
    step.value = STEP_INSTALL
  } else {
    app.clearExternalRuntimeResult()
    step.value = STEP_SELECT
  }
  const request = app.externalRuntimeRequest
  if (step.value === STEP_INSTALL && request) {
    pythonPath.value = request.pythonPath
    initScript.value = request.initScript
  }
})

// Completion while the dialog is closed is reported once, and the result is not kept for the next visit.
watch(() => app.externalRuntimeStatus, (status) => {
  if (status !== 'success' || props.show) return
  message.success(t('settings.externalRuntime.installSuccess'))
  app.clearExternalRuntimeResult()
})

function close() {
  emit('update:show', false)
}

function afterLeave() {
  probeRun += 1
  probing.value = false
  if (app.externalRuntimeStatus === 'success') app.clearExternalRuntimeResult()
}

function parentDirectory(path: string) {
  const index = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return index > 0 ? path.slice(0, index) : null
}

async function pickFile(field: 'python' | 'init') {
  const target = field === 'python' ? pythonPath : initScript
  try {
    const picked = await invoke<string | null>('pick_external_runtime_file', {
      title: t(field === 'python' ? 'settings.externalRuntime.pickPython' : 'settings.externalRuntime.pickInit'),
      directory: parentDirectory(target.value.trim()),
    })
    if (picked) target.value = picked
  } catch (error) {
    message.error(error instanceof Error ? error.message : String(error))
  }
}

async function runProbe() {
  const run = ++probeRun
  step.value = STEP_CHECK
  probing.value = true
  probe.value = null
  probeFailure.value = null
  try {
    const result = await app.probeExternalRuntime(pythonPath.value.trim(), requestedInitScript.value)
    if (run === probeRun) probe.value = result
  } catch (error) {
    if (run === probeRun) probeFailure.value = error
  } finally {
    if (run === probeRun) probing.value = false
  }
}

function backToSelect() {
  probeRun += 1
  probing.value = false
  app.clearExternalRuntimeResult()
  step.value = STEP_SELECT
}

async function install() {
  if (blocked.value) return
  step.value = STEP_INSTALL
  try {
    await app.installExternalRuntime(pythonPath.value.trim(), requestedInitScript.value, props.mirror, props.locale)
  } catch {
    // The store records the failure, which this step displays.
  }
}

async function cancelInstall() {
  cancelling.value = true
  try {
    await app.cancelExternalRuntimeInstall()
  } catch (error) {
    message.error(error instanceof Error ? error.message : String(error))
  } finally {
    cancelling.value = false
  }
}

/** The dialog's own message for a code, else a shared runtime message, else the step's general one. */
function errorText(code: string, fallback: 'PROBE_FAILED' | 'INSTALL_FAILED') {
  const key = code.startsWith('EXTERNAL_RUNTIME_') ? `settings.externalRuntime.errors.${code.slice('EXTERNAL_RUNTIME_'.length)}` : ''
  if (key && te(key)) return t(key)
  return knownRuntimeErrorSummary(code, t) ?? t(`settings.externalRuntime.errors.${fallback}`)
}

const probeError = computed(() => {
  if (probeFailure.value !== null) {
    const code = runtimeErrorCode(probeFailure.value)
    return {
      text: errorText(code === 'WORKER_QUERY_TIMEOUT' ? 'EXTERNAL_RUNTIME_PROBE_TIMEOUT' : code, 'PROBE_FAILED'),
      detail: runtimeOperationError(probeFailure.value).message,
    }
  }
  const error = probe.value?.error
  if (!error) return null
  return {
    text: errorText(error.code || '', 'PROBE_FAILED'),
    detail: [error.message, error.detail].filter(Boolean).join('\n'),
  }
})

type CheckState = 'ok' | 'warn' | 'error' | 'info'
type CheckItem = { key: string; state: CheckState; text: string; hint?: string; detail?: string; detailLabel?: string }

function deviceSummary(accelerator: AcceleratorInfo) {
  const counts = new Map<string, number>()
  for (const device of accelerator.devices) {
    const name = device.name || acceleratorLabel(accelerator)
    counts.set(name, (counts.get(name) || 0) + 1)
  }
  return [...counts].map(([name, count]) => count > 1 ? `${name} × ${count}` : name).join(', ')
}

const checks = computed<CheckItem[]>(() => {
  const result = probe.value
  if (!result || result.error) return []
  const issues = new Set(result.issues)
  const version = { version: result.pythonVersion || t('common.unknown') }
  if (issues.has('pythonVersion')) {
    return [{ key: 'python', state: 'error', text: t('settings.externalRuntime.checkPythonOld', version) }]
  }
  const items: CheckItem[] = [{ key: 'python', state: 'ok', text: t('settings.externalRuntime.checkPython', version) }]
  if (issues.has('torchMissing')) {
    items.push({ key: 'torch', state: 'error', text: t('settings.externalRuntime.checkTorchMissing') })
  } else if (issues.has('torchError')) {
    items.push({ key: 'torch', state: 'error', text: t('settings.externalRuntime.checkTorchError'), detail: result.torchError || undefined })
  } else {
    const torch = { version: result.torchVersion || t('common.unknown') }
    items.push(issues.has('torchVersion')
      ? { key: 'torch', state: 'error', text: t('settings.externalRuntime.checkTorchOld', torch) }
      : { key: 'torch', state: 'ok', text: t('settings.externalRuntime.checkTorch', torch) })
  }
  items.push(issues.has('pipMissing')
    ? { key: 'pip', state: 'error', text: t('settings.externalRuntime.checkPipMissing') }
    : { key: 'pip', state: 'ok', text: t('settings.externalRuntime.checkPip') })

  // Devices only matter once the environment can be used.
  if (result.compatible) {
    const accelerators = result.accelerators || []
    for (const accelerator of accelerators) {
      const label = acceleratorLabel(accelerator)
      items.push(accelerator.available
        ? {
            key: `device-${accelerator.backend}`,
            state: 'ok',
            // Apple's accelerators address the whole GPU and list no devices.
            text: accelerator.devices.length
              ? t('settings.externalRuntime.checkDevice', { label, devices: deviceSummary(accelerator) })
              : t('settings.externalRuntime.checkDeviceAvailable', { label }),
          }
        : {
            key: `device-${accelerator.backend}`,
            state: 'warn',
            text: t('settings.externalRuntime.checkDeviceUnavailable', { label }),
            hint: requestedInitScript.value || !initScriptSupported.value ? undefined : t('settings.externalRuntime.checkDeviceInitHint'),
            detail: accelerator.error,
          })
    }
    if (!accelerators.some(accelerator => accelerator.available)) {
      items.push({ key: 'cpu', state: 'warn', text: t('settings.externalRuntime.checkCpuOnly') })
    }
  }
  if (result.initScript) {
    const names = result.environmentVariables || []
    items.push({
      key: 'variables',
      state: 'info',
      text: names.length
        ? t('settings.externalRuntime.checkVariables', names.length)
        : t('settings.externalRuntime.checkVariablesNone'),
      detail: names.length ? names.join('\n') : undefined,
      detailLabel: t('settings.externalRuntime.variableList'),
    })
  }
  return items
})

const CHECK_ICONS = {
  ok: CheckmarkCircleOutline,
  warn: AlertCircleOutline,
  error: CloseCircleOutline,
  info: InformationCircleOutline,
} as const

const replacedPath = computed(() => {
  const current = app.externalRuntime?.pythonPath
  return current && probe.value?.compatible && current !== probe.value.pythonPath ? current : ''
})

const stageIndex = computed(() => STAGES.indexOf(app.externalRuntimeStage as typeof STAGES[number]))

function stageState(index: number): 'done' | 'active' | 'error' | 'cancelled' | 'pending' {
  if (app.externalRuntimeStatus === 'success' || index < stageIndex.value) return 'done'
  if (index === Math.max(stageIndex.value, 0)) {
    if (app.externalRuntimeStatus !== 'error') return 'active'
    return installCancelled.value ? 'cancelled' : 'error'
  }
  return 'pending'
}

const STAGE_STATE_KEYS = {
  done: 'settings.externalRuntime.stageDone',
  active: 'settings.externalRuntime.stageActive',
  error: 'settings.externalRuntime.stageFailed',
  cancelled: 'settings.externalRuntime.stageCancelled',
  pending: 'settings.externalRuntime.stagePending',
} as const

function stageStateLabel(index: number) {
  return t(STAGE_STATE_KEYS[stageState(index)])
}

// Announced to assistive technology as the configuration advances.
const stageAnnouncement = computed(() => {
  if (!installing.value || stageIndex.value < 0) return ''
  return t('settings.externalRuntime.stageInProgress', { stage: t(`settings.externalRuntime.stages.${STAGES[stageIndex.value]}`) })
})

const STAGE_ICONS = {
  done: CheckmarkCircleOutline,
  error: CloseCircleOutline,
  cancelled: RemoveCircleOutline,
  pending: EllipseOutline,
} as const

const installError = computed(() => app.externalRuntimeError)
const installErrorCode = computed(() => runtimeErrorCode(installError.value))
const installCancelled = computed(() => installErrorCode.value === 'TASK_CANCELLED')
const installErrorText = computed(() => errorText(installErrorCode.value, 'INSTALL_FAILED'))
const installErrorDetails = computed(() => runtimeErrorDetails(installError.value))
const installLogPath = computed(() => {
  const value = installError.value?.diagnostics.logPath
  return typeof value === 'string' ? value : ''
})
</script>

<template>
  <n-modal :show="show" @update:show="(value: boolean) => emit('update:show', value)" @after-leave="afterLeave">
    <n-card
      class="ert-modal"
      :bordered="false"
      closable
      role="dialog"
      aria-modal="true"
      :aria-label="t('settings.externalRuntime.dialogTitle')"
      @close="close"
    >
      <template #header>
        <span class="ert-title">{{ t('settings.externalRuntime.dialogTitle') }}</span>
      </template>

      <n-steps :current="step + 1" size="small" class="ert-steps">
        <n-step :title="t('settings.externalRuntime.stepSelect')" />
        <n-step :title="t('settings.externalRuntime.stepCheck')" />
        <n-step :title="t('settings.externalRuntime.stepInstall')" />
      </n-steps>

      <section v-if="step === STEP_SELECT" class="ert-section">
        <p class="ert-hint">{{ t('settings.externalRuntime.intro') }}</p>
        <div class="ert-field">
          <label class="ert-label" for="external-runtime-python">{{ t('settings.externalRuntime.pythonLabel') }}</label>
          <div class="ert-file-row">
            <n-input
              v-model:value="pythonPath"
              :placeholder="t('settings.externalRuntime.pythonPlaceholder')"
              :input-props="{ id: 'external-runtime-python', spellcheck: false, autocomplete: 'off' }"
              clearable
              @keydown.enter.prevent="pythonPath.trim() && !blocked && runProbe()"
            />
            <n-button secondary :aria-label="t('settings.externalRuntime.pickPython')" @click="pickFile('python')">
              <template #icon><n-icon :component="FolderOpenOutline" /></template>
              {{ t('settings.externalRuntime.browse') }}
            </n-button>
          </div>
        </div>
        <div v-if="initScriptSupported" class="ert-field">
          <label class="ert-label" for="external-runtime-init">{{ t('settings.externalRuntime.initLabel') }}</label>
          <div class="ert-file-row">
            <n-input
              v-model:value="initScript"
              :placeholder="t('settings.externalRuntime.initPlaceholder')"
              :input-props="{ id: 'external-runtime-init', spellcheck: false, autocomplete: 'off' }"
              clearable
            />
            <n-button secondary :aria-label="t('settings.externalRuntime.pickInit')" @click="pickFile('init')">
              <template #icon><n-icon :component="FolderOpenOutline" /></template>
              {{ t('settings.externalRuntime.browse') }}
            </n-button>
          </div>
          <p class="ert-hint ert-hint--muted">{{ t('settings.externalRuntime.initHint') }}</p>
        </div>
      </section>

      <section v-else-if="step === STEP_CHECK" class="ert-section" aria-live="polite">
        <div class="ert-target">
          <code class="ert-path">{{ pythonPath.trim() }}</code>
          <code v-if="requestedInitScript" class="ert-path ert-path--muted">{{ requestedInitScript }}</code>
        </div>
        <div v-if="probing" class="ert-progress" role="status">
          <n-spin :size="16" />
          <span>{{ t('settings.externalRuntime.checking') }}</span>
        </div>
        <n-alert v-else-if="probeError" type="error" :bordered="false" class="ert-alert">
          {{ probeError.text }}
          <details v-if="probeError.detail" class="ert-details">
            <summary>{{ t('settings.runtimeErrorDetails') }}</summary>
            <pre>{{ probeError.detail }}</pre>
          </details>
        </n-alert>
        <template v-else-if="probe">
          <ul class="ert-checks">
            <li v-for="item in checks" :key="item.key" class="ert-check" :class="`ert-check--${item.state}`">
              <n-icon :component="CHECK_ICONS[item.state]" size="16" class="ert-check__icon" />
              <div class="ert-check__body">
                <span>{{ item.text }}</span>
                <span v-if="item.hint" class="ert-check__hint">{{ item.hint }}</span>
                <details v-if="item.detail" class="ert-details">
                  <summary>{{ item.detailLabel || t('settings.runtimeErrorDetails') }}</summary>
                  <pre>{{ item.detail }}</pre>
                </details>
              </div>
            </li>
          </ul>
          <details v-if="probe.initScriptOutput" class="ert-details">
            <summary>{{ t('settings.externalRuntime.scriptOutput') }}</summary>
            <pre>{{ probe.initScriptOutput }}</pre>
          </details>
          <n-alert v-if="!probe.compatible" type="error" :bordered="false" class="ert-alert">
            {{ t('settings.externalRuntime.incompatible') }}
          </n-alert>
          <template v-else>
            <n-alert v-if="replacedPath" type="warning" :bordered="false" class="ert-alert">
              {{ t('settings.externalRuntime.replaceWarning', { path: replacedPath }) }}
            </n-alert>
            <p class="ert-hint">{{ t('settings.externalRuntime.installNote') }}</p>
          </template>
        </template>
      </section>

      <section v-else class="ert-section">
        <p class="sr-only" role="status">{{ stageAnnouncement }}</p>
        <ol class="ert-stages">
          <li v-for="(stage, index) in STAGES" :key="stage" class="ert-stage" :class="`ert-stage--${stageState(index)}`">
            <n-spin v-if="stageState(index) === 'active'" :size="14" class="ert-stage__icon" />
            <n-icon
              v-else
              class="ert-stage__icon"
              size="16"
              :component="STAGE_ICONS[stageState(index) as keyof typeof STAGE_ICONS]"
            />
            <span>{{ t(`settings.externalRuntime.stages.${stage}`) }}</span>
            <span class="sr-only">{{ stageStateLabel(index) }}</span>
          </li>
        </ol>
        <p v-if="installing && app.externalRuntimeMessage" class="ert-log-line" :title="app.externalRuntimeMessage">{{ app.externalRuntimeMessage }}</p>
        <p v-if="installing" class="ert-hint ert-hint--muted">{{ t('settings.externalRuntime.installingHint') }}</p>
        <n-alert v-if="app.externalRuntimeStatus === 'success'" type="success" :bordered="false" class="ert-alert">
          {{ t('settings.externalRuntime.installSuccess') }}
        </n-alert>
        <n-alert v-else-if="app.externalRuntimeStatus === 'error'" :type="installCancelled ? 'info' : 'error'" :bordered="false" class="ert-alert">
          {{ installErrorText }}
          <details v-if="!installCancelled" class="ert-details">
            <summary>{{ t('settings.runtimeErrorDetails') }}</summary>
            <pre>{{ installErrorDetails }}</pre>
          </details>
        </n-alert>
      </section>

      <p v-if="blocked && !installing" class="ert-hint ert-hint--muted ert-busy">
        {{ t('settings.externalRuntime.busy') }}
      </p>

      <template #footer>
        <div class="ert-footer">
          <template v-if="step === STEP_SELECT">
            <div class="ert-footer__spacer" />
            <n-button secondary @click="close">{{ t('common.cancel') }}</n-button>
            <n-button type="primary" :disabled="!pythonPath.trim() || blocked" @click="runProbe">
              {{ t('settings.externalRuntime.check') }}
            </n-button>
          </template>
          <template v-else-if="step === STEP_CHECK">
            <n-button secondary @click="backToSelect">{{ t('settings.externalRuntime.back') }}</n-button>
            <div class="ert-footer__spacer" />
            <n-button v-if="!probing" secondary :disabled="blocked" @click="runProbe">{{ t('settings.externalRuntime.recheck') }}</n-button>
            <n-button type="primary" :disabled="probing || !probe?.compatible || blocked" @click="install">
              {{ t('settings.externalRuntime.confirm') }}
            </n-button>
          </template>
          <template v-else-if="installing">
            <n-button v-if="cancellable" tertiary :loading="cancelling" @click="cancelInstall">{{ t('common.cancel') }}</n-button>
            <div class="ert-footer__spacer" />
            <n-button secondary @click="close">{{ t('settings.externalRuntime.runInBackground') }}</n-button>
          </template>
          <template v-else-if="app.externalRuntimeStatus === 'error'">
            <n-button secondary @click="backToSelect">{{ t('settings.externalRuntime.back') }}</n-button>
            <div class="ert-footer__spacer" />
            <n-button v-if="installLogPath" tertiary @click="emit('reveal', installLogPath)">{{ t('settings.runtimeOpenInstallLog') }}</n-button>
            <n-button type="primary" :disabled="blocked" @click="install">{{ t('settings.externalRuntime.retry') }}</n-button>
          </template>
          <template v-else>
            <div class="ert-footer__spacer" />
            <n-button type="primary" @click="close">{{ t('settings.externalRuntime.done') }}</n-button>
          </template>
        </div>
      </template>
    </n-card>
  </n-modal>
</template>

<style scoped>
.ert-modal {
  width: var(--modal-width-sm);
}

.ert-title {
  font-weight: 600;
}

.ert-steps {
  margin-bottom: 20px;
}

.ert-section {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-height: 220px;
}

.ert-hint {
  margin: 0;
  color: var(--on-surface-muted);
  font-size: 13px;
  line-height: 1.6;
}

.ert-hint--muted {
  font-size: 12px;
}

.ert-busy {
  margin-top: 12px;
}

.ert-field {
  display: grid;
  gap: 6px;
}

.ert-label {
  color: var(--on-surface);
  font-size: 13px;
  font-weight: 600;
}

.ert-file-row {
  display: flex;
  gap: 8px;
}

.ert-file-row :deep(.n-input) {
  flex: 1;
  min-width: 0;
}

.ert-target {
  display: grid;
  gap: 4px;
  padding: 8px 12px;
  border-radius: 8px;
  background: color-mix(in srgb, var(--surface-2) 52%, transparent);
}

.ert-path {
  overflow-wrap: anywhere;
  color: var(--on-surface);
  font-size: 12px;
}

.ert-path--muted {
  color: var(--on-surface-muted);
}

.ert-progress {
  display: flex;
  align-items: center;
  gap: 10px;
  color: var(--on-surface-muted);
  font-size: 13px;
}

.ert-alert {
  border-radius: 8px;
}

.ert-checks {
  display: grid;
  gap: 6px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.ert-check {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  align-items: start;
  gap: 10px;
  padding: 8px 12px;
  border-radius: 8px;
  background: color-mix(in srgb, var(--surface-2) 52%, transparent);
  color: var(--on-surface);
  font-size: 13px;
}

.ert-check__icon {
  margin-top: 2px;
}

.ert-check--ok .ert-check__icon { color: var(--success); }
.ert-check--warn .ert-check__icon { color: var(--warning); }
.ert-check--error .ert-check__icon { color: var(--danger); }
.ert-check--info .ert-check__icon { color: var(--on-surface-muted); }

.ert-check__body {
  display: grid;
  gap: 4px;
  min-width: 0;
}

.ert-check__hint {
  color: var(--on-surface-muted);
  font-size: 12px;
}

.ert-details {
  font-size: 12px;
}

.ert-details summary {
  color: var(--on-surface-muted);
  cursor: pointer;
}

.ert-details pre {
  max-height: 160px;
  margin: 6px 0 0;
  overflow: auto;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font-size: 12px;
}

.ert-stages {
  display: grid;
  gap: 10px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.ert-stage {
  display: flex;
  align-items: center;
  gap: 10px;
  color: var(--on-surface-muted);
  font-size: 13px;
}

.ert-stage__icon {
  flex: 0 0 16px;
  display: inline-flex;
  justify-content: center;
}

.ert-stage--active,
.ert-stage--done,
.ert-stage--cancelled {
  color: var(--on-surface);
}

.ert-stage--done .ert-stage__icon { color: var(--success); }
.ert-stage--error { color: var(--danger); }

.ert-log-line {
  margin: 0;
  overflow: hidden;
  padding: 6px 10px;
  border-radius: 6px;
  background: color-mix(in srgb, var(--surface-2) 52%, transparent);
  color: var(--on-surface-muted);
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 12px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ert-footer {
  display: flex;
  align-items: center;
  gap: 8px;
}

.ert-footer__spacer {
  flex: 1;
}
</style>
