import { getLocale } from '@infos/shared/i18n'
import { getWebServerOrigin } from './transport'

/** 只共享对话配置读取。写入、切换身份或语言时立即失效，过期响应不能回填新条目。 */
const reads = new Map<string, { task: Promise<unknown>; until: number }>()

export function forgetChatReads(): void {
  reads.clear()
}

export function sharedChatRead<T>(key: string, read: () => Promise<T>, ttl = 0): Promise<T> {
  key = `${getWebServerOrigin()}:${getLocale()}:${key}`
  const saved = reads.get(key)
  if (saved && saved.until > Date.now()) return saved.task as Promise<T>
  if (reads.size >= 64) reads.delete(reads.keys().next().value!)
  const task = read()
  const entry = { task, until: Infinity }
  reads.set(key, entry)
  const drop = () => { if (reads.get(key) === entry) reads.delete(key) }
  void task.then(() => {
    if (ttl) entry.until = Date.now() + ttl
    else drop()
  }, drop)
  return task
}

if (typeof window !== 'undefined') {
  for (const event of ['infos:authorized', 'infos:unauthorized', 'infos:integrations-changed',
    'infos:model-capabilities-changed', 'infos:thread-reset', 'infos:gateway-ready'])
    window.addEventListener(event, forgetChatReads)
}
