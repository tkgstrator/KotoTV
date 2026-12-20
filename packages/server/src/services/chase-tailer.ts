// Chase tailer: pull-based reader over a growing in-progress recording (`*.tmp.ts`).
//
// Invariants (phase2 design §1.2.2):
// - The file is opened eagerly (ENOENT surfaces before FFmpeg spawns) and the open inode is kept,
//   so the recorder's final `rename(tmp, final)` never interrupts the reader.
// - The offset only advances in whole 188-byte TS packets; short / partial reads retry in place.
// - While the recording is active the tailer never stall-closes; it polls for growth.
// - After the recording turns terminal it performs at least one fresh read before declaring EOF,
//   and only then reports `endedNaturally() === true`.
// - `cancel()` is idempotent and awaits any in-flight `fh.read` before `fh.close()`.

import { type FileHandle, open } from 'node:fs/promises'
import { prisma } from '@server/lib/prisma'
import { subscribeRecordingEvents } from '@server/services/recording-events'

export const TS_PACKET_BYTES = 188
export const CHASE_CHUNK_BYTES = 348 * TS_PACKET_BYTES // 65,424 bytes
const LIVENESS_CHECK_INTERVAL_MS = 2_000

export type ChaseTsStream = {
  stream: ReadableStream<Uint8Array>
  /** Idempotent: stop reading, unsubscribe, await the in-flight read, then close the fd once. */
  cancel: () => Promise<void>
  /** True only when the stream reached EOF after the recording became terminal (not on abort). */
  endedNaturally: () => boolean
  /** Bytes delivered so far (always a multiple of 188). */
  bytesDelivered: () => number
}

/** Liveness probe: true while the recording is still being written. */
export type RecordingActiveProbe = (recordingId: string) => Promise<boolean>

// recording-manager is loaded lazily: it (transitively) imports recording-deletion -> stream-manager,
// which would otherwise form a static import cycle through stream-chase.
const defaultActiveProbe: RecordingActiveProbe = async (recordingId) => {
  const { isRecordingActiveByRecordingId } = await import('@server/services/recording-manager')
  if (isRecordingActiveByRecordingId(recordingId)) return true
  const row = await prisma.recording.findUnique({ where: { id: recordingId }, select: { status: true } })
  return row?.status === 'recording'
}

export type OpenChaseOptions = {
  recordingId: string
  tmpPath: string
  signal?: AbortSignal
  pollMs?: number
  /** Test seam / override for the recording-active check. */
  isRecordingActive?: RecordingActiveProbe
  livenessIntervalMs?: number
}

export async function openChaseTsStream(opts: OpenChaseOptions): Promise<ChaseTsStream> {
  const { recordingId, tmpPath, signal, pollMs = 250 } = opts
  const isActive = opts.isRecordingActive ?? defaultActiveProbe
  const livenessIntervalMs = opts.livenessIntervalMs ?? LIVENESS_CHECK_INTERVAL_MS

  // Throws ENOENT fast, before any FFmpeg process exists.
  const fh: FileHandle = await open(tmpPath, 'r')
  const buf = new Uint8Array(CHASE_CHUNK_BYTES)

  let offset = 0
  let aborted = false
  let closed = false
  let sourceEnded = false
  let didPostTerminalRead = false
  let endedBecauseSourceEnded = false
  let inFlightRead: Promise<unknown> | null = null
  let lastLivenessCheckAt = Date.now()
  let wake: (() => void) | null = null
  let closePromise: Promise<void> | null = null

  const wakeSleeper = () => {
    const fn = wake
    wake = null
    fn?.()
  }

  const unsubscribe = subscribeRecordingEvents((event) => {
    if (!('recordingId' in event) || event.recordingId !== recordingId) return
    const terminal =
      (event.type === 'status-changed' && event.status !== 'recording') || event.type === 'recording-deleted'
    if (!terminal) return
    sourceEnded = true
    wakeSleeper()
  })

  const closeHandle = (): Promise<void> => {
    if (closePromise) return closePromise
    closePromise = (async () => {
      unsubscribe()
      if (inFlightRead) await inFlightRead.catch(() => {})
      if (!closed) {
        closed = true
        await fh.close().catch(() => {})
      }
    })()
    return closePromise
  }

  const isAborted = () => aborted || signal?.aborted === true

  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      if (isAborted()) return resolve()
      const timer = setTimeout(done, ms)
      function done() {
        clearTimeout(timer)
        signal?.removeEventListener('abort', done)
        if (wake === done) wake = null
        resolve()
      }
      wake = done
      signal?.addEventListener('abort', done, { once: true })
    })

  const readOnce = async (): Promise<number> => {
    const readPromise = fh.read(buf, 0, CHASE_CHUNK_BYTES, offset)
    inFlightRead = readPromise
    try {
      return (await readPromise).bytesRead
    } finally {
      inFlightRead = null
    }
  }

  const finish = async (controller: ReadableStreamDefaultController<Uint8Array>) => {
    await closeHandle()
    try {
      controller.close()
    } catch {
      // already closed / cancelled
    }
  }

  const stream = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        for (;;) {
          if (isAborted()) return finish(controller)
          let bytesRead: number
          try {
            bytesRead = await readOnce()
          } catch (err) {
            if (isAborted()) return finish(controller)
            await closeHandle()
            controller.error(err)
            return
          }
          if (isAborted()) return finish(controller)

          const usable = bytesRead - (bytesRead % TS_PACKET_BYTES)
          if (usable > 0) {
            offset += usable
            controller.enqueue(buf.slice(0, usable))
            return
          }

          // < 188 bytes available: EOF or a partially flushed packet. Never advance the offset.
          if (sourceEnded) {
            if (!didPostTerminalRead) {
              // Guarantee one fresh read strictly after the terminal signal before declaring EOF.
              didPostTerminalRead = true
              continue
            }
            endedBecauseSourceEnded = true
            return finish(controller)
          }

          if (Date.now() - lastLivenessCheckAt >= livenessIntervalMs) {
            lastLivenessCheckAt = Date.now()
            let active = true
            try {
              active = await isActive(recordingId)
            } catch {
              active = true // DB hiccup: keep tailing rather than truncate playback
            }
            if (!active) {
              sourceEnded = true
              continue
            }
          }
          await sleep(pollMs)
        }
      },
      async cancel() {
        aborted = true
        wakeSleeper()
        await closeHandle()
      }
    },
    { highWaterMark: 0 }
  )

  const cancel = async (): Promise<void> => {
    aborted = true
    wakeSleeper()
    await closeHandle()
  }

  return {
    stream,
    cancel,
    endedNaturally: () => endedBecauseSourceEnded,
    bytesDelivered: () => offset
  }
}
