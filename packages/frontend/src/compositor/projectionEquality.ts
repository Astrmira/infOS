/** 仅比较协议里的 JSON 数据。增量快照复用原引用，完整快照按字段核对同修订的真实变化。 */
export function sameProjectionData(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false
  if (Array.isArray(left)) {
    if (!Array.isArray(right) || left.length !== right.length) return false
    for (let i = 0; i < left.length; i++)
      if (!sameProjectionData(left[i], right[i])) return false
    return true
  }
  if (Array.isArray(right)) return false
  const a = left as Record<string, unknown>
  const b = right as Record<string, unknown>
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length) return false
  return keys.every(key =>
    Object.prototype.hasOwnProperty.call(b, key) && sameProjectionData(a[key], b[key]),
  )
}
