import type { SeparationJob, SeparationRunConfig, SeparationTask } from '../../stores/task.ts'
import { cloneWorkflow, type WorkflowWorkbenchSnapshot } from '../../workflows/workbench.ts'

// The definition and submitted bindings are immutable for the lifetime of a job.
// Per-file input/output mappings and replay parameters belong to each retry.
export function copyWorkflowRunConfig(config: SeparationRunConfig): SeparationRunConfig {
  const { workbench, ...rest } = config
  if (!workbench || workbench.nativeGraph) return cloneWorkflow(config)
  const { bindings, sourceDefinition, ...file } = workbench
  return { ...cloneWorkflow(rest), workbench: { ...cloneWorkflow(file), bindings, sourceDefinition } }
}

export function withoutBatchInputs(config?: SeparationRunConfig): SeparationRunConfig | undefined {
  if (!config?.workbench || config.workbench.nativeGraph) return config
  const snapshot = config.workbench
  return {
    ...config,
    workbench: { ...snapshot, bindings: { ...snapshot.bindings, inputs: {} } },
  }
}

// History and window messages keep the full input list on the first surviving
// member in serialization order. Batch index zero may already have been removed.
export function compactWorkbenchTasks(tasks: readonly SeparationTask[]) {
  const seen = new Set<string>()
  return tasks.map(task => {
    const snapshot = task.runConfig?.workbench
    if (!task.jobId || !snapshot || snapshot.nativeGraph) return task
    if (seen.has(task.jobId)) return { ...task, runConfig: withoutBatchInputs(task.runConfig) }
    seen.add(task.jobId)
    return task
  })
}

export function compactWorkbenchJob(job: SeparationJob): SeparationJob {
  const [primary, ...tasks] = compactWorkbenchTasks([job.primary, ...job.tasks])
  return { ...job, primary, tasks }
}

// Run before filtering or sorting. Older histories repeat the complete snapshot.
export function restoreWorkbenchBatch(tasks: readonly Partial<SeparationTask>[]) {
  const batches = new Map<string, WorkflowWorkbenchSnapshot>()
  for (const task of tasks) {
    const snapshot = task.runConfig?.workbench
    if (!task.jobId || !snapshot || snapshot.nativeGraph) continue
    const shared = batches.get(task.jobId)
    if (shared) {
      snapshot.bindings = shared.bindings
      snapshot.sourceDefinition = shared.sourceDefinition
    } else {
      batches.set(task.jobId, snapshot)
    }
  }
}
