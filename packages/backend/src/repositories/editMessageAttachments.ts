import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import type { DrizzleDb } from '../database'
import { messageAttachments, threadMessages, threads } from '../database/schema'
import { AppError } from '../lib/appError'
import { t } from '../lib/i18n'
import { attachmentSnapshot } from './attachmentSnapshot'

type Transaction = Parameters<Parameters<DrizzleDb['transaction']>[0]>[0]

/** 与消息正文共用事务。只允许保留原绑定或接收本会话已完成的上传。 */
export function editMessageAttachments(
  tx: Transaction,
  message: typeof threadMessages.$inferSelect,
  ids: string[],
) {
  const conflict = () => new AppError('CONFLICT', {
    message: t('server.attachment', '附件不可用或已被其他消息使用，请重新打开编辑'),
  })
  if (message.role !== 'user' || message.status !== 'active' || ids.length > 5 ||
      new Set(ids).size !== ids.length) throw conflict()

  const { id: messageId, threadId } = message
  const table = messageAttachments
  const bound = and(eq(table.threadId, threadId), eq(table.messageId, messageId), eq(table.status, 'bound'))
  const original = tx.select({ id: table.id, kind: table.kind }).from(table).where(bound).all()
  const added = ids.filter(id => !original.some(row => row.id === id))
  if (added.length) {
    const result = tx.update(table)
      .set({ messageId, status: 'bound', boundAt: sql`datetime('now', 'localtime')` })
      .where(and(
        inArray(table.id, added), eq(table.threadId, threadId), eq(table.status, 'uploaded'),
        isNull(table.messageId), isNull(table.deletedAt),
        sql`json_extract(${table.metadataJson}, '$.resource') is null`,
      )).run()
    if (result.changes !== added.length) throw conflict()
  }
  const removed = original.filter(row => !ids.includes(row.id))
  if (removed.length) {
    tx.update(table).set({ status: 'deleted', deletedAt: sql`datetime('now', 'localtime')` })
      .where(and(bound, inArray(table.id, removed.map(row => row.id)))).run()
  }
  const images = removed.filter(row => row.kind === 'image').map(row => row.id)
  if (images.length) {
    // 多张图片可能共享一条转述，移除任一来源都要撤下整条旧转述。
    const meta = sql`case when json_valid(${threadMessages.metadataJson}) then ${threadMessages.metadataJson} else '{}' end`
    const deleted = tx.update(threadMessages).set({
      status: 'deleted', deletedAt: sql`datetime('now', 'localtime')`, deletedBy: 'user',
    }).where(and(
      eq(threadMessages.threadId, threadId), eq(threadMessages.status, 'active'),
      eq(threadMessages.role, 'system'),
      sql`json_extract(${meta}, '$.kind') = 'image_transcription'`,
      sql`json_extract(${meta}, '$.source') = 'attachment'`,
      sql`exists (select 1 from json_each(${meta}, '$.attachmentIds')
          where value in (select value from json_each(${JSON.stringify(images)})))`,
    )).run()
    if (deleted.changes) {
      const active = and(eq(threadMessages.threadId, threadId), eq(threadMessages.status, 'active'))
      const stats = tx.select({
        count: sql<number>`count(*)`, last: sql<string | null>`max(${threadMessages.timestamp})`,
      }).from(threadMessages).where(active).get()!
      tx.update(threads).set({ messageCount: stats.count, lastMessageAt: stats.last })
        .where(eq(threads.id, threadId)).run()
    }
  }
  const rows = tx.select().from(table).where(bound).all()
  return ids.map(id => {
    const row = rows.find(item => item.id === id)
    if (!row) throw conflict()
    return attachmentSnapshot(row)
  })
}
