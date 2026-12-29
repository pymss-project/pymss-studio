<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { CloseOutline, MusicalNotesOutline, VideocamOutline } from '@vicons/ionicons5'
import { inputName, isVideoInput, relativeInput } from '@/features/tasks/inputSources'
import { useTaskStore } from '@/stores/task'
import AudioTrackPicker from './AudioTrackPicker.vue'

const props = defineProps<{ path: string; folder?: string; disabled: boolean }>()
const emit = defineEmits<{ remove: []; retry: []; resolved: [] }>()
const task = useTaskStore()
const { t } = useI18n()
const name = computed(() => inputName(props.path))
const video = computed(() => isVideoInput(props.path))
const label = computed(() => props.folder ? relativeInput(props.path, props.folder) : name.value)
const tracks = computed(() => task.usesInputTracks && task.inputAudioTracks[props.path])
const probe = computed(() => task.usesInputTracks && task.audioTrackProbeState[props.path])

function selectTracks(selection: number[]) {
  const wasEmpty = task.inputTrackSelection[props.path]?.length === 0
  task.inputTrackSelection[props.path] = selection
  if (wasEmpty && selection.length) emit('resolved')
}
</script>

<template>
  <span class="media-icon" :class="{ 'media-icon--small': folder }">
    <n-icon :component="video ? VideocamOutline : MusicalNotesOutline" />
  </span>
  <div class="file-main">
    <strong :title="path">{{ label }}</strong>
    <div v-if="!folder" class="file-meta">
      <span>{{ t(video ? 'separate.videoFile' : 'separate.audioFile') }}</span>
      <code :title="path">{{ path.length > 60 ? `${path.slice(0, 22)}…${path.slice(-35)}` : path }}</code>
    </div>
    <AudioTrackPicker
      v-if="tracks"
      :model-value="task.inputTrackSelection[path] || []"
      :tracks="tracks"
      :file-name="name"
      :batch="task.inputFiles.length > 1"
      :disabled="disabled"
      @update:model-value="selectTracks"
    />
    <small v-if="probe === 'loading'" class="file-loading" tabindex="-1">{{ t('separate.audioTracksLoading') }}</small>
    <div v-else-if="probe === 'failed'" class="file-error">
      <small :title="task.audioTrackProbeErrors[path]">{{ t('separate.audioTrackProbeFailed') }}</small>
      <n-button text type="primary" size="tiny" :disabled="disabled"
        :aria-description="task.audioTrackProbeErrors[path]"
        :aria-label="t('separate.retryAudioTrackProbe', { name })" @click="emit('retry')">
        {{ t('common.retry') }}
      </n-button>
    </div>
  </div>
  <n-button class="file-chip__remove" :aria-label="`${t('separate.remove')} ${label}`"
    quaternary circle size="tiny" :title="t('separate.remove')" :disabled="disabled" @click="emit('remove')">
    <template #icon><n-icon :component="CloseOutline" /></template>
  </n-button>
</template>

<style scoped>
.media-icon {
  flex: none;
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  border-radius: 8px;
  font-size: 14px;
  color: var(--primary-strong);
  background: var(--primary-soft);
}
.media-icon--small { width: 18px; height: 22px; background: transparent; color: var(--on-surface-muted); }
.file-main { min-width: 0; flex: 1; display: grid; grid-template-columns: minmax(0, 1fr); gap: 3px; }
.file-main strong, .file-meta code { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.file-main strong { line-height: 22px; font-size: 13px; font-weight: 500; }
.file-main small { color: var(--on-surface-muted); }
.file-meta, .file-error { display: flex; align-items: center; gap: 7px; }
.file-meta code { font-size: 10.5px; color: var(--on-surface-muted); }
.file-meta span {
  flex: none;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 10px;
  color: color-mix(in srgb, var(--primary-strong) 76%, var(--on-surface-muted));
  background: color-mix(in srgb, var(--primary-soft) 30%, var(--surface-2));
}
.file-error { flex-wrap: wrap; }
.file-error small { color: var(--danger); }
.file-chip__remove { flex: none; width: 24px; height: 24px; font-size: 12px; color: var(--on-surface-muted); }
</style>
