import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { closeDrizzleConnection, createDrizzleConnection, type DrizzleDb } from '../../../src/database'
import { registerBuiltinTools } from '../../../src/tools'
import { setChatHistoryDatabase } from '../../../src/tools/chatHistory'
import { isToolAllowedInInteractionMode } from '../../../src/tools/interactionMode'
import { ToolRegistry, type ToolContext } from '../../../src/services/agent/toolRegistry'
import { ThreadRepository } from '../../../src/repositories/thread.repo'
import { isStructuredToolResult } from '../../../src/services/execution/toolResult'

const name = 'search_chat_history'
const context: ToolContext = {
  threadId: 'main', sessionId: 'main', agentId: 'pero', generation: 1, pairId: 'turn',
  channel: 'desktop', source: 'desktop', interactionMode: 'chat', requestedBy: 'user',
}
let db: DrizzleDb
let registry: ToolRegistry

function thread(id: string, owner = 'pero', kind = 'side', channel = 'desktop', purpose = 'conversation') {
  db.$client.prepare('INSERT INTO threads(id,agent_id,thread_kind,channel,purpose) VALUES(?,?,?,?,?)')
    .run(id, owner, kind, channel, purpose)
}

function message(id: number, text: string, options: {
  thread?: string; role?: string; timestamp?: string; status?: string; pair?: string
  publication?: string; execution?: string; raw?: string; meta?: string
} = {}) {
  db.$client.prepare(`INSERT INTO thread_messages
    (id, thread_id, role, content, timestamp, status, pair_id, publication_id, execution_id, raw_content, metadata_json)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(id, options.thread ?? 'main', options.role ?? 'user',
    text, options.timestamp ?? '2026-11-20 15:30:00', options.status ?? 'active',
    options.pair ?? null, options.publication ?? null, options.execution ?? null, options.raw ?? null, options.meta ?? '{}')
}

function call(args: Record<string, unknown>, overrides?: Partial<ToolContext>) {
  return registry.getHandler(name)!(args, { ...context, ...overrides })
}

async function result(args: Record<string, unknown>, overrides?: Partial<ToolContext>) {
  const response = await call(args, overrides)
  if (!isStructuredToolResult(response) || !response.ok) throw new Error(JSON.stringify(response))
  return JSON.parse(response.output) as {
    passages: Array<{ threadId: string; matchIds: number[]; messages: Array<{ messageId: number; text: string }> }>
    hasMore: boolean; nextBeforeMessageId?: number
  }
}

beforeEach(async () => {
  db = createDrizzleConnection(':memory:')
  setChatHistoryDatabase(db)
  registry = new ToolRegistry()
  await registerBuiltinTools(registry)
  thread('main', 'pero', 'main')
  thread('side')
})
afterEach(() => closeDrizzleConnection(db))

describe('查聊天原文', () => {
  it('按字面查询短词和通配符，返回相邻可见正文、合并重叠段落并定位长消息中的原话', async () => {
    message(1, '什么安排？')
    message(2, '背景'.repeat(200) + '发票_%要在周五前寄出', { role: 'assistant', raw: '原始思考甲' })
    message(3, '发票_%收到。')
    message(4, '发票_%', { role: 'tool' })
    message(5, '公开回复<spoken_reply>发票_%只朗读</spoken_reply>', { role: 'assistant' })
    message(6, '发票_%已撤回', { status: 'deleted' })
    message(7, '本轮找发票_%', { publication: 'turn:input' })
    message(8, '补充发票_%', { execution: 'turn' })
    message(9, '发票ABC', { thread: 'side' })
    const data = await result({ keyword: '发票_%' })
    expect(data.passages.map((p) => p.matchIds)).toEqual([[2, 3]])
    expect(data.passages[0]!.messages.map((m) => m.messageId)).toEqual([1, 2, 3, 5])
    expect(data.passages[0]!.messages[1]!.text).toContain('发票_%要在周五前寄出')
    expect(data.passages[0]!.messages.at(-1)!.text).toBe('公开回复')
    expect((await result({ keyword: '原始思考甲' })).passages).toEqual([])
    expect((await result({ keyword: '只朗读' })).passages).toEqual([])
    const side = { threadId: 'side', sessionId: 'side' }
    message(10, '本轮也有发票', { thread: 'side', pair: 'turn' })
    expect((await result({ keyword: '票' }, side)).passages.map((p) => p.matchIds)).toEqual([[9]])
  })

  it('日历查询按时区处理带偏移记录，保留旧墙上时间，并支持日期加关键词及稳定翻页', async () => {
    message(1, '发票', { timestamp: '2026-03-08 00:05:00' })
    message(2, '发票', { timestamp: '2026-03-08T07:59:59Z' })
    message(3, '发票', { timestamp: '2026-03-08T08:00:00Z' })
    message(4, '天气', { timestamp: '2026-03-09T06:59:59Z' })
    message(5, '发票', { timestamp: '2026-03-09T07:00:00Z' })
    const date = { date: '2026-03-08', time_zone: 'America/Los_Angeles' }
    expect((await result(date)).passages.flatMap((p) => p.matchIds).sort()).toEqual([1, 3, 4])
    const query = { from: date.date, to: date.date, time_zone: date.time_zone, keyword: '发票', limit: 1 }
    const first = await result(query)
    expect(first).toMatchObject({ passages: [{ matchIds: [3] }], hasMore: true, nextBeforeMessageId: 3 })
    expect(await result({ ...query, before_message_id: first.nextBeforeMessageId }))
      .toMatchObject({ passages: [{ matchIds: [1] }], hasMore: false })
    expect(await call({ date: '2026-02-30' })).toMatchObject({ ok: false })
    expect(await call({ from: '2026-03-09', to: '2026-03-08' })).toMatchObject({ ok: false })
    expect(await call({ keyword: '  ' })).toMatchObject({ ok: false })
    expect(await call({ ...date, time_zone: 'invalid/time' })).toMatchObject({ ok: false })
  })

  it('仅用户发起的主会话可引用本轮请求查询同角色的有效私聊', async () => {
    thread('other', 'nana')
    thread('social', 'pero', 'side', 'social')
    thread('room', 'pero', 'side', 'group')
    thread('job', 'pero', 'side', 'desktop', 'background_task')
    thread('app', 'pero', 'side', 'desktop', 'app_internal')
    thread('deleted')
    db.$client.prepare("UPDATE threads SET status = 'deleted' WHERE id = 'deleted'").run()
    for (const [i, id] of ['main', 'side', 'other', 'social', 'room', 'job', 'app', 'deleted'].entries())
      message(i + 1, '约定', { thread: id })
    message(10, '以前查过其他对话')
    message(11, '请搜其他私聊里的约定', { execution: 'turn' })
    const query = { keyword: '约定', scope: 'agent', user_request: '请搜其他私聊里的约定' }
    expect((await result(query)).passages.map((p) => [p.threadId, p.matchIds]))
      .toEqual([['side', [2]], ['main', [1]]])
    expect(await call({ ...query, user_request: '以前查过其他对话' })).toMatchObject({ ok: false })
    for (const overrides of [
      { threadId: 'side' }, { agentId: 'nana' }, { requestedBy: 'agent' }, { generation: 2 },
    ] as const) expect(await call(query, overrides)).toMatchObject({ ok: false })
    for (const overrides of [
      { threadId: 'social' }, { threadId: 'job' }, { threadId: 'app' },
      { taskId: 'job' }, { realmId: 'app' }, { channel: 'group' },
    ]) expect(await call({ keyword: '约定' }, overrides)).toMatchObject({ ok: false })
  })

  it('读取当前修订，重置后旧原文不再命中，极简模式及据点不开放工具', async () => {
    message(1, '旧约定')
    const threads = new ThreadRepository(db)
    await threads.editMessage(1, '新约定', 1)
    expect((await result({ keyword: '旧约定' })).passages).toEqual([])
    expect((await result({ keyword: '新约定' })).passages[0]!.messages[0]!.text).toBe('新约定')
    await threads.resetMainThread('main')
    expect((await result({ keyword: '新约定' }, { generation: 2 })).passages).toEqual([])
    expect(registry.isAllowedInSource(name, 'group')).toBe(false)
    expect(registry.isAllowedInSource(name, 'social')).toBe(false)
    expect(isToolAllowedInInteractionMode(name, 'chat', registry)).toBe(true)
    expect(isToolAllowedInInteractionMode(name, 'work', registry)).toBe(true)
    expect(isToolAllowedInInteractionMode(name, 'minimal', registry)).toBe(false)
  })
})
