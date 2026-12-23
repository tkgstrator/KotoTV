import { zValidator } from '@hono/zod-validator'
import { extractProgramGenres } from '@server/lib/arib-genre'
import { logger } from '@server/lib/logger'
import { prisma } from '@server/lib/prisma'
import type { MirakcProgram } from '@server/schemas/channel.dto'
import { type Program, ProgramListQuerySchema, ProgramListResponseSchema } from '@server/schemas/program.dto'
import { mirakcClient } from '@server/services/mirakc-client'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'

// EPG sync runs every 15 minutes; use 30m so healthy DB caches don't spuriously hit mirakc.
const STALE_THRESHOLD_MS = 30 * 60 * 1000
const MAX_RANGE_MS = 14 * 24 * 60 * 60 * 1000
const MAX_PROGRAMS_RETURNED = 5000

function toProgram(p: MirakcProgram, channelId: string, now: number): Program {
  const endMs = p.startAt + p.duration
  const uniqueGenres = extractProgramGenres(p.genres)

  return {
    id: String(p.id),
    channelId,
    title: p.name ?? '(無題)',
    description: p.description,
    startAt: new Date(p.startAt).toISOString(),
    endAt: new Date(endMs).toISOString(),
    genres: uniqueGenres,
    isRecordable: p.startAt > now
  }
}

async function fetchFromMirakc(params: {
  channelId?: string
  startAt: Date
  endAt: Date
  now: number
}): Promise<Program[]> {
  const { channelId, startAt, endAt, now } = params
  const startMs = startAt.getTime()
  const endMs = endAt.getTime()

  if (channelId !== undefined) {
    let mirakcPrograms: MirakcProgram[]
    try {
      mirakcPrograms = await mirakcClient.listProgramsInRange({ channelId, startAt, endAt })
    } catch (_err) {
      throw new HTTPException(502, { message: 'mirakc unavailable' })
    }
    return mirakcPrograms.slice(0, MAX_PROGRAMS_RETURNED).map((p) => toProgram(p, channelId, now))
  }

  let allByServiceId: Map<number, MirakcProgram[]>
  try {
    allByServiceId = await mirakcClient.listAllProgramsByServiceId()
    if (allByServiceId.size === 0) {
      throw new Error('empty map')
    }
  } catch (_err) {
    throw new HTTPException(502, { message: 'mirakc unavailable' })
  }

  const programs: Program[] = []
  for (const [mirakurunId, servicePrograms] of allByServiceId) {
    const cid = String(mirakurunId)
    for (const p of servicePrograms) {
      const programEnd = p.startAt + p.duration
      if (p.startAt < endMs && programEnd > startMs) {
        programs.push(toProgram(p, cid, now))
      }
    }
  }

  programs.sort((a, b) => {
    const tDiff = new Date(a.startAt).getTime() - new Date(b.startAt).getTime()
    if (tDiff !== 0) return tDiff
    return a.channelId < b.channelId ? -1 : a.channelId > b.channelId ? 1 : 0
  })

  return programs.slice(0, MAX_PROGRAMS_RETURNED)
}

const programsRoute = new Hono().get('/', zValidator('query', ProgramListQuerySchema), async (c) => {
  const { channelId, startAt: startAtStr, endAt: endAtStr } = c.req.valid('query')

  const startAt = new Date(startAtStr)
  const endAt = new Date(endAtStr)

  if (endAt <= startAt) {
    throw new HTTPException(400, { message: 'endAt must be after startAt' })
  }
  if (endAt.getTime() - startAt.getTime() > MAX_RANGE_MS) {
    throw new HTTPException(400, { message: 'time range cannot exceed 14 days' })
  }

  const now = Date.now()
  const nowDate = new Date(now)

  const dbRows = await prisma.program.findMany({
    where: {
      ...(channelId !== undefined ? { channelId } : {}),
      startAt: { lt: endAt },
      endAt: { gt: startAt }
    },
    orderBy: { startAt: 'asc' },
    take: MAX_PROGRAMS_RETURNED
  })

  if (dbRows.length > 0) {
    const programs: Program[] = dbRows.map((row) => ({
      id: row.id,
      channelId: row.channelId,
      title: row.title,
      description: row.description ?? undefined,
      startAt: row.startAt.toISOString(),
      endAt: row.endAt.toISOString(),
      genres: row.genres,
      isRecordable: row.startAt > nowDate
    }))

    const body = ProgramListResponseSchema.parse({ programs }) satisfies typeof ProgramListResponseSchema._type
    return c.json(body)
  }

  const newest = await prisma.program.findFirst({
    where: channelId !== undefined ? { channelId } : {},
    orderBy: { fetchedAt: 'desc' },
    select: { fetchedAt: true }
  })

  const isStale = newest === null || now - newest.fetchedAt.getTime() > STALE_THRESHOLD_MS

  if (!isStale) {
    const body = ProgramListResponseSchema.parse({ programs: [] }) satisfies typeof ProgramListResponseSchema._type
    return c.json(body)
  }

  logger.info(
    { module: 'programs-route', channelId, startAt: startAtStr, endAt: endAtStr },
    'DB empty/stale, falling back to Mirakc'
  )

  const programs = await fetchFromMirakc({
    ...(channelId !== undefined ? { channelId } : {}),
    startAt,
    endAt,
    now
  })
  const body = ProgramListResponseSchema.parse({ programs }) satisfies typeof ProgramListResponseSchema._type
  return c.json(body)
})

export default programsRoute
