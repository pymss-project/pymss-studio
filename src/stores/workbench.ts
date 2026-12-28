import { defineStore } from 'pinia'
import { reactive } from 'vue'
import { restoreWorkbenchBatch } from '../features/tasks/workbenchBatch.ts'
import { createWorkflowBindings, type WorkflowRuntimeBindings } from '../workflows/workbench.ts'
import type { SeparationJob } from './task.ts'
import type { WorkbenchState } from '../workflows/workbenchBridge.ts'

export type WorkflowWorkbenchSession = {
  bindings: WorkflowRuntimeBindings
  viewMode: 'edit' | 'execution'
  selectedJobId: string
  selectedTaskId: string
}
export const useWorkbenchStore = defineStore('workbench', () => {
  const sessions = reactive<Record<string, WorkflowWorkbenchSession>>({})
  const remoteJobs = reactive<Record<string, SeparationJob[]>>({})
  function session(key: string) {
    if (!sessions[key]) sessions[key] = { bindings: createWorkflowBindings(), viewMode: 'edit', selectedJobId: '', selectedTaskId: '' }
    return sessions[key]
  }
  function adopt(from: string, to: string) {
    if (from !== to && sessions[from]) {
      sessions[to] = sessions[from]
      delete sessions[from]
    }
  }
  function applyRemoteState(state: WorkbenchState, preserveInputs = false) {
    if ('updates' in state) {
      const jobs = new Map(remoteJobs[state.workflowKey]?.map(job => [job.id, job]))
      for (const { tasks, ...summary } of state.updates) {
        const job = jobs.get(summary.id)
        if (!job) continue
        const changed = new Map(tasks.map(task => [task.id, task]))
        job.tasks = job.tasks.map(task => {
          const update = changed.get(task.id)
          return update ? { ...update, runConfig: task.runConfig } : task
        })
        job.primary = job.tasks[0]
        Object.assign(job, summary)
      }
      return
    }
    for (const job of state.jobs) restoreWorkbenchBatch([job.primary, ...job.tasks])
    remoteJobs[state.workflowKey] = state.jobs
    const target = session(state.workflowKey)
    if (state.session) {
      const { inputs, primaryInput } = target.bindings
      Object.assign(target, state.session)
      if (preserveInputs) target.bindings = { ...target.bindings, inputs, primaryInput }
    }
    if (!target.selectedJobId && state.jobs.length) target.selectedJobId = state.jobs[0].id
  }
  return { sessions, remoteJobs, session, adopt, applyRemoteState }
})
