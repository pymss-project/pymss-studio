import { defineComponent, h, onMounted, ref } from 'vue'
import type { Meta, StoryObj } from '@storybook/vue3-vite'
import { NAlert, NButton, NCard, NCheckbox, NSpace, NTag, useDialog, useMessage, type MessageReactive } from 'naive-ui'
import { useI18n } from 'vue-i18n'
import AppAnnouncements from '@/components/AppAnnouncements.vue'
import EditorStatusToasts from '@/components/editor/EditorStatusToasts.vue'
import { useToastStore } from '@/stores/toast'
import { useSettingsStore } from '@/stores/settings'

const MessagesAndToastsGallery = defineComponent({
  name: 'MessagesAndToastsGallery',
  components: { AppAnnouncements, EditorStatusToasts, NAlert, NButton, NCard, NSpace, NTag },
  props: {
    autoTriggerDemo: { type: Boolean, default: true },
  },
  setup(props) {
    const { t } = useI18n()
    const message = useMessage()
    const toastStore = useToastStore()
    const settings = useSettingsStore()
    const editorToasts = ref<InstanceType<typeof EditorStatusToasts> | null>(null)
    let loadingHandle: MessageReactive | null = null

    function triggerMessage(kind: 'info' | 'success' | 'warning' | 'error' | 'longError' | 'loading') {
      if (kind === 'info') {
        message.info(t('settings.modelDirSamePath'))
      } else if (kind === 'success') {
        message.success(t('separate.batchStarted', { count: 3 }))
      } else if (kind === 'warning') {
        message.warning(t('settings.modelDirMigrationCloseBlocked'))
      } else if (kind === 'error') {
        message.error('CUDA out of memory while allocating 1.42 GiB (batch_size=4).')
      } else if (kind === 'longError') {
        message.error('VST3 plugin state capture failed: FabFilter Pro-Q 3 did not respond within 5s. Save or reload the plugin session before leaving.', { duration: 10_000 })
      } else if (kind === 'loading') {
        loadingHandle?.destroy()
        loadingHandle = message.loading(t('tasks.closingAfterCancel'), { duration: 0 })
      }
    }

    function dismissLoading() {
      loadingHandle?.destroy()
      loadingHandle = null
    }

    function triggerEditorToast(kind: 'snapOn' | 'snapOff' | 'tool' | 'burst') {
      if (kind === 'snapOn') editorToasts.value?.show(t('editor.status.snapOn'), true)
      else if (kind === 'snapOff') editorToasts.value?.show(t('editor.status.snapOff'), false)
      else if (kind === 'tool') editorToasts.value?.show(t('editor.razorTool'))
      else {
        editorToasts.value?.show(t('editor.status.clipCopied'))
        editorToasts.value?.show(t('editor.status.snapOn'), true)
        editorToasts.value?.show(t('editor.razorTool'))
        editorToasts.value?.show(t('editor.status.snapOff'), false)
        editorToasts.value?.show('第 5 条提示（验证最多保留 4 条队列上限）')
      }
    }

    function triggerAriaToast(type: 'info' | 'success' | 'error') {
      if (type === 'success') toastStore.success('分离任务已完成：Midnight_City.flac')
      else if (type === 'error') toastStore.error(t('workflows.editorWindowOpenFailed'))
      else toastStore.show('后台队列已加入 2 个新任务', 'info')
    }

    onMounted(() => {
      if (props.autoTriggerDemo) {
        triggerMessage('success')
        triggerMessage('warning')
        triggerEditorToast('snapOn')
        editorToasts.value?.show(t('editor.razorTool'))
        triggerAriaToast('info')
      }
    })

    return {
      t,
      settings,
      toastStore,
      editorToasts,
      triggerMessage,
      dismissLoading,
      triggerEditorToast,
      triggerAriaToast,
    }
  },
  template: `
    <div style="display: grid; gap: 20px; max-width: 960px; padding-bottom: 120px;">
      <AppAnnouncements />
      <n-card size="small" title="1. Naive UI 全局消息提示（useMessage — 全软件 29 个文件共用）">
        <n-space wrap>
          <n-button secondary @click="triggerMessage('info')">Info 信息提示</n-button>
          <n-button type="success" secondary @click="triggerMessage('success')">Success 成功提示</n-button>
          <n-button type="warning" secondary @click="triggerMessage('warning')">Warning 警告提示</n-button>
          <n-button type="error" secondary @click="triggerMessage('error')">Error 错误提示</n-button>
          <n-button type="error" tertiary @click="triggerMessage('longError')">10 秒长文本错误（插件状态）</n-button>
          <n-button type="primary" secondary @click="triggerMessage('loading')">Loading 持久态（关闭取消中）</n-button>
          <n-button quaternary @click="dismissLoading">关闭 Loading</n-button>
        </n-space>
      </n-card>

      <n-card size="small" title="2. 编辑器左下角浮层吐司（EditorStatusToasts — 最多同屏 4 条）">
        <n-space wrap>
          <n-button type="success" secondary @click="triggerEditorToast('snapOn')">开启状态 ✓（吸附开启）</n-button>
          <n-button type="warning" secondary @click="triggerEditorToast('snapOff')">关闭状态 ⊘（吸附关闭）</n-button>
          <n-button secondary @click="triggerEditorToast('tool')">中性提示 ℹ（切换剪刀工具）</n-button>
          <n-button type="primary" secondary @click="triggerEditorToast('burst')">连发 5 条（测满 4 条截断）</n-button>
          <n-button quaternary @click="editorToasts?.clear()">清空</n-button>
        </n-space>
      </n-card>

      <n-card size="small" title="3. 全局 Toast Store & 无障碍实时播报（useToastStore + AppAnnouncements）">
        <div style="display: grid; gap: 12px;">
          <n-space wrap>
            <n-button secondary @click="triggerAriaToast('info')">推送 Info 播报</n-button>
            <n-button type="success" secondary @click="triggerAriaToast('success')">推送 Success 播报</n-button>
            <n-button type="error" secondary @click="triggerAriaToast('error')">推送 Error 播报（路由窗口失败）</n-button>
          </n-space>
          <div style="display: flex; flex-wrap: wrap; gap: 8px; align-items: center; min-height: 28px;">
            <span style="font-size: 12px; color: var(--on-surface-muted);">当前活跃 Toast Store 队列（3.6s 自动消失）：</span>
            <n-tag v-for="item in toastStore.toasts" :key="item.id" :type="item.type === 'error' ? 'error' : item.type === 'success' ? 'success' : 'info'" closable @close="toastStore.dismiss(item.id)">
              [{{ item.type }}] {{ item.message }}
            </n-tag>
            <span v-if="!toastStore.toasts.length" style="font-size: 12px; color: var(--on-surface-muted);">（空）</span>
          </div>
        </div>
      </n-card>

      <EditorStatusToasts ref="editorToasts" :animate="settings.animationsEnabled" />
    </div>
  `,
})

const DialogsGallery = defineComponent({
  name: 'DialogsGallery',
  components: { NButton, NCard, NSpace },
  props: {
    autoOpen: { type: String, default: '' },
  },
  setup(props) {
    const { t } = useI18n()
    const dialog = useDialog()
    const message = useMessage()

    function openDialog(kind: string) {
      if (kind === 'close-running') {
        dialog.warning({
          title: t('tasks.closeRunningTasksTitle'),
          content: t('tasks.closeRunningTasksContent', { count: 2 }),
          positiveText: t('tasks.closeAndCancelAllAction'),
          negativeText: t('common.continueUsing'),
          onPositiveClick: () => message.info('已模拟触发：取消全部任务并退出'),
        })
      } else if (kind === 'close-force') {
        dialog.warning({
          title: t('tasks.closeForceConfirmTitle'),
          content: t('tasks.closeForceConfirmContent', { count: 1 }),
          positiveText: t('tasks.forceCloseAction'),
          negativeText: t('common.continueUsing'),
          positiveButtonProps: { type: 'error' },
        })
      } else if (kind === 'close-save-failed') {
        const instance = dialog.warning({
          title: t('tasks.closeSaveFailedTitle'),
          content: 'Editor plugin state capture timed out after 5s (FabFilter Pro-Q 3).',
          action: () =>
            h('div', { style: 'display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;' }, [
              h(NButton, { secondary: true, onClick: () => instance.destroy() }, () => t('common.continueUsing')),
              h(NButton, { type: 'error', secondary: true, onClick: () => instance.destroy() }, () => t('tasks.discardAndClose')),
              h(NButton, { type: 'primary', onClick: () => instance.destroy() }, () => t('tasks.retrySaveAndClose')),
            ]),
        })
      } else if (kind === 'remove-result') {
        const deleteFiles = ref(true)
        dialog.warning({
          title: t('results.removeTitle'),
          content: () =>
            h('div', { style: 'display:grid;gap:12px;' }, [
              h('p', { style: 'margin:0;' }, t('results.removeContent')),
              h(NCheckbox, {
                checked: deleteFiles.value,
                'onUpdate:checked': (val: boolean) => { deleteFiles.value = val },
              }, () => t('results.removeDeleteFiles')),
            ]),
          positiveText: t('common.remove'),
          negativeText: t('common.cancel'),
          positiveButtonProps: { type: 'error' },
        })
      } else if (kind === 'cleanup-orphans') {
        dialog.warning({
          title: t('results.cleanupEditorProjectsTitle'),
          content: '将清理 3 个已失去对应分离任务的孤立编辑器工程：\n• Midnight City — Mix v1\n• Live Take Backup\n• Acoustic Rough Cut',
          positiveText: t('common.confirm'),
          negativeText: t('common.cancel'),
        })
      } else if (kind === 'batch-download') {
        dialog.info({
          title: t('models.batchDownloadConfirmTitle'),
          content: () =>
            h('div', { style: 'display:grid;gap:10px;' }, [
              h('p', { style: 'margin:0;' }, '即将按并发数 2 排队下载 3 个模型（预计 829 MB），跳过 1 个已下载模型。'),
              h('details', { open: true }, [
                h('summary', { style: 'cursor:pointer;font-size:12px;color:var(--on-surface-muted);' }, '查看模型清单 (3)'),
                h('ul', { style: 'margin:6px 0 0;padding-left:18px;font-size:12px;' }, [
                  h('li', 'SCNet-XL-Instrumental-v2 (304 MB)'),
                  h('li', 'MDX23C-8KFFT-InstVoc-HQ (282 MB)'),
                  h('li', 'BandIt-Plus-DnR-Speech (205 MB)'),
                ]),
              ]),
            ]),
          positiveText: t('models.batchDownloadCount', { count: 3 }),
          negativeText: t('common.cancel'),
        })
      } else if (kind === 'delete-model') {
        dialog.warning({
          title: t('models.deleteConfirmTitle'),
          content: t('models.deleteConfirmContent', { name: 'BS-Roformer-Viperx-1297' }),
          positiveText: t('models.delete'),
          negativeText: t('common.cancel'),
          positiveButtonProps: { type: 'error' },
        })
      } else if (kind === 'prerelease-channel') {
        dialog.warning({
          title: t('settings.updateChannelPrereleaseTitle'),
          content: t('settings.updateChannelPrereleaseContent'),
          positiveText: t('common.confirm'),
          negativeText: t('common.cancel'),
        })
      } else if (kind === 'plugin-install') {
        dialog.info({
          title: t('plugins.installTitle'),
          content: '确认从官方插件目录安装 pymss.stem-split-batch (v0.6.0)？',
          positiveText: t('plugins.install'),
          negativeText: t('common.cancel'),
        })
      } else if (kind === 'plugin-uninstall') {
        dialog.warning({
          title: t('plugins.uninstall'),
          content: '卸载 pymss.convert 后，关联的工具页面和工作流节点将不可用。',
          positiveText: t('plugins.uninstall'),
          negativeText: t('common.cancel'),
          positiveButtonProps: { type: 'error' },
        })
      } else if (kind === 'workflow-destructive') {
        dialog.warning({
          title: t('workflows.simpleDestructiveChangeTitle'),
          content: t('workflows.simpleDestructiveChangeHint', { connections: 2, savedOutputs: 1 }),
          positiveText: t('workflows.simpleDestructiveChangeContinue'),
          negativeText: t('common.cancel'),
        })
      } else if (kind === 'editor-locked-track') {
        dialog.warning({
          title: t('editor.removeTrack'),
          content: t('editor.removeLockedTrackConfirm', { name: 'Vocals' }),
          positiveText: t('common.remove'),
          negativeText: t('common.cancel'),
          positiveButtonProps: { type: 'error' },
        })
      }
    }

    onMounted(() => {
      if (props.autoOpen) openDialog(props.autoOpen)
    })

    return { openDialog }
  },
  template: `
    <div style="display: grid; gap: 16px; max-width: 960px;">
      <n-card size="small" title="全局关闭拦截（TitleBar.vue）">
        <n-space wrap>
          <n-button type="warning" secondary @click="openDialog('close-running')">运行中任务关闭拦截</n-button>
          <n-button type="error" secondary @click="openDialog('close-force')">取消超时 → 强制关闭确认</n-button>
          <n-button type="warning" secondary @click="openDialog('close-save-failed')">关闭前保存失败（三选一恢复）</n-button>
        </n-space>
      </n-card>

      <n-card size="small" title="结果管理 & 模型库确认弹窗（ResultsView / ModelsView）">
        <n-space wrap>
          <n-button type="error" secondary @click="openDialog('remove-result')">删除结果（含删除文件复选框）</n-button>
          <n-button type="warning" secondary @click="openDialog('cleanup-orphans')">清理孤立编辑器工程</n-button>
          <n-button type="info" secondary @click="openDialog('batch-download')">批量下载确认（含折叠清单）</n-button>
          <n-button type="error" secondary @click="openDialog('delete-model')">删除模型文件确认</n-button>
        </n-space>
      </n-card>

      <n-card size="small" title="设置、插件、工作流与编辑器确认弹窗">
        <n-space wrap>
          <n-button type="warning" secondary @click="openDialog('prerelease-channel')">切换预发布更新通道</n-button>
          <n-button type="info" secondary @click="openDialog('plugin-install')">安装插件确认</n-button>
          <n-button type="error" secondary @click="openDialog('plugin-uninstall')">卸载插件确认</n-button>
          <n-button type="warning" secondary @click="openDialog('workflow-destructive')">工作流高危拓扑改动</n-button>
          <n-button type="error" secondary @click="openDialog('editor-locked-track')">删除含锁定片段的轨道</n-button>
        </n-space>
      </n-card>
    </div>
  `,
})

const meta: Meta = {
  title: 'Foundations/Feedback & Overlays',
}

export default meta

type Story = StoryObj

export const MessagesAndToasts: Story = {
  render: () => ({
    components: { MessagesAndToastsGallery },
    template: '<MessagesAndToastsGallery />',
  }),
}

export const DialogsPlayground: Story = {
  render: () => ({
    components: { DialogsGallery },
    template: '<DialogsGallery />',
  }),
}

export const AutoOpenCloseSaveFailedDialog: Story = {
  render: () => ({
    components: { DialogsGallery },
    template: '<DialogsGallery auto-open="close-save-failed" />',
  }),
}

export const AutoOpenRemoveResultWithCheckbox: Story = {
  render: () => ({
    components: { DialogsGallery },
    template: '<DialogsGallery auto-open="remove-result" />',
  }),
}

export const AutoOpenBatchDownloadConfirm: Story = {
  render: () => ({
    components: { DialogsGallery },
    template: '<DialogsGallery auto-open="batch-download" />',
  }),
}
