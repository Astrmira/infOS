import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { zipSync } from 'fflate'
import { compileAvatarDraft } from './authoringRunner'

export const VERSION_PATTERN = /^[a-f0-9]{32}$/
export interface AvatarVersion {
  version: string
  name: string
  baseVersion?: string
  createdAt: string
}

/** 版本保存在角色私有数据下，工作区的源稿可继续修改。相同输入重试返回同一版本。 */
export class AvatarVersions {
  constructor(private readonly principals: string) {}

  private root(agent: string) {
    if (!/^[\w-]{1,128}$/.test(agent)) throw new Error('YSM_AGENT_INVALID')
    return path.join(this.principals, agent, 'avatar-models')
  }

  private directory(agent: string, version: string) {
    if (!VERSION_PATTERN.test(version)) throw new Error('YSM_VERSION_INVALID')
    return path.join(this.root(agent), version)
  }

  async info(agent: string, version: string): Promise<AvatarVersion> {
    return JSON.parse(
      await readFile(path.join(this.directory(agent, version), 'version.json'), 'utf8'),
    )
  }

  read(agent: string, version: string, file: 'source.ts' | 'preview.png' | 'model.zip') {
    return readFile(path.join(this.directory(agent, version), file))
  }

  async list(agent: string, offset: number) {
    const root = this.root(agent)
    const entries = await readdir(root, { withFileTypes: true }).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return []
        throw error
      },
    )
    const versions: AvatarVersion[] = []
    for (const entry of entries)
      if (entry.isDirectory() && VERSION_PATTERN.test(entry.name))
        versions.push(await this.info(agent, entry.name))
    versions.sort(
      (a, b) => b.createdAt.localeCompare(a.createdAt) || a.version.localeCompare(b.version),
    )
    return { versions: versions.slice(offset, offset + 20), total: versions.length }
  }

  async build(
    agent: string,
    name: string,
    source: string,
    baseVersion?: string,
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted()
    if (baseVersion) await this.info(agent, baseVersion)
    const version = createHash('sha256')
      .update(JSON.stringify(['ysm-draft-v1', name, baseVersion ?? null, source]))
      .digest('hex')
      .slice(0, 32)
    try {
      return await this.info(agent, version)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const files = await compileAvatarDraft(source, name, signal)
    const preview = files.get('avatar/preview.png')
    if (!preview || !files.has('ysm.json')) throw new Error('YSM_PACK_INCOMPLETE')
    files.set('source.ts', Buffer.from(source))
    const archive = zipSync(Object.fromEntries(files), { level: 0 })
    const root = this.root(agent)
    await mkdir(root, { recursive: true })
    const stage = await mkdtemp(path.join(root, '.draft-'))
    const info: AvatarVersion = { version, name, baseVersion, createdAt: new Date().toISOString() }
    try {
      await writeFile(path.join(stage, 'source.ts'), source)
      await writeFile(path.join(stage, 'model.zip'), archive)
      await writeFile(path.join(stage, 'preview.png'), preview)
      await writeFile(path.join(stage, 'version.json'), JSON.stringify(info))
      signal?.throwIfAborted()
      try {
        await rename(stage, this.directory(agent, version))
      } catch (error) {
        // 另一会话可能已用同一源稿完成发布。只有完整的同版本记录可以复用。
        try {
          return await this.info(agent, version)
        } catch {
          throw error
        }
      }
      return info
    } finally {
      await rm(stage, { recursive: true, force: true })
    }
  }
}
