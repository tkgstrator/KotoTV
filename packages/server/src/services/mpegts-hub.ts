// In-memory MPEG-TS broadcast hub (KonomiTV-style direct MPEG-TS streaming).
// Reads transcoded MPEG-TS chunks from a single FFmpeg stdout and fans out to
// all connected HTTP clients (`mpegts.js`) with bounded per-subscriber buffering.

import { logger } from '@server/lib/logger'

const RING_MAX_BYTES = 512 * 1024
const READY_MIN_BYTES = 16 * 1024
const TS_PACKET_SIZE = 188
const TS_SYNC_BYTE = 0x47
const INITIAL_TAIL_BYTES = 64 * 1024
const ACTIVITY_INTERVAL_MS = 5_000

/** Default per-subscriber queue capacity before a stalled viewer is dropped. */
export const DEFAULT_SUBSCRIBER_HIGH_WATER_BYTES = 4 * 1024 * 1024

const hubLogger = logger.child({ module: 'mpegts-hub' })

type ClientSink = {
  controller: ReadableStreamDefaultController<Uint8Array>
  closed: boolean
  activityTimer: ReturnType<typeof setInterval> | null
}

export class MpegtsHub {
  private clients = new Set<ClientSink>()
  private ringChunks: Uint8Array[] = []
  private ringBytes = 0
  private totalBytes = 0
  private closed = false
  private droppedCount = 0
  private readonly highWaterMarkBytes: number
  private readyWaiters = new Set<() => void>()

  constructor(opts: { highWaterMarkBytes?: number } = {}) {
    this.highWaterMarkBytes = opts.highWaterMarkBytes ?? DEFAULT_SUBSCRIBER_HIGH_WATER_BYTES
  }

  getSubscriberCount(): number {
    return this.clients.size
  }

  getDroppedCount(): number {
    return this.droppedCount
  }

  push(chunk: Uint8Array): void {
    if (this.closed || chunk.length === 0) return

    this.totalBytes += chunk.length

    // Maintain a small rolling tail so late-joining viewers start immediately on a valid sync byte
    this.ringChunks.push(chunk)
    this.ringBytes += chunk.length
    while (this.ringBytes > RING_MAX_BYTES && this.ringChunks.length > 1) {
      const dropped = this.ringChunks.shift()
      if (dropped) this.ringBytes -= dropped.length
    }

    for (const sink of [...this.clients]) {
      if (sink.closed) {
        this.dropSink(sink)
        continue
      }
      if (this.isStalled(sink.controller, chunk.byteLength)) {
        this.dropSlow(sink, chunk.byteLength)
        continue
      }
      try {
        sink.controller.enqueue(chunk)
      } catch {
        this.dropSink(sink)
      }
    }

    if (this.totalBytes >= READY_MIN_BYTES && this.readyWaiters.size > 0) {
      for (const fn of [...this.readyWaiters]) fn()
      this.readyWaiters.clear()
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    for (const sink of [...this.clients]) {
      this.dropSink(sink)
    }
    this.clients.clear()
    for (const fn of [...this.readyWaiters]) fn()
    this.readyWaiters.clear()
  }

  async waitForReady(timeoutMs: number): Promise<boolean> {
    if (this.totalBytes >= READY_MIN_BYTES) return true
    if (this.closed) return false

    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer)
        this.readyWaiters.delete(done)
        resolve(this.totalBytes >= READY_MIN_BYTES)
      }
      const timer = setTimeout(done, timeoutMs)
      this.readyWaiters.add(done)
    })
  }

  /** Create a ReadableStream for one HTTP viewer, starting from the latest aligned TS sync byte. */
  subscribe(onActivity?: () => void): ReadableStream<Uint8Array> {
    let sink: ClientSink | null = null

    return new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          if (this.closed) {
            controller.close()
            return
          }
          const newSink: ClientSink = { controller, closed: false, activityTimer: null }
          // Send a short aligned tail so mpegts.js locks onto PAT/PMT quickly.
          const initial = this.alignedTail(INITIAL_TAIL_BYTES)
          if (initial && initial.length > 0) {
            if (this.isStalled(controller, initial.byteLength)) {
              // Budget cannot even hold the replay tail: reject this viewer immediately.
              this.droppedCount += 1
              hubLogger.warn({ tailBytes: initial.byteLength }, 'rejecting MPEG-TS subscriber: tail exceeds budget')
              controller.error(new Error('slow_consumer'))
              return
            }
            controller.enqueue(initial)
          }
          sink = newSink
          this.clients.add(newSink)
          if (onActivity) {
            newSink.activityTimer = setInterval(onActivity, ACTIVITY_INTERVAL_MS)
          }
        },
        cancel: () => {
          if (sink) this.dropSink(sink)
        }
      },
      new ByteLengthQueuingStrategy({ highWaterMark: this.highWaterMarkBytes })
    )
  }

  /** True when the subscriber queue cannot accept `bytes` more without exceeding its high-water mark. */
  private isStalled(controller: ReadableStreamDefaultController<Uint8Array>, bytes: number): boolean {
    return (controller.desiredSize ?? 0) < bytes
  }

  private dropSlow(sink: ClientSink, chunkBytes: number): void {
    this.droppedCount += 1
    hubLogger.warn(
      {
        subscriberCount: this.clients.size - 1,
        desiredSize: sink.controller.desiredSize,
        chunkBytes
      },
      'dropping slow MPEG-TS subscriber'
    )
    // error() (not close()) discards queued bytes immediately and aborts the stalled HTTP response.
    this.dropSink(sink, new Error('slow_consumer'))
  }

  /** Remove a subscriber, clear its activity timer, and end its stream (error if `err`, clean EOF otherwise). */
  private dropSink(sink: ClientSink, err?: Error): void {
    if (sink.activityTimer !== null) {
      clearInterval(sink.activityTimer)
      sink.activityTimer = null
    }
    this.clients.delete(sink)
    if (sink.closed) return
    sink.closed = true
    try {
      if (err) sink.controller.error(err)
      else sink.controller.close()
    } catch {
      // stream already cancelled/errored
    }
  }

  private alignedTail(maxBytes: number): Uint8Array | null {
    if (this.ringChunks.length === 0) return null
    const selected: Uint8Array[] = []
    let bytes = 0
    for (let i = this.ringChunks.length - 1; i >= 0; i--) {
      const c = this.ringChunks[i]
      if (!c) continue
      selected.unshift(c)
      bytes += c.length
      if (bytes >= maxBytes) break
    }
    const combined = new Uint8Array(bytes)
    let pos = 0
    for (const c of selected) {
      combined.set(c, pos)
      pos += c.length
    }
    // Find first valid 0x47 sync byte followed by 0x47 188 bytes later
    for (let i = 0; i + TS_PACKET_SIZE < combined.length; i++) {
      if (combined[i] === TS_SYNC_BYTE && combined[i + TS_PACKET_SIZE] === TS_SYNC_BYTE) {
        return combined.subarray(i)
      }
    }
    return null
  }
}
