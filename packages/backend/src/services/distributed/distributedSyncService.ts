import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { snapshotStorageRole } from '@infos/shared'
import { AppError } from '../../lib/appError'
import { t } from '../../lib/i18n'
import { mkdir, readFile, readdir, rm, writeFile, cp, stat } from 'node:fs/promises'
import path from 'node:path'
import { atomicBackupJson, BACKUP_STATE, excludedBackupPath, hasPendingRestore, installBackupTree,
  isLocalFilePath, reserveRestore, snapshotOfflineTree, snapshotSqlite, syncRestoreDirectories } from '../backup/backupStorage'
import { BackupService } from '../backup/backupService'
import { fileDigest, safeBackupPath } from '../backup/backupArchive'
import { isSyncArchive, readSyncArchive, skipSyncInstallation, writeSyncArchive } from './syncArchive'
import { quarantineRestore, readFailedRestore } from './syncRecovery'
import { prepareRestoredDatabase } from '../backup/backupRecords'
import type { DrizzleDb } from '../../database'
import type { MemoryStoreRegistry } from '../../repositories/storeRegistry'
import {
  managedStoreBase,
  TRIVIUM_FORMAT,
  TRIVIUM_VERSION,
} from '../../repositories/triviumFiles'

const APP_VERSION = '0.9.19'
const BUNDLE_VERSION = 3
const SCHEMA_VERSION = 2
const MAX_FILE_COUNT = 100_000
const MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024
const MAX_TOTAL_BYTES = 20 * 1024 * 1024 * 1024

function validateStorageVersion(manifest: FullSyncManifest): void {
  if (!manifest) throw new Error('SYNC_BUNDLE_INVALID')
  if (![1, 2, BUNDLE_VERSION].includes(manifest.bundleVersion))
    throw new Error('SYNC_BUNDLE_VERSION_UNSUPPORTED')
  if (!/^[a-f0-9-]{36}$/i.test(manifest.snapshotId)) throw new Error('SYNC_SNAPSHOT_ID_INVALID')
  const format = manifest.triviumFormat
  if (
    manifest.bundleVersion >= 2 &&
    (typeof format !== 'number' || !Number.isInteger(format) || format < 5)
  )
    throw new Error('同步快照缺少有效的数据库格式版本')
  if ((manifest.triviumFormat ?? 7) > TRIVIUM_FORMAT)
    throw new Error('同步快照使用了更新的数据库格式，请先升级应用')
}

export interface FullSyncManifest {
  bundleVersion: number
  schemaVersion: number
  snapshotId: string
  sourceServerId: string
  appVersion: string
  triviumFormat?: number
  triviumVersion?: string
  createdAt: string
  files: Array<{ path: string; sizeBytes: number; sha256: string }>
  totalBytes: number
}

interface FullSyncBundle {
  manifest: FullSyncManifest
  files: Record<string, string>
}

interface SavedServer {
  serverId: string
  displayName: string
  endpoint: string
  tokenCiphertext: string
  certificateFingerprint?: string
  savedAt: string
  lastConnectedAt?: string
}

export interface PublicServerRecord {
  serverId: string
  displayName: string
  endpoint: string
  certificateFingerprint?: string
  savedAt: string
  lastConnectedAt?: string
}

/** 多 Server 手动全量快照、远程 Server 列表与重启边界原子导入。 */
export class DistributedSyncService {
  private exporting = false
  private readonly syncRoot: string
  private readonly serversFile: string
  private readonly keyFile: string

  constructor(
    private readonly dataDir: string,
    private readonly db: DrizzleDb,
    private readonly localServerId: string,
    private readonly stores?: Pick<MemoryStoreRegistry, 'captureSnapshot'>,
    private readonly capture?: (destination: string, signal?: AbortSignal) => void | Promise<void>,
  ) {
    this.syncRoot = path.join(dataDir, BACKUP_STATE, 'sync')
    this.serversFile = path.join(dataDir, 'distributed', 'servers.json')
    this.keyFile = path.join(dataDir, 'distributed', 'server-credentials.key')
  }

  identity(): { serverId: string; displayName: string; appVersion: string } {
    return {
      serverId: this.localServerId,
      displayName: process.env.INFOS_SERVER_NAME ?? this.localServerId,
      appVersion: APP_VERSION,
    }
  }

  async listServers(): Promise<PublicServerRecord[]> {
    return (await this.loadServers()).map((record) => ({
      serverId: record.serverId,
      displayName: record.displayName,
      endpoint: record.endpoint,
      certificateFingerprint: record.certificateFingerprint,
      savedAt: record.savedAt,
      lastConnectedAt: record.lastConnectedAt,
    }))
  }

  async probe(
    endpoint: string,
    token: string,
  ): Promise<{
    serverId: string
    displayName: string
    endpoint: string
    appVersion: string
    latencyMs: number
  }> {
    const normalized = this.normalizeEndpoint(endpoint)
    const startedAt = Date.now()
    const response = await fetch(`${normalized}/api/distributed/identity`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) throw new Error(`REMOTE_SERVER_UNAVAILABLE: HTTP ${response.status}`)
    const body = (await response.json()) as {
      data?: { serverId?: string; displayName?: string; appVersion?: string }
    }
    const data = body.data
    if (!data?.serverId) throw new Error('REMOTE_SERVER_INVALID: 缺少 Server ID')
    return {
      serverId: data.serverId,
      displayName: data.displayName ?? data.serverId,
      endpoint: normalized,
      appVersion: data.appVersion ?? 'unknown',
      latencyMs: Date.now() - startedAt,
    }
  }

  async saveServer(input: {
    endpoint: string
    token: string
    displayName?: string
  }): Promise<PublicServerRecord> {
    const probe = await this.probe(input.endpoint, input.token)
    if (probe.serverId === this.localServerId) {
      throw new Error('REMOTE_SERVER_SELF: 不能把当前 Server 保存为远程来源')
    }
    const records = await this.loadServers()
    const record: SavedServer = {
      serverId: probe.serverId,
      displayName: input.displayName?.trim() || probe.displayName,
      endpoint: probe.endpoint,
      tokenCiphertext: await this.encryptLocal(input.token),
      savedAt:
        records.find((item) => item.serverId === probe.serverId)?.savedAt ??
        new Date().toISOString(),
      lastConnectedAt: new Date().toISOString(),
    }
    const next = records.filter((item) => item.serverId !== record.serverId)
    next.push(record)
    await this.saveServers(next)
    return {
      serverId: record.serverId,
      displayName: record.displayName,
      endpoint: record.endpoint,
      certificateFingerprint: record.certificateFingerprint,
      savedAt: record.savedAt,
      lastConnectedAt: record.lastConnectedAt,
    }
  }

  async removeServer(serverId: string): Promise<boolean> {
    const records = await this.loadServers()
    const next = records.filter((item) => item.serverId !== serverId)
    if (next.length === records.length) return false
    await this.saveServers(next)
    return true
  }

  async createEncryptedSnapshot(transferKeyBase64: string, signal?: AbortSignal): Promise<Buffer> {
    const transferKey = Buffer.from(transferKeyBase64, 'base64')
    if (transferKey.length !== 32) throw new Error('SYNC_TRANSFER_KEY_INVALID')
    signal?.throwIfAborted()
    if (this.exporting) throw new AppError('RESOURCE_BUSY')
    this.exporting = true
    try {
      const bundle = await this.createBundle(signal, transferKey)
      signal?.throwIfAborted()
      return bundle
    } finally {
      this.exporting = false
    }
  }

  async stageEncryptedSnapshot(
    encrypted: Buffer,
    transferKeyBase64: string,
    expectedSourceServerId?: string,
  ): Promise<FullSyncManifest> {
    return this.withRestoreSlot(() => this.writePendingSnapshot(encrypted, transferKeyBase64, expectedSourceServerId))
  }

  private async withRestoreSlot<T>(action: () => Promise<T>): Promise<T> {
    const release = reserveRestore(this.dataDir)
    try {
      if (hasPendingRestore(this.dataDir))
        throw new AppError('CONFLICT', { message: t('server.backup', '已有待应用的导入，请先重启服务或取消导入') })
      return await action()
    } finally {
      release()
    }
  }

  private async writePendingSnapshot(
    encrypted: Buffer,
    transferKeyBase64: string,
    expectedSourceServerId?: string,
  ): Promise<FullSyncManifest> {
    const transferKey = Buffer.from(transferKeyBase64, 'base64')
    if (transferKey.length !== 32) throw new Error('SYNC_TRANSFER_KEY_INVALID')
    const bundle = this.decrypt(encrypted, transferKey)
    const manifest = await DistributedSyncService.readBundle(bundle, expectedSourceServerId)
    await mkdir(this.syncRoot, { recursive: true })
    const localKey = await this.getLocalKey()
    const file = path.join(this.syncRoot, 'pending.bundle')
    try {
      await writeFile(file, this.encrypt(bundle, localKey), { mode: 0o600, flush: true })
      // 清单是提交点；掉电留下的无清单正文不能作为待恢复包使用。
      await atomicBackupJson(path.join(this.syncRoot, 'pending.json'), {
        ticket: randomUUID(),
        snapshotId: manifest.snapshotId,
        sourceServerId: manifest.sourceServerId,
      })
    } catch (error) {
      await rm(file, { force: true })
      throw error
    }
    return manifest
  }

  async stageFromServer(serverId: string): Promise<FullSyncManifest> {
    return this.withRestoreSlot(() => this.downloadSnapshot(serverId))
  }

  private async downloadSnapshot(serverId: string): Promise<FullSyncManifest> {
    const record = (await this.loadServers()).find((item) => item.serverId === serverId)
    if (!record) throw new Error('REMOTE_SERVER_NOT_FOUND')
    const token = await this.decryptLocal(record.tokenCiphertext)
    const transferKey = randomBytes(32)
    const response = await fetch(`${record.endpoint}/api/distributed/snapshot`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'X-Sync-Transfer-Key': transferKey.toString('base64'),
      },
      signal: AbortSignal.timeout(10 * 60_000),
    })
    if (!response.ok) throw new Error(`SYNC_DOWNLOAD_FAILED: HTTP ${response.status}`)
    const encrypted = Buffer.from(await response.arrayBuffer())
    return this.writePendingSnapshot(encrypted, transferKey.toString('base64'), serverId)
  }

  async pending(): Promise<{ snapshotId: string; sourceServerId: string } | null> {
    try {
      const { snapshotId, sourceServerId } = JSON.parse(await readFile(path.join(this.syncRoot, 'pending.json'), 'utf8')) as {
        snapshotId: string
        sourceServerId: string
      }
      return { snapshotId, sourceServerId }
    } catch {
      return null
    }
  }

  async lastSync(): Promise<(FullSyncManifest & { backupPath: string }) | null> {
    try {
      return JSON.parse(
        await readFile(path.join(this.dataDir, 'distributed', 'last-sync.json'), 'utf8'),
      ) as FullSyncManifest & { backupPath: string }
    } catch {
      return null
    }
  }

  failedRestore() {
    return readFailedRestore(this.dataDir)
  }

  async stageRollback(): Promise<boolean> {
    return this.withRestoreSlot(() => this.publishRollback())
  }

  private async publishRollback(): Promise<boolean> {
    const lastSync = await this.lastSync()
    if (!lastSync?.backupPath) return false
    const backupPath = path.resolve(lastSync.backupPath)
    const relative = path.relative(path.resolve(this.syncRoot), backupPath)
    const legacyRelative = path.relative(
      path.join(path.dirname(this.dataDir), '.infos-sync'),
      backupPath,
    )
    if (
      ((relative.startsWith('..') || path.isAbsolute(relative)) &&
        (legacyRelative.startsWith('..') || path.isAbsolute(legacyRelative))) ||
      !existsSync(backupPath)
    ) {
      throw new Error('SYNC_BACKUP_INVALID')
    }
    await mkdir(this.syncRoot, { recursive: true })
    await atomicBackupJson(
      path.join(this.syncRoot, 'rollback.json'),
      { backupPath, ticket: randomUUID(), requestedAt: new Date().toISOString() },
    )
    return true
  }

  private async createBundle(signal: AbortSignal | undefined, transferKey: Buffer): Promise<Buffer> {
    signal?.throwIfAborted()
    const snapshotId = randomUUID()
    const snapshotRoot = path.join(this.dataDir, BACKUP_STATE, 'work', `export-${snapshotId}`)
    const databaseSnapshot = path.join(snapshotRoot, 'infos.db')
    await mkdir(snapshotRoot, { recursive: true })
    try {
      const client = (
        this.db as unknown as {
          $client?: {
            backup?(target: string): Promise<unknown>
            prepare?(sql: string): { run(target: string): unknown }
          }
        }
      ).$client
      if (this.capture) await this.capture(snapshotRoot, signal)
      else if (this.stores) {
        const prepare = client?.prepare?.bind(client)
        if (!prepare) throw new Error('同步快照缺少同步数据库备份入口')
        this.stores.captureSnapshot(snapshotRoot, () => {
          prepare('VACUUM INTO ?').run(databaseSnapshot)
        })
      } else {
        if (!client?.backup) throw new Error('SYNC_DATABASE_BACKUP_UNAVAILABLE')
        await client.backup(databaseSnapshot)
      }

      const files = new Map<string, string>()
      const descriptors: FullSyncManifest['files'] = []
      let totalBytes = 0
      const add = async (relativePath: string, physicalPath: string) => {
        signal?.throwIfAborted()
        if (descriptors.length >= MAX_FILE_COUNT) throw new Error('SYNC_FILE_COUNT_LIMIT_EXCEEDED')
        const { size } = await stat(physicalPath)
        if (size > MAX_FILE_BYTES)
          throw new Error(`SYNC_FILE_SIZE_LIMIT_EXCEEDED: ${relativePath}`)
        if (totalBytes + size > MAX_TOTAL_BYTES)
          throw new Error('SYNC_TOTAL_SIZE_LIMIT_EXCEEDED')
        files.set(relativePath, physicalPath)
        descriptors.push({
          path: relativePath,
          sizeBytes: size,
          sha256: await fileDigest(physicalPath, signal),
        })
        totalBytes += size
      }
      await this.walkData(snapshotRoot, '', add, signal)
      if (!this.capture)
        await this.walkData(this.dataDir, '', async (relativePath, physicalPath) => {
          if (relativePath === 'infos.db') return
          if (managedStoreBase(relativePath)) {
            if (!this.stores) throw new Error('存在向量数据库，必须通过 Store 快照协调器导出')
            return
          }
          if (snapshotStorageRole(relativePath) === 'sqlite') {
            const target = path.join(snapshotRoot, relativePath)
            await mkdir(path.dirname(target), { recursive: true })
            snapshotSqlite(physicalPath, target)
            await add(relativePath, target)
          } else await add(relativePath, physicalPath)
        }, signal)
      return await writeSyncArchive(
        {
          bundleVersion: BUNDLE_VERSION,
          schemaVersion: SCHEMA_VERSION,
          snapshotId,
          sourceServerId: this.localServerId,
          appVersion: APP_VERSION,
          triviumVersion: TRIVIUM_VERSION,
          triviumFormat: TRIVIUM_FORMAT,
          createdAt: new Date().toISOString(),
          files: descriptors.sort((left, right) => left.path.localeCompare(right.path)),
          totalBytes,
        },
        files,
        signal,
        { key: transferKey, output: path.join(snapshotRoot, 'snapshot.encrypted') },
      )
    } finally {
      await rm(snapshotRoot, { recursive: true, force: true })
    }
  }

  private async walkData(
    root: string,
    relative: string,
    visit: (relativePath: string, physicalPath: string) => Promise<void>,
    signal?: AbortSignal,
  ): Promise<void> {
    for (const entry of await readdir(path.join(root, relative), { withFileTypes: true })) {
      const next = relative ? `${relative}/${entry.name}` : entry.name
      const normalized = next.replaceAll('\\', '/')
      signal?.throwIfAborted()
      if (entry.isSymbolicLink() || excludedBackupPath(normalized)) continue
      if (entry.isDirectory()) await this.walkData(root, normalized, visit, signal)
      else if (entry.isFile()) await visit(normalized, path.join(root, normalized))
    }
  }

  private static validateManifest(manifest: FullSyncManifest, sourceServerId: string): void {
    validateStorageVersion(manifest)
    if (manifest.schemaVersion !== 1 && manifest.schemaVersion !== SCHEMA_VERSION)
      throw new Error('SYNC_SCHEMA_VERSION_UNSUPPORTED')
    if (!Array.isArray(manifest.files)) throw new Error('SYNC_BUNDLE_INVALID')
    if (manifest.files.length > MAX_FILE_COUNT)
      throw new Error('SYNC_FILE_COUNT_LIMIT_EXCEEDED')
    if (!Number.isSafeInteger(manifest.totalBytes) || manifest.totalBytes < 0)
      throw new Error('SYNC_TOTAL_SIZE_MISMATCH')
    if (manifest.totalBytes > MAX_TOTAL_BYTES)
      throw new Error('SYNC_TOTAL_SIZE_LIMIT_EXCEEDED')
    if (
      typeof manifest.sourceServerId !== 'string' ||
      !manifest.sourceServerId ||
      manifest.sourceServerId !== sourceServerId
    )
      throw new Error('SYNC_SOURCE_ID_MISMATCH')
    const uniquePaths = new Set<string>()
    let totalBytes = 0
    for (const descriptor of manifest.files) {
      if (
        !descriptor ||
        typeof descriptor.path !== 'string' ||
        !Number.isSafeInteger(descriptor.sizeBytes) ||
        descriptor.sizeBytes < 0 ||
        typeof descriptor.sha256 !== 'string' ||
        !/^[a-f0-9]{64}$/.test(descriptor.sha256)
      )
        throw new Error('SYNC_BUNDLE_INVALID')
      const safePath = this.safeRelative(descriptor.path)
      if (isLocalFilePath(safePath)) throw new Error('同步快照不能包含本机凭据')
      if (uniquePaths.has(safePath)) throw new Error(`SYNC_FILE_DUPLICATED: ${safePath}`)
      uniquePaths.add(safePath)
      if (descriptor.sizeBytes > MAX_FILE_BYTES)
        throw new Error(`SYNC_FILE_SIZE_LIMIT_EXCEEDED: ${safePath}`)
      totalBytes += descriptor.sizeBytes
      if (totalBytes > MAX_TOTAL_BYTES) throw new Error('SYNC_TOTAL_SIZE_LIMIT_EXCEEDED')
    }
    if (totalBytes !== manifest.totalBytes) throw new Error('SYNC_TOTAL_SIZE_MISMATCH')
  }

  private static validateBundle(bundle: FullSyncBundle, sourceServerId: string): void {
    if (
      !bundle?.manifest ||
      !bundle.files ||
      typeof bundle.files !== 'object' ||
      Array.isArray(bundle.files) ||
      ![1, 2].includes(bundle.manifest.bundleVersion)
    ) {
      throw new Error('SYNC_BUNDLE_INVALID')
    }
    this.validateManifest(bundle.manifest, sourceServerId)
    for (const descriptor of bundle.manifest.files) {
      const safePath = this.safeRelative(descriptor.path)
      const encoded = bundle.files[safePath]
      if (!Object.hasOwn(bundle.files, safePath) || typeof encoded !== 'string')
        throw new Error(`SYNC_FILE_MISSING: ${safePath}`)
      const bytes = Buffer.from(encoded, 'base64')
      if (bytes.length !== descriptor.sizeBytes)
        throw new Error(`SYNC_FILE_SIZE_MISMATCH: ${safePath}`)
      if (createHash('sha256').update(bytes).digest('hex') !== descriptor.sha256) {
        throw new Error(`SYNC_FILE_CHECKSUM_MISMATCH: ${safePath}`)
      }
    }
  }

  private static async readBundle(
    bytes: Buffer,
    sourceServerId?: string,
    output?: string,
  ): Promise<FullSyncManifest> {
    if (isSyncArchive(bytes))
      return readSyncArchive(
        bytes,
        (manifest) => {
          this.validateManifest(manifest, sourceServerId ?? manifest.sourceServerId)
        },
        output,
      )
    // 旧版 JSON 快照继续可读；新快照的文件正文始终走分块二进制路径。
    const bundle = JSON.parse(bytes.toString('utf8')) as FullSyncBundle
    this.validateBundle(bundle, sourceServerId ?? bundle?.manifest?.sourceServerId)
    if (output)
      for (const descriptor of bundle.manifest.files) {
        const normalized = this.safeRelative(descriptor.path)
        if (skipSyncInstallation(normalized)) continue
        const target = path.join(output, normalized)
        await mkdir(path.dirname(target), { recursive: true, mode: 0o700 })
        await writeFile(target, Buffer.from(bundle.files[normalized]!, 'base64'), {
          mode: 0o600,
          flag: 'wx',
        })
      }
    return bundle.manifest
  }

  private static safeRelative(value: string): string {
    try {
      return safeBackupPath(value.replaceAll('\\', '/'))
    } catch {
      throw new Error(`SYNC_PATH_INVALID: ${value}`)
    }
  }

  private normalizeEndpoint(value: string): string {
    const url = new URL(value.includes('://') ? value : `http://${value}`)
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('REMOTE_ENDPOINT_INVALID')
    url.pathname = ''
    url.search = ''
    url.hash = ''
    return url.toString().replace(/\/$/, '')
  }

  private async loadServers(): Promise<SavedServer[]> {
    try {
      const parsed = JSON.parse(await readFile(this.serversFile, 'utf8')) as {
        version: 1
        servers: SavedServer[]
      }
      return parsed.version === 1 && Array.isArray(parsed.servers) ? parsed.servers : []
    } catch {
      return []
    }
  }

  private async saveServers(servers: SavedServer[]): Promise<void> {
    await mkdir(path.dirname(this.serversFile), { recursive: true })
    await writeFile(this.serversFile, JSON.stringify({ version: 1, servers }, null, 2), {
      mode: 0o600,
    })
  }

  private async getLocalKey(): Promise<Buffer> {
    await mkdir(path.dirname(this.keyFile), { recursive: true })
    // 实例锁保证单进程持有目录，32 字节密钥的首次创建不能在两个异步调用之间交错。
    if (existsSync(this.keyFile)) return Buffer.from(readFileSync(this.keyFile, 'utf8'), 'base64')
    const key = randomBytes(32)
    writeFileSync(this.keyFile, key.toString('base64'), { mode: 0o600, flag: 'wx', flush: true })
    return key
  }

  private async encryptLocal(value: string): Promise<string> {
    return this.encrypt(Buffer.from(value), await this.getLocalKey()).toString('base64')
  }

  private async decryptLocal(value: string): Promise<string> {
    return this.decrypt(Buffer.from(value, 'base64'), await this.getLocalKey()).toString('utf8')
  }

  private encrypt(value: Buffer, key: Buffer): Buffer {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    const encrypted = Buffer.concat([cipher.update(value), cipher.final()])
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted])
  }

  private decrypt(value: Buffer, key: Buffer): Buffer {
    if (value.length < 28) throw new Error('SYNC_CIPHERTEXT_INVALID')
    const decipher = createDecipheriv('aes-256-gcm', key, value.subarray(0, 12))
    decipher.setAuthTag(value.subarray(12, 28))
    return Buffer.concat([decipher.update(value.subarray(28)), decipher.final()])
  }

  /** 数据库打开前应用暂存包，保留当前机器身份并生成完整回滚目录。 */
  static async applyPending(dataDir: string): Promise<boolean> {
    const currentRoot = path.join(dataDir, BACKUP_STATE, 'sync')
    const legacyRoot = path.join(path.dirname(dataDir), '.infos-sync')
    const candidates = syncRestoreDirectories(dataDir)
    for (const directory of candidates) {
      if (existsSync(path.join(directory, 'quarantine.json'))) {
        await quarantineRestore(dataDir, directory)
        return false
      }
    }
    if (!existsSync(path.join(currentRoot, 'pending.json')))
      await rm(path.join(currentRoot, 'pending.bundle'), { force: true })
    const syncRoot = candidates.find(directory =>
      ['pending.json', 'rollback.json'].some(name => existsSync(path.join(directory, name))))
    if (!syncRoot) return false
    const receiptFile = path.join(dataDir, BACKUP_STATE, 'install-receipt.json')
    const receipt = existsSync(receiptFile) ? JSON.parse(await readFile(receiptFile, 'utf8')) : undefined
    const reject = async (marker: 'rollback.json' | 'pending.json', reason: string, snapshotId?: string) => {
      await quarantineRestore(dataDir, syncRoot, { marker, reason, snapshotId })
      return false
    }
    // 只处理尚未进入换树事务的准备错误。安装一旦开始，回滚目录由安装日志和回执接管。
    const prepare = async (incoming: string, before: string, source?: string, snapshotId?: string) => {
      try {
        if (source) await cp(source, incoming, { recursive: true, dereference: false })
        const database = path.join(incoming, 'infos.db')
        try {
          if (!(await stat(database)).isFile()) throw new Error('BACKUP_DATABASE_INVALID')
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('BACKUP_DATABASE_MISSING')
          throw error
        }
        await snapshotOfflineTree(dataDir, before)
        await BackupService.createRecoveryPoint(dataDir, before)
        prepareRestoredDatabase(database, path.join(before, 'infos.db'))
        return true
      } catch (error) {
        await rm(incoming, { recursive: true, force: true })
        await rm(before, { recursive: true, force: true })
        // 磁盘、占用和其他未分类故障保留原计划，只有确定不能应用的数据错误才隔离。
        const code = (error as NodeJS.ErrnoException).code ?? ''
        if (/^SQLITE_(?:NOTADB|CORRUPT|FORMAT|CONSTRAINT|ERROR)(?:_|$)/.test(code) ||
            (error instanceof Error && /^BACKUP_(?:DATABASE_INVALID|DATABASE_MISSING|PATH_INVALID|SIZE_INVALID)$/.test(error.message)))
          return reject(source ? 'rollback.json' : 'pending.json', 'SYNC_PREPARATION_INVALID', snapshotId)
        throw error
      }
    }
    const rollbackInfo = path.join(syncRoot, 'rollback.json')
    if (existsSync(rollbackInfo)) {
      const content = await readFile(rollbackInfo, 'utf8')
      let rollback: { backupPath?: string; ticket?: string; requestedAt?: string }
      try { rollback = JSON.parse(content) } catch { return reject('rollback.json', 'SYNC_MARKER_INVALID') }
      if (typeof rollback?.backupPath !== 'string') return reject('rollback.json', 'SYNC_MARKER_INVALID')
      const operation = `rollback:${rollback.ticket ?? rollback.requestedAt ?? rollback.backupPath}`
      const finishRollback = async (beforeName: string) => {
        if (!/^before-rollback-[a-f0-9-]{36}$/i.test(beforeName)) throw new Error('SYNC_BACKUP_INVALID')
        await rm(path.join(currentRoot, beforeName), { recursive: true, force: true })
        await rm(rollbackInfo, { force: true })
        await rm(receiptFile, { force: true })
        return true
      }
      if (receipt?.syncOperation === operation) return finishRollback(receipt.beforeName)
      const backupPath = rollback.backupPath ? path.resolve(rollback.backupPath) : ''
      const relative = backupPath ? path.relative(path.resolve(syncRoot), backupPath) : '..'
      const legacyRelative = backupPath ? path.relative(path.resolve(legacyRoot), backupPath) : '..'
      if (
        !backupPath ||
        ((relative.startsWith('..') || path.isAbsolute(relative)) &&
          (legacyRelative.startsWith('..') || path.isAbsolute(legacyRelative))) ||
        !existsSync(backupPath)
      ) {
        return reject('rollback.json', 'SYNC_BACKUP_INVALID')
      }
      const incoming = path.join(dataDir, BACKUP_STATE, 'sync', `rollback-${randomUUID()}`)
      const before = path.join(dataDir, BACKUP_STATE, 'sync', `before-rollback-${randomUUID()}`)
      if (!(await prepare(incoming, before, backupPath))) return false
      const beforeName = path.basename(before)
      await installBackupTree(dataDir, incoming, { syncOperation: operation, beforeName })
      return finishRollback(beforeName)
    }
    const pendingBundle = path.join(syncRoot, 'pending.bundle')
    const pendingInfo = path.join(syncRoot, 'pending.json')
    const content = await readFile(pendingInfo, 'utf8')
    let pending: {
      ticket?: string; snapshotId: string; sourceServerId: string
    }
    try { pending = JSON.parse(content) } catch { return reject('pending.json', 'SYNC_MARKER_INVALID') }
    if (typeof pending?.snapshotId !== 'string' || !/^[a-f0-9-]{36}$/i.test(pending.snapshotId) ||
        typeof pending.sourceServerId !== 'string' || !pending.sourceServerId)
      return reject('pending.json', 'SYNC_MARKER_INVALID')
    const operation = `snapshot:${pending.ticket ?? pending.snapshotId}`
    const finishSync = async (result: FullSyncManifest & { backupPath: string }) => {
      await atomicBackupJson(path.join(dataDir, 'distributed', 'last-sync.json'), result)
      await rm(path.join(currentRoot, 'failed.json'), { force: true })
      await rm(pendingInfo, { force: true })
      await rm(pendingBundle, { force: true })
      await rm(receiptFile, { force: true })
      return true
    }
    // 数据已安装但末尾清理被中断时，继续登记原始回滚点，避免再次覆盖业务数据。
    if (receipt?.syncOperation === operation) return finishSync(receipt.lastSync)
    if (!existsSync(pendingBundle)) return reject('pending.json', 'SYNC_BUNDLE_MISSING', pending.snapshotId)
    const keyFile = path.join(dataDir, 'distributed', 'server-credentials.key')
    if (!existsSync(keyFile)) return reject('pending.json', 'SYNC_LOCAL_KEY_MISSING', pending.snapshotId)
    const key = Buffer.from(await readFile(keyFile, 'utf8'), 'base64')
    const encrypted = await readFile(pendingBundle)
    let bundle: Buffer
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, encrypted.subarray(0, 12))
      decipher.setAuthTag(encrypted.subarray(12, 28))
      bundle = Buffer.concat([decipher.update(encrypted.subarray(28)), decipher.final()])
    } catch {
      return reject('pending.json', 'SYNC_BUNDLE_AUTH_INVALID', pending.snapshotId)
    }
    const incoming = path.join(currentRoot, `incoming-${randomUUID()}`)
    const backup = path.join(currentRoot, `backup-${randomUUID()}`)
    let manifest: FullSyncManifest
    await mkdir(incoming, { recursive: true, mode: 0o700 })
    try {
      manifest = await DistributedSyncService.readBundle(bundle, pending.sourceServerId, incoming)
      if (manifest.snapshotId !== pending.snapshotId) throw new Error('SYNC_SNAPSHOT_ID_MISMATCH')
    } catch (error) {
      await rm(incoming, { recursive: true, force: true })
      const code = (error as NodeJS.ErrnoException).code
      // 存储设备故障应保留原计划等待重试；正文、摘要或身份错误则隔离原包。
      if (code && !code.startsWith('Z_') && !['ENOTDIR', 'EEXIST'].includes(code)) throw error
      const message = error instanceof Error ? error.message.split(':')[0] : undefined
      return reject('pending.json', message?.startsWith('SYNC_') ? message : 'SYNC_BUNDLE_INVALID', pending.snapshotId)
    }
    // 本机文件与资源版本目录由 installBackupTree 在切换边界统一保留。
    if (!(await prepare(incoming, backup, undefined, pending.snapshotId))) return false
    const lastSync = { ...manifest, backupPath: backup }
    await installBackupTree(dataDir, incoming, { syncOperation: operation, lastSync })
    return finishSync(lastSync)
  }
}
