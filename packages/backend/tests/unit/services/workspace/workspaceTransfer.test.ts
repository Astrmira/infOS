import { mkdir, mkdtemp, readFile, readdir, rm, symlink } from 'node:fs/promises'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createAdaptorServer } from '@hono/node-server'
import { createWorkspaceRouter } from '@infos/backend/routers/workspace.router'
import { VirtualWorkspace } from '@infos/backend/services/execution/virtualWorkspace'
import { ExecutionSessionManager } from '@infos/backend/services/execution/executionSession'
import { WorkspaceBrowserService } from '@infos/backend/services/workspace/workspaceBrowserService'

const owner = { agentId: 'pero', threadId: 'thread-pero' }
const headers = { 'Content-Type': 'application/octet-stream' }
let fixture: string
let root: string
let router: ReturnType<typeof createWorkspaceRouter>

beforeEach(async () => {
  fixture = await mkdtemp(path.join(tmpdir(), 'workspace-transfer-'))
  root = path.join(fixture, 'workspace')
  await mkdir(path.join(root, '资料'), { recursive: true })
  const runtime = {
    sessions: new ExecutionSessionManager(),
    virtualWorkspace: new VirtualWorkspace(),
    workspace: { getWorkspaceRoot: () => root },
  }
  const service = new WorkspaceBrowserService(runtime as never, {
    getThread: async (id: string) =>
      id === owner.threadId ? { agentId: owner.agentId, channel: 'desktop' } : null,
  } as never)
  router = createWorkspaceRouter({ workspaceBrowserService: service, productivityRuntime: runtime } as never)
})
afterEach(() => rm(fixture, { recursive: true, force: true }))

function upload(name: string, body: Uint8Array<ArrayBuffer>, directory = '.') {
  return router.request('/upload?' + new URLSearchParams({ ...owner, name, directory }), {
    method: 'POST', headers, body,
  })
}
function download(file: string, agentId = owner.agentId) {
  return router.request('/content?' + new URLSearchParams({ ...owner, agentId, path: file, download: '1' }))
}

describe('工作区文件传输', () => {
  it('二进制原件上传到指定目录，并以原文件名和字节下载', async () => {
    const bytes = Uint8Array.of(0, 255, 128, 13, 10, 42)
    const name = '角色 设定 & 资料.bin'
    const relative = '资料/' + name
    const server = createAdaptorServer({ fetch: router.fetch, overrideGlobalObjects: false })
    server.listen(0, '127.0.0.1')
    try {
      await once(server, 'listening')
      const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
      const params = new URLSearchParams({ ...owner, name, directory: '资料' })
      const saved = await fetch(base + '/upload?' + params, { method: 'POST', headers, body: bytes })
      expect(saved.status).toBe(201)
      expect(await saved.json()).toMatchObject({ data: { path: relative, sizeBytes: bytes.length } })
      expect(await readFile(path.join(root, relative))).toEqual(Buffer.from(bytes))
      const query = new URLSearchParams({ ...owner, path: relative, download: '1' })
      const response = await fetch(base + '/content?' + query)
      expect(response.status).toBe(200)
      expect(response.headers.get('content-disposition')).toContain('attachment;')
      expect(response.headers.get('content-disposition')).toContain("filename*=UTF-8''" + encodeURIComponent(name))
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('根目录支持空文件，也保护已有同名目录', async () => {
    expect((await upload('empty.txt', Uint8Array.of())).status).toBe(201)
    const empty = await download('empty.txt')
    expect(empty.status).toBe(200)
    expect((await empty.arrayBuffer()).byteLength).toBe(0)
    expect((await upload('资料', Uint8Array.of(42))).status).toBe(409)
  })

  it('同名竞写只发布成功方的数据', async () => {
    const bodies = [Uint8Array.of(11), Uint8Array.of(93)]
    const responses = await Promise.all(bodies.map((body) => upload('shared.bin', body)))
    expect(responses.map((r) => r.status).sort()).toEqual([201, 409])
    const winner = responses.findIndex((r) => r.status === 201)
    expect(await readFile(path.join(root, 'shared.bin'))).toEqual(Buffer.from(bodies[winner]!))
  })

  it('取消正在读取的上传会清理未完成文件，再次分块上传保留全部字节', async () => {
    const endpoint = '/upload?' + new URLSearchParams({ ...owner, directory: '资料', name: 'stream.bin' })
    const stop = new AbortController()
    let sent = false
    const interrupted = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) stop.abort()
        else {
          controller.enqueue(Uint8Array.of(1))
          sent = true
        }
      },
    }, { highWaterMark: 0 })
    const init = { method: 'POST', headers, duplex: 'half' }
    const cancelled = await router.request(endpoint, { ...init, body: interrupted, signal: stop.signal })
    expect(cancelled.status).toBe(499)
    expect(await readdir(path.join(root, '资料'))).toEqual([])
    const complete = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Uint8Array.of(0, 255))
        controller.enqueue(Uint8Array.of(15, 66))
        controller.close()
      },
    })
    expect((await router.request(endpoint, { ...init, body: complete })).status).toBe(201)
    expect(await readFile(path.join(root, '资料', 'stream.bin'))).toEqual(Buffer.from([0, 255, 15, 66]))
  })

  it('读写均核验会话所属角色，上传仅限工作区内已有的可写目录', async () => {
    const outside = path.join(fixture, 'outside')
    await mkdir(outside)
    await symlink(outside, path.join(root, 'alias'), 'junction')
    const body = Uint8Array.of(5)
    expect((await upload('inside.bin', body)).status).toBe(201)
    expect((await download('inside.bin', 'other')).status).toBe(403)
    const params = new URLSearchParams({ ...owner, agentId: 'other', name: 'other.bin' })
    expect((await router.request('/upload?' + params, { method: 'POST', headers, body })).status).toBe(403)
    expect((await upload('missing.bin', body, 'missing')).status).toBe(404)
    expect((await upload('outside.bin', body, '..')).status).toBe(400)
    expect((await upload('../outside.bin', body)).status).toBe(400)
    expect((await upload('.env', body)).status).toBe(403)
    expect((await upload('outside.bin', body, 'alias')).status).toBe(403)
    expect(await readdir(outside)).toEqual([])
  })

  it('按实际接收的总量限流，传输失败会清理暂存并允许原名重传', async () => {
    const endpoint = '/upload?' + new URLSearchParams({ ...owner, directory: '资料', name: 'retry.bin' })
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Uint8Array.of(1))
        controller.enqueue(new Uint8Array(100 * 1024 * 1024))
        controller.close()
      },
    })
    const init = { method: 'POST', headers, body, duplex: 'half' }
    expect((await router.request(endpoint, init)).status).toBe(413)
    const incomplete = await router.request(endpoint, {
      method: 'POST', headers: { ...headers, 'Content-Length': '5' }, body: Uint8Array.of(1),
    })
    expect(incomplete.status).toBe(400)
    expect(await readdir(path.join(root, '资料'))).toEqual([])
    expect((await upload('retry.bin', Uint8Array.of(7), '资料')).status).toBe(201)
  })
})
