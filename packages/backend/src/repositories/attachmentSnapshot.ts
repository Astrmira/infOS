import type { AudioMetadata, ResourceOrigin } from '@infos/shared'
import type { AttachmentRow } from './attachment.repo'

export interface AttachmentDto {
  id: string
  threadId: string
  messageId: number | null
  kind: string
  originalName: string
  mimeType: string
  sizeBytes: number
  sha256: string
  contextPolicy: string
  status: string
  tokenEstimate: number | null
  createdAt: string | null
  boundAt: string | null
  error?: string
  caption?: string
  origin?: ResourceOrigin
  contextMode?: 'inline' | 'reference'
  audio?: AudioMetadata
}

/** 对外展示和消息快照共用同一组字段，避免把存储路径及提取的全文写入历史。 */
export function attachmentSnapshot(row: AttachmentRow): AttachmentDto {
  let error: string | undefined
  let resource: { caption?: string; origin?: ResourceOrigin } | undefined
  let contextMode: 'inline' | 'reference' | undefined
  let audio: AudioMetadata | undefined
  try {
    const metadata = JSON.parse(row.metadataJson) as {
      pdf?: { error?: string }
      resource?: typeof resource
      upload?: { contextMode?: 'inline' | 'reference' }
      audio?: AudioMetadata
    }
    error = metadata.pdf?.error
    resource = metadata.resource
    contextMode = metadata.upload?.contextMode
    audio = metadata.audio
  } catch {
    /* 旧附件没有解析元数据。 */
  }
  return {
    id: row.id,
    threadId: row.threadId,
    messageId: row.messageId,
    kind: row.kind,
    originalName: row.originalName,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    sha256: row.sha256,
    contextPolicy: row.contextPolicy,
    status: row.status,
    tokenEstimate: row.tokenEstimate,
    createdAt: row.createdAt,
    boundAt: row.boundAt,
    error,
    caption: resource?.caption,
    origin: resource?.origin,
    contextMode,
    audio,
  }
}
