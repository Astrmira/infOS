import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { pictoriaManifest, type Run } from '@infos/pictoria'
import { PictoriaDelivery } from '../../../src/applications/pictoriaDelivery'
import { createDrizzleConnection, closeDrizzleConnection } from '../../../src/database/connection'
import { threads, threadMessages } from '../../../src/database/schema'
import { KernelOutboxRepository } from '../../../src/kernel/kernelOutboxRepository'
import { ApplicationCallRepository } from '../../../src/repositories/applicationCall.repo'
import { AttachmentRepository } from '../../../src/repositories/attachment.repo'
import { ThreadRepository } from '../../../src/repositories/thread.repo'
import { AttachmentService } from '../../../src/services/attachment/attachmentService'
import { ResourceService } from '../../../src/services/attachment/resourceService'
import { ExecutionSessionManager } from '../../../src/services/execution/executionSession'
import { ThreadService } from '../../../src/services/thread/threadService'
import { clearProductivityRuntime, setProductivityRuntime } from '../../../src/tools/productivityRuntimeHolder'

it('部分成功后恢复同一创作，保留两条消息各自的素材，重试不重复绑定', async () => {
  const root = await mkdtemp(join(tmpdir(), 'infos-pictoria-delivery-'))
  const db = createDrizzleConnection(':memory:')
  try {
    setProductivityRuntime({
      sessions: new ExecutionSessionManager(),
      workspace: { getWorkspaceRoot: () => root },
    } as never)
    const agentId = 'pero', threadId = 'creative', createdAt = '2026-12-01T00:00:00Z'
    db.insert(threads).values({ id: threadId, agentId, channel: 'desktop' }).run()
    const threadRepo = new ThreadRepository(db)
    const threadService = new ThreadService(threadRepo)
    const attachmentRepo = new AttachmentRepository(db)
    const attachments = new AttachmentService(attachmentRepo, threadRepo, root)
    const calls = new ApplicationCallRepository(db)
    const delivery = new PictoriaDelivery({
      db, threadService, attachmentRepo,
      resourceService: new ResourceService(attachments, threadService),
      kernelOutboxRepo: new KernelOutboxRepository(db),
      conversationProjection: {
        invalidate: () => {},
        getSnapshot: async () => ({ messages: [], surfaces: [] }),
      } as never,
      gatewayHub: { pushNotification: async () => {} } as never,
    }, calls, root, async (owner, id) => {
      const bytes = Buffer.from(id)
      return {
        bytes,
        info: {
          id, owner, name: id + '.txt', mimeType: 'text/plain', sizeBytes: bytes.length,
          sha256: createHash('sha256').update(bytes).digest('hex'), createdAt,
        },
      }
    }, () => undefined)
    const partial: Run = {
      id: 'run', owner: agentId, projectId: 'project', name: '并行创作',
      revision: 3, state: 'partial', createdAt, updatedAt: createdAt,
      inputs: {}, outputs: {}, outputSchema: {}, nodes: [],
      result: { first: { assetId: '甲' } },
    }
    const call = calls.create({
      id: 'call', agentId, threadId, appId: pictoriaManifest.id, runId: partial.id,
      state: partial.state, revision: partial.revision, requestJson: '{}', createdAt, updatedAt: createdAt,
    })
    await delivery.deliver(call, partial)
    const firstId = calls.get(call.id)!.messageId!
    const completed: Run = {
      ...partial, revision: 6, state: 'completed',
      result: { first: { assetId: '甲' }, second: { assetId: '乙' } },
    }
    calls.patch(call.id, {
      messageId: null, deliveryStatus: 'pending', revision: 4, state: 'queued',
    })
    const record = (run: Run) => calls.recordPendingRun(call.id, run.id, {
      state: run.state, revision: run.revision, resultJson: JSON.stringify(run), error: null,
    })
    expect(record(partial)).toBe(false)
    await delivery.deliver(call, partial)
    expect(record(completed)).toBe(true)
    const resumed = calls.get(call.id)!
    await delivery.deliver(resumed, completed)
    await delivery.deliver(resumed, completed)
    expect(record(completed)).toBe(false)
    const secondId = calls.get(call.id)!.messageId!
    expect(db.select().from(threadMessages).all()).toHaveLength(2)
    const history = await attachments.listForMessages([firstId, secondId])
    expect(history.get(firstId)?.map((item) => item.originalName)).toEqual(['甲.txt'])
    const names = history.get(secondId)?.map((item) => item.originalName)
    expect(names).toHaveLength(2)
    expect(names).toEqual(expect.arrayContaining(['甲.txt', '乙.txt']))
    expect((await attachments.readContent(history.get(firstId)![0]!.id)).bytes.toString()).toBe('甲')
  } finally {
    clearProductivityRuntime()
    closeDrizzleConnection(db)
    await rm(root, { recursive: true, force: true })
  }
})
