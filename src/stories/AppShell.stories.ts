import { defineComponent, onBeforeUnmount, onMounted, ref } from 'vue'
import type { Meta, StoryObj } from '@storybook/vue3-vite'
import App from '@/App.vue'
import TitleBar from '@/components/TitleBar.vue'
import SideNav from '@/components/SideNav.vue'
import StartupOnboarding from '@/components/StartupOnboarding.vue'
import BeginnerGuide from '@/components/BeginnerGuide.vue'
import ParameterFieldGuide from '@/components/ParameterFieldGuide.vue'
import GuideDemoHost from '@/components/onboarding/GuideDemoHost.vue'
import ViewportRecoveryOverlay from '@/components/ViewportRecoveryOverlay.vue'
import WorkflowRecoveryNotice from '@/components/workflow/WorkflowRecoveryNotice.vue'
import { PARAMETER_GUIDES } from '@/features/onboarding/parameters'
import { createStudioHarness, waitForElement } from './support/studioHarness'
import {
  createMigrationState,
  STORY_CORE_VERSIONS_UPDATABLE,
  STORY_ENV_BROKEN,
  STORY_RUNTIME_MISSING,
  STORY_TASK_RUNNING,
} from './support/fixtures'

const meta: Meta = {
  title: 'App Shell/Shell & Global Overlays',
  parameters: {
    studioLayout: 'fullscreen',
  },
}

export default meta
type Story = StoryObj

export const FullStudioShell: Story = {
  render: () =>
    createStudioHarness(App, {
      route: '/',
      shell: 'none',
    }),
}

export const FullStudioShellDeveloperMode: Story = {
  render: () =>
    createStudioHarness(App, {
      route: '/debug',
      shell: 'none',
      setup: ({ settings }) => {
        settings.developerMode = true
      },
    }),
}

export const WindowTitleBarAndSideNav: Story = {
  parameters: { studioLayout: 'padded' },
  render: () =>
    createStudioHarness(
      defineComponent({
        components: { TitleBar, SideNav },
        template: `
          <div style="display: grid; gap: 24px;">
            <div style="position: relative; height: 48px; border: 1px solid var(--outline); border-radius: 10px; overflow: hidden; background: var(--surface-1);">
              <TitleBar />
            </div>
            <div style="display: flex; gap: 24px; align-items: stretch;">
              <div style="height: 560px; border: 1px solid var(--outline); border-radius: 10px; overflow: hidden;">
                <SideNav />
              </div>
              <div style="padding: 16px; color: var(--on-surface-muted); font-size: 13px;">
                <p style="margin: 0 0 8px;">左侧为真实 <code>SideNav.vue</code>（当前已开启 <code>developerMode</code>，底部可见调试入口）。</p>
                <p style="margin: 0;">上方为真实 <code>TitleBar.vue</code>（Windows/Linux 无边框窗口顶栏，含最小化/最大化/关闭拦截）。</p>
              </div>
            </div>
          </div>
        `,
      }),
      {
        route: '/',
        shell: 'none',
        setup: ({ settings, task }) => {
          settings.developerMode = true
          task.tasks = [STORY_TASK_RUNNING]
        },
      },
    ),
}

export const WorkerEventConnectionAlert: Story = {
  render: () =>
    createStudioHarness(App, {
      route: '/',
      shell: 'none',
      setup: ({ app }) => {
        app.setWorkerEventConnection('error', 'IPC channel pymss://worker-event disconnected unexpectedly.')
      },
    }),
}

export const DeferredUpdateModal: Story = {
  render: () =>
    createStudioHarness(App, {
      route: '/',
      shell: 'none',
      setup: ({ update }) => {
        update.status = 'ready'
        update.latestVersion = '0.0.14'
        update.deferredVersion = '0.0.14'
        update.availableUpdate = {
          currentVersion: '0.0.12',
          version: '0.0.14',
          prerelease: false,
          distribution: 'inno',
          autoUpdateSupported: true,
          requiresManualInstall: false,
          source: 'github',
        }
      },
    }),
}

export const DeferredUpdateModalBlocked: Story = {
  render: () =>
    createStudioHarness(App, {
      route: '/',
      shell: 'none',
      setup: ({ app, update }) => {
        app.runtimeInstallStatus = 'installing'
        update.status = 'ready'
        update.latestVersion = '0.0.14-beta.2'
        update.deferredVersion = '0.0.14-beta.2'
        update.availableUpdate = {
          currentVersion: '0.0.12',
          version: '0.0.14-beta.2',
          prerelease: true,
          distribution: 'inno',
          autoUpdateSupported: true,
          requiresManualInstall: false,
          source: 'modelscope',
        }
      },
    }),
}

export const ManualUpdateModal: Story = {
  render: () =>
    createStudioHarness(App, {
      route: '/',
      shell: 'none',
      setup: ({ update }) => {
        update.status = 'available'
        update.latestVersion = '0.0.15'
        update.manualInstallUrl = 'https://github.com/pymss-project/pymss-studio/releases/tag/v0.0.15'
        update.updateMessage = 'Portable 7z 构建不支持在线覆盖更新，请前往 GitHub Releases 手动下载完整压缩包。'
        update.availableUpdate = {
          currentVersion: '0.0.12',
          version: '0.0.15',
          prerelease: false,
          distribution: 'portable',
          autoUpdateSupported: false,
          requiresManualInstall: true,
          manualInstallUrl: update.manualInstallUrl,
          updateMessage: update.updateMessage,
        }
      },
    }),
}

export const RuntimeCoreStartupPrompt: Story = {
  render: () =>
    createStudioHarness(App, {
      route: '/',
      shell: 'none',
      setup: ({ app, settings }) => {
        settings.beginnerGuideInvitationSeen = true
        app.runtimeCoreVersions = STORY_CORE_VERSIONS_UPDATABLE
      },
    }),
}

export const UpdateOverlayDownloading: Story = {
  render: () =>
    createStudioHarness(App, {
      route: '/',
      shell: 'none',
      setup: ({ update }) => {
        update.status = 'downloading'
        update.latestVersion = '0.0.14'
        update.downloadDownloadedBytes = 64_200_000
        update.downloadTotalBytes = 98_500_000
        update.downloadSpeedBytesPerSecond = 14_800_000
        update.downloadLogs = [
          { at: '00:41:02', message: 'Selected download mirror: ModelScope' },
          { at: '00:41:03', message: 'Downloading pymss-studio_0.0.14_x64-setup.exe (93.9 MB)' },
          { at: '00:41:08', message: 'Progress 65% · 14.1 MB/s' },
        ]
      },
    }),
}

export const UpdateOverlayRestartRequired: Story = {
  render: () =>
    createStudioHarness(App, {
      route: '/',
      shell: 'none',
      setup: ({ update }) => {
        update.status = 'restart-required'
        update.restartRequired = true
        update.latestVersion = '0.0.14'
        update.downloadLogs = [
          { at: '00:41:12', message: 'Installer verified and staged.' },
          { at: '00:41:13', message: 'Waiting for application exit to finalize update.' },
        ]
      },
    }),
}

export const UpdateOverlayFailed: Story = {
  render: () =>
    createStudioHarness(App, {
      route: '/',
      shell: 'none',
      setup: ({ update }) => {
        update.status = 'failed'
        update.installErrorVisible = true
        update.installFailed = true
        update.error = 'Checksum mismatch: downloaded package signature could not be verified.'
        update.downloadLogs = [
          { at: '00:41:02', message: 'Selected download mirror: GitHub' },
          { at: '00:41:19', message: 'ERROR: SHA256 digest mismatch — aborted installation.' },
        ]
      },
    }),
}

export const UpdateOverlayMacRepairing: Story = {
  render: () =>
    createStudioHarness(App, {
      route: '/',
      shell: 'none',
      mock: { platform: 'macos' },
      setup: ({ update }) => {
        update.repairing = true
        update.status = 'downloading'
        update.downloadDownloadedBytes = 42_000_000
        update.downloadTotalBytes = 105_000_000
        update.downloadSpeedBytesPerSecond = 9_500_000
        update.downloadLogs = [
          { at: '00:42:01', message: 'Fetching version-pinned macOS repair manifest…' },
          { at: '00:42:05', message: 'Downloading repair archive (40%)' },
        ]
      },
    }),
}

export const CorruptedWorkflowRecoveryNotice: Story = {
  render: () =>
    createStudioHarness(WorkflowRecoveryNotice, {
      route: '/workflows',
      shell: 'main',
      setup: ({ workflow }) => {
        workflow.recoveryBackupPath = 'D:/PymssStudio/Settings/workflow-state.corrupted.20261201.bak.json'
      },
    }),
}

export const StartupOnboardingWelcome: Story = {
  render: () =>
    createStudioHarness(StartupOnboarding, {
      route: '/',
      shell: 'main',
      setup: ({ settings }) => {
        settings.startupOnboardingSeen = false
      },
    }),
}

export const StartupOnboardingRuntimeWindows: Story = {
  render: () =>
    createStudioHarness(StartupOnboarding, {
      route: '/',
      shell: 'main',
      setup: ({ settings }) => {
        settings.startupOnboardingSeen = false
      },
    }),
  play: async () => {
    for (let i = 0; i < 3; i += 1) {
      const nextBtn = await waitForElement<HTMLButtonElement>('.onboarding-footer .n-button--primary-type')
      nextBtn?.click()
      await new Promise(r => setTimeout(r, 120))
    }
  },
}

export const StartupOnboardingRuntimeMissingError: Story = {
  render: () =>
    createStudioHarness(StartupOnboarding, {
      route: '/',
      shell: 'main',
      mock: {
        overrides: {
          runtime_info: STORY_RUNTIME_MISSING,
          get_env_info: STORY_ENV_BROKEN,
        },
      },
      setup: ({ app, settings }) => {
        settings.startupOnboardingSeen = false
        app.runtimeInfo = STORY_RUNTIME_MISSING
        app.envInfo = STORY_ENV_BROKEN
      },
    }),
  play: async () => {
    for (let i = 0; i < 3; i += 1) {
      const nextBtn = await waitForElement<HTMLButtonElement>('.onboarding-footer .n-button--primary-type')
      nextBtn?.click()
      await new Promise(r => setTimeout(r, 120))
    }
  },
}

export const StartupOnboardingMigrationConflictModal: Story = {
  render: () =>
    createStudioHarness(StartupOnboarding, {
      route: '/',
      shell: 'main',
      setup: ({ settings }) => {
        settings.startupOnboardingSeen = false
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

export const BeginnerGuideInvitation: Story = {
  render: () =>
    createStudioHarness(
      defineComponent({
        components: { BeginnerGuide },
        template: '<BeginnerGuide :enabled="true" />',
      }),
      {
        route: '/',
        shell: 'main',
        setup: ({ beginnerGuide, settings }) => {
          settings.beginnerGuideInvitationSeen = false
          settings.beginnerGuideProgress = { status: 'pending', step: 0 }
          beginnerGuide.phase = 'invitation'
        },
      },
    ),
}

export const BeginnerGuideResumeInvitation: Story = {
  render: () =>
    createStudioHarness(
      defineComponent({
        components: { BeginnerGuide },
        template: '<BeginnerGuide :enabled="true" />',
      }),
      {
        route: '/',
        shell: 'main',
        setup: ({ beginnerGuide, settings }) => {
          settings.beginnerGuideInvitationSeen = true
          settings.beginnerGuideProgress = { status: 'active', step: 9, stepId: 'output' }
          beginnerGuide.phase = 'invitation'
        },
      },
    ),
}

export const BeginnerGuideCoachSpotlight: Story = {
  render: () =>
    createStudioHarness(
      defineComponent({
        components: { App, BeginnerGuide },
        template: '<App />',
      }),
      {
        route: '/',
        shell: 'none',
        tutorialFrame: true,
        setup: ({ beginnerGuide, settings }) => {
          settings.beginnerGuideProgress = { status: 'active', step: 0, stepId: 'workspace' }
          beginnerGuide.start()
        },
      },
    ),
}

export const BeginnerGuidePausedBanner: Story = {
  render: () =>
    createStudioHarness(
      defineComponent({
        components: { App },
        template: '<App />',
      }),
      {
        route: '/',
        shell: 'none',
        tutorialFrame: true,
        setup: ({ beginnerGuide, settings }) => {
          settings.beginnerGuideProgress = { status: 'active', step: 5, stepId: 'input' }
          beginnerGuide.phase = 'paused'
          beginnerGuide.pauseReason = 'page'
        },
      },
    ),
}

export const ParameterFieldGuideSpotlight: Story = {
  parameters: { studioLayout: 'padded' },
  render: () =>
    createStudioHarness(
      defineComponent({
        components: { ParameterFieldGuide },
        setup() {
          const targetRef = ref<HTMLElement | null>(null)
          const paramGuide = PARAMETER_GUIDES.find(item => item.id === 'overlap_size') || PARAMETER_GUIDES[0]!
          onMounted(() => {
            // Ensure target ref is bound for teleport spotlight
          })
          return { targetRef, paramGuide }
        },
        template: `
          <div class="settings-modal" style="position: relative; width: 680px; min-height: 440px; padding: 28px; border-radius: 16px; border: 1px solid var(--outline); background: var(--surface-1);">
            <h3 style="margin: 0 0 18px; color: var(--on-surface-heading);">推理参数配置（字段聚光灯演示容器）</h3>
            <div ref="targetRef" data-parameter-guide="overlap_size" style="padding: 16px; border-radius: 12px; border: 1px solid var(--primary-border); background: var(--surface-2); max-width: 320px;">
              <strong>重叠长度（overlap_size）</strong>
              <p style="margin: 6px 0 0; font-size: 12px; color: var(--on-surface-muted);">97,020 samples · 20% 共享重叠区</p>
            </div>
            <ParameterFieldGuide :parameter="paramGuide" :target="targetRef" />
          </div>
        `,
      }),
      {
        route: '/',
        shell: 'none',
        setup: ({ beginnerGuide }) => {
          beginnerGuide.phase = 'running'
          beginnerGuide.registerParameters([...PARAMETER_GUIDES])
        },
      },
    ),
}

export const GuideDemoHostLoadingOverlay: Story = {
  render: () =>
    createStudioHarness(
      defineComponent({
        components: { GuideDemoHost },
        setup() {
          const hostWrap = ref<HTMLElement | null>(null)
          let observer: MutationObserver | null = null

          function neutralizeTutorialIframe() {
            const root = hostWrap.value
            if (!root) return
            for (const iframe of root.querySelectorAll('iframe')) {
              const src = iframe.getAttribute('src') || ''
              if (src && src !== 'about:blank') {
                iframe.style.visibility = 'hidden'
                iframe.setAttribute('src', 'about:blank')
              }
            }
          }

          onMounted(() => {
            neutralizeTutorialIframe()
            if (hostWrap.value) {
              observer = new MutationObserver(() => neutralizeTutorialIframe())
              observer.observe(hostWrap.value, {
                childList: true,
                subtree: true,
                attributes: true,
                attributeFilter: ['src'],
              })
            }
          })

          onBeforeUnmount(() => {
            observer?.disconnect()
            observer = null
          })

          return { hostWrap }
        },
        template: `
          <div ref="hostWrap">
            <GuideDemoHost
              locale="zh-CN"
              theme-mode="dark"
              theme-accent="blue"
              platform="win32"
              :progress="{ status: 'active', step: 0 }"
            />
          </div>
        `,
      }),
      { route: '/', shell: 'none' },
    ),
}

export const ViewportRecoveryOverlayTooSmall: Story = {
  parameters: {
    viewport: { defaultViewport: 'tooSmall700' },
  },
  render: () =>
    createStudioHarness(
      defineComponent({
        components: { ViewportRecoveryOverlay },
        template: `
          <div class="app-shell" style="position: relative; width: 100%; height: 100vh;">
            <div style="padding: 32px; color: var(--on-surface-muted);">
              请将 Storybook 视口切换到 <strong>Viewport Recovery 700×500</strong>（或缩小窗口至小于 760×560）即可看到 <code>ViewportRecoveryOverlay</code> 实时触发！
            </div>
            <ViewportRecoveryOverlay :enabled="true" />
          </div>
        `,
      }),
      {
        route: '/',
        shell: 'none',
        setup: ({ settings }) => {
          settings.scaleFactor = 1.25
        },
      },
    ),
}
