import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import { PNG } from 'pngjs'
import { describe, expect, it } from 'vitest'
import { skullHoodieGirl } from '../examples/skull-hoodie-girl/source'
import { whiteFox } from '../examples/white-fox'
import { compilePack, inspectModel, writeModelPack } from '../src/authoring/pack'
import { YsmModel } from '../src/authoring/model'
import { samplePose } from '../src/authoring/pose'

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, item]) => [key, sorted(item)]),
    )
  }
  return value
}

describe('YSM 建模数据', () => {
  it('同一视角采样保留根骨位移，拼图按请求时间顺序编码', () => {
    const model = new YsmModel({ width: 64, height: 64 })
    model.addBone('root', { pivot: [0, 0, 0] })
    model.addCube('root', { origin: [0, 0, 0], size: [2, 2, 2], solidColor: '#ffffff' })
    const animations = {
      format_version: '1.8.0',
      animations: {
        walk: { bones: { root: { position: { '0': [0, 0, 0], '1': [12, 0, 0] } } } },
      },
    }
    const png = PNG.sync.read(
      inspectModel(
        model,
        animations,
        [1, 0, 0.5].map((seconds) => ({
          view: 'front',
          clip: 'walk',
          seconds,
        })),
      ),
    )
    const cellWidth = png.height
    expect(png.width).toBe(3 * cellWidth)
    const centers = [0, 1, 2].map((cell) => {
      let sum = 0,
        count = 0
      for (let y = 0; y < png.height; y++)
        for (let x = 0; x < cellWidth; x++) {
          if (png.data[(y * png.width + cell * cellWidth + x) * 4 + 3]) {
            sum += x
            count++
          }
        }
      expect(count).toBeGreaterThan(0)
      return sum / count
    })
    expect(centers[0]!).toBeGreaterThan(centers[2]!)
    expect(centers[2]!).toBeGreaterThan(centers[1]!)
    expect(() => inspectModel(model, animations, [{ view: 'front', clip: 'missing' }])).toThrow(
      'YSM_CLIP_MISSING',
    )
  })
  it('骨骼枢轴与 Python 的四位小数中点取偶一致', () => {
    const model = new YsmModel()
    model.addBone('root', { pivot: [0.03125, -0.03125, 0.09375] })
    expect(model.geometry()['minecraft:geometry'][0]!.bones[0]!.pivot).toEqual([
      0.0312, -0.0312, 0.0938,
    ])
  })
  it('原版样例的完整几何、动作和解码像素与固定上游输出一致', () => {
    // 摘要取自上游 51ec9f5 的 Python 脚本输出，JSON 忽略键序和排版，PNG 比较原始 RGBA。
    const pack = compilePack(skullHoodieGirl())
    const expected = {
      'models/main.json': 'bf2601a7e11f7928260342232d73a7d31abea6d50c589e2c38eea52877870908',
      'models/arm.json': 'cb23aceb761978ac44823e14fed49a51c8f7c6bfadd95055b2dbaae17da81cbe',
      'animations/main.animation.json':
        'c234ee74932a91d14509fa417bbbb84b76eb9fc637dd37f3f672279fda413a6a',
      'animations/arm.animation.json':
        '597ba76b70b2020559e0a39cb13b3591b900be2afafeef743add87d5ec85e2df',
    }
    for (const [name, hash] of Object.entries(expected)) {
      const data = JSON.parse(Buffer.from(pack.get(name)!).toString('utf8'))
      expect(
        createHash('sha256')
          .update(JSON.stringify(sorted(data)))
          .digest('hex'),
        name,
      ).toBe(hash)
    }
    const image = PNG.sync.read(Buffer.from(pack.get('textures/default.png')!))
    expect([image.width, image.height]).toEqual([512, 512])
    expect(createHash('sha256').update(image.data).digest('hex')).toBe(
      '1d42427b0c5b85b443586e221350919e7880478965e032c45a02c883f8cec75b',
    )
  })

  it('动作数据按循环时间和局部关键帧采样', () => {
    const { animations } = skullHoodieGirl()
    const arm = samplePose(animations.arm!, 'use_mainhand:eat', 0.1)
    expect(arm.get('RightArm')!.rotation![0]).toBeCloseTo(-81)
    const { animations: fox } = whiteFox()
    const walk = samplePose(fox.main!, 'walk', 1.25)
    expect(walk.get('fore_left')!.rotation).toEqual([22, 0, 0])
    expect(walk.get('hind_left')!.rotation).toEqual([-22, 0, 0])
  })

  it('拒绝悬空动作和指向目录外的资源', () => {
    const source = whiteFox()
    source.animations.main!.animations.idle!.bones = { missing: {} }
    expect(() => compilePack(source)).toThrow('YSM_ANIMATION_BONE_MISSING')
    source.manifest.files!.player!.animation = { main: '../walk.json' }
    expect(() => compilePack(source)).toThrow('YSM_ANIMATION_PATH_INVALID')
  })

  it('两个草稿并发发布到同一目录时只保留成功版本，再次导出不能覆盖它', async () => {
    const root = await mkdtemp(path.join(process.env.PERO_DATA_DIR!, 'ysm-draft-'))
    const target = path.join(root, 'version')
    const drafts = [whiteFox(), whiteFox()]
    drafts[0]!.manifest.metadata!.name = '草稿甲'
    drafts[1]!.manifest.metadata!.name = '草稿乙'
    const results = await Promise.allSettled(drafts.map((d) => writeModelPack(target, d)))
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    const winner = drafts[results.findIndex((r) => r.status === 'fulfilled')]!
    const manifest = path.join(target, 'ysm.json')
    const published = await readFile(manifest, 'utf8')
    expect(JSON.parse(published).metadata.name).toBe(winner.manifest.metadata!.name)
    await expect(writeModelPack(target, whiteFox())).rejects.toThrow('YSM_DESTINATION_EXISTS')
    expect(await readFile(manifest, 'utf8')).toBe(published)
    expect(await readdir(root)).toEqual(['version'])
  })
})
