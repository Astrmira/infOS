export type WorkspacePreviewKind = 'text' | 'image' | 'svg' | 'pdf' | 'audio' | 'video' | 'file'

export const MAX_WORKSPACE_UPLOAD_BYTES = 100 * 1024 * 1024

export interface WorkspaceFileDescriptor {
  path: string
  name: string
  kind: WorkspacePreviewKind
  mimeType: string
  sizeBytes: number
  modifiedAt: string
  version: string
}
