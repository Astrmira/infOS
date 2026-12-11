import { z } from 'zod'
import type { DrizzleDb } from '../../database'
import { t } from '../../lib/i18n'
import { ChatHistoryRepository } from '../../repositories/chatHistory.repo'
import { toolFailure, toolSuccess } from '../../services/execution/toolResult'
import type { BuiltinTool } from '../index'

const day = z.iso.date()
const inputSchema = z.object({
  keyword: z.string().trim().min(1).max(120).optional(),
  date: day.optional(),
  from: day.optional(),
  to: day.optional(),
  time_zone: z.string().min(1).max(100).optional(),
  scope: z.enum(['current', 'agent']).default('current'),
  user_request: z.string().trim().min(1).max(500).optional(),
  limit: z.number().int().min(1).max(10).default(5),
  before_message_id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
}).strict().refine((v) =>
  !!(v.keyword || v.date || v.from || v.to) &&
  !(v.date && (v.from || v.to)) && !(v.from && v.to && v.from > v.to) &&
  (v.scope === 'agent' ? !!v.user_request : !v.user_request),
)

let history: ChatHistoryRepository | undefined

export function setChatHistoryDatabase(db: DrizzleDb): void {
  history = new ChatHistoryRepository(db.$client)
}

export const searchChatHistoryTool: BuiltinTool = {
  name: 'search_chat_history',
  allowedSources: ['desktop'],
  chatEnabled: true,
  async execute(args, ctx) {
    const denied = () => toolFailure('CHAT_HISTORY_SCOPE', t('server.tools', '请在当前角色的有效私聊中查询；跨会话查询须在主会话引用用户本轮的明确请求。'))
    if (ctx.channel !== 'desktop' || ctx.taskId || ctx.realmId ||
      (ctx.capabilityScope && ctx.capabilityScope !== 'default') ||
      ctx.generation === undefined || ctx.interactionMode === 'minimal' || ctx.interactionMode === 'solo') return denied()
    const input = inputSchema.safeParse(args)
    if (!input.success) return toolFailure('CHAT_HISTORY_ARGUMENTS', t('server.tools', '请提供关键词、单日或有效的起止日期，并核对查询范围。'))
    if (input.data.scope === 'agent' && ctx.requestedBy !== 'user') return denied()
    let calendar: Intl.DateTimeFormat
    try {
      calendar = new Intl.DateTimeFormat('en-CA', {
        timeZone: input.data.time_zone, year: 'numeric', month: '2-digit', day: '2-digit',
      })
    } catch {
      return toolFailure('CHAT_HISTORY_TIME_ZONE', t('server.tools', '请使用有效的 IANA 时区。'))
    }
    if (!history) return toolFailure('CHAT_HISTORY_UNAVAILABLE', t('server.tools', '聊天记录查询尚未就绪。'))
    ctx.signal?.throwIfAborted()
    const results = history.search({
      agentId: ctx.agentId, threadId: ctx.threadId, generation: ctx.generation,
      turn: ctx.pairId, scope: input.data.scope, userRequest: input.data.user_request,
      keyword: input.data.keyword, from: input.data.date ?? input.data.from,
      to: input.data.date ?? input.data.to, limit: input.data.limit,
      beforeMessageId: input.data.before_message_id, calendar,
    })
    return results ? toolSuccess(JSON.stringify(results)) : denied()
  },
}
