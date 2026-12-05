// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useNotificationStore } from '@infos/frontend/stores/useNotificationStore'

describe('设备通知的投递回执', () => {
  beforeEach(() => {
    localStorage.clear()
    setActivePinia(createPinia())
  })

  it('重连补发同一通知只确认一次，不同通知分别确认', () => {
    const store = useNotificationStore()
    const received: string[] = []
    for (const id of ['first', 'first', 'second']) {
      store.toastRemote(id, id, { duration: 0, onPresented: () => received.push(id) })
    }
    expect(received).toEqual(['first', 'second'])
  })

  it('重新建立客户端后可以从持久化回执识别已处理的通知', () => {
    useNotificationStore().toastRemote('already-presented', '通知', { duration: 0 })
    setActivePinia(createPinia())
    const restored = useNotificationStore()
    expect(restored.wasRemotePresented('already-presented')).toBe(true)
    expect(restored.wasRemotePresented('not-presented')).toBe(false)
  })

  it('排队期间的补发共享一个待处理项，交付后才记录回执', () => {
    const store = useNotificationStore()
    for (let i = 0; i < 3; i++) store.toast('占用投递位置', { duration: 0 })
    const received: string[] = []
    for (const attempt of ['原消息', '补发消息']) {
      store.toastRemote('queued', attempt, { duration: 0, onPresented: () => received.push(attempt) })
    }
    expect(received).toEqual([])
    expect(store.wasRemotePresented('queued')).toBe(false)
    // 释放两个位置，若重复入队，两份都会获确认。
    for (const slot of store.toasts.slice(0, 2)) store.removeToast(slot.id)
    expect(received).toEqual(['原消息'])
    expect(store.wasRemotePresented('queued')).toBe(true)
  })
})
