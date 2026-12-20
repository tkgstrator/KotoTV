// Chase playback of in-progress recordings: a growing `*.tmp.ts` is tailed (chase-tailer) into
// FFmpeg stdin and transcoded to an isolated, throw-away HLS dir `RECORDINGS_DIR/.hls-chase/<id>`.
//
// Admission order: per-recording barrier -> MAX_VOD_SESSIONS (sync, before `pending` registration)
// -> disk headroom (RECORDING_MIN_FREE_MB + CHASE_FREE_MARGIN_MB) -> open tmp (ENOENT before spawn).
// A chase session is marked complete ONLY on exit 0 after the tailer reached EOF post-terminal and the
// session was not being aborted; its dir is deleted as soon as the last lease detaches.

import { mkdir } from 'node:fs/promises'
import { env } from '@server/lib/config'
import { buildRecordingHlsArgs, type Codec, type Quality, resolutionFor } from '@server/lib/ffmpeg'
import { DEFAULT_AUDIO_SELECTION } from '@server/lib/ffmpeg-audio'
import { logger } from '@server/lib/logger'
import { type ChaseTsStream, type OpenChaseOptions, openChaseTsStream } from '@server/services/chase-tailer'
import type { AudioSelection } from '@server/services/recording-types'
import {
  type AdmissionCheck,
  admissionGuard,
  assertAdmission,
  recordingGeneration,
  retireIfUnleased
} from '@server/services/stream-admission'
import { bootSpawners, chaseSessionKey, type Session, type SessionKey } from '@server/services/stream-boot'
import { waitForRecordingBarrier } from '@server/services/stream-lifecycle'
import {
  activeVodTranscodeCount,
  bootHooks,
  byKey,
  clearPendingTranscode,
  issueLease,
  killSession,
  type LeaseOwner,
  markPendingTranscode,
  pending
} from '@server/services/stream-state'
import { chaseDirFor, hasChaseHeadroom, rmDir } from '@server/services/stream-storage'
import type { TranscoderHandle } from '@server/services/transcoder'

const chaseLogger = logger.child({ module: 'stream-chase' })

const CHASE_CODEC: Codec = 'avc'
const CHASE_QUALITY: Quality = 'mid'
const CHASE_PLAYLIST_TIMEOUT_MS = 60_000

export type ChaseOptions = {
  audio?: AudioSelection
  /** Emit `-dual_mono_mode` (probed track is AAC, or probe unavailable). */
  enableAacDualMono?: boolean
  /** Recording invalidation generation the route captured BEFORE its DB lookup / path resolution / probe. */
  expectedGen?: number
}

type ChaseDeps = { openTailer: (opts: OpenChaseOptions) => Promise<ChaseTsStream> }
const defaultChaseDeps: ChaseDeps = { openTailer: openChaseTsStream }
let chaseDeps: ChaseDeps = defaultChaseDeps

/** Test seam: replace the growing-file tailer. Pass null to restore. */
export function _setChaseDepsForTests(next: Partial<ChaseDeps> | null): void {
  chaseDeps = next ? { ...defaultChaseDeps, ...next } : defaultChaseDeps
}

function newChaseSession(
  key: SessionKey,
  recordingId: string,
  audio: AudioSelection,
  transcodeId: string,
  handle: TranscoderHandle
): Session {
  const now = Date.now()
  return {
    kind: 'chase',
    key,
    recordingId,
    audio,
    transcodeId,
    channelId: recordingId,
    codec: CHASE_CODEC,
    quality: CHASE_QUALITY,
    mode: 'hls',
    resolution: resolutionFor(CHASE_QUALITY),
    outputDir: chaseDirFor(transcodeId),
    handle,
    llHls: null,
    mpegts: null,
    isVodComplete: false,
    leaseIds: new Set(),
    idleTimer: null,
    createdAt: now,
    lastAccessAt: now
  }
}

function clearIdleTimer(session: Session): void {
  if (session.idleTimer !== null) {
    clearTimeout(session.idleTimer)
    session.idleTimer = null
  }
}

/** Boot one chase transcode. `pendingTranscodeKeys` is marked synchronously (before the first await). */
async function bootChase(
  key: SessionKey,
  recordingId: string,
  tmpPath: string,
  opts: ChaseOptions,
  bootGen: number
): Promise<Session> {
  markPendingTranscode(key)
  try {
    if (!(await hasChaseHeadroom())) throw new Error('chase_disk_low')
    const audio = opts.audio ?? DEFAULT_AUDIO_SELECTION
    const transcodeId = crypto.randomUUID()
    const outputDir = chaseDirFor(transcodeId)

    const tailer = await chaseDeps.openTailer({ recordingId, tmpPath }) // ENOENT before any FFmpeg
    let handle: TranscoderHandle
    try {
      // Revalidate the source right before FFmpeg is spawned (invalidated mid-boot: never spawn).
      if (recordingGeneration(recordingId) !== bootGen) throw new Error('recording_invalidated')
      await mkdir(outputDir, { recursive: true })
      const args = buildRecordingHlsArgs({
        inputPath: 'pipe:0',
        chase: true,
        outputDir,
        codec: CHASE_CODEC,
        quality: CHASE_QUALITY,
        hwAccel: env.HW_ACCEL_TYPE,
        audioTrackIndex: audio.audioTrackIndex,
        dualMonoMode: audio.dualMonoMode,
        enableAacDualMono: opts.enableAacDualMono ?? false
      })
      handle = bootSpawners().startFileTranscoder({
        sessionId: transcodeId,
        outputDir,
        args,
        source: tailer.stream,
        cancelSource: tailer.cancel
      })
    } catch (err) {
      await tailer.cancel()
      await rmDir(outputDir)
      throw err
    }

    try {
      await handle.waitForPlaylist(CHASE_PLAYLIST_TIMEOUT_MS)
    } catch (err) {
      chaseLogger.error({ recordingId, transcodeId, err }, 'chase playlist_timeout — tearing down')
      await handle.abort()
      await rmDir(outputDir)
      throw err
    }

    let aborting = false
    const guarded: TranscoderHandle = {
      ...handle,
      abort: () => {
        aborting = true
        return handle.abort()
      }
    }
    const session = newChaseSession(key, recordingId, audio, transcodeId, guarded)
    bootHooks.register(session)
    chaseLogger.info({ recordingId, transcodeId, outputDir }, 'chase playback session ready')

    handle.exited.then(async (code) => {
      if (!bootHooks.isCurrent(session)) return
      if (code === 0 && tailer.endedNaturally() && !aborting) {
        session.isVodComplete = true
        session.handle = null
        clearIdleTimer(session)
        bootHooks.changed?.(session)
        chaseLogger.info({ recordingId, transcodeId }, 'chase transcode reached the end of the recording')
        if (session.leaseIds.size === 0) await killSession(session)
        return
      }
      chaseLogger.warn({ recordingId, transcodeId, code }, 'chase ffmpeg exited before the end — removing session')
      clearIdleTimer(session)
      await rmDir(outputDir)
      bootHooks.teardown(session, true)
    })
    return session
  } finally {
    clearPendingTranscode(key)
  }
}

/** Join or boot a chase session (single-flight per recording audio variant). */
async function acquireChaseTranscode(
  recordingId: string,
  tmpPath: string,
  opts: ChaseOptions,
  check: AdmissionCheck
): Promise<Session> {
  const key = chaseSessionKey(recordingId, opts.audio)
  const wait = waitForRecordingBarrier(recordingId)
  if (wait) await wait
  assertAdmission(check)
  // From here to `pending.set` everything is synchronous (barrier admission invariant).
  const existing = byKey.get(key)
  if (existing) return existing
  const inFlight = pending.get(key)
  if (inFlight) return inFlight
  if (activeVodTranscodeCount() >= env.MAX_VOD_SESSIONS) throw new Error('max_vod_sessions_reached')

  const bootPromise = bootChase(key, recordingId, tmpPath, opts, recordingGeneration(recordingId))
  pending.set(key, bootPromise)
  try {
    return await bootPromise
  } finally {
    if (pending.get(key) === bootPromise) pending.delete(key)
  }
}

/** Acquire + lease a chase session, retrying once if it was torn down in between (unless revoked). */
export async function acquireChaseSession(
  recordingId: string,
  tmpPath: string,
  owner: LeaseOwner | undefined,
  opts: ChaseOptions = {}
): Promise<ReturnType<typeof issueLease>> {
  // Scoped fence: only invalidating THIS recording or revoking THIS owner fails the admission.
  const check = admissionGuard(recordingId, owner, opts.expectedGen)
  for (let attempt = 0; attempt < 2; attempt++) {
    const session = await acquireChaseTranscode(recordingId, tmpPath, opts, check)
    const failure = check()
    if (failure) {
      retireIfUnleased(session) // no zero-viewer chase transcode is left behind
      throw new Error(failure)
    }
    if (byKey.get(session.key) === session) return issueLease(session, owner)
  }
  throw new Error('recording_invalidated')
}

/** Kill every chase session (low-disk eviction: chase is sacrificed before recordings hit ENOSPC). */
export async function killAllChaseSessions(): Promise<number> {
  const victims = [...byKey.values()].filter((s) => s.kind === 'chase')
  await Promise.all(victims.map((s) => killSession(s)))
  if (victims.length > 0) chaseLogger.warn({ count: victims.length }, 'killed chase sessions')
  return victims.length
}
