import { zValidator } from '@hono/zod-validator'
import { type AuthVariables, requireAdminIfEnforced } from '@server/lib/auth-middleware'
import { toFfmpegHwAccel } from '@server/lib/ffmpeg-video'
import { prisma } from '@server/lib/prisma'
import {
  type BenchmarkHistoryResponse,
  type BenchmarkLog,
  BenchmarkLogSchema,
  BenchmarkRequestSchema,
  type BenchmarkResponse,
  CreateEncodeProfileSchema,
  type EncodeProfile,
  EncodeProfileSchema,
  type HwAccelType,
  isSupportedEncoderCombo,
  UNSUPPORTED_ENCODER_COMBO_MESSAGE,
  UpdateEncodeProfileSchema
} from '@server/schemas/encode-profile.dto'
import type { RuleEncodeCodec } from '@server/schemas/recording-rule.dto'
import { benchmarkProfile, isBenchmarkBusy } from '@server/services/encode-benchmark'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'

const IdParamSchema = z.object({ id: z.string().uuid() })

function serialize(row: {
  id: string
  name: string
  mode: string
  codec: string
  quality: string
  timing: string
  hwAccel: string
  rateControl: string
  bitrateKbps: number
  qpValue: number
  isDefault: boolean
  keepOriginalResolution: boolean
  resolution: string
  deleteOriginal: boolean
  createdAt: Date
  updatedAt: Date
}): EncodeProfile {
  return EncodeProfileSchema.parse({
    id: row.id,
    name: row.name,
    mode: row.mode,
    codec: row.codec,
    quality: row.quality,
    timing: row.timing,
    hwAccel: row.hwAccel,
    rateControl: row.rateControl,
    bitrateKbps: row.bitrateKbps,
    qpValue: row.qpValue,
    isDefault: row.isDefault,
    keepOriginalResolution: row.keepOriginalResolution,
    resolution: row.resolution,
    deleteOriginal: row.deleteOriginal,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString()
  })
}

export async function ensureDefaultEncodeProfile(): Promise<void> {
  const count = await prisma.encodeProfile.count()
  if (count > 0) return
  await prisma.encodeProfile.create({
    data: {
      name: '標準 (CPU / AVC)',
      codec: 'avc',
      quality: 'medium',
      timing: 'immediate',
      hwAccel: 'cpu',
      isDefault: true
    }
  })
}

function serializeBenchmarkLog(row: {
  id: string
  createdAt: Date
  profileId: string | null
  profile: { name: string } | null
  codec: string
  hwAccel: string
  rateControl: string
  bitrateKbps: number
  qpValue: number
  keepOriginalResolution: boolean
  resolution: string
  ok: boolean
  fps: number
  wallSeconds: number
  reason: string | null
}): BenchmarkLog {
  return BenchmarkLogSchema.parse({
    ...row,
    createdAt: row.createdAt.toISOString(),
    profileId: row.profileId,
    profileName: row.profile?.name ?? null
  })
}

/** Postgres CHECK violation (23514) of `encode_profiles_hw_accel_codec_chk`, surfaced via Prisma/pg. */
const HW_ACCEL_CODEC_CHECK = 'encode_profiles_hw_accel_codec_chk'

function isEncoderComboViolation(err: unknown): boolean {
  for (let cur: unknown = err, depth = 0; cur && depth < 5; depth++) {
    if (typeof cur !== 'object') break
    const e = cur as { code?: unknown; message?: unknown; meta?: unknown; cause?: unknown }
    if (typeof e.message === 'string' && e.message.includes(HW_ACCEL_CODEC_CHECK)) return true
    if (e.code === '23514' && JSON.stringify(e.meta ?? {}).includes(HW_ACCEL_CODEC_CHECK)) return true
    cur = e.cause ?? e.meta
  }
  return false
}

/** Defence in depth: the DB constraint is the final arbiter if the row-locked check is ever bypassed. */
function mapEncoderComboViolation(err: unknown): never {
  if (isEncoderComboViolation(err)) throw new HTTPException(400, { message: UNSUPPORTED_ENCODER_COMBO_MESSAGE })
  throw err
}

const encodeProfilesRoute = new Hono<{ Variables: AuthVariables }>()
  .get('/', async (c) => {
    const rows = await prisma.encodeProfile.findMany({ orderBy: [{ isDefault: 'desc' }, { name: 'asc' }] })
    return c.json({ profiles: rows.map(serialize) })
  })

  .post('/', zValidator('json', CreateEncodeProfileSchema), async (c) => {
    requireAdminIfEnforced(c)
    const body = c.req.valid('json')
    const row = await prisma.$transaction(async (tx) => {
      if (body.isDefault) {
        await tx.encodeProfile.updateMany({ where: { isDefault: true }, data: { isDefault: false } })
      }
      return tx.encodeProfile.create({
        data: {
          name: body.name,
          mode: body.mode,
          codec: body.codec,
          quality: body.quality,
          timing: body.timing,
          hwAccel: body.hwAccel,
          rateControl: body.rateControl,
          bitrateKbps: body.bitrateKbps,
          qpValue: body.qpValue,
          isDefault: body.isDefault,
          keepOriginalResolution: body.keepOriginalResolution,
          resolution: body.resolution,
          deleteOriginal: body.deleteOriginal
        }
      })
    })
    return c.json(serialize(row), 201)
  })

  // /benchmark and /benchmark/history must be declared BEFORE /:id
  .post('/benchmark', zValidator('json', BenchmarkRequestSchema), async (c) => {
    requireAdminIfEnforced(c)
    const body = c.req.valid('json')
    if (isBenchmarkBusy()) {
      throw new HTTPException(409, { message: 'benchmark_busy' })
    }
    try {
      const result = await benchmarkProfile({
        hwAccel: toFfmpegHwAccel(body.hwAccel),
        codec: body.codec,
        rateControl: body.rateControl,
        bitrateKbps: body.bitrateKbps,
        qpValue: body.qpValue,
        keepOriginalResolution: body.keepOriginalResolution,
        resolution: body.resolution,
        ...(body.profileId !== undefined ? { profileId: body.profileId } : {})
      })
      return c.json(result satisfies BenchmarkResponse)
    } catch (err) {
      if (err instanceof Error && err.message === 'benchmark_busy') {
        throw new HTTPException(409, { message: 'benchmark_busy' })
      }
      throw err
    }
  })

  .get('/benchmark/history', async (c) => {
    requireAdminIfEnforced(c)
    const rows = await prisma.benchmarkLog.findMany({
      orderBy: { createdAt: 'desc' },
      take: 100,
      include: { profile: { select: { name: true } } }
    })
    return c.json({ items: rows.map(serializeBenchmarkLog) } satisfies BenchmarkHistoryResponse)
  })

  .delete('/benchmark/history', async (c) => {
    requireAdminIfEnforced(c)
    await prisma.benchmarkLog.deleteMany()
    return new Response(null, { status: 204 })
  })

  .get('/:id', zValidator('param', IdParamSchema), async (c) => {
    const { id } = c.req.valid('param')
    const row = await prisma.encodeProfile.findUnique({ where: { id } })
    if (!row) throw new HTTPException(404, { message: 'encode profile not found' })
    return c.json(serialize(row))
  })

  .patch('/:id', zValidator('param', IdParamSchema), zValidator('json', UpdateEncodeProfileSchema), async (c) => {
    requireAdminIfEnforced(c)
    const { id } = c.req.valid('param')
    const body = c.req.valid('json')

    const row = await prisma
      .$transaction(async (tx) => {
        // Row lock serialises concurrent partial PATCHes so the merged (hwAccel, codec) check below
        // always sees the latest committed values (e.g. `{hwAccel:'amf'}` racing `{codec:'vp9'}`).
        const [existing] = await tx.$queryRaw<Array<{ hwAccel: string; codec: string }>>`
          SELECT hw_accel::text AS "hwAccel", codec::text AS "codec"
          FROM encode_profiles WHERE id = ${id} FOR UPDATE`
        if (!existing) throw new HTTPException(404, { message: 'encode profile not found' })
        // Validate the merged result so a partial PATCH cannot produce an unsupported combination.
        const nextHwAccel = body.hwAccel ?? (existing.hwAccel as HwAccelType)
        const nextCodec = body.codec ?? (existing.codec as RuleEncodeCodec)
        if (!isSupportedEncoderCombo(nextHwAccel, nextCodec)) {
          throw new HTTPException(400, { message: UNSUPPORTED_ENCODER_COMBO_MESSAGE })
        }
        if (body.isDefault) {
          await tx.encodeProfile.updateMany({ where: { id: { not: id }, isDefault: true }, data: { isDefault: false } })
        }
        return tx.encodeProfile.update({
          where: { id },
          data: {
            ...(body.name !== undefined ? { name: body.name } : {}),
            ...(body.mode !== undefined ? { mode: body.mode } : {}),
            ...(body.codec !== undefined ? { codec: body.codec } : {}),
            ...(body.quality !== undefined ? { quality: body.quality } : {}),
            ...(body.timing !== undefined ? { timing: body.timing } : {}),
            ...(body.hwAccel !== undefined ? { hwAccel: body.hwAccel } : {}),
            ...(body.rateControl !== undefined ? { rateControl: body.rateControl } : {}),
            ...(body.bitrateKbps !== undefined ? { bitrateKbps: body.bitrateKbps } : {}),
            ...(body.qpValue !== undefined ? { qpValue: body.qpValue } : {}),
            ...(body.isDefault !== undefined ? { isDefault: body.isDefault } : {}),
            ...(body.keepOriginalResolution !== undefined
              ? { keepOriginalResolution: body.keepOriginalResolution }
              : {}),
            ...(body.resolution !== undefined ? { resolution: body.resolution } : {}),
            ...(body.deleteOriginal !== undefined ? { deleteOriginal: body.deleteOriginal } : {})
          }
        })
      })
      .catch(mapEncoderComboViolation)
    return c.json(serialize(row))
  })

  .delete('/:id', zValidator('param', IdParamSchema), async (c) => {
    requireAdminIfEnforced(c)
    const { id } = c.req.valid('param')
    const outcome = await prisma.$transaction(async (tx) => {
      const existing = await tx.encodeProfile.findUnique({ where: { id } })
      if (!existing) return 'not_found' as const
      if (existing.isDefault) return 'is_default' as const
      const total = await tx.encodeProfile.count()
      if (total <= 1) return 'last_profile' as const
      await tx.encodeProfile.delete({ where: { id } })
      return 'deleted' as const
    })

    if (outcome === 'not_found') throw new HTTPException(404, { message: 'encode profile not found' })
    if (outcome === 'is_default') {
      throw new HTTPException(400, {
        message: 'default profile cannot be deleted — mark another profile as default first'
      })
    }
    if (outcome === 'last_profile') {
      throw new HTTPException(400, { message: 'at least one encode profile must remain' })
    }
    return new Response(null, { status: 204 })
  })

export default encodeProfilesRoute
