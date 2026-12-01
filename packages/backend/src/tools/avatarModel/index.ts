import { z } from 'zod'
import type { BuiltinTool } from '../index'
import type { ResourceService } from '../../services/attachment/resourceService'
import { AvatarVersions, VERSION_PATTERN } from '../../services/avatar/avatarVersions'
import { inspectAvatarDraft } from '../../services/avatar/authoringRunner'
import type { InspectionFrame } from '@infos/avatar-assets/authoring/pack'
import { toolFailure, toolSuccess } from '../../services/execution/toolResult'
import { t } from '../../lib/i18n'
import { authoringGuide } from './guide'

const version = z
  .string()
  .transform((v) => v.replace(/^avatar-model:/, ''))
  .pipe(z.string().regex(VERSION_PATTERN))
const offset = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).default(0)
const sourcePath = z.string().trim().max(1024).regex(/\.ts$/i)
const inspectionFrame = z
  .object({
    view: z.enum(['front', 'side', 'back', 'threeQuarter']),
    clip: z.string().trim().min(1).max(80).optional(),
    seconds: z.number().finite().nonnegative().optional(),
  })
  .strict()
  .refine((frame) => frame.seconds === undefined || frame.clip !== undefined)
const defaultFrames: InspectionFrame[] = [{ view: 'front' }, { view: 'side' }, { view: 'back' }]
const input = z.discriminatedUnion('action', [
  z.object({ action: z.literal('guide') }),
  z.object({ action: z.literal('list'), offset }),
  z.object({
    action: z.literal('inspect'),
    source: sourcePath,
    frames: z.array(inspectionFrame).min(1).max(9).optional(),
  }),
  z.object({
    action: z.literal('build'),
    name: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .refine((v) => !/[\x00-\x1f]/.test(v)),
    source: sourcePath,
    base_version: version.optional(),
  }),
  z.object({ action: z.literal('source'), version, offset }),
  z.object({ action: z.literal('preview'), version }),
  z.object({ action: z.literal('export'), version }),
])

export function createAvatarModelTool(
  resources: ResourceService,
  versions: AvatarVersions,
): BuiltinTool['execute'] {
  return async (args, ctx) => {
    const parsed = input.safeParse(args)
    if (!parsed.success)
      return toolFailure(
        'YSM_INVALID_INPUT',
        args.action === 'inspect'
          ? t('server.tools', '请提供 .ts 源稿路径，可指定 1～9 个视角。采样时间需搭配动作名称。')
          : t('server.tools', '造型参数无效，请检查操作、源稿路径和版本号。'),
      )
    const p = parsed.data
    try {
      ctx.signal?.throwIfAborted()
      if (p.action === 'guide') return toolSuccess(authoringGuide)
      await resources.authorizeAvatarOwner(ctx)
      const readSource = async (path: string) =>
        (await resources.readDocumentSource(ctx, path, 192 * 1024)).bytes.toString('utf8')
      if (p.action === 'inspect') {
        const frames = p.frames ?? defaultFrames
        const pixels = await inspectAvatarDraft(await readSource(p.source), frames, ctx.signal)
        ctx.signal?.throwIfAborted()
        const columns = Math.min(3, frames.length)
        const labels = frames.map((frame) =>
          frame.clip ? `${frame.view} · ${frame.clip} @ ${frame.seconds ?? 0}s` : frame.view,
        )
        return toolSuccess(JSON.stringify({ source: p.source, frames, columns }), {
          avatarInspection: true,
          image: {
            name: `${p.source} | ${columns} columns | ${labels.join(' / ')}`,
            sourceRef: p.source,
            dataUri: 'data:image/png;base64,' + Buffer.from(pixels).toString('base64'),
          },
        })
      }
      if (p.action === 'list')
        return toolSuccess(JSON.stringify(await versions.list(ctx.agentId, p.offset)))
      if (p.action === 'source') {
        const text = (await versions.read(ctx.agentId, p.version, 'source.ts')).toString('utf8')
        const chunk = text.slice(p.offset, p.offset + 4000)
        return toolSuccess(
          JSON.stringify({
            version: p.version,
            source: chunk,
            nextOffset: p.offset + chunk.length < text.length ? p.offset + chunk.length : null,
          }),
        )
      }
      const info =
        p.action === 'build'
          ? await versions.build(
              ctx.agentId,
              p.name,
              await readSource(p.source),
              p.base_version,
              ctx.signal,
            )
          : await versions.info(ctx.agentId, p.version)
      ctx.signal?.throwIfAborted()
      const archive = p.action === 'export'
      const bytes = await versions.read(
        ctx.agentId,
        info.version,
        archive ? 'model.zip' : 'preview.png',
      )
      const resource = await resources.prepareAvatarOutput(
        ctx,
        info.version,
        info.name,
        bytes,
        archive,
      )
      return toolSuccess(
        JSON.stringify({
          success: true,
          ...info,
          ...(p.action === 'build' ? { sourcePath: p.source } : {}),
          artifact: 'avatar-model:' + info.version,
          resource,
          reference: 'attachment:' + resource.id,
        }),
      )
    } catch (error) {
      ctx.signal?.throwIfAborted()
      const detail = error instanceof Error ? error.message : String(error)
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT')
        return toolFailure('YSM_NOT_FOUND', t('server.tools', '未找到源稿或该角色的造型版本。'))
      return toolFailure(
        'YSM_AUTHORING_FAILED',
        t('server.tools', '造型制作失败：{0}', [detail.slice(0, 1200)]),
      )
    }
  }
}

let execute: BuiltinTool['execute'] | undefined
export function setAvatarModelService(resources: ResourceService, principals: string) {
  execute = createAvatarModelTool(resources, new AvatarVersions(principals))
}
export const avatarModelTool: BuiltinTool = {
  name: 'make_avatar_model',
  allowedSources: ['desktop', 'companion'],
  async execute(args, ctx) {
    if (!execute) return toolFailure('YSM_UNAVAILABLE', t('server.tools', '造型服务尚未就绪。'))
    return execute(args, ctx)
  },
}
