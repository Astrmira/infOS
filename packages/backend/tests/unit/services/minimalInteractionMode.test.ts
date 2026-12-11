import { describe, expect, it, vi } from 'vitest'
import { fileURLToPath } from 'node:url'
import { MdpEngine } from '../../../src/services/prompt/mdpEngine'
import { isToolAllowedInInteractionMode } from '../../../src/tools/interactionMode'

const registry = { isChatEnabled: vi.fn(() => true), isRuntimeScoped: vi.fn(() => false) } as never
it('单聊的内置指引建议完成工具，角色的工作区片段在切回工作时恢复', () => {
  const engine = new MdpEngine(fileURLToPath(new URL('../../../src/services/mdp/prompts/', import.meta.url)))
  const solo = { interaction_mode: 'solo', flow_state: { currentGoal: '准备下午散步' } }
  const hint = engine.render('components/abilities/interaction_mode', solo)
  expect(hint).toContain('finish_task')
  const flow = engine.render('components/abilities/private_flow_protocol', solo)
  expect(flow).toContain('准备下午散步')
  expect(flow).not.toContain('update_flow_state')
  expect(engine.render('components/abilities/workspace', solo)).toBe('')
  expect(engine.render('components/abilities/workspace', { interaction_mode: 'work' })).toContain('send_file')
})

describe('Thread 极简模式', () => {
  it('主会话开放连续交流、更新心流和完成任务，侧会话开放后两项', () => {
    for (const name of ['conversation', 'finish_task', 'update_flow_state'])
      expect(isToolAllowedInInteractionMode(name, 'minimal', registry, 'main')).toBe(true)
    for (const name of ['finish_task', 'update_flow_state'])
      expect(isToolAllowedInInteractionMode(name, 'minimal', registry, 'side')).toBe(true)
    expect(isToolAllowedInInteractionMode('conversation', 'minimal', registry, 'side')).toBe(false)
    for (const name of [
      'take_screenshot',
      'query_event_notes',
      'query_facts',
      'clear_work_context',
      'read_file',
      'write_file',
      'edit_file',
      'get_file_info',
      'list_directory',
      'set_reminder',
      'list_reminders',
      'cancel_reminder',
      'schedule_follow_up',
      'suggest_next_step',
      'write_event_note',
      'revise_event_note',
      'search_knowledge',
      'write_fact',
      'supersede_fact',
      'delete_fact',
      'add_fact_object_alias',
      'remove_fact_object_alias',
      'manage_task',
      'ask_user',
      'update_state',
      'update_plan',
      'load_skill',
      'run_script',
      'expand_advanced_tools',
      'terminal_execute',
      'custom_tool',
    ]) {
      expect(isToolAllowedInInteractionMode(name, 'minimal', registry, 'main')).toBe(false)
      expect(isToolAllowedInInteractionMode(name, 'minimal', registry, 'side')).toBe(false)
    }
    expect(isToolAllowedInInteractionMode('terminal_execute', 'work', registry)).toBe(true)
  })
})
