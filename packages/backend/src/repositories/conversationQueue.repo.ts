import { and, asc, eq, exists, inArray, notExists, sql } from 'drizzle-orm'
import type {
  ConversationQueueItem,
  ConversationQueueSnapshot,
  QueuedConversationInput,
} from '@infos/shared'
import type { DrizzleDb } from '../database'
import { durableQueueWrite } from '../database/connection'
import {
  conversationQueueItems as items,
  conversationQueueThreads as threads,
  threadMessages,
  threads as conversationThreads,
  conversationExecutions,
} from '../database/schema'
import { AppError } from '../lib/appError'
import { t as __t } from '../lib/i18n'

type Row = typeof items.$inferSelect
const visibleStates = ['queued', 'running']
const historyReviewReason = '会话历史已变更，请核对待发送消息'

/** 所有改变派发权的操作均同步落盘；HTTP 确认不早于事务提交。 */
export class ConversationQueueRepository {
  private readonly historyLocks = new Set<string>()
  constructor(private readonly db: DrizzleDb) {}

  isHistoryChanging(threadId: string): boolean {
    return this.historyLocks.has(threadId)
  }

  beginHistoryChange(threadId: string): () => void {
    if (this.isHistoryChanging(threadId))
      throw new AppError('CONFLICT', { message: '历史正在更新，请稍后操作' })
    this.historyLocks.add(threadId)
    return () => { this.historyLocks.delete(threadId) }
  }

  private queuedItemsForThread() {
    return this.db.select({ id: items.id }).from(items)
      .where(and(eq(items.threadId, threads.threadId), eq(items.state, 'queued')))
  }

  private clearEmptyHistoryPauses(threadId?: string): void {
    this.db.update(threads).set({ paused: false, reason: null })
      .where(and(threadId === undefined ? undefined : eq(threads.threadId, threadId),
        eq(threads.reason, historyReviewReason), notExists(this.queuedItemsForThread())))
      .run()
  }

  private dto(row: Row): ConversationQueueItem {
    return {
      id: row.id,
      revision: row.revision,
      position: row.position,
      state: row.state as ConversationQueueItem['state'],
      input: JSON.parse(row.inputJson),
      immediate: row.immediate,
      createdAt: row.createdAt,
      error: row.error ?? undefined,
    }
  }

  get(id: string): ConversationQueueItem | undefined {
    const row = this.db.select().from(items).where(eq(items.id, id)).get()
    return row ? this.dto(row) : undefined
  }

  /** 仅取推送需要的版本与身份。复杂队列仍通知客户端读取完整快照。 */
  syncState(threadId: string) {
    const rows = this.db.select({
      id: conversationThreads.id,
      generation: conversationThreads.generation,
      historyRevision: conversationThreads.historyRevision,
      messageCount: conversationThreads.messageCount,
      lastMessageAt: conversationThreads.lastMessageAt,
      paused: threads.paused,
      reason: threads.reason,
      itemId: items.id,
      state: items.state,
      revision: items.revision,
    }).from(conversationThreads)
      .leftJoin(threads, eq(threads.threadId, conversationThreads.id))
      .leftJoin(items, and(eq(items.threadId, conversationThreads.id), inArray(items.state, [...visibleStates, 'draft'])))
      .where(and(eq(conversationThreads.id, threadId), eq(conversationThreads.status, 'active')))
      .limit(2).all()
    const row = rows[0]
    if (!row || rows.length > 1 || row.paused || row.reason != null) return
    if (row.state === null) return { thread: row, running: null }
    if (row.state === 'running' && row.itemId && row.revision !== null)
      return { thread: row, running: { id: row.itemId, revision: row.revision } }
  }

  snapshot(threadId: string): ConversationQueueSnapshot {
    const thread = this.db.select().from(threads).where(eq(threads.threadId, threadId)).get()
    const entries = this.db
      .select()
      .from(items)
      .where(and(eq(items.threadId, threadId), inArray(items.state, [...visibleStates, 'draft'])))
      .orderBy(asc(items.position), asc(items.createdAt))
      .all()
      .map((row) => this.dto(row))
    return {
      threadId,
      paused: thread?.paused ?? false,
      reason: thread?.reason ?? undefined,
      items: entries.filter((entry) => entry.state !== 'draft'),
      drafts: entries.filter((entry) => entry.state === 'draft'),
    }
  }

  /** 以写事务内的代次为准，避免异步准备期间主会话已重置。 */
  private assertGeneration(input: QueuedConversationInput): void {
    if (input.expectedGeneration === undefined) return
    const thread = this.db.select({ generation: conversationThreads.generation }).from(conversationThreads)
      .where(and(eq(conversationThreads.id, input.threadId), eq(conversationThreads.status, 'active'))).get()
    if (thread?.generation !== input.expectedGeneration)
      throw new AppError('CONFLICT', { message: __t('server.conversation', '会话已重置，本次执行已过期') })
  }

  enqueue(id: string, input: QueuedConversationInput, main = false): ConversationQueueItem {
    return durableQueueWrite(this.db, () => {
      this.assertGeneration(input)
      const existing = this.get(id)
      if (existing) {
        if (existing.input.threadId !== input.threadId)
          throw new AppError('CONFLICT', { message: '提交标识已属于另一会话' })
        return existing
      }
      const snapshot = this.snapshot(input.threadId)
      let supplementTo: string | undefined
      if (main && !snapshot.paused && !input.delivery && !input.regeneration) {
        const running = snapshot.items.find((entry) => entry.state === 'running')
        if (running && !running.input.regeneration && running.input.expectedGeneration === input.expectedGeneration)
          supplementTo = `conversation:${input.threadId}:${input.expectedGeneration ?? 1}:${running.id}`
        else if (!running)
          supplementTo = this.db.select({ id: conversationExecutions.id }).from(conversationExecutions)
            .where(and(eq(conversationExecutions.threadId, input.threadId),
              eq(conversationExecutions.generation, input.expectedGeneration ?? 1),
              eq(conversationExecutions.status, 'running'),
              sql`json_extract(${conversationExecutions.metadataJson}, '$.acceptsSupplements') = 1`)).get()?.id
        if (snapshot.items.some((entry) => entry.state === 'queued' &&
            (entry.immediate || entry.input.supplementTo !== supplementTo))) supplementTo = undefined
      }
      if (snapshot.items.length >= 100)
        throw new AppError('CONFLICT', { message: '待发消息最多 100 条' })
      if (
        [...snapshot.items, ...(snapshot.drafts ?? [])].some((entry) =>
          entry.input.attachmentIds?.some((attachment) =>
            input.attachmentIds?.includes(attachment),
          ),
        )
      )
        throw new AppError('CONFLICT', { message: '附件已在其他待发消息中' })
      this.db.insert(threads).values({ threadId: input.threadId }).onConflictDoNothing().run()
      if (!snapshot.items.length)
        this.db
          .update(threads)
          .set({ paused: false, reason: null })
          .where(eq(threads.threadId, input.threadId))
          .run()
      const position = Math.max(0, ...snapshot.items.map((entry) => entry.position)) + 1
      const row = this.db
        .insert(items)
        .values({
          id,
          threadId: input.threadId,
          inputJson: JSON.stringify({ ...input, supplementTo }),
          position,
          createdAt: Date.now(),
        })
        .returning()
        .get()!
      return this.dto(row)
    })
  }

  /** 单事务原子写入重新生成任务：清除旧交接优先权、解除暂停并排入队首，避免多次同步刷盘。 */
  enqueueRegeneration(id: string, input: QueuedConversationInput): ConversationQueueItem {
    return durableQueueWrite(this.db, () => {
      this.assertGeneration(input)
      const existing = this.get(id)
      if (existing) {
        if (existing.input.threadId !== input.threadId)
          throw new AppError('CONFLICT', { message: '提交标识已属于另一会话' })
        return existing
      }
      const snapshot = this.snapshot(input.threadId)
      if (snapshot.items.length >= 100)
        throw new AppError('CONFLICT', { message: '待发消息最多 100 条' })
      this.db
        .update(items)
        .set({ immediate: false, revision: sql`${items.revision} + 1` })
        .where(
          and(
            eq(items.threadId, input.threadId),
            eq(items.state, 'queued'),
            eq(items.immediate, true),
          ),
        )
        .run()
      this.db
        .insert(threads)
        .values({ threadId: input.threadId, paused: false, reason: null })
        .onConflictDoUpdate({
          target: threads.threadId,
          set: { paused: false, reason: null },
        })
        .run()
      const position = Math.min(0, ...snapshot.items.map((entry) => entry.position)) - 1
      const row = this.db
        .insert(items)
        .values({
          id,
          threadId: input.threadId,
          inputJson: JSON.stringify(input),
          immediate: true,
          position,
          createdAt: Date.now(),
        })
        .returning()
        .get()!
      return this.dto(row)
    })
  }

  mutate(
    threadId: string,
    id: string,
    revision: number,
    change: { content?: string; cancel?: boolean; immediate?: boolean; draft?: boolean },
  ): void {
    durableQueueWrite(this.db, () => {
      const entry = this.get(id)
      if (!entry || entry.input.threadId !== threadId)
        throw new AppError('NOT_FOUND', { message: '队列消息不存在' })
      if (entry.revision !== revision)
        throw new AppError('CONFLICT', { message: '队列已在另一客户端更新，请刷新后重试' })
      if (entry.input.taskResultEvent && !change.cancel)
        throw new AppError('CONFLICT', {
          message: __t('server.task', '任务交付事件不能改写为用户消息，只能取消本次唤醒'),
        })
      if (entry.state === 'running' || entry.immediate)
        throw new AppError('CONFLICT', { message: '消息已开始执行' })
      if (!visibleStates.includes(entry.state) && !(entry.state === 'draft' && change.cancel))
        throw new AppError('CONFLICT', { message: '该消息已处理' })
      if (change.content !== undefined && entry.state !== 'queued')
        throw new AppError('CONFLICT', { message: '只能编辑尚未执行的消息' })
      if (change.immediate && entry.state !== 'queued')
        throw new AppError('CONFLICT', { message: '只能立即提交尚未执行的消息' })
      if (change.draft && entry.state !== 'queued')
        throw new AppError('CONFLICT', { message: '消息已发送，无法退回编辑' })
      const snapshot = this.snapshot(threadId)
      if (
        change.immediate &&
        snapshot.items.some((item) => item.immediate && item.state === 'queued')
      )
        throw new AppError('CONFLICT', { message: '已有一条消息正在交接，请稍候' })
      this.db
        .update(items)
        .set({
          inputJson: JSON.stringify({
            ...entry.input,
            ...(change.immediate ? { supplementTo: undefined } : {}),
            ...(change.content !== undefined ? { content: change.content } : {}),
          }),
          state: change.cancel ? 'cancelled' : change.draft ? 'draft' : entry.state,
          immediate: change.immediate ?? false,
          position: change.immediate
            ? Math.min(0, ...snapshot.items.map((item) => item.position)) - 1
            : entry.position,
          revision: entry.revision + 1,
        })
        .where(eq(items.id, id))
        .run()
      if (change.cancel || change.draft) this.clearEmptyHistoryPauses(threadId)
    })
  }

  reorder(threadId: string, order: Array<{ id: string; revision: number }>): void {
    durableQueueWrite(this.db, () => {
      const queued = this.snapshot(threadId).items.filter(
        (entry) => entry.state === 'queued' && !entry.immediate,
      )
      if (
        order.length !== queued.length ||
        new Set(order.map((entry) => entry.id)).size !== order.length ||
        order.some(
          (entry) =>
            !queued.some((item) => item.id === entry.id && item.revision === entry.revision),
        )
      )
        throw new AppError('CONFLICT', { message: '队列顺序已变化，请刷新后重试' })
      order.forEach((entry, position) =>
        this.db
          .update(items)
          .set({ position: position + 1, revision: entry.revision + 1 })
          .where(eq(items.id, entry.id))
          .run(),
      )
    })
  }

  pause(threadId: string, paused: boolean, reason?: string): void {
    durableQueueWrite(this.db, () => {
      this.db
        .insert(threads)
        .values({ threadId, paused, reason: reason ?? null })
        .onConflictDoUpdate({ target: threads.threadId, set: { paused, reason: reason ?? null } })
        .run()
      if (paused)
        this.db
          .update(items)
          .set({ immediate: false, revision: sql`${items.revision} + 1` })
          .where(
            and(eq(items.threadId, threadId), eq(items.state, 'queued'), eq(items.immediate, true)),
          )
          .run()
    })
  }

  historyChanged(threadId: string, deleted = false, discardPending = false): void {
    durableQueueWrite(this.db, () => {
      this.db
        .update(items)
        .set({
          checkpointJson: null,
          revision: sql`${items.revision} + 1`,
          immediate: false,
          ...(deleted
            ? {
                state: 'cancelled',
                inputJson: JSON.stringify({ threadId, content: '' }),
              }
            : {}),
        })
        .where(eq(items.threadId, threadId))
        .run()
      if (discardPending && !deleted)
        this.db
          .update(items)
          .set({ state: 'cancelled', immediate: false })
          .where(
            and(eq(items.threadId, threadId), inArray(items.state, ['queued', 'running', 'draft'])),
          )
          .run()
      if (deleted || discardPending) {
        this.db.update(threads).set({ paused: false, reason: null })
          .where(eq(threads.threadId, threadId)).run()
        return
      }
      this.db.update(threads).set({ paused: true, reason: historyReviewReason })
        .where(and(eq(threads.threadId, threadId), eq(threads.paused, false),
          exists(this.queuedItemsForThread())))
        .run()
      this.clearEmptyHistoryPauses(threadId)
    })
  }

  /** 只接收队首连续属于本次执行的消息；下一轮、暂停、人工交接都是明确的顺序边界。 */
  supplements(threadId: string, executionId: string, limit = 100): ConversationQueueItem[] {
    const batch: ConversationQueueItem[] = []
    if (this.isHistoryChanging(threadId)) return batch
    if (this.db.select({ paused: threads.paused }).from(threads).where(eq(threads.threadId, threadId)).get()?.paused)
      return batch
    const rows = this.db.select().from(items).where(and(eq(items.threadId, threadId), eq(items.state, 'queued')))
      .orderBy(asc(items.position), asc(items.createdAt)).limit(limit).all()
    for (const row of rows) {
      const item = this.dto(row)
      if (item.immediate || item.input.supplementTo !== executionId) break
      batch.push(item)
    }
    return batch
  }

  acceptSupplement(threadId: string, executionId: string, item: ConversationQueueItem, save: () => void): boolean {
    return this.db.transaction(() => {
      const next = this.supplements(threadId, executionId, 1)[0]
      if (next?.id !== item.id || next.revision !== item.revision) return false
      save()
      this.settle(item.id, 'completed')
      return true
    })
  }

  deferSupplement(item: ConversationQueueItem): void {
    this.db.update(items).set({
      inputJson: JSON.stringify({ ...item.input, supplementTo: undefined }),
      revision: item.revision + 1,
    }).where(and(eq(items.id, item.id), eq(items.revision, item.revision), eq(items.state, 'queued'))).run()
  }

  claim(threadId: string): ConversationQueueItem | undefined {
    if (this.isHistoryChanging(threadId)) return
    return this.db.transaction(() => {
      const snapshot = this.snapshot(threadId)
      if (snapshot.paused || snapshot.items.some((entry) => entry.state === 'running')) return
      const entry = snapshot.items.find((item) => item.state === 'queued')
      if (!entry) return
      this.db
        .update(items)
        .set({ state: 'running', revision: entry.revision + 1 })
        .where(eq(items.id, entry.id))
        .run()
      return this.get(entry.id)
    })
  }

  settle(id: string, state: ConversationQueueItem['state'], error?: string): void {
    this.db.transaction(() =>
      this.db
        .update(items)
        .set({
          state,
          error: error ?? null,
          immediate: false,
          revision: (this.get(id)?.revision ?? 0) + 1,
        })
        .where(eq(items.id, id))
        .run(),
    )
  }

  /** 崩溃后不猜测工具是否成功；只有已保存完整回复的条目能直接结算。 */
  recover(): void {
    this.db.transaction(() => {
      // 停用旧版本尚未发送的合成续接项；已有聊天消息不在此修改。
      this.db
        .update(items)
        .set({
          state: 'cancelled',
          immediate: false,
          revision: sql`${items.revision} + 1`,
        })
        .where(and(eq(items.state, 'queued'), sql`${items.id} LIKE '%:continue'`))
        .run()
      this.db
        .update(items)
        .set({ checkpointJson: null })
        .where(sql`${items.checkpointJson} IS NOT NULL`)
        .run()
      const unfinished = this.db
        .select()
        .from(items)
        .where(inArray(items.state, ['queued', 'running']))
        .all()
      this.clearEmptyHistoryPauses()
      for (const row of unfinished) {
        if (row.state === 'running') {
          const input = JSON.parse(row.inputJson) as QueuedConversationInput
          const execution = this.db.select().from(conversationExecutions).where(eq(conversationExecutions.id,
            `conversation:${row.threadId}:${input.expectedGeneration ?? 1}:${row.id}`)).get()
          const reply = this.db
            .select()
            .from(threadMessages)
            .where(
              and(
                eq(threadMessages.threadId, row.threadId),
                eq(threadMessages.pairId, `queue_${row.id}`),
                eq(threadMessages.role, 'assistant'),
                eq(threadMessages.status, 'active'),
              ),
            )
            .get()
          this.db
            .update(items)
            .set({
              state: reply || (execution && ['completed', 'waiting'].includes(execution.status)) ? 'completed' : 'interrupted',
              immediate: false,
              error: reply || (execution && ['completed', 'waiting'].includes(execution.status)) ? null : '应用曾异常退出，本次执行已中断，请在聊天栏自行发送后续指令。',
              revision: row.revision + 1,
            })
            .where(eq(items.id, row.id))
            .run()
        } else if (row.immediate) {
          this.db
            .update(items)
            .set({ immediate: false, revision: row.revision + 1 })
            .where(eq(items.id, row.id))
            .run()
        }
        this.db
          .insert(threads)
          .values({
            threadId: row.threadId,
            paused: true,
            reason: '重启后未发送消息已保留，请确认是否发送',
          })
          .onConflictDoUpdate({
            target: threads.threadId,
            set: { paused: true, reason: '重启后未发送消息已保留，请确认是否发送' },
            setWhere: sql`${threads.reason} IS NOT ${historyReviewReason}`,
          })
          .run()
      }
    })
  }

  readyThreads(): string[] {
    return this.db
      .selectDistinct({ id: threads.threadId })
      .from(threads)
      .innerJoin(items, eq(items.threadId, threads.threadId))
      .where(and(eq(threads.paused, false), eq(items.state, 'queued')))
      .all()
      .map((row) => row.id)
  }

  referencesAttachment(id: string): boolean {
    return this.db
      .select()
      .from(items)
      .where(inArray(items.state, [...visibleStates, 'draft']))
      .all()
      .some((row) =>
        (JSON.parse(row.inputJson) as QueuedConversationInput).attachmentIds?.includes(id),
      )
  }
}
