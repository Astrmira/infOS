import { describe, expect, it, vi } from 'vitest'
import { createBackendHealthMonitor } from '@infos/frontend/composables/dashboard/backendHealth'

describe('HTTP 健康探测', () => {
  it('仅连续失败才改变可用状态，成功探测立即恢复并清零失败次数', async () => {
    const probe = vi.fn<() => Promise<boolean>>()
    const monitor = createBackendHealthMonitor(probe)
    for (const [result, state] of [
      [false, 'unknown'], [true, 'healthy'], [false, 'healthy'], [true, 'healthy'],
      [false, 'healthy'], [false, 'unavailable'], [true, 'healthy'],
    ] as const) {
      probe.mockResolvedValueOnce(result)
      expect(await monitor.check()).toBe(result)
      expect(monitor.state.value).toBe(state)
    }
  })

  it('并发调用共享同一次超时，释放后取消在途请求并丢弃结果', async () => {
    vi.useFakeTimers()
    try {
      const probe = (signal: AbortSignal) => new Promise<boolean>((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
      const monitor = createBackendHealthMonitor(probe)
      const first = monitor.check()
      const concurrent = monitor.check()
      await vi.advanceTimersByTimeAsync(5_000)
      expect(await Promise.all([first, concurrent])).toEqual([false, false])
      expect(monitor.state.value).toBe('unknown')
      const pending = monitor.check()
      monitor.dispose()
      expect(await pending).toBe(false)
      expect(monitor.state.value).toBe('unknown')
    } finally {
      vi.useRealTimers()
    }
  })
})
