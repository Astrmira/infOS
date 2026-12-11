import { resolveInteractionMode, type InteractionMode } from '@infos/shared'
import { t } from '../i18n'

const modeLabels = {
  solo: { short: '单聊', full: '单聊模式' },
  minimal: { short: '极简', full: '极简模式' },
  chat: { short: '聊天', full: '聊天模式' },
  work: { short: '工作', full: '工作模式' },
} satisfies Record<InteractionMode, { short: string; full: string }>

export function interactionModeLabel(mode: InteractionMode, form: 'short' | 'full' = 'short'): string {
  return t('ui.chat', modeLabels[resolveInteractionMode(mode, 'work')][form])
}

/** 主会话使用固定类型标识，侧会话展示用户标题。 */
export function threadDisplayName(thread: { threadKind?: 'main' | 'side' | null; title?: string | null }): string {
  return thread.threadKind === 'main'
    ? t('ui.chat', '主会话')
    : thread.title || t('ui.navigation', '未命名会话')
}
