import type { ToolDefinition } from '../../services/pipeline/types'

/** 按实际调用场景提供收尾参数，注册表中的原始定义由所有会话共享。 */
export function scopeFinishTask(tool: ToolDefinition, scope: {
  channel: string
  sceneRoomId?: string
  main: boolean
  continuous: boolean
  taskId?: string
  realmId?: string
}): ToolDefinition {
  if (tool.name !== 'finish_task') return tool
  const original = tool.parameters.properties
  if (!original || typeof original !== 'object' || Array.isArray(original)) return tool
  const properties: Record<string, unknown> = { ...original }
  const room = scope.channel === 'group' && !!scope.sceneRoomId
  const canWait = !scope.taskId && !scope.realmId && (room || (scope.channel === 'desktop' && scope.main))
  if (!room) delete properties.participation
  if (!canWait) delete properties.next_activity
  if (!scope.taskId) delete properties.task_result
  const required = new Set<string>((Array.isArray(tool.parameters.required) ? tool.parameters.required : [])
    .filter((key): key is string => typeof key === 'string' && Object.hasOwn(properties, key)))
  if (!scope.continuous && scope.channel !== 'group' && properties.reply) {
    if (typeof properties.reply === 'object') properties.reply = { ...properties.reply, description: '交给用户的最终回复正文。' }
    required.add('reply')
  }
  return {
    ...tool,
    description: canWait ? tool.description : '提交本次最终回复，可同时更新角色状态。',
    parameters: { ...tool.parameters, properties, required: [...required] },
  }
}
