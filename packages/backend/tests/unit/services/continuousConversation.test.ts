import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { createDrizzleConnection, closeDrizzleConnection } from '../../../src/database'
import { backgroundTasks, conversationExecutions, conversationMessageSources } from '../../../src/database/schema'
import { ThreadRepository } from '../../../src/repositories/thread.repo'
import { ConversationQueueRepository } from '../../../src/repositories/conversationQueue.repo'
import { AttachmentRepository } from '../../../src/repositories/attachment.repo'
import { AttachmentService } from '../../../src/services/attachment/attachmentService'
import { MainConversationInbox } from '../../../src/services/conversation/mainConversationInbox'
import { ThreadService } from '../../../src/services/thread/threadService'
import { ConversationTurnService, type ConversationTurnDeps } from '../../../src/services/conversation/conversationTurnService'
import { ConversationQueueService } from '../../../src/services/conversation/conversationQueueService'
import { RuntimeStateService } from '../../../src/services/runtime/runtimeStateService'
import { createChatRouter } from '../../../src/routers/chat.router'
import { errorHandler } from '../../../src/middleware/errorHandler'
import type { CompiledRunParams } from '../../../src/services/agent/agentService'
import { conversationSourceKey } from '@infos/shared'
import { PetStateService } from '../../../src/services/agent/petStateService'
import { ConversationProjectionService } from '../../../src/projections/conversationProjectionService'
import { projectConversationExecutions } from '../../../src/services/context/workContext'

let db: ReturnType<typeof createDrizzleConnection>
let repo: ThreadRepository
let threads: ThreadService
let mainId: string

beforeEach(async () => {
  db = createDrizzleConnection(':memory:')
  repo = new ThreadRepository(db)
  threads = new ThreadService(repo)
  mainId = (await threads.getMainThread('pero')).id
})
afterEach(() => closeDrizzleConnection(db))

function createTurns(
  run: (params: CompiledRunParams) => Promise<string>,
  mainInbox?: MainConversationInbox,
  media?: Pick<ConversationTurnDeps, 'getThreadModelConfig' | 'attachmentService' | 'imageUnderstandingService'>,
) {
  return new ConversationTurnService({
    mainInbox,
    threadService: threads,
    attachmentService: { validateForBinding: async () => [], bindOutgoing: async () => {} } as never,
    imageUnderstandingService: {} as never,
    ...media,
    contextCompiler: {
      compile: async (_thread: string, _agent: string, options: {
        currentMessageId?: number
        excludeMessageIds?: number[]
        currentInput?: import('../../../src/services/pipeline/types').ChatMessage
      }) => {
        const history = (await threads.getConversationHistory(mainId, 16384, options.currentMessageId))
          .filter((message) => !options.excludeMessageIds?.includes(message.id))
        const messages = history.map((message) => ({ role: message.role, content: message.content,
          cacheControl: { kind: 'history' as const, historyMessageId: message.id, historyRevision: message.revision },
        })) as import('../../../src/services/pipeline/types').ChatMessage[]
        if (options.currentInput) messages.push(options.currentInput)
        return {
          messages,
          currentMessageIndex: messages.length - 1,
          manifest: { disabledTools: [] },
        }
      },
    } as never,
    agentService: { chatWithCompiledMessages: run } as never,
  })
}

function createEndpoint() {
  const runtime = new RuntimeStateService()
  const queue = new ConversationQueueService(new ConversationQueueRepository(db), runtime, threads,
    new AttachmentRepository(db), () => false)
  const projection = new ConversationProjectionService(threads,
    new AttachmentService(new AttachmentRepository(db), repo, 'TEMP'))
  const router = createChatRouter({
    runtimeStateService: runtime, threadService: threads, conversationQueue: queue,
    conversationProjection: projection, conversationTurnService: createTurns(async () => ''),
  } as never).onError(errorHandler)
  return { router, queue, projection }
}

describe('主线连续交流的持久合同', () => {
  it('非流式零发言正常结算并保留输入，后续派发不暂停', async () => {
    const { router, queue } = createEndpoint()
    await queue.enqueue('pending', { threadId: mainId, content: '下一轮继续' })
    const response = await router.request('http://test/', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ threadId: mainId, content: '先记在这里' }),
    })
    expect(await response.json()).toMatchObject({
      code: 'OK', data: { threadId: mainId, messageId: null, surface: null },
    })
    expect((await threads.getActiveMessages(mainId)).map((message) => message.content)).toEqual(['先记在这里'])
    expect(queue.snapshot(mainId)).toMatchObject({ active: false, paused: false, items: [{ id: 'pending', state: 'queued' }] })
  })

  it('重置后拒绝刚到达的旧代次输入，同一提交标识可用于当前代次', async () => {
    const { router, queue } = createEndpoint()
    await threads.resetMainThread(mainId)
    const send = (expectedGeneration: number) => router.request(`http://test/queue/${mainId}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientMessageId: '9a2d88ae-6ef0-4871-909e-70b728a92bfb',
        threadId: mainId, expectedGeneration, content: '接着说' }),
    })
    expect(await (await send(1)).json()).toMatchObject({ code: 'CONFLICT' })
    expect(queue.snapshot(mainId).items).toEqual([])
    expect(await (await send(2)).json()).toMatchObject({
      code: 'OK', data: { items: [{ input: { expectedGeneration: 2, content: '接着说' } }] },
    })
  })

  it('队列摘要只包含空闲或唯一执行项的版本，出现待发消息立即改用完整快照', async () => {
    const queue = new ConversationQueueRepository(db)
    const thread = (await threads.getThread(mainId))!
    expect(queue.syncState(mainId)).toMatchObject({
      thread: { id: mainId, generation: thread.generation, messageCount: 0 }, running: null,
    })
    queue.enqueue('a', { threadId: mainId, content: '仅通过正式快照读取的正文' })
    expect(queue.syncState(mainId)).toBeUndefined()
    queue.claim(mainId)
    expect(queue.syncState(mainId)?.running).toEqual({ id: 'a', revision: 2 })
    queue.enqueue('b', { threadId: mainId, content: '下一轮' })
    expect(queue.syncState(mainId)).toBeUndefined()
  })

  it('短首页携带同版结算身份，游标补页不能代替首页确认', async () => {
    const { projection } = createEndpoint()
    const first = await threads.appendUserMessage(mainId, '先前消息')
    const last = await threads.appendUserMessage(mainId, '最新消息')
    const page = await projection.getSnapshot(mainId)
    projection.recordQueueTerminal(page, 'request', 'terminal')
    const thread = (await threads.getThread(mainId))!
    const head = await projection.getOpeningPage(thread, { pageSize: 1 })
    expect(head.terminalOperationId).toBe('terminal')
    expect(head.projection).toMatchObject({
      beforeCursor: String(last.id), hasMoreBefore: true, messages: [{ content: '最新消息' }],
    })
    const older = await projection.getOpeningPage(thread, { beforeCursor: String(last.id), pageSize: 1 })
    expect(older.terminalOperationId).toBeUndefined()
    expect(older.projection.messages.map(message => message.messageId)).toEqual([String(first.id)])
  })

  it('编辑正文使队列历史版本、已缓存的首页和终态同步失效', async () => {
    const { router, projection } = createEndpoint()
    const version = async () => {
      const response = await router.request(`http://test/queue/${mainId}`)
      const { data } = await response.json() as { data: { historyVersion: string; terminalOperationId?: string } }
      return data
    }
    const user = await threads.appendUserMessage(mainId, '原文')
    const page = await projection.getSnapshot(mainId)
    projection.recordQueueTerminal(page, 'request', 'terminal')
    const before = await version()
    expect(before.terminalOperationId).toBe('terminal')
    const response = await router.request(`http://test/threads/${mainId}/projection?includeThread=1&pageSize=24`)
    expect(await response.json()).toMatchObject({ code: 'OK', data: {
      thread: { id: mainId, agentId: 'pero' }, threadId: mainId, principalId: 'pero',
      messages: [{ content: '原文', revision: 1 }], historyVersion: before.historyVersion,
      terminalOperationId: 'terminal',
    } })
    await threads.editMessage(user.id, '修改后的正文', mainId, user.revision)
    const after = await version()
    expect(after.terminalOperationId).toBeUndefined()
    expect(after.historyVersion).not.toBe(before.historyVersion)
    expect((await projection.getSnapshot(mainId)).messages).toMatchObject([{ content: '修改后的正文', revision: 2 }])
  })

  it('编辑后投影和重生成读取同一组有序附件，移除图片同时撤下旧转述', async () => {
    const { router } = createEndpoint()
    const attachments = new AttachmentRepository(db)
    for (const id of ['old', 'keep', 'replacement']) {
      await attachments.create({
        id, threadId: mainId, kind: 'image', originalName: id + '.png',
        mimeType: 'image/png', sizeBytes: 7, sha256: id, storageKey: id,
      })
    }
    const user = await threads.appendUserMessage(mainId, '旧图', undefined,
      JSON.stringify({ attachments: [{ id: 'old' }, { id: 'keep' }] }))
    await attachments.bind(['old', 'keep'], mainId, user.id)
    const transcript = await threads.appendSystemMessage({
      threadId: mainId, content: '旧图转述',
      metadataJson: JSON.stringify({ kind: 'image_transcription', source: 'attachment', attachmentIds: ['old', 'keep'] }),
    })
    const response = await router.request(`http://test/threads/${mainId}/messages/${user.id}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: '换图', expectedRevision: 1, attachmentIds: ['replacement', 'keep'] }),
    })
    expect(await response.json()).toMatchObject({ code: 'OK', data: {
      messages: [{ content: '换图', revision: 2, attachments: [{ id: 'replacement' }, { id: 'keep' }] }],
      deletedMessageIds: [String(transcript.id)],
    } })
    expect((await threads.getRegenerationSource(mainId, user.id, 2)).attachmentIds).toEqual(['replacement', 'keep'])
    expect(await attachments.findById('old')).toMatchObject({ status: 'deleted' })
    expect(await attachments.findById('replacement')).toMatchObject({ status: 'bound', messageId: user.id })
  })

  it('只改正文保留附件，显式空列表清空本次输入的绑定和重生成来源', async () => {
    const { router } = createEndpoint()
    const attachments = new AttachmentRepository(db)
    await attachments.create({ id: 'file', threadId: mainId, kind: 'file', originalName: '原件',
      mimeType: 'application/octet-stream', sizeBytes: 32, sha256: 'file', storageKey: 'file' })
    const user = await threads.appendUserMessage(mainId, '原文', undefined, '{"attachments":[{"id":"file"}]}')
    await attachments.bind(['file'], mainId, user.id)
    const edit = (body: { content: string; expectedRevision: number; attachmentIds?: string[] }) =>
      router.request(`http://test/threads/${mainId}/messages/${user.id}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      })
    const kept = await edit({ content: '修订正文', expectedRevision: 1 })
    expect(await kept.json()).toMatchObject({ code: 'OK', data: {
      messages: [{ content: '修订正文', revision: 2, attachments: [{ id: 'file' }] }],
    } })
    expect((await threads.getRegenerationSource(mainId, user.id, 2)).attachmentIds).toEqual(['file'])
    const cleared = await edit({ content: '去掉附件', expectedRevision: 2, attachmentIds: [] })
    expect(await cleared.json()).toMatchObject({ code: 'OK', data: {
      messages: [{ content: '去掉附件', revision: 3, attachments: [] }],
    } })
    expect((await threads.getRegenerationSource(mainId, user.id, 3)).attachmentIds).toEqual([])
    expect(await attachments.listByMessageIds([user.id])).toEqual([])
  })

  it('修订冲突或部分附件不能绑定时，不改变原消息，也不占用有效的新上传', async () => {
    const attachments = new AttachmentRepository(db)
    for (const id of ['old', 'new', 'used']) {
      await attachments.create({ id, threadId: mainId, kind: 'text', originalName: id + '.txt',
        mimeType: 'text/plain', sizeBytes: 10, sha256: id, storageKey: id })
    }
    const user = await threads.appendUserMessage(mainId, '原消息', undefined, '{"attachments":[{"id":"old"}]}')
    const other = await threads.appendUserMessage(mainId, '另一条消息')
    await attachments.bind(['old'], mainId, user.id)
    await attachments.bind(['used'], mainId, other.id)
    await expect(threads.editMessage(user.id, '修订冲突', mainId, 2, ['new']))
      .rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(threads.editMessage(user.id, '绑定冲突', mainId, 1, ['new', 'used']))
      .rejects.toMatchObject({ code: 'CONFLICT' })
    expect(await threads.getRegenerationSource(mainId, user.id, 1)).toMatchObject({
      message: { content: '原消息' }, attachmentIds: ['old'],
    })
    expect(await attachments.findById('old')).toMatchObject({ status: 'bound', messageId: user.id })
    expect(await attachments.findById('new')).toMatchObject({ status: 'uploaded', messageId: null })
    expect(await attachments.findById('used')).toMatchObject({ status: 'bound', messageId: other.id })
  })

  it('仅完成和等待的执行消费对应修订，已失效来源可随新版本再次接续', async () => {
    const done = await threads.appendUserMessage(mainId, '已处理')
    const waiting = await threads.appendUserMessage(mainId, '待回应')
    const failed = await threads.appendUserMessage(mainId, '未处理')
    const source = (messageId: number, revision = 1) => ({ messageId, revision })
    const scope = { threadId: mainId, agentId: 'pero', generation: 1 }
    for (const [message, status] of [[done, 'completed'], [waiting, 'waiting'], [failed, 'failed']] as const) {
      repo.conversations.begin({ ...scope, id: status, sources: [source(message.id)] })
      repo.conversations.settle(status, status, {})
    }
    repo.conversations.begin({ ...scope, id: 'follow', sources: [] })
    expect(repo.conversations.consumeInputs('follow', [source(done.id), source(waiting.id), source(failed.id)]))
      .toEqual([source(failed.id)])
    await threads.editMessage(done.id, '修订后的输入', mainId, 1)
    expect(repo.conversations.consumeInputs('follow', [source(done.id, 2), source(waiting.id)]))
      .toEqual([source(failed.id), source(done.id, 2)])
  })

  it('续聊只提供本主线本代次的未结束交办', () => {
    const task = { agentId: 'pero', threadId: 'worker', targetThreadId: mainId, title: '整理清单',
      status: 'running', instruction: '整理资料', metadataJson: JSON.stringify({ originThreadId: mainId, targetThreadGeneration: 1 }) }
    db.insert(backgroundTasks).values([
      { ...task, id: 'current' }, { ...task, id: 'done', status: 'completed' },
      { ...task, id: 'other-role', agentId: 'nana' }, { ...task, id: 'side', targetThreadId: 'side' },
      { ...task, id: 'reset', metadataJson: JSON.stringify({ originThreadId: mainId, targetThreadGeneration: 2 }) },
    ]).run()
    expect(repo.conversations.outstandingTasks(mainId, 'pero', 1)).toEqual([
      { id: 'current', revision: 1, title: '整理清单', status: 'running' },
    ])
  })
  it('错过执行结算的补话另起执行，投影沿用原组，显式独立输入另开一组', async () => {
    const initial = await threads.appendUserMessage(mainId, '整理活动')
    const run = 'previous'
    repo.conversations.begin({ id: run, threadId: mainId, agentId: 'pero', generation: 1,
      sources: [{ messageId: initial.id, revision: 1 }] })
    repo.conversations.settle(run, 'completed', {})
    const turns = createTurns(async () => '好')
    const target = { threadId: mainId, agentId: 'pero' }
    await turns.executeTurn({ ...target, content: '加上周末', queueMessageId: 'late', supplementTo: run })
    await turns.executeTurn({ ...target, content: '另一件事', queueMessageId: 'separate' })
    const projection = new ConversationProjectionService(threads, { listForMessages: async () => new Map() } as never)
    const snapshot = await projection.getSnapshot(mainId)
    expect(snapshot.messages.filter((m) => m.timelineGroupId === run).map((m) => [m.role, m.content]))
      .toEqual([['user', '加上周末'], ['assistant', '好']])
    expect(snapshot.messages.find((m) => m.content === '另一件事')?.timelineGroupId).toBeUndefined()
  })
  it('一次执行接收补话和准确的任务交付来源，晚发的独立输入保持排队', async () => {
    const queue = new ConversationQueueRepository(db)
    const inbox = new MainConversationInbox(queue, repo, new AttachmentRepository(db), () => {})
    const input = { threadId: mainId, agentId: 'pero', expectedGeneration: 1 }
    const first = await repo.appendMessage({ threadId: mainId, role: 'system', content: '清单已完成',
      metadataJson: JSON.stringify({ kind: 'background_task_result', taskId: 't', deliveryId: 'v1:chat' }) })
    await repo.appendMessage({ threadId: mainId, role: 'system', content: '另一份结果',
      metadataJson: JSON.stringify({ kind: 'background_task_result', taskId: 't', deliveryId: 'v2:chat' }) })
    const turns = createTurns(async (params) => {
      await params.conversation!.publish({ id: 'receipt', content: '我来看看。' })
      queue.enqueue('extra', { ...input, content: '只看今天的' }, true)
      queue.enqueue('report', { ...input, content: '清单已完成',
        taskResultEvent: { taskId: 't', deliveryId: 'v1:resume' } }, true)
      queue.enqueue('later', { ...input, content: '明天的单独说', delivery: 'next_turn' }, true)
      expect((await params.readSupplements!()).map((message) => message.content)).toEqual(['只看今天的', '清单已完成'])
      expect(await params.readSupplements!()).toEqual([])
      await params.conversation!.publish({ id: 'answer', content: '今天的清单在这里。' })
      return ''
    }, inbox)
    await turns.executeTurn({ ...input, content: '整理一下', queueMessageId: 'opening' })
    expect(queue.get('extra')?.state).toBe('completed')
    expect(queue.get('report')?.state).toBe('completed')
    expect(queue.get('later')?.state).toBe('queued')
    const history = await threads.getConversationHistory(mainId, 8192)
    const users = history.filter((message) => message.role === 'user')
    expect(users.map((message) => message.content)).toEqual(['整理一下', '只看今天的'])
    const publications = repo.conversations.publications(`conversation:${mainId}:1:opening`)
    const sourcesOf = (id: number) => db.select().from(conversationMessageSources)
      .where(eq(conversationMessageSources.messageId, id)).all().map((row) => row.sourceMessageId)
    expect(sourcesOf(publications[0]!.id)).toEqual([users[0]!.id])
    expect(sourcesOf(publications[1]!.id).sort((a, b) => a - b)).toEqual([first.id, ...users.map((user) => user.id)])
    expect(repo.conversations.dependentPublications(users[1]!.id)).toEqual([publications[1]!.id])
  })
  it('独立失败执行的快照版本可序列化，消息总数来自正式消息', async () => {
    const input = await threads.appendUserMessage(mainId, '请继续处理')
    repo.conversations.begin({ id: 'failed-run', threadId: mainId, agentId: 'pero', generation: 1,
      sources: [{ messageId: input.id, revision: 1 }] })
    repo.conversations.settle('failed-run', 'failed', { failureMessage: 'MODEL_UNAVAILABLE' })
    const projection = new ConversationProjectionService(threads, { listForMessages: async () => new Map() } as never)
    const snapshot = await projection.getSnapshot(mainId)
    expect(snapshot.totalMessages).toBe(1)
    expect(snapshot.messages.map((message) => message.messageId)).toEqual([String(input.id), 'execution:failed-run'])
    expect(Number.isSafeInteger(snapshot.revision)).toBe(true)
    expect(JSON.parse(JSON.stringify(snapshot)).revision).toBe(snapshot.revision)
  })

  it('撤下独立失败记录可重试，仅影响本会话本代次的历史投影', async () => {
    const input = await threads.appendUserMessage(mainId, '继续')
    repo.conversations.begin({ id: 'retry', threadId: mainId, agentId: 'pero', generation: 1,
      sources: [{ messageId: input.id, revision: 1 }] })
    expect(repo.conversations.hideHistoryRecord(mainId, 1, 'retry')).toBe(false)
    repo.conversations.settle('retry', 'failed', { failureMessage: 'MODEL_UNAVAILABLE' })
    expect(repo.conversations.hideHistoryRecord('elsewhere', 1, 'retry')).toBe(false)
    expect(repo.conversations.hideHistoryRecord(mainId, 2, 'retry')).toBe(false)
    expect(repo.conversations.hideHistoryRecord(mainId, 1, 'retry')).toBe(true)
    expect(repo.conversations.hideHistoryRecord(mainId, 1, 'retry')).toBe(true)
    const projection = new ConversationProjectionService(threads, { listForMessages: async () => new Map() } as never)
    expect((await projection.getSnapshot(mainId)).messages.map(message => message.messageId)).toEqual([String(input.id)])
    expect(JSON.parse(repo.conversations.get('retry')!.metadataJson).failureMessage).toBe('MODEL_UNAVAILABLE')
  })

  it('删除前在途的快照不能重新填充删除后的首页缓存', async () => {
    const message = await threads.appendUserMessage(mainId, '准备撤回')
    let start!: () => void
    let resume!: () => void
    const started = new Promise<void>(resolve => { start = resolve })
    const blocked = new Promise<void>(resolve => { resume = resolve })
    let first = true
    const projection = new ConversationProjectionService(threads, {
      async listForMessages() {
        if (first) {
          first = false
          start()
          await blocked
        }
        return new Map()
      },
    } as never)
    const earlier = projection.getSnapshot(mainId)
    await started
    await threads.rewindMessage(mainId, message.id)
    projection.invalidate(mainId)
    const current = await projection.getSnapshot(mainId)
    projection.recordQueueTerminal(current, 'after', 'after-delete')
    resume()
    await earlier
    expect((await projection.getSnapshot(mainId)).messages).toEqual([])
    expect(projection.currentQueueTerminal((await threads.getThread(mainId))!)).toBe('after-delete')
  })

  it('会话数超过首页缓存容量时，常用会话保留终态，冷会话仍可从持久消息恢复', async () => {
    const projection = new ConversationProjectionService(threads, { listForMessages: async () => new Map() } as never)
    const cold = await threads.createThread({ agentId: 'pero', channel: 'desktop' })
    await threads.appendUserMessage(cold.id, '要保留的历史')
    const coldThread = (await threads.getThread(cold.id))!
    const main = (await threads.getThread(mainId))!
    projection.recordQueueTerminal(await projection.getSnapshot(cold.id), 'q1', 'op1')
    projection.recordQueueTerminal(await projection.getSnapshot(mainId), 'q2', 'op2')
    // 两个已有会话再加 31 个，超过目前 32 个首页的缓存容量。
    for (let index = 0; index < 31; index++) {
      const side = await threads.createThread({ agentId: 'pero', channel: 'desktop' })
      await projection.getSnapshot(side.id)
      await projection.getSnapshot(mainId)
    }
    expect(projection.currentQueueTerminal(main)).toBe('op2')
    expect(projection.currentQueueTerminal(coldThread)).toBeUndefined()
    expect((await projection.getSnapshot(cold.id)).messages.map(message => message.content)).toEqual(['要保留的历史'])
  })

  it('主线连续发表保持独立身份，结算解除待交付标记，逐条撤回后仅保留输入', async () => {
    const projection = new ConversationProjectionService(threads, { listForMessages: async () => new Map() } as never)
    const read = () => projection.getSnapshot(mainId, { pageSize: 20 })
    const input = await threads.appendUserMessage(mainId, '今天如何？')
    repo.conversations.begin({ id: 'today', threadId: mainId, agentId: 'pero', generation: 1,
      sources: [{ messageId: input.id, revision: 1 }] })
    const publication = { threadId: mainId, role: 'assistant' as const, executionId: 'today' }
    const a = await repo.appendMessage({ ...publication, publicationId: 'a', content: '天气很好' })
    const b = await repo.appendMessage({ ...publication, publicationId: 'b', content: '一起出去走走？' })
    const pending = await read()
    expect(pending.messages.map(message => [message.content, Boolean(message.executionPending)]))
      .toEqual([['今天如何？', false], ['天气很好', true], ['一起出去走走？', true]])
    repo.conversations.settle('today', 'completed', { contentBlocks: [
      { kind: 'narration', blockId: 'progress', sequence: 1, turn: 1, phase: 'progress', content: '中间过程' },
    ] })
    const done = await read()
    expect(done.messages.map(message => message.messageId)).toEqual([String(input.id), String(a.id), String(b.id)])
    expect(done.messages.some(message => message.executionPending)).toBe(false)
    expect(done.messages[2]?.contentBlocks.map(block => block.blockId)).toEqual(['progress'])
    const prior = await projection.getSnapshot(mainId, { beforeCursor: String(b.id), pageSize: 1 })
    expect(prior.messages.map(message => [message.content, message.contentBlocks])).toEqual([['天气很好', []]])
    await threads.rewindMessage(mainId, a.id)
    expect((await read()).messages.map(message => message.messageId)).toEqual([String(input.id), String(b.id)])
    await threads.rewindMessage(mainId, b.id)
    expect((await read()).messages.map(message => message.messageId)).toEqual([String(input.id)])
  })

  it('没有正式发言的执行保留完整工具协议组供后续工作接续', async () => {
    const input = await threads.appendUserMessage(mainId, '读取配置后先保存进展')
    const history = await threads.getActiveMessages(mainId)
    const messages = projectConversationExecutions([
      { role: 'user', content: input.content, cacheControl: { kind: 'history', historyMessageId: input.id, historyRevision: 1 } },
    ], history, [{
      id: 'silent-run', status: 'completed', inputSourcesJson: JSON.stringify([{ messageId: input.id, revision: 1 }]),
      metadataJson: JSON.stringify({
        historyRevisions: [[input.id, 1]], executionMessages: [
          { role: 'assistant', content: '', toolCalls: [{ id: 'read', type: 'function', function: { name: 'read_file', arguments: '{"path":"config.json"}' } }] },
          { role: 'tool', content: '{"enabled":true}', toolCallId: 'read' },
        ],
      }),
    }], 16384)
    expect(messages.map((message) => [message.role, message.content]))
      .toEqual([['user', '读取配置后先保存进展'], ['assistant', ''], ['tool', '{"enabled":true}']])
    expect(messages[1]?.toolCalls?.[0]?.id).toBe('read')
    expect(messages[2]?.toolCallId).toBe('read')
  })

  it('旧执行的过程元数据不完整时仍可读取原始用户消息和正式答复', async () => {
    const input = await threads.appendUserMessage(mainId, '还在吗？')
    repo.conversations.begin({ id: 'old-run', threadId: mainId, agentId: 'pero', generation: 1,
      sources: [{ messageId: input.id, revision: 1 }] })
    await repo.appendMessage({ threadId: mainId, role: 'assistant', executionId: 'old-run', content: '在呢。' })
    repo.conversations.settle('old-run', 'completed', {})
    db.update(conversationExecutions).set({ metadataJson: '{' }).where(eq(conversationExecutions.id, 'old-run')).run()
    const projection = new ConversationProjectionService(threads, { listForMessages: async () => new Map() } as never)
    expect((await projection.getSnapshot(mainId)).messages.map(message => [message.content, message.contentBlocks]))
      .toEqual([['还在吗？', []], ['在呢。', []]])
  })

  it('重新生成在发表前失败时保留原回复', async () => {
    const original = await createTurns(async () => '原回复').executeTurn({ threadId: mainId, content: '你好' })
    const source = original.assistantMessage!
    await expect(createTurns(async () => { throw new Error('MODEL_UNAVAILABLE') }).executeTurn({
      threadId: mainId, content: '重新生成', regeneration: { messageId: source.id, revision: source.revision },
    })).rejects.toThrow('MODEL_UNAVAILABLE')
    expect((await threads.getActiveMessages(mainId)).map((message) => message.content)).toEqual(['你好', '原回复'])
  })

  it('重新生成带图输入时按当前纯文本模型使用转述，转述失败保留原回复', async () => {
    const image = { id: 'photo', threadId: mainId, kind: 'image', mimeType: 'image/png', originalName: '照片.png' }
    const user = await threads.appendUserMessage(mainId, '图里有什么？', undefined, JSON.stringify({ attachments: [image] }))
    const original = await createTurns(async () => '原回复').executeTurn({
      threadId: mainId, content: '根据照片回答', inputPersistence: 'ephemeral', sourceMessageIds: [user.id],
    })
    const target = original.assistantMessage!
    const input = { threadId: mainId, content: '重新生成', regeneration: { messageId: target.id, revision: 1 } }
    const turns = (summary?: string) => createTurns(async () => '有一只猫。', undefined, {
      getThreadModelConfig: async () => ({ provider: 'openai', modelId: 'text', apiKey: '', enableVision: false }),
      attachmentService: {
        getActive: async () => ({ ...image, messageId: user.id }), toDto: () => image,
        readContent: async () => ({ bytes: Buffer.from('photo') }), bindOutgoing: async () => {},
      } as never,
      imageUnderstandingService: {
        transcribe: async () => summary ? { summary, modelId: 'vision' } : null,
      } as never,
    })
    await expect(turns().executeTurn(input)).rejects.toMatchObject({ code: 'CONFIG_ERROR' })
    expect(repo.getMessage(target.id)).toMatchObject({ status: 'active', content: '原回复' })
    const result = await turns('照片中有一只白猫。').executeTurn(input)
    const content = result.messages.at(-1)!.content
    expect(content).toContainEqual(expect.objectContaining({ type: 'text', text: expect.stringContaining('照片中有一只白猫。') }))
    expect(content).not.toContainEqual(expect.objectContaining({ type: 'image_url' }))
    expect(result.assistantMessage?.content).toBe('有一只猫。')
  })

  it('角色主动发言可以独立重新生成，聊天历史保留真实发言者', async () => {
    const original = await createTurns(async ({ conversation }) => {
      await conversation!.publish({ id: 'hello', content: '今天过得怎么样？' })
      return ''
    }).executeTurn({ threadId: mainId, content: '主动问候事件', inputPersistence: 'ephemeral', proactive: true })
    const message = original.assistantMessage!
    const regenerated = await createTurns(async () => '要不要一起聊聊今天的事？').executeTurn({
      threadId: mainId, content: '重新生成', regeneration: { messageId: message.id, revision: message.revision },
    })
    expect((await threads.getActiveMessages(mainId)).map((item) => [item.role, item.content]))
      .toEqual([['assistant', '要不要一起聊聊今天的事？']])
    expect(regenerated.inputSources).toEqual([])
    expect(JSON.parse(repo.conversations.get(regenerated.pairId)!.metadataJson).regeneration)
      .toMatchObject({ messageId: message.id, revision: 1, content: '今天过得怎么样？' })
  })

  it('从用户输入重新生成时保留输入及其他交流记录', async () => {
    await createTurns(async () => '第一条回复').executeTurn({ threadId: mainId, content: '第一个话题' })
    const source = (await threads.getActiveMessages(mainId))[0]!
    await createTurns(async () => '第二条回复').executeTurn({ threadId: mainId, content: '第二个话题' })
    await createTurns(async () => '重新整理的第一条回复').executeTurn({ threadId: mainId, content: '重新生成',
      regeneration: { messageId: source.id, revision: source.revision } })
    expect((await threads.getActiveMessages(mainId)).map((message) => message.content))
      .toEqual(['第一个话题', '第二个话题', '第二条回复', '重新整理的第一条回复'])
  })

  it('工具发言标识与自动最终答复使用各自的发布身份', async () => {
    const result = await createTurns(async ({ conversation }) => {
      await conversation!.publish({ id: 'final', content: '我先确认一下安排。' })
      return '安排已经整理好了。'
    }).executeTurn({ threadId: mainId, content: '帮我整理安排' })
    expect((await threads.getActiveMessages(mainId)).filter((message) => message.role === 'assistant')
      .map((message) => message.content)).toEqual(['我先确认一下安排。', '安排已经整理好了。'])
    expect(result.assistantMessage?.content).toBe('安排已经整理好了。')
  })

  it('一次执行发表两个问题后释放等待，一条用户输入回应两个事项', async () => {
    const first = createTurns(async ({ conversation }) => {
      const firstQuestion = await conversation!.publish({ id: 'place', content: '想去哪里？' })
      const secondQuestion = await conversation!.publish({ id: 'time', content: '几点出发？' })
      await conversation!.wait([
        { id: 'place', question: '目的地', continuation: '确定目的地后安排行程', messageIds: [firstQuestion.messageId] },
        { id: 'time', question: '出发时间', continuation: '结合时间检查行程', messageIds: [secondQuestion.messageId] },
      ])
      return ''
    })
    const result = await first.executeTurn({ threadId: mainId, content: '一起安排明天吧' })
    expect(result.reply).toBe('想去哪里？\n\n几点出发？')
    expect(result.assistantMessage?.content).toBe('几点出发？')
    const pending = repo.conversations.open(mainId, 1)
    expect(pending.map((item) => item.question)).toEqual(['目的地', '出发时间'])
    expect(repo.conversations.list(mainId, 1).map((run) => run.status)).toEqual(['waiting'])
    const resumed = createTurns(async ({ conversation }) => {
      await conversation!.publish({ id: 'answer', content: '明天九点去公园。', respondsTo: pending.map((item) => item.id) })
      return ''
    })
    await resumed.executeTurn({ threadId: mainId, content: '去公园，九点出发' })
    const messages = await threads.getActiveMessages(mainId)
    expect(messages.map((message) => [message.role, message.content, message.pairId])).toEqual([
      ['user', '一起安排明天吧', null], ['assistant', '想去哪里？', null],
      ['assistant', '几点出发？', null], ['user', '去公园，九点出发', null],
      ['assistant', '明天九点去公园。', null],
    ])
    expect(repo.conversations.open(mainId, 1)).toEqual([])
    const links = db.select().from(conversationMessageSources)
      .where(eq(conversationMessageSources.messageId, messages[4]!.id)).all()
    expect(links.map((link) => link.sourceMessageId).sort((a, b) => a - b))
      .toEqual([messages[1]!.id, messages[2]!.id, messages[3]!.id])
  })

  it('零条发言也能结束执行，并保留独立用户来源', async () => {
    const result = await createTurns(async () => '').executeTurn({ threadId: mainId, content: '先记在这里' })
    expect(result.assistantMessage).toBeUndefined()
    expect((await threads.getActiveMessages(mainId)).map((message) => message.content)).toEqual(['先记在这里'])
    expect(repo.conversations.list(mainId, 1)[0]?.status).toBe('completed')
  })

  it('发表后的执行失败保留正式消息及独立失败记录', async () => {
    const turns = createTurns(async ({ conversation }) => {
      await conversation!.publish({ id: 'notice', content: '已经收到你的安排。' })
      throw new Error('MODEL_CONNECTION_LOST')
    })
    await expect(turns.executeTurn({ threadId: mainId, content: '开始安排' })).rejects.toThrow('MODEL_CONNECTION_LOST')
    const messages = await threads.getActiveMessages(mainId)
    expect(messages.map((message) => message.content)).toEqual(['开始安排', '已经收到你的安排。'])
    expect(repo.conversations.list(mainId, 1)[0]).toMatchObject({ status: 'failed' })
  })

  it('重试同一发布只产生一条消息，冲突正文不会覆盖已发表内容', async () => {
    const user = await threads.appendUserMessage(mainId, '你好')
    repo.conversations.begin({ id: 'run', threadId: mainId, agentId: 'pero', generation: 1,
      sources: [{ messageId: user.id, revision: 1 }] })
    const input = { threadId: mainId, role: 'assistant' as const, content: '你好呀', executionId: 'run', publicationId: 'hello' }
    const first = await repo.appendMessage(input)
    expect((await repo.appendMessage(input)).id).toBe(first.id)
    await expect(repo.appendMessage({ ...input, content: '其他正文' })).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(await repo.countActiveMessages(mainId)).toBe(2)
  })

  it('批量等待遇到无效来源时整批回滚', async () => {
    repo.conversations.begin({ id: 'run', threadId: mainId, agentId: 'pero', generation: 1, sources: [] })
    const question = await repo.appendMessage({ threadId: mainId, role: 'assistant', content: '几点？', executionId: 'run' })
    expect(() => repo.conversations.waitMany('run', [
      { id: 'valid', question: '时间', continuation: '等待时间', messageIds: [question.id] },
      { id: 'invalid', question: '地点', continuation: '等待地点', messageIds: [999999] },
    ])).toThrow()
    expect(repo.conversations.open(mainId, 1)).toEqual([])
  })

  it('重启保留待回应事项，并将正在运行的执行收口为中断', async () => {
    repo.conversations.begin({ id: 'waiting', threadId: mainId, agentId: 'pero', generation: 1, sources: [] })
    const question = await repo.appendMessage({ threadId: mainId, role: 'assistant', content: '想聊什么？', executionId: 'waiting' })
    repo.conversations.waitMany('waiting', [{ id: 'topic', question: '话题', continuation: '接续用户话题', messageIds: [question.id] }])
    repo.conversations.settle('waiting', 'completed', {})
    repo.conversations.begin({ id: 'unfinished', threadId: mainId, agentId: 'pero', generation: 1, sources: [] })
    const restored = new ThreadRepository(db)
    restored.conversations.recover()
    expect(restored.conversations.open(mainId, 1).map((item) => item.question)).toEqual(['话题'])
    expect(restored.conversations.get('unfinished')?.status).toBe('interrupted')
  })

  it('用户单独发言可以炼化，编辑后使用新的来源修订', async () => {
    const user = await threads.appendUserMessage(mainId, '喜欢蓝色')
    const first = await repo.queryMemoryMessagesThrough(mainId, user.id)
    expect(first.map((message) => message.pairId)).toEqual([`message:${user.id}@1`])
    await threads.editMessage(user.id, '喜欢紫色', mainId, 1)
    expect(await repo.findMessagesByPairIds(mainId, [conversationSourceKey(user)])).toEqual([])
    const revised = await repo.queryMemoryMessagesThrough(mainId, user.id)
    expect(revised.map((message) => [message.content, message.pairId])).toEqual([['喜欢紫色', `message:${user.id}@2`]])
  })

  it('撤回输入撤销关联执行的状态贡献，保留后续有效状态', async () => {
    const states = new PetStateService(db)
    threads.setCharacterStateLifecycle(states)
    const first = await threads.appendUserMessage(mainId, '今天先休息')
    repo.conversations.begin({ id: 'state-a', threadId: mainId, agentId: 'pero', generation: 1,
      sources: [{ messageId: first.id, revision: 1 }] })
    await states.update('pero', { mood: '放松' }, { threadId: mainId, pairId: 'state-a', generation: 1 })
    repo.conversations.settle('state-a', 'completed', {})
    const second = await threads.appendUserMessage(mainId, '一起做点有趣的事')
    repo.conversations.begin({ id: 'state-b', threadId: mainId, agentId: 'pero', generation: 1,
      sources: [{ messageId: second.id, revision: 1 }] })
    await states.update('pero', { mood: '期待' }, { threadId: mainId, pairId: 'state-b', generation: 1 })
    repo.conversations.settle('state-b', 'completed', {})
    await threads.deleteMessage(first.id)
    expect((await states.get('pero', mainId))?.mood).toBe('期待')
    expect(repo.conversations.get('state-a')?.status).toBe('revoked')
    expect(repo.conversations.get('state-b')?.status).toBe('completed')
  })

  it('撤回一条问题保留另一条独立发言，重置使旧发布失效', async () => {
    await createTurns(async ({ conversation }) => {
      const first = await conversation!.publish({ id: 'a', content: '喝什么？' })
      const second = await conversation!.publish({ id: 'b', content: '吃什么？' })
      await conversation!.wait([
        { id: 'a', question: '饮品', continuation: '选择饮品', messageIds: [first.messageId] },
        { id: 'b', question: '食物', continuation: '选择食物', messageIds: [second.messageId] },
      ])
      return ''
    }).executeTurn({ threadId: mainId, content: '准备午餐' })
    const messages = await threads.getActiveMessages(mainId)
    await threads.rewindMessage(mainId, messages[1]!.id)
    expect((await threads.getActiveMessages(mainId)).map((message) => message.content)).toEqual(['准备午餐', '吃什么？'])
    expect(repo.conversations.open(mainId, 1).map((item) => item.question)).toEqual(['食物'])
    await threads.resetMainThread(mainId)
    expect(repo.conversations.open(mainId, 2)).toEqual([])
    const old = repo.conversations.list(mainId, 1)[0]!
    await expect(repo.appendMessage({ threadId: mainId, role: 'assistant', content: '旧执行',
      executionId: old.id, expectedGeneration: 1 })).rejects.toMatchObject({ code: 'CONFLICT' })
  })
})
