import { computed, type ComputedRef } from 'vue'
import type { DialogApiInjection } from 'naive-ui/es/dialog/src/DialogProvider'
import type { MessageApiInjection } from 'naive-ui/es/message/src/MessageProvider'
import type { ComposerTranslation } from 'vue-i18n'
import type { EditorSource, EditorSession } from '../types'
import type { useEditorStore } from '../stores/editor'
import type { useTaskStore } from '@/stores/task'

type EditorStore = ReturnType<typeof useEditorStore>
type TaskStore = ReturnType<typeof useTaskStore>

type UseEditorAssetsOptions = {
  editor: EditorStore
  task: TaskStore
  message: MessageApiInjection
  dialog: DialogApiInjection
  t: ComposerTranslation
  session: ComputedRef<EditorSession | null>
  clearAssetPointerDrag: () => void
  canRemoveSource: () => boolean
}

export function useEditorAssets(options: UseEditorAssetsOptions) {
  const { editor, task, message, dialog, t, session, clearAssetPointerDrag } = options

  const librarySources = computed(() => session.value?.sources || [])

  async function addSourceAsReference(source: EditorSource) {
    try {
      editor.addTrackFromSourceId(source.id)
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error))
    }
  }

  function addTrackFromAsset(sourceId: string) {
    try {
      editor.addTrackFromSourceId(sourceId)
      clearAssetPointerDrag()
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error))
    }
  }

  function revealSource(source: EditorSource) {
    void task.revealPath(source.path)
  }

  function reportRelink(result: Awaited<ReturnType<EditorStore['relinkSource']>>) {
    if (!result) return
    const summary = result.unresolved.length
      ? t('editor.assetRelinkPartial', { resolved: result.relinked, unresolved: result.unresolved.length })
      : t('editor.assetRelinkSuccess', { count: result.relinked })
    if (result.trimmed) message.warning(`${summary} ${t('editor.assetRelinkTrimmed')}`)
    else if (result.unresolved.length) message.warning(summary)
    else message.success(summary)
  }

  async function relinkSource(source: EditorSource) {
    try {
      reportRelink(await editor.relinkSource(source.id))
    } catch (error) {
      message.error(error instanceof Error ? error.message : t('editor.assetRelinkFailed'))
    }
  }

  function revealTrackSource(trackId: string) {
    const track = session.value?.tracks.find((item) => item.id === trackId)
    const source = track
      ? editor.sourceMap.get(track.sourceId)
        || editor.sourceMap.get(track.clips?.[track.clips.length - 1]?.assetId || '')
      : null
    if (source) revealSource(source)
  }

  function openExportDir() {
    const path = editor.lastExport?.path || session.value?.sourceResultDir
    if (path) void task.revealPath(path)
  }

  function removeSource(source: EditorSource) {
    if (!options.canRemoveSource()) return
    if (source.role === 'stem') {
      message.warning(t('editor.assetLocalProtected'))
      return
    }

    const linkedTrackCount = session.value?.tracks.filter((track) => (
      track.sourceId === source.id || track.clips?.some((clip) => clip.assetId === source.id)
    )).length || 0
    const commitRemoval = () => {
      if (!options.canRemoveSource()) return
      const result = editor.removeSource(source.id)
      if (!result.removedSource) return

      if (result.removedTracks > 0) {
        message.success(t('editor.assetRemovedWithTracks', { count: result.removedTracks }))
        return
      }

      message.success(t('editor.assetRemoved'))
    }

    if (linkedTrackCount > 0) {
      dialog.warning({
        title: t('editor.removeAssetConfirmTitle'),
        content: t('editor.removeAssetConfirmContent', { count: linkedTrackCount }),
        positiveText: t('common.confirm'),
        negativeText: t('common.cancel'),
        onPositiveClick: commitRemoval,
      })
      return
    }

    commitRemoval()
  }

  return {
    librarySources,
    addSourceAsReference,
    addTrackFromAsset,
    revealSource,
    relinkSource,
    reportRelink,
    revealTrackSource,
    openExportDir,
    removeSource,
  }
}
