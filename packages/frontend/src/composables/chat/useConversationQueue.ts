import { t as __t } from '../../i18n/index'
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import type { AttachmentInfo } from '../../api/modules/attachmentsApi'
import type {
  ConversationQueueItem,
  ConversationQueueSnapshot,
  ConversationQueueSync,
  QueuedConversationInput,
  SurfaceFrame,
} from '@infos/shared'
import { chatApi } from '../../api/modules/chatApi'
import { clientAccessApi } from '../../api/modules/clientAccessApi'
import { ApiError } from '../../api/errors'
import { getClientToken, isLocalBackendRuntime } from '../../api/transport'
import { useThreadStore, useNotificationStore, useCompositorStore } from '../../stores'
import { useGateway } from '../gateway/useGateway'
import { createClientUuid } from '../../lib/clientPlatform'
import { logger } from '../../lib/logger'
import { publishWorkspaceChanges } from './workspaceChanges'
import { queueErrorMessage } from './queueFeedback'
import { useOptimisticTurn, type OptimisticTurn } from './useOptimisticTurn'

/** 订阅期间按服务端推送更新，复杂队列、漏帧和断线通过 HTTP 快照校准。 */
export function useConversationQueue() {
  const threads = useThreadStore()
  const compositor = useCompositorStore()
  const notify = useNotificationStore()
  const snapshot = ref<ConversationQueueSnapshot>({ threadId: '', paused: false, items: [] })
  const changing = ref(false)
  const unavailable = ref(false)
  const historyVersion = ref(0)
  const pendingIds = new Map<string, string>()
  const submittedIds = new Set<string>()
  const liveSurfaces = new Map<string, { generation: string; sequence: number }>()
  let disposed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let revision = 0
  let mutationVersion = 0
  let refreshController: AbortController | undefined
  let queuedRunObserved = false
  let lastRunId = ''
  let recoveredTerminal: string | undefined
  let recoveredHistoryVersion: string | undefined
  let needsHistorySync = false
  let lastFrameAt = 0
  let lastWarningAt = 0
  let waitingForAuthentication = false
  let nextAuthenticationCheck = 0
  const optimistic = useOptimisticTurn(snapshot)
  let idleRounds = 0
  let pollVersion = 0
  let refreshAgain = false
  let failures = 0
  let pushed: ConversationQueueSync | undefined
  let recovering = false
  const gateway = useGateway({
    onSurface: applyFrame,
    onQueueChanged(threadId, restoreHistory, sync) {
      if (threadId !== threads.threadId || disposed) return
      pushed = sync
      if (restoreHistory || (liveSurfaces.size && !gateway.isWatchingThread(threadId))) {
        cancelRefresh()
        recovering = true
        queuedRunObserved = true
        needsHistorySync = true
        lastFrameAt = 0
      }
      if (refreshController) refreshAgain = true
      else wakePoll()
    },
  })
  watch(() => threads.threadId, (id, _old, onCleanup) => {
    if (id) onCleanup(gateway.watchThread(id))
  }, { immediate: true, flush: 'sync' })

  function applyFrame(frame: SurfaceFrame) {
    if (frame.threadId && frame.threadId !== threads.threadId) return
    if (frame.threadGeneration !== undefined && frame.threadGeneration < threads.threadGeneration) return
    const operation = frame.operation
    const previous = liveSurfaces.get(frame.surfaceId)
    if (previous?.generation === frame.generation && frame.sequence <= previous.sequence) return
    if (operation.type === 'surface.open') {
      if (operation.threadId !== threads.threadId || operation.principalId !== threads.agentId)
        return
      cancelRefresh()
      if (!pushed?.running) pushed = undefined
      queuedRunObserved = true
      needsHistorySync = true
      const id = `queue-live:${frame.surfaceId}`
      // 发送时已显示「正在思考」占位：由 applySurfaceFrame 把实时画面挂到它身上
      const adopted = optimistic.adopt(frame.surfaceId)
      if (!adopted && !threads.messages.some((message) => message.id === id)) {
        threads.addMessage({
          id,
          role: 'assistant',
          content: '',
          timestamp: new Date().toISOString(),
          senderId: threads.agentId,
          isStreaming: true,
          surfaceId: frame.surfaceId,
        })
      }
      if (!adopted) threads.streamingMessageId = id
      threads.generationState = 'thinking'
    } else if (!previous || previous.generation !== frame.generation) {
      if (operation.type === 'surface.settled' && !threads.isGenerating &&
          operation.snapshot.threadId === threads.threadId && operation.snapshot.principalId === threads.agentId)
        threads.applySurfaceFrame(frame)
      return
    }
    lastFrameAt = Date.now()
    liveSurfaces.set(frame.surfaceId, { generation: frame.generation, sequence: frame.sequence })
    const terminal = operation.type === 'surface.commit' || operation.type === 'surface.settled'
    if (!terminal && previous?.generation === frame.generation && frame.sequence > previous.sequence + 1) {
      // 有序通道出现缺口时立即校准，不等下一次低频兜底。
      cancelRefresh()
      recovering = true
      needsHistorySync = true
      wakePoll()
    }
    // 终态自带持久化快照，先撤销此前的队列读取，防止迟到的历史首页覆盖终态。
    if (terminal || operation.type === 'surface.fail') {
      cancelRefresh()
      if (pushed?.running) pushed = undefined
    }
    threads.applySurfaceFrame(frame)
    if (operation.type === 'surface.open') {
      if (gateway.isWatchingThread(threads.threadId)) wakePoll()
      else pollNow()
    }
    if (operation.type === 'surface.commit')
      publishWorkspaceChanges(operation.message, threads.agentId, threads.threadId)
    if (operation.type === 'surface.commit' || operation.type === 'surface.fail' || operation.type === 'surface.settled') {
      liveSurfaces.delete(frame.surfaceId)
      threads.finishStreaming()
      if (gateway.isWatchingThread(threads.threadId)) wakePoll()
      else pollNow()
    } else if (operation.type === 'surface.upsert-node' && operation.node.kind === 'status') {
      const state = (operation.node.props as { state?: string }).state
      threads.generationState =
        state === 'calling'
          ? 'tool_calling'
          : state === 'assembling'
            ? 'tool_assembling'
            : state === 'generating'
              ? 'generating'
              : 'thinking'
    }
  }

  function takeQueueSync(threadId: string): ConversationQueueSnapshot | undefined {
    const sync = pushed
    pushed = undefined
    if (!sync || recovering || !gateway.isWatchingThread(threadId) ||
        sync.generation !== threads.threadGeneration || !Number.isSafeInteger(sync.generation) ||
        typeof sync.historyVersion !== 'string' || !sync.historyVersion ||
        (sync.terminalOperationId !== undefined && typeof sync.terminalOperationId !== 'string')) return
    const items: ConversationQueueItem[] = []
    const running = sync.running
    if (running !== null) {
      // 只有领取这一项会把 queued 的修订恰好增加一次，其他改动须获取完整输入。
      if (!running || snapshot.value.threadId !== threadId) return
      const known = snapshot.value.items.find(item => item.id === running.id)
      if (!known || known.input.threadId !== threadId || (known.state !== 'queued' && known.state !== 'running') ||
          known.revision + Number(known.state === 'queued') !== running.revision) return
      items.push({ ...known, state: 'running', revision: running.revision })
    }
    return {
      threadId, items, paused: false, drafts: [], active: !!running,
      terminalOperationId: sync.terminalOperationId, historyVersion: sync.historyVersion,
    }
  }

  async function refresh() {
    const threadId = threads.threadId
    const agentId = threads.agentId
    if (!threadId || disposed || changing.value || refreshController || threads.navigationTarget) return
    const controller = new AbortController()
    refreshController = controller
    const epoch = revision
    const mutation = mutationVersion
    try {
      if (isLocalBackendRuntime() && !getClientToken()) {
        unavailable.value = true
        waitingForAuthentication = true
        nextAuthenticationCheck = 0
        return
      }
      if (waitingForAuthentication) {
        if (Date.now() < nextAuthenticationCheck) return
        nextAuthenticationCheck = Date.now() + 5000
        // 公开状态端点返回真实身份状态；不反复拿业务轮询制造同一种 401。
        const status = await clientAccessApi.session()
        if (!status.data?.authenticated || controller.signal.aborted || disposed || epoch !== revision ||
            threads.threadId !== threadId || threads.agentId !== agentId || threads.navigationTarget) return
        waitingForAuthentication = false
      }
      const sync = takeQueueSync(threadId)
      const next = sync ?? (await chatApi.queue(threadId, controller.signal)).data
      if (
        disposed ||
        controller.signal.aborted ||
        epoch !== revision ||
        mutation !== mutationVersion ||
        threads.navigationTarget ||
        threads.threadId !== threadId ||
        threads.agentId !== agentId ||
        !next
      )
        return
      failures = 0
      snapshot.value = next
      unavailable.value = false
      for (const id of submittedIds) {
        if (next.items.some((entry) => entry.id === id)) continue
        submittedIds.delete(id)
        // 极快完成或准备失败时，轮询可能看不到 running，也要读取已保存的消息和错误。
        queuedRunObserved = true
        needsHistorySync = true
      }
      const running = next.items.find((entry) => entry.state === 'running')
      const historyConfirmed = next.terminalOperationId !== undefined &&
        threads.hasAppliedTerminal(next.terminalOperationId) &&
        !threads.isLoadingHistory && !threads.historyError && !next.paused
      if (historyConfirmed) {
        recovering = false
        recoveredHistoryVersion = next.historyVersion
      }
      if (running) {
        queuedRunObserved = true
        if (historyConfirmed) return
        const local = !recovering && gateway.isWatchingThread(threadId) && optimistic.owns(running.id)
        // 已确认自己的领取推送时，给首帧留出到达机会；下一次校准仍无画面就补读。
        const repairingLive = recovering && liveSurfaces.size > 0
        const needLive = recovering || (!liveSurfaces.size ? !(local && sync) : Date.now() - lastFrameAt > 8_000)
        const needHistory = (lastRunId !== running.id || needsHistorySync) && !local
        const [history, response] = await Promise.all([
          needHistory ? threads.loadThreadMessages(threadId, agentId, controller.signal) : undefined,
          needLive ? chatApi.queueLive(threadId, controller.signal) : undefined,
        ])
        if (controller.signal.aborted || epoch !== revision || disposed || threads.threadId !== threadId) return
        lastRunId = running.id
        needsHistorySync = !!history && history.status !== 'loaded'
        recovering = needsHistorySync || repairingLive
        if (response) {
          const live = response.data
          if (live && live.state === 'open' && live.threadId === threadId && live.principalId === agentId &&
              (live.threadGeneration === undefined || live.threadGeneration === threads.threadGeneration)) {
            compositor.flush()
            const current = compositor.get(live.surfaceId)
            if (
              !current ||
              current.generation !== live.generation ||
              current.sequence <= live.sequence
            ) {
              compositor.install(live)
              recovering = needsHistorySync
              liveSurfaces.set(live.surfaceId, { generation: live.generation, sequence: live.sequence })
            } else {
              liveSurfaces.set(current.surfaceId, { generation: current.generation, sequence: current.sequence })
            }
            if (
              !optimistic.adopt(live.surfaceId) &&
              !threads.messages.some(
                (message) => message.isStreaming && message.surfaceId === live.surfaceId,
              )
            ) {
              const id = `queue-live:${live.surfaceId}`
              threads.addMessage({
                id,
                role: 'assistant',
                content: '',
                senderId: threads.agentId,
                timestamp: new Date().toISOString(),
                surfaceId: live.surfaceId,
                isStreaming: true,
              })
              threads.streamingMessageId = id
            }
            lastFrameAt = Date.now()
          }
        }
        if (!threads.isGenerating) threads.generationState = 'thinking'
      } else if (queuedRunObserved && !next.active && !optimistic.inFlight(threadId, next)) {
        if (!historyConfirmed) {
          threads.finishStreaming()
          for (const id of liveSurfaces.keys()) compositor.dispose(id)
          liveSurfaces.clear()
          const result = await threads.loadThreadMessages(threadId, agentId, controller.signal)
          if (controller.signal.aborted || epoch !== revision || disposed || result.status !== 'loaded') return
          recoveredTerminal = next.terminalOperationId
          recoveredHistoryVersion = next.historyVersion
        }
        queuedRunObserved = false
        recovering = false
        lastRunId = ''
        optimistic.warnIfUnsent(optimistic.take(threadId), next)
        window.dispatchEvent(new CustomEvent('infos:conversation-completed', {
          detail: { threadId, agentId: threads.agentId },
        }))
      } else if (!queuedRunObserved && !threads.isGenerating && !next.active &&
          gateway.isWatchingThread(threadId) && !threads.isLoadingHistory &&
          (next.terminalOperationId
            ? !threads.hasAppliedTerminal(next.terminalOperationId) && recoveredTerminal !== next.terminalOperationId
            : next.historyVersion && next.historyVersion !== recoveredHistoryVersion &&
              !threads.hasHistoryVersion?.(next.historyVersion))) {
        // 两次读取之间可能错过其他设备的整轮执行；终态提示被淘汰时按持久历史版本补读。
        const result = await threads.loadThreadMessages(threadId, agentId, controller.signal)
        if (!controller.signal.aborted && epoch === revision && result.status === 'loaded') {
          recoveredTerminal = next.terminalOperationId
          recoveredHistoryVersion = next.historyVersion
        }
      }
    } catch (error) {
      if (controller.signal.aborted || disposed || epoch !== revision ||
          threads.threadId !== threadId || threads.agentId !== agentId || threads.navigationTarget) return
      if (error instanceof ApiError && error.code === 'NOT_FOUND') {
        threads.forgetThread(threadId, agentId)
        threads.clearThread()
        void threads.loadLatestThread(agentId)
        return
      }
      unavailable.value = true
      failures = error instanceof ApiError && error.code === 'UNAUTHORIZED' ? 0 : Math.min(3, failures + 1)
      controller.abort()
      if (error instanceof ApiError && error.code === 'UNAUTHORIZED') {
        waitingForAuthentication = true
        nextAuthenticationCheck = Date.now() + 5000
      }
      if (Date.now() - lastWarningAt > 30_000) {
        lastWarningAt = Date.now()
        logger.warn(
          'ConversationQueue',
          __t('logs.frontend.chat', '消息队列同步暂时失败，将自动重连'),
          error,
        )
      }
    } finally {
      if (refreshController === controller) {
        refreshController = undefined
        if (refreshAgain) {
          refreshAgain = false
          wakePoll()
        }
      }
    }
  }

  function cancelRefresh(): void {
    const controller = refreshController
    refreshController = undefined
    refreshAgain = false
    controller?.abort()
  }

  function finishMutation() {
    changing.value = false
    if (gateway.isWatchingThread(threads.threadId)) wakePoll()
    else pollNow()
  }

  async function enqueue(
    input: QueuedConversationInput,
    options: {
      attachments?: AttachmentInfo[]
      prepare?: (input: QueuedConversationInput) => Promise<boolean>
    } = {},
  ): Promise<boolean> {
    mutationVersion++
    cancelRefresh()
    pushed = undefined
    const key = JSON.stringify(input)
    const id = pendingIds.get(key) ?? createClientUuid()
    const epoch = revision
    changing.value = true
    // 发送即显示：用户消息与「正在思考」占位立刻出现，不等服务端开始回复。
    let turn = optimistic.begin(input, options.attachments, id)
    let submitted = false
    const accept = () => {
      if (epoch === revision && optimistic.accept(turn, id)) queuedRunObserved = true
    }
    try {
      if (options.prepare && (!(await options.prepare(input)) || epoch !== revision || disposed)) {
        optimistic.cancel(turn)
        return false
      }
      // 模型检查期间的推送早于本次提交，不能用它覆盖即将返回的队列响应。
      pushed = undefined
      pendingIds.set(key, id)
      submitted = true
      const response = await chatApi.enqueue(input, id)
      pendingIds.delete(key)
      if (epoch === revision && response.data) {
        snapshot.value = response.data
        submittedIds.add(id)
        turn = optimistic.demoteIfQueuedBehind(turn, id, response.data)
      }
      accept()
      return true
    } catch (error) {
      if (!submitted) {
        optimistic.cancel(turn)
        notify.toast(queueErrorMessage(error), { type: 'error' })
        return false
      }
      // 请求可能已经提交成功，只是确认响应丢失；使用同一身份核对，绝不换 ID 重发。
      try {
        const response = await chatApi.queue(input.threadId)
        if (response.data?.items.some((entry) => entry.id === id)) {
          pendingIds.delete(key)
          if (epoch === revision) {
            snapshot.value = response.data
            submittedIds.add(id)
            turn = optimistic.demoteIfQueuedBehind(turn, id, response.data)
          }
          accept()
          return true
        }
      } catch {
        /* 保留提交身份，用户重试仍然幂等。 */
      }
      optimistic.cancel(turn)
      logger.warn('ConversationQueue', __t('logs.frontend.chat', '消息提交暂未确认'), error)
      notify.toast(queueErrorMessage(error), {
        type: 'error',
      })
      return false
    } finally {
      finishMutation()
    }
  }

  async function regenerate(
    targetThreadId: string,
    messageId: number,
    messageRevision: number,
    existingTurn?: OptimisticTurn | null,
  ): Promise<boolean> {
    mutationVersion++
    cancelRefresh()
    pushed = undefined
    const id = createClientUuid()
    const epoch = revision
    changing.value = true
    const turn =
      existingTurn !== undefined ? existingTurn : optimistic.beginRegeneration(targetThreadId)
    const accept = () => {
      if (epoch === revision && optimistic.accept(turn, id)) queuedRunObserved = true
    }
    try {
      const response = await chatApi.regenerate(targetThreadId, messageId, messageRevision, id)
      if (epoch === revision && response.data) {
        snapshot.value = response.data
        submittedIds.add(id)
      }
      accept()
      return true
    } catch (error) {
      try {
        const response = await chatApi.queue(targetThreadId)
        if (response.data?.items.some((entry) => entry.id === id)) {
          if (epoch === revision) {
            snapshot.value = response.data
            submittedIds.add(id)
          }
          accept()
          return true
        }
      } catch {
        /* 继续走撤回与报错提示 */
      }
      optimistic.cancel(turn)
      logger.warn('ConversationQueue', __t('logs.frontend.chat', '重新生成提交暂未确认'), error)
      notify.toast(queueErrorMessage(error), { type: 'error' })
      return false
    } finally {
      finishMutation()
    }
  }

  async function change(
    item: ConversationQueueItem,
    action: 'edit' | 'cancel' | 'immediate' | 'draft',
    content?: string,
  ) {
    if (item.input.threadId !== snapshot.value.threadId) return false
    return mutate(() =>
      chatApi.changeQueued(item.input.threadId, item.id, item.revision, action, content),
    )
  }
  async function mutate(operation: () => ReturnType<typeof chatApi.controlQueue>, quiet = false) {
    if (changing.value) return false
    mutationVersion++
    cancelRefresh()
    pushed = undefined
    changing.value = true
    const epoch = revision
    try {
      const response = await operation()
      if (epoch === revision && response.data) snapshot.value = response.data
      return epoch === revision
    } catch (error) {
      if (!quiet) {
        logger.warn('ConversationQueue', __t('logs.frontend.chat', '队列操作失败'), error)
        notify.toast(queueErrorMessage(error), { type: 'error' })
      }
      return false
    } finally {
      finishMutation()
    }
  }
  async function acknowledgeDraft(item: ConversationQueueItem) {
    if (item.input.threadId !== snapshot.value.threadId) return false
    return mutate(
      () => chatApi.changeQueued(item.input.threadId, item.id, item.revision, 'cancel'),
      true,
    )
  }
  const control = (paused: boolean) =>
    mutate(() => chatApi.controlQueue(snapshot.value.threadId, paused))
  function move(item: ConversationQueueItem, offset: number) {
    const queued = snapshot.value.items.filter(
      (entry) => entry.state === 'queued' && !entry.immediate,
    )
    const index = queued.findIndex((entry) => entry.id === item.id)
    const target = index + offset
    if (index < 0 || target < 0 || target >= queued.length) return
    ;[queued[index], queued[target]] = [queued[target]!, queued[index]!]
    return mutate(() =>
      chatApi.reorderQueue(
        snapshot.value.threadId,
        queued.map(({ id, revision: rev }) => ({ id, revision: rev })),
      ),
    )
  }
  watch(
    () => [threads.threadId, threads.agentId, threads.threadGeneration],
    () => {
      revision++
      cancelRefresh()
      pushed = undefined
      recovering = false
      failures = 0
      historyVersion.value++
      liveSurfaces.clear()
      submittedIds.clear()
      queuedRunObserved = false
      needsHistorySync = false
      unavailable.value = false
      optimistic.reset()
      lastRunId = ''
      recoveredTerminal = undefined
      recoveredHistoryVersion = undefined
      snapshot.value = { threadId: threads.threadId, paused: false, items: [] }
      lastFrameAt = 0
      idleRounds = 0
      clearTimeout(timer)
      void poll()
    },
  )
  function wakePoll() {
    if (disposed) return
    idleRounds = 0
    pollVersion++
    clearTimeout(timer)
    // 入队、领取和打开画面常成组到达，只读取一次最新的服务端状态。
    timer = setTimeout(poll, 50)
  }
  function pollNow() {
    if (disposed) return
    idleRounds = 0
    if (refreshController) refreshAgain = true
    else {
      clearTimeout(timer)
      void poll()
    }
  }
  async function poll() {
    const tick = ++pollVersion
    const epoch = revision
    await refresh()
    if (disposed || epoch !== revision || tick !== pollVersion) return
    const idle = gateway.isWatchingThread(threads.threadId) && snapshot.value.threadId === threads.threadId &&
      !snapshot.value.active && !snapshot.value.items.length && !queuedRunObserved &&
      !refreshController && !unavailable.value && !changing.value
    idleRounds = idle ? Math.min(idleRounds + 1, 5) : 0
    const base = document.hidden ? 8_000 : 2_000
    const streaming = !recovering && !unavailable.value && !needsHistorySync &&
      gateway.isWatchingThread(threads.threadId) && liveSurfaces.size > 0 && Date.now() - lastFrameAt < 8_000
    const delay = failures ? Math.min(base * 2 ** failures, 16_000)
      : streaming ? 9_000 : Math.min(base * 2 ** idleRounds, document.hidden ? 60_000 : 30_000)
    timer = setTimeout(poll, delay)
  }
  const wake = () => {
    if (!document.hidden) pollNow()
  }
  const authorized = () => {
    nextAuthenticationCheck = 0
    pollNow()
  }
  const historyChanged = (event: Event) => {
    const detail = (event as CustomEvent<{ threadId: string; discardPending: boolean }>).detail
    if (detail.threadId !== threads.threadId) return
    revision++
    cancelRefresh()
    pushed = undefined
    recovering = false
    historyVersion.value++
    mutationVersion++
    submittedIds.clear()
    // 暂停原因由服务端队列快照决定；主会话修改单条历史后仍可保留待发消息。
    if (detail.discardPending && threads.threadKind !== 'main') {
      snapshot.value = { threadId: detail.threadId, paused: false, items: [] }
      liveSurfaces.clear()
      queuedRunObserved = false
      lastRunId = ''
    }
    clearTimeout(timer)
    void poll()
  }
  onMounted(() => {
    void poll()
    window.addEventListener('online', wake)
    window.addEventListener('infos:gateway-ready', wake)
    window.addEventListener('infos:authorized', authorized)
    document.addEventListener('visibilitychange', wake)
    window.addEventListener('infos:conversation-history-changed', historyChanged)
  })
  onUnmounted(() => {
    disposed = true
    revision++
    cancelRefresh()
    clearTimeout(timer)
    window.removeEventListener('online', wake)
    window.removeEventListener('infos:gateway-ready', wake)
    window.removeEventListener('infos:authorized', authorized)
    document.removeEventListener('visibilitychange', wake)
    window.removeEventListener('infos:conversation-history-changed', historyChanged)
  })
  return {
    snapshot,
    changing,
    unavailable,
    historyVersion,
    enqueue,
    regenerate,
    beginOptimisticRegeneration: optimistic.beginRegeneration,
    cancelOptimisticTurn: optimistic.cancel,
    change,
    acknowledgeDraft,
    move,
    control,
    hasPending: computed(() => snapshot.value.items.some((entry) => entry.state === 'queued')),
  }
}
