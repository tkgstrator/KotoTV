import { env } from '@server/lib/config'
import { logger } from '@server/lib/logger'
import type { MirakcProgram, MirakcService } from '@server/schemas/channel.dto'
import { buildMockPrograms, MOCK_SERVICES, MOCK_TUNERS, openMockStream } from '@server/services/mirakc-mock'

export type ChannelType = 'GR' | 'BS' | 'CS' | 'SKY'

export class MirakcError extends Error {
  constructor(
    public status: number,
    message: string
  ) {
    super(message)
    this.name = 'MirakcError'
  }
}

const VALID_CHANNEL_ID_RE = /^\d{1,15}$/

export function assertValidChannelId(channelId: string): string {
  if (!VALID_CHANNEL_ID_RE.test(channelId)) {
    throw new MirakcError(400, 'invalid channelId')
  }
  return channelId
}

// ---------------------------------------------------------------------------
// Live fetch helpers
// ---------------------------------------------------------------------------

async function fetchWithTimeout(url: string, timeoutMs = 5_000): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, { signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export const mirakcClient = {
  getLiveStreamUrl(channelId: string): string {
    const safeId = assertValidChannelId(channelId)
    return `${env.MIRAKC_URL}/api/services/${encodeURIComponent(safeId)}/stream?decode=1`
  },

  async listServices(): Promise<MirakcService[]> {
    try {
      const res = await fetchWithTimeout(`${env.MIRAKC_URL}/api/services`, 5_000)
      if (!res.ok) {
        await res.body?.cancel().catch(() => {})
        throw new MirakcError(res.status, `services ${res.status}`)
      }
      const data = await res.json()
      if (!Array.isArray(data)) throw new MirakcError(200, 'unexpected shape')
      return data as MirakcService[]
    } catch (err) {
      if (env.MIRAKC_MOCK_STREAM) {
        logger.warn({ module: 'mirakc-client', fallback: true, err }, 'mirakc unreachable, using mock services')
        return MOCK_SERVICES
      }
      logger.error({ module: 'mirakc-client', err }, 'listServices failed')
      throw err
    }
  },

  async listPrograms(id: number): Promise<MirakcProgram[]> {
    const safeId = assertValidChannelId(String(id))
    try {
      const res = await fetchWithTimeout(
        `${env.MIRAKC_URL}/api/services/${encodeURIComponent(safeId)}/programs`,
        10_000
      )
      if (!res.ok) {
        await res.body?.cancel().catch(() => {})
        throw new MirakcError(res.status, `programs ${res.status}`)
      }
      const data = await res.json()
      if (!Array.isArray(data)) throw new MirakcError(200, 'unexpected shape')
      return data as MirakcProgram[]
    } catch (err) {
      if (env.MIRAKC_MOCK_STREAM) {
        logger.warn({ module: 'mirakc-client', fallback: true, id, err }, 'mirakc programs unreachable, using mock')
        return buildMockPrograms(id)
      }
      logger.error({ module: 'mirakc-client', id, err }, 'listPrograms failed')
      throw err
    }
  },

  async listAllProgramsByServiceId(): Promise<Map<number, MirakcProgram[]>> {
    try {
      const res = await fetchWithTimeout(`${env.MIRAKC_URL}/api/programs`, 30_000)
      if (!res.ok) {
        await res.body?.cancel().catch(() => {})
        throw new MirakcError(res.status, `programs ${res.status}`)
      }
      const data = await res.json()
      if (!Array.isArray(data)) throw new MirakcError(200, 'unexpected shape')
      const programs = data as MirakcProgram[]
      const map = new Map<number, MirakcProgram[]>()
      for (const p of programs) {
        if (p.networkId === undefined) continue
        const mirakurunId = p.networkId * 100000 + p.serviceId
        let bucket = map.get(mirakurunId)
        if (!bucket) {
          bucket = []
          map.set(mirakurunId, bucket)
        }
        bucket.push(p)
      }
      return map
    } catch (err) {
      logger.warn({ module: 'mirakc-client', err }, 'listAllProgramsByServiceId failed, returning empty map')
      return new Map()
    }
  },

  async listProgramsInRange(params: { channelId: string; startAt: Date; endAt: Date }): Promise<MirakcProgram[]> {
    const safeId = assertValidChannelId(params.channelId)
    const startMs = params.startAt.getTime()
    const endMs = params.endAt.getTime()

    let all: MirakcProgram[]
    try {
      const res = await fetchWithTimeout(
        `${env.MIRAKC_URL}/api/services/${encodeURIComponent(safeId)}/programs`,
        30_000
      )
      if (!res.ok) {
        await res.body?.cancel().catch(() => {})
        throw new MirakcError(res.status, `programs ${res.status}`)
      }
      const data = await res.json()
      if (!Array.isArray(data)) throw new MirakcError(200, 'unexpected shape')
      all = data as MirakcProgram[]
    } catch (err) {
      if (env.MIRAKC_MOCK_STREAM) {
        logger.warn(
          { module: 'mirakc-client', fallback: true, channelId: safeId, err },
          'mirakc programs unreachable, using mock'
        )
        all = buildMockPrograms(Number(safeId))
      } else {
        logger.error({ module: 'mirakc-client', channelId: safeId, err }, 'listProgramsInRange failed')
        throw err
      }
    }

    const filtered = all.filter((p) => {
      const programEnd = p.startAt + p.duration
      return p.startAt < endMs && programEnd > startMs
    })

    filtered.sort((a, b) => a.startAt - b.startAt)
    return filtered
  },

  /**
   * Open a live MPEG-TS stream for a service from mirakc (or synthetic FFmpeg when MIRAKC_MOCK_STREAM=true).
   * Used for raw TS recording (with X-Mirakurun-Priority: 10) and mock live streams.
   */
  async openLiveStream(
    channelId: string,
    signal?: AbortSignal,
    options?: { priority?: number }
  ): Promise<{ stream: ReadableStream<Uint8Array>; cancel: () => Promise<void> }> {
    const safeId = assertValidChannelId(channelId)
    if (env.MIRAKC_MOCK_STREAM) {
      return openMockStream(safeId)
    }

    const streamController = new AbortController()
    const connectTimer = setTimeout(() => streamController.abort(new Error('connect_timeout')), 30_000)

    const onCallerAbort = () => streamController.abort(signal?.reason ?? new Error('aborted'))
    if (signal) {
      if (signal.aborted) {
        clearTimeout(connectTimer)
        throw signal.reason ?? new Error('aborted')
      }
      signal.addEventListener('abort', onCallerAbort, { once: true })
    }

    const url = this.getLiveStreamUrl(safeId)
    const headers: Record<string, string> = {
      'User-Agent': 'KotoTV'
    }
    if (options?.priority !== undefined) {
      headers['X-Mirakurun-Priority'] = String(options.priority)
    }

    let res: Response
    try {
      res = await fetch(url, { signal: streamController.signal, headers })
    } catch (err) {
      if (signal) signal.removeEventListener('abort', onCallerAbort)
      throw err
    } finally {
      clearTimeout(connectTimer)
    }

    if (!res.ok) {
      await res.body?.cancel().catch(() => {})
      if (signal) signal.removeEventListener('abort', onCallerAbort)
      throw new MirakcError(res.status, `openLiveStream ${res.status} for channel ${safeId}`)
    }

    if (!res.body) {
      if (signal) signal.removeEventListener('abort', onCallerAbort)
      throw new MirakcError(200, `openLiveStream: empty body for channel ${safeId}`)
    }

    const reader = res.body.getReader()
    let cancelled = false

    const cancel = async (): Promise<void> => {
      if (cancelled) return
      cancelled = true
      if (signal) signal.removeEventListener('abort', onCallerAbort)
      streamController.abort()
      await reader.cancel().catch(() => {})
    }

    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { value, done } = await reader.read()
          if (done) {
            if (signal) signal.removeEventListener('abort', onCallerAbort)
            controller.close()
          } else {
            controller.enqueue(value)
          }
        } catch (err) {
          if (signal) signal.removeEventListener('abort', onCallerAbort)
          if (cancelled) {
            controller.close()
          } else {
            controller.error(err)
          }
        }
      },
      cancel() {
        void cancel()
      }
    })

    return { stream, cancel }
  },

  getLogoUrl(serviceId: number): string {
    const safeId = assertValidChannelId(String(serviceId))
    return `${env.MIRAKC_URL}/api/services/${encodeURIComponent(safeId)}/logo`
  },

  /**
   * Physical tuner inventory from mirakc `/api/tuners`, in mirakc's own (first-fit) order.
   * Zero-type-mask tuners are excluded so they never count as usable capacity.
   * Returns `null` when mirakc is unreachable and no usable cache exists — callers must then skip
   * conflict pruning rather than guess a tuner count.
   */
  async getTunerInventory(): Promise<TunerInventory | null> {
    if (inventoryOverride) return inventoryOverride.value
    const now = Date.now()
    if (inventoryCache && now - inventoryCache.at < INVENTORY_FRESH_MS) {
      return { tuners: inventoryCache.tuners, stale: false }
    }
    try {
      const res = await fetchWithTimeout(`${env.MIRAKC_URL}/api/tuners`, 5_000)
      if (!res.ok) {
        await res.body?.cancel().catch(() => {})
        throw new MirakcError(res.status, `tuners ${res.status}`)
      }
      const data: unknown = await res.json()
      if (!Array.isArray(data)) throw new MirakcError(200, 'unexpected tuners shape')
      const tuners = parseTuners(data)
      inventoryCache = { tuners, at: Date.now() }
      return { tuners, stale: false }
    } catch (err) {
      if (inventoryCache && now - inventoryCache.at < INVENTORY_STALE_MS) {
        logger.warn({ module: 'mirakc-client', err }, 'tuner inventory unreachable, using stale cache')
        return { tuners: inventoryCache.tuners, stale: true }
      }
      if (env.MIRAKC_MOCK_STREAM) {
        return {
          tuners: MOCK_TUNERS.map((t) => ({ ...t, types: [...t.types], isAvailable: true, isFree: true })),
          stale: false
        }
      }
      logger.warn({ module: 'mirakc-client', err }, 'tuner inventory unavailable')
      return null
    }
  },

  /**
   * Map of service id (`String(svc.id)`, same as `RecordingSchedule.channelId`) to its broadcast
   * type and mux key (`${type}:${channel}`). Services without channel metadata are omitted; callers
   * fall back to `UNKNOWN` + `ch:<channelId>`. Returns an empty map when mirakc is unreachable.
   */
  async getChannelMuxMap(): Promise<Map<string, ServiceChannelMeta>> {
    if (channelMapOverride) return channelMapOverride
    const now = Date.now()
    if (channelMapCache && now - channelMapCache.at < CHANNEL_MAP_FRESH_MS) return channelMapCache.map
    try {
      const services = await this.listServices()
      const map = new Map<string, ServiceChannelMeta>()
      for (const svc of services) {
        const type = svc.channel?.type
        const channel = svc.channel?.channel
        if (!type || !VALID_TUNER_TYPES.has(type) || typeof channel !== 'string' || channel.length === 0) continue
        map.set(String(svc.id), { type, muxKey: `${type}:${channel}` })
      }
      channelMapCache = { map, at: Date.now() }
      return map
    } catch (err) {
      if (channelMapCache && now - channelMapCache.at < CHANNEL_MAP_STALE_MS) return channelMapCache.map
      logger.warn({ module: 'mirakc-client', err }, 'channel mux map unavailable')
      return new Map()
    }
  },

  /** Alias kept for the design-doc name. */
  getServiceChannelMap(): Promise<Map<string, ServiceChannelMeta>> {
    return this.getChannelMuxMap()
  }
}

// ---------------------------------------------------------------------------
// Tuner inventory / channel map caches
// ---------------------------------------------------------------------------

export type MirakcTunerInfo = {
  name: string
  types: ChannelType[]
  isAvailable: boolean
  isFree: boolean
}

export type TunerInventory = { tuners: MirakcTunerInfo[]; stale: boolean }

export type ServiceChannelMeta = { type: ChannelType; muxKey: string }

const VALID_TUNER_TYPES: ReadonlySet<string> = new Set<ChannelType>(['GR', 'BS', 'CS', 'SKY'])
const INVENTORY_FRESH_MS = 60_000
const INVENTORY_STALE_MS = 10 * 60_000
const CHANNEL_MAP_FRESH_MS = 5 * 60_000
const CHANNEL_MAP_STALE_MS = 30 * 60_000

let inventoryCache: { tuners: MirakcTunerInfo[]; at: number } | null = null
let channelMapCache: { map: Map<string, ServiceChannelMeta>; at: number } | null = null
let inventoryOverride: { value: TunerInventory | null } | null = null
let channelMapOverride: Map<string, ServiceChannelMeta> | null = null

function parseTuners(data: unknown[]): MirakcTunerInfo[] {
  const tuners: MirakcTunerInfo[] = []
  for (const raw of data) {
    if (!raw || typeof raw !== 'object') continue
    const t = raw as { name?: unknown; types?: unknown; isAvailable?: unknown; isFree?: unknown }
    if (t.isAvailable === false) continue
    const types = Array.isArray(t.types)
      ? t.types.filter((x): x is ChannelType => typeof x === 'string' && VALID_TUNER_TYPES.has(x))
      : []
    if (types.length === 0) continue
    tuners.push({
      name: typeof t.name === 'string' ? t.name : `tuner-${tuners.length}`,
      types: [...new Set(types)],
      isAvailable: true,
      isFree: t.isFree !== false
    })
  }
  return tuners
}

/** Test hook: pin the inventory (`null` = mirakc unreachable). Pass `undefined` to clear. */
export function _setTunerInventoryForTests(value: TunerInventory | null | undefined): void {
  inventoryOverride = value === undefined ? null : { value }
}

/** Test hook: pin the channel mux map. Pass `null` to clear. */
export function _setChannelMuxMapForTests(map: Map<string, ServiceChannelMeta> | null): void {
  channelMapOverride = map
}

/** Test hook: drop cached inventory / channel map. */
export function _resetMirakcCachesForTests(): void {
  inventoryCache = null
  channelMapCache = null
}
