import {
  type Color,
  type Face,
  type FaceUV,
  type Pixels,
  TextureAtlas,
  dimension,
  faces,
  gradient,
  paint,
  roundEven,
} from './texture'

export type Vec3 = [number, number, number]
/** 完成建模后的只读数据接口，静态出图和目录导出共用。 */
export interface RenderableModel {
  readonly atlas: Pixels
  geometry(firstPersonArms?: boolean): ReturnType<YsmModel['geometry']>
}
export type FacePainter = (face: Face, width: number, height: number) => Pixels
export interface ModelOptions {
  identifier?: string
  width?: number
  height?: number
  texelsPerUnit?: number
  boundsWidth?: number
  boundsHeight?: number
  boundsOffset?: Vec3
  bleed?: number
}
export interface CubeOptions {
  origin: Vec3
  size: Vec3
  name?: string
  pivot?: Vec3
  rotation?: Vec3
  inflate?: number
  solidColor?: Color
  gradient?: [Color, Color] | [Color, Color, Color]
  faceColors?: Partial<Record<Face, Color>>
  patches?: Partial<Record<Face, Pixels>>
  painter?: FacePainter
  dimensions?: Partial<Record<Face, [number, number]>>
  faceScale?: Partial<Record<Face, number>>
  uvScale?: number
  shareSides?: boolean
}
export interface Cube {
  origin: Vec3
  size: Vec3
  uv: Record<Face, FaceUV>
  inflate?: number
  pivot?: Vec3
  rotation?: Vec3
}
export interface Bone {
  name: string
  parent?: string
  pivot: Vec3
  rotation?: Vec3
  neverRender?: boolean
  cubes: Cube[]
}

function coordinate(value: number): number {
  // 四位小数的中点中，能用二进制精确表示的都是 1/32 的奇数倍。
  // 只对真正的中点取偶，其余交由 toFixed 对原始双精度数舍入。
  if (Math.abs(value * 10000) < 2 ** 52 && Math.abs(value * 32) % 2 === 1) {
    return roundEven(value * 10000) / 10000
  }
  return Number(value.toFixed(4))
}

function vector(values: Vec3): Vec3 {
  if (!Array.isArray(values) || values.length !== 3 || !values.every(Number.isFinite))
    throw new Error('YSM_VECTOR_INVALID')
  return [coordinate(values[0]), coordinate(values[1]), coordinate(values[2])]
}

const otherSide = (face: Face) => (face === 'east' ? 'west' : face === 'west' ? 'east' : face)

/** YSM AI Engine 的骨骼及方块作者接口，实例对应一份完整模型。 */
export class YsmModel {
  readonly atlas: TextureAtlas
  private bones = new Map<string, Bone>()
  private cubeCount = 0
  constructor(private options: ModelOptions = {}) {
    for (const value of [options.boundsWidth, options.boundsHeight, options.texelsPerUnit]) {
      if (value !== undefined && (!Number.isFinite(value) || value <= 0))
        throw new Error('YSM_MODEL_DIMENSIONS_INVALID')
    }
    if (options.boundsOffset) vector(options.boundsOffset)
    this.atlas = new TextureAtlas(options.width ?? 512, options.height ?? 512, options.bleed ?? 1)
  }

  addBone(
    name: string,
    options: { parent?: string; pivot?: Vec3; rotation?: Vec3; neverRender?: boolean } = {},
  ) {
    if (!name.trim() || this.bones.has(name)) throw new Error('YSM_BONE_DUPLICATE: ' + name)
    if (options.parent !== undefined && !this.bones.has(options.parent))
      throw new Error('YSM_PARENT_MISSING: ' + options.parent)
    const bone: Bone = { name, pivot: vector(options.pivot ?? [0, 0, 0]), cubes: [] }
    if (options.parent !== undefined) bone.parent = options.parent
    const rotation = options.rotation && vector(options.rotation)
    if (rotation?.some((v) => Math.abs(v) > 1e-6)) bone.rotation = rotation
    if (options.neverRender) bone.neverRender = true
    this.bones.set(name, bone)
  }

  addCube(bone: string, options: CubeOptions) {
    this.writeCube(bone, options, false)
  }

  addMirroredCube(right: string, left: string, options: CubeOptions) {
    if (!this.bones.has(left)) throw new Error('YSM_BONE_MISSING: ' + left)
    this.addCube(right, options)
    const {
      origin: [x, y, z],
      size,
      rotation,
      pivot,
    } = options
    this.writeCube(
      left,
      {
        ...options,
        origin: [-(x + size[0]), y, z],
        pivot: pivot && [-pivot[0], pivot[1], pivot[2]],
        rotation: rotation && [rotation[0], -rotation[1], -rotation[2]],
      },
      true,
    )
  }

  private writeCube(owner: string, opts: CubeOptions, mirror: boolean) {
    const bone = this.bones.get(owner)
    if (!bone) throw new Error('YSM_BONE_MISSING: ' + owner)
    const origin = vector(opts.origin),
      size = vector(opts.size)
    const rotation = opts.rotation && vector(opts.rotation)
    const pivot = opts.pivot && vector(opts.pivot)
    if (opts.inflate !== undefined && !Number.isFinite(opts.inflate))
      throw new Error('YSM_INFLATE_INVALID')
    if (size.some((v) => v < 0)) throw new Error('YSM_SIZE_INVALID')
    const [sx, sy, sz] = size
    const label = opts.name ?? owner + '_' + this.cubeCount
    this.cubeCount++
    const uv = {} as Record<Face, FaceUV>
    let shared: FaceUV | undefined
    for (const face of faces) {
      const src = mirror ? otherSide(face) : face
      const scale = opts.faceScale?.[src] ?? opts.uvScale ?? this.options.texelsPerUnit ?? 2
      if (!Number.isFinite(scale) || scale <= 0) throw new Error('YSM_UV_SCALE_INVALID')
      const side = face === 'east' || face === 'west'
      const cap = face === 'up' || face === 'down'
      const [w, h] = opts.dimensions?.[face] ?? [
        Math.max(1, roundEven((side ? sz : sx) * scale)),
        Math.max(1, roundEven((cap ? sz : sy) * scale)),
      ]
      const share =
        opts.shareSides && !opts.painter && !opts.faceColors && !opts.patches && !opts.faceScale
      if (share && (opts.solidColor !== undefined || (opts.gradient && !cap))) {
        if (!shared) {
          const height = opts.solidColor !== undefined ? 2 : Math.max(2, h)
          shared = this.atlas.place(
            paint(
              2,
              height,
              (_, y) => opts.solidColor ?? gradient(opts.gradient!, y / (height - 1)),
            ),
            label,
          )
        }
        uv[face] = shared
        continue
      }
      const supplied = opts.patches?.[src] ?? opts.painter?.(src, dimension(w), dimension(h))
      const patch =
        supplied ??
        paint(w, h, (_, y) => {
          const color = opts.faceColors?.[src]
          if (color !== undefined) return color
          if (opts.gradient)
            return gradient(
              opts.gradient,
              cap ? (face === 'up' ? 0 : 1) : h === 1 ? 0.5 : y / (h - 1),
            )
          return opts.solidColor ?? '#f0ecfa'
        })
      uv[face] = this.atlas.place(patch, label, mirror && !!supplied)
    }
    const cube: Cube = { origin, size, uv }
    if (pivot) cube.pivot = pivot
    if (rotation?.some((v) => Math.abs(v) > 1e-6)) {
      cube.rotation = rotation
      cube.pivot ??= vector([origin[0] + sx / 2, origin[1] + sy / 2, origin[2] + sz / 2])
    }
    if (opts.inflate !== undefined && Math.abs(opts.inflate) > 1e-6)
      cube.inflate = coordinate(opts.inflate)
    bone.cubes.push(cube)
  }

  geometry(firstPersonArms = false) {
    const arms = new Set<string>()
    const bones: (Omit<Bone, 'cubes'> & { cubes?: Cube[] })[] = []
    for (const bone of this.bones.values()) {
      const root = bone.name === 'LeftArm' || bone.name === 'RightArm'
      if (root || (bone.parent && arms.has(bone.parent))) arms.add(bone.name)
      if (firstPersonArms && !arms.has(bone.name)) continue
      const { cubes, ...item } = bone
      if (firstPersonArms && root) {
        delete item.parent
        item.rotation = [0, 0, 0]
      }
      bones.push(cubes.length ? { ...item, cubes } : item)
    }
    return {
      format_version: '1.12.0',
      'minecraft:geometry': [
        {
          description: {
            identifier: this.options.identifier ?? 'geometry.model',
            texture_width: this.atlas.width,
            texture_height: this.atlas.height,
            visible_bounds_width: this.options.boundsWidth ?? 3,
            visible_bounds_height: this.options.boundsHeight ?? 3.5,
            visible_bounds_offset: this.options.boundsOffset ?? [0, 1.25, 0],
          },
          bones,
        },
      ],
    }
  }
}
