import { ref } from 'vue'

export type BackendHealth = 'unknown' | 'healthy' | 'unavailable'

/** 定时轮询和手动刷新共享一次 HTTP 探测，连续两次失败才确认故障。 */
export function createBackendHealthMonitor(probe: (signal: AbortSignal) => Promise<boolean>) {
  const state = ref<BackendHealth>('unknown')
  let failures = 0
  let pending: Promise<boolean> | undefined
  let controller: AbortController | undefined
  let disposed = false

  async function sample(): Promise<boolean> {
    const current = new AbortController()
    controller = current
    const timeout = setTimeout(() => current.abort(), 5_000)
    let healthy = false
    try {
      healthy = (await probe(current.signal)) && !current.signal.aborted
    } catch {
      // 请求失败与超时都计为一次失败。
    } finally {
      clearTimeout(timeout)
      controller = undefined
    }
    if (disposed) return false
    if (healthy) {
      failures = 0
      state.value = 'healthy'
    } else if (++failures >= 2) {
      state.value = 'unavailable'
    }
    return healthy
  }

  function check(): Promise<boolean> {
    if (disposed) return Promise.resolve(false)
    pending ??= sample().finally(() => {
      pending = undefined
    })
    return pending
  }

  function dispose(): void {
    disposed = true
    controller?.abort()
  }

  return { state, check, dispose }
}
