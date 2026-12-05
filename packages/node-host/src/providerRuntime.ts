import { createHash } from 'node:crypto'
import type { KernelNodeDescriptor } from '@infos/shared'
import type { NodeInvokeRequest, NodeProvider, NodeProviderReceipt } from '@infos/node-sdk'

interface ActiveInvocation {
  controller: AbortController
  provider?: NodeProvider
}

interface KeyedInvocation {
  fingerprint: string
  result: Promise<NodeProviderReceipt>
}

function requestFingerprint(request: NodeInvokeRequest): string {
  const { object, capabilityHandleId, payload } = request.envelope
  const json = JSON.stringify({ object, capabilityHandleId, payload }, (_key, value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value
    return Object.fromEntries(
      Object.entries(value).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
    )
  })
  return createHash('sha256').update(json).digest('hex')
}

/** Node Host 内唯一 Provider 生命周期与 Invocation 执行器。 */
export class NodeProviderRuntime {
  private readonly providers = new Map<string, NodeProvider>()
  private readonly active = new Map<string, ActiveInvocation>()
  private readonly receipts = new Map<NodeProvider, Map<string, KeyedInvocation>>()
  private started = false

  constructor(readonly node: KernelNodeDescriptor) {}

  register(provider: NodeProvider): () => void {
    const id = provider.manifest.providerId
    if (this.providers.has(id)) throw new Error(`NODE_PROVIDER_DUPLICATE: ${id}`)
    if (provider.manifest.manifestVersion !== 1) {
      throw new Error(`NODE_PROVIDER_MANIFEST_UNSUPPORTED: ${id}`)
    }
    const operations = provider.manifest.offer.operations
    for (const operation of operations) {
      if (!provider.manifest.definition.operations[operation]) {
        throw new Error(`NODE_PROVIDER_OPERATION_UNKNOWN: ${operation}`)
      }
    }
    this.providers.set(id, provider)
    if (this.started) void provider.start?.({ node: this.node })
    return () => {
      if (this.providers.get(id) === provider) {
        this.providers.delete(id)
        this.receipts.delete(provider)
      }
    }
  }

  async start(): Promise<void> {
    if (this.started) return
    this.started = true
    for (const provider of this.providers.values()) await provider.start?.({ node: this.node })
  }

  async invoke(request: NodeInvokeRequest): Promise<NodeProviderReceipt> {
    if (!this.started) throw new Error('NODE_HOST_NOT_STARTED: Node Host 尚未启动')
    if (request.targetNodeId !== this.node.nodeId) {
      throw new Error('NODE_TARGET_MISMATCH: Invocation 目标 Node 不匹配')
    }
    const provider = this.providers.get(request.providerId)
    if (!provider) throw new Error(`NODE_PROVIDER_NOT_FOUND: ${request.providerId}`)
    const health = (await provider.health?.()) ?? 'available'
    if (health === 'unavailable')
      throw new Error(`NODE_PROVIDER_UNAVAILABLE: ${request.providerId}`)
    const { envelope } = request
    if (!envelope.idempotencyKey) return this.execute(request, provider)
    const acceptedAt = new Date().toISOString()
    try {
      const scope = provider.receiptScope ? provider.receiptScope(envelope) : envelope.principalId
      if (scope === null) return this.execute(request, provider)
      const key = JSON.stringify([
        request.sourceNodeId,
        envelope.sourceNodeId,
        envelope.principalId,
        scope,
        envelope.operation,
        envelope.payload.operation,
        envelope.idempotencyKey,
      ])
      const fingerprint = requestFingerprint(request)
      const receipts = this.receipts.get(provider) ?? new Map<string, KeyedInvocation>()
      this.receipts.set(provider, receipts)
      const existing = receipts.get(key)
      if (existing && existing.fingerprint !== fingerprint) {
        throw new Error('NODE_IDEMPOTENCY_CONFLICT')
      }
      if (existing) {
        if (this.active.has(request.invocationId))
          return { ...structuredClone(await existing.result), invocationId: request.invocationId }
        return this.execute(request, provider, existing.result)
      }
      const result = this.execute(request, provider)
      receipts.set(key, { fingerprint, result })
      try {
        const receipt = await result
        if (receipt.state !== 'completed') receipts.delete(key)
        return structuredClone(receipt)
      } catch (error) {
        receipts.delete(key)
        throw error
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return {
        invocationId: request.invocationId,
        providerId: request.providerId,
        state: 'failed',
        acceptedAt,
        startedAt: acceptedAt,
        completedAt: new Date().toISOString(),
        error: {
          code: message === 'NODE_IDEMPOTENCY_CONFLICT' ? message : 'NODE_PROVIDER_FAILED',
          message,
          retryable: false,
        },
      }
    }
  }

  private async execute(
    request: NodeInvokeRequest,
    provider: NodeProvider,
    shared?: Promise<NodeProviderReceipt>,
  ): Promise<NodeProviderReceipt> {
    const acceptedAt = new Date().toISOString()
    const controller = new AbortController()
    this.active.set(request.invocationId, { controller, provider: shared ? undefined : provider })
    const startedAt = new Date().toISOString()
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined
    if (request.envelope.deadline) {
      const remaining = Date.parse(request.envelope.deadline) - Date.now()
      if (remaining <= 0) controller.abort('deadline')
      else deadlineTimer = setTimeout(() => controller.abort('deadline'), remaining)
    }
    let receipt: NodeProviderReceipt
    try {
      if (controller.signal.aborted) throw new Error('NODE_INVOCATION_DEADLINE_EXCEEDED')
      if (shared) {
        // 后来的请求只取消自己的等待，不中止已接收的业务操作。
        const interrupted = new Promise<never>((_, reject) => {
          controller.signal.addEventListener(
            'abort',
            () => reject(new Error('NODE_INVOCATION_CANCELLED')),
            { once: true },
          )
        })
        return {
          ...structuredClone(await Promise.race([shared, interrupted])),
          invocationId: request.invocationId,
        }
      }
      const output = await provider.invoke(request.envelope, {
        node: this.node,
        signal: controller.signal,
        deadline: request.envelope.deadline,
        idempotencyKey: request.envelope.idempotencyKey,
        invocationId: request.invocationId,
      })
      if (controller.signal.aborted) throw new Error('NODE_INVOCATION_CANCELLED')
      receipt = {
        invocationId: request.invocationId,
        providerId: request.providerId,
        state: 'completed',
        acceptedAt,
        startedAt,
        completedAt: new Date().toISOString(),
        output,
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const timedOut = controller.signal.reason === 'deadline' || message.includes('DEADLINE')
      const cancelled = controller.signal.aborted && !timedOut
      receipt = {
        invocationId: request.invocationId,
        providerId: request.providerId,
        state: timedOut ? 'timed_out' : cancelled ? 'cancelled' : 'failed',
        acceptedAt,
        startedAt,
        completedAt: new Date().toISOString(),
        error: {
          code: timedOut
            ? 'NODE_INVOCATION_DEADLINE_EXCEEDED'
            : cancelled
              ? 'NODE_INVOCATION_CANCELLED'
              : 'NODE_PROVIDER_FAILED',
          message,
          retryable: timedOut || cancelled,
        },
      }
    } finally {
      if (deadlineTimer) clearTimeout(deadlineTimer)
      this.active.delete(request.invocationId)
    }
    return structuredClone(receipt)
  }

  async cancel(invocationId: string): Promise<void> {
    const active = this.active.get(invocationId)
    if (!active) return
    active.controller.abort('cancelled')
    await active.provider?.cancel?.(invocationId)
  }

  listOffers() {
    return [...this.providers.values()].map((provider) => provider.manifest)
  }

  async stop(): Promise<void> {
    for (const invocationId of [...this.active.keys()]) await this.cancel(invocationId)
    for (const provider of [...this.providers.values()].reverse()) await provider.stop?.()
    this.started = false
    this.receipts.clear()
  }
}
