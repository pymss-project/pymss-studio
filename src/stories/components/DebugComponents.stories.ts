import { defineComponent } from 'vue'
import type { Meta, StoryObj } from '@storybook/vue3-vite'
import ApplicationUpdateDiagnostics from '@/components/debug/ApplicationUpdateDiagnostics.vue'
import EditorHostDiagnostics from '@/components/debug/EditorHostDiagnostics.vue'
import NetworkDiagnostics from '@/components/debug/NetworkDiagnostics.vue'
import PluginDiagnosticsPanel from '@/components/debug/PluginDiagnosticsPanel.vue'
import PluginSourcePanel from '@/components/debug/PluginSourcePanel.vue'
import RenderDiagnostics from '@/components/debug/RenderDiagnostics.vue'
import StorageDiagnostics from '@/components/debug/StorageDiagnostics.vue'
import WorkflowResultDiagnostics from '@/components/debug/WorkflowResultDiagnostics.vue'
import { createStudioHarness } from '../support/studioHarness'
import {
  STORY_BUSINESS_DIAGNOSTIC,
  STORY_NETWORK_DIAGNOSTIC,
  STORY_OUTPUT_DIAGNOSTIC,
  STORY_PLUGIN_DIAGNOSTIC,
  STORY_RENDER_DIAGNOSTIC,
  STORY_STORAGE_DIAGNOSTIC,
  STORY_UPDATE_DIAGNOSTIC_DOWNLOADING,
  STORY_UPDATE_DIAGNOSTIC_ERROR,
  STORY_UPDATE_DIAGNOSTIC_IDLE,
  STORY_WORKFLOW_RESULT_DIAGNOSTIC,
} from '../support/fixtures'

const meta: Meta = {
  title: 'Components/Debug Diagnostics',
}

export default meta
type Story = StoryObj

export const ApplicationUpdateDiagnosticsStates: Story = {
  render: () =>
    createStudioHarness(
      defineComponent({
        components: { ApplicationUpdateDiagnostics },
        setup() {
          return {
            idle: STORY_UPDATE_DIAGNOSTIC_IDLE,
            downloading: STORY_UPDATE_DIAGNOSTIC_DOWNLOADING,
            failed: STORY_UPDATE_DIAGNOSTIC_ERROR,
          }
        },
        template: `
          <div style="display: grid; gap: 16px; max-width: 820px;">
            <ApplicationUpdateDiagnostics :snapshot="idle" />
            <ApplicationUpdateDiagnostics :snapshot="downloading" />
            <ApplicationUpdateDiagnostics :snapshot="failed" />
          </div>
        `,
      }),
      { shell: 'none' },
    ),
}

export const EditorHostAndWorkflowResultDiagnostics: Story = {
  render: () =>
    createStudioHarness(
      defineComponent({
        components: { EditorHostDiagnostics, WorkflowResultDiagnostics },
        setup() {
          return {
            business: STORY_BUSINESS_DIAGNOSTIC,
            wfResult: {
              ...STORY_WORKFLOW_RESULT_DIAGNOSTIC,
              workflow: {
                ...STORY_WORKFLOW_RESULT_DIAGNOSTIC.workflow,
                recoveryBackupPath: 'D:/PymssStudio/Settings/workflow-state.bak.json',
                lastMutationError: { message: 'Revision conflict detected', code: 'WORKFLOW_REVISION_CONFLICT', at: new Date().toISOString() },
              },
            },
            outputs: STORY_OUTPUT_DIAGNOSTIC,
          }
        },
        template: `
          <div style="display: grid; gap: 16px; max-width: 860px;">
            <EditorHostDiagnostics :snapshot="business" :loading="false" error="" />
            <WorkflowResultDiagnostics :snapshot="wfResult" :outputs="outputs" :loading="false" error="" />
          </div>
        `,
      }),
      { shell: 'none' },
    ),
}

export const NetworkStorageAndRenderDiagnostics: Story = {
  render: () =>
    createStudioHarness(
      defineComponent({
        components: { NetworkDiagnostics, StorageDiagnostics, RenderDiagnostics },
        setup() {
          return {
            network: STORY_NETWORK_DIAGNOSTIC,
            storage: STORY_STORAGE_DIAGNOSTIC,
            render: STORY_RENDER_DIAGNOSTIC,
          }
        },
        template: `
          <div style="display: grid; gap: 16px; max-width: 860px;">
            <NetworkDiagnostics :snapshot="network" :busy="false" :disabled="false" />
            <StorageDiagnostics :snapshot="storage" :busy="false" error="" :disabled="false" />
            <RenderDiagnostics :snapshot="render" :loading="false" error="" :disabled="false" />
          </div>
        `,
      }),
      { shell: 'none' },
    ),
}

export const PluginDiagnosticsAndSourcePanel: Story = {
  render: () =>
    createStudioHarness(
      defineComponent({
        components: { PluginDiagnosticsPanel, PluginSourcePanel },
        setup() {
          return { pluginDiag: STORY_PLUGIN_DIAGNOSTIC }
        },
        template: `
          <div style="display: grid; gap: 16px; max-width: 960px;">
            <PluginDiagnosticsPanel :snapshot="pluginDiag" :loading="false" :verifying="false" error="" />
            <PluginSourcePanel />
          </div>
        `,
      }),
      { shell: 'none' },
    ),
}
