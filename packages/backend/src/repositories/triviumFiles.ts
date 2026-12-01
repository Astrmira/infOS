import path from 'node:path'
import { createHash } from 'node:crypto'
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'

export const TRIVIUM_VERSION = '0.9.4'
export const TRIVIUM_FORMAT = 15
export const TRIVIUM_BACKUP_DIRECTORY = '.store-upgrades'
const backupVersion = /^\d+\.\d+\.\d+(?:-[\da-z.-]+)?$/i

const suffixes = new Set([
  '',
  '.vec',
  '.wal',
  '.lock',
  '.flush_ok',
  '.quiver',
  '.quiver.meta',
  '.text',
  '.text.meta',
  '.pidx',
  '.gidx',
  '.manifest.json',
  '.dimension',
  '.publish',
  '.publish.0',
  '.publish.1',
  '.publish.2',
  '.publish.3',
  '.publish.4',
  '.publish.5',
  '.publish.6',
  '.publish.7',
  '.publish.8',
  '.publish.9',
  '.idx',
  '.qssd',
  '.pelorus',
  '.pelorus.meta',
  '.migration',
])

/** 只识别指定数据库的文件组，不把同目录其他数据库或用户文档算作旁路文件。 */
export function isTriviumFile(fileName: string, baseName: string): boolean {
  if (!fileName.startsWith(baseName)) return false
  const suffix = fileName.slice(baseName.length)
  return (
    suffixes.has(suffix) ||
    /^\.qssd-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp(?:\.lease)?$/i.test(suffix) ||
    /^\.pld\.\d+$/.test(suffix) ||
    (suffix.endsWith('.tmp') &&
      (suffixes.has(suffix.slice(0, -4)) || /^\.pld\.\d+\.tmp$/.test(suffix)))
  )
}

export function triviumFiles(databasePath: string): string[] {
  const directory = path.dirname(databasePath)
  let names: string[]
  try {
    names = readdirSync(directory)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  return names
    .filter((name) => isTriviumFile(name, path.basename(databasePath)))
    .map((name) => {
      const file = path.join(directory, name)
      const info = lstatSync(file)
      if (!info.isFile() || info.isSymbolicLink())
        throw new Error(`数据库文件组含有非常规文件：${file}`)
      return file
    })
    .sort()
}

export function managedRelative(dataRoot: string, target: string): string {
  const relative = path.relative(path.resolve(dataRoot), path.resolve(target))
  if (
    !relative ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  )
    throw new Error('数据库文件必须位于受管数据目录内')
  return relative
}

/** 检查完整祖先链，避免目录联接把备份写入或删除引向数据目录外。 */
export function assertManagedFilePath(dataRoot: string, target: string): void {
  const relative = managedRelative(dataRoot, target)
  let current = path.resolve(dataRoot)
  for (const component of ['', ...relative.split(path.sep)]) {
    current = path.join(current, component)
    if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error(`数据库受管路径不能包含符号链接或目录联接：${current}`)
  }
}

export function upgradeBackupPath(
  dataRoot: string,
  databasePath: string,
  version = TRIVIUM_VERSION,
): string {
  if (typeof version !== 'string' || !backupVersion.test(version))
    throw new Error('TRIVIUM_MIGRATION_INVALID_VERSION')
  return path.join(
    dataRoot,
    TRIVIUM_BACKUP_DIRECTORY,
    version,
    managedRelative(dataRoot, databasePath),
  )
}

/** 升级后仍发现历代受管备份，避免永久遗忘或维度重建遗漏旧版本正文。 */
export function upgradeBackupRoots(dataRoot: string): string[] {
  const root = path.join(dataRoot, TRIVIUM_BACKUP_DIRECTORY)
  assertManagedFilePath(dataRoot, root)
  if (!existsSync(root)) return []
  return readdirSync(root, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() &&
        !entry.isSymbolicLink() &&
        backupVersion.test(entry.name),
    )
    .map((entry) => path.join(root, entry.name))
    .sort()
}

/** 切换记录只属于创建该备份的本机，外部快照不能指定本机发布意图。 */
export function isTriviumUpgradePath(relative: string): boolean {
  return /^(?:\.store-upgrades(?:\/|$)|(?:agent_[\w-]+\/(?:memory|social)|knowledge\/(?:facts|knowledge))\.tdb\.infos-upgrade-v\d+(?:[./]|$))/i.test(relative)
}

export function managedStoreBase(relativePath: string): string | null {
  const normalized = relativePath.replaceAll('\\', '/')
  const base =
    /^(agent_[\w-]+\/(?:memory|social|main|diary)\.tdb|knowledge\/(?:facts|knowledge)\.tdb)/.exec(
      normalized,
    )?.[1]
  return base && isTriviumFile(normalized, base) ? base : null
}

/** 有界读取文件摘要；大库备份不把全部向量和正文再次加载进 JavaScript 堆。 */
export function digest(file: string): { size: number; sha256: string } {
  const fd = openSync(file, 'r')
  const hash = createHash('sha256')
  const buffer = Buffer.allocUnsafe(1024 * 1024)
  let size = 0
  try {
    for (;;) {
      const count = readSync(fd, buffer, 0, buffer.length, null)
      if (!count) break
      size += count
      hash.update(buffer.subarray(0, count))
    }
  } finally {
    closeSync(fd)
  }
  return { size, sha256: hash.digest('hex') }
}

export function databaseFormat(databasePath: string): number | null {
  if (!existsSync(databasePath)) return null
  const header = Buffer.alloc(6)
  const fd = openSync(databasePath, 'r')
  try {
    if (
      readSync(fd, header, 0, header.length, 0) !== header.length ||
      header.toString('ascii', 0, 4) !== 'TVDB'
    )
      throw new Error(`数据库文件头无效：${databasePath}`)
    return header.readUInt16LE(4)
  } finally {
    closeSync(fd)
  }
}

/** POSIX 上同步目录项；Windows 的目录句柄不能通过 Node 的 fsync 打开。 */
export function syncDirectory(directory: string): void {
  if (process.platform === 'win32') return
  const fd = openSync(directory, 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

/** 启动租约内保存源文件组，包括上游恢复旧检查点时可能需要的临时制品。 */
export function backupLegacyStore(dataRoot: string, databasePath: string, format: number): string {
  const sourceFiles = triviumFiles(databasePath)
  const inventory = sourceFiles.map((file) => ({ name: path.basename(file), ...digest(file) }))
  const fingerprint = createHash('sha256').update(JSON.stringify(inventory)).digest('hex')
  const destination = path.join(upgradeBackupPath(dataRoot, databasePath), fingerprint)
  assertManagedFilePath(dataRoot, destination)
  if (existsSync(destination)) {
    assertManagedFilePath(dataRoot, path.join(destination, 'backup.json'))
    const manifest = JSON.parse(readFileSync(path.join(destination, 'backup.json'), 'utf8')) as {
      source: string
      format: number
      files: Array<{ name: string; size: number; sha256: string }>
    }
    if (
      manifest.source !== managedRelative(dataRoot, databasePath) ||
      manifest.format !== format ||
      manifest.files.length !== sourceFiles.length
    )
      throw new Error('已有升级备份与旧数据库不匹配')
    for (const file of sourceFiles) {
      const entry = manifest.files.find((item) => item.name === path.basename(file))
      const current = inventory.find((item) => item.name === path.basename(file))!
      const archivedFile = path.join(destination, path.basename(file))
      assertManagedFilePath(dataRoot, archivedFile)
      const saved = entry ? digest(archivedFile) : undefined
      if (
        !entry ||
        !saved ||
        entry.sha256 !== current.sha256 ||
        entry.size !== current.size ||
        saved.sha256 !== entry.sha256 ||
        saved.size !== entry.size
      )
        throw new Error('升级备份校验失败，已阻止打开可写旧库')
    }
    return destination
  }
  // 启动租约内，同一来源使用固定暂存目录；中断后只回收本库已知的复制制品。
  const staging = destination + '.copying'
  assertManagedFilePath(dataRoot, staging)
  if (existsSync(staging)) {
    const expected = new Set([...inventory.map(item => item.name), 'backup.json'])
    for (const entry of readdirSync(staging, { withFileTypes: true })) {
      if (!entry.isFile() || !expected.has(entry.name)) throw new Error('TRIVIUM_BACKUP_STAGING_CONFLICT')
      rmSync(path.join(staging, entry.name))
    }
  }
  mkdirSync(staging, { recursive: true, mode: 0o700 })
  try {
    const files = sourceFiles.map((file) => {
      const name = path.basename(file)
      const target = path.join(staging, name)
      copyFileSync(file, target)
      const fd = openSync(target, 'r+')
      try {
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      const copied = { name, ...digest(target) }
      const expected = inventory.find((item) => item.name === name)!
      if (copied.size !== expected.size || copied.sha256 !== expected.sha256)
        throw new Error(`数据库升级备份复制校验失败：${name}`)
      return copied
    })
    const fd = openSync(path.join(staging, 'backup.json'), 'wx', 0o600)
    try {
      writeFileSync(
        fd,
        JSON.stringify(
          {
            targetVersion: TRIVIUM_VERSION,
            source: managedRelative(dataRoot, databasePath),
            format,
            createdAt: new Date().toISOString(),
            files,
          },
          null,
          2,
        ),
      )
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    syncDirectory(staging)
    renameSync(staging, destination)
    for (let dir = path.resolve(destination, '..'); ; dir = path.dirname(dir)) {
      syncDirectory(dir)
      if (dir === path.resolve(dataRoot)) break
    }
    return destination
  } finally {
    if (existsSync(staging)) rmSync(staging, { recursive: true, force: true })
  }
}
