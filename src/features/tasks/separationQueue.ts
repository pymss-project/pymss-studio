import type { SeparationTask } from '../../stores/task.ts'
import { isTerminalTaskStatus, jobProgress, taskJobId } from './lifecycle.ts'

// Group membership is independent of progress, logs, output files and timestamps.
export function groupSeparationTasks(tasks: readonly SeparationTask[]) {
  const groups = new Map<string, SeparationTask[]>()
  for (const item of tasks) {
    if (item.runConfig?.workbench) continue
    const id = taskJobId(item)
    const group = groups.get(id)
    if (group) group.push(item)
    else groups.set(id, [item])
  }
  return groups
}

export function hasNoSeparationResult(items: readonly SeparationTask[]) {
  return items.every(item => isTerminalTaskStatus(item.status)
    && !(item.status === 'done' && !item.resultHidden
      && (item.outputs.length || item.files.length || item.nodeValues?.length)))
}

export function newestRunningSeparationId(groups: Map<string, SeparationTask[]>) {
  let newestId: string | null = null
  let newestStart = -Infinity
  for (const [id, items] of groups) {
    if (!items.some(item => !isTerminalTaskStatus(item.status))) continue
    // The first files may already be finished when a batch is restored.
    const start = items.reduce((min, item) => Math.min(min, item.createdAt), Infinity)
    if (start > newestStart) {
      newestStart = start
      newestId = id
    }
  }
  return newestId
}

export function activeSeparationTask(items: readonly SeparationTask[]) {
  let active: SeparationTask | null = null
  let queued: SeparationTask | null = null
  for (const item of items) {
    if (item.status === 'queued') {
      if (!queued || item.createdAt < queued.createdAt) queued = item
    } else if (!isTerminalTaskStatus(item.status) && (!active || item.createdAt < active.createdAt)) {
      active = item
    }
  }
  return active || queued
}

export function runningSeparationProgress(groups: Map<string, SeparationTask[]>) {
  let latest: SeparationTask[] | undefined
  let latestUpdate = -Infinity
  for (const items of groups.values()) {
    if (!items.some(item => item.status !== 'queued' && !isTerminalTaskStatus(item.status))) continue
    const updatedAt = items.reduce((max, item) => Math.max(max, item.updatedAt), -Infinity)
    if (updatedAt > latestUpdate) {
      latestUpdate = updatedAt
      latest = items
    }
  }
  return latest ? jobProgress(latest) : null
}
