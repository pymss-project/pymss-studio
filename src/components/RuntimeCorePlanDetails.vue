<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import type { RuntimeCorePlan } from '@/stores/app'

const props = defineProps<{ plan: RuntimeCorePlan }>()
const { t } = useI18n()
const changes = computed(() => ['pymss', 'pymss-core'].filter(name =>
  props.plan.targetVersions[name] && props.plan.targetVersions[name] !== props.plan.currentVersions[name],
))
</script>

<template>
  <div class="core-plan">
    <dl>
      <div v-for="name in changes" :key="name">
        <dt class="core-plan__pkg">{{ name }}</dt>
        <dd class="core-plan__diff">
          <span class="core-plan__old">{{ plan.currentVersions[name] || t('settings.runtimeCoreVersionUnknown') }}</span>
          <span class="core-plan__arrow" aria-hidden="true">→</span>
          <strong class="core-plan__new">{{ plan.targetVersions[name] }}</strong>
        </dd>
      </div>
      <div v-if="!changes.length && plan.currentVersions.pymss">
        <dt>{{ t('settings.inferenceCore') }}</dt>
        <dd>{{ t('settings.coreUnchanged', { version: plan.currentVersions.pymss }) }}</dd>
      </div>
      <div>
        <dt>{{ t('settings.coreDependencies') }}</dt>
        <dd>{{ t('settings.coreDependencyCount', { count: plan.dependencyCount }) }}</dd>
      </div>
      <div>
        <dt>{{ t('settings.updateChannelLabel') }}</dt>
        <dd>{{ t(plan.channel === 'prerelease' ? 'settings.updateChannelPrerelease' : 'settings.updateChannelStable') }}</dd>
      </div>
    </dl>
    <p>{{ t('settings.coreBaseUnchanged') }}</p>
  </div>
</template>

<style scoped>
.core-plan dl {
  margin: 14px 0 12px;
  padding: 4px 16px;
  background: color-mix(in srgb, var(--surface-2) 76%, transparent);
  border: 1px solid color-mix(in srgb, var(--outline) 48%, transparent);
  border-radius: 12px;
}
.core-plan dl > div {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 11px 0;
  font-size: 13px;
}
.core-plan dl > div + div {
  border-top: 1px solid color-mix(in srgb, var(--outline) 46%, transparent);
}
.core-plan dt,
.core-plan p {
  margin: 0;
  color: var(--on-surface-muted);
}
.core-plan__pkg {
  color: var(--on-surface) !important;
  font-weight: 600;
}
.core-plan dd {
  margin: 0;
  text-align: right;
  overflow-wrap: anywhere;
  font-variant-numeric: tabular-nums;
  color: var(--on-surface);
  font-weight: 500;
}
.core-plan__diff {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.core-plan__old {
  color: var(--on-surface-muted);
}
.core-plan__arrow {
  color: var(--on-surface-muted);
  font-size: 12px;
}
.core-plan__new {
  display: inline-flex;
  align-items: center;
  padding: 1px 8px;
  border-radius: 6px;
  color: var(--primary);
  background: color-mix(in srgb, var(--primary-soft) 64%, var(--surface-2));
  font-weight: 700;
}
:global(.dark-theme .core-plan__new) {
  color: var(--primary-strong);
}
.core-plan p {
  font-size: 12px;
  line-height: 1.55;
}
</style>
