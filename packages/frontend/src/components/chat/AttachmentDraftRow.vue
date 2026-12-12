<script setup lang="ts">
import { computed } from 'vue'
import { t } from '../../i18n/index'
import { attachmentsApi } from '../../api/modules/attachmentsApi'
import { formatSize, type PendingAttachment } from '../../composables/chat/attachmentDraft'
import PixelIcon from '../pixel/PixelIcon.vue'

const props = defineProps<{ item: PendingAttachment; editable?: boolean; canRestore?: boolean }>()
defineEmits<{ remove: []; retry: []; replace: [] }>()

const status = computed(() => {
  const { uploadState, progress, error } = props.item
  if (uploadState === 'success') return t('ui.chat', '已就绪')
  if (uploadState === 'failed') return error || t('ui.chat', '上传失败')
  if (uploadState === 'checking') return t('ui.chat', '确认附件状态中')
  if (uploadState === 'processing') return t('ui.attachments', '正在解析 PDF')
  if (progress === undefined) return t('ui.attachments', '等待上传')
  if (progress === 1) return t('ui.attachments', '已传输，等待服务器确认')
  return t('ui.attachments', '正在上传 {0}%', [Math.floor(progress * 100)])
})
</script>

<template>
  <div class="draft-row" :class="{ failed: item.uploadState === 'failed' }">
    <img v-if="item.kind === 'image' && (item.previewUrl || item.id)"
      :src="item.previewUrl || attachmentsApi.contentUrl(item.id)" alt="" decoding="async" />
    <PixelIcon v-else name="file" size="md" />
    <div class="draft-detail">
      <div class="draft-meta">
        <strong :title="item.originalName">{{ item.originalName }}</strong>
        <span>{{ formatSize(item.sizeBytes) }}</span>
      </div>
      <span class="draft-status">{{ status }}</span>
      <progress v-if="item.uploadState === 'uploading' && item.progress !== undefined && item.progress < 1"
        :value="item.progress" max="1" :aria-label="item.originalName" />
    </div>
    <div class="draft-actions">
      <button v-if="item.uploadState === 'failed' && (item.sourceFile || (item.id && item.kind === 'pdf'))"
        type="button" @click="$emit('retry')">
        {{ item.id && item.kind === 'pdf' ? t('ui.chat', '重试解析') : t('ui.chat', '重试') }}
      </button>
      <button v-if="editable && item.uploadState === 'success'" type="button" @click="$emit('replace')">
        {{ t('ui.attachments', '替换') }}
      </button>
      <button type="button" @click="$emit('remove')">
        {{ canRestore ? t('ui.attachments', '取消替换')
          : item.uploadState === 'uploading' ? t('ui.chat', '取消') : t('ui.attachments', '移除') }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.draft-row, .draft-meta, .draft-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}
.draft-row {
  padding: 7px 0;
  font: 12px/1.5 var(--ui-font-sans);
  color: var(--ui-text-secondary);
}
.draft-row + .draft-row { border-top: 1px solid var(--ui-border-subtle); }
.draft-row img { width: 40px; height: 40px; object-fit: cover; border-radius: 4px; }
.draft-detail { flex: 1; min-width: 0; }
.draft-meta strong {
  color: var(--ui-text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.draft-meta span { flex-shrink: 0; font-variant-numeric: tabular-nums; }
.draft-status { overflow-wrap: anywhere; }
.failed .draft-status { color: var(--ui-danger, #ef5b72); }
progress { display: block; width: 100%; height: 6px; accent-color: var(--ui-accent-primary); }
.draft-actions { gap: 4px; flex-wrap: wrap; max-width: 45%; justify-content: flex-end; }
button {
  font: inherit;
  cursor: pointer;
  padding: 4px 7px;
  border: 1px solid var(--ui-border-default);
  background: var(--ui-bg-surface);
  color: var(--ui-text-primary);
  border-radius: 4px;
}
button:hover { color: var(--ui-accent-primary); border-color: currentColor; }
</style>
