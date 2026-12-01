import type Database from 'better-sqlite3'
import { splitSpokenReply } from '../nit/spokenReplyFilter'

interface HistoryQuery {
  agentId: string
  threadId: string
  generation: number
  turn?: string
  scope: 'current' | 'agent'
  userRequest?: string
  keyword?: string
  from?: string
  to?: string
  limit: number
  beforeMessageId?: number
  calendar: Intl.DateTimeFormat
}

interface HistoryRow {
  id: number
  threadId: string
  threadKind: 'main' | 'side'
  title: string | null
  role: 'assistant' | 'user'
  timestamp: string | null
  content: string
}

const columns = 'm.id, m.thread_id AS threadId, t.thread_kind AS threadKind, t.title, m.role, m.timestamp, m.content'
const privateThread = "t.status = 'active' AND t.channel = 'desktop' AND t.purpose = 'conversation'"
const visible = `m.status = 'active' AND m.role IN ('user', 'assistant') AND m.content != ''
  AND coalesce(CASE WHEN json_valid(m.metadata_json) THEN json_extract(m.metadata_json, '$.kind') END, '')
    NOT IN ('application_result', 'background_task_result', 'image_transcription')`
// 主线首条输入用发布标识，后续补话和正式发言带执行标识，侧线沿用配对标识。
const currentTurn = '(m.pair_id IS @turn OR m.execution_id IS @turn OR m.publication_id IS @inputId)'

function shiftedDay(day: string, offset: number): string {
  const date = new Date(day + 'T00:00:00Z')
  date.setUTCDate(date.getUTCDate() + offset)
  if (date.getUTCFullYear() < 0) return ''
  if (date.getUTCFullYear() > 9999) return ':'
  return date.toISOString().slice(0, 10)
}

/** 旧记录使用写入时的日历日；带偏移的记录按请求时区换算。 */
function calendarDay(timestamp: string | null, calendar: Intl.DateTimeFormat): string {
  if (!timestamp) return ''
  if (!/(?:Z|[+-]\d\d:?\d\d)$/i.test(timestamp)) return timestamp.slice(0, 10)
  const instant = new Date(timestamp.replace(' ', 'T'))
  return Number.isFinite(instant.getTime()) ? calendar.format(instant) : ''
}

function visibleText(row: HistoryRow): string {
  return row.role === 'assistant' && /<\/?spoken_reply/i.test(row.content)
    ? splitSpokenReply(row.content).content
    : row.content
}

function excerpt(text: string, at = 0): string {
  const width = 240
  let start = Math.max(0, at - 60)
  // 避免长消息边界截断 emoji 的代理对。
  if (start && /[\uDC00-\uDFFF]/.test(text.charAt(start))) start--
  let end = Math.min(text.length, start + width)
  if (end < text.length && /[\uDC00-\uDFFF]/.test(text.charAt(end))) end++
  return (start ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '')
}

function quote(row: HistoryRow, content: string, at = 0) {
  return { messageId: row.id, role: row.role, timestamp: row.timestamp, text: excerpt(content, at) }
}

interface Passage {
  threadId: string
  threadKind: 'main' | 'side'
  title?: string
  matchIds: number[]
  messages: ReturnType<typeof quote>[]
}

/** 直接读取当前可见的私聊正文。身份校验、命中与相邻消息使用同一 SQLite 读快照。 */
export class ChatHistoryRepository {
  constructor(private readonly sqlite: Database.Database) {}

  search(input: HistoryQuery) {
    return this.sqlite.transaction(() => this.read(input))()
  }

  private read(input: HistoryQuery) {
    const owner = { agentId: input.agentId, threadId: input.threadId, generation: input.generation }
    const caller = this.sqlite.prepare<typeof owner, { kind: string }>(`
      SELECT t.thread_kind AS kind FROM threads t
      WHERE t.id = @threadId AND t.agent_id = @agentId AND t.generation = @generation
        AND ${privateThread} AND t.interaction_mode IN ('chat', 'work')
    `).get(owner)
    if (!caller) return null
    const turn = input.turn ? { turn: input.turn, inputId: input.turn + ':input' } : {}
    if (input.scope === 'agent') {
      if (caller.kind !== 'main' || !input.turn || !input.userRequest) return null
      const request = this.sqlite.prepare(`SELECT 1 FROM thread_messages m
        WHERE m.thread_id = @threadId AND m.role = 'user' AND m.status = 'active'
          AND ${currentTurn} AND instr(m.content, @request) > 0 LIMIT 1`)
        .get({ threadId: input.threadId, ...turn, request: input.userRequest })
      if (!request) return null
    }

    const base = `FROM threads t JOIN thread_messages m ON m.thread_id = t.id
      WHERE ${privateThread} AND t.agent_id = @agentId AND ${visible}
        ${input.turn ? 'AND NOT ' + currentTurn : ''}`
    const bindings: Record<string, string | number> = { agentId: input.agentId }
    Object.assign(bindings, turn)
    const filters: string[] = []
    if (input.beforeMessageId !== undefined) {
      filters.push('m.id < @beforeId')
      bindings.beforeId = input.beforeMessageId
    }
    if (input.scope === 'current') {
      filters.push('m.thread_id = @threadId')
      bindings.threadId = input.threadId
    }
    // 用复合索引预选日期。记录偏移与查询时区相差可超过一天，再按日历日精确筛选。
    if (input.from) {
      filters.push('m.timestamp >= @earliest')
      bindings.earliest = shiftedDay(input.from, -2)
    }
    if (input.to) {
      filters.push('m.timestamp < @until')
      bindings.until = shiftedDay(input.to, 3)
    }
    if (input.keyword) {
      filters.push(`(instr(m.content, @keyword) > 0 OR
        (m.role = 'assistant' AND instr(m.content, '<') > 0 AND instr(lower(m.content), 'spoken_reply') > 0))`)
      bindings.keyword = input.keyword
    }
    const where = filters.map((condition) => ' AND ' + condition).join('')
    const rows = this.sqlite.prepare<typeof bindings, HistoryRow>(
      `SELECT ${columns} ${base} ${where} ORDER BY m.id DESC`,
    )
    const hits: Array<Pick<HistoryRow, 'threadId' | 'threadKind' | 'title'> & { message: ReturnType<typeof quote> }> = []
    let hasMore = false
    for (const row of rows.iterate(bindings)) {
      if (input.from || input.to) {
        const day = calendarDay(row.timestamp, input.calendar)
        if (!day || (input.from && day < input.from) || (input.to && day > input.to)) continue
      }
      const text = visibleText(row)
      const at = input.keyword ? text.indexOf(input.keyword) : 0
      if (!text.trim() || at < 0) continue
      if (hits.length === input.limit) {
        hasMore = true
        break
      }
      hits.push({ threadId: row.threadId, threadKind: row.threadKind, title: row.title, message: quote(row, text, at) })
    }

    const neighborQuery = (direction: 'before' | 'after') => this.sqlite.prepare<Record<string, string | number>, HistoryRow>(
      `SELECT ${columns} ${base} AND m.thread_id = @threadId AND m.id ${direction === 'before' ? '<' : '>'} @id
       ORDER BY m.id ${direction === 'before' ? 'DESC' : 'ASC'}`,
    )
    const nextBeforeMessageId = hasMore ? hits.at(-1)!.message.messageId : undefined
    const before = neighborQuery('before')
    const after = neighborQuery('after')
    const passages: Passage[] = []
    const lastByThread = new Map<string, Passage>()
    for (const { threadId, threadKind, title, message } of hits.reverse()) {
      const scope = { agentId: input.agentId, threadId, id: message.messageId }
      Object.assign(scope, turn)
      const adjacent = (statement: typeof before) => {
        for (const neighbor of statement.iterate(scope)) {
          const text = visibleText(neighbor)
          if (text.trim()) return quote(neighbor, text)
        }
      }
      const previous = adjacent(before)
      const next = adjacent(after)
      const messages = [...(previous ? [previous] : []), message, ...(next ? [next] : [])]
      let passage = lastByThread.get(threadId)
      if (!passage || passage.messages.at(-1)!.messageId < messages[0]!.messageId) {
        passage = {
          threadId, threadKind,
          title: threadKind === 'side' ? title?.slice(0, 120) : undefined,
          matchIds: [], messages: [],
        }
        passages.push(passage)
        lastByThread.set(threadId, passage)
      }
      passage.matchIds.push(message.messageId)
      const merged = new Map(passage.messages.map((item) => [item.messageId, item]))
      for (const item of messages)
        if (item === message || !merged.has(item.messageId)) merged.set(item.messageId, item)
      passage.messages = [...merged.values()].sort((a, b) => a.messageId - b.messageId)
    }
    passages.sort((a, b) => b.matchIds.at(-1)! - a.matchIds.at(-1)!)
    return { passages, hasMore, nextBeforeMessageId }
  }
}
