import { reactive } from 'vue'
import type { EditorSession } from '../types'

// Both playback engines need the same file identity. Keep it outside saved
// projects and undo snapshots, and release it with the live session.
const revisions = reactive(new WeakMap<EditorSession, Map<string, number>>())

export function normalizePathKey(value: string) {
  return /^(?:[a-z]:[\\/]|\\\\)/i.test(value) ? value.replace(/\\/g, '/').toLowerCase() : value
}

export function audioRevisionFor(project: EditorSession | null, path: string) {
  return project ? revisions.get(project)?.get(normalizePathKey(path)) ?? 0 : 0
}

export function advanceAudioRevision(project: EditorSession, path: string) {
  const key = normalizePathKey(path)
  const current = revisions.get(project)
  if (current) current.set(key, (current.get(key) ?? 0) + 1)
  else revisions.set(project, new Map([[key, 1]]))
}
