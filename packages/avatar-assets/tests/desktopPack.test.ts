import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { expect, it, vi } from 'vitest'

const env = await vi.hoisted(async () => {
  const { createRequire } = await import('node:module')
  const requireElectron = createRequire(new URL('../../../electron/package.json', import.meta.url))
  return {
    paths: { models: '', resources: '' },
    isDev: false,
    electron: requireElectron.resolve('electron'),
  }
})
vi.mock('../../../electron/main/utils/env', () => env)
vi.mock('../../../electron/main/services/steam', () => ({ getWorkshopInstallations: () => [] }))
vi.mock('../../../electron/main/utils/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn() } }))
vi.mock(env.electron, () => ({ app: { getAppPath: () => env.paths.resources } }))
import { scan3DModels } from '../../../electron/main/services/assets'
import { whiteFox } from '../examples/white-fox'
import { writeModelPack } from '../src/authoring/pack'
import { StandardBedrockProvider } from '../../frontend/src/components/avatar/lib/adapter/StandardBedrockProvider'

it('本地目录导出后通过桌宠扫描与 Bedrock 解析取得四足骨架和动作', async () => {
  env.paths.models = path.join(process.env.PERO_DATA_DIR!, 'authored')
  env.paths.resources = path.join(process.env.PERO_DATA_DIR!, 'resources')
  const dest = path.join(env.paths.models, 'fox')
  const source = whiteFox()
  source.model.addBone('GhostTailEnd', { parent: 'brush', pivot: [0, 7, 12] })
  source.model.addCube('GhostTailEnd', { origin: [-1, 6, 12], size: [2, 2, 2] })
  await writeModelPack(dest, source)
  const staging = path.join(env.paths.models, '.infos-ysm-stage-a123b4')
  mkdirSync(staging)
  writeFileSync(path.join(staging, 'ysm.json'), '{')
  const { models, issues } = await scan3DModels()
  expect(issues).toEqual([])
  expect(models.map((m) => m.name)).toEqual(['白毛狐狸'])
  const fox = models[0]!,
    base = new URL('.', fox.path).href
  expect(fox.thumbnail).toBe(base + 'avatar/preview.png')
  const resources = {
    model: base + 'models/main.json',
    texture: base + 'textures/default.png',
    animations: [base + 'animations/main.animation.json'],
  }
  expect(fox.manifest).toMatchObject({ resources, preserveSkeleton: true, boneFilterPatterns: [] })
  const manifest = fox.manifest as { resources: typeof resources; boneFilterPatterns: string[] }
  const provider = new StandardBedrockProvider(
    { name: fox.name, ...manifest.resources, animation: manifest.resources.animations },
    manifest.boneFilterPatterns,
  )
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
    const ref = String(url)
    if (!ref.startsWith(base)) throw new Error('UNEXPECTED_MODEL_URL')
    return new Response(readFileSync(path.join(dest, ref.slice(base.length)), 'utf8'))
  })
  try {
    const data = await provider.getModelData()
    expect(data.bones.map((b) => b.name)).toEqual([
      'trunk',
      'muzzle',
      'fore_left',
      'hind_left',
      'fore_right',
      'hind_right',
      'brush',
      'GhostTailEnd',
    ])
    expect(data.bones.at(-1)).toMatchObject({ parent: 'brush', cubes: [{ size: [2, 2, 2] }] })
    expect((await provider.getAnimations()).get('walk')).toMatchObject({
      bones: { fore_left: { rotation: ['math.sin(q.anim_time * 360) * 22', 0, 0] } },
    })
  } finally {
    fetch.mockRestore()
    provider.dispose()
  }
})
