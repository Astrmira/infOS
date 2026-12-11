import { describe, expect, it } from 'vitest'
import { scopeFinishTask } from '../../../src/tools/finishTask/definition'
import { finishTaskTool } from '../../../src/tools/finishTask'
import manifest from '../../../src/tools/finishTask/manifest.json'

describe('完成工具的场景边界', () => {
  const { name, description, parameters } = manifest.toolDefinition
  const tool = { name, description, parameters }
  const side = { channel: 'desktop', main: false, continuous: false }

  it('同一份定义分别生成侧对话、主会话、任务和据点的参数', () => {
    const scoped = (scope: Parameters<typeof scopeFinishTask>[1]) => scopeFinishTask(tool, scope).parameters
    const direct = scoped(side)
    expect(direct.required).toContain('reply')
    expect(direct.properties).toHaveProperty('click_arm_msgs')
    expect(direct.properties).not.toHaveProperty('participation')
    expect(direct.properties).not.toHaveProperty('next_activity')
    expect(direct.properties).not.toHaveProperty('task_result')
    const main = scoped({ ...side, main: true, continuous: true })
    expect(main.properties).toHaveProperty('next_activity')
    expect(main.properties).not.toHaveProperty('participation')
    expect(main.required).not.toContain('reply')
    const task = scoped({ ...side, taskId: 'task' })
    expect(task.properties).toHaveProperty('task_result')
    expect(task.properties).not.toHaveProperty('next_activity')
    const room = scoped({ ...side, channel: 'group', sceneRoomId: 'living' })
    expect(room.properties).toHaveProperty('participation')
    expect(room.properties).toHaveProperty('next_activity')
    expect(room.required).not.toContain('reply')
  })

  it('普通对话忽略旧菜单带来的参与参数，真实房间仍校验参与状态', async () => {
    const ctx = { agentId: 'pero', sessionId: 's', source: 'desktop', threadId: 's', channel: 'desktop' }
    const args = { reply: '收到。', participation: { state: 'invalid' } }
    const result = await finishTaskTool.execute(args, ctx)
    expect(result).toMatchObject({ ok: true, output: expect.stringContaining('收到。') })
    expect(await finishTaskTool.execute({ participation: args.participation }, ctx))
      .toMatchObject({ ok: false, error: { code: 'FINISH_TASK_NO_REPLY' } })
    expect(await finishTaskTool.execute(args, { ...ctx, channel: 'group', sceneRoomId: 'living' }))
      .toMatchObject({ ok: false, error: { code: 'STRONGHOLD_PARTICIPATION_INVALID' } })
    expect(await finishTaskTool.execute({ participation: { state: 'listening' } }, { ...ctx, channel: 'group', sceneRoomId: 'living' }))
      .toMatchObject({ ok: true })
  })

  it('单聊主会话保留连续会话身份，完成工具仍要求并交付回复正文', async () => {
    const ctx = {
      agentId: 'pero', sessionId: 'main', threadId: 'main', channel: 'desktop', source: 'desktop',
      interactionMode: 'solo' as const,
      conversation: {
        assertCurrent() {}, publish: async () => ({ messageId: 1 }), wait: async () => [], resolve: async () => {},
      },
    }
    expect(await finishTaskTool.execute({}, ctx)).toMatchObject({ ok: false, error: { code: 'FINISH_TASK_NO_REPLY' } })
    expect(await finishTaskTool.execute({ reply: '我在。' }, ctx)).toMatchObject({ ok: true, output: expect.stringContaining('我在。') })
  })
})
