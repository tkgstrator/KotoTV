// Executes ONE claimed EncodeJob: source probe -> FFmpeg -> dual-probe output validation ->
// serialized CAS swap (encode-swap.ts) under withRecordingMediaLock -> terminal DB state + SSE + webhooks.
// Every EncodeJob write is an `updateMany` CAS on `status: 'running'` (never P2025) and is fenced
// by the leader generation captured at claim time. The media lock is never held across FFmpeg.

import { rm, stat } from 'node:fs/promises'
import { encodeContainer } from '@server/lib/encode-container'
import {
  buildEncodeJobArgs,
  ENCODE_PROBE_ARGS,
  type EncodeProcessRunner,
  type EncodeProfileLike,
  encodeTempOutputPath,
  fallbackFinalOutputPath,
  type ProbeSummary,
  parseProgressOutTimeSec,
  preferredFinalOutputPath,
  progressPercent,
  spawnEncodeProcess,
  summarizeProbe,
  validateEncodedOutput
} from '@server/lib/ffmpeg-encode'
import { FfprobeError, runFfprobeJson } from '@server/lib/ffprobe'
import { logger } from '@server/lib/logger'
import { prisma } from '@server/lib/prisma'
import { RECORDING_MEDIA_EXT_RE, resolveSafeRecordingPath } from '@server/lib/recording-files'
import { type EncodeSubtitles, prepareEncodeSubtitles } from '@server/services/encode-subtitles'
import { ABORTED, commitSwap, fail, fencedFor, NOOP, type Outcome } from '@server/services/encode-swap'
import { emitRecordingEvent } from '@server/services/recording-events'
import type { EncodeJobStatusValue } from '@server/services/recording-types'
import { emitWebhook } from '@server/services/webhook-bus'

const runLogger = logger.child({ module: 'encode-runner' })
const PROBE_TIMEOUT_MS = 15_000
const PROGRESS_MIN_INTERVAL_MS = 2_000
const PROGRESS_MIN_DELTA = 5

export type AbortReason = 'preempted' | 'cancelled' | 'shutdown'

export type RunningEntry = {
  jobId: string
  recordingId: string
  timing: 'immediate' | 'idle'
  claimGen: number
  controller: AbortController
  /** Why the controller was aborted (first writer wins, except `cancelled` always upgrades). */
  abortReason: AbortReason | null
  promise: Promise<void>
}

export type EncodeRunnerDeps = {
  isTombstoned: (recordingId: string) => boolean
  /** Runs after a committed swap, outside the media lock (lease-safe original deletion). */
  afterSwap: (recordingId: string) => Promise<unknown>
}

type Prober = (filePath: string, signal: AbortSignal) => Promise<ProbeSummary>

const defaultProbe: Prober = async (filePath, signal) =>
  summarizeProbe(await runFfprobeJson(filePath, ENCODE_PROBE_ARGS, PROBE_TIMEOUT_MS, signal))

let probe: Prober = defaultProbe
let runProcess: EncodeProcessRunner = spawnEncodeProcess

/** Test-only: replace ffprobe / FFmpeg execution (null restores the real implementations). */
export function _setEncodeRunnerDepsForTests(o: { probe?: Prober; runProcess?: EncodeProcessRunner } | null): void {
  probe = o?.probe ?? defaultProbe
  runProcess = o?.runProcess ?? spawnEncodeProcess
}

type Meta = { title: string; profileId: string | null; profileName: string | null }

function emitJob(entry: RunningEntry, status: EncodeJobStatusValue, progress: number): void {
  emitRecordingEvent({
    type: 'encode-job-updated',
    jobId: entry.jobId,
    recordingId: entry.recordingId,
    status,
    progress
  })
}

async function probeOr(filePath: string, signal: AbortSignal, label: string): Promise<ProbeSummary | Outcome> {
  try {
    return await probe(filePath, signal)
  } catch (err) {
    if (signal.aborted) return ABORTED
    const code = err instanceof FfprobeError ? err.code : 'error'
    runLogger.warn({ code, label }, 'encode ffprobe failed')
    return fail(`${label}_probe_${code}`)
  }
}

type RunFiles = { setTemp: (p: string | null) => void; setSubtitles: (s: EncodeSubtitles) => void }

async function execute(entry: RunningEntry, deps: EncodeRunnerDeps, meta: Meta, files: RunFiles) {
  const { setTemp, setSubtitles } = files
  const signal = entry.controller.signal
  const fenced = fencedFor(entry)
  const job = await prisma.encodeJob.findUnique({
    where: { id: entry.jobId },
    include: {
      profile: true,
      recording: { select: { title: true, status: true, filePath: true, originalFilePath: true, durationSec: true } }
    }
  })
  if (!job || job.status !== 'running') return NOOP
  Object.assign(meta, { title: job.recording.title, profileId: job.profileId, profileName: job.profile?.name ?? null })
  if (signal.aborted || deps.isTombstoned(entry.recordingId)) return ABORTED
  const { profile, recording: rec } = job
  if (!profile) return fail('profile_missing')
  if (rec.status !== 'completed' || !rec.filePath) return fail('source_missing')
  const sourceDbPath = rec.filePath
  const safeInputPath = await resolveSafeRecordingPath(sourceDbPath, {
    allowedExts: RECORDING_MEDIA_EXT_RE,
    requireNonEmpty: true
  })
  if (!safeInputPath) return fail('source_missing')

  const source = await probeOr(safeInputPath, signal, 'source')
  if ('kind' in source) return source
  const originalSizeBytes = (await stat(safeInputPath)).size
  const container = encodeContainer()
  const tempPath = encodeTempOutputPath(safeInputPath, entry.jobId, container)
  const preferredFinal =
    preferredFinalOutputPath(safeInputPath, container) ?? fallbackFinalOutputPath(safeInputPath, entry.jobId, container)
  setTemp(tempPath)
  const persisted = await prisma.encodeJob.updateMany({
    where: { id: entry.jobId, status: 'running' },
    data: { tempOutputPath: tempPath, originalSizeBytes: BigInt(originalSizeBytes), progress: 0 }
  })
  if (persisted.count === 0 || !fenced()) return NOOP
  emitJob(entry, 'running', 0)

  const subtitles = await prepareEncodeSubtitles(
    { container, inputPath: safeInputPath, source, originalPath: rec.originalFilePath },
    signal
  )
  setSubtitles(subtitles)

  const totalSec = source.durationSec ?? rec.durationSec
  let lastPct = 0
  let lastAt = 0
  let progressChain = Promise.resolve()
  const onLine = (line: string) => {
    const sec = parseProgressOutTimeSec(line)
    const pct = sec === null ? null : progressPercent(sec, totalSec)
    if (pct === null) return
    const now = Date.now()
    if (now - lastAt < PROGRESS_MIN_INTERVAL_MS && pct - lastPct < PROGRESS_MIN_DELTA) return
    lastAt = now
    lastPct = pct
    progressChain = progressChain.then(async () => {
      if (!fenced() || signal.aborted) return
      const res = await prisma.encodeJob.updateMany({
        where: { id: entry.jobId, status: 'running' },
        data: { progress: pct }
      })
      if (res.count > 0) emitJob(entry, 'running', pct)
    })
    progressChain = progressChain.catch((err) => runLogger.warn({ err, jobId: entry.jobId }, 'progress update failed'))
  }

  const args = buildEncodeJobArgs({
    inputPath: safeInputPath,
    outputPath: tempPath,
    profile: profile as EncodeProfileLike,
    container,
    audioChannels: source.audioChannels ?? [],
    embedded: subtitles.embedded,
    sidecars: subtitles.sidecars
  })
  const { exitCode, stderrTail } = await runProcess(args, signal, onLine)
  await progressChain
  if (signal.aborted) return ABORTED
  if (exitCode !== 0) {
    runLogger.warn({ jobId: entry.jobId, exitCode, stderrTail }, 'encode ffmpeg failed')
    return fail(`ffmpeg_exit_${exitCode ?? 'signal'}`)
  }
  const encodedSizeBytes = await stat(tempPath).then(
    (st) => st.size,
    () => 0
  )
  const output =
    encodedSizeBytes > 0
      ? await probeOr(tempPath, signal, 'output')
      : { durationSec: null, videoStreams: 0, audioStreams: 0 }
  if ('kind' in output) return output
  const invalid = validateEncodedOutput({
    source,
    output,
    outputSizeBytes: encodedSizeBytes,
    recordingDurationSec: rec.durationSec,
    requireAllAudio: container === 'mkv',
    expectedSubtitles: subtitles.embedded.length + subtitles.sidecars.length
  })
  if (invalid) return fail(invalid)
  const keepForSubtitles = job.deleteOriginal && !subtitles.complete
  if (keepForSubtitles)
    runLogger.warn({ jobId: entry.jobId }, 'keeping the original: subtitles were not fully converted')
  return commitSwap({
    entry,
    deps,
    deleteOriginal: job.deleteOriginal && !keepForSubtitles,
    profileId: profile.id,
    sourceDbPath,
    safeInputPath,
    tempPath,
    preferredFinal,
    originalSizeBytes,
    encodedSizeBytes,
    onRenamed: () => setTemp(null)
  })
}

async function settle(entry: RunningEntry, outcome: Outcome, meta: Meta, deps: EncodeRunnerDeps): Promise<void> {
  const { jobId, recordingId } = entry
  if (outcome.kind === 'noop') return
  if (outcome.kind === 'completed') {
    emitJob(entry, 'completed', 100)
    emitRecordingEvent({ type: 'recording-updated', recordingId })
    emitRecordingEvent({ type: 'status-changed', recordingId, status: 'completed' })
    emitWebhook({ event: 'encode_completed', data: { jobId, recordingId, ...meta, ...outcome } })
    runLogger.info({ jobId, recordingId, ...outcome }, 'encode job completed')
    await deps.afterSwap(recordingId).catch((err) => runLogger.warn({ err, recordingId }, 'post-swap flush failed'))
    return
  }
  if (!fencedFor(entry)()) return
  const where = { id: jobId, status: 'running' as const }
  // Read the reason at settle time: an explicit cancel that landed after a preempt wins (never requeue).
  const reason = entry.abortReason
  if (outcome.kind === 'aborted' && (reason === 'preempted' || reason === 'shutdown')) {
    const res = await prisma.encodeJob.updateMany({
      where,
      data: { status: 'pending', progress: 0, tempOutputPath: null, startedAt: null }
    })
    if (res.count > 0) emitJob(entry, 'pending', 0)
    return
  }
  const failed = outcome.kind === 'failed'
  const res = await prisma.encodeJob.updateMany({
    where,
    data: {
      status: failed ? 'failed' : 'cancelled',
      errorReason: outcome.reason ?? null,
      tempOutputPath: null,
      completedAt: new Date()
    }
  })
  if (res.count === 0) return
  emitJob(entry, failed ? 'failed' : 'cancelled', 0)
  if (outcome.kind === 'failed') {
    emitWebhook({ event: 'encode_failed', data: { jobId, recordingId, ...meta, errorReason: outcome.reason } })
    runLogger.warn({ jobId, recordingId, reason: outcome.reason }, 'encode job failed')
  }
}

/** Run a claimed job to a terminal (or requeued) state. Never rejects. */
export async function runEncodeJob(entry: RunningEntry, deps: EncodeRunnerDeps): Promise<void> {
  const meta: Meta = { title: '', profileId: null, profileName: null }
  let tempPath: string | null = null
  let subtitles: EncodeSubtitles | null = null
  let outcome: Outcome
  try {
    outcome = await execute(entry, deps, meta, {
      setTemp: (p) => {
        tempPath = p
      },
      setSubtitles: (s) => {
        subtitles = s
      }
    })
  } catch (err) {
    if (entry.controller.signal.aborted) outcome = ABORTED
    else {
      runLogger.error({ err, jobId: entry.jobId }, 'encode job crashed')
      outcome = fail('internal_error')
    }
  }
  // The temp output never survives a non-committed run (preempt / cancel / failure / shutdown).
  if (tempPath) await rm(tempPath, { force: true }).catch(() => {})
  await (subtitles as EncodeSubtitles | null)?.cleanup()
  try {
    await settle(entry, outcome, meta, deps)
  } catch (err) {
    runLogger.error({ err, jobId: entry.jobId }, 'encode job settle failed')
  }
}
