import { defineComponent, ref } from 'vue'
import type { Meta, StoryObj } from '@storybook/vue3-vite'
import WorkflowCreateChooser from '@/components/workflow/WorkflowCreateChooser.vue'
import WorkflowDescriptionDialog from '@/components/workflow/WorkflowDescriptionDialog.vue'
import WorkflowDescriptionEditor from '@/components/workflow/WorkflowDescriptionEditor.vue'
import WorkflowDescriptionPreview from '@/components/workflow/WorkflowDescriptionPreview.vue'
import WorkflowExecutionProgress from '@/components/workflow/WorkflowExecutionProgress.vue'
import WorkflowInferenceParameters from '@/components/workflow/WorkflowInferenceParameters.vue'
import WorkflowInfo from '@/components/workflow/WorkflowInfo.vue'
import WorkflowNodeBindings from '@/components/workflow/WorkflowNodeBindings.vue'
import WorkflowNodeEditorLite from '@/components/workflow/WorkflowNodeEditorLite.vue'
import WorkflowNodeLog from '@/components/workflow/WorkflowNodeLog.vue'
import WorkflowNumberInput from '@/components/workflow/WorkflowNumberInput.vue'
import WorkflowOverviewPreview from '@/components/workflow/WorkflowOverviewPreview.vue'
import WorkflowRecoveryNotice from '@/components/workflow/WorkflowRecoveryNotice.vue'
import WorkflowResultPreview from '@/components/workflow/WorkflowResultPreview.vue'
import WorkflowRevisionConflictModal from '@/components/workflow/WorkflowRevisionConflictModal.vue'
import WorkflowRunPanel from '@/components/workflow/WorkflowRunPanel.vue'
import WorkflowSimpleNodeEditor from '@/components/workflow/WorkflowSimpleNodeEditor.vue'
import { hydrateSimpleWorkflow } from '@/utils/workflowSimple'
import { createStudioHarness } from '../support/studioHarness'
import {
  STORY_COMFY_WORKFLOW_DEF,
  STORY_LOG_RECORDS,
  STORY_MODELS,
  STORY_SIMPLE_WORKFLOW_DEF,
  STORY_TASK_DONE_SINGLE,
  STORY_TASK_DONE_WORKFLOW_BATCH,
  STORY_TASK_FAILED_OOM,
  STORY_WORKFLOW_NODE_STATES,
  STORY_WORKFLOWS,
} from '../support/fixtures'

const meta: Meta = {
  title: 'Components/Workflow',
}

export default meta
type Story = StoryObj

export const OverviewPreviewGallery: Story = {
  render: () =>
    createStudioHarness(
      defineComponent({
        components: { WorkflowOverviewPreview },
        setup() {
          return {
            simple: STORY_SIMPLE_WORKFLOW_DEF,
            comfy: STORY_COMFY_WORKFLOW_DEF,
            empty: { version: 1, steps: [] },
          }
        },
        template: `
          <div style="display: grid; gap: 18px; max-width: 960px;">
            <div style="height: 280px;"><WorkflowOverviewPreview :definition="simple" /></div>
            <div style="height: 300px;"><WorkflowOverviewPreview :definition="comfy" /></div>
            <div style="height: 180px;"><WorkflowOverviewPreview :definition="empty" /></div>
          </div>
        `,
      }),
      { shell: 'none' },
    ),
}

export const CreateChooserModal: Story = {
  render: () =>
    createStudioHarness(
      defineComponent({
        components: { WorkflowCreateChooser },
        template: '<WorkflowCreateChooser :show="true" />',
      }),
      { shell: 'none' },
    ),
}

export const InfoAndDescriptions: Story = {
  render: () =>
    createStudioHarness(
      defineComponent({
        components: { WorkflowInfo, WorkflowDescriptionPreview, WorkflowDescriptionEditor, WorkflowNumberInput },
        setup() {
          const entry = STORY_WORKFLOWS[0]!
          const numVal = ref<number | null>(97020)
          return { entry, numVal }
        },
        template: `
          <div style="display: grid; gap: 20px; max-width: 700px;">
            <div style="padding: 16px; border: 1px solid var(--outline); border-radius: 12px; background: var(--surface-1);">
              <WorkflowInfo :workflow-name="entry.name" :metadata="entry.metadata!" :description="entry.description" />
            </div>
            <div style="padding: 16px; border: 1px solid var(--outline); border-radius: 12px; background: var(--surface-1);">
              <WorkflowDescriptionPreview :text="entry.description" :lines="2" />
            </div>
            <div style="padding: 16px; border: 1px solid var(--outline); border-radius: 12px; background: var(--surface-1);">
              <WorkflowDescriptionEditor :workflow-id="entry.id" />
            </div>
            <WorkflowNumberInput
              id="wf-num-story"
              label="重叠采样点数 (overlap_size)"
              :value="numVal"
              :inherited="97020"
              placeholder="Default"
              :step="4410"
              :min="0"
              clearable
              @update:value="numVal = $event"
            />
          </div>
        `,
      }),
      { shell: 'none' },
    ),
}

export const DescriptionDialogModal: Story = {
  render: () =>
    createStudioHarness(
      defineComponent({
        components: { WorkflowDescriptionDialog },
        template: `<WorkflowDescriptionDialog :show="true" workflow-id="${STORY_WORKFLOWS[0]!.id}" />`,
      }),
      { shell: 'none' },
    ),
}

export const RevisionConflictAndRecoveryModals: Story = {
  render: () =>
    createStudioHarness(
      defineComponent({
        components: { WorkflowRevisionConflictModal },
        template: `<WorkflowRevisionConflictModal :show="true" workflow-name="${STORY_WORKFLOWS[0]!.name}" />`,
      }),
      { shell: 'none' },
    ),
}

export const RecoveryNoticeModal: Story = {
  render: () =>
    createStudioHarness(WorkflowRecoveryNotice, {
      shell: 'none',
      setup: ({ workflow }) => {
        workflow.recoveryBackupPath = 'D:/PymssStudio/Settings/workflow-state.backup.json'
      },
    }),
}

export const BindingsProgressNodeLogAndResultPreview: Story = {
  render: () =>
    createStudioHarness(
      defineComponent({
        components: {
          WorkflowNodeBindings,
          WorkflowExecutionProgress,
          WorkflowNodeLog,
          WorkflowResultPreview,
          WorkflowRunPanel,
        },
        setup() {
          const jobId = ref(STORY_TASK_DONE_WORKFLOW_BATCH[0]!.jobId || '')
          const batchJob = {
            id: 'job-wf-batch',
            primary: STORY_TASK_DONE_WORKFLOW_BATCH[0]!,
            tasks: [...STORY_TASK_DONE_WORKFLOW_BATCH, STORY_TASK_FAILED_OOM],
            status: 'separating' as const,
            progress: 67,
            completed: 2,
            total: 3,
            failed: 1,
            cancelled: 0,
            inputCount: 3,
            outputCount: 4,
            createdAt: STORY_TASK_DONE_WORKFLOW_BATCH[0]!.createdAt,
            updatedAt: Date.now(),
          }
          const groups = [
            {
              id: 'g1',
              label: '01_Opening_Theme.flac',
              outputs: STORY_TASK_DONE_WORKFLOW_BATCH[0]!.outputs,
            },
            {
              id: 'g2',
              label: 'Podcast_Ep12.mp3（非音频产物）',
              outputs: [{ stem: 'Lyrics', path: 'D:/PymssStudio/Outputs/Podcast_Ep12/transcript.srt' }],
            },
          ]
          return {
            jobId,
            batchJob,
            groups,
            def: STORY_SIMPLE_WORKFLOW_DEF,
            nodeStateRunning: STORY_WORKFLOW_NODE_STATES.step_dereverb,
            nodeStateDone: STORY_WORKFLOW_NODE_STATES.step_vocals,
            logs: STORY_LOG_RECORDS,
            workflowKey: STORY_WORKFLOWS[0]!.id,
            singleOutputs: STORY_TASK_DONE_SINGLE.outputs,
          }
        },
        template: `
          <div style="display: grid; gap: 20px; max-width: 820px;">
            <WorkflowRunPanel v-model:job-id="jobId" :workflow-key="workflowKey" :run-primary="true" />
            <WorkflowExecutionProgress :job="batchJob" :task="batchJob.primary" />
            <WorkflowNodeBindings :workflow-key="workflowKey" :definition="def" mode="all" />
            <WorkflowNodeLog node-id="step_dereverb" node-label="Step 2 · UVR DeReverb" :state="nodeStateRunning" :logs="logs" :compact="false" />
            <WorkflowNodeLog node-id="step_vocals" node-label="Step 1 · BS-Roformer" :state="nodeStateDone" :logs="logs" />
            <WorkflowResultPreview :groups="groups" :outputs="singleOutputs" :directories="['D:/PymssStudio/Outputs/Album']" />
          </div>
        `,
      }),
      {
        shell: 'none',
        setup: ({ workbench, task }) => {
          task.tasks = [...STORY_TASK_DONE_WORKFLOW_BATCH]
          workbench.session(STORY_WORKFLOWS[0]!.id).bindings.inputs = {
            input: { files: ['D:/Music/Album/01_Opening_Theme.flac', 'D:/Music/Album/02_Evening_Rain.flac'] },
          }
        },
      },
    ),
}

export const StepInferenceParametersModal: Story = {
  render: () =>
    createStudioHarness(
      defineComponent({
        components: { WorkflowInferenceParameters },
        setup() {
          const target = {
            id: 'step_vocals',
            label: 'Step 1 · BS-Roformer-Viperx-1297',
            kind: 'mss' as const,
            modelName: 'BS-Roformer-Viperx-1297',
            dynamic: false,
            overrides: { chunk_size: 352800, overlap_size: 88200 },
            modelDefaultKeys: [],
          }
          return { target }
        },
        template: '<WorkflowInferenceParameters :target="target" />',
      }),
      { shell: 'none' },
    ),
}

export const SimpleNodeEditorReadonly: Story = {
  parameters: { studioLayout: 'fullscreen' },
  render: () =>
    createStudioHarness(
      defineComponent({
        components: { WorkflowSimpleNodeEditor },
        setup() {
          const draft = ref(hydrateSimpleWorkflow(STORY_SIMPLE_WORKFLOW_DEF))
          const name = ref('人声提取与去混响工作流（只读）')
          return { draft, name, models: STORY_MODELS, nodeStates: STORY_WORKFLOW_NODE_STATES }
        },
        template: `
          <div style="height: 100vh;">
            <WorkflowSimpleNodeEditor
              v-model:draft="draft"
              v-model:name="name"
              :models="models"
              :node-states="nodeStates"
              :execution-visible="true"
              readonly
            />
          </div>
        `,
      }),
      { shell: 'none' },
    ),
}

export const NodeEditorLiteReadonly: Story = {
  parameters: { studioLayout: 'fullscreen' },
  render: () =>
    createStudioHarness(
      defineComponent({
        components: { WorkflowNodeEditorLite },
        setup() {
          const def = ref<Record<string, unknown>>(JSON.parse(JSON.stringify(STORY_COMFY_WORKFLOW_DEF)))
          const modelOptions = STORY_MODELS.map(m => ({ label: m.name, value: m.name }))
          return { def, modelOptions, models: STORY_MODELS }
        },
        template: `
          <div style="height: 100vh;">
            <WorkflowNodeEditorLite
              v-model:definition="def"
              :model-options="modelOptions"
              :models="models"
              :running-node-ids="['1']"
              readonly
            />
          </div>
        `,
      }),
      { shell: 'none' },
    ),
}
