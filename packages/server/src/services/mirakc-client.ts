import { env } from '@server/lib/config'
import { logger } from '@server/lib/logger'
import type { MirakcProgram, MirakcService } from '@server/schemas/channel.dto'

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
// Mock fixture — plausible Japanese broadcast lineup (MIRAKC_MOCK_STREAM=true only)
// ---------------------------------------------------------------------------

const MOCK_SERVICES: MirakcService[] = [
  // GR (地上波)
  { id: 1024, serviceId: 1024, networkId: 32736, type: 1, name: 'NHK総合', channel: { type: 'GR', channel: '27' } },
  { id: 1025, serviceId: 1025, networkId: 32736, type: 1, name: 'NHKEテレ', channel: { type: 'GR', channel: '26' } },
  { id: 1026, serviceId: 1026, networkId: 32736, type: 1, name: '日テレ', channel: { type: 'GR', channel: '25' } },
  { id: 1027, serviceId: 1027, networkId: 32736, type: 1, name: 'TBS', channel: { type: 'GR', channel: '22' } },
  { id: 1028, serviceId: 1028, networkId: 32736, type: 1, name: 'フジテレビ', channel: { type: 'GR', channel: '21' } },
  { id: 1029, serviceId: 1029, networkId: 32736, type: 1, name: 'テレビ朝日', channel: { type: 'GR', channel: '24' } },
  { id: 1030, serviceId: 1030, networkId: 32736, type: 1, name: 'テレビ東京', channel: { type: 'GR', channel: '23' } },
  { id: 1031, serviceId: 1031, networkId: 32736, type: 1, name: 'TOKYO MX', channel: { type: 'GR', channel: '20' } },
  // BS
  { id: 400101, serviceId: 101, networkId: 4, type: 1, name: 'NHKBS', channel: { type: 'BS', channel: 'BS01_0' } },
  { id: 400141, serviceId: 141, networkId: 4, type: 1, name: 'BS日テレ', channel: { type: 'BS', channel: 'BS13_0' } },
  { id: 400151, serviceId: 151, networkId: 4, type: 1, name: 'BS朝日', channel: { type: 'BS', channel: 'BS15_0' } },
  { id: 400161, serviceId: 161, networkId: 4, type: 1, name: 'BS-TBS', channel: { type: 'BS', channel: 'BS03_0' } },
  { id: 400171, serviceId: 171, networkId: 4, type: 1, name: 'BSフジ', channel: { type: 'BS', channel: 'BS05_0' } },
  { id: 400211, serviceId: 211, networkId: 4, type: 1, name: 'BS11', channel: { type: 'BS', channel: 'BS11_0' } },
  // CS
  { id: 6040, serviceId: 6040, networkId: 6, type: 1, name: 'CNNj', channel: { type: 'CS', channel: 'CS8' } },
  { id: 6020, serviceId: 6020, networkId: 6, type: 1, name: 'アニマックス', channel: { type: 'CS', channel: 'CS6' } },
  { id: 6030, serviceId: 6030, networkId: 6, type: 1, name: 'カートゥーンNW', channel: { type: 'CS', channel: 'CS7' } },
  { id: 6090, serviceId: 6090, networkId: 6, type: 1, name: 'GAORA SPORTS', channel: { type: 'CS', channel: 'CS9' } }
]

const MOCK_PROGRAM_TITLES: Record<number, [string, string, string]> = {
  1024: ['NHKニュース おはよう日本', '連続テレビ小説　あの頃の空', 'NHKニュース　正午'],
  1025: ['Eテレ　にほんごであそぼ', 'バリバラ', '趣味の園芸'],
  1026: ['ZIP!', '午前のニュース', 'ヒルナンデス！'],
  1027: ['グッとラック！', 'ひるおび', 'Nスタ'],
  1028: ['めざまし8', 'バイキングMORE', 'Live News イット！'],
  1029: ['羽鳥慎一モーニングショー', 'グッドモーニング', 'スーパーJチャンネル'],
  1030: ['モーサテ', 'ワールドビジネスサテライト', 'Newsモーニングサテライト'],
  1031: ['MX NEWS ZERO', 'ゴールデンアワー', 'アニメ　機動戦士ガンダム'],
  400101: ['BS1スペシャル', 'ドキュメンタリー　世界のリアル', 'NHKBS　映画劇場'],
  400141: ['BS日テレ　ドラマ', '地球・ふしぎ大自然', '遠くへ行きたい'],
  400151: ['BS朝日　歴史番組', 'テレメンタリー', 'BS朝日　洋画'],
  400161: ['BS-TBS　音楽番組', '噂の東京マガジン', 'アニマックス特別枠'],
  400171: ['BSフジ　プレミアム', 'プライムニュース', 'BSフジ　映画'],
  400211: ['BS11　アニメ', 'BS11　ニュース', '偉大な映画遺産'],
  6040: ['CNN NEWSROOM', 'WORLD SPORT', 'CNN INTERNATIONAL'],
  6020: ['アニメ　鬼滅の刃', 'アニマックス映画劇場', 'アニメ　進撃の巨人'],
  6030: ['トムとジェリー', 'カートゥーン特集', 'スターウォーズ アニメ'],
  6090: ['プロ野球ダイジェスト', 'サッカー　Jリーグ', 'スポーツニュース']
}

function buildMockPrograms(serviceId: number): MirakcProgram[] {
  const now = Date.now()
  const oneHour = 60 * 60 * 1000
  const titles = MOCK_PROGRAM_TITLES[serviceId] ?? ['番組A', '番組B', '番組C']
  return [
    { id: serviceId * 100 + 1, serviceId, startAt: now - oneHour, duration: oneHour, name: titles[0] },
    { id: serviceId * 100 + 2, serviceId, startAt: now, duration: oneHour, name: titles[1] },
    { id: serviceId * 100 + 3, serviceId, startAt: now + oneHour, duration: oneHour, name: titles[2] }
  ]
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
// Synthetic MPEG-TS source (MIRAKC_MOCK_STREAM=true only)
// ---------------------------------------------------------------------------

async function openMockStream(
  channelId: string
): Promise<{ stream: ReadableStream<Uint8Array>; cancel: () => Promise<void> }> {
  const args = [
    '-re',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=1280x720:rate=30,format=yuv420p',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=1000:sample_rate=48000',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-tune',
    'zerolatency',
    '-b:v',
    '2M',
    '-c:a',
    'aac',
    '-b:a',
    '128k',
    '-f',
    'mpegts',
    '-'
  ]

  const proc = Bun.spawn(['ffmpeg', ...args], {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe'
  })

  logger.info({ module: 'mirakc-client', mock: true, channelId }, 'synthetic TS source')

  ;(async () => {
    const childLogger = logger.child({ module: 'mirakc-client', mock: true, channelId })
    const reader = (proc.stderr as ReadableStream<Uint8Array>).getReader()
    const decoder = new TextDecoder()
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        childLogger.debug(decoder.decode(value, { stream: true }))
      }
    } catch {
      // stream closed
    }
  })()

  const stream = proc.stdout as ReadableStream<Uint8Array>

  const cancel = async (): Promise<void> => {
    try {
      proc.kill('SIGTERM')
    } catch {
      // already exited
    }
    const exitedEarly = await Promise.race([
      proc.exited.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1_500))
    ])
    if (!exitedEarly) {
      try {
        proc.kill('SIGKILL')
      } catch {
        // already dead
      }
      await proc.exited.catch(() => {})
    }
  }

  return { stream, cancel }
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
   * Return the total number of available tuners reported by mirakc `/api/tuners`.
   * Never fabricates a fallback count when mirakc explicitly reports 0 tuners.
   */
  async getAvailableTunerCount(): Promise<number> {
    if (_cachedTunerTotal !== null && Date.now() - _cachedTunerTotal.at < 60_000) {
      return _cachedTunerTotal.value
    }

    try {
      const res = await fetchWithTimeout(`${env.MIRAKC_URL}/api/tuners`, 5_000)
      if (!res.ok) {
        await res.body?.cancel().catch(() => {})
        throw new MirakcError(res.status, `tuners ${res.status}`)
      }
      const data: unknown = await res.json()
      if (!Array.isArray(data)) {
        throw new MirakcError(200, 'unexpected tuners shape')
      }
      const available = (data as Array<{ isAvailable?: unknown }>).filter((t) => t.isAvailable !== false).length
      _cachedTunerTotal = { value: available, at: Date.now() }
      return available
    } catch {
      logger.warn({ module: 'mirakc-client' }, 'cannot fetch tuner status, using cached or default')
      if (_cachedTunerTotal !== null) return _cachedTunerTotal.value
      return 2
    }
  }
}

let _cachedTunerTotal: { value: number; at: number } | null = null
