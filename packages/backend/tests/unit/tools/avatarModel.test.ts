import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { unzipSync, strFromU8 } from 'fflate'
import { afterEach, expect, it } from 'vitest'
import { resourceFromToolResult } from '@infos/shared'
import { AvatarVersions } from '../../../src/services/avatar/avatarVersions'
import { compileAvatarDraft } from '../../../src/services/avatar/authoringRunner'
import { ResourceService } from '../../../src/services/attachment/resourceService'
import { ExecutionSessionManager } from '../../../src/services/execution/executionSession'
import { VirtualWorkspace } from '../../../src/services/execution/virtualWorkspace'
import {
  setProductivityRuntime,
  clearProductivityRuntime,
} from '../../../src/tools/productivityRuntimeHolder'
import { createAvatarModelTool } from '../../../src/tools/avatarModel'
import { authoringGuide } from '../../../src/tools/avatarModel/guide'
import type { AttachmentService } from '../../../src/services/attachment/attachmentService'
import type { ToolContext } from '../../../src/services/agent/toolRegistry'

const ctx: ToolContext = {
  threadId: 'main-pero',
  sessionId: 'main-pero',
  agentId: 'pero',
  source: 'desktop',
  channel: 'desktop',
  pairId: 'turn-1',
  toolCallId: 'model-1',
}
afterEach(() => clearProductivityRuntime())

it('从当前会话源稿生成完整模型，重试、换稿和跨会话取回均保持版本归属', async () => {
  const root = await mkdtemp(path.join(process.env.PERO_DATA_DIR!, 'avatar-'))
  const workspace = path.join(root, 'workspace')
  await mkdir(workspace)
  const source = authoringGuide.slice(
    authoringGuide.indexOf('import {'),
    authoringGuide.indexOf('\n\n按父到子'),
  )
  await writeFile(path.join(workspace, 'model.ts'), source)
  setProductivityRuntime({
    sessions: new ExecutionSessionManager(),
    virtualWorkspace: new VirtualWorkspace(),
    workspace: { getWorkspaceRoot: () => workspace },
  } as never)
  const stored: Array<Parameters<AttachmentService['saveOutgoing']>[0]> = []
  const attachments = {
    async saveOutgoing(input: Parameters<AttachmentService['saveOutgoing']>[0]) {
      stored.push(input)
      return {
        id: 'out-' + stored.length,
        kind: input.kind,
        originalName: input.name,
        mimeType: input.mimeType,
        sizeBytes: input.bytes.length,
      }
    },
    toDto: () => ({}),
  }
  const resources = new ResourceService(
    attachments as never,
    {
      getThread: async (id: string) => ({
        agentId: id === 'main-nana' ? 'nana' : 'pero',
        channel: 'desktop',
      }),
    } as never,
  )
  const versions = new AvatarVersions(path.join(root, 'principals'))
  const tool = createAvatarModelTool(resources, versions)
  async function call(args: Record<string, unknown>, context = ctx) {
    const result = await tool(args, context)
    if (typeof result === 'string' || !result.ok)
      throw Error(typeof result === 'string' ? result : result.output)
    return JSON.parse(result.output)
  }
  const inspection = await tool({ action: 'inspect', source: 'model.ts' }, ctx)
  if (typeof inspection === 'string' || !inspection.ok) throw Error('草稿检查应当成功')
  expect(JSON.parse(inspection.output)).toEqual({
    source: 'model.ts',
    columns: 3,
    frames: [{ view: 'front' }, { view: 'side' }, { view: 'back' }],
  })
  expect(inspection.metadata?.image).toMatchObject({
    dataUri: expect.stringMatching(/^data:image\/png;base64,/),
  })
  expect(resourceFromToolResult('make_avatar_model', inspection.output)).toBeNull()
  expect(await call({ action: 'list' })).toMatchObject({ total: 0 })
  expect(stored).toHaveLength(0)
  const args = { action: 'build', source: 'model.ts', name: '桃团' }
  const first = await call(args)
  expect(resourceFromToolResult('make_avatar_model', JSON.stringify(first))).toMatchObject({
    kind: 'image',
    mimeType: 'image/png',
    id: 'out-1',
  })
  expect(stored[0]).toMatchObject({ threadId: ctx.threadId, pairId: ctx.pairId, agentId: 'pero' })
  expect((await call(args)).version).toBe(first.version)
  await writeFile(path.join(workspace, 'model.ts'), source.replace('[-3,1,-3]', '[-4,1,-3]'))
  const next = await call({ ...args, base_version: first.artifact })
  expect(next.baseVersion).toBe(first.version)
  expect(next.version).not.toBe(first.version)
  expect(
    (await call({ action: 'source', version: first.artifact }, { ...ctx, threadId: 'pero-2' }))
      .source,
  ).toBe(source)
  await call({ action: 'export', version: next.version })
  const zip = unzipSync(stored.at(-1)!.bytes)
  const geometry = JSON.parse(strFromU8(zip['models/main.json']!))
  expect(geometry['minecraft:geometry'][0].bones[0].cubes[0].origin).toEqual([-4, 1, -3])
  expect(strFromU8(zip['source.ts']!)).toContain('[-4,1,-3]')
  expect(
    (await call({ action: 'list' }, { ...ctx, threadId: 'main-nana', agentId: 'nana' })).total,
  ).toBe(0)
  await expect(
    call(
      { action: 'preview', version: first.version },
      { ...ctx, threadId: 'main-nana', agentId: 'nana' },
    ),
  ).rejects.toThrow()
  await expect(
    call({ action: 'preview', version: first.version }, { ...ctx, threadId: 'main-nana' }),
  ).rejects.toThrow()
}, 30000)

it('源稿无法导入宿主文件系统，取消会结束正在运行的工作线程', async () => {
  await expect(
    compileAvatarDraft(
      "import * as fs from 'node:fs'; export default function(){ return fs.readFileSync('model.ts') }",
      'model',
    ),
  ).rejects.toThrow('YSM_IMPORT_UNAVAILABLE')
  const controller = new AbortController()
  const pending = compileAvatarDraft(
    'export default function(){while(true) {}}',
    'model',
    controller.signal,
  )
  controller.abort(new Error('CANCEL_TEST'))
  await expect(pending).rejects.toThrow('CANCEL_TEST')
}, 20000)
