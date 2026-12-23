import { zValidator } from '@hono/zod-validator'
import { prisma } from '@server/lib/prisma'
import {
  type Channel,
  ChannelListQuerySchema,
  ChannelListResponseSchema,
  type MirakcProgram,
  type MirakcService
} from '@server/schemas/channel.dto'
import { assertValidChannelId, mirakcClient } from '@server/services/mirakc-client'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'

type SlotProgram = {
  id: string
  title: string
  startAtMs: number
  endAtMs: number
  synopsis?: string | undefined
}

function pickCurrentAndNext(
  programs: SlotProgram[],
  now: number
): { current: SlotProgram | null; next: SlotProgram | null } {
  let current: SlotProgram | null = null
  let next: SlotProgram | null = null

  for (const p of programs) {
    if (p.startAtMs <= now && now < p.endAtMs) {
      current = p
    } else if (p.startAtMs > now) {
      if (next === null || p.startAtMs < next.startAtMs) {
        next = p
      }
    }
  }
  return { current, next }
}

async function loadProgramsByChannelId(channelIds: string[], now: number): Promise<Map<string, SlotProgram[]>> {
  const nowDate = new Date(now)
  const lookahead = new Date(now + 6 * 60 * 60 * 1000)

  // Prefer indexed Postgres Program table over downloading 20MB /api/programs from mirakc on every request.
  const dbRows = await prisma.program.findMany({
    where: {
      channelId: { in: channelIds },
      startAt: { lt: lookahead },
      endAt: { gt: nowDate }
    },
    orderBy: { startAt: 'asc' },
    select: { id: true, channelId: true, title: true, description: true, startAt: true, endAt: true }
  })

  if (dbRows.length > 0) {
    const map = new Map<string, SlotProgram[]>()
    for (const row of dbRows) {
      let bucket = map.get(row.channelId)
      if (!bucket) {
        bucket = []
        map.set(row.channelId, bucket)
      }
      bucket.push({
        id: row.id,
        title: row.title,
        startAtMs: row.startAt.getTime(),
        endAtMs: row.endAt.getTime(),
        synopsis: row.description ?? undefined
      })
    }
    return map
  }

  // Fallback when DB has not been synced yet
  const mirakcMap = await mirakcClient.listAllProgramsByServiceId()
  const map = new Map<string, SlotProgram[]>()
  for (const [svcId, list] of mirakcMap) {
    map.set(
      String(svcId),
      list.map((p: MirakcProgram) => ({
        id: String(p.id),
        title: p.name ?? '(無題)',
        startAtMs: p.startAt,
        endAtMs: p.startAt + p.duration,
        synopsis: p.description
      }))
    )
  }
  return map
}

const channelsRoute = new Hono()
  .get('/', zValidator('query', ChannelListQuerySchema), async (c) => {
    const { type } = c.req.valid('query')

    let services: MirakcService[]
    try {
      services = await mirakcClient.listServices()
    } catch (_err) {
      throw new HTTPException(502, { message: 'mirakc unavailable' })
    }

    const tvServices = services.filter((s) => s.type === 0x01)
    const filtered = type ? tvServices.filter((s) => s.channel?.type === type) : tvServices

    const now = Date.now()
    const channelIds = filtered.map((s) => String(s.id))
    const programMap = channelIds.length > 0 ? await loadProgramsByChannelId(channelIds, now) : new Map()

    const channels: Channel[] = filtered.map((svc) => {
      const programs: SlotProgram[] = programMap.get(String(svc.id)) ?? []
      const { current, next } = pickCurrentAndNext(programs, now)

      return {
        id: String(svc.id),
        type: (svc.channel?.type ?? 'GR') as Channel['type'],
        serviceId: svc.serviceId,
        networkId: svc.networkId,
        name: svc.name,
        channelNumber: svc.channel?.channel ?? '',
        hasLogo: Boolean(svc.hasLogoData),
        currentProgram: current
          ? {
              id: current.id,
              title: current.title,
              startAt: new Date(current.startAtMs).toISOString(),
              endAt: new Date(current.endAtMs).toISOString(),
              synopsis: current.synopsis
            }
          : null,
        nextProgram: next
          ? {
              id: next.id,
              title: next.title,
              startAt: new Date(next.startAtMs).toISOString(),
              endAt: new Date(next.endAtMs).toISOString(),
              synopsis: next.synopsis
            }
          : null
      }
    })

    const body = ChannelListResponseSchema.parse({
      channels,
      updatedAt: new Date().toISOString()
    })

    return c.json(body)
  })
  .get('/:id/logo', async (c) => {
    let channelId: string
    try {
      channelId = assertValidChannelId(c.req.param('id'))
    } catch {
      throw new HTTPException(400, { message: 'invalid channelId' })
    }

    const upstreamUrl = mirakcClient.getLogoUrl(Number(channelId))
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 5_000)

    try {
      const res = await fetch(upstreamUrl, { signal: controller.signal })
      if (!res.ok) {
        await res.body?.cancel().catch(() => {})
        throw new HTTPException(404, { message: 'channel logo not available' })
      }
      const bytes = await res.arrayBuffer()
      const contentType = res.headers.get('content-type') ?? 'image/png'
      return c.body(bytes, 200, {
        'Content-Type': contentType,
        'Cache-Control': 'public, max-age=86400'
      })
    } catch (err) {
      if (err instanceof HTTPException) throw err
      throw new HTTPException(404, { message: 'channel logo not available' })
    } finally {
      clearTimeout(timer)
    }
  })

export default channelsRoute
