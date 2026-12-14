import { createLogger } from '@/utils/logger'
import { computed, ref } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import type { MessageApiInjection } from 'naive-ui/es/message/src/MessageProvider'
import type { ComposerTranslation } from 'vue-i18n'
import type { EditorExportFormat, EditorExportSampleRate } from '../types'
import type { EditorExportPreference } from '../utils/editorExportPreferences'
import type { useEditorStore } from '../stores/editor'
import { EditorExportCancelledError } from '../stores/editor'
import type { useSettingsStore } from '@/stores/settings'

const studioLog = createLogger('ui.composables.useEditorExport')

type EditorStore = ReturnType<typeof useEditorStore>
type SettingsStore = ReturnType<typeof useSettingsStore>

type UseEditorExportOptions = {
  editor: EditorStore
  settings: SettingsStore
  message: MessageApiInjection
  t: ComposerTranslation
}

export function useEditorExport(options: UseEditorExportOptions) {
  const { editor, settings, message, t } = options
  let exportInFlight = false

  const showExportDialog = ref(false)
  const exportFormatsDraft = ref<EditorExportFormat[]>(['wav'])
  const exportWavBitDepthDraft = ref('PCM_24')
  const exportFlacBitDepthDraft = ref('PCM_24')
  const exportMp3BitRateDraft = ref('320k')
  const exportM4aBitRateDraft = ref('512k')
  const exportSampleRateDraft = ref<EditorExportSampleRate>('auto')
  const exportPeakProtectionDraft = ref(false)
  const exportFileNameDraft = ref('')
  const exportDirDraft = ref('')
  const exportDirPicking = ref(false)
  const exportProgressPercentage = computed(() => {
    const progress = editor.exportProgress
    return progress ? Math.min(100, Math.round(progress.completed / Math.max(1, progress.total) * 100)) : 0
  })
  const exportProgressText = computed(() => {
    const progress = editor.exportProgress
    if (!progress) return ''
    const phase = progress.phase === 'rendering'
      ? t('editor.exportPhaseRendering')
      : progress.phase === 'finalizing'
        ? t('editor.exportPhaseFinalizing')
        : progress.phase === 'writing'
          ? t('editor.exportPhaseWriting')
          : progress.phase === 'completed'
            ? t('editor.exportPhaseCompleted')
            : t('editor.exportPhasePreparing')
    return progress.current ? `${phase} · ${progress.current}` : phase
  })

  function getDefaultExportDir() {
    return settings.outputDir.trim() || ''
  }

  function openExportDialog() {
    if (exportInFlight) return
    exportFormatsDraft.value = [...editor.exportFormats]
    exportWavBitDepthDraft.value = settings.wavBitDepth
    exportFlacBitDepthDraft.value = settings.flacBitDepth
    exportMp3BitRateDraft.value = settings.mp3BitRate
    exportM4aBitRateDraft.value = settings.m4aBitRate
    const projectName = String(editor.session?.name || editor.session?.id || 'editor').trim()
      .replace(/\.(wav|flac|mp3|m4a|aac|ogg|opus)$/i, '')
    exportFileNameDraft.value = `${projectName || 'editor'}_mix`
    exportDirDraft.value = editor.lastExport?.path
      ? editor.lastExport.path.replace(/[\\/][^\\/]+$/, '')
      : getDefaultExportDir()
    showExportDialog.value = true
  }

  function closeExportDialog() {
    showExportDialog.value = false
  }

  function setExportDialogVisible(value: boolean) {
    if (!value) closeExportDialog()
  }

  function setExportFormats(value: EditorExportFormat[]) {
    exportFormatsDraft.value = value
  }

  function setExportWavBitDepth(value: string) {
    exportWavBitDepthDraft.value = value
  }

  function setExportFlacBitDepth(value: string) {
    exportFlacBitDepthDraft.value = value
  }

  function setExportMp3BitRate(value: string) {
    exportMp3BitRateDraft.value = value
  }

  function setExportM4aBitRate(value: string) {
    exportM4aBitRateDraft.value = value
  }

  function setExportSampleRate(value: EditorExportSampleRate) {
    exportSampleRateDraft.value = value
  }

  function setExportPeakProtection(value: boolean) {
    exportPeakProtectionDraft.value = value
  }

  function setExportFileName(value: string) {
    exportFileNameDraft.value = value
  }

  function setExportDir(value: string) {
    exportDirDraft.value = value
  }

  async function pickExportDir() {
    exportDirPicking.value = true
    try {
      const folder = await invoke<string | null>('pick_output_folder')
      if (folder) exportDirDraft.value = folder
    } catch (error) {
      message.error(error instanceof Error ? error.message : t('editor.exportDirPickFailed'))
    } finally {
      exportDirPicking.value = false
    }
  }

  async function exportMix() {
    if (exportInFlight) return
    exportInFlight = true
    try {
      const formats = [...exportFormatsDraft.value]
      const quality = {
        wavBitDepth: exportWavBitDepthDraft.value,
        flacBitDepth: exportFlacBitDepthDraft.value,
        mp3BitRate: exportMp3BitRateDraft.value,
        m4aBitRate: exportM4aBitRateDraft.value,
      }
      const peakProtection = exportPeakProtectionDraft.value
      const result = await editor.exportMix({
        formats,
        exportDir: exportDirDraft.value.trim() || undefined,
        fileName: exportFileNameDraft.value.trim() || undefined,
        audioParams: {
          ...quality,
          sampleRate: exportSampleRateDraft.value,
          peakProtection,
        },
      })
      editor.exportFormats = formats
      message.success(result.paths.length > 1
        ? t('editor.exportedMultiple', { count: result.paths.length, names: result.paths.map(path => path.split(/[\\/]/).pop()).join(', ') })
        : t('editor.exported', { path: result.path }))
      if (result.pluginTailLimited) message.warning(t('editor.plugins.tailLimited'), { duration: 10000 })
      try {
        const preference: EditorExportPreference = {}
        if (formats.includes('wav')) preference.wavBitDepth = quality.wavBitDepth
        if (formats.includes('flac')) preference.flacBitDepth = quality.flacBitDepth
        if (formats.includes('mp3')) preference.mp3BitRate = quality.mp3BitRate
        if (formats.includes('m4a')) preference.m4aBitRate = quality.m4aBitRate
        await settings.saveEditorExportPreference(preference)
      } catch (error) {
        studioLog.warn('Failed to save editor export preference', error)
        message.warning(t('editor.exportPreferencesSaveFailed'))
      }
      if (result.peakProtectionApplied && Number(result.peakAdjustmentDb) < 0) {
        message.info(t('editor.exportPeakAdjusted', {
          db: Math.abs(Number(result.peakAdjustmentDb)).toFixed(1),
        }))
      }
      try {
        await invoke('reveal_path', { path: result.path })
      } catch {
        message.warning(t('editor.exportOpenFailed'))
      }
      closeExportDialog()
    } catch (error) {
      if (error instanceof EditorExportCancelledError) message.info(t('editor.exportCancelled'))
      else message.error(editor.lastError || t('editor.exportFailed'))
    } finally {
      exportInFlight = false
    }
  }

  async function cancelExport() {
    try {
      await editor.cancelExport()
    } catch (error) {
      message.error(error instanceof Error ? error.message : t('editor.exportCancelFailed'))
    }
  }

  return {
    showExportDialog,
    exportFormatsDraft,
    exportWavBitDepthDraft,
    exportFlacBitDepthDraft,
    exportMp3BitRateDraft,
    exportM4aBitRateDraft,
    exportSampleRateDraft,
    exportPeakProtectionDraft,
    exportFileNameDraft,
    exportDirDraft,
    exportDirPicking,
    exportProgressPercentage,
    exportProgressText,
    openExportDialog,
    closeExportDialog,
    setExportDialogVisible,
    setExportFormats,
    setExportWavBitDepth,
    setExportFlacBitDepth,
    setExportMp3BitRate,
    setExportM4aBitRate,
    setExportSampleRate,
    setExportPeakProtection,
    setExportFileName,
    setExportDir,
    pickExportDir,
    exportMix,
    cancelExport,
  }
}
