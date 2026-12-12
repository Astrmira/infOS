import { computed, ref, shallowReactive } from 'vue'
import { attachmentsApi, type AttachmentInfo } from '../../api/modules/attachmentsApi'
import { ApiError } from '../../api/errors'
import { t as __t } from '../../i18n/index'
import { logger } from '../../lib/logger'

export interface PendingAttachment extends AttachmentInfo {
  uploadState: 'uploading' | 'checking' | 'processing' | 'success' | 'failed'
  progress?: number
  controller?: AbortController
  localKey: string
  previewUrl?: string
  sourceFile?: File
  error?: string
}

export function createPendingAttachment(file: File, kind: AttachmentInfo['kind']): PendingAttachment {
  const localKey = `${Date.now()}-${Math.random()}`
  const previewUrl = kind === 'image' || kind === 'audio' ? URL.createObjectURL(file) : undefined
  return shallowReactive<PendingAttachment>({
    id: '',
    threadId: '',
    messageId: null,
    kind,
    originalName: file.name,
    mimeType: file.type,
    sizeBytes: file.size,
    contextPolicy: 'once',
    status: 'uploaded',
    uploadState: 'uploading',
    localKey,
    previewUrl,
    sourceFile: file,
  })
}

export function formatSize(bytes: number) {
  return bytes < 1024 * 1024
    ? `${Math.ceil(bytes / 1024)} KB`
    : `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

export function releaseAttachmentPreview(item: PendingAttachment): void {
  // 请求体传完后等待服务端给出 ID，由调用方清理已取消的上传。
  if (item.progress !== 1) item.controller?.abort()
  if (item.previewUrl?.startsWith('blob:')) {
    URL.revokeObjectURL(item.previewUrl)
    item.previewUrl = undefined
  }
}

export async function cleanupPendingAttachment(item: AttachmentInfo): Promise<void> {
  // 已绑定附件归历史消息管理，取消输入区的缩略图不能删除消息中的图片。
  if (!item.id || item.messageId !== null || ['bound', 'deleted'].includes(item.status)) return
  try {
    await attachmentsApi.removeUnbound(item.id)
  } catch (error) {
    if (error instanceof ApiError && error.code === 'NOT_FOUND') return
    logger.warn('InputBar', __t('logs.frontend.chat', '待发送附件已移除，后台清理未完成'), error)
  }
}

// 输入栏、连续粘贴和历史编辑共用上传名额，避免并行大文件占满公网连接。
const active = ref(0)
const waiting: Array<() => void> = []
export const uploadingAttachments = computed(() => active.value > 0)

function acquireSlot(signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const cancel = () => {
      const index = waiting.indexOf(start)
      if (index >= 0) waiting.splice(index, 1)
      reject(signal.reason)
    }
    const start = () => {
      signal.removeEventListener('abort', cancel)
      active.value++
      resolve()
    }
    if (signal.aborted) return reject(signal.reason)
    if (active.value < 2) start()
    else {
      waiting.push(start)
      signal.addEventListener('abort', cancel, { once: true })
    }
  })
}

export async function transferAttachment(
  item: PendingAttachment, threadId: string, referenceOnly: boolean, parent?: AbortSignal,
): Promise<AttachmentInfo> {
  const file = item.sourceFile
  if (!file) throw new Error(__t('ui.chat', '上传失败'))
  const controller = new AbortController()
  item.controller = controller
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal
  await acquireSlot(signal)
  try {
    signal.throwIfAborted()
    item.progress = 0
    const response = await attachmentsApi.upload(file, threadId, {
      referenceOnly,
      signal,
      onUploadProgress: fraction => { item.progress = fraction },
    })
    if (!response.data?.id || response.data.threadId !== threadId)
      throw new Error(__t('ui.attachments', '服务端未返回附件信息'))
    return response.data
  } finally {
    item.controller = undefined
    active.value--
    waiting.shift()?.()
  }
}

export async function retryAttachmentPdf(item: PendingAttachment, isCurrent: () => boolean) {
  if (item.uploadState !== 'failed') return
  item.uploadState = 'checking'
  item.error = undefined
  const current = await attachmentsApi.get(item.id)
  if (!isCurrent()) return
  const response = current.data?.status === 'failed' ? await attachmentsApi.retry(item.id) : current
  if (!isCurrent()) return
  if (!response.data || !['uploaded', 'processing'].includes(response.data.status))
    throw new Error(__t('ui.attachments', 'PDF 解析未完成，请重试'))
  Object.assign(item, response.data, {
    uploadState: response.data.status === 'uploaded' ? 'success' : 'processing',
  })
  if (response.data.status === 'processing') await waitForAttachmentPdf(item, isCurrent)
}

export async function waitForAttachmentPdf(item: PendingAttachment, isCurrent: () => boolean) {
  const started = Date.now()
  while (isCurrent()) {
    await new Promise<void>((resolve) => setTimeout(resolve, 2000))
    if (!isCurrent()) return
    const response = await attachmentsApi.get(item.id)
    if (!isCurrent()) return
    if (!response.data) throw new Error(__t('ui.attachments', '附件状态暂时无法读取'))
    Object.assign(item, response.data)
    if (response.data.status === 'uploaded') {
      item.uploadState = 'success'
      return
    }
    if (response.data.status === 'failed' || response.data.status === 'deleted')
      throw new Error(response.data.error || __t('ui.attachments', 'PDF 解析未完成，请重试'))
    if (Date.now() - started > 11 * 60_000)
      throw new Error(__t('ui.attachments', 'PDF 解析等待超时，请稍后重试'))
  }
}
