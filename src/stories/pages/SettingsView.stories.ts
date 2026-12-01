import type { Meta, StoryObj } from '@storybook/vue3-vite'
import SettingsView from '@/views/SettingsView.vue'
import { runtimeOperationError } from '@/utils/runtimeErrors'
import { createStudioHarness, findByText, waitForElement } from '../support/studioHarness'
import {
  createMigrationState,
  STORY_CORE_VERSIONS_UPDATABLE,
  STORY_ENV_BROKEN,
  STORY_GPU_PROBE_REPORT,
  STORY_LOG_RECORDS,
  STORY_ROCM_INVENTORY,
  STORY_RUNTIME_CUDA,
  STORY_RUNTIME_MAC_MLX,
} from '../support/fixtures'

const meta: Meta = {
  title: 'Pages/Settings',
  parameters: {
    studioLayout: 'fullscreen',
  },
}

export default meta
type Story = StoryObj

export const AppearanceSection: Story = {
  render: () =>
    createStudioHarness(SettingsView, {
      route: '/settings?section=appearance',
      setup: ({ settings }) => {
        settings.scaleFactor = 1.05
      },
    }),
}

export const RuntimeSectionWindowsReadyAndUpdatable: Story = {
  render: () =>
    createStudioHarness(SettingsView, {
      route: '/settings?section=runtime',
      setup: ({ app }) => {
        app.runtimeCoreVersions = STORY_CORE_VERSIONS_UPDATABLE
        app.runtimeIncompleteBackends = ['xpu']
      },
    }),
}

export const RuntimeSectionMacOSMLX: Story = {
  render: () =>
    createStudioHarness(SettingsView, {
      route: '/settings?section=runtime',
      mock: { platform: 'macos' },
      setup: ({ app }) => {
        app.runtimeInfo = STORY_RUNTIME_MAC_MLX
      },
    }),
}

export const RuntimeSectionErrorsAndRecovery: Story = {
  render: () =>
    createStudioHarness(SettingsView, {
      route: '/settings?section=runtime',
      setup: ({ app }) => {
        app.envInfo = STORY_ENV_BROKEN
        app.runtimeInfo = {
          ...STORY_RUNTIME_CUDA,
          recoveryRequired: true,
          recoveryError: { code: 'RUNTIME_SWAP_INCOMPLETE', message: 'Previous runtime activation was interrupted.' },
        }
        app.runtimeInstallStatus = 'error'
        app.runtimeInstallBackend = 'rocm'
        app.runtimeInstallMessage = 'Failed to unpack torch-rocm wheel: disk quota exceeded.'
        app.runtimeInstallLogs = STORY_LOG_RECORDS
        app.runtimeCoreUpdateStatus = 'error'
        app.runtimeCoreUpdateError = runtimeOperationError({
          code: 'RUNTIME_MANIFEST_INCOMPATIBLE',
          message: 'Current Studio version requires an app update before upgrading pymss core to 2.2.0.',
        })
      },
    }),
}

export const TriggeredRocmInstallerModal: Story = {
  render: () =>
    createStudioHarness(SettingsView, {
      route: '/settings?section=runtime',
      setup: ({ app }) => {
        app.runtimeHardwareInventory = STORY_ROCM_INVENTORY
        app.runtimeInfo = {
          ...STORY_RUNTIME_CUDA,
          gpuVendors: ['nvidia', 'amd'],
        }
      },
    }),
  play: async () => {
    const btn = await waitForElement(() => findByText(document, 'button', ['管理 ROCm', '安装 ROCm', 'Manage ROCm', 'Install ROCm']))
    btn?.click()
  },
}

export const TriggeredRuntimeGpuProbeModal: Story = {
  render: () =>
    createStudioHarness(SettingsView, {
      route: '/settings?section=runtime',
      setup: ({ app }) => {
        app.runtimeInfo = {
          ...STORY_RUNTIME_CUDA,
          backend: 'rocm',
          installedBackend: 'rocm',
          gpuProbeReport: STORY_GPU_PROBE_REPORT,
          installedEnvironments: [
            {
              ...STORY_RUNTIME_CUDA.installedEnvironments![0]!,
              backend: 'rocm',
              torchBackend: 'rocm',
              profileId: 'rocm-win-preview-7',
              installedTargets: ['gfx1100'],
              gpuProbeReport: STORY_GPU_PROBE_REPORT,
            },
          ],
        }
        app.runtimeGpuProbeReport = STORY_GPU_PROBE_REPORT
        app.runtimeGpuProbeStatus = 'success'
      },
    }),
  play: async () => {
    const btn = await waitForElement(() => findByText(document, 'button', ['GPU 兼容性结果', '检测结果', 'GPU 结果', 'GPU results', 'Check results']))
    btn?.click()
  },
}

export const TriggeredRuntimeInstallLogModal: Story = {
  render: RuntimeSectionErrorsAndRecovery.render,
  play: async () => {
    const btn = await waitForElement(() => findByText(document, 'button', ['查看日志', '安装日志', 'View log', 'Show log']))
    btn?.click()
  },
}

export const PathsSectionAndInUseWarning: Story = {
  render: () =>
    createStudioHarness(SettingsView, {
      route: '/settings?section=paths',
      setup: ({ model }) => {
        model.downloadStates = { 'SCNet-XL-Instrumental-v2': 'downloading' }
      },
    }),
}

export const PathsMigrationConfirmModal: Story = {
  render: () =>
    createStudioHarness(SettingsView, {
      route: '/settings?section=paths',
      setup: ({ settings }) => {
        settings.modelDirMigrationState = createMigrationState({
          status: 'confirm',
          preparation: {
            currentModelDir: 'D:/PymssStudio/Models',
            targetModelDir: 'E:/AudioAssets/PymssModels',
            sameAsCurrent: false,
            sourceDirExists: true,
            targetDirExists: true,
            targetDirEmpty: false,
            fileCount: 8,
            totalBytes: 2_450_000_000,
            conflictCount: 2,
            diskAvailableBytes: 1_200_000_000,
            diskInsufficient: true,
          },
        })
      },
    }),
}

export const PathsMigrationProgressAndConflictModal: Story = {
  render: () =>
    createStudioHarness(SettingsView, {
      route: '/settings?section=paths',
      setup: ({ settings }) => {
        settings.modelDirMigrationState = createMigrationState({
          status: 'conflict',
          conflict: {
            sourcePath: 'D:/PymssStudio/Models/bs_roformer_1297.ckpt',
            relativePath: 'bs_roformer_1297.ckpt',
            destinationPath: 'E:/AudioAssets/PymssModels/bs_roformer_1297.ckpt',
            existingSizeBytes: 639_631_360,
            incomingSizeBytes: 639_631_360,
          },
        })
      },
    }),
}

export const DefaultsSectionWithCustomProxy: Story = {
  render: () =>
    createStudioHarness(SettingsView, {
      route: '/settings?section=defaults',
      setup: ({ settings }) => {
        settings.proxyMode = 'custom'
        settings.proxyUrl = 'http://127.0.0.1:7890'
        settings.proxyBypass = 'localhost,127.0.0.1,modelscope.cn'
        settings.maxConcurrentSeparations = 2
        settings.developerMode = true
      },
    }),
}

export const AboutSectionWithUpdateAvailable: Story = {
  render: () =>
    createStudioHarness(SettingsView, {
      route: '/settings?section=about',
      setup: ({ update, settings }) => {
        settings.beginnerGuideProgress = { status: 'active', step: 8 }
        update.status = 'available'
        update.currentVersion = '0.0.12'
        update.latestVersion = '0.0.14-beta.1'
        update.releaseDate = '2026-11-30'
        update.releaseNotes = '### Highlights\n- Added multi-track audio editor VST3/AU insert chains.\n- Improved BS-Roformer mixed precision memory usage.\n- Added Storybook 10 UI workbench.'
        update.availableUpdate = {
          currentVersion: '0.0.12',
          version: '0.0.14-beta.1',
          date: '2026-11-30',
          body: update.releaseNotes,
          prerelease: true,
          distribution: 'inno',
          autoUpdateSupported: true,
          requiresManualInstall: false,
          source: 'modelscope',
        }
      },
    }),
}

export const AboutSectionMacIntegrityInvalid: Story = {
  render: () =>
    createStudioHarness(SettingsView, {
      route: '/settings?section=about',
      mock: { platform: 'macos' },
      setup: ({ update }) => {
        update.integrity = {
          supported: true,
          valid: false,
          repairSupported: true,
          detail: 'Code signature verification failed for Contents/Resources/python/worker.py.',
        }
      },
    }),
}

export const TriggeredAboutParameterHelpModal: Story = {
  render: AboutSectionWithUpdateAvailable.render,
  play: async () => {
    const btn = await waitForElement(() => findByText(document, 'button', ['参数说明', '参数帮助', 'Parameter help', 'Parameters']))
    btn?.click()
  },
}
