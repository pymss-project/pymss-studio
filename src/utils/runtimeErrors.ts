/** Keep worker diagnostics intact while translating the user-facing summary by code. */
export class RuntimeOperationError extends Error {
  readonly code: string
  readonly diagnostics: Record<string, unknown>

  constructor(value: unknown) {
    const source = value !== null && typeof value === 'object' ? value as Record<string, unknown> : {}
    super(typeof source.message === 'string' ? source.message : String(value ?? 'Runtime operation failed'))
    this.name = 'RuntimeOperationError'
    this.code = typeof source.code === 'string' ? source.code : ''
    this.diagnostics = Object.fromEntries(Object.entries(source).filter(([key]) => !['name', 'code', 'message', 'stack'].includes(key)))
  }
}

export function runtimeOperationError(value: unknown): RuntimeOperationError {
  return value instanceof RuntimeOperationError ? value : new RuntimeOperationError(value)
}

const SUMMARY_KEYS: Record<string, string> = {
  RUNTIME_MANIFEST_INCOMPATIBLE: 'settings.runtimeCoreManifestIncompatible',
  RUNTIME_CORE_UPDATE_INACTIVE: 'settings.runtimeCoreInactive',
  RUNTIME_CORE_RESOLVE_FAILED: 'settings.runtimeCoreResolveFailed',
  RUNTIME_CORE_VERSION_INCOMPATIBLE: 'settings.runtimeCoreVersionIncompatible',
  RUNTIME_NOT_INSTALLED: 'settings.runtimeCoreNotInstalled',
  RUNTIME_UPDATE_PLAN_INVALID: 'settings.runtimeCorePlanInvalid',
  RUNTIME_UPDATE_PLAN_STALE: 'settings.runtimeCorePlanInvalid',
  RUNTIME_BUSY: 'settings.runtimeCoreBusy',
  RUNTIME_PERMISSION_DENIED: 'settings.runtimeCorePermissionDenied',
  TASK_CANCELLED: 'settings.runtimeCoreOperationCancelled',
  RUNTIME_PROFILE_INVALID: 'settings.runtimeProfileInvalid',
  RUNTIME_PROFILE_STATE_CHANGED: 'settings.runtimeCorePlanInvalid',
  RUNTIME_PROFILE_DISABLED: 'settings.runtimeProfileUnavailable',
  RUNTIME_PREVIEW_ACCEPTANCE_REQUIRED: 'settings.runtimeRocmPreviewRequired',
  RUNTIME_PREVIOUS_EXISTS: 'settings.runtimePreviousExists',
  RUNTIME_LOCK_UNAVAILABLE: 'settings.runtimeLockUnavailable',
  RUNTIME_RECOVERY_REQUIRED: 'settings.runtimeRecoveryRequired',
  RUNTIME_RECOVERY_FAILED: 'settings.runtimeRecoveryFailed',
  RUNTIME_ROLLBACK_FAILED: 'settings.runtimeEnvironmentRollbackFailed',
  RUNTIME_GPU_VALIDATION_FAILED: 'settings.runtimeRocmActivationFailed',
  ROCM_RUNTIME_UNAVAILABLE: 'settings.runtimeGpuUnavailable',
  ROCM_DEVICE_UNAVAILABLE: 'settings.runtimeGpuUnavailable',
  ROCM_PROBE_INVALID_REQUEST: 'settings.runtimeGpuProbeInvalid',
  ROCM_PROBE_CLEANUP_FAILED: 'settings.runtimeGpuProbeCleanupFailed',
  ROCM_PROBE_FAILED: 'settings.runtimeGpuProbeFailed',
  ROCM_PROBE_TIMEOUT: 'settings.runtimeGpuProbeTimeout',
  ROCM_CONTEXT_LOST: 'settings.runtimeRocmContextLost',
  ROCM_OUT_OF_MEMORY: 'settings.runtimeRocmOutOfMemory',
  ROCM_TARGET_MISSING: 'settings.runtimeRocmTargetMissing',
  ROCM_RUNTIME_INCOMPATIBLE: 'settings.runtimeRocmIncompatible',
  ROCM_NATIVE_CHECK_FAILED: 'settings.runtimeRocmNativeCheckFailed',
}

// Rust reports admission, platform and time-limit failures as text: `worker error: CODE: message`.
const TEXT_CODE = /^(?:worker error: )?([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+): /

/** The code of a failure, including one that only its message carries. */
export function runtimeErrorCode(value: unknown): string {
  const error = runtimeOperationError(value)
  return error.code || TEXT_CODE.exec(error.message)?.[1] || ''
}

/** The summary of a code that has a dedicated message. */
export function knownRuntimeErrorSummary(code: string, translate: (key: string) => string): string | undefined {
  return Object.hasOwn(SUMMARY_KEYS, code) ? translate(SUMMARY_KEYS[code]!) : undefined
}

export function runtimeErrorSummary(value: unknown, translate: (key: string) => string): string {
  const code = runtimeOperationError(value).code
  return translate(Object.hasOwn(SUMMARY_KEYS, code) ? SUMMARY_KEYS[code]! : 'settings.runtimeCoreOperationFailed')
}

export function runtimeErrorDetails(value: unknown): string {
  const error = runtimeOperationError(value)
  const details = Object.entries(error.diagnostics).map(([key, value]) => {
    if (value === null || value === undefined || value === '') return ''
    if (typeof value === 'string') return `${key}: ${value}`
    try { return `${key}: ${JSON.stringify(value, null, 2)}` } catch { return `${key}: ${String(value)}` }
  })
  return [error.code, error.message, ...details].filter(Boolean).join('\n')
}
