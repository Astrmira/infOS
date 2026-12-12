import { createServer } from 'node:net'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'
import type { KernelEnvelope, KernelNodeId } from '@infos/shared'
import {
  createNodeAssetPayload,
  verifyNodeAssetPayload,
  type NodeInvokeRequest,
  type NodeTransportMessage,
} from '@infos/node-sdk'
import {
  FileNodeIdentityStore,
  LoopbackWebSocketNodeTransport,
  NodeHost,
  PairingAuthority,
  PersistentNodeTrustStore,
  ChunkedNodeTransferRegistry,
  SecureWebSocketNodeTransport,
} from '../src/index'

const roots: string[] = []
const serverId = 'server-node' as KernelNodeId

function root(): string {
  const value = path.join(tmpdir(), `infos-node-host-${randomUUID()}`)
  mkdirSync(value, { recursive: true })
  roots.push(value)
  return value
}

function request(
  nodeId: KernelNodeId,
  operation: string,
  input: unknown,
  options: { deadline?: string; idempotencyKey?: string; invocationId?: string } = {},
): NodeInvokeRequest {
  const invocationId = options.invocationId ?? randomUUID()
  const envelope: KernelEnvelope<{ operation: string; input: unknown }> = {
    protocolVersion: 1,
    messageId: randomUUID(),
    correlationId: invocationId,
    principalId: 'pero',
    operation: `probe.echo-asset/${operation}`,
    sourceNodeId: serverId,
    targetNodeId: nodeId,
    route: { sourceNodeId: serverId, targetNodeId: nodeId, hopLimit: 8 },
    deadline: options.deadline,
    idempotencyKey: options.idempotencyKey,
    emittedAt: new Date().toISOString(),
    durability: 'ephemeral',
    carrier: 'memory',
    payload: { operation, input },
  }
  return {
    protocolVersion: 1,
    type: 'invoke',
    messageId: randomUUID(),
    invocationId,
    sourceNodeId: serverId,
    targetNodeId: nodeId,
    providerId: 'infos.probe.echo-asset',
    envelope,
  }
}

function shellRequest(nodeId: KernelNodeId, operation: string, input: unknown): NodeInvokeRequest {
  const invocationId = randomUUID()
  return {
    protocolVersion: 1,
    type: 'invoke',
    messageId: randomUUID(),
    invocationId,
    sourceNodeId: serverId,
    targetNodeId: nodeId,
    providerId: 'infos.system.shell',
    envelope: {
      protocolVersion: 1,
      messageId: randomUUID(),
      correlationId: invocationId,
      principalId: 'pero',
      operation: `system.shell/${operation}`,
      sourceNodeId: serverId,
      targetNodeId: nodeId,
      route: { sourceNodeId: serverId, targetNodeId: nodeId, hopLimit: 8 },
      emittedAt: new Date().toISOString(),
      durability: 'ephemeral',
      carrier: 'memory',
      payload: { operation, input },
    },
  }
}

afterEach(() => {
  for (const value of roots.splice(0)) rmSync(value, { recursive: true, force: true })
})

describe('Node Host 本地完整闭环', () => {
  it('生产WSS入口必须要求持久TrustStore', async () => {
    const host = new NodeHost({ identityPath: path.join(root(), 'node.json') })
    await expect(
      host.listenSecure({ key: 'invalid', cert: 'invalid', ca: 'invalid' }),
    ).rejects.toThrow('NODE_TRUST_STORE_REQUIRED')
    expect(host.diagnostics()).toMatchObject({ secureListening: false, trustedNodes: 0 })
  })

  it('身份应持久稳定，配对 Code 应一次性消费并签发可验证证书', () => {
    const issuerStore = new FileNodeIdentityStore(path.join(root(), 'issuer.json'))
    const nodeStore = new FileNodeIdentityStore(path.join(root(), 'node.json'))
    const descriptorBase = {
      displayName: '节点',
      facets: ['capability', 'compute'] as const,
      trust: 'local' as const,
      platform: { os: 'linux' as const, runtime: 'node' as const },
      protocolVersion: 1 as const,
      registeredAt: new Date().toISOString(),
    }
    const issuer = issuerStore.loadOrCreate(descriptorBase)
    const node = nodeStore.loadOrCreate({ ...descriptorBase, trust: 'untrusted' })
    expect(nodeStore.loadOrCreate(descriptorBase).descriptor.nodeId).toBe(node.descriptor.nodeId)
    const authority = new PairingAuthority(
      issuer.descriptor.nodeId,
      issuer.privateKeyPem,
      issuer.publicKeyPem,
    )
    const challenge = authority.createChallenge('pair-123456')
    const pairingRequest = {
      challengeId: challenge.challengeId,
      pairingCode: 'pair-123456',
      descriptor: node.descriptor,
      publicKeyPem: node.publicKeyPem,
      proof: authority.createProof({
        challengeId: challenge.challengeId,
        pairingCode: 'pair-123456',
        privateKeyPem: node.privateKeyPem,
      }),
    }
    const certificate = authority.pair(pairingRequest)
    expect(authority.verifyCertificate(certificate)).toBe(true)
    expect(() => authority.pair(pairingRequest)).toThrow('PAIRING_CHALLENGE_INVALID')
  })

  it('TrustStore应持久化证书、拒绝指纹冲突并执行撤销Epoch', () => {
    const base = root()
    const issuer = new FileNodeIdentityStore(path.join(base, 'issuer.json')).loadOrCreate({
      displayName: '签发节点',
      facets: ['server'],
      trust: 'local',
      platform: { os: 'linux', runtime: 'node' },
      protocolVersion: 1,
      registeredAt: new Date().toISOString(),
    })
    const node = new FileNodeIdentityStore(path.join(base, 'node.json')).loadOrCreate({
      displayName: '远程节点',
      facets: ['capability'],
      trust: 'untrusted',
      platform: { os: 'linux', runtime: 'node' },
      protocolVersion: 1,
      registeredAt: new Date().toISOString(),
    })
    const trustPath = path.join(base, 'trust.json')
    const trust = new PersistentNodeTrustStore(trustPath)
    const authority = new PairingAuthority(
      issuer.descriptor.nodeId,
      issuer.privateKeyPem,
      issuer.publicKeyPem,
      trust,
    )
    const challenge = authority.createChallenge('trust-123456')
    const certificate = authority.pair({
      challengeId: challenge.challengeId,
      pairingCode: 'trust-123456',
      descriptor: node.descriptor,
      publicKeyPem: node.publicKeyPem,
      proof: authority.createProof({
        challengeId: challenge.challengeId,
        pairingCode: 'trust-123456',
        privateKeyPem: node.privateKeyPem,
      }),
    })

    const restarted = new PersistentNodeTrustStore(trustPath)
    expect(
      restarted.assertTrusted({
        nodeId: node.descriptor.nodeId,
        publicKeyFingerprint: node.descriptor.publicKeyFingerprint,
        certificate,
      }).trust,
    ).toBe('paired')
    expect(() =>
      restarted.trust({
        nodeId: node.descriptor.nodeId,
        publicKeyPem: 'other',
        publicKeyFingerprint: 'other',
        trust: 'paired',
        trustEpoch: 2,
        certificate: { ...certificate, publicKeyFingerprint: 'other', trustEpoch: 2 },
      }),
    ).toThrow('NODE_TRUST_FINGERPRINT_CONFLICT')
    expect(restarted.revoke(node.descriptor.nodeId, '设备遗失')).toBe(true)
    expect(() =>
      restarted.assertTrusted({
        nodeId: node.descriptor.nodeId,
        publicKeyFingerprint: node.descriptor.publicKeyFingerprint,
        certificate,
      }),
    ).toThrow('NODE_NOT_TRUSTED')
  })

  it('Chunked Transfer应支持乱序、幂等和中断恢复，并拒绝冲突块', () => {
    const sender = new ChunkedNodeTransferRegistry()
    const receiver = new ChunkedNodeTransferRegistry()
    const bytes = Buffer.from('跨节点分块传输需要保留合法前缀并校验最终摘要'.repeat(20))
    const manifest = sender.createManifest(bytes, 64)
    const chunks = sender.chunks(manifest, bytes)
    receiver.begin(manifest)
    receiver.accept(chunks[1]!)
    receiver.accept(chunks[0]!)
    receiver.accept(chunks[0]!)
    expect(receiver.nextMissingIndex(manifest.transferId)).toBe(2)
    expect(() =>
      receiver.accept({ ...chunks[0]!, base64: Buffer.from('冲突').toString('base64') }),
    ).toThrow('TRANSFER_CHUNK_CHECKSUM_MISMATCH')
    for (const chunk of chunks.slice(2)) receiver.accept(chunk)
    expect(receiver.complete(manifest.transferId)).toEqual(bytes)
  })

  it('传输错误结束当前等待，复用标识后按接收端缺块续传', async () => {
    const host = new NodeHost({ identityPath: path.join(root(), 'node.json') })
    const peer = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await once(peer, 'listening')
    const address = peer.address()
    if (!address || typeof address === 'string') throw new Error('无法读取本地端口')
    const client = new SecureWebSocketNodeTransport({
      url: `ws://127.0.0.1:${address.port}`,
      hello: host.hello(), ca: '', cert: '', key: '',
    })
    const receiver = new ChunkedNodeTransferRegistry()
    const transferId = randomUUID()
    const indices: number[] = []
    let received: Buffer | undefined
    let failure: string | undefined
    peer.on('connection', (socket) => {
      socket.on('message', (data) => {
        const request = JSON.parse(String(data)) as NodeTransportMessage
        if (request.type === 'hello') {
          socket.send(JSON.stringify({ ...host.hello(), agreedVersion: 1 }))
          return
        }
        const correlation = { protocolVersion: 1, messageId: randomUUID(), requestId: request.messageId, transferId }
        if (request.type === 'transfer.begin') {
          receiver.begin(request.manifest)
          // 旧回执迟到时，不能拒绝同一传输的新请求。
          if (failure) socket.send(failure)
        } else if (request.type === 'transfer.chunk') {
          indices.push(request.chunk.index)
          if (!failure && request.chunk.index === 1) {
            failure = JSON.stringify({ ...correlation, type: 'error', code: 'NODE_REQUEST_FAILED', message: '分块未写入' })
            socket.send(failure)
            return
          }
          receiver.accept(request.chunk)
        } else if (request.type === 'transfer.complete') {
          received = receiver.complete(request.transferId)
        }
        socket.send(JSON.stringify({
          ...correlation,
          type: 'transfer.receipt',
          nextMissingIndex: received ? 3 : receiver.nextMissingIndex(transferId),
          completed: Boolean(received),
        }))
      })
    })
    try {
      const bytes = Buffer.from([1, 2, 3, 4, 5, 6])
      const options = { transferId, chunkSize: 2 }
      await expect(client.transfer(serverId, bytes, options)).rejects.toThrow('分块未写入')
      await expect(client.transfer(serverId, bytes, { ...options, resumeFrom: 2 })).resolves.toBe(transferId)
      expect(indices).toEqual([0, 1, 1, 2])
      expect(received).toEqual(bytes)
    } finally {
      await client.close()
      await new Promise<void>((resolve) => peer.close(() => resolve()))
      await host.stop()
    }
  })

  it('InMemory Transport 应完成 Echo、Asset、幂等、Deadline 与取消', async () => {
    const host = new NodeHost({ identityPath: path.join(root(), 'node.json') })
    host.registerProbeProviders()
    await host.start()
    const transport = host.inMemoryTransport(serverId)
    const nodeId = host.identity.descriptor.nodeId

    const echoed = await transport.request(request(nodeId, 'echo', { hello: 'world' }))
    expect(echoed).toMatchObject({ state: 'completed', output: { echo: { hello: 'world' } } })

    const asset = createNodeAssetPayload({
      assetId: 'asset-1',
      mimeType: 'text/plain',
      bytes: Buffer.from('hello'),
    })
    const transformed = await transport.request(
      request(nodeId, 'transformAsset', { asset }, { idempotencyKey: 'asset-transform' }),
    )
    const outputAsset = (transformed.output as { asset: typeof asset }).asset
    expect(verifyNodeAssetPayload(outputAsset).toString()).toBe('HELLO')
    const cached = await transport.request(
      request(nodeId, 'transformAsset', { asset }, { idempotencyKey: 'asset-transform' }),
    )
    expect(cached.completedAt).toBe(transformed.completedAt)

    const expired = await transport.request(
      request(nodeId, 'delay', { durationMs: 10 }, { deadline: new Date(0).toISOString() }),
    )
    expect(expired.state).toBe('timed_out')

    const controller = new AbortController()
    const invocationId = randomUUID()
    const delayed = transport.request(
      request(nodeId, 'delay', { durationMs: 10_000 }, { invocationId }),
      controller.signal,
    )
    setTimeout(() => controller.abort(), 10)
    expect((await delayed).state).toBe('cancelled')
    await host.stop()
  })

  it('同键并发共享一次执行，回执关联本次调用，并隔离请求参数和身份', async () => {
    const host = new NodeHost({ identityPath: path.join(root(), 'node.json') })
    host.registerProbeProviders()
    await host.start()
    try {
      const node = host.identity.descriptor.nodeId
      const transport = host.inMemoryTransport(serverId)
      const send = (input: unknown) => request(node, 'echo', input, { idempotencyKey: 'one' })
      const first = send({ x: 1, y: 2 })
      const duplicate = send({ y: 2, x: 1 })
      const receipts = await Promise.all([transport.request(first), transport.request(duplicate)])
      const expected = {
        echo: { x: 1, y: 2 }, nodeId: node, invocationId: first.invocationId,
      }
      expect(receipts.map((item) => item.output)).toEqual([expected, expected])
      expect(receipts[1]?.invocationId).toBe(duplicate.invocationId)
      expect(await transport.request(send({ x: 9 }))).toMatchObject({
        state: 'failed', error: { code: 'NODE_IDEMPOTENCY_CONFLICT' },
      })
      const separate = send({ private: 'other' })
      separate.envelope.principalId = 'nana'
      expect(await transport.request(separate)).toMatchObject({
        state: 'completed', output: { echo: { private: 'other' }, invocationId: separate.invocationId },
      })
      const otherNode = send({ private: 'node' })
      otherNode.sourceNodeId = otherNode.envelope.sourceNodeId = 'another-node' as KernelNodeId
      expect(await host.runtime.invoke(otherNode)).toMatchObject({
        state: 'completed', output: { echo: { private: 'node' }, invocationId: otherNode.invocationId },
      })
    } finally {
      await host.stop()
    }
  })

  it('同键等待者超时或取消时独立返回，原调用可以继续完成', async () => {
    const host = new NodeHost({ identityPath: path.join(root(), 'node.json') })
    host.registerProbeProviders()
    await host.start()
    try {
      const node = host.identity.descriptor.nodeId
      const transport = host.inMemoryTransport(serverId)
      const options = { idempotencyKey: 'shared-delay' }
      const input = { durationMs: 50 }
      const original = transport.request(request(node, 'delay', input, options))
      const timedOut = await transport.request(
        request(node, 'delay', input, { ...options, deadline: new Date(0).toISOString() }),
      )
      expect(timedOut.state).toBe('timed_out')
      const controller = new AbortController()
      const observer = transport.request(request(node, 'delay', input, options), controller.signal)
      await Promise.resolve()
      controller.abort()
      expect((await observer).state).toBe('cancelled')
      expect(await original).toMatchObject({ state: 'completed', output: { delayedMs: 50 } })
    } finally {
      await host.stop()
    }
  })

  it('system.shell 应创建长时会话并按游标读取节点输出', async () => {
    const host = new NodeHost({ identityPath: path.join(root(), 'node.json') })
    host.registerSystemShellProvider()
    await host.start()
    const transport = host.inMemoryTransport(serverId)
    const nodeId = host.identity.descriptor.nodeId
    const command = process.platform === 'win32' ? 'echo remote-shell' : "printf 'remote-shell\\n'"
    const created = await transport.request(shellRequest(nodeId, 'create', { command }))
    expect(created.state).toBe('completed')
    const terminalId = (created.output as { terminalId: string }).terminalId
    const waited = await transport.request(
      shellRequest(nodeId, 'wait', { terminalId, cursor: 0, timeoutMs: 5_000 }),
    )
    expect(waited).toMatchObject({ state: 'completed' })
    expect((waited.output as { output: string }).output).toContain('remote-shell')
    const listed = await transport.request(shellRequest(nodeId, 'list', {}))
    expect(listed.output).toEqual(expect.arrayContaining([expect.objectContaining({ terminalId })]))
    await transport.request(shellRequest(nodeId, 'close', { terminalId }))
    await host.stop()
  })

  it('篡改 Asset 摘要必须 fail-closed', async () => {
    const host = new NodeHost({ identityPath: path.join(root(), 'node.json') })
    host.registerProbeProviders()
    await host.start()
    const asset = createNodeAssetPayload({
      assetId: 'asset-bad',
      mimeType: 'text/plain',
      bytes: Buffer.from('hello'),
    })
    const receipt = await host.inMemoryTransport(serverId).request(
      request(host.identity.descriptor.nodeId, 'transformAsset', {
        asset: { ...asset, sha256: 'bad' },
      }),
    )
    expect(receipt).toMatchObject({ state: 'failed', error: { code: 'NODE_PROVIDER_FAILED' } })
    await host.stop()
  })

  it('连接拒绝时Hello等待应单次失败且不产生未处理拒绝', async () => {
    const server = createServer()
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('测试端口不可用')
    await new Promise<void>((resolve) => server.close(() => resolve()))

    const transport = new LoopbackWebSocketNodeTransport(serverId, `ws://127.0.0.1:${address.port}`)
    await expect(transport.waitForHello()).rejects.toBeInstanceOf(Error)
    await new Promise((resolve) => setTimeout(resolve, 20))
  })

  it('Loopback WebSocket 应完成 Hello、跨进程协议 Invocation 与 Receipt', async () => {
    const host = new NodeHost({ identityPath: path.join(root(), 'node.json') })
    host.registerProbeProviders()
    await host.start()
    const port = await host.listenLoopback(0)
    const transport = new LoopbackWebSocketNodeTransport(serverId, `ws://127.0.0.1:${port}`)
    const receipt = await transport.request(
      request(host.identity.descriptor.nodeId, 'echo', { carrier: 'websocket' }),
    )
    expect(receipt).toMatchObject({
      state: 'completed',
      output: { echo: { carrier: 'websocket' } },
    })
    await transport.waitForHello()
    expect(transport.hello?.descriptor.nodeId).toBe(host.identity.descriptor.nodeId)
    expect(transport.hello?.offers[0]?.placement?.executionLocation).toBe('remote-capability-node')
    await transport.close()
    await host.stop()
  })

  it('Loopback WebSocket应拒绝外部网页Origin并允许localhost Surface', async () => {
    const host = new NodeHost({ identityPath: path.join(root(), 'node.json') })
    await host.start()
    const port = await host.listenLoopback(0)
    const denied = new WebSocket(`ws://127.0.0.1:${port}`, { origin: 'https://evil.example' })
    await expect(
      new Promise<void>((resolve, reject) => {
        denied.once('open', () => reject(new Error('外部Origin不应建立连接')))
        denied.once('error', () => resolve())
      }),
    ).resolves.toBeUndefined()
    const allowed = new WebSocket(`ws://127.0.0.1:${port}`, { origin: 'http://127.0.0.1:5178' })
    await expect(
      new Promise<void>((resolve, reject) => {
        allowed.once('open', () => resolve())
        allowed.once('error', reject)
      }),
    ).resolves.toBeUndefined()
    allowed.close()
    await host.stop()
  })
})
