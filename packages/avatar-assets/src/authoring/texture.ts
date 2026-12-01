/** 移植自 YSM AI Engine 的颜色、像素面和确定性层架装箱，见 THIRD_PARTY_NOTICES.md。 */
export type Rgba = [number, number, number, number]
export type Color = string | Rgba | [number, number, number]
export type Face = 'north' | 'south' | 'east' | 'west' | 'up' | 'down'
export const faces: Face[] = ['north', 'south', 'east', 'west', 'up', 'down']
export interface Pixels {
  width: number
  height: number
  data: Uint8Array
}
export interface FaceUV {
  uv: [number, number]
  uv_size: [number, number]
}

/** Python round 的中点取偶数语义用于像素尺寸与插值。 */
export function roundEven(value: number): number {
  const floor = Math.floor(value)
  return value - floor === 0.5 ? floor + Math.abs(floor % 2) : Math.round(value)
}

export function rgba(color: Color): Rgba {
  if (typeof color === 'string') {
    const hex = color.trim().replace(/^#/, '')
    if (!/^(?:[\da-f]{6}|[\da-f]{8})$/i.test(hex)) throw new Error('YSM_COLOR_INVALID')
    const bytes = Number.parseInt(hex.length === 6 ? hex + 'ff' : hex, 16)
    return [bytes >>> 24, (bytes >>> 16) & 255, (bytes >>> 8) & 255, bytes & 255]
  }
  if (![3, 4].includes(color.length) || color.some((v) => !Number.isInteger(v) || v < 0 || v > 255))
    throw new Error('YSM_COLOR_INVALID')
  return [color[0], color[1], color[2], color[3] ?? 255]
}

export function mix(a: Color, b: Color, ratio: number): Rgba {
  const from = rgba(a),
    to = rgba(b)
  const t = Math.max(0, Math.min(1, ratio))
  const channel = (i: 0 | 1 | 2 | 3) => roundEven(from[i] + (to[i] - from[i]) * t)
  return [channel(0), channel(1), channel(2), channel(3)]
}

export function dimension(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 4096)
    throw new Error('YSM_DIMENSION_INVALID')
  return value
}

export function paint(
  width: number,
  height: number,
  pixel: (x: number, y: number) => Color,
): Pixels {
  const data = new Uint8Array(dimension(width) * dimension(height) * 4)
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) data.set(rgba(pixel(x, y)), 4 * (y * width + x))
  return { width, height, data }
}

export function gradient(stops: readonly Color[], t: number): Rgba {
  if (stops.length === 3)
    return t <= 0.5 ? mix(stops[0]!, stops[1]!, t * 2) : mix(stops[1]!, stops[2]!, t * 2 - 1)
  if (stops.length !== 2) throw new Error('YSM_GRADIENT_INVALID')
  return mix(stops[0]!, stops[1]!, t)
}

/** 每个纹理面独占外扩区，侧条与四角都复制该面最近的边缘像素。 */
export class TextureAtlas {
  readonly data: Uint8Array
  private shelves: { y: number; height: number; used: number }[] = []
  private nextY = 0

  constructor(
    readonly width: number,
    readonly height: number,
    private border = 1,
  ) {
    this.data = new Uint8Array(dimension(width) * dimension(height) * 4)
    if (!Number.isInteger(border) || border < 0 || border > Math.min(width, height))
      throw new Error('YSM_BORDER_INVALID')
  }

  place(patch: Pixels, label: string, flip = false): FaceUV {
    const w = dimension(patch.width),
      h = dimension(patch.height),
      b = this.border
    if (patch.data.length !== w * h * 4) throw new Error('YSM_PIXEL_COUNT_INVALID')
    const pad = b ? 0 : 1
    const pw = w + 2 * b + pad,
      ph = h + 2 * b + pad
    const fit = b ? ph : h
    const available = this.shelves.filter((s) => s.used + pw <= this.width && fit <= s.height)
    let shelf: (typeof this.shelves)[number] | undefined
    for (const s of available) {
      if (
        s.height <= Math.max(fit + 4, Math.trunc(fit * 1.6)) &&
        (!shelf || s.height < shelf.height)
      )
        shelf = s
    }
    if (!shelf && this.nextY + fit > this.height) shelf = available[0]
    if (!shelf) {
      if (pw > this.width || this.nextY + fit > this.height)
        throw new Error('YSM_ATLAS_FULL: ' + label)
      shelf = { y: this.nextY, height: fit, used: 0 }
      this.shelves.push(shelf)
      this.nextY += ph
    }
    const u = shelf.used + b,
      v = shelf.y + b
    shelf.used += pw
    for (let y = -b; y < h + b; y++) {
      const sy = Math.max(0, Math.min(h - 1, y))
      for (let x = -b; x < w + b; x++) {
        const sx = Math.max(0, Math.min(w - 1, x))
        const src = 4 * (sy * w + (flip ? w - 1 - sx : sx))
        this.data.set(patch.data.subarray(src, src + 4), 4 * ((v + y) * this.width + u + x))
      }
    }
    return { uv: [u, v], uv_size: [w, h] }
  }
}
