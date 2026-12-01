import { YsmModel } from '../src/authoring'
import type { PackSource } from '../src/authoring/pack'

/** 从空骨架制作四足桌宠。所有动作只引用该模型自行命名的骨骼。 */
export function whiteFox(): PackSource {
  const model = new YsmModel({
    width: 128,
    height: 128,
    texelsPerUnit: 2,
    boundsHeight: 2,
    boundsOffset: [0, 0.6, 0],
  })
  model.addBone('trunk', { pivot: [0, 7, 0] })
  model.addCube('trunk', {
    origin: [-3, 5, -4],
    size: [6, 5, 10],
    gradient: ['#ffffff', '#d3d8e8'],
  })
  model.addBone('muzzle', { parent: 'trunk', pivot: [0, 9, -3] })
  model.addCube('muzzle', { origin: [-3, 8, -8], size: [6, 5, 5], solidColor: '#f6f6ff' })
  model.addCube('muzzle', { origin: [-1.5, 8, -10], size: [3, 2, 2], solidColor: '#eeeeff' })
  model.addCube('muzzle', { origin: [-0.8, 9, -10.25], size: [1.6, 1, 0.5], solidColor: '#363048' })
  model.addMirroredCube('muzzle', 'muzzle', {
    origin: [-3, 12, -6],
    size: [1.7, 3, 1],
    rotation: [0, 0, 10],
    solidColor: '#dfbacd',
  })
  model.addMirroredCube('muzzle', 'muzzle', {
    origin: [-2, 10.2, -8.125],
    size: [0.8, 1, 0.2],
    solidColor: '#d49b38',
  })
  const walk: Record<string, { rotation: (string | number)[] }> = {}
  for (const [side, x] of [
    ['left', 2],
    ['right', -2],
  ] as const) {
    for (const [pair, z] of [
      ['fore', -2.5],
      ['hind', 4],
    ] as const) {
      const leg = pair + '_' + side
      model.addBone(leg, { parent: 'trunk', pivot: [x, 6, z] })
      model.addCube(leg, {
        origin: [x - 1, 0, z - 1],
        size: [2, 6, 2],
        gradient: ['#f8f6ff', '#afa9bc'],
      })
      const amplitude = (pair === 'fore') === (side === 'left') ? 22 : -22
      walk[leg] = { rotation: ['math.sin(q.anim_time * 360) * ' + amplitude, 0, 0] }
    }
  }
  model.addBone('brush', { parent: 'trunk', pivot: [0, 7, 5] })
  model.addCube('brush', {
    origin: [-1.5, 5.8, 5],
    size: [3, 3, 7],
    pivot: [0, 7, 5],
    rotation: [-18, 0, 0],
    gradient: ['#ffffff', '#c4c3dc'],
  })
  return {
    model,
    manifest: {
      spec: 2,
      metadata: { name: '白毛狐狸' },
      properties: { preview_animation: 'idle' },
      files: {
        player: {
          model: { main: 'models/main.json' },
          texture: ['textures/default.png'],
          animation: { main: 'animations/main.animation.json' },
        },
      },
    },
    previewFrame: { file: 'main', clip: 'walk', seconds: 0.25 },
    animations: {
      main: {
        format_version: '1.8.0',
        animations: {
          idle: {
            loop: true,
            animation_length: 2,
            bones: { brush: { rotation: [0, 'math.sin(q.anim_time * 180) * 12', 0] } },
          },
          walk: { loop: true, animation_length: 1, bones: walk },
        },
      },
    },
  }
}
