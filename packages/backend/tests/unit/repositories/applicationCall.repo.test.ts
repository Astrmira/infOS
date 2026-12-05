import { readFileSync } from 'node:fs'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { describe, expect, it } from 'vitest'
import * as schema from '../../../src/database/schema'
import { ApplicationCallRepository } from '../../../src/repositories/applicationCall.repo'

describe('子应用调用交付', () => {
  it('长任务占满首批时轮转至下一批，重启后一次对账所有未确认外发', () => {
    const sqlite = new Database(':memory:')
    try {
      sqlite.exec(readFileSync(new URL('../../../src/database/migrations/0011_application_calls.sql', import.meta.url), 'utf8'))
      const calls = new ApplicationCallRepository(drizzle(sqlite, { schema }))
      const add = (id: string, deliveryStatus: string, appId = 'pictoria') => calls.create({
        id, appId, deliveryStatus, agentId: 'pero', threadId: 'main', requestJson: '{}',
        createdAt: '2026-01-01', updatedAt: '2026-01-01',
      })
      // 超过每轮 100 条的工作量，首批长任务会连续保持 pending。
      for (let i = 0; i < 101; i++) {
        const id = String(i).padStart(3, '0')
        add('pending-' + id, 'pending')
        add('sending-' + id, 'sending')
      }
      add('other', 'sending', 'another-app')
      add('delivered', 'sent')
      calls.recoverInterruptedDeliveries('pictoria')
      expect(calls.get('sending-000')?.deliveryStatus).toBe('uncertain')
      expect(calls.get('sending-100')?.deliveryStatus).toBe('uncertain')
      expect(calls.get('other')?.deliveryStatus).toBe('sending')
      expect(calls.get('delivered')?.deliveryStatus).toBe('sent')
      const first = calls.nextPendingBatch('pictoria')
      expect(first.map((call) => call.id)).toEqual(
        Array.from({ length: 100 }, (_, i) => 'pending-' + String(i).padStart(3, '0')),
      )
      expect(calls.nextPendingBatch('pictoria').map((call) => call.id)).toEqual(['pending-100'])
      expect(calls.nextPendingBatch('pictoria')[0]?.id).toBe('pending-000')
    } finally {
      sqlite.close()
    }
  })
})
