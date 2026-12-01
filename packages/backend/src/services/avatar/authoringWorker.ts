import { parentPort, workerData } from 'node:worker_threads'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { createRequire } from 'node:module'
import ts from 'typescript'
import { newQuickJSWASMModuleFromVariant } from 'quickjs-emscripten-core'
import type variant from '@jitl/quickjs-singlefile-cjs-release-sync'
import { z } from 'zod'
import { compilePack, inspectModel } from '@infos/avatar-assets/authoring/pack'
import type { AvatarJob } from './authoringRunner'

// 源稿可生成任意骨架。跨出解释器时仅接受有限的几何、像素与数值关键帧。
const scalar = z.number().min(-65536).max(65536)
const vector = z.tuple([scalar, scalar, scalar])
const dimension = z.number().int().min(1).max(1024)
const id = z
  .string()
  .regex(/^[\p{L}\p{N}_.: -]{1,80}$/u)
  .refine((s) => !Object.hasOwn(Object.prototype, s) && s !== 'prototype')
const uvPair = z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative()])
const face = z.object({ uv: uvPair, uv_size: uvPair })
const cube = z.object({
  origin: vector,
  size: vector.refine((v) => v.every((n) => n >= 0)),
  pivot: vector.optional(),
  rotation: vector.optional(),
  inflate: scalar.optional(),
  uv: z.object({ north: face, south: face, east: face, west: face, up: face, down: face }),
})
const bone = z.object({
  name: id,
  parent: id.optional(),
  pivot: vector,
  rotation: vector.optional(),
  neverRender: z.boolean().optional(),
  cubes: z.array(cube).max(512).optional(),
})
const geometry = z.object({
  format_version: z.literal('1.12.0'),
  'minecraft:geometry': z.tuple([
    z.object({
      description: z.object({
        identifier: z.string().min(1).max(128),
        texture_width: dimension,
        texture_height: dimension,
        visible_bounds_width: scalar.positive(),
        visible_bounds_height: scalar.positive(),
        visible_bounds_offset: vector,
      }),
      bones: z.array(bone).min(1).max(256),
    }),
  ]),
})
const frame = z.union([
  vector,
  z.object({ post: vector, lerp_mode: z.enum(['linear', 'catmullrom']).optional() }).strict(),
])
const track = z.union([scalar, vector, z.record(z.string().regex(/^\d{1,5}(\.\d{1,6})?$/), frame)])
const clip = z
  .object({
    loop: z.boolean().optional(),
    animation_length: scalar.nonnegative().optional(),
    bones: z.record(
      id,
      z
        .object({ position: track.optional(), rotation: track.optional(), scale: track.optional() })
        .strict(),
    ),
  })
  .strict()
const output = z.object({
  geometry,
  animations: z.record(id, clip),
  previewFrame: z.object({ clip: id, seconds: scalar.nonnegative() }).optional(),
})

function transpile(source: string, filename: string) {
  const result = ts.transpileModule(source, {
    fileName: filename,
    reportDiagnostics: true,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  })
  const failure = result.diagnostics?.find((d) => d.category === ts.DiagnosticCategory.Error)
  if (failure) throw new Error(ts.flattenDiagnosticMessageText(failure.messageText, '\n'))
  return result.outputText
}

async function compile(source: string, job: AvatarJob, sdkDir: string) {
  const sdk = await Promise.all(
    ['texture', 'model'].map(async (key) =>
      transpile(await readFile(path.join(sdkDir, key + '.ts'), 'utf8'), key + '.ts'),
    ),
  )
  // 使用同一份作者接口源码；require 只存在于客体内，仅解析这两个内置模块。
  const guest = `
    const texture = ((exports) => { ${sdk[0]}; return exports })({});
    const modelApi = ((exports, require) => { ${sdk[1]}; return exports })({}, key => {
      if (key === './texture') return texture;
      throw Error('YSM_IMPORT_UNAVAILABLE: ' + key);
    });
    const entry = ((exports, require) => { ${transpile(source, 'source.ts')}; return exports.default })({}, key => {
      if (key === '@infos/avatar-assets/authoring') return {...texture, ...modelApi};
      throw Error('YSM_IMPORT_UNAVAILABLE: ' + key);
    });
    const draft = entry();
    const pixels = draft.model.atlas.data.buffer;
    JSON.stringify({geometry:draft.model.geometry(), animations:draft.animations || {}, previewFrame:draft.previewFrame});
  `
  const require = createRequire(workerData.loaderBase)
  const engine = await newQuickJSWASMModuleFromVariant(
    (require('@jitl/quickjs-singlefile-cjs-release-sync') as { default: typeof variant }).default,
  )
  const runtime = engine.newRuntime()
  runtime.setMemoryLimit(64 * 1024 * 1024)
  runtime.setMaxStackSize(512 * 1024)
  const deadline = Date.now() + 7000
  runtime.setInterruptHandler(() => Date.now() > deadline)
  const vm = runtime.newContext()
  try {
    const json = vm
      .unwrapResult(vm.evalCode(guest, 'source.js', { type: 'global' }))
      .consume((handle) => vm.getString(handle))
    if (json.length > 3 * 1024 * 1024) throw new Error('YSM_DRAFT_TOO_LARGE')
    const draft = output.parse(JSON.parse(json))
    const { description, bones } = draft.geometry['minecraft:geometry'][0]
    const names = new Set<string>()
    let cubes = 0
    for (const b of bones) {
      if (names.has(b.name) || (b.parent && !names.has(b.parent)))
        throw new Error('YSM_INVALID_HIERARCHY: ' + b.name)
      cubes += b.cubes?.length ?? 0
      names.add(b.name)
    }
    if (cubes > 512) throw new Error('YSM_DRAFT_TOO_LARGE')
    const width = description.texture_width,
      height = description.texture_height
    const pixels = vm.unwrapResult(vm.evalCode('pixels', 'atlas.js', { type: 'global' }))
    let data: Uint8Array
    try {
      const buffer = vm.getArrayBuffer(pixels)
      try {
        if (buffer.value.length !== width * height * 4) throw new Error('YSM_PIXEL_COUNT_INVALID')
        data = Uint8Array.from(buffer.value)
      } finally {
        buffer.dispose()
      }
    } finally {
      pixels.dispose()
    }
    const model = { atlas: { data, width, height }, geometry: () => draft.geometry }
    const animation = { format_version: '1.8.0', animations: draft.animations }
    if (job.action === 'inspect') return inspectModel(model, animation, job.frames)
    return compilePack({
      model,
      manifest: {
        spec: 2,
        metadata: { name: job.name },
        files: {
          player: {
            model: { main: 'models/main.json' },
            texture: ['textures/default.png'],
            animation: { main: 'animations/main.animation.json' },
          },
        },
      },
      animations: { main: animation },
      previewFrame: draft.previewFrame && { ...draft.previewFrame, file: 'main' },
    })
  } finally {
    vm.dispose()
    runtime.dispose()
  }
}

void compile(workerData.source, workerData.job, workerData.sdkDir).then(
  (result) => parentPort!.postMessage({ result }),
  (error) =>
    parentPort!.postMessage({
      error: (error instanceof Error ? error.message : String(error)).slice(0, 1200),
    }),
)
