<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { t } from '../../i18n'
import { threadsApi, type ThreadSkillsData } from '../../api/modules/threadsApi'
import { useNotificationStore } from '../../stores/useNotificationStore'
import InputBarFoldout from './InputBarFoldout.vue'
import PixelIcon from '../pixel/PixelIcon.vue'

const props = defineProps<{ threadId: string; disabled?: boolean; compact?: boolean }>()
const emit = defineEmits<{ changed: []; busy: [value: boolean]; open: [] }>()
const notify = useNotificationStore()
const menu = ref<InstanceType<typeof InputBarFoldout> | null>(null)
const data = ref<ThreadSkillsData | null>(null)
const loading = ref(false)
const saving = ref(false)
const failed = ref(false)
const query = ref('')
let revision = 0
let disposed = false
const count = computed(() => data.value?.enabledSkills.length ?? 0)
const searchable = computed(() => (data.value?.skills.length ?? 0) > 6)
const blocked = computed(() => props.disabled || loading.value || saving.value || !data.value)
const visibleSkills = computed(() => {
  const skills = data.value?.skills ?? []
  const search = searchable.value ? query.value.trim().toLowerCase() : ''
  if (!search) return skills
  return skills.filter((skill) =>
    `${skill.id} ${skill.name} ${skill.description}`.toLowerCase().includes(search),
  )
})

async function load(): Promise<void> {
  if (saving.value) return
  const request = ++revision
  const threadId = props.threadId
  failed.value = false
  if (!threadId) return
  loading.value = true
  try {
    const response = await threadsApi.getSkills(threadId)
    if (disposed || request !== revision || props.threadId !== threadId) return
    if (!response.data) throw new Error('会话技能配置响应缺少数据')
    data.value = response.data
  } catch {
    if (!disposed && request === revision) {
      failed.value = true
      data.value = null
    }
  } finally {
    if (!disposed && request === revision) loading.value = false
  }
}

async function save(enabledSkills: string[]): Promise<void> {
  if (blocked.value) return
  const request = ++revision
  const threadId = props.threadId
  saving.value = true
  emit('busy', true)
  try {
    const response = await threadsApi.updateSkills(threadId, enabledSkills)
    if (disposed || request !== revision || props.threadId !== threadId) return
    if (!response.data) throw new Error('会话技能配置响应缺少数据')
    data.value = response.data
    emit('changed')
  } catch {
    if (!disposed && request === revision)
      notify.toast(t('ui.chat', '技能设置保存失败，请重试。'), 'error')
  } finally {
    if (!disposed && request === revision) {
      saving.value = false
      emit('busy', false)
    }
  }
}

function toggle(id: string): void {
  const selected = data.value?.enabledSkills ?? []
  void save(selected.includes(id) ? selected.filter((skill) => skill !== id) : [...selected, id])
}

function close(): void {
  menu.value?.close()
}

watch(
  () => props.threadId,
  () => {
    revision++
    data.value = null
    loading.value = false
    saving.value = false
    query.value = ''
    emit('busy', false)
    void load()
  },
  { immediate: true },
)
onBeforeUnmount(() => {
  disposed = true
  revision++
  emit('busy', false)
})
defineExpose({ close })
</script>

<template>
  <InputBarFoldout
    ref="menu"
    class="skill-controls-entry"
    :label="t('ui.chat', 'Skills')"
    :title="t('ui.chat', '会话技能')"
    icon="skill"
    accent="var(--ui-accent-purple)"
    :summary="String(count)"
    :scope-key="threadId"
    :compact="compact"
    :busy="loading || saving"
    :disabled="disabled || !threadId"
    :width="350"
    @open="emit('open'); load()"
    @close="query = ''"
  >
    <template #trigger="{ open }">
      <span class="skill-trigger__emblem" aria-hidden="true">
        <PixelIcon v-if="loading || saving" name="refresh" size="xs" animation="spin" />
        <PixelIcon v-else name="skill" size="xs" />
      </span>
      <span v-if="!compact" class="skill-trigger__body">
        <span class="skill-trigger__label">{{ t('ui.chat', 'Skills') }}</span>
        <small v-if="count" class="skill-trigger-count">{{ count }}</small>
        <PixelIcon
          name="chevron-up"
          size="xs"
          class="skill-trigger-chevron"
          :class="{ 'is-open': open }"
          aria-hidden="true"
        />
      </span>
    </template>
    <div v-if="failed" class="skill-notice">
      <PixelIcon name="refresh" size="sm" aria-hidden="true" />
      <strong>{{ t('ui.chat', '技能加载失败') }}</strong>
      <button type="button" class="skill-action" @click="load">{{ t('ui.chat', '重试') }}</button>
    </div>
    <div v-else-if="loading && !data" class="skill-notice" role="status">
      <PixelIcon name="refresh" size="sm" aria-hidden="true" />
      <span>{{ t('ui.chat', '正在加载技能…') }}</span>
    </div>
    <div v-else-if="!data?.skills.length" class="skill-notice" role="status">
      <span class="skill-notice__mark" aria-hidden="true"><PixelIcon name="skill" size="md" /></span>
      <div>
        <strong>{{ t('ui.chat', '暂无可选技能') }}</strong>
        <p>{{ t('ui.chat', '在角色的「能力协议」中勾选已导入的技能。') }}</p>
      </div>
    </div>
    <template v-else>
      <div class="skill-head">
        <span>{{ t('ui.chat', '已启用 {0} / {1}', [count, data.skills.length]) }}</span>
        <button v-if="count" type="button" class="skill-action" :disabled="blocked" @click="save([])">
          {{ t('ui.chat', '全部关闭') }}
        </button>
      </div>
      <label v-if="searchable" class="skill-search">
        <PixelIcon name="search" size="xs" aria-hidden="true" />
        <input
          v-model="query"
          type="search"
          :placeholder="t('ui.chat', '搜索技能')"
          :aria-label="t('ui.chat', '搜索技能')"
        />
      </label>
      <div v-if="visibleSkills.length" class="skill-list">
        <button
          v-for="skill in visibleSkills"
          :key="skill.id"
          type="button"
          class="skill-row"
          :class="{ 'is-enabled': skill.enabled }"
          role="switch"
          :aria-checked="skill.enabled"
          :disabled="blocked"
          @click="toggle(skill.id)"
        >
          <span class="skill-copy">
            <strong>{{ skill.name }}</strong>
            <small v-if="skill.description">{{ skill.description }}</small>
          </span>
          <span class="skill-check" aria-hidden="true"><PixelIcon v-if="skill.enabled" name="check" size="xs" /></span>
        </button>
      </div>
      <div v-else class="skill-notice" role="status">
        <span>{{ t('ui.chat', '没有匹配的技能') }}</span>
        <button type="button" class="skill-action" @click="query = ''">{{ t('ui.chat', '清除搜索') }}</button>
      </div>
    </template>
  </InputBarFoldout>
</template>

<style scoped>
.skill-trigger__emblem {
  display: grid;
  flex: 0 0 29px;
  align-self: stretch;
  place-items: center;
  border-right: 1px solid var(--ui-border-subtle);
  background: color-mix(in srgb, var(--ui-accent-purple) 6%, transparent);
  color: var(--ui-accent-purple);
}
.skill-controls-entry.is-compact .skill-trigger__emblem {
  flex: 1;
  border-right: 0;
}
.skill-trigger__body {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 0 7px 0 8px;
}
.skill-trigger__label {
  color: inherit;
}
.skill-trigger-count {
  padding-left: 6px;
  border-left: 1px solid var(--ui-border-subtle);
  color: var(--ui-text-tertiary);
  font: 700 9.5px/1 var(--ui-font-mono);
}
.skill-trigger-chevron {
  color: var(--ui-text-tertiary);
  transition: transform 140ms ease;
}
.skill-trigger-chevron.is-open {
  transform: rotate(180deg);
}
.skill-notice,
.skill-head {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 5px 8px;
  color: var(--ui-text-secondary);
  font: 12px/1.5 var(--ui-font-sans);
}
.skill-notice {
  gap: 12px;
  padding-block: 12px;
}
.skill-notice__mark {
  display: grid;
  flex: 0 0 34px;
  height: 34px;
  place-items: center;
  background: var(--ui-accent-purple-soft);
  color: var(--foldout-accent);
  border-inline-start: 2px solid currentColor;
}
.skill-notice strong,
.skill-copy strong {
  color: var(--ui-text-primary);
  font-size: 13px;
  font-weight: 650;
}
.skill-notice p {
  margin: 3px 0 0;
}
.skill-head {
  font-variant-numeric: tabular-nums;
}
.skill-action {
  flex-shrink: 0;
  margin-inline-start: auto;
  padding: 2px 4px;
  border: 0;
  background: transparent;
  color: var(--foldout-accent);
  font: inherit;
  cursor: pointer;
}
.skill-action:hover:not(:disabled) { text-decoration: underline; }
.skill-search {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 4px 8px 8px;
  padding: 5px 8px;
  border: 1px solid var(--ui-border-subtle);
  background: var(--ui-bg-surface-soft);
  color: var(--ui-text-secondary);
}
.skill-search input {
  flex: 1;
  min-width: 0;
  border: 0;
  background: transparent;
  color: var(--ui-text-primary);
  font: 12px/1.5 var(--ui-font-sans);
  outline: none;
}
.skill-search:focus-within { border-color: var(--foldout-accent); }
.skill-list { border-top: 1px solid var(--ui-border-subtle); }
.skill-row {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 9px 8px;
  border: 0;
  background: transparent;
  font: 13px/1.4 var(--ui-font-sans);
  text-align: start;
  cursor: pointer;
}
.skill-row + .skill-row { border-top: 1px solid var(--ui-border-subtle); }
.skill-row:hover:not(:disabled) { background: var(--ui-bg-hover); }
.skill-action:focus-visible,
.skill-row:focus-visible { outline: 2px solid var(--foldout-accent); outline-offset: -2px; }
.skill-copy { display: grid; gap: 2px; min-width: 0; flex: 1; overflow-wrap: anywhere; }
.skill-copy small { color: var(--ui-text-secondary); font-size: 12px; line-height: 1.5; }
.skill-check {
  display: grid;
  place-items: center;
  width: 18px;
  height: 18px;
  flex-shrink: 0;
  border: 1px solid var(--ui-border-strong);
}
.skill-row.is-enabled .skill-check {
  color: var(--foldout-accent);
  border-color: currentColor;
  background: var(--ui-accent-purple-soft);
}
button:disabled { opacity: 0.5; cursor: not-allowed; }
@media (prefers-reduced-motion: reduce) {
  .skill-trigger-chevron {
    transition: none;
  }
}
[data-motion='off'] .skill-trigger-chevron,
[data-motion='reduced'] .skill-trigger-chevron {
  transition: none;
}
</style>
