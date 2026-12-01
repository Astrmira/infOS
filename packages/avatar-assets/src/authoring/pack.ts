import { mkdir, mkdtemp, rename, rm, writeFile, lstat } from 'node:fs/promises'
import path from 'node:path'
import type { YsmConfig } from '../YsmManifestGenerator'
import type { RenderableModel, YsmModel } from './model'
import { encodePng } from './png'
import { renderContactSheet, renderPreview } from './preview'
import { samplePose } from './pose'
import { faces } from './texture'

export interface AnimationFile {
  format_version: string
  animations: Record<
    string,
    { bones?: Record<string, unknown>; loop?: boolean | string; animation_length?: number }
  >
}
export interface PackSource<Model extends RenderableModel = YsmModel> {
  model: Model
  manifest: YsmConfig
  animations: Record<string, AnimationFile>
  languages?: Record<string, Record<string, string>>
  previewFrame?: { file: string; clip: string; seconds: number }
}

/** 文件名由导出器固定，清单、动画骨骼和几何资源在提交目录前一起核对。 */
export function compilePack({
  model,
  manifest,
  animations,
  languages,
  previewFrame,
}: PackSource<RenderableModel>): Map<string, Uint8Array> {
  const player = manifest.files?.player
  if (
    manifest.spec !== 2 ||
    !manifest.metadata?.name?.trim() ||
    player?.model?.main !== 'models/main.json'
  )
    throw new Error('YSM_MANIFEST_INVALID')
  if (player.texture?.length !== 1 || player.texture[0] !== 'textures/default.png')
    throw new Error('YSM_TEXTURE_PATH_INVALID')
  if (player.animation_controllers?.length) throw new Error('YSM_CONTROLLERS_UNSUPPORTED')
  if (manifest.files?.language_path !== undefined && manifest.files.language_path !== 'lang')
    throw new Error('YSM_LANGUAGE_PATH_INVALID')
  const files = new Map<string, Uint8Array>()
  const put = (name: string, value: unknown) =>
    files.set(name, Buffer.from(JSON.stringify(value, null, 2) + '\n'))
  const geometry = validatedGeometry(model)
  const bones = geometry['minecraft:geometry'][0]!.bones
  const names = new Set(bones.map((b) => b.name))
  put('models/main.json', geometry)
  if (player.model.arm !== undefined) {
    if (player.model.arm !== 'models/arm.json' || !names.has('LeftArm') || !names.has('RightArm'))
      throw new Error('YSM_ARMS_INVALID')
    put('models/arm.json', model.geometry(true))
  }
  const animationPaths = new Set<string>()
  for (const [key, rel] of Object.entries(player.animation ?? {})) {
    if (
      !/^[a-z0-9_-]+$/i.test(key) ||
      /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(key) ||
      rel !== 'animations/' + key + '.animation.json' ||
      animationPaths.has(rel.toLowerCase()) ||
      !Object.hasOwn(animations, key)
    )
      throw new Error('YSM_ANIMATION_PATH_INVALID')
    animationPaths.add(rel.toLowerCase())
    validateAnimationBones(animations[key]!, names)
    put(rel, animations[key])
  }
  if (Object.keys(animations).length !== Object.keys(player.animation ?? {}).length)
    throw new Error('YSM_ANIMATION_UNREFERENCED')
  for (const [locale, entries] of Object.entries(languages ?? {})) {
    if (!/^[a-z]{2}_[a-z]{2}$/.test(locale)) throw new Error('YSM_LOCALE_INVALID')
    put('lang/' + locale + '.json', entries)
  }
  files.set('textures/default.png', encodePng(model.atlas))
  files.set('avatar/preview.png', encodePng(renderPreview(model)))
  files.set('previews/front.png', encodePng(renderPreview(model, 0)))
  files.set('previews/side.png', encodePng(renderPreview(model, 90)))
  if (previewFrame) {
    const file = animations[previewFrame.file]
    if (!Object.hasOwn(animations, previewFrame.file) || !file)
      throw new Error('YSM_ANIMATION_PATH_INVALID')
    const pose = samplePose(file, previewFrame.clip, previewFrame.seconds)
    files.set('previews/pose.png', encodePng(renderPreview(model, -32, pose)))
  }
  put('ysm.json', {
    ...manifest,
    properties: { ...manifest.properties, infos_preserve_skeleton: true },
  })
  return files
}

function validatedGeometry(model: RenderableModel) {
  const geometry = model.geometry()
  const bones = geometry['minecraft:geometry'][0]!.bones
  if (!bones.some((bone) => bone.cubes?.length)) throw new Error('YSM_MODEL_EMPTY')
  for (const bone of bones) {
    for (const cube of bone.cubes ?? []) {
      for (const face of faces) {
        const uv = cube.uv[face]
        if (!uv || ![...uv.uv, ...uv.uv_size].every(Number.isSafeInteger))
          throw new Error('YSM_UV_INVALID: ' + bone.name)
        const [x, y] = uv.uv
        const [w, h] = uv.uv_size
        if (
          x < 0 ||
          y < 0 ||
          w < 1 ||
          h < 1 ||
          x + w > model.atlas.width ||
          y + h > model.atlas.height
        )
          throw new Error('YSM_UV_OUT_OF_BOUNDS: ' + bone.name)
      }
    }
  }
  return geometry
}

function validateAnimationBones(file: AnimationFile, names: Set<string>) {
  for (const [action, clip] of Object.entries(file.animations)) {
    for (const bone of Object.keys(clip.bones ?? {})) {
      if (!names.has(bone)) throw new Error('YSM_ANIMATION_BONE_MISSING: ' + action + '/' + bone)
    }
  }
}

const inspectionYaw = { front: 0, side: 90, back: 180, threeQuarter: -32 } as const
export interface InspectionFrame {
  view: keyof typeof inspectionYaw
  clip?: string
  seconds?: number
}

/** 按请求顺序生成一张草稿检查图，只渲染所选视角与动作帧。 */
export function inspectModel(
  model: RenderableModel,
  animation: AnimationFile,
  frames: InspectionFrame[],
) {
  const bones = validatedGeometry(model)['minecraft:geometry'][0]!.bones
  validateAnimationBones(animation, new Set(bones.map((bone) => bone.name)))
  const sheet = renderContactSheet(
    model,
    frames.map(({ view, clip, seconds }) => ({
      yaw: inspectionYaw[view],
      pose: clip ? samplePose(animation, clip, seconds ?? 0) : new Map(),
    })),
  )
  return encodePng(sheet)
}

/** 每次导出新目录；写入期间扫描器只能看到已经完成的模型。 */
export async function writeModelPack(destination: string, source: PackSource) {
  const target = path.resolve(destination)
  await mkdir(path.dirname(target), { recursive: true })
  await lstat(target).then(
    () => {
      throw new Error('YSM_DESTINATION_EXISTS')
    },
    (e: NodeJS.ErrnoException) => {
      if (e.code !== 'ENOENT') throw e
    },
  )
  const files = compilePack(source)
  const staging = await mkdtemp(path.join(path.dirname(target), '.infos-ysm-stage-'))
  try {
    for (const [name, bytes] of files) {
      const dest = path.join(staging, name)
      await mkdir(path.dirname(dest), { recursive: true })
      await writeFile(dest, bytes, { flag: 'wx' })
    }
    await rename(staging, target)
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}
