import { type Vec3, type RenderableModel } from './model'
import { faces, type Face, type FaceUV, type Pixels } from './texture'

export interface BonePose {
  rotation?: Vec3
  position?: Vec3
  scale?: Vec3
}
interface Quad {
  points: Vec3[]
  uv: FaceUV
}
const radians = Math.PI / 180
const zero: Vec3 = [0, 0, 0]

/** 上游 renderer.py 的右手坐标变换，局部枢轴之后再应用父骨骼变换。 */
function transform(pivot: Vec3, base = zero, pose: BonePose = {}) {
  const [px, py, pz] = [-pivot[0], pivot[1], pivot[2]]
  const r = pose.rotation ?? zero,
    t = pose.position ?? zero,
    s = pose.scale ?? [1, 1, 1]
  const rx = -(base[0] + r[0]) * radians,
    ry = -(base[1] + r[1]) * radians,
    rz = (base[2] + r[2]) * radians
  const cx = Math.cos(rx),
    sx = Math.sin(rx),
    cy = Math.cos(ry),
    sy = Math.sin(ry),
    cz = Math.cos(rz),
    sz = Math.sin(rz)
  return (point: Vec3): Vec3 => {
    const x = (point[0] - px) * s[0],
      y = (point[1] - py) * s[1],
      z = (point[2] - pz) * s[2]
    const y1 = y * cx - z * sx,
      z1 = y * sx + z * cx
    const x2 = x * cy + z1 * sy
    return [
      px - t[0] + x2 * cz - y1 * sz,
      py + t[1] + x2 * sz + y1 * cz,
      pz + t[2] - x * sy + z1 * cy,
    ]
  }
}

const corners: Record<Face, number[]> = {
  north: [3, 2, 0, 1],
  south: [6, 7, 5, 4],
  east: [7, 3, 1, 5],
  west: [2, 6, 4, 0],
  up: [7, 6, 2, 3],
  down: [1, 0, 4, 5],
}

const tileSize = 320
type Bounds = { minX: number; maxX: number; minY: number; maxY: number }
const emptyBounds = (): Bounds => ({
  minX: Infinity,
  maxX: -Infinity,
  minY: Infinity,
  maxY: -Infinity,
})

function projectModel(model: RenderableModel, yaw: number, pose: ReadonlyMap<string, BonePose>) {
  const quads: Quad[] = []
  const transforms = new Map<string, (point: Vec3) => Vec3>()
  const hidden = new Set<string>()
  const yawRad = yaw * radians,
    pitch = 4 * radians
  let minX = Infinity,
    maxX = -Infinity,
    minY = Infinity,
    maxY = -Infinity
  for (const bone of model.geometry()['minecraft:geometry'][0]!.bones) {
    const adjustment = pose.get(bone.name)
    if (
      bone.neverRender ||
      (bone.parent && hidden.has(bone.parent)) ||
      adjustment?.scale?.some((v) => Math.abs(v) < 1e-4)
    ) {
      hidden.add(bone.name)
      continue
    }
    const local = transform(bone.pivot, bone.rotation, adjustment),
      parent = bone.parent && transforms.get(bone.parent)
    const world = parent ? (point: Vec3) => parent(local(point)) : local
    transforms.set(bone.name, world)
    for (const cube of bone.cubes ?? []) {
      const [ox, oy, oz] = cube.origin,
        [width, height, length] = cube.size,
        inflate = cube.inflate ?? 0
      const rotate = transform(cube.pivot ?? zero, cube.rotation)
      const vertices: Vec3[] = []
      for (let i = 0; i < 8; i++) {
        const [x, y, z] = world(
          rotate([
            i & 1 ? -ox + inflate : -(ox + width) - inflate,
            i & 2 ? oy + height + inflate : oy - inflate,
            i & 4 ? oz + length + inflate : oz - inflate,
          ]),
        )
        const cx = -x * Math.cos(yawRad) + z * Math.sin(yawRad),
          cz = x * Math.sin(yawRad) + z * Math.cos(yawRad)
        const vy = -y * Math.cos(pitch) - cz * Math.sin(pitch)
        vertices.push([cx, vy, cz * Math.cos(pitch) - y * Math.sin(pitch)])
        minX = Math.min(minX, cx)
        maxX = Math.max(maxX, cx)
        minY = Math.min(minY, vy)
        maxY = Math.max(maxY, vy)
      }
      for (const face of faces)
        quads.push({ points: corners[face].map((i) => vertices[i]!), uv: cube.uv[face] })
    }
  }
  return { quads, bounds: { minX, maxX, minY, maxY } }
}

function rasterize(model: RenderableModel, quads: Quad[], bounds: Bounds): Pixels {
  const size = tileSize
  const data = new Uint8Array(size * size * 4)
  const depth = new Float64Array(size * size).fill(Infinity)
  const { minX, maxX, minY, maxY } = bounds
  const scale = (size - 24) / Math.max(maxX - minX, maxY - minY, 1e-6)
  const offsetX = (size - (maxX + minX) * scale) / 2,
    offsetY = (size - (maxY + minY) * scale) / 2
  for (const { points, uv } of quads) {
    const [a, b, , d] = points as [Vec3, Vec3, Vec3, Vec3]
    const ax = a[0] * scale + offsetX,
      ay = a[1] * scale + offsetY
    const bx = (b[0] - a[0]) * scale,
      by = (b[1] - a[1]) * scale,
      dx = (d[0] - a[0]) * scale,
      dy = (d[1] - a[1]) * scale
    const det = bx * dy - by * dx
    if (Math.abs(det) < 1e-8) continue
    const xs = [ax, ax + bx, ax + dx, ax + bx + dx],
      ys = [ay, ay + by, ay + dy, ay + by + dy]
    const shade =
      0.78 +
      0.22 *
        Math.min(
          1,
          Math.abs(det) /
            (Math.hypot(bx, by, (b[2] - a[2]) * scale) * Math.hypot(dx, dy, (d[2] - a[2]) * scale)),
        )
    const x0 = Math.max(0, Math.floor(Math.min(...xs))),
      x1 = Math.min(size, Math.ceil(Math.max(...xs)))
    const y0 = Math.max(0, Math.floor(Math.min(...ys))),
      y1 = Math.min(size, Math.ceil(Math.max(...ys)))
    for (let y = y0; y < y1; y++)
      for (let x = x0; x < x1; x++) {
        const relX = x + 0.5 - ax,
          relY = y + 0.5 - ay
        const u = (relX * dy - relY * dx) / det,
          v = (bx * relY - by * relX) / det
        if (u < 0 || v < 0 || u >= 1 || v >= 1) continue
        const z = a[2] + (b[2] - a[2]) * u + (d[2] - a[2]) * v,
          index = y * size + x
        if (z >= depth[index]!) continue
        const src =
          4 *
          ((uv.uv[1] + Math.floor(v * uv.uv_size[1])) * model.atlas.width +
            uv.uv[0] +
            Math.floor(u * uv.uv_size[0]))
        const alpha = model.atlas.data[src + 3]!
        if (!alpha) continue
        depth[index] = z
        for (let c = 0; c < 3; c++)
          data[index * 4 + c] = Math.round(model.atlas.data[src + c]! * shade)
        data[index * 4 + 3] = alpha
      }
  }
  return { width: size, height: size, data }
}

/** 单幅交付预览按当前模型取景。 */
export function renderPreview(
  model: RenderableModel,
  yaw = -32,
  pose: ReadonlyMap<string, BonePose> = new Map(),
): Pixels {
  const scene = projectModel(model, yaw, pose)
  if (!scene.quads.length) throw new Error('YSM_MODEL_EMPTY')
  return rasterize(model, scene.quads, scene.bounds)
}

/** 同一视角下的动作采样共用取景框，保留整个人物的位移与缩放。 */
export function renderContactSheet(
  model: RenderableModel,
  frames: Array<{ yaw: number; pose: ReadonlyMap<string, BonePose> }>,
): Pixels {
  if (frames.length < 1 || frames.length > 9) throw new Error('YSM_INSPECTION_FRAME_COUNT')
  const boundsByYaw = new Map<number, Bounds>()
  const scenes = frames.map(({ yaw, pose }) => {
    const { bounds, quads } = projectModel(model, yaw, pose)
    const group = boundsByYaw.get(yaw) ?? emptyBounds()
    group.minX = Math.min(group.minX, bounds.minX)
    group.maxX = Math.max(group.maxX, bounds.maxX)
    group.minY = Math.min(group.minY, bounds.minY)
    group.maxY = Math.max(group.maxY, bounds.maxY)
    boundsByYaw.set(yaw, group)
    return { quads, group }
  })
  const columns = Math.min(3, frames.length)
  const width = columns * tileSize
  const height = Math.ceil(frames.length / columns) * tileSize
  const data = new Uint8Array(width * height * 4)
  scenes.forEach(({ quads, group }, index) => {
    if (!quads.length) return
    const tile = rasterize(model, quads, group)
    const x = (index % columns) * tileSize
    const y = Math.floor(index / columns) * tileSize
    for (let row = 0; row < tileSize; row++) {
      const start = row * tileSize * 4
      data.set(tile.data.subarray(start, start + tileSize * 4), ((y + row) * width + x) * 4)
    }
  })
  return { width, height, data }
}
