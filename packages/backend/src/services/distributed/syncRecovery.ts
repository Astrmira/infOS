import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { atomicBackupJson, BACKUP_STATE } from '../backup/backupStorage'

export interface FailedSyncRestore {
  snapshotId?: string
  reason: string
}

interface Quarantine extends FailedSyncRestore {
  id: string
  marker: 'pending.json' | 'rollback.json'
}

export async function readFailedRestore(dataDir: string): Promise<FailedSyncRestore | null> {
  const file = path.join(dataDir, BACKUP_STATE, 'sync', 'failed.json')
  if (!existsSync(file)) return null
  return JSON.parse(await readFile(file, 'utf8')) as FailedSyncRestore
}

/** 先记下隔离目标，再在原卷移动证据。中途停机可从同一份记录继续。 */
export async function quarantineRestore(
  dataDir: string,
  directory: string,
  failure?: FailedSyncRestore & { marker: Quarantine['marker'] },
): Promise<void> {
  const journal = path.join(directory, 'quarantine.json')
  const plan: Quarantine = failure
    ? { ...failure, id: randomUUID() }
    : JSON.parse(await readFile(journal, 'utf8'))
  if (!/^[a-f0-9-]{36}$/i.test(plan.id) || !['pending.json', 'rollback.json'].includes(plan.marker))
    throw new Error('SYNC_QUARANTINE_INVALID')
  if (failure) await atomicBackupJson(journal, plan)
  const destination = path.join(directory, 'quarantine', plan.id)
  await mkdir(destination, { recursive: true, mode: 0o700 })
  const files = plan.marker === 'pending.json' ? ['pending.bundle', plan.marker] : [plan.marker]
  for (const name of files) {
    const source = path.join(directory, name)
    if (existsSync(source)) await rename(source, path.join(destination, name))
  }
  const record = { snapshotId: plan.snapshotId, reason: plan.reason }
  await atomicBackupJson(path.join(destination, 'failure.json'), record)
  await atomicBackupJson(path.join(dataDir, BACKUP_STATE, 'sync', 'failed.json'), record)
  await atomicBackupJson(path.join(dataDir, BACKUP_STATE, 'last-import.json'), {
    status: 'failed', id: plan.snapshotId ?? plan.id, error: plan.reason,
  })
  await rm(journal)
}
