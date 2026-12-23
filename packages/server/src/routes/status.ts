import { statfs } from 'node:fs/promises'
import path from 'node:path'
import { zValidator } from '@hono/zod-validator'
import { type AuthVariables, requireAdminIfEnforced } from '@server/lib/auth-middleware'
import { env } from '@server/lib/config'
import type { HwAccel } from '@server/lib/ffmpeg-video'
import { getLogTail } from '@server/lib/log-buffer'
import { logger } from '@server/lib/logger'
import { prisma } from '@server/lib/prisma'
import type { HealthLogsResponse, HealthResponse } from '@server/schemas/health.dto'
import { LogSubsystemParamSchema } from '@server/schemas/health.dto'
import { Hono } from 'hono'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const HEALTH_CACHE_TTL_MS = 5_000
let cachedHealth: { value: HealthResponse; expiresAt: number } | null = null
let inflightHealth: Promise<HealthResponse> | null = null
const FFMPEG_PROBE_TIMEOUT_MS = 5_000
/** Failed/partial probes are retried after a short TTL; full successes are cached for the process lifetime. */
const FFMPEG_FAILURE_CACHE_TTL_MS = 30_000
let cachedFfmpeg: { value: HealthResponse['ffmpeg']; expiresAt: number } | null = null

async function fetchWithTimeout(url: string, timeoutMs: number): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, { signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

async function checkMirakc(): Promise<HealthResponse['mirakc']> {
  try {
    const res = await fetchWithTimeout(`${env.MIRAKC_URL}/api/version`, 2000)
    if (res.status === 200) {
      let version: string | null = null
      try {
        const body = (await res.json()) as { current?: unknown; latest?: unknown; version?: unknown }
        if (typeof body.current === 'string') version = body.current
        else if (typeof body.version === 'string') version = body.version
      } catch {
        // version field not critical
      }
      const detail = version ? `mirakc ${version}` : 'mirakc reachable'
      return { status: 'ok', detail, version }
    }
    await res.body?.cancel().catch(() => {})
    const detail = `mirakc returned HTTP ${res.status}`
    logger.error({ module: 'mirakc' }, detail)
    return { status: 'err', detail, version: null }
  } catch (err) {
    const detail = env.MIRAKC_MOCK_STREAM ? 'mirakc unreachable (mock mode enabled)' : 'mirakc unreachable'
    logger.warn({ module: 'mirakc', err }, detail)
    return { status: env.MIRAKC_MOCK_STREAM ? 'warn' : 'err', detail, version: null }
  }
}

async function checkPostgres(): Promise<HealthResponse['postgres']> {
  try {
    const rows = await prisma.$queryRaw<Array<{ version: string }>>`SELECT version()`
    const raw = rows[0]?.version ?? ''
    const match = raw.match(/^PostgreSQL\s+([0-9][^\s,()]*)/i)
    const version = match ? `PostgreSQL ${match[1]}` : raw ? raw.split(' ').slice(0, 2).join(' ') : null
    const detail = version ?? 'postgres reachable'
    return { status: 'ok', detail, version }
  } catch (err) {
    logger.error({ module: 'postgres', err }, 'postgres health check failed')
    return { status: 'err', detail: 'postgres unreachable', version: null }
  }
}

const KNOWN_HW_ENCODERS: readonly string[] = [
  'h264_nvenc',
  'hevc_nvenc',
  'h264_qsv',
  'hevc_qsv',
  'vp9_qsv',
  'h264_vaapi',
  'hevc_vaapi',
  'h264_amf',
  'hevc_amf'
]

const REQUIRED_AVC_ENCODER: Record<Exclude<HwAccel, 'none'>, string> = {
  nvenc: 'h264_nvenc',
  qsv: 'h264_qsv',
  vaapi: 'h264_vaapi',
  amf: 'h264_amf'
}

/** Known hardware video encoders listed in `ffmpeg -hide_banner -encoders` output. */
export function parseAvailableHwEncoders(stdout: string): string[] {
  const found = new Set<string>()
  for (const line of stdout.split('\n')) {
    const name = /^\s*V\S+\s+(\S+)/.exec(line)?.[1]
    if (name && KNOWN_HW_ENCODERS.includes(name)) found.add(name)
  }
  return [...found]
}

type ProbeResult = { ok: true; stdout: string } | { ok: false; reason: string }

/** Runs an ffmpeg subcommand with a hard timeout; the subprocess is killed and drained on expiry. */
export async function runFfmpegProbe(args: string[], timeoutMs = FFMPEG_PROBE_TIMEOUT_MS): Promise<ProbeResult> {
  let proc: ReturnType<typeof Bun.spawn>
  try {
    proc = Bun.spawn(['ffmpeg', ...args], { stdout: 'pipe', stderr: 'ignore' })
  } catch {
    return { ok: false, reason: 'not_found' }
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs)
  })
  const completed = Promise.all([new Response(proc.stdout as ReadableStream).text(), proc.exited])
  try {
    const outcome = await Promise.race([completed, timedOut])
    if (outcome === 'timeout') {
      proc.kill('SIGKILL')
      // Drain in the background so the killed process' pipe and exit status are released.
      void completed.catch(() => {})
      return { ok: false, reason: `timed out after ${timeoutMs}ms` }
    }
    const [stdout, exitCode] = outcome
    return exitCode === 0 ? { ok: true, stdout } : { ok: false, reason: `exited with code ${exitCode}` }
  } catch {
    try {
      proc.kill('SIGKILL')
    } catch {
      // already exited
    }
    return { ok: false, reason: 'probe failed' }
  } finally {
    clearTimeout(timer)
  }
}

/** `null` = enumeration failed (timeout / non-zero exit); `[]` = succeeded with no known HW encoders. */
async function listHwEncoders(): Promise<string[] | null> {
  const probe = await runFfmpegProbe(['-hide_banner', '-encoders'])
  if (!probe.ok) {
    logger.warn({ module: 'ffmpeg', reason: probe.reason }, 'ffmpeg -encoders probe failed')
    return null
  }
  return parseAvailableHwEncoders(probe.stdout)
}

async function probeFfmpeg(): Promise<{ value: HealthResponse['ffmpeg']; cacheable: boolean }> {
  const [versionProbe, availableEncoders] = await Promise.all([runFfmpegProbe(['-version']), listHwEncoders()])
  if (!versionProbe.ok) {
    const detail = versionProbe.reason === 'not_found' ? 'ffmpeg not found in PATH' : `ffmpeg ${versionProbe.reason}`
    logger.error({ module: 'ffmpeg', reason: versionProbe.reason }, detail)
    return { value: { status: 'err', detail }, cacheable: false }
  }
  const firstLine = versionProbe.stdout.split('\n')[0] ?? ''
  const version = firstLine.match(/ffmpeg version (\S+)/)?.[1] ?? firstLine.trim()
  const detail = version ? `ffmpeg ${version}` : 'ffmpeg installed (version unknown)'
  const hwAccelType = env.HW_ACCEL_TYPE
  if (availableEncoders === null) {
    // Enumeration failed: report that rather than falsely claiming the HW encoder is missing.
    const value = { status: 'warn' as const, detail: `${detail} (HW encoder probe failed)`, hwAccelType }
    return { value, cacheable: false }
  }
  const required = hwAccelType === 'none' ? null : REQUIRED_AVC_ENCODER[hwAccelType]
  if (required && !availableEncoders.includes(required)) {
    logger.warn({ module: 'ffmpeg', hwAccelType, required }, 'configured hardware encoder not available')
    const value = {
      status: 'warn' as const,
      detail: `${detail} (HW: ${hwAccelType} — ${required} not available)`,
      hwAccelType,
      availableEncoders
    }
    return { value, cacheable: true }
  }
  return { value: { status: 'ok', detail, hwAccelType, availableEncoders }, cacheable: true }
}

async function checkFfmpeg(): Promise<HealthResponse['ffmpeg']> {
  const now = Date.now()
  if (cachedFfmpeg && cachedFfmpeg.expiresAt > now) return cachedFfmpeg.value
  const { value, cacheable } = await probeFfmpeg()
  cachedFfmpeg = { value, expiresAt: cacheable ? Number.POSITIVE_INFINITY : Date.now() + FFMPEG_FAILURE_CACHE_TTL_MS }
  return value
}

interface MirakcTuner {
  name?: unknown
  types?: unknown
  command?: unknown
  isFree?: unknown
}

function redactTunerCommand(rawCommand: unknown): string | null {
  if (typeof rawCommand !== 'string') return null
  const firstToken = rawCommand.trim().split(/\s+/)[0]
  if (!firstToken) return null
  const base = path.basename(firstToken)
  return base || null
}

function normalizeTuner(raw: MirakcTuner): HealthResponse['tuners']['devices'][number] {
  const name = typeof raw.name === 'string' ? raw.name : 'unknown'
  const types = Array.isArray(raw.types) ? raw.types.filter((t): t is string => typeof t === 'string') : []
  const command = redactTunerCommand(raw.command)
  const isFree = raw.isFree !== false
  return { name, types, command, isFree }
}

async function checkTuners(): Promise<HealthResponse['tuners']> {
  try {
    const res = await fetchWithTimeout(`${env.MIRAKC_URL}/api/tuners`, 2000)
    if (!res.ok) {
      await res.body?.cancel().catch(() => {})
      const detail = `tuners endpoint returned HTTP ${res.status}`
      logger.warn({ module: 'tuners' }, detail)
      return { status: 'warn', detail, devices: [] }
    }
    const data: unknown = await res.json()
    if (!Array.isArray(data)) {
      const detail = 'unexpected tuners response shape'
      logger.warn({ module: 'tuners' }, detail)
      return { status: 'warn', detail, devices: [] }
    }
    const devices = (data as MirakcTuner[]).map(normalizeTuner)
    const total = devices.length
    const free = devices.filter((t) => t.isFree).length
    const detail = `${free}/${total} free`
    return { status: 'ok', detail, devices }
  } catch (err) {
    const detail = 'mirakc unreachable, tuner status unknown'
    logger.warn({ module: 'tuners', err }, detail)
    return { status: 'warn', detail, devices: [] }
  }
}

async function checkDisk(): Promise<HealthResponse['disk']> {
  const GB = 1024 * 1024 * 1024

  // Measure the recordings volume (not the 512MB HLS tmpfs) using bavail for unprivileged space.
  let free = 0
  let total = 0
  try {
    const stat = await statfs(env.RECORDINGS_DIR)
    free = stat.bavail * stat.bsize
    total = stat.blocks * stat.bsize
  } catch (err) {
    logger.warn({ module: 'health', err }, 'statfs failed on RECORDINGS_DIR, falling back to process cwd')
    try {
      const stat = await statfs(process.cwd())
      free = stat.bavail * stat.bsize
      total = stat.blocks * stat.bsize
    } catch {
      // leave as 0
    }
  }

  let hlsTmpfs = 0
  try {
    const hlsStat = await statfs(env.HLS_DIR)
    hlsTmpfs = Math.max(0, (hlsStat.blocks - hlsStat.bavail) * hlsStat.bsize)
  } catch {
    // non-critical
  }

  let recordingsBytes = 0
  try {
    const agg = await prisma.recording.aggregate({ _sum: { sizeBytes: true } })
    recordingsBytes = Number(agg._sum.sizeBytes ?? 0)
  } catch {
    // non-critical
  }

  const freeGB = free / GB
  let status: 'ok' | 'warn' | 'err'
  if (freeGB < 10) {
    status = 'err'
  } else if (freeGB < 50) {
    status = 'warn'
  } else {
    status = 'ok'
  }

  const detail = `${(free / GB).toFixed(1)} GB free of ${(total / GB).toFixed(1)} GB`

  return {
    status,
    detail,
    breakdown: {
      recordings: recordingsBytes,
      hlsTmpfs,
      free,
      total
    }
  }
}

async function collectHealth(): Promise<HealthResponse> {
  const now = Date.now()
  if (cachedHealth && cachedHealth.expiresAt > now) {
    return cachedHealth.value
  }
  if (inflightHealth) {
    return inflightHealth
  }

  inflightHealth = (async () => {
    const [mirakc, postgres, ffmpeg, tuners, disk] = await Promise.all([
      checkMirakc(),
      checkPostgres(),
      checkFfmpeg(),
      checkTuners(),
      checkDisk()
    ])
    const runtime: HealthResponse['runtime'] =
      typeof Bun !== 'undefined'
        ? { name: 'Bun', version: Bun.version }
        : { name: 'Node', version: process.versions.node }

    const value: HealthResponse = { mirakc, postgres, ffmpeg, tuners, disk, runtime }
    cachedHealth = { value, expiresAt: Date.now() + HEALTH_CACHE_TTL_MS }
    return value
  })().finally(() => {
    inflightHealth = null
  })

  return inflightHealth
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

const statusRoute = new Hono().get('/', (c) => {
  return c.json({ status: 'ok', timestamp: new Date().toISOString() })
})

const readyRoute = new Hono().get('/', async (c) => {
  try {
    await prisma.$queryRaw`SELECT 1`
    return c.json({ status: 'ready', timestamp: new Date().toISOString() })
  } catch (err) {
    logger.warn({ module: 'postgres', err }, 'readiness check failed')
    return c.json({ status: 'not_ready', timestamp: new Date().toISOString() }, 503)
  }
})

const versionRoute = new Hono().get('/', (c) => {
  return c.json({ version: env.BUILD_VERSION ?? 'dev' })
})

const healthRoute = new Hono<{ Variables: AuthVariables }>()
  .get('/', async (c) => {
    requireAdminIfEnforced(c)
    const snapshot = await collectHealth()
    return c.json(snapshot satisfies HealthResponse)
  })
  .get('/logs', zValidator('query', LogSubsystemParamSchema), (c) => {
    requireAdminIfEnforced(c)
    const { subsystem } = c.req.valid('query')
    const lines = getLogTail(subsystem)
    return c.json({ lines } satisfies HealthLogsResponse)
  })

export { healthRoute, readyRoute, statusRoute, versionRoute }
