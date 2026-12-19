// In-memory MPEG-TS broadcast hub (KonomiTV-style direct MPEG-TS streaming).
// Reads transcoded MPEG-TS chunks from a single FFmpeg stdout and fans out to
// all connected HTTP clients (`mpegts.js`) with minimal buffering.

const RING_MAX_BYTES = 512 * 1024
const READY_MIN_BYTES = 16 * 1024
const TS_PACKET_SIZE = 188
const TS_SYNC_BYTE = 0x47

type ClientSink = {
  controller: ReadableStreamDefaultController<Uint8Array>
  closed: boolean
}

export class MpegtsHub {
  private clients = new Set<ClientSink>()
  private ringChunks: Uint8Array[] = []
  private ringBytes = 0
  private totalBytes = 0
  private closed = false
  private readyWaiters = new Set<() => void>()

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
        this.clients.delete(sink)
        continue
      }
      try {
        sink.controller.enqueue(chunk)
      } catch {
        sink.closed = true
        this.clients.delete(sink)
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
      if (!sink.closed) {
        sink.closed = true
        try {
          sink.controller.close()
        } catch {
          // ignore
        }
      }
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
    let activityTimer: ReturnType<typeof setInterval> | null = null

    return new ReadableStream<Uint8Array>({
      start: (controller) => {
        if (this.closed) {
          controller.close()
          return
        }
        // Send a short aligned tail (latest ~64KB) so mpegts.js locks onto PAT/PMT quickly
        const initial = this.alignedTail(64 * 1024)
        if (initial && initial.length > 0) {
          controller.enqueue(initial)
        }
        sink = { controller, closed: false }
        this.clients.add(sink)
        if (onActivity) {
          activityTimer = setInterval(onActivity, 5_000)
        }
      },
      cancel: () => {
        if (activityTimer !== null) {
          clearInterval(activityTimer)
          activityTimer = null
        }
        if (sink) {
          sink.closed = true
          this.clients.delete(sink)
        }
      }
    })
  }

  private alignedTail(maxBytes: number): Uint8Array | null {
    if (this.ringChunks.length === 0) return null
    const selected: Uint8Array[] = []
    let bytes = 0
    for (let i = this.ringChunks.length - 1; i >= 0; i--) {
      const c = this.ringChunks[i]!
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
