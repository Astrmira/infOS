import { t as __t } from '../i18n/index'
/**
 * useThreadStore — Thread 状态管理
 *
 * 基于 AIOS 第三阶段 Thread + ContextCompiler 架构，替代旧 useSessionStore。
 * 管理 Thread 内的消息列表、输入、生成状态等。
 * 消息列表使用 shallowRef 以避免深度响应性能问题。
 */

import type {
  ConversationMessageProjection,
  ConversationProjectionSnapshot,
  ConversationQueueSnapshot,
  InputSurfaceProps,
  InteractionMode,
  LiveContextBudget,
  StatusSurfaceProps,
  SurfaceFrame,
} from '@infos/shared'
import { resolveExecutionMode, type ExecutionMode } from '@infos/shared'
import { defineStore } from 'pinia'
import { ref, shallowRef, computed, onScopeDispose } from 'vue'
import { chatApi } from '../api/modules/chatApi'
import { agentInputsApi } from '../api/modules/agentInputsApi'
import { threadsApi } from '../api/modules/threadsApi'
import { ApiError } from '../api/errors'
import type { ThreadChannel, ThreadAttachmentInfo, ThreadInfo } from '../api/modules/threadsApi'
import { logger } from '../lib/logger'
import { useCompositorStore, type CompositorSurface } from './useCompositorStore'
import { createPendingTurnTracker } from './threadPendingTurn'
import { sameProjectionData } from '../compositor/projectionEquality'
import { mainConversationTimeline } from './mainConversationTimeline'

export interface RagFailureTrace {
  kind: 'embedding' | 'rag'
  message: string
}

/** 聊天消息（保持与旧 ChatMessage 接口兼容，避免组件迁移时改动过大） */
export interface ChatMessage {
  executionPause?: ConversationMessageProjection['executionPause']
  id: string
  role: 'user' | 'assistant' | 'system' | 'tool'
  content: string
  spokenReply?: string
  /** Assistant 原始转写，用于按需展开 Thinking 标签内容。 */
  rawContent?: string | null
  /** 时间戳 (ISO) */
  timestamp: string
  /** 对话对 ID，用于精确级联删除。 */
  pairId?: string | null
  publicationId?: string | null
  timelineGroupId?: string
  queuePreview?: boolean
  executionId?: string | null
  executionPending?: boolean
  executionRecord?: boolean
  sourceMessages?: import('@infos/shared').ConversationSource[]
  revision?: number
  /** 当前流式消息对应的 Internal Surface。 */
  surfaceId?: string
  /** 当前回复携带的 RAG 降级轨迹。 */
  ragFailureTrace?: RagFailureTrace
  /** Assistant 可见输出的总 Token。 */
  outputTokens?: number
  /** 是否正在流式生成中 */
  isStreaming?: boolean
  /** 发送者 ID (多 Agent 场景) */
  senderId?: string
  /** 用户消息附带的图片 URLs（旧字段兼容） */
  images?: string[]
  /** 持久化附件 */
  attachments?: ThreadAttachmentInfo[]
  /** 是否为持久化的图片理解文字档案。 */
  imageTranscription?: boolean
  /**
   * 发送后立即显示的用户消息（尚未出现在服务端快照里）。
   * afterId 是发送时最后一条持久消息的 ID，快照里出现更新的用户消息时由它接替。
   */
  localPending?: { afterId: number; queueId?: string; generation: number }
  /** 工具调用信息 */
  toolCalls?: Array<{
    name: string
    args: string
    callId?: string
    result?: string
    isError?: boolean
    /** 工具执行耗时（毫秒） */
    durationMs?: number
  }>
}

/** 生成状态 */
export type GenerationState =
  | 'idle'
  | 'thinking'
  | 'generating'
  | 'tool_assembling'
  | 'tool_calling'

type ThreadLoadResult =
  | { status: 'loaded'; threadId: string }
  | { status: 'superseded' }
  | { status: 'failed'; error: Error }

export const useThreadStore = defineStore('thread', () => {
  const compositor = useCompositorStore()
  // ── 状态 ──
  /** 当前 Thread ID */
  const threadId = ref<string>('')
  const threadKind = ref<'main' | 'side'>('side')
  const canFork = ref(false)
  const threadGeneration = ref(1)
  const selectedThreads = new Map<string, string>()
  function rememberThread(agent: string, id: string): void {
    selectedThreads.set(agent, id)
    try { sessionStorage.setItem(`infos:conversation:${agent}`, id) } catch { /* 窗口内仍保留选择。 */ }
  }
  /** 当前频道 */
  const channel = ref<ThreadChannel>('desktop')
  const interactionMode = ref<InteractionMode>('chat')
  const executionMode = ref<ExecutionMode>('manual')

  /** 消息列表 (shallowRef 避免深度代理) */
  const messages = shallowRef<ChatMessage[]>([])
  // 对话与工作区可能同时观察同一终态，凭据由持有消息列表的 Store 共享。
  const terminalOperations = new WeakMap<ChatMessage[], string>()
  function hasAppliedTerminal(operationId: string): boolean {
    return terminalOperations.get(messages.value) === operationId
  }

  /** 当前生成状态 */
  const generationState = ref<GenerationState>('idle')

  /** 模型调用前自动 RAG 的实时阶段文案。 */
  const ragProgressMessage = ref<string | null>(null)
  const ragFailureTrace = ref<RagFailureTrace | null>(null)

  /** 用户输入 */
  const inputText = ref('')

  /** 当前正在生成的消息 ID */
  const streamingMessageId = ref<string | null>(null)

  /** 当前 Thread 所属 Agent */
  const agentId = ref<string>('pero')

  /** 当前会话每轮模型请求的上下文占用，随 Surface 增量更新，不累计多轮消费。 */
  const liveContextBudget = computed<LiveContextBudget | null>(() => {
    let latest: LiveContextBudget | null = null
    for (const id of compositor.pinnedSurfaceIds) {
      const surface = compositor.get(id)
      if (!surface || !isConversationExecution(surface, threadId.value, agentId.value)) continue
      const status = surface.nodes.find((node) => node.kind === 'status')
      const budget = (status?.props as StatusSurfaceProps | undefined)?.contextBudget
      if (budget && (!latest || budget.updatedAt >= latest.updatedAt)) latest = budget
    }
    return latest
  })

  /** 历史记录加载状态 */
  const isLoadingHistory = ref(false)
  /** 仅描述正在切换的目标，普通刷新不触发导航动效。 */
  const navigationTarget = shallowRef<{ agentId: string; threadId?: string } | null>(null)
  const isLoadingOlderHistory = ref(false)
  const hasMoreHistory = ref(false)
  const historyCursor = ref<string | undefined>(undefined)
  const HISTORY_PAGE_SIZE = 60
  const INITIAL_PAGE_SIZE = 24

  /** 历史记录加载错误 */
  const historyError = ref<string | null>(null)
  const historyStamp = ref<string>()

  /**
   * 消息加载请求序号（非响应式）。
   * 每次 loadThreadMessages 递增；响应返回时若序号已落后，说明有更新的加载请求，
   * 直接丢弃本次结果，避免快速切换会话时旧响应覆盖新会话（竞态防护，等价于任务系统的串行链锁）。
   */
  let loadGeneration = 0
  let historyController: AbortController | undefined
  let olderRequest: symbol | undefined
  function invalidateHistoryReads(): number {
    historyController?.abort()
    historyController = undefined
    olderRequest = undefined
    isLoadingOlderHistory.value = false
    return ++loadGeneration
  }
  /** 最新 Thread 查询序号，与具体消息加载分离，避免嵌套加载互相误判过期。 */
  let latestGeneration = 0
  /** 所有最近会话入口共享请求，主窗口与聊天组件不能互相取消同一目标的初始化。 */
  const loadingLatestThreads = new Map<
    string,
    { generation: number; operation: Promise<ThreadLoadResult> }
  >()

  const {
    renderKey,
    inheritStreamingRenderKey,
    clearRenderKeys,
    adoptPendingMessages,
    beginPendingTurn,
    beginPendingRegeneration,
    cancelPendingTurn,
  } = createPendingTurnTracker({
    messages,
    threadId,
    threadKind,
    threadGeneration,
    agentId,
    streamingMessageId,
    generationState,
    ragFailureTrace,
    ragProgressMessage,
    installLocalMessageSurface,
    disposeLocalMessage: id => compositor.dispose(id),
  })

  // ── 动作 ──

  function installLocalMessageSurface(
    localId: string,
    content: string,
    attachments: import('../api/modules/attachmentsApi').AttachmentInfo[] = [],
  ): string {
    return compositor.installLocalMessage({
      localId,
      threadId: threadId.value,
      threadGeneration: threadGeneration.value,
      principalId: agentId.value,
      content,
      attachments,
    })
  }

  /** 添加消息 (触发 shallowRef 更新) */
  function addMessage(msg: ChatMessage) {
    messages.value = [...messages.value, msg]
  }

  /** 直接替换当前 Thread 消息，用于服务端历史回灌 */
  function setMessages(nextMessages: ChatMessage[]) {
    messages.value = [...nextMessages]
  }

  const sourceMessages = new WeakMap<ChatMessage, ConversationMessageProjection>()
  function reuseMessage(current: ChatMessage | undefined, item: ConversationMessageProjection) {
    if (current && current.revision === item.revision && current.content === item.content &&
        sameProjectionData(sourceMessages.get(current), item)) {
      sourceMessages.set(current, item)
      return current
    }
    const message = fromProjection(item)
    if (current?.ragFailureTrace) message.ragFailureTrace = current.ragFailureTrace
    return message
  }

  /** 将 Projection 消息映射为仅承担布局与业务操作的本地 Shell。 */
  function fromProjection(message: ConversationMessageProjection): ChatMessage {
    const shell: ChatMessage = {
      id: message.messageId,
      role: message.role,
      content: message.content,
      spokenReply: message.spokenReply,
      executionPause: message.executionPause,
      rawContent: message.rawContent,
      timestamp: message.timestamp,
      pairId: message.pairId,
      publicationId: message.publicationId,
      timelineGroupId: message.timelineGroupId,
      executionId: message.executionId,
      executionRecord: message.executionRecord,
      executionPending: message.executionPending,
      sourceMessages: message.sourceMessages,
      revision: message.revision,
      surfaceId: `conversation-message:${message.messageId}`,
      senderId: message.senderId ?? message.agentId ?? undefined,
      attachments: message.attachments.map((item) => ({
        id: item.id,
        threadId: message.threadId,
        messageId: Number(message.messageId),
        kind: item.kind as ThreadAttachmentInfo['kind'],
        originalName: item.name,
        mimeType: item.mimeType,
        sizeBytes: item.sizeBytes,
        contextPolicy: 'once',
        status: 'bound',
      })),
      imageTranscription: message.imageTranscription,
      outputTokens: message.outputTokens,
      isStreaming: false,
    }
    sourceMessages.set(shell, message)
    return shell
  }

  function isConversationExecution(surface: CompositorSurface, thread: string, agent: string): boolean {
    return surface.state === 'open' && surface.threadId === thread && surface.principalId === agent &&
      (!surface.scopeId || surface.scopeId === `conversation:${thread}`)
  }

  function openSurfaceForThread(targetThreadId: string, targetAgentId: string) {
    return [...compositor.surfaces.values()]
      .filter(surface => isConversationExecution(surface, targetThreadId, targetAgentId))
      .sort((left, right) => right.sequence - left.sequence)[0]
  }

  function generationStateFromSurface(
    surface: ReturnType<typeof openSurfaceForThread>,
  ): GenerationState {
    const status = surface?.nodes.find((node) => node.kind === 'status')
    const state = (status?.props as { state?: string } | undefined)?.state
    if (state === 'assembling') return 'tool_assembling'
    if (state === 'calling') return 'tool_calling'
    if (state === 'generating') return 'generating'
    return 'thinking'
  }

  function restoreStreamingShell(
    persisted: ChatMessage[],
    targetThreadId: string,
    targetAgentId: string,
    sameConversation: boolean,
  ): ChatMessage[] {
    const surface = openSurfaceForThread(targetThreadId, targetAgentId)
    const existing = sameConversation
      ? messages.value.find(
          (message) => message.isStreaming && (!surface || message.surfaceId === surface.surfaceId ||
            (!message.surfaceId && message.id === streamingMessageId.value)),
        )
      : undefined
    if (!surface && existing && generationState.value !== 'idle') {
      streamingMessageId.value = existing.id
      return [...persisted.filter((message) => message.id !== existing.id), existing]
    }
    if (!surface) {
      generationState.value = 'idle'
      streamingMessageId.value = null
      return persisted
    }
    const shell: ChatMessage = existing ? { ...existing, surfaceId: surface.surfaceId } : {
      id: `streaming:${surface.executionId ?? surface.surfaceId}`,
      role: 'assistant',
      content: '',
      timestamp: new Date().toISOString(),
      senderId: targetAgentId,
      surfaceId: surface.surfaceId,
      isStreaming: true,
    }
    streamingMessageId.value = shell.id
    generationState.value = generationStateFromSurface(surface)
    return [...persisted.filter((message) => message.id !== shell.id), shell]
  }

  interface CachedThreadSnapshot {
    threadId: string
    agentId: string
    channel: ThreadChannel
    threadKind: 'main' | 'side'
    canFork: boolean
    threadGeneration: number
    interactionMode: InteractionMode
    executionMode: ExecutionMode
    projection: import('@infos/shared').ConversationProjectionSnapshot
    messages: ChatMessage[]
    historyCursor: string | undefined
    hasMoreHistory: boolean
  }
  const THREAD_CACHE_LIMIT = 12
  const threadSnapshotCache = new Map<string, CachedThreadSnapshot>()

  /** 清除失效会话的快照、Surface 和窗口选择，供删除与失效恢复共用。 */
  function forgetThread(targetThreadId: string, targetAgentId: string): void {
    threadSnapshotCache.delete(targetThreadId)
    if (selectedThreads.get(targetAgentId) === targetThreadId) selectedThreads.delete(targetAgentId)
    try {
      const key = `infos:conversation:${targetAgentId}`
      if (sessionStorage.getItem(key) === targetThreadId) sessionStorage.removeItem(key)
    } catch { /* 窗口内选择已清理。 */ }
    for (const [id, surface] of compositor.surfaces)
      if (surface.threadId === targetThreadId) compositor.dispose(id)
    if (navigationTarget.value?.threadId === targetThreadId) {
      invalidateHistoryReads()
      isLoadingHistory.value = false
      navigationTarget.value = null
    }
  }

  function writeThreadCache(entry: CachedThreadSnapshot): void {
    if (entry.threadId === threadId.value) historyStamp.value = entry.projection.historyVersion
    threadSnapshotCache.delete(entry.threadId)
    threadSnapshotCache.set(entry.threadId, entry)
    while (threadSnapshotCache.size > THREAD_CACHE_LIMIT) {
      const oldest = threadSnapshotCache.keys().next().value
      if (oldest === undefined) break
      threadSnapshotCache.delete(oldest)
      if (oldest !== threadId.value) {
        compositor.disposeScope(`conversation:${oldest}`)
      }
    }
  }

  function mergeProjectionForCache(
    previous: import('@infos/shared').ConversationProjectionSnapshot | undefined,
    incoming: import('@infos/shared').ConversationProjectionSnapshot,
    retained?: ReadonlySet<string>,
  ): import('@infos/shared').ConversationProjectionSnapshot {
    if (
      !previous ||
      previous.threadId !== incoming.threadId || previous.principalId !== incoming.principalId ||
      (incoming.threadGeneration !== undefined &&
        incoming.threadGeneration !== previous.threadGeneration)
    ) {
      return incoming
    }
    const deleted = new Set(incoming.deletedMessageIds ?? [])
    const oldSurfaces = retained ? previous.surfaces.filter(item => item.messageId && retained.has(item.messageId)) : previous.surfaces
    const bySurfaceId = new Map(oldSurfaces.map((item) => [item.surfaceId, item]))
    for (const item of incoming.surfaces) bySurfaceId.set(item.surfaceId, item)
    const oldMessages = retained ? previous.messages.filter(item => retained.has(item.messageId)) : previous.messages
    const byMessageId = new Map(oldMessages.map((item) => [item.messageId, item]))
    for (const item of incoming.messages) byMessageId.set(item.messageId, item)
    for (const id of deleted) {
      byMessageId.delete(id)
      bySurfaceId.delete(`conversation-message:${id}` as import('@infos/shared').SurfaceId)
    }
    return {
      ...previous,
      ...incoming,
      messages: [...byMessageId.values()],
      surfaces: [...bySurfaceId.values()],
    }
  }

  function syncActiveThreadCache(
    incomingProjection?: import('@infos/shared').ConversationProjectionSnapshot,
    terminal = false,
  ): void {
    const activeId = threadId.value
    if (!activeId) return
    const existing = threadSnapshotCache.get(activeId)
    const projection = incomingProjection
      ? mergeProjectionForCache(existing?.projection, incomingProjection,
          terminal ? new Set(messages.value.map(message => message.id)) : undefined)
      : existing?.projection
    if (!projection) return
    cacheActiveProjection(projection)
  }

  function cacheActiveProjection(projection: ConversationProjectionSnapshot): void {
    const persisted = messages.value.filter(
      (message) => !message.isStreaming && !message.localPending,
    )
    writeThreadCache({
      threadId: projection.threadId,
      agentId: agentId.value,
      channel: channel.value,
      threadKind: threadKind.value,
      canFork: canFork.value,
      threadGeneration: threadGeneration.value,
      interactionMode: interactionMode.value,
      executionMode: executionMode.value,
      projection,
      messages: persisted,
      historyCursor: historyCursor.value,
      hasMoreHistory: hasMoreHistory.value,
    })
  }

  function applyCachedSnapshot(cached: CachedThreadSnapshot): void {
    clearRenderKeys()
    historyStamp.value = cached.projection.historyVersion
    threadId.value = cached.threadId
    threadKind.value = cached.threadKind
    canFork.value = cached.canFork
    threadGeneration.value = cached.threadGeneration
    agentId.value = cached.agentId
    channel.value = cached.channel
    interactionMode.value = cached.interactionMode
    executionMode.value = cached.executionMode
    historyCursor.value = cached.historyCursor
    hasMoreHistory.value = cached.hasMoreHistory
    historyError.value = null
    compositor.mergeSnapshot(cached.projection)
    messages.value = restoreStreamingShell(cached.messages, cached.threadId, cached.agentId, false)
  }

  /** 加载权威 Projection；过期响应、真实失败与成功具有不同结果。 */
  async function loadThreadProjection(
    nextThreadId: string,
    currentAgentId: string,
    signal?: AbortSignal,
    initial?: ConversationProjectionSnapshot & { thread: ThreadInfo; terminalOperationId?: string },
    retryGeneration = true,
  ): Promise<ThreadLoadResult> {
    if (!nextThreadId || signal?.aborted) return { status: 'superseded' }
    let sameConversation = threadId.value === nextThreadId && agentId.value === currentAgentId
    const cached = !sameConversation ? threadSnapshotCache.get(nextThreadId) : undefined
    const hydratedFromCache = Boolean(cached && cached.agentId === currentAgentId)
    if (hydratedFromCache && cached) {
      applyCachedSnapshot(cached)
      sameConversation = true
    }

    const generation = invalidateHistoryReads()
    const controller = new AbortController()
    historyController = controller
    const background = sameConversation && threadSnapshotCache.get(nextThreadId)?.threadGeneration === threadGeneration.value
    if (!background) {
      navigationTarget.value =
        threadId.value !== nextThreadId || agentId.value !== currentAgentId
          ? { agentId: currentAgentId, threadId: nextThreadId }
          : null
      isLoadingHistory.value = true
    } else {
      navigationTarget.value = null
      isLoadingHistory.value = false
    }
    historyError.value = null
    const abandon = () => {
      if (generation !== loadGeneration) return
      // 停止或替换恢复任务后，迟到的快照不能把界面重新改成执行中。
      invalidateHistoryReads()
      isLoadingHistory.value = false
      navigationTarget.value = null
    }
    signal?.addEventListener('abort', abandon, { once: true })
    try {
      const readSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)])
      const page = initial ?? (await threadsApi.getProjection(nextThreadId, {
        pageSize: sameConversation ? HISTORY_PAGE_SIZE : INITIAL_PAGE_SIZE,
        signal: readSignal, includeThread: true,
      })).data
      if (generation !== loadGeneration) return { status: 'superseded' }
      if (!page) throw new Error(__t('ui.chat', '会话数据不完整，请重新加载'))
      const { thread: includedThread, terminalOperationId, ...projection } = page
      // 新服务端随首页返回会话设置，兼容尚未更新的远程节点。
      const thread = includedThread ??
        (await threadsApi.get(nextThreadId, { page: 1, pageSize: 1, signal: readSignal })).data?.thread
      if (generation !== loadGeneration) return { status: 'superseded' }
      if (!thread) throw new Error(__t('ui.chat', '会话数据不完整，请重新加载'))
      if (projection.threadGeneration !== undefined && projection.threadGeneration !== thread.generation) {
        if (retryGeneration) return loadThreadProjection(nextThreadId, currentAgentId, signal, undefined, false)
        throw new Error(__t('ui.chat', '会话版本发生变化，请重新加载'))
      }
      if (thread.id !== nextThreadId || projection.threadId !== nextThreadId ||
          thread.agentId !== currentAgentId || projection.principalId !== currentAgentId) {
        threadSnapshotCache.delete(nextThreadId)
        throw new Error(
          `会话归属不匹配：${thread.id} 属于 ${thread.agentId}，不是 ${currentAgentId}`,
        )
      }
      const resolvedGeneration = projection.threadGeneration ?? thread.generation
      if (sameConversation && resolvedGeneration < threadGeneration.value) return { status: 'superseded' }
      sameConversation = sameConversation && resolvedGeneration === threadGeneration.value
      const resolvedExecutionMode = resolveExecutionMode(
        thread.executionMode,
        thread.autoExecuteTools,
      )
      threadId.value = thread.id
      threadKind.value = thread.threadKind
      canFork.value = thread.canFork
      threadGeneration.value = resolvedGeneration
      rememberThread(thread.agentId, thread.id)
      agentId.value = thread.agentId
      channel.value = thread.channel
      interactionMode.value = thread.interactionMode
      executionMode.value = resolvedExecutionMode
      // 持久历史不含尚未提交的回复；同步用户消息时保留同会话的实时画面。
      compositor.flush()
      const liveSurfaces = sameConversation
        ? [...compositor.surfaces.values()].filter(surface => isConversationExecution(surface, thread.id, currentAgentId))
        : []
      const previous = sameConversation ? threadSnapshotCache.get(thread.id)?.projection : undefined
      const cachedHead = previous
        ? new Map(messages.value.map(message => [message.id, message]))
        : undefined
      const projected = projection.messages.map(item => reuseMessage(cachedHead?.get(item.messageId), item))
      const retained = sameConversation ? olderPrefix(projection, projected) : []
      const nextProjection = retained.length
        ? mergeProjectionForCache(previous, projection, new Set(retained.map(message => message.id)))
        : projection
      compositor.replaceSnapshot(nextProjection)
      for (const surface of liveSurfaces) {
        const committed = projection.surfaces.some(
          (item) =>
            item.executionId && item.executionId === surface.executionId && item.state !== 'open',
        )
        if (!committed) compositor.install(surface)
      }
      if (!retained.length) {
        historyCursor.value = projection.beforeCursor
        hasMoreHistory.value = projection.hasMoreBefore ?? false
      } else if (!retained.some(message => message.id === historyCursor.value)) {
        historyCursor.value = retained.find(message => !message.executionRecord)?.id ?? projection.beforeCursor
      }
      const persisted = [...retained, ...projected]
      writeThreadCache({
        threadId: thread.id,
        agentId: thread.agentId,
        channel: thread.channel,
        threadKind: thread.threadKind,
        canFork: thread.canFork,
        threadGeneration: resolvedGeneration,
        interactionMode: thread.interactionMode,
        executionMode: resolvedExecutionMode,
        projection: nextProjection,
        messages: persisted,
        historyCursor: historyCursor.value,
        hasMoreHistory: hasMoreHistory.value,
      })
      // 回合进行中，快照还没包含的本地用户消息要留在原位，排在「正在思考」占位之前。
      const pending = sameConversation
        ? adoptPendingMessages(persisted, generationState.value !== 'idle')
        : []
      messages.value = restoreStreamingShell(
        [...persisted, ...pending],
        thread.id,
        thread.agentId,
        sameConversation,
      )
      if (terminalOperationId && !pending.length && !streamingMessageId.value)
        terminalOperations.set(messages.value, terminalOperationId)
      return { status: 'loaded', threadId: thread.id }
    } catch (err) {
      if (generation !== loadGeneration) return { status: 'superseded' }
      const error = err instanceof Error ? err : new Error(String(err))
      if (!hydratedFromCache) historyError.value = error.message
      logger.error('ThreadStore', __t('logs.frontend.useThreadStore', 'Thread 消息加载失败'), error)
      return { status: 'failed', error }
    } finally {
      signal?.removeEventListener('abort', abandon)
      if (historyController === controller) historyController = undefined
      if (generation === loadGeneration) {
        isLoadingHistory.value = false
        navigationTarget.value = null
      }
    }
  }

  /** 显式选择历史会话时，取消尚未完成的最近会话恢复。 */
  async function loadThreadMessages(
    nextThreadId: string,
    currentAgentId: string,
    signal?: AbortSignal,
  ) {
    if (!nextThreadId) return { status: 'superseded' } as const
    latestGeneration++
    return loadThreadProjection(nextThreadId, currentAgentId, signal)
  }

  async function loadOlderMessages(): Promise<number> {
    if (!threadId.value || isLoadingHistory.value || navigationTarget.value || !hasMoreHistory.value || isLoadingOlderHistory.value) return 0
    const requestGeneration = loadGeneration
    const cursor = historyCursor.value
    const request = olderRequest = Symbol()
    isLoadingOlderHistory.value = true
    try {
      const response = await threadsApi.getProjection(threadId.value, {
        beforeCursor: cursor,
        pageSize: HISTORY_PAGE_SIZE,
      })
      const projection = response.data
      if (requestGeneration !== loadGeneration || cursor !== historyCursor.value || !projection ||
          projection.threadId !== threadId.value || projection.principalId !== agentId.value) return 0
      if (projection.threadGeneration !== undefined && projection.threadGeneration !== threadGeneration.value) return 0
      const head = threadSnapshotCache.get(projection.threadId)?.projection
      if (head?.historyRevision !== undefined && projection.historyRevision !== undefined &&
          projection.historyRevision !== head.historyRevision) return 0
      const existing = new Set(messages.value.map(message => message.id))
      const additions = projection.messages.filter(message => !existing.has(message.messageId))
      const addedIds = new Set(additions.map(message => message.messageId))
      // 历史补页只提供缺失的消息。交互请求和执行终态始终以首页或实时帧为准。
      const older = { ...projection, messages: additions,
        surfaces: projection.surfaces.filter(surface => surface.messageId && addedIds.has(surface.messageId)) }
      compositor.mergeSnapshot(older)
      const terminalId = terminalOperations.get(messages.value)
      messages.value = [...additions.map(fromProjection), ...messages.value]
      if (terminalId) terminalOperations.set(messages.value, terminalId)
      historyCursor.value = projection.beforeCursor
      hasMoreHistory.value = projection.hasMoreBefore ?? false
      cacheActiveProjection(head ? {
        ...head,
        messages: [...older.messages, ...head.messages],
        surfaces: [...older.surfaces, ...head.surfaces],
      } : older)
      return additions.length
    } catch (error) {
      logger.error('ThreadStore', __t('logs.frontend.useThreadStore', '更早历史加载失败'), error)
      return 0
    } finally {
      if (olderRequest === request) isLoadingOlderHistory.value = false
    }
  }

  /** 加载指定 Agent / Channel 的最新 Thread（命中本地快照时 0ms 秒开并静默校准，消除串行预检往返） */
  function loadLatestThread(
    currentAgentId: string,
    nextChannel: ThreadChannel = 'desktop',
  ): Promise<ThreadLoadResult> {
    const key = `${currentAgentId}:${nextChannel}`
    const pending = loadingLatestThreads.get(key)
    if (pending?.generation === latestGeneration) return pending.operation

    let selected = selectedThreads.get(currentAgentId)
    try {
      selected ??= sessionStorage.getItem(`infos:conversation:${currentAgentId}`) ?? undefined
    } catch {
      /* 使用窗口内选择。 */
    }
    const cached = selected ? threadSnapshotCache.get(selected) : undefined
    const hydratedFromCache = Boolean(
      cached && cached.agentId === currentAgentId && cached.channel === nextChannel,
    )

    if (hydratedFromCache && cached) {
      latestGeneration++
      invalidateHistoryReads()
      applyCachedSnapshot(cached)
      navigationTarget.value = null
      isLoadingHistory.value = false
    } else {
      // 未命中缓存时清除旧 Thread，禁止 UI 在异步窗口内形成“新 Agent + 旧 Thread”。
      clearThread()
      agentId.value = currentAgentId
      navigationTarget.value = { agentId: currentAgentId }
      channel.value = nextChannel
      isLoadingHistory.value = true
      historyError.value = null
    }
    const generation = latestGeneration
    const operation = (async (): Promise<ThreadLoadResult> => {
      try {
        if (selected) {
          const directResult = await loadThreadProjection(selected, currentAgentId)
          if (generation !== latestGeneration) return { status: 'superseded' }
          if (directResult.status === 'loaded') return directResult
          if (directResult.status === 'superseded') return directResult
          const isStaleSelection =
            (directResult.error instanceof ApiError && directResult.error.code === 'NOT_FOUND') ||
            directResult.error.message.startsWith('会话归属不匹配')
          if (!isStaleSelection) return directResult
          // 若所记历史会话已不存在或归属变更，清除失效记忆并回退至服务端最新会话
          forgetThread(selected, currentAgentId)
          historyError.value = null
        }
        const controller = new AbortController()
        historyController = controller
        const data = (await threadsApi.getLatest({
          agentId: currentAgentId, channel: nextChannel, includeProjection: true,
          projectionPageSize: INITIAL_PAGE_SIZE,
        }, AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)])).finally(() => {
          if (historyController === controller) historyController = undefined
        })).data
        const latest = data?.thread
        if (generation !== latestGeneration) return { status: 'superseded' }
        if (!latest) throw new Error('服务端未返回最近会话')
        if (latest.agentId !== currentAgentId) throw new Error('服务端返回了其他 Agent 的最新会话')

        channel.value = latest.channel || nextChannel
        const result = await loadThreadProjection(latest.id, currentAgentId, undefined,
          data?.projection ? { ...data.projection, thread: latest, terminalOperationId: data.terminalOperationId } : undefined)
        if (generation !== latestGeneration) return { status: 'superseded' }
        return result
      } catch (err) {
        if (generation !== latestGeneration) return { status: 'superseded' }
        const error = err instanceof Error ? err : new Error(String(err))
        if (!hydratedFromCache) historyError.value = error.message
        logger.error(
          'ThreadStore',
          __t('logs.frontend.useThreadStore', '最新 Thread 加载失败'),
          error,
        )
        return { status: 'failed', error }
      } finally {
        if (generation === latestGeneration) {
          isLoadingHistory.value = false
          navigationTarget.value = null
        }
      }
    })()
    const tracked = operation.finally(() => {
      if (loadingLatestThreads.get(key)?.operation === tracked) loadingLatestThreads.delete(key)
    })
    loadingLatestThreads.set(key, { generation, operation: tracked })
    return tracked
  }

  /** 激活指定 Agent 的最近 conversation Thread；后端在不存在时原子创建。 */
  async function ensureLatestThread(
    currentAgentId: string,
    nextChannel: ThreadChannel = 'desktop',
  ): Promise<string | null> {
    // 页面重新激活复用已经加载的会话；显式刷新仍走 loadLatestThread。
    if (
      threadId.value &&
      agentId.value === currentAgentId &&
      channel.value === nextChannel &&
      !isLoadingHistory.value &&
      !historyError.value
    )
      return threadId.value
    const result = await loadLatestThread(currentAgentId, nextChannel)
    if (result.status === 'failed') throw result.error
    if (result.status === 'superseded') return null
    return result.threadId
  }

  /** 刷新当前 Thread 消息，用服务端持久化记录校准本地消息 ID。 */
  async function refreshCurrentThread(currentAgentId = agentId.value) {
    // 审批与网络恢复触发的后台刷新不能抢占用户正在选择的会话。
    if (
      !threadId.value ||
      navigationTarget.value ||
      historyController ||
      isLoadingHistory.value ||
      currentAgentId !== agentId.value
    )
      return
    await loadThreadMessages(threadId.value, currentAgentId)
  }

  async function reconcilePendingAgentInputs(currentAgentId: string): Promise<void> {
    const target = threadId.value
    if (!target || agentId.value !== currentAgentId || navigationTarget.value || isLoadingHistory.value) return
    const generation = loadGeneration
    const { data } = await agentInputsApi.list({ status: 'pending', threadId: target, agentId: currentAgentId })
    if (!data || generation !== loadGeneration || target !== threadId.value || agentId.value !== currentAgentId) return
    const pending = new Set(data.requests.filter(request => !request.taskId).map(request => request.id))
    const displayed = new Set<string>()
    for (const surface of compositor.interactionSurfaces()) {
      if (surface.scopeId !== `conversation:${target}` || surface.principalId !== currentAgentId) continue
      for (const node of surface.nodes) {
        if (node.kind !== 'input' || node.lifecycle !== 'interactive') continue
        const input = node.props as InputSurfaceProps
        if (input.inputKind === 'agent_question') displayed.add(input.inputId)
      }
    }
    if (pending.size !== displayed.size || [...pending].some(id => !displayed.has(id)))
      await refreshCurrentThread(currentAgentId)
  }

  function mergeProjectionMessages(snapshot: ConversationProjectionSnapshot): ChatMessage[] {
    const existing = new Map<string, ChatMessage>(
      messages.value.map((message) => [message.id, message]),
    )
    const deleted = new Set(snapshot.deletedMessageIds ?? [])
    const projected = snapshot.messages.map(item => reuseMessage(existing.get(item.messageId), item))
    adoptPendingMessages(projected, false)
    const retained = olderPrefix(snapshot, projected)
    return [...retained, ...projected.filter(message => !deleted.has(message.id))]
  }

  function olderPrefix(
    snapshot: import('@infos/shared').ConversationProjectionSnapshot,
    projected: ChatMessage[],
  ): ChatMessage[] {
    const firstProjectedId = snapshot.beforeCursor ?? projected.find(message => !message.executionRecord)?.id
    // 首页与本地历史无交集时，从新的首页游标继续补页，避免把断线期间的空档拼成连续历史。
    if (snapshot.hasMoreBefore === false || !firstProjectedId) return []
    const first = messages.value.findIndex(message => message.id === firstProjectedId)
    if (first <= 0) return []
    const prefix = messages.value.slice(0, first)
    const deleted = new Set(snapshot.deletedMessageIds ?? [])
    const previous = threadSnapshotCache.get(snapshot.threadId)?.projection
    // 原地编辑可能位于首页之前，旧页需要按新的分页游标重新取得。
    if (snapshot.historyRevision !== undefined && previous?.historyRevision !== snapshot.historyRevision) return []
    const previousTotal = previous?.totalMessages
    if (previousTotal !== undefined && snapshot.totalMessages !== undefined) {
      const previousTail = messages.value.slice(first).filter(message =>
        !message.executionRecord && !message.isStreaming && !message.localPending).length
      const removed = prefix.filter(message => !message.executionRecord && deleted.has(message.id)).length
      const newTail = projected.filter(message => !message.executionRecord).length
      // 侧会话跨端撤回未必附带旧页的删除 ID。锚点前的总数有出入时必须重新补页。
      if (previousTotal - previousTail - removed !== snapshot.totalMessages - newTail) return []
    }
    const excluded = new Set([...projected.map(item => item.id), ...deleted])
    return prefix.filter(message => !message.isStreaming && !message.localPending && !excluded.has(message.id))
  }

  function applyProjection(snapshot: import('@infos/shared').ConversationProjectionSnapshot): void {
    if (snapshot.threadId !== threadId.value || snapshot.principalId !== agentId.value) {
      threadSnapshotCache.delete(snapshot.threadId)
      return
    }
    if (snapshot.threadGeneration !== undefined && snapshot.threadGeneration < threadGeneration.value) return
    if (snapshot.threadGeneration !== undefined && snapshot.threadGeneration > threadGeneration.value) {
      messages.value = []
      threadGeneration.value = snapshot.threadGeneration
    }
    // 删除确认优先于在途的旧首页与历史补页。
    if (!navigationTarget.value) {
      invalidateHistoryReads()
      isLoadingHistory.value = false
    }
    compositor.mergeSnapshot(snapshot, true)
    messages.value = mergeProjectionMessages(snapshot)
    updateHistoryCursor(snapshot)
    syncActiveThreadCache(snapshot, true)
  }

  function updateHistoryCursor(snapshot: import('@infos/shared').ConversationProjectionSnapshot): void {
    historyCursor.value = messages.value.find((message) => !message.executionRecord)?.id
    const formalCount = messages.value.filter((message) => !message.executionRecord).length
    hasMoreHistory.value = snapshot.hasMoreBefore !== false &&
      (snapshot.totalMessages === undefined ? Boolean(snapshot.hasMoreBefore) : formalCount < snapshot.totalMessages)
  }

  /** 应用实时 Surface 帧，并在 commit 时把临时消息原子归一为持久消息 Shell。 */
  function applySurfaceFrame(frame: SurfaceFrame): void {
    const owner =
      frame.operation.type === 'surface.open'
        ? frame.operation
        : frame.operation.type === 'surface.commit' || frame.operation.type === 'surface.publish' || frame.operation.type === 'surface.settled'
          ? frame.operation.snapshot
          : compositor.get(frame.surfaceId)
    if (owner?.threadId === threadId.value && owner.principalId !== agentId.value) return
    if (frame.threadId === threadId.value && frame.threadGeneration !== undefined) {
      if (frame.threadGeneration < threadGeneration.value) return
      if (frame.threadGeneration > threadGeneration.value) {
        messages.value = []
        threadGeneration.value = frame.threadGeneration
        threadSnapshotCache.delete(frame.threadId)
        compositor.invalidateThreadGeneration(frame.threadId, frame.threadGeneration)
      }
    }
    if ('snapshot' in frame.operation && owner?.threadId === threadId.value) {
      const previous = threadSnapshotCache.get(owner.threadId)?.projection
      if (previous?.threadGeneration === frame.operation.snapshot.threadGeneration && previous?.deletedMessageIds?.length) {
        // 撤回前生成的迟到快照仍含已删消息，交给队列从最新历史恢复。
        const removed = new Set(previous.deletedMessageIds)
        if (frame.operation.snapshot.messages.some((message) => removed.has(message.messageId))) return
      }
    }
    if ((frame.operation.type === 'surface.commit' || frame.operation.type === 'surface.settled') &&
        owner?.threadId === threadId.value && owner.principalId === agentId.value && hasAppliedTerminal(frame.operationId)) return
    if ('snapshot' in frame.operation && owner?.threadId === threadId.value && !navigationTarget.value) {
      invalidateHistoryReads()
      isLoadingHistory.value = false
    }
    compositor.enqueue(frame)
    if (!owner || owner.threadId !== threadId.value || owner.principalId !== agentId.value) {
      if (
        owner &&
        (frame.operation.type === 'surface.commit' ||
          frame.operation.type === 'surface.publish' ||
          frame.operation.type === 'surface.settled')
      ) {
        threadSnapshotCache.delete(owner.threadId)
      }
      return
    }
    if (frame.operation.type === 'surface.open') {
      terminalOperations.delete(messages.value)
      if (!streamingMessageId.value) return
      messages.value = messages.value.map((message) =>
        message.id === streamingMessageId.value
          ? { ...message, surfaceId: frame.surfaceId }
          : message,
      )
      return
    }
    if (frame.operation.type === 'surface.publish') {
      const shell = messages.value.find((message) => message.id === streamingMessageId.value)
      compositor.mergeSnapshot(frame.operation.snapshot)
      const published = mergeProjectionMessages(frame.operation.snapshot)
      messages.value = shell?.isStreaming ? [...published, shell] : published
      syncActiveThreadCache(frame.operation.snapshot)
      return
    }
    if (frame.operation.type === 'surface.fail') terminalOperations.delete(messages.value)
    if (frame.operation.type !== 'surface.commit' && frame.operation.type !== 'surface.settled') return
    const snapshot = frame.operation.snapshot
    if (snapshot.threadGeneration !== undefined && snapshot.threadGeneration !== threadGeneration.value) return
    const committedMessageId = frame.operation.type === 'surface.commit' ? frame.operation.message.messageId : undefined
    if (committedMessageId) inheritStreamingRenderKey(committedMessageId)
    compositor.mergeSnapshot(snapshot, true)
    messages.value = mergeProjectionMessages(snapshot)
    if (committedMessageId && ragFailureTrace.value) {
      const failure = { ...ragFailureTrace.value }
      messages.value = messages.value.map((message) =>
        message.id === committedMessageId ? { ...message, ragFailureTrace: failure } : message,
      )
    }
    if (committedMessageId) streamingMessageId.value = committedMessageId
    updateHistoryCursor(snapshot)
    syncActiveThreadCache(snapshot, true)
    terminalOperations.set(messages.value, frame.operationId)
  }

  function setRagProgress(message: string | null): void {
    ragProgressMessage.value = message
  }

  function setRagFailure(trace: RagFailureTrace | null): void {
    ragFailureTrace.value = trace
  }

  /** 没收到失败帧时，也在当前消息上直接显示错误，不依赖历史回灌成功。 */
  function failStreaming(code: string, message: string): void {
    compositor.flush()
    const id = streamingMessageId.value
    const shell = messages.value.find((item) => item.id === id)
    if (!shell) return
    const existing = compositor.get(shell.surfaceId)
    const surfaceId = (shell.surfaceId ??
      `local-error:${shell.id}`) as import('@infos/shared').SurfaceId
    compositor.install({
      surfaceId,
      threadGeneration: threadGeneration.value,
      generation: existing?.generation ?? `local:${shell.id}`,
      threadId: threadId.value,
      principalId: agentId.value,
      revision: (existing?.revision ?? 0) + 1,
      sequence: existing?.sequence ?? 0,
      state: 'failed',
      processCollapsed: existing?.processCollapsed ?? (threadKind.value === 'main'),
      nodes: [
        ...(existing?.nodes.filter((node) => node.kind !== 'status' && node.kind !== 'error') ??
          []),
        {
          nodeId: `${surfaceId}:error` as import('@infos/shared').SurfaceNodeId,
          kind: 'error',
          lifecycle: 'stable',
          revision: 1,
          props: { code, message },
        },
      ],
    })
    messages.value = messages.value.map((item) => (item.id === id ? { ...item, surfaceId } : item))
  }

  /** 完成流式生成 */
  function finishStreaming() {
    compositor.flush()
    const list = messages.value
    if (list.at(-1)?.isStreaming) {
      const last = list[list.length - 1]!
      const updated = { ...last, isStreaming: false }
      messages.value = [...list.slice(0, -1), updated]
    }

    generationState.value = 'idle'
    ragProgressMessage.value = null
    ragFailureTrace.value = null
    streamingMessageId.value = null
  }

  /** 清空当前 Thread */
  function clearThread() {
    latestGeneration++
    invalidateHistoryReads()
    isLoadingHistory.value = false
    navigationTarget.value = null
    messages.value = []
    clearRenderKeys()
    threadId.value = ''
    historyStamp.value = undefined
    threadKind.value = 'side'
    canFork.value = false
    threadGeneration.value = 1
    interactionMode.value = 'chat'
    executionMode.value = 'manual'
    generationState.value = 'idle'
    ragProgressMessage.value = null
    ragFailureTrace.value = null
    streamingMessageId.value = null
    inputText.value = ''
    historyError.value = null
    historyCursor.value = undefined
    hasMoreHistory.value = false
    isLoadingOlderHistory.value = false
  }

  /**
   * 编辑指定消息内容 (本地 + 后端同步)
   * 后端路由：PATCH /threads/:threadId/messages/:msgId
   */
  async function resolvePersistedMessage(
    id: string,
    origin?: { message: ChatMessage; occurrenceFromEnd: number },
  ): Promise<ChatMessage> {
    const requestThread = threadId.value,
      requestAgent = agentId.value
    const snapshot = messages.value.find((message) => message.id === id) ?? origin?.message
    if (!requestThread || !snapshot) throw new Error('消息已变化，请重新打开编辑')
    if (/^\d+$/.test(id)) return snapshot
    const reference = origin?.message ?? snapshot
    const matching = messages.value.filter(
      (message) => message.role === reference.role && message.content === reference.content,
    )
    const occurrenceFromEnd =
      origin?.occurrenceFromEnd ?? Math.max(0, matching.length - 1 - matching.indexOf(snapshot))
    await refreshCurrentThread(requestAgent)
    if (threadId.value !== requestThread || agentId.value !== requestAgent)
      throw new Error('会话已切换，已保留编辑内容')
    const candidates = messages.value.filter(
      (message) => /^\d+$/.test(message.id) && message.role === reference.role,
    )
    const samePair = reference.pairId ? candidates.filter((message) => message.pairId === reference.pairId) : []
    const target =
      candidates.find((message) => reference.publicationId && message.publicationId === reference.publicationId) ??
      candidates.find(
        (message) => reference.surfaceId && message.surfaceId === reference.surfaceId,
      ) ??
      (samePair.length === 1 ? samePair[0] : undefined) ??
      candidates
        .filter((message) => message.content === reference.content)
        .at(-1 - occurrenceFromEnd)
    if (!target) throw new Error('消息尚未完成同步，请稍后重试')
    return target
  }

  /**
   * 乐观预览已编辑的消息文本及对应 Surface，失败时可通过返回函数无痕回滚。
   */
  function previewEditedMessage(id: string, newContent: string): (() => void) | null {
    const target = messages.value.find((message) => message.id === id)
    if (!target) return null
    const previousMessage = target
    const rollbackSurface = compositor.previewMarkdownText(target.surfaceId, newContent)
    messages.value = messages.value.map((message) =>
      message.id === id ? { ...message, content: newContent } : message,
    )
    return () => {
      rollbackSurface?.()
      messages.value = messages.value.map((message) =>
        message.id === id && message.content === newContent && message.revision === previousMessage.revision
          ? previousMessage : message,
      )
    }
  }

  async function editMessage(
    id: string,
    newContent: string,
    expectedRevision?: number,
    origin?: { message: ChatMessage; occurrenceFromEnd: number },
    attachmentIds?: string[],
  ) {
    const requestThread = threadId.value,
      requestAgent = agentId.value,
      generation = threadGeneration.value
    const target = await resolvePersistedMessage(id, origin)
    if (threadId.value !== requestThread || agentId.value !== requestAgent || generation !== threadGeneration.value)
      throw new Error('会话已切换')
    const response = await chatApi.editMessage(
      requestThread,
      target.id,
      newContent,
      expectedRevision ?? target.revision,
      attachmentIds,
    )
    if (!response.data) throw new Error('服务端未返回保存后的消息')
    if (threadId.value === requestThread && agentId.value === requestAgent && generation === threadGeneration.value) {
      if (!navigationTarget.value) {
        invalidateHistoryReads()
        isLoadingHistory.value = false
      }
      compositor.mergeSnapshot(response.data)
      const updated = new Map(response.data.messages.map((message) => [message.messageId, message]))
      const deleted = new Set(response.data.deletedMessageIds ?? [])
      for (const messageId of deleted) compositor.dispose(`conversation-message:${messageId}`)
      messages.value = messages.value.filter(message => !deleted.has(message.id)).map((message) => {
        const changed = updated.get(message.id)
        return changed ? reuseMessage(message, changed) : message
      })
      syncActiveThreadCache(response.data)
    } else {
      threadSnapshotCache.delete(requestThread)
    }
    const saved = response.data.messages.find((message) => message.messageId === target.id)
    return {
      message: saved ? fromProjection(saved) : { ...target, content: newContent, revision: (target.revision ?? 1) + 1 },
      threadId: requestThread,
      projection: response.data,
    }
  }

  /**
   * 删除指定消息 (本地 + 后端同步)
   * 后端路由：DELETE /threads/:threadId/messages/:msgId
   */
  function deleteMessage(id: string) {
    messages.value = messages.value.filter((m) => m.id !== id)
    syncActiveThreadCache()
    // 后端同步
    if (threadId.value && id) {
      chatApi.deleteMessage(threadId.value, id).catch((err) => {
        logger.error('ThreadStore', __t('logs.frontend.useThreadStore', '消息删除同步失败'), err)
      })
    }
  }

  /** 设置新 Thread */
  function startThread(
    newThreadId: string,
    newChannel: ThreadChannel = 'desktop',
    newAgentId = agentId.value,
  ) {
    clearThread()
    threadId.value = newThreadId
    channel.value = newChannel
    agentId.value = newAgentId
    rememberThread(newAgentId, newThreadId)
  }

  /** 向后端申请并切换到新 Thread */
  async function createNewThread(
    currentAgentId = agentId.value,
    nextChannel: ThreadChannel = 'desktop',
  ) {
    const generation = ++latestGeneration
    invalidateHistoryReads()
    navigationTarget.value = { agentId: currentAgentId }
    isLoadingHistory.value = true
    try {
      const res = await threadsApi.create({ agentId: currentAgentId, channel: nextChannel })
      const nextThread = res.data?.thread
      if (!nextThread) throw new Error('服务端未返回新 Thread')
      // 创建期间若用户选了其他会话，只保留新建结果，不抢回当前页面。
      if (generation !== latestGeneration) return nextThread.id
      startThread(nextThread.id, nextThread.channel || nextChannel, currentAgentId)
      threadKind.value = nextThread.threadKind
      canFork.value = nextThread.canFork
      threadGeneration.value = nextThread.generation
      interactionMode.value = nextThread.interactionMode
      executionMode.value = resolveExecutionMode(
        nextThread.executionMode,
        nextThread.autoExecuteTools,
      )
      logger.info(
        'ThreadStore',
        __t('logs.frontend.useThreadStore', '新 Thread 已创建: {0}', [nextThread.id]),
      )
      return nextThread.id
    } finally {
      if (generation === latestGeneration) {
        isLoadingHistory.value = false
        navigationTarget.value = null
      }
    }
  }

  function timelineWithQueue(queue?: ConversationQueueSnapshot) {
    if (threadKind.value !== 'main') return messages.value
    return mainConversationTimeline(messages.value, queue?.threadId === threadId.value ? queue : undefined,
      threadGeneration.value)
  }
  const timelineMessages = computed(() => timelineWithQueue())

  function onConversationRewound(event: Event) {
    const detail = (event as CustomEvent<{
      threadId: string
      projection?: import('@infos/shared').ConversationProjectionSnapshot
      deletedMessageIds?: string[]
    }>).detail
    if (!detail?.projection) {
      if (detail?.threadId === threadId.value) void refreshCurrentThread()
      return
    }
    applyProjection({
      ...detail.projection,
      deletedMessageIds: [...new Set([...(detail.projection.deletedMessageIds ?? []), ...(detail.deletedMessageIds ?? [])])],
    })
  }

  /** 是否正在生成 (便捷 getter) */
  const isGenerating = computed(() => generationState.value !== 'idle')
  let lastForegroundSync = 0
  const syncOnForeground = () => {
    compositor.flush()
    if (document.hidden || isGenerating.value || isLoadingHistory.value || !threadId.value ||
        historyController || Date.now() - lastForegroundSync < 10_000) return
    lastForegroundSync = Date.now()
    void refreshCurrentThread()
  }
  const onThreadReset = (event: Event) => {
    const data = (event as CustomEvent<{ threadId: string; generation: number }>).detail
    if (!data?.threadId || !Number.isSafeInteger(data.generation)) return
    threadSnapshotCache.delete(data.threadId)
    compositor.invalidateThreadGeneration(data.threadId, data.generation)
    if (threadId.value !== data.threadId) return
    if (data.generation < threadGeneration.value) return
    threadGeneration.value = data.generation
    generationState.value = 'idle'
    streamingMessageId.value = null
    inputText.value = ''
    void loadThreadProjection(data.threadId, agentId.value)
  }
  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    window.addEventListener('infos:conversation-rewound', onConversationRewound)
    window.addEventListener('infos:thread-reset', onThreadReset)
    window.addEventListener('online', syncOnForeground)
    window.addEventListener('pageshow', syncOnForeground)
    window.addEventListener('infos:gateway-ready', syncOnForeground)
    window.addEventListener('infos:gateway-snapshot-required', syncOnForeground)
    document.addEventListener('visibilitychange', syncOnForeground)
    onScopeDispose(() => {
      invalidateHistoryReads()
      window.removeEventListener('infos:conversation-rewound', onConversationRewound)
      window.removeEventListener('infos:thread-reset', onThreadReset)
      window.removeEventListener('online', syncOnForeground)
      window.removeEventListener('pageshow', syncOnForeground)
      window.removeEventListener('infos:gateway-ready', syncOnForeground)
      window.removeEventListener('infos:gateway-snapshot-required', syncOnForeground)
      document.removeEventListener('visibilitychange', syncOnForeground)
    })
  }

  return {
    timelineMessages,
    timelineWithQueue,
    threadId,
    threadKind,
    canFork,
    threadGeneration,
    channel,
    interactionMode,
    executionMode,
    agentId,
    messages,
    generationState,
    liveContextBudget,
    ragProgressMessage,
    ragFailureTrace,
    isGenerating,
    inputText,
    streamingMessageId,
    isLoadingHistory,
    navigationTarget,
    isLoadingOlderHistory,
    hasMoreHistory,
    historyError,
    historyStamp,
    installLocalMessageSurface,
    renderKey,
    beginPendingTurn,
    beginPendingRegeneration,
    cancelPendingTurn,
    addMessage,
    setMessages,
    applyProjection,
    applySurfaceFrame,
    hasAppliedTerminal,
    hasHistoryVersion: (version: string) =>
      !isLoadingHistory.value && !historyError.value &&
      threadSnapshotCache.get(threadId.value)?.projection.historyVersion === version,
    setRagProgress,
    setRagFailure,
    finishStreaming,
    failStreaming,
    clearThread,
    forgetThread,
    previewEditedMessage,
    editMessage,
    resolvePersistedMessage,
    deleteMessage,
    startThread,
    createNewThread,
    loadLatestThread,
    ensureLatestThread,
    loadThreadMessages,
    loadOlderMessages,
    refreshCurrentThread,
    reconcilePendingAgentInputs,
  }
})
