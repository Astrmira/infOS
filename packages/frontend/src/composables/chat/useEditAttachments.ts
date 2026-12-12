import { computed, ref } from 'vue'
import type { AttachmentInfo } from '../../api/modules/attachmentsApi'
import { t } from '../../i18n/index'
import { useNotificationStore } from '../../stores'
import {
  cleanupPendingAttachment, createPendingAttachment, releaseAttachmentPreview, retryAttachmentPdf,
  transferAttachment, waitForAttachmentPdf, type PendingAttachment,
} from './attachmentDraft'
import { useFileDrop } from './useFileDrop'

interface UploadOptions {
  validateFile(file: File): AttachmentInfo['kind'] | null
  attachmentReferenceOnly(file: File, kind: AttachmentInfo['kind']): Promise<boolean>
}

/** 编辑草稿只持有原附件引用，保存成功后由服务端一次切换绑定。 */
export function useEditAttachments(options: () => UploadOptions | null) {
  const notify = useNotificationStore()
  const items = ref<PendingAttachment[]>([])
  const picker = ref<HTMLInputElement | null>(null)
  const ready = computed(() => items.value.every(item => item.uploadState === 'success'))
  const originals = new Map<string, PendingAttachment>()
  let replacing: PendingAttachment | undefined
  let threadId = ''
  let originalIds: string[] = []
  const current = (item: PendingAttachment) => items.value.includes(item)

  function discard(item: PendingAttachment) {
    releaseAttachmentPreview(item)
    if (!originalIds.includes(item.id)) void cleanupPendingAttachment(item)
  }

  function clear(saved = false) {
    items.value.forEach(saved ? releaseAttachmentPreview : discard)
    originals.forEach(discard)
    originals.clear()
    items.value = []
    drop.reset()
    replacing = undefined
    originalIds = []
    threadId = ''
  }

  function begin(thread: string, attachments: AttachmentInfo[]) {
    clear()
    threadId = thread
    originalIds = attachments.map(item => item.id)
    items.value = attachments.map<PendingAttachment>(item => ({
      ...item, status: 'bound', uploadState: 'success', localKey: 'bound:' + item.id,
    }))
  }

  function changes(): string[] | undefined {
    const ids = items.value.map(item => item.id)
    return ids.length !== originalIds.length || ids.some((id, i) => id !== originalIds[i])
      ? ids : undefined
  }

  function remove(item: PendingAttachment) {
    if (!options() || !current(item)) return
    const original = originals.get(item.localKey)
    originals.delete(item.localKey)
    items.value.splice(items.value.indexOf(item), 1, ...(original ? [original] : []))
    discard(item)
  }

  function finishReplacement(item: PendingAttachment) {
    const original = originals.get(item.localKey)
    if (!original || !current(item) || item.uploadState !== 'success') return
    originals.delete(item.localKey)
    discard(original)
  }

  function fail(item: PendingAttachment, error: unknown) {
    if (!current(item)) return
    item.uploadState = 'failed'
    item.error = error instanceof Error ? error.message : t('ui.chat', '上传失败')
  }

  async function upload(item: PendingAttachment, file: File, bar: UploadOptions) {
    const target = threadId
    try {
      const referenceOnly = await bar.attachmentReferenceOnly(file, item.kind)
      if (!current(item)) return
      const result = await transferAttachment(item, target, referenceOnly)
      if (!current(item)) {
        await cleanupPendingAttachment(result)
        return
      }
      Object.assign(item, result, { uploadState: result.status === 'processing' ? 'processing' : 'success' })
      if (result.status === 'processing') await waitForAttachmentPdf(item, () => current(item))
      finishReplacement(item)
    } catch (error) {
      fail(item, error)
    }
  }

  function add(files: File[], previous?: PendingAttachment) {
    const bar = options()
    if (!bar || !threadId || (previous && !current(previous))) return
    for (const file of files) {
      if (!previous && items.value.length >= 5) {
        notify.toast(t('ui.chat', '每轮最多添加 5 个附件'), { type: 'warning' })
        break
      }
      const kind = bar.validateFile(file)
      if (!kind) continue
      const item = createPendingAttachment(file, kind)
      if (previous) {
        // 新文件就绪前取消替换，应恢复旧文件，重试时也沿用最初的备份。
        const original = originals.get(previous.localKey) ??
          (previous.uploadState === 'success' ? previous : undefined)
        originals.delete(previous.localKey)
        if (original) originals.set(item.localKey, original)
        items.value.splice(items.value.indexOf(previous), 1, item)
        if (original !== previous) discard(previous)
      } else items.value.push(item)
      void upload(item, file, bar)
      if (previous) break
    }
  }

  function retry(item: PendingAttachment) {
    if (!options() || !current(item) || item.uploadState !== 'failed') return
    if (item.kind === 'pdf' && item.id)
      void retryAttachmentPdf(item, () => current(item))
        .then(() => finishReplacement(item))
        .catch(error => fail(item, error))
    else if (item.sourceFile) add([item.sourceFile], item)
  }

  function choose(previous?: PendingAttachment) {
    if (!picker.value || !options()) return
    replacing = previous
    picker.value.multiple = !previous
    picker.value.value = ''
    picker.value.click()
  }

  function selected(event: Event) {
    const input = event.target as HTMLInputElement
    add(Array.from(input.files ?? []), replacing)
    replacing = undefined
    input.value = ''
  }

  function paste(event: ClipboardEvent) {
    const files = Array.from(event.clipboardData?.files ?? [])
    if (!files.length || !options()) return
    event.preventDefault()
    add(files)
  }

  const drop = useFileDrop({
    enabled: () => !!options(),
    files: add,
    directory: () => notify.toast(t('ui.attachments', '请拖入文件，文件夹请先压缩'), { type: 'warning' }),
  })
  const canRestore = (item: PendingAttachment) => item.uploadState !== 'success' && originals.has(item.localKey)
  return { items, ready, picker, begin, clear, changes, canRestore, remove, retry, choose, selected, paste, drop }
}
