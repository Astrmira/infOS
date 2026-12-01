import { Worker } from 'node:worker_threads'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import type { InspectionFrame } from '@infos/avatar-assets/authoring/pack'

const require = createRequire(import.meta.url)
let active = 0

export type AvatarJob =
  | { action: 'build'; name: string }
  | { action: 'inspect'; frames: InspectionFrame[] }

export function compileAvatarDraft(source: string, name: string, signal?: AbortSignal) {
  return runAvatarWorker(source, { action: 'build', name }, signal)
}

export function inspectAvatarDraft(
  source: string,
  frames: InspectionFrame[],
  signal?: AbortSignal,
) {
  return runAvatarWorker(source, { action: 'inspect', frames }, signal)
}

function runAvatarWorker(
  source: string,
  job: Extract<AvatarJob, { action: 'build' }>,
  signal?: AbortSignal,
): Promise<Map<string, Uint8Array>>
function runAvatarWorker(
  source: string,
  job: Extract<AvatarJob, { action: 'inspect' }>,
  signal?: AbortSignal,
): Promise<Uint8Array>
/** TS 编译、客体执行、几何校验与像素渲染均在可终止的工作线程完成。 */
async function runAvatarWorker(
  source: string,
  job: AvatarJob,
  signal?: AbortSignal,
): Promise<Map<string, Uint8Array> | Uint8Array> {
  signal?.throwIfAborted()
  if (active >= 2) throw new Error('YSM_BUSY')
  const bundled = import.meta.url.endsWith('/daemon.mjs')
  const workerData = {
    source,
    job,
    loaderBase: fileURLToPath(import.meta.url),
    sdkDir: bundled
      ? fileURLToPath(new URL('./avatar-sdk/', import.meta.url))
      : path.dirname(require.resolve('@infos/avatar-assets/authoring')),
  }
  const worker = bundled
    ? new Worker(new URL('./avatar-model-worker.mjs', import.meta.url), {
        workerData,
        resourceLimits: { maxOldGenerationSizeMb: 192 },
      })
    : new Worker(
        `const {workerData}=require('node:worker_threads'); require(workerData.loader); require(workerData.entry)`,
        {
          eval: true,
          workerData: {
            ...workerData,
            loader: require.resolve('tsx/cjs'),
            entry: fileURLToPath(new URL('./authoringWorker.ts', import.meta.url)),
          },
          resourceLimits: { maxOldGenerationSizeMb: 192 },
        },
      )
  active++
  let timeout: NodeJS.Timeout | undefined
  let abort: (() => void) | undefined
  try {
    return await new Promise<Map<string, Uint8Array> | Uint8Array>((resolve, reject) => {
      abort = () => reject(signal?.reason ?? new Error('YSM_CANCELLED'))
      timeout = setTimeout(() => reject(new Error('YSM_TIMEOUT')), 20000)
      worker.once('error', reject)
      worker.once('exit', () => reject(new Error('YSM_WORKER_EXIT')))
      worker.once(
        'message',
        (reply: { error: string } | { result: Map<string, Uint8Array> | Uint8Array }) => {
          if ('result' in reply) resolve(reply.result)
          else reject(new Error(reply.error || 'YSM_WORKER_EXIT'))
        },
      )
      signal?.addEventListener('abort', abort, { once: true })
      if (signal?.aborted) abort()
    })
  } finally {
    if (abort) signal?.removeEventListener('abort', abort)
    clearTimeout(timeout)
    try {
      await worker.terminate()
    } finally {
      active--
    }
  }
}
