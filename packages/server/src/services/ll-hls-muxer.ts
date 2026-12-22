// In-memory Low-Latency HLS (LL-HLS / RFC 8216bis) muxer.
// Consumes fragmented MP4 (fMP4) boxes from FFmpeg stdout (`-f mp4 -movflags frag_keyframe+empty_moov+default_base_moof`)
// and serves init.mp4, partial segments (#EXT-X-PART), full segments, and blocking playlist/part reloads
// directly from RAM with zero disk I/O.

type LlHlsPart = {
  index: number
  data: Uint8Array
  duration: number
  independent: boolean
}

type LlHlsSegment = {
  msn: number
  parts: LlHlsPart[]
  complete: boolean
  /** Concatenated full segment bytes once `complete` is true. */
  fullData: Uint8Array | null
  duration: number
}

type Waiter = {
  check: () => boolean
  resolve: () => void
  timer: ReturnType<typeof setTimeout>
}

const MAX_RETAINED_SEGMENTS = 6
const DEFAULT_PART_DURATION_SEC = 1 / 3
const MAX_BLOCK_WAIT_MS = 6_000
const DEFAULT_TIMESCALE = 15360

function readUint32BE(buf: Uint8Array, offset: number): number {
  return ((buf[offset]! << 24) | (buf[offset + 1]! << 16) | (buf[offset + 2]! << 8) | buf[offset + 3]!) >>> 0
}

function readBoxType(buf: Uint8Array, offset: number): string {
  return String.fromCharCode(buf[offset]!, buf[offset + 1]!, buf[offset + 2]!, buf[offset + 3]!)
}

/**
 * Extract video track timescale from a `moov` box (first `trak` with `hdlr` = `vide`, or first `mdhd`).
 */
function parseVideoTrackInfo(moov: Uint8Array): { trackId: number; timescale: number } {
  let trackId = 1
  let timescale = DEFAULT_TIMESCALE

  let offset = 8
  while (offset + 8 <= moov.length) {
    const size = readUint32BE(moov, offset)
    if (size < 8 || offset + size > moov.length) break
    const type = readBoxType(moov, offset + 4)
    if (type === 'trak') {
      const info = inspectTrak(moov.subarray(offset + 8, offset + size))
      if (info.isVideo) {
        return { trackId: info.trackId ?? 1, timescale: info.timescale ?? DEFAULT_TIMESCALE }
      }
      if (info.timescale) {
        trackId = info.trackId ?? trackId
        timescale = info.timescale
      }
    }
    offset += size
  }
  return { trackId, timescale }
}

function inspectTrak(trakBody: Uint8Array): { isVideo: boolean; trackId: number | null; timescale: number | null } {
  let isVideo = false
  let trackId: number | null = null
  let timescale: number | null = null

  let offset = 0
  while (offset + 8 <= trakBody.length) {
    const size = readUint32BE(trakBody, offset)
    if (size < 8 || offset + size > trakBody.length) break
    const type = readBoxType(trakBody, offset + 4)
    const body = trakBody.subarray(offset + 8, offset + size)

    if (type === 'tkhd' && body.length >= 24) {
      const version = body[0]!
      trackId = version === 1 ? readUint32BE(body, 20) : readUint32BE(body, 12)
    } else if (type === 'mdia') {
      let mOff = 0
      while (mOff + 8 <= body.length) {
        const mSize = readUint32BE(body, mOff)
        if (mSize < 8 || mOff + mSize > body.length) break
        const mType = readBoxType(body, mOff + 4)
        const mBody = body.subarray(mOff + 8, mOff + mSize)
        if (mType === 'mdhd' && mBody.length >= 24) {
          const ver = mBody[0]!
          timescale = ver === 1 ? readUint32BE(mBody, 20) : readUint32BE(mBody, 12)
        } else if (mType === 'hdlr' && mBody.length >= 12) {
          const handler = readBoxType(mBody, 8)
          if (handler === 'vide') isVideo = true
        }
        mOff += mSize
      }
    }
    offset += size
  }
  return { isVideo, trackId, timescale }
}

/**
 * Inspect a `moof` box to determine whether the video track begins with a sync sample (IDR keyframe)
 * and compute the fragment duration in seconds.
 */
function inspectMoof(
  moof: Uint8Array,
  videoTrackId: number,
  videoTimescale: number
): { independent: boolean; durationSec: number } {
  let independent = false
  let durationSec = DEFAULT_PART_DURATION_SEC

  let offset = 8
  while (offset + 8 <= moof.length) {
    const size = readUint32BE(moof, offset)
    if (size < 8 || offset + size > moof.length) break
    const type = readBoxType(moof, offset + 4)
    if (type === 'traf') {
      const traf = moof.subarray(offset + 8, offset + size)
      let tOff = 0
      let thisTrackId = 0
      let defaultSampleDuration = 0
      let defaultSampleFlags = 0
      let hasDefaultFlags = false

      while (tOff + 8 <= traf.length) {
        const tSize = readUint32BE(traf, tOff)
        if (tSize < 8 || tOff + tSize > traf.length) break
        const tType = readBoxType(traf, tOff + 4)
        const tBody = traf.subarray(tOff + 8, tOff + tSize)

        if (tType === 'tfhd' && tBody.length >= 8) {
          const flags = ((tBody[1]! << 16) | (tBody[2]! << 8) | tBody[3]!) >>> 0
          thisTrackId = readUint32BE(tBody, 4)
          let p = 8
          if (flags & 0x000001) p += 8 // base-data-offset
          if (flags & 0x000002) p += 4 // sample-description-index
          if (flags & 0x000008 && p + 4 <= tBody.length) {
            defaultSampleDuration = readUint32BE(tBody, p)
            p += 4
          }
          if (flags & 0x000010) p += 4 // default-sample-size
          if (flags & 0x000020 && p + 4 <= tBody.length) {
            defaultSampleFlags = readUint32BE(tBody, p)
            hasDefaultFlags = true
          }
        } else if (tType === 'trun' && thisTrackId === videoTrackId && tBody.length >= 8) {
          const flags = ((tBody[1]! << 16) | (tBody[2]! << 8) | tBody[3]!) >>> 0
          const sampleCount = readUint32BE(tBody, 4)
          let p = 8
          if (flags & 0x000001) p += 4 // data-offset
          let firstSampleFlags: number | null = null
          if (flags & 0x000004 && p + 4 <= tBody.length) {
            firstSampleFlags = readUint32BE(tBody, p)
            p += 4
          }
          const hasDuration = Boolean(flags & 0x000100)
          const hasSize = Boolean(flags & 0x000200)
          const hasFlags = Boolean(flags & 0x000400)
          const hasCto = Boolean(flags & 0x000800)

          let totalTicks = 0
          let firstEntryFlags: number | null = null
          for (let i = 0; i < sampleCount; i++) {
            if (hasDuration && p + 4 <= tBody.length) {
              totalTicks += readUint32BE(tBody, p)
              p += 4
            } else {
              totalTicks += defaultSampleDuration
            }
            if (hasSize) p += 4
            if (hasFlags && p + 4 <= tBody.length) {
              const sf = readUint32BE(tBody, p)
              if (i === 0) firstEntryFlags = sf
              p += 4
            }
            if (hasCto) p += 4
          }

          if (totalTicks > 0 && videoTimescale > 0) {
            durationSec = totalTicks / videoTimescale
          }

          const effectiveFirstFlags =
            firstSampleFlags ?? firstEntryFlags ?? (hasDefaultFlags ? defaultSampleFlags : null)
          if (effectiveFirstFlags !== null) {
            // ISO/IEC 14496-12: bit 16 (0x00010000) is sample_is_non_sync_sample.
            // 0 = sync sample (IDR keyframe).
            independent = (effectiveFirstFlags & 0x00010000) === 0
          }
        }
        tOff += tSize
      }
    }
    offset += size
  }

  return { independent, durationSec: Math.max(0.05, Math.min(4.0, durationSec)) }
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  let total = 0
  for (const c of chunks) total += c.length
  const out = new Uint8Array(total)
  let pos = 0
  for (const c of chunks) {
    out.set(c, pos)
    pos += c.length
  }
  return out
}

export class LlHlsMuxer {
  private initChunks: Uint8Array[] = []
  private initSegment: Uint8Array | null = null
  private videoTrackId = 1
  private videoTimescale = DEFAULT_TIMESCALE

  private buffer = new Uint8Array(0)
  private pendingMoof: Uint8Array | null = null

  private segments: LlHlsSegment[] = []
  private nextMsn = 0
  private closed = false
  private waiters = new Set<Waiter>()

  /** Push raw fMP4 bytes from FFmpeg stdout into the muxer. */
  push(chunk: Uint8Array): void {
    if (this.closed || chunk.length === 0) return

    // Append to working buffer
    const merged = new Uint8Array(this.buffer.length + chunk.length)
    merged.set(this.buffer, 0)
    merged.set(chunk, this.buffer.length)
    this.buffer = merged

    let offset = 0
    while (offset + 8 <= this.buffer.length) {
      let size = readUint32BE(this.buffer, offset)
      const type = readBoxType(this.buffer, offset + 4)

      if (size === 1) {
        if (offset + 16 > this.buffer.length) break
        const hi = readUint32BE(this.buffer, offset + 8)
        const lo = readUint32BE(this.buffer, offset + 12)
        size = hi * 0x100000000 + lo
      }

      if (size < 8) {
        // Corrupt stream sync: discard remaining bytes
        offset = this.buffer.length
        break
      }
      if (offset + size > this.buffer.length) break

      // Copy box out so we don't pin the larger working buffer
      const box = this.buffer.slice(offset, offset + size)
      offset += size
      this.handleBox(type, box)
    }

    if (offset > 0) {
      this.buffer = offset >= this.buffer.length ? new Uint8Array(0) : this.buffer.slice(offset)
    }
  }

  private handleBox(type: string, box: Uint8Array): void {
    if (type === 'ftyp') {
      this.initChunks = [box]
      return
    }
    if (type === 'moov') {
      this.initChunks.push(box)
      this.initSegment = concatBytes(this.initChunks)
      const info = parseVideoTrackInfo(box)
      this.videoTrackId = info.trackId
      this.videoTimescale = info.timescale
      this.notifyWaiters()
      return
    }
    if (type === 'moof') {
      this.pendingMoof = box
      return
    }
    if (type === 'mdat' && this.pendingMoof) {
      const moof = this.pendingMoof
      this.pendingMoof = null
      const partData = concatBytes([moof, box])
      const { independent, durationSec } = inspectMoof(moof, this.videoTrackId, this.videoTimescale)
      this.appendPart(partData, durationSec, independent)
    }
  }

  private appendPart(data: Uint8Array, duration: number, independent: boolean): void {
    const existing = this.segments[this.segments.length - 1]

    // Start a new segment on keyframe boundary once the current segment has accumulated >= 1.5s
    // (or if this is the very first segment).
    const shouldRollover =
      !existing || (independent && existing.parts.length > 0 && existing.duration >= 1.5) || existing.duration >= 4.0

    let current: LlHlsSegment
    if (shouldRollover) {
      if (existing && !existing.complete) {
        existing.complete = true
        existing.fullData = concatBytes(existing.parts.map((p) => p.data))
      }
      current = {
        msn: this.nextMsn++,
        parts: [],
        complete: false,
        fullData: null,
        duration: 0
      }
      this.segments.push(current)
      while (this.segments.length > MAX_RETAINED_SEGMENTS + 1) {
        this.segments.shift()
      }
    } else {
      current = existing
    }

    const partIndex = current.parts.length
    current.parts.push({
      index: partIndex,
      data,
      duration,
      independent: partIndex === 0 ? true : independent
    })
    current.duration += duration

    this.notifyWaiters()
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    const current = this.segments[this.segments.length - 1]
    if (current && !current.complete && current.parts.length > 0) {
      current.complete = true
      current.fullData = concatBytes(current.parts.map((p) => p.data))
    }
    this.notifyWaiters()
  }

  isClosed(): boolean {
    return this.closed
  }

  getInitSegment(): Uint8Array | null {
    return this.initSegment
  }

  getSegment(msn: number): Uint8Array | null {
    const seg = this.segments.find((s) => s.msn === msn)
    if (!seg || !seg.complete) return null
    return seg.fullData
  }

  async getPart(msn: number, partIdx: number, signal?: AbortSignal): Promise<Uint8Array | null> {
    const lookup = (): Uint8Array | null => {
      const seg = this.segments.find((s) => s.msn === msn)
      return seg?.parts[partIdx]?.data ?? null
    }

    const immediate = lookup()
    if (immediate) return immediate
    if (this.closed) return null

    // Preload-hint blocking: if client requests the upcoming part, wait until it arrives.
    const latestMsn = this.segments[this.segments.length - 1]?.msn ?? 0
    if (msn < latestMsn) return null

    await this.waitUntil(() => lookup() !== null || this.closed, MAX_BLOCK_WAIT_MS, signal)
    return lookup()
  }

  /** Wait until init.mp4 and at least 1 complete segment (or 4 parts) exist. */
  async waitForReady(timeoutMs: number): Promise<boolean> {
    const ready = () => {
      if (!this.initSegment) return false
      const completeCount = this.segments.filter((s) => s.complete).length
      const totalParts = this.segments.reduce((acc, s) => acc + s.parts.length, 0)
      return completeCount >= 1 && totalParts >= 4
    }
    if (ready()) return true
    await this.waitUntil(() => ready() || this.closed, timeoutMs)
    return ready()
  }

  private hasReached(msn: number, part?: number): boolean {
    const targetSeg = this.segments.find((s) => s.msn === msn)
    if (targetSeg) {
      if (part === undefined) return targetSeg.complete
      return targetSeg.parts.length > part || targetSeg.complete
    }
    const latest = this.segments[this.segments.length - 1]
    if (!latest) return false
    // Requested MSN is already behind the sliding window -> return immediately
    const oldest = this.segments[0]
    if (oldest && msn < oldest.msn) return true
    return latest.msn > msn
  }

  async getPlaylist(blocking?: { msn: number; part?: number }, signal?: AbortSignal): Promise<string | null> {
    if (!this.initSegment || this.segments.length === 0) return null

    if (blocking && !this.closed && !this.hasReached(blocking.msn, blocking.part)) {
      await this.waitUntil(() => this.hasReached(blocking.msn, blocking.part) || this.closed, MAX_BLOCK_WAIT_MS, signal)
    }

    return this.renderPlaylist()
  }

  renderPlaylist(): string | null {
    if (!this.initSegment || this.segments.length === 0) return null

    const visible = this.segments.slice(-MAX_RETAINED_SEGMENTS)
    const firstMsn = visible[0]!.msn

    let maxSegDur = 2
    let maxPartDur = DEFAULT_PART_DURATION_SEC
    for (const seg of visible) {
      if (seg.complete && seg.duration > maxSegDur) maxSegDur = seg.duration
      for (const p of seg.parts) {
        if (p.duration > maxPartDur) maxPartDur = p.duration
      }
    }

    const targetDuration = Math.max(2, Math.ceil(maxSegDur))
    const partTarget = Math.max(0.2, Math.min(1.0, maxPartDur))
    const partHoldBack = Math.max(partTarget * 3, 1.0)

    const lines: string[] = [
      '#EXTM3U',
      '#EXT-X-VERSION:7',
      `#EXT-X-TARGETDURATION:${targetDuration}`,
      `#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES,PART-HOLD-BACK=${partHoldBack.toFixed(3)}`,
      `#EXT-X-PART-INF:PART-TARGET=${partTarget.toFixed(6)}`,
      `#EXT-X-MEDIA-SEQUENCE:${firstMsn}`,
      '#EXT-X-INDEPENDENT-SEGMENTS',
      '#EXT-X-MAP:URI="init.mp4"'
    ]

    // Emit partial tags for the latest 3 segments (standard RFC 8216bis window)
    const partialCutoffMsn = visible[Math.max(0, visible.length - 3)]!.msn

    for (const seg of visible) {
      if (seg.msn >= partialCutoffMsn) {
        for (const p of seg.parts) {
          const indep = p.independent ? ',INDEPENDENT=YES' : ''
          lines.push(`#EXT-X-PART:DURATION=${p.duration.toFixed(6)},URI="part.${seg.msn}.${p.index}.m4s"${indep}`)
        }
      }
      if (seg.complete) {
        lines.push(`#EXTINF:${seg.duration.toFixed(6)},`)
        lines.push(`seg.${seg.msn}.m4s`)
      }
    }

    if (!this.closed) {
      const latest = visible[visible.length - 1]!
      const hintMsn = latest.complete ? latest.msn + 1 : latest.msn
      const hintPart = latest.complete ? 0 : latest.parts.length
      lines.push(`#EXT-X-PRELOAD-HINT:TYPE=PART,URI="part.${hintMsn}.${hintPart}.m4s"`)
    } else {
      lines.push('#EXT-X-ENDLIST')
    }

    return `${lines.join('\n')}\n`
  }

  private waitUntil(check: () => boolean, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    if (check() || signal?.aborted) return Promise.resolve()

    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(waiter.timer)
        this.waiters.delete(waiter)
        signal?.removeEventListener('abort', finish)
        resolve()
      }
      const waiter: Waiter = {
        check,
        resolve: finish,
        timer: setTimeout(finish, timeoutMs)
      }
      this.waiters.add(waiter)
      signal?.addEventListener('abort', finish, { once: true })
    })
  }

  private notifyWaiters(): void {
    for (const w of [...this.waiters]) {
      if (w.check()) {
        w.resolve()
      }
    }
  }
}
