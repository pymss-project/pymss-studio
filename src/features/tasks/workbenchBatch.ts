import type { SeparationJob, SeparationRunConfig, SeparationTask } from '../../stores/task.ts'
import { cloneWorkflow, type WorkflowWorkbenchSnapshot } from '../../workflows/workbench.ts'

type CompactRunConfig = SeparationRunConfig & { $sharedBatch?: true }
type CompactWorkbenchSnapshot = WorkflowWorkbenchSnapshot & { $sharedWorkbench?: true }

function isSharedBatchMarker(config?: SeparationRunConfig): config is CompactRunConfig {
  return Boolean(config && (config as CompactRunConfig).$sharedBatch === true)
}

function sameRunConfig(left?: SeparationRunConfig, right?: SeparationRunConfig): boolean {
  if (left === right) return true
  if (!left || !right) return false
  try {
    return JSON.stringify(left) === JSON.stringify(right)
  } catch {
    return false
  }
}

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

function compactWorkbenchSibling(
  config: SeparationRunConfig,
  representative: SeparationRunConfig,
): SeparationRunConfig {
  const base = withoutBatchInputs(config)!
  const snapshot = base.workbench as CompactWorkbenchSnapshot
  const repSnapshot = representative.workbench
  const compactedWorkbench: CompactWorkbenchSnapshot = { ...snapshot }
  if (repSnapshot && sameRunConfig(
    snapshot.sourceDefinition as unknown as SeparationRunConfig,
    repSnapshot.sourceDefinition as unknown as SeparationRunConfig,
  )) {
    delete (compactedWorkbench as Partial<CompactWorkbenchSnapshot>).sourceDefinition
    compactedWorkbench.$sharedWorkbench = true
  }
  const compacted: SeparationRunConfig = { ...base, workbench: compactedWorkbench }
  if (compacted.workflowDefinition && sameRunConfig(
    compacted.workflowDefinition as unknown as SeparationRunConfig,
    representative.workflowDefinition as unknown as SeparationRunConfig,
  )) {
    delete compacted.workflowDefinition
    compactedWorkbench.$sharedWorkbench = true
  }
  if (compacted.workflowParameters && sameRunConfig(
    compacted.workflowParameters as unknown as SeparationRunConfig,
    representative.workflowParameters as unknown as SeparationRunConfig,
  )) {
    delete compacted.workflowParameters
    compactedWorkbench.$sharedWorkbench = true
  }
  if (compacted.resolvedInferences && sameRunConfig(
    compacted.resolvedInferences as unknown as SeparationRunConfig,
    representative.resolvedInferences as unknown as SeparationRunConfig,
  )) {
    delete compacted.resolvedInferences
    compactedWorkbench.$sharedWorkbench = true
  }
  return compacted
}

// History and window messages keep the full shared configuration on the first surviving
// member in serialization order. Batch index zero may already have been removed.
export function compactWorkbenchTasks(tasks: readonly SeparationTask[]) {
  const representatives = new Map<string, SeparationRunConfig>()
  return tasks.map(task => {
    const config = task.runConfig
    if (!task.jobId || !config) return task
    const snapshot = config.workbench
    if (snapshot?.nativeGraph) return task
    const representative = representatives.get(task.jobId)
    if (!representative) {
      representatives.set(task.jobId, config)
      return task
    }
    if (snapshot) {
      return { ...task, runConfig: compactWorkbenchSibling(config, representative) }
    }
    if (!representative.workbench && sameRunConfig(config, representative)) {
      return { ...task, runConfig: { $sharedBatch: true } as unknown as SeparationRunConfig }
    }
    return task
  })
}

export function compactWorkbenchJob(job: SeparationJob): SeparationJob {
  const [primary, ...tasks] = compactWorkbenchTasks([job.primary, ...job.tasks])
  return { ...job, primary, tasks }
}

// Run before filtering or sorting. Older histories repeat the complete snapshot.
export function restoreWorkbenchBatch(tasks: readonly Partial<SeparationTask>[]) {
  const representatives = new Map<string, SeparationRunConfig>()
  for (const task of tasks) {
    if (!task.jobId || !task.runConfig) continue
    if (isSharedBatchMarker(task.runConfig)) {
      const shared = representatives.get(task.jobId)
      task.runConfig = shared
      continue
    }
    const snapshot = task.runConfig.workbench as CompactWorkbenchSnapshot | undefined
    if (snapshot?.nativeGraph) continue
    const shared = representatives.get(task.jobId)
    if (!shared) {
      representatives.set(task.jobId, task.runConfig)
      continue
    }
    if (snapshot && shared.workbench) {
      const { $sharedWorkbench: _marker, ...restSnapshot } = snapshot
      // Rebuild from the representative so restored objects keep identical key order.
      task.runConfig = {
        ...shared,
        ...task.runConfig,
        workbench: {
          ...shared.workbench,
          ...restSnapshot,
          bindings: shared.workbench.bindings,
          sourceDefinition: restSnapshot.sourceDefinition ?? shared.workbench.sourceDefinition,
        },
      }
    }
  }
}
