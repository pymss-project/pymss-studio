import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import { knownRuntimeErrorSummary, runtimeErrorCode, runtimeErrorDetails, runtimeErrorSummary, runtimeOperationError } from '../src/utils/runtimeErrors.ts'

const locales = Object.fromEntries(['zh-CN', 'en'].map(locale => [locale,
  JSON.parse(readFileSync(new URL(`../src/i18n/${locale}.json`, import.meta.url), 'utf8')).settings,
]))
const translate = (locale: string) => (key: string) => locales[locale][key.replace('settings.', '')]

for (const locale of ['zh-CN', 'en']) {
  test(`${locale} explains an incompatible manifest without repeating the worker's reinstall advice`, () => {
    const failure = runtimeOperationError({
      code: 'RUNTIME_MANIFEST_INCOMPATIBLE',
      message: 'The runtime manifest is newer than this application or has an unknown version. Reinstall the runtime.',
    })
    const summary = runtimeErrorSummary(failure, translate(locale))
    assert.match(summary, locale === 'zh-CN' ? /先更新 Studio/ : /Update Studio first/)
    assert.doesNotMatch(summary, /reinstall|重装/i)
    assert.equal(runtimeErrorDetails(failure), `${failure.code}\n${failure.message}`)
  })

  test(`${locale} distinguishes incompatible core versions from pip failures without guessing their cause`, () => {
    const summary = runtimeErrorSummary({ code: 'RUNTIME_CORE_RESOLVE_FAILED' }, translate(locale))
    assert.match(summary, locale === 'zh-CN' ? /日志/ : /log/i)
    assert.doesNotMatch(summary, /软件源|网络|PyPI|package source|connection/i)
    const incompatible = runtimeErrorSummary({ code: 'RUNTIME_CORE_VERSION_INCOMPATIBLE' }, translate(locale))
    assert.match(incompatible, locale === 'zh-CN' ? /版本要求/ : /version requirements/i)
  })

  test(`${locale} translates runtime state and cancellation codes`, () => {
    for (const code of ['RUNTIME_UPDATE_PLAN_INVALID', 'RUNTIME_UPDATE_PLAN_STALE', 'RUNTIME_CORE_UPDATE_INACTIVE', 'RUNTIME_NOT_INSTALLED', 'RUNTIME_BUSY', 'RUNTIME_PERMISSION_DENIED', 'TASK_CANCELLED',
      'RUNTIME_PROFILE_DISABLED', 'RUNTIME_PREVIEW_ACCEPTANCE_REQUIRED', 'RUNTIME_PREVIOUS_EXISTS', 'RUNTIME_LOCK_UNAVAILABLE', 'RUNTIME_CORE_RESOLVE_FAILED']) {
      const summary = runtimeErrorSummary({ code, message: 'raw worker error' }, translate(locale))
      assert.equal(typeof summary, 'string', code)
      assert.notEqual(summary, 'raw worker error')
      assert.notEqual(summary, locales[locale].runtimeCoreOperationFailed)
    }
  })
}

test('structured worker diagnostics and unknown errors remain inspectable', () => {
  const failure = runtimeOperationError({
    code: 'RUNTIME_MANIFEST_INCOMPATIBLE', message: 'Manifest version unsupported',
    detail: 'Original traceback', details: { status: 'unknown' },
    extra: { runtimeManifestVersion: 'future' }, appManifestVersion: '2026-10',
  })
  const detail = runtimeErrorDetails(failure)
  for (const expected of ['RUNTIME_MANIFEST_INCOMPATIBLE', 'Original traceback', 'unknown', 'future', '2026-10']) assert.ok(detail.includes(expected))
  assert.equal(runtimeOperationError(failure), failure)
  for (const unknown of [new Error('network unreachable'), 'IPC disconnected', { code: 'FUTURE_RUNTIME_ERROR', message: 'New failure', detail: 'Extra context' }, { code: '__proto__', message: 'Unknown code' }]) {
    assert.equal(runtimeErrorSummary(unknown, translate('zh-CN')), locales['zh-CN'].runtimeCoreOperationFailed)
    assert.ok(runtimeErrorDetails(unknown).includes(typeof unknown === 'string' ? unknown : unknown.message))
  }
})

const source = readFileSync(new URL('../src/stores/task.ts', import.meta.url), 'utf8')
const parsed = ts.createSourceFile('task.ts', source, ts.ScriptTarget.Latest, true)
const declaration = parsed.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'resolveTaskErrorMessage')
assert.ok(declaration, 'resolveTaskErrorMessage must exist')
const code = ts.transpileModule(declaration.getText(parsed), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText

for (const locale of ['zh-CN', 'en']) {
  const messages = JSON.parse(readFileSync(new URL(`../src/i18n/${locale}.json`, import.meta.url), 'utf8'))
  const resolve = vm.runInNewContext(`${code}\nresolveTaskErrorMessage`, {
    runtimeErrorSummary,
    i18n: { global: { t: (key, values = {}) => {
      const [group, name] = key.split('.')
      return Object.entries(values).reduce((text, [name, value]) => text.replaceAll(`{${name}}`, value), messages[group][name])
    } } },
  })

  test(`${locale} explains a required kernel upgrade without discarding the model feature`, () => {
    const message = resolve('RUNTIME_OUTDATED', 'raw constructor error')
    assert.match(message, locale === 'zh-CN' ? /更新内核/ : /update the kernel/i)
    assert.doesNotMatch(message, /raw constructor error/)
  })

  test(`${locale} preserves native crash status and gives a diagnostic recovery path`, () => {
    const message = resolve('WORKER_NATIVE_CRASH', 'Windows access violation (0xC0000005)')
    assert.match(message, /0xC0000005/)
    assert.match(message, locale === 'zh-CN' ? /诊断报告/ : /diagnostics/i)
    assert.match(message, /CPU/)
    assert.doesNotMatch(message, /AMD|ROCm/)
    assert.equal(resolve('UNKNOWN', 'original detail'), 'original detail')
  })

  test(`${locale} points an illegal instruction crash at the boot setting that disables CPU extensions`, () => {
    const message = resolve('WORKER_NATIVE_CRASH', 'Windows illegal instruction (0xC000001D)')
    assert.match(message, /0xC000001D/)
    for (const setting of ['bcdedit', 'xsaveremovefeature', 'xsavedisable', 'CPU']) assert.ok(message.includes(setting), setting)
    assert.doesNotMatch(resolve('WORKER_NATIVE_CRASH', 'Windows access violation (0xC0000005)'), /xsaveremovefeature/)
  })

  test(`${locale} task errors explain ROCm failures and preserve the original diagnostic`, () => {
    for (const code of ['ROCM_CONTEXT_LOST', 'ROCM_OUT_OF_MEMORY', 'ROCM_TARGET_MISSING', 'ROCM_RUNTIME_INCOMPATIBLE', 'ROCM_NATIVE_CHECK_FAILED']) {
      const original = 'HIP diagnostic: device 0, operator dispatch failed'
      const message = resolve(code, original)
      assert.match(message, /HIP diagnostic: device 0, operator dispatch failed/)
      assert.notEqual(message, original)
      assert.doesNotMatch(message, /CPU|fallback/i)
    }
    assert.match(resolve('ROCM_CONTEXT_LOST', ''), locale === 'zh-CN' ? /重新创建任务/ : /Start a new task/)
    assert.match(resolve('ROCM_OUT_OF_MEMORY', ''), locale === 'zh-CN' ? /分段长度.*并发/ : /segment size.*concurrent/)
    assert.equal(resolve('OTHER_TASK_ERROR', 'Original error'), 'Original error')
  })
}

test('a code carried only by the error text is recognised', () => {
  assert.equal(runtimeErrorCode('worker error: RUNTIME_BUSY: The runtime is in use.'), 'RUNTIME_BUSY')
  assert.equal(runtimeErrorCode('EXTERNAL_RUNTIME_UNSUPPORTED: Registering a Python environment is available on Linux'), 'EXTERNAL_RUNTIME_UNSUPPORTED')
  assert.equal(runtimeErrorCode({ code: 'TASK_CANCELLED', message: 'RUNTIME_BUSY: ignored' }), 'TASK_CANCELLED')
  assert.equal(runtimeErrorCode('worker error: CUDA: out of memory'), '')
  assert.equal(runtimeErrorCode('worker error: The registered environment no longer provides the required packages.'), '')
  const translateEn = translate('en')
  assert.equal(knownRuntimeErrorSummary('RUNTIME_BUSY', translateEn), locales.en.runtimeCoreBusy)
  assert.equal(knownRuntimeErrorSummary('EXTERNAL_RUNTIME_UNSUPPORTED', translateEn), undefined)
})
