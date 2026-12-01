import { randomUUID } from 'node:crypto'
import { link, lstat, open, realpath, rm, stat, type FileHandle } from 'node:fs/promises'
import path from 'node:path'
import { MAX_WORKSPACE_UPLOAD_BYTES } from '@infos/shared'
import { AppError } from '../../lib/appError'
import { t } from '../../lib/i18n'
import type { ExecutionSession } from '../execution/executionSession'
import type { VirtualWorkspace } from '../execution/virtualWorkspace'

export function isUploadStagingFile(name: string): boolean {
  return /^\.infos-upload-[0-9a-f-]{36}\.tmp$/i.test(name)
}

function validSegment(name: string): boolean {
  return (
    Boolean(name) &&
    !/[\x00-\x1f\\/:*?"<>|]|[ .]$/.test(name) &&
    !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)
  )
}

async function receiveFile(handle: FileHandle, request: Request): Promise<number> {
  const reader = request.body?.getReader()
  const cancel = () => { void reader?.cancel().catch(() => {}) }
  request.signal.addEventListener('abort', cancel, { once: true })
  let size = 0
  try {
    while (reader) {
      request.signal.throwIfAborted()
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_WORKSPACE_UPLOAD_BYTES)
        throw new AppError('PAYLOAD_TOO_LARGE', { message: t('server.resources', '单个文件不能超过 100 MiB') })
      await handle.writeFile(value)
    }
    request.signal.throwIfAborted()
    const expected = request.headers.get('content-length')
    if (expected !== null && Number(expected) !== size)
      throw new AppError('BAD_REQUEST', { message: t('server.resources', '文件传输不完整，请重新上传') })
    await handle.sync()
    return size
  } finally {
    request.signal.removeEventListener('abort', cancel)
    await reader?.cancel().catch(() => {})
    reader?.releaseLock()
  }
}

export async function uploadWorkspaceFile(
  workspace: VirtualWorkspace,
  session: ExecutionSession,
  directory: string,
  name: string,
  request: Request,
) {
  if (
    !validSegment(name) ||
    isUploadStagingFile(name) ||
    (directory !== '.' && !directory.split('/').every(validSegment))
  )
    throw new AppError('BAD_REQUEST', { message: t('server.resources', '文件名或工作区目录无效') })
  const relative = path.posix.join(directory, name)
  const root = await realpath(session.workspaceRoot)
  const parent = path.join(root, directory)
  const target = path.join(parent, name)
  const conflict = () =>
    new AppError('CONFLICT', { message: t('server.resources', '已有同名文件或文件夹：{0}', [name]) })
  const checkParent = async () => {
    if (path.relative(parent, await realpath(parent)) !== '')
      throw new AppError('FORBIDDEN', { message: t('server.resources', '无权访问此文件') })
    if (!(await stat(parent)).isDirectory())
      throw new AppError('BAD_REQUEST', { message: t('server.resources', '文件名或工作区目录无效') })
  }
  const workspacePath = path.resolve(session.workspaceRoot, relative)
  return workspace.withFileMutation(session, workspacePath, false, async () => {
    // 与工具写入共用权限检查和文件锁。最终发布时用硬链接排他创建，同名竞写也不会覆盖。
    await checkParent()
    request.signal.throwIfAborted()
    const existing = await lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return null
    })
    if (existing) throw conflict()
    const temporary = path.join(parent, '.infos-upload-' + randomUUID() + '.tmp')
    const handle = await open(temporary, 'wx', 0o600)
    try {
      const sizeBytes = await receiveFile(handle, request).finally(() => handle.close())
      await checkParent()
      request.signal.throwIfAborted()
      await link(temporary, target)
      return { path: relative, sizeBytes }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw conflict()
      throw error
    } finally {
      await rm(temporary, { force: true })
    }
  })
}
