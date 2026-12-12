import { and, asc, desc, eq, gt, lte } from 'drizzle-orm'
import type { DrizzleDb } from '../database'
import { applicationCalls } from '../database/schema'

export type ApplicationCall = typeof applicationCalls.$inferSelect
export class ApplicationCallRepository {
  private readonly pendingCursors = new Map<string, string>()
  constructor(private readonly db: DrizzleDb) {}
  get(id: string): ApplicationCall | undefined {
    return this.db.select().from(applicationCalls).where(eq(applicationCalls.id, id)).get()
  }
  byRun(appId: string, runId: string): ApplicationCall | undefined {
    return this.db
      .select()
      .from(applicationCalls)
      .where(and(eq(applicationCalls.appId, appId), eq(applicationCalls.runId, runId)))
      .get()
  }
  create(value: typeof applicationCalls.$inferInsert): ApplicationCall {
    this.db.insert(applicationCalls).values(value).onConflictDoNothing().run()
    return this.get(value.id)!
  }
  patch(id: string, patch: Partial<typeof applicationCalls.$inferInsert>): void {
    this.db
      .update(applicationCalls)
      .set({ ...patch, updatedAt: new Date().toISOString() })
      .where(eq(applicationCalls.id, id))
      .run()
  }
  /** 轮询期间可能已恢复到新修订，迟到的快照不得改写下一批或已经结算的交付。 */
  recordPendingRun(
    id: string,
    runId: string,
    patch: Pick<ApplicationCall, 'state' | 'revision' | 'resultJson' | 'error'>,
  ): boolean {
    const result = this.db
      .update(applicationCalls)
      .set({ ...patch, updatedAt: new Date().toISOString() })
      .where(
        and(
          eq(applicationCalls.id, id),
          eq(applicationCalls.runId, runId),
          eq(applicationCalls.deliveryStatus, 'pending'),
          lte(applicationCalls.revision, patch.revision),
        ),
      )
      .run()
    return result.changes === 1
  }
  recoverInterruptedDeliveries(appId: string): void {
    this.db
      .update(applicationCalls)
      .set({
        deliveryStatus: 'uncertain',
        error: '外部发送过程中应用中断，请核验是否送达',
        updatedAt: new Date().toISOString(),
      })
      .where(and(eq(applicationCalls.appId, appId), eq(applicationCalls.deliveryStatus, 'sending')))
      .run()
  }
  nextPendingBatch(appId: string): ApplicationCall[] {
    const limit = 100
    const page = (afterId?: string) =>
      this.db
        .select()
        .from(applicationCalls)
        .where(
          and(
            eq(applicationCalls.appId, appId),
            eq(applicationCalls.deliveryStatus, 'pending'),
            afterId === undefined ? undefined : gt(applicationCalls.id, afterId),
          ),
        )
        .orderBy(asc(applicationCalls.id))
        .limit(limit)
        .all()
    const cursor = this.pendingCursors.get(appId)
    const tail = page(cursor)
    const batch = cursor && !tail.length ? page() : tail
    if (batch.length === limit) this.pendingCursors.set(appId, batch[batch.length - 1]!.id)
    else this.pendingCursors.delete(appId)
    return batch
  }
  list(appId: string, owner: string): ApplicationCall[] {
    return this.db
      .select()
      .from(applicationCalls)
      .where(and(eq(applicationCalls.appId, appId), eq(applicationCalls.agentId, owner)))
      .orderBy(desc(applicationCalls.createdAt))
      .limit(100)
      .all()
  }
}
