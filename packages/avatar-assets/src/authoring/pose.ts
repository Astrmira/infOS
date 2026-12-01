import type { AnimationFile } from './pack'
import type { Vec3 } from './model'
import type { BonePose } from './preview'

/** 静态出图使用上游 renderer.py 的数值子集。表达式只读时间和数学函数。 */
function scalar(value: unknown, time: number): number {
  if (typeof value === 'number') return value
  if (typeof value !== 'string' || value.length > 1024) return 0
  const tokens = value.match(/(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?|[a-z_][\w.]*|[^\s]/gi) ?? []
  let cursor = 0
  function primary(): number {
    const token = tokens[cursor++]
    if (token === '-') return -primary()
    if (token === '+') return primary()
    if (token === '(') {
      const result = sum()
      return tokens[cursor++] === ')' ? result : NaN
    }
    if (!token) return NaN
    if (/^(?:q|query)\.(?:anim_time|life_time)$/.test(token)) return time
    if (/^(?:q|query)\.modified_distance_moved$/.test(token)) return time * 4.5
    if (/^(?:q|query)\.modified_move_speed$/.test(token)) return 1
    if (token === 'math.pi') return Math.PI
    if (!token.startsWith('math.')) return Number(token)
    if (tokens[cursor++] !== '(') return NaN
    const args = [sum()]
    while (tokens[cursor] === ',') {
      cursor++
      args.push(sum())
    }
    if (tokens[cursor++] !== ')') return NaN
    const first = args[0]!
    switch (token) {
      case 'math.sin':
        return Math.sin((first * Math.PI) / 180)
      case 'math.cos':
        return Math.cos((first * Math.PI) / 180)
      case 'math.abs':
        return Math.abs(first)
      case 'math.min':
        return Math.min(...args)
      case 'math.max':
        return Math.max(...args)
      case 'math.clamp':
        return Math.max(args[1]!, Math.min(args[2]!, first))
      default:
        return NaN
    }
  }
  function product(): number {
    let total = primary()
    while (tokens[cursor] === '*' || tokens[cursor] === '/') {
      const operator = tokens[cursor++],
        term = primary()
      total = operator === '*' ? total * term : total / term
    }
    return total
  }
  function sum(): number {
    let total = product()
    while (tokens[cursor] === '+' || tokens[cursor] === '-') {
      const operator = tokens[cursor++],
        term = product()
      total = operator === '+' ? total + term : total - term
    }
    return total
  }
  const result = sum()
  return cursor === tokens.length && Number.isFinite(result) ? result : 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sampleTrack(track: unknown, time: number, fallback: number): Vec3 {
  if (track == null) return [fallback, fallback, fallback]
  if (Array.isArray(track))
    return [scalar(track[0], time), scalar(track[1], time), scalar(track[2], time)]
  if (!isRecord(track)) {
    const value = scalar(track, time)
    return [value, value, value]
  }
  if ('vector' in track || 'post' in track)
    return sampleTrack(track.vector ?? track.post, time, fallback)
  const frames = Object.entries(track)
    .map(([key, value]) => ({ time: Number(key), value }))
    .filter((f) => Number.isFinite(f.time))
    .sort((a, b) => a.time - b.time)
  const last = frames.at(-1)
  if (!last) return [fallback, fallback, fallback]
  const nextIndex = frames.findIndex((f) => f.time >= time)
  if (nextIndex <= 0)
    return sampleTrack(nextIndex === 0 ? frames[0]!.value : last.value, time, fallback)
  const prev = frames[nextIndex - 1]!,
    next = frames[nextIndex]!
  const left = sampleTrack(prev.value, time, fallback),
    right = sampleTrack(next.value, time, fallback)
  let alpha = (time - prev.time) / (next.time - prev.time)
  if (isRecord(prev.value) && prev.value.lerp_mode === 'catmullrom')
    alpha = alpha * alpha * (3 - 2 * alpha)
  return [
    left[0] + alpha * (right[0] - left[0]),
    left[1] + alpha * (right[1] - left[1]),
    left[2] + alpha * (right[2] - left[2]),
  ]
}

/** 将一帧动作解为局部骨骼姿态，供离线预览使用。 */
export function samplePose(
  file: AnimationFile,
  name: string,
  seconds: number,
): Map<string, BonePose> {
  const clip = file.animations[name]
  if (!Object.hasOwn(file.animations, name) || !clip) throw new Error('YSM_CLIP_MISSING: ' + name)
  if (!Number.isFinite(seconds)) throw new Error('YSM_FRAME_TIME_INVALID')
  const length = clip.animation_length ?? 0
  const time = clip.loop === true && length > 0 ? ((seconds % length) + length) % length : seconds
  const result = new Map<string, BonePose>()
  for (const [name, track] of Object.entries(clip.bones ?? {})) {
    if (isRecord(track))
      result.set(name, {
        rotation: sampleTrack(track.rotation, time, 0),
        position: sampleTrack(track.position, time, 0),
        scale: sampleTrack(track.scale, time, 1),
      })
  }
  return result
}
