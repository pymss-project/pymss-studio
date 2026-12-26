import { computed } from 'vue'
import type { useAppStore } from '@/stores/app'
import type { useUpdateStore } from '@/stores/update'
import { activeRuntimeEnvironment, runtimeCoreSyncAvailable, runtimeCoreUpdateAvailable, runtimeManifestStatus } from '../utils/runtime.ts'

export function useUpdateAvailability(app: ReturnType<typeof useAppStore>, updates: ReturnType<typeof useUpdateStore>) {
  return computed(() => {
    const env = app.externalRuntimeNeedsCheck ? undefined : activeRuntimeEnvironment(app.runtimeInfo)
    const manifest = app.runtimeInfo?.manifestVersion
    const comparison = app.runtimeCoreVersions?.packages?.pymss
    const installed = env?.pymssVersion || env?.packageVersions?.pymss
    const external = env?.backend === 'external'
    const supported = Boolean(app.runtimeCoreUpdateSupported && env && (external
      ? app.externalRuntimeSupported && env.pythonPath
      : env.coreUpdateSupported !== false))
    const version = supported && (external
      ? Boolean(comparison?.latestVersion && comparison.updateAvailable && comparison.currentVersion === installed)
      : runtimeCoreUpdateAvailable(env, app.runtimeCoreVersions, manifest))
    const sync = supported && (external
      ? runtimeManifestStatus(env, manifest) === 'older' && Boolean(comparison?.latestVersion)
      : runtimeCoreSyncAvailable(env, manifest))
    const core = version || sync
    const software = updates.hasUpdate && !updates.restartRequired
    const combinedHint = updates.status === 'downloaded'
      ? (version ? 'settings.updateSummaryReadyAndCore' : 'settings.updateSummaryReadyAndSync')
      : (version ? 'settings.bothUpdatesHint' : 'settings.softwareAndSyncHint')
    return { env, external, supported, version, sync, core, software, combinedHint, count: Number(software) + Number(core) }
  })
}

export function focusUpdateTarget(hash: string) {
  if (!['#update-summary', '#software-update', '#core-update'].includes(hash)) return
  const target = document.getElementById(hash.slice(1))
  if (!target) return
  target.focus({ preventScroll: true })
  target.scrollIntoView({ block: 'nearest' })
}
