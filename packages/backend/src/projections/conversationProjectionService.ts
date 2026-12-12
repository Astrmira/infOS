import { t as __t } from '../lib/i18n'
import type {
  ConversationMessageProjection,
  ConversationProjectionSnapshot,
  KernelEventEnvelope,
  SurfaceDescriptor,
} from '@infos/shared'
import type { ThreadInfo, ThreadService } from '../services/thread/threadService'
import type { ApprovalService } from '../services/execution/approvalService'
import type { AgentInputService } from '../services/execution/agentInputService'
import type { AttachmentService } from '../services/attachment/attachmentService'

import { ConversationSurfaceProjector } from './conversationSurfaceProjector'
import { splitSpokenReply } from '../nit/spokenReplyFilter'
import { parseAutomaticApproval } from '@infos/shared'

interface CachedProjection {
  snapshot: ConversationProjectionSnapshot
  terminal?: { queueId: string; operationId: string }
  /** 与队列观察共用的持久历史版本。 */
  stamp: string
}

type ProjectionThread = Pick<ThreadInfo, 'id' | 'generation' | 'historyRevision' | 'messageCount' | 'lastMessageAt'>

const MAX_CACHED_THREADS = 32

function parseMetadata(json: string): Record<string, unknown> {
  try {
    const value = JSON.parse(json)
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  } catch {
    return {}
  }
}

export function conversationHistoryVersion(thread: ProjectionThread): string {
  return `${thread.generation}:${thread.historyRevision ?? 0}:${thread.messageCount}:${thread.lastMessageAt ?? ''}`
}

/**
 * Conversation 的可重建读模型。
 *
 * 权威数据仍来自 Thread/Attachment 领域表；Outbox 事件只负责使缓存失效。
 */
export class ConversationProjectionService {
  private readonly cache = new Map<string, CachedProjection>()
  private readonly builds = new Map<string, symbol>()
  private readonly processedEvents = new Set<string>()
  private readonly surfaceProjector = new ConversationSurfaceProjector()

  constructor(
    private readonly threadService: ThreadService,
    private readonly attachmentService: AttachmentService,
    private readonly approvalService?: ApprovalService,
    private readonly agentInputService?: AgentInputService,
  ) {}

  consume(event: KernelEventEnvelope<string, unknown>): void {
    if (this.processedEvents.has(event.eventId)) return
    this.processedEvents.add(event.eventId)
    if (this.processedEvents.size > 10_000)
      this.processedEvents.delete(this.processedEvents.values().next().value!)
    if (event.type !== 'conversation.message.committed' && event.type !== 'conversation.execution.settled') return
    const payload = event.payload as { threadId?: string }
    if (!payload.threadId) return
    this.invalidate(payload.threadId)
  }

  async getSnapshot(
    threadId: string,
    options: { beforeCursor?: string; pageSize?: number } = {},
  ): Promise<ConversationProjectionSnapshot> {
    const pageSize = Math.min(100, Math.max(1, options.pageSize ?? 60))
    const beforeMessageId = options.beforeCursor ? Number(options.beforeCursor) : undefined
    const useCache = beforeMessageId === undefined && pageSize === 60
    const thread = await this.threadService.getThread(threadId)
    if (!thread) throw new Error(`Conversation Projection 找不到 Thread: ${threadId}`)
    // 在提交事件抵达前，落盘的输入、原地编辑和过程记录撤下也应使旧缓存失效。
    const cached = beforeMessageId === undefined ? this.cache.get(threadId) : undefined
    const stamp = conversationHistoryVersion(thread)
    if (cached && cached.stamp === stamp && cached.snapshot.threadGeneration === thread.generation &&
        (useCache || (!cached.snapshot.hasMoreBefore && thread.messageCount <= pageSize))) {
      this.cache.delete(threadId)
      this.cache.set(threadId, cached)
      return useCache ? cached.snapshot : { ...cached.snapshot, pageSize }
    }
    if (!useCache) return this.buildSnapshot(thread, pageSize, beforeMessageId)
    const ticket = Symbol()
    this.builds.set(threadId, ticket)
    try {
      const snapshot = await this.buildSnapshot(thread, pageSize)
      // 历史变更或新的读取可能已发生，被取代的读取只回复原请求。
      if (this.builds.get(threadId) === ticket) {
        this.cache.delete(threadId)
        this.cache.set(threadId, { snapshot, stamp })
        if (this.cache.size > MAX_CACHED_THREADS) this.cache.delete(this.cache.keys().next().value!)
      }
      return snapshot
    } finally {
      if (this.builds.get(threadId) === ticket) this.builds.delete(threadId)
    }
  }

  private async buildSnapshot(thread: ThreadInfo, pageSize: number, beforeMessageId?: number): Promise<ConversationProjectionSnapshot> {
    const threadId = thread.id
    const result = await this.threadService.listMessages({
      threadId,
      beforeMessageId: Number.isSafeInteger(beforeMessageId) ? beforeMessageId : undefined,
      pageSize,
    })
    const ordered = [...result.items].reverse()
    const displayExecution = (message: typeof ordered[number]) => message.executionId ??
      (message.role === 'user' && message.publicationId?.endsWith(':input') ? message.publicationId.slice(0, -6) : undefined)
    const rows = thread.threadKind === 'main'
      ? this.threadService.conversations.forProjection(threadId, thread.generation,
          [...new Set(ordered.flatMap((message) => displayExecution(message) ?? []))],
          ordered[0]?.timestamp ? new Date(ordered[0].timestamp).toISOString() : undefined,
          beforeMessageId && ordered.at(-1)?.timestamp ? new Date(ordered.at(-1)!.timestamp).toISOString() : undefined)
      : []
    const executions = rows.map(row => ({ ...row, metadata: parseMetadata(row.metadataJson) }))
    const pendingExecutions = new Set(executions.filter((run) => run.status === 'running').map((run) => run.id))
    const traces = new Map<number, Record<string, unknown>>()
    const timelineGroups = new Map<string, string>()
    const publications = executions.length
      ? this.threadService.conversations.lastPublicationIds(executions.map(run => run.id))
      : new Map<string, number>()
    const processPositions = new Map<string, number>()
    const separateProcess = (status: string) => ['failed', 'interrupted', 'paused'].includes(status)
    for (const execution of executions) {
      const metadata = execution.metadata
      if (typeof metadata.timelineGroupId === 'string') timelineGroups.set(execution.id, metadata.timelineGroupId)
      const last = publications.get(execution.id)
      if (last && !separateProcess(execution.status)) traces.set(last, { ...metadata,
        kernelExecutionId: execution.kernelExecutionId, settled: execution.completedAt !== null })
    }
    const attachments = await this.attachmentService.listForMessages(
      ordered.map((message) => message.id),
    )
    const messages = ordered.map<ConversationMessageProjection>((message) => {
      const trace = traces.get(message.id)
      let metadata = parseMetadata(message.metadataJson)
      if (trace) {
        metadata = { ...metadata, ...trace, spokenReply: metadata.spokenReply }
        if (Array.isArray(metadata.contentBlocks)) metadata.contentBlocks = metadata.contentBlocks.filter(
          block => block && (block.kind !== 'narration' || block.phase !== 'final'),
        )
        message = { ...message, rawContent: String(trace.rawContent ?? '') }
      }
      const parsed = message.role === 'assistant' ? splitSpokenReply(message.content) : undefined
      const resources = attachments.get(message.id) ?? []
      if (message.role === 'user' && Array.isArray(metadata.attachments) && resources.length > 1) {
        // 快照只决定顺序，附件是否仍然有效由绑定表决定。
        const order = metadata.attachments.map(item => item?.id)
        const position = (id: string) => order.includes(id) ? order.indexOf(id) : order.length
        resources.sort((a, b) => position(a.id) - position(b.id))
      }
      return {
        messageId: String(message.id),
        threadId: message.threadId,
        role: message.role,
        content: parsed?.content ?? message.content,
        spokenReply:
          this.parseSpokenReply(metadata) || parsed?.spokenReply || undefined,
        rawContent: message.rawContent,
        pairId: message.pairId,
        publicationId: message.publicationId,
        executionId: message.executionId,
        timelineGroupId: timelineGroups.get(displayExecution(message) ?? ''),
        executionPending: message.role === 'assistant' && message.executionId && pendingExecutions.has(message.executionId) ? true : undefined,
        sourceMessages: this.parseSourceMessages(metadata),
        senderId: message.senderId,
        agentId: message.agentId,
        revision: message.revision,
        imageTranscription: this.isImageTranscription(metadata),
        status: message.status,
        failureMessage: this.parseFailureMessage(metadata),
        executionPause: this.parseExecutionPause(metadata),
        timestamp: message.timestamp,
        outputTokens: this.parseOutputTokens(metadata),
        generationStats: this.parseGenerationStats(metadata),
        contentBlocks: this.parseContentBlocks(metadata),
        toolCalls: this.parseToolCalls(metadata),
        attachments: resources.map((item) => ({
          id: item.id,
          kind: item.kind,
          name: item.originalName,
          mimeType: item.mimeType,
          sizeBytes: item.sizeBytes,
          caption: item.caption,
          origin: item.origin,
        })),
      }
    })
    for (const execution of executions) {
      const last = publications.get(execution.id)
      if (last && !separateProcess(execution.status)) continue
      const details = execution.metadata
      if (details.historyRecordHidden || (!last && !separateProcess(execution.status) &&
          Array.isArray(details.publicationRevisions) && details.publicationRevisions.length)) continue
      if (!separateProcess(execution.status) && !(Array.isArray(details.contentBlocks) && details.contentBlocks.length) &&
          !(Array.isArray(details.toolCalls) && details.toolCalls.length)) continue
      const sources = JSON.parse(execution.inputSourcesJson) as import('@infos/shared').ConversationSource[]
      const previous = ordered.filter((message) => new Date(message.timestamp).getTime() <= new Date(execution.startedAt).getTime()).at(-1)?.id ?? 0
      processPositions.set(`execution:${execution.id}`, (last ?? Math.max(previous, ...sources.map((source) => source.messageId))) + 0.5)
      messages.push({
        messageId: `execution:${execution.id}`, threadId, role: 'assistant', content: '',
        executionRecord: true, executionId: execution.id, agentId: thread.agentId,
        sourceMessages: sources, revision: 1, imageTranscription: false,
        status: execution.status, timestamp: execution.completedAt ?? execution.startedAt,
        rawContent: typeof details.rawContent === 'string' ? details.rawContent : undefined,
        failureMessage: this.parseFailureMessage(details),
        executionPause: this.parseExecutionPause(details),
        generationStats: this.parseGenerationStats(details),
        contentBlocks: this.parseContentBlocks(details).map((block) => block.kind === 'narration'
          ? { ...block, phase: 'progress' as const } : block),
        toolCalls: this.parseToolCalls(details), attachments: [],
      })
    }
    messages.sort((left, right) => (processPositions.get(left.messageId) ?? Number(left.messageId)) -
      (processPositions.get(right.messageId) ?? Number(right.messageId)))
    const surfaces: SurfaceDescriptor[] = messages.map((message) => ({
      ...this.surfaceProjector.projectMessage(message, message.agentId ?? thread.agentId),
      processCollapsed: thread.threadKind === 'main' && message.role === 'assistant',
      threadGeneration: thread.generation,
      executionId: executions.find((execution) => execution.id === message.executionId)?.kernelExecutionId ?? undefined,
      revision: message.revision + (traces.get(Number(message.messageId))?.settled ? 1 : 0),
    }))
    const approvals = (this.approvalService?.list({ status: 'pending' }) ?? []).filter(
      (approval) => approval.threadId === threadId && !approval.taskId,
    )
    for (const approval of approvals) {
      surfaces.push({
        surfaceId: `conversation-approval:${approval.id}` as import('@infos/shared').SurfaceId,
        generation: `conversation-approval:${approval.id}`,
        threadId,
        principalId: approval.agentId,
        revision: 1,
        sequence: 0,
        state: 'committed',
        nodes: [
          {
            nodeId:
              `conversation-approval:${approval.id}:approval` as import('@infos/shared').SurfaceNodeId,
            kind: 'approval',
            lifecycle: 'interactive',
            revision: 1,
            props: {
              approvalId: approval.id,
              principalId: approval.agentId,
              threadId,
              toolName: approval.toolName,
              title: approval.reason,
              summary: approval.argsSummary,
              riskLevel: approval.riskLevel,
            },
          },
        ],
      })
    }
    for (const input of this.agentInputService?.list({ status: 'pending', threadId }) ?? []) {
      if (input.taskId) continue
      surfaces.push({
        surfaceId: `conversation-input:${input.id}` as import('@infos/shared').SurfaceId,
        generation: `conversation-input:${input.id}`,
        threadId,
        principalId: input.agentId,
        revision: 1,
        sequence: 0,
        state: 'committed',
        nodes: [
          {
            nodeId: `conversation-input:${input.id}:input` as import('@infos/shared').SurfaceNodeId,
            kind: 'input',
            lifecycle: 'interactive',
            revision: 1,
            props: {
              inputId: input.id,
              inputKind: 'agent_question',
              principalId: input.agentId,
              title: __t('server.projections', '想问问你'),
              question: input.question,
              questions: input.questions,
              context:
                input.context || input.responseMessage
                  ? { message: [input.context, input.responseMessage].filter(Boolean).join('\n') }
                  : null,
              options: input.options,
              allowFreeText: input.allowFreeText,
              required: input.required,
              actions: input.required
                ? [
                    {
                      id: 'answer',
                      label: __t('server.projections', '回答并继续'),
                      tone: 'primary',
                    },
                  ]
                : [
                    { id: 'skip', label: __t('server.projections', '暂时跳过'), tone: 'neutral' },
                    {
                      id: 'answer',
                      label: __t('server.projections', '回答并继续'),
                      tone: 'primary',
                    },
                  ],
            },
          },
        ],
      })
    }
    const snapshot: ConversationProjectionSnapshot = {
      threadGeneration: thread.generation,
      historyRevision: thread.historyRevision,
      historyVersion: conversationHistoryVersion(thread),
      protocolVersion: 1,
      threadId,
      principalId: thread.agentId,
      revision: ordered.reduce(
        (revision, message) => revision + message.id,
        result.total + executions.filter((execution) => execution.completedAt !== null).length,
      ),
      generatedAt: new Date().toISOString(),
      messages,
      surfaces,
      totalMessages: result.total,
      deletedMessageIds: thread.threadKind === 'main' ? this.threadService.getDeletedMessageIds(threadId).map(String) : undefined,
      pageSize,
      hasMoreBefore: result.hasMoreBefore,
      beforeCursor: ordered[0] ? String(ordered[0].id) : undefined,
    }
    await this.threadService.assertGeneration(threadId, thread.generation)
    return snapshot
  }

  invalidate(threadId: string): void {
    this.builds.delete(threadId)
    this.cache.delete(threadId)
  }

  recordQueueTerminal(snapshot: ConversationProjectionSnapshot, queueId: string, operationId: string): void {
    const cached = this.cache.get(snapshot.threadId)
    if (cached?.snapshot === snapshot) cached.terminal = { queueId, operationId }
  }

  /** 首屏可以比终态页更短，只有读取前后结算身份与历史版本均未改变，才能一并确认。 */
  async getOpeningPage(thread: ProjectionThread, options: { beforeCursor?: string; pageSize?: number } = {}) {
    const terminal = options.beforeCursor ? undefined : this.currentQueueTerminal(thread)
    const projection = await this.getSnapshot(thread.id, options)
    const terminalOperationId = terminal && projection.historyVersion === conversationHistoryVersion(thread) &&
      this.currentQueueTerminal(thread) === terminal ? terminal : undefined
    return { projection, terminalOperationId }
  }

  currentQueueTerminal(
    thread: ProjectionThread,
    runningId?: string,
  ): string | undefined {
    const cached = this.cache.get(thread.id)
    if (cached?.terminal && cached.snapshot.threadGeneration === thread.generation &&
        cached.stamp === conversationHistoryVersion(thread) &&
        (!runningId || cached.terminal.queueId === runningId))
      return cached.terminal.operationId
  }

  private parseSpokenReply(metadata: Record<string, unknown>): string | undefined {
    const value = metadata.spokenReply
    return typeof value === 'string' && value.length <= 240 ? value : undefined
  }

  private parseExecutionPause(
    metadata: Record<string, unknown>,
  ): ConversationMessageProjection['executionPause'] {
    const value = metadata.executionPause
    if (!value || typeof value !== 'object') return undefined
    const { kind, code, message, toolName, callId, pausedAt } = value as Record<string, unknown>
    if (kind !== 'desktop' || typeof code !== 'string' || typeof message !== 'string' ||
        typeof toolName !== 'string' || typeof callId !== 'string' || typeof pausedAt !== 'string') return undefined
    return { kind, code, message, toolName, callId, pausedAt }
  }

  private isImageTranscription(metadata: Record<string, unknown>): boolean {
    return metadata.kind === 'image_transcription'
  }

  private parseSourceMessages(metadata: Record<string, unknown>): import('@infos/shared').ConversationSource[] | undefined {
    const value = metadata.sourceMessages
    return Array.isArray(value) ? value.filter((source) => source &&
      Number.isSafeInteger(source.messageId) && source.messageId > 0 &&
      Number.isSafeInteger(source.revision) && source.revision > 0) : undefined
  }

  private parseFailureMessage(metadata: Record<string, unknown>): string | undefined {
    const parsed = metadata as { failure?: { message?: unknown }; failureMessage?: unknown }
    return typeof parsed.failure?.message === 'string' ? parsed.failure.message :
      typeof parsed.failureMessage === 'string' ? parsed.failureMessage : undefined
  }

  private parseOutputTokens(metadata: Record<string, unknown>): number | undefined {
    const parsed = metadata as { tokenUsage?: { outputTokens?: unknown } }
    const value = parsed.tokenUsage?.outputTokens
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined
  }

  private parseGenerationStats(
    metadata: Record<string, unknown>,
  ): ConversationMessageProjection['generationStats'] {
    try {
      const value = (metadata as { generationStats?: ConversationMessageProjection['generationStats'] }).generationStats
      if (
        !value ||
        !Number.isSafeInteger(value.outputTokens) ||
        value.outputTokens < 0 ||
        !Number.isFinite(value.modelDurationMs) ||
        value.modelDurationMs < 0 ||
        !Number.isSafeInteger(value.modelCalls) ||
        value.modelCalls < 1 ||
        typeof value.estimated !== 'boolean'
      )
        return undefined
      return {
        outputTokens: value.outputTokens,
        modelDurationMs: value.modelDurationMs,
        modelCalls: value.modelCalls,
        estimated: value.estimated,
      }
    } catch {
      return undefined
    }
  }

  private parseContentBlocks(metadata: Record<string, unknown>): ConversationMessageProjection['contentBlocks'] {
    try {
      const parsed = metadata as { contentBlocks?: unknown }
      if (!Array.isArray(parsed.contentBlocks)) return []
      const blocks: ConversationMessageProjection['contentBlocks'] = []
      for (const value of parsed.contentBlocks) {
        if (!value || typeof value !== 'object') continue
        const item = value as Record<string, unknown>
        const blockId = typeof item.blockId === 'string' ? item.blockId : ''
        const sequence = typeof item.sequence === 'number' ? item.sequence : 0
        const turn = typeof item.turn === 'number' ? item.turn : 0
        if (!blockId) continue
        if (item.kind === 'model_retry' && item.retry && typeof item.retry === 'object') {
          const retry = item.retry as Record<string, unknown>
          if (
            typeof retry.retryId !== 'string' ||
            typeof retry.reason !== 'string' ||
            !['waiting', 'retrying', 'recovered', 'failed', 'cancelled'].includes(
              String(retry.state),
            ) ||
            !['attempt', 'maxRetries', 'delayMs', 'startedAt', 'updatedAt'].every(
              (key) => typeof retry[key] === 'number' && Number.isFinite(retry[key]),
            )
          )
            continue
          blocks.push({
            blockId,
            sequence,
            turn,
            kind: 'model_retry',
            retry: {
              retryId: retry.retryId,
              state: retry.state as import('@infos/shared').ModelRetryInfo['state'],
              attempt: retry.attempt as number,
              maxRetries: retry.maxRetries as number,
              delayMs: retry.delayMs as number,
              reason: retry.reason,
              startedAt: retry.startedAt as number,
              updatedAt: retry.updatedAt as number,
              partialResponse: retry.partialResponse === true,
            },
          })
          continue
        }
        if (item.kind === 'thinking' && typeof item.content === 'string') {
          blocks.push({
            blockId,
            sequence,
            turn,
            kind: 'thinking',
            content: item.content,
            durationMs: typeof item.durationMs === 'number' ? item.durationMs : undefined,
          })
          continue
        }
        if (item.kind === 'native_reasoning' && typeof item.content === 'string') {
          blocks.push({
            blockId,
            sequence,
            turn,
            kind: 'native_reasoning',
            content: item.content,
            mode: item.mode === 'non_stream' ? 'non_stream' : 'stream',
            durationMs: typeof item.durationMs === 'number' ? item.durationMs : undefined,
          })
          continue
        }
        if (item.kind === 'narration' && typeof item.content === 'string') {
          blocks.push({
            blockId,
            sequence,
            turn,
            kind: 'narration',
            phase: item.phase === 'progress' ? 'progress' : 'final',
            content: item.content,
          })
          continue
        }
        if (
          item.kind !== 'tool' ||
          typeof item.callId !== 'string' ||
          typeof item.name !== 'string'
        )
          continue
        blocks.push({
          blockId,
          sequence,
          turn,
          kind: 'tool',
          callId: item.callId,
          parentCallId: typeof item.parentCallId === 'string' ? item.parentCallId : undefined,
          name: item.name,
          args: typeof item.args === 'string' ? item.args : JSON.stringify(item.args ?? {}),
          result: typeof item.result === 'string' ? item.result : undefined,
          automaticApproval: parseAutomaticApproval(item.automaticApproval),
          isError: typeof item.isError === 'boolean' ? item.isError : undefined,
          durationMs: typeof item.durationMs === 'number' ? item.durationMs : undefined,
        })
      }
      return blocks.sort((left, right) => left.sequence - right.sequence)
    } catch {
      return []
    }
  }

  private parseToolCalls(metadata: Record<string, unknown>): ConversationMessageProjection['toolCalls'] {
    try {
      const parsed = metadata as { toolCalls?: Array<Record<string, unknown>> }
      if (!Array.isArray(parsed.toolCalls)) return []
      return parsed.toolCalls
        .filter((item) => typeof item.name === 'string')
        .map((item) => ({
          callId: typeof item.callId === 'string' ? item.callId : undefined,
          parentCallId: typeof item.parentCallId === 'string' ? item.parentCallId : undefined,
          name: item.name as string,
          args: typeof item.args === 'string' ? item.args : JSON.stringify(item.args ?? {}),
          result: typeof item.result === 'string' ? item.result : undefined,
          automaticApproval: parseAutomaticApproval(item.automaticApproval),
          isError: typeof item.isError === 'boolean' ? item.isError : undefined,
          durationMs: typeof item.durationMs === 'number' ? item.durationMs : undefined,
        }))
    } catch {
      return []
    }
  }
}
