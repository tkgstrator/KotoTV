// Single-pass scan of a recorded MPEG-TS for ARIB caption PES payloads. Works on raw packets with a
// reused buffer (recordings are several GB). Damaged captions are dropped one by one, but every loss is
// counted: callers decide from it whether the recording may be deleted.

import { open } from 'node:fs/promises'
import { crc32Mpeg } from '@server/lib/ts-writer'

const PACKET_SIZE = 188
const READ_SIZE = PACKET_SIZE * 8192
const MAX_CAPTION_BYTES = 64 * 1024 * 1024
const PRIVATE_STREAM_1 = 0xbd
const STREAM_IDENTIFIER_DESCRIPTOR = 0x52
/** ARIB TR-B14: caption ES component tags (0x38 and up is superimposed text, not captions). */
const isCaptionTag = (tag: number) => tag >= 0x30 && tag <= 0x37

/** `pts` is the raw 33-bit 90 kHz value; `payload` the synchronized / independent PES data. */
export type CaptionPes = { pts: number; payload: Uint8Array }
export type CaptionScan = {
  /** One entry per caption PID the program ever announced, even when it carried nothing. */
  streams: Array<{ pid: number; captions: CaptionPes[] }>
  /** Damaged, scrambled, missing or unparsable pieces of the caption streams. */
  lost: number
  /** False when no valid PMT was found, i.e. nothing is known about captions. */
  hasProgram: boolean
}

/** Reassembles PSI sections and yields each distinct, CRC-valid one. */
class SectionReader {
  private pending: Buffer | null = null
  private last: Buffer | null = null

  push(payload: Uint8Array, start: boolean): Buffer[] {
    const out: Buffer[] = []
    if (start) {
      const next = 1 + (payload[0] ?? 0)
      if (this.pending) this.append(payload.subarray(1, next), out)
      this.pending = Buffer.alloc(0)
      this.append(payload.subarray(next), out)
    } else if (this.pending) this.append(payload, out)
    return out
  }

  private append(data: Uint8Array, out: Buffer[]): void {
    let buf = Buffer.concat([this.pending ?? Buffer.alloc(0), data])
    while (buf.length >= 3 && buf[0] !== 0xff) {
      const length = 3 + (buf.readUInt16BE(1) & 0x0fff)
      if (buf.length < length) {
        this.pending = buf
        return
      }
      const section = buf.subarray(0, length)
      if (!this.last?.equals(section) && length >= 12 && crc32Mpeg(section) === 0) {
        this.last = section
        out.push(section)
      }
      buf = buf.subarray(length)
    }
    this.pending = buf.length > 0 && buf.length < 3 && buf[0] !== 0xff ? buf : null
  }
}

/** First program of a PAT. */
function parsePat(pat: Buffer): { program: number; pid: number } | null {
  for (let i = 8; i + 4 <= pat.length - 4; i += 4) {
    const program = pat.readUInt16BE(i)
    if (program !== 0) return { program, pid: pat.readUInt16BE(i + 2) & 0x1fff }
  }
  return null
}

function parsePmtCaptionPids(pmt: Buffer): number[] {
  const pids: number[] = []
  const end = pmt.length - 4
  for (let i = 12 + (pmt.readUInt16BE(10) & 0x0fff); i + 5 <= end; ) {
    const infoEnd = Math.min(end, i + 5 + (pmt.readUInt16BE(i + 3) & 0x0fff))
    for (let d = i + 5; pmt[i] === 0x06 && d + 3 <= infoEnd; d += 2 + (pmt[d + 1] as number)) {
      if (pmt[d] !== STREAM_IDENTIFIER_DESCRIPTOR || !isCaptionTag(pmt[d + 2] as number)) continue
      pids.push(pmt.readUInt16BE(i + 1) & 0x1fff)
    }
    i = infoEnd
  }
  return pids
}

function parseCaptionPes(pes: Buffer): CaptionPes | null {
  if (pes.readUIntBE(0, 3) !== 1 || pes[3] !== PRIVATE_STREAM_1 || !((pes[7] as number) & 0x80)) return null
  const b = pes.subarray(9, 14)
  if (b.length < 5) return null
  const hi = ((b[0] as number) >> 1) & 0x07
  const mid = b.readUInt16BE(1) >> 1
  const lo = b.readUInt16BE(3) >> 1
  return { pts: hi * 2 ** 30 + mid * 2 ** 15 + lo, payload: pes.subarray(9 + (pes[8] as number)) }
}

/** Reassembles the PES packets of one caption PID. */
class CaptionStream {
  readonly captions: CaptionPes[] = []
  lost = 0
  bytes = 0
  private chunks: Buffer[] = []
  private counter = -1
  private last: Buffer | null = null

  push(payload: Uint8Array, start: boolean, counter: number): void {
    if (counter === this.counter && this.last?.equals(payload)) return // duplicate packet
    if (this.counter >= 0 && counter !== ((this.counter + 1) & 0x0f)) {
      this.lost += 1
      this.chunks = []
    }
    this.counter = counter
    this.last = Buffer.from(payload) // copy: the read buffer is reused
    if (start) {
      this.flush()
      this.chunks = [this.last]
    } else if (this.chunks.length > 0) this.chunks.push(this.last)
    const head = this.chunks[0]
    if (!head || head.length < 9) return
    const length = 6 + head.readUInt16BE(4)
    if (this.chunks.reduce((sum, c) => sum + c.length, 0) < length) return
    const pes = parseCaptionPes(Buffer.concat(this.chunks).subarray(0, length))
    this.chunks = []
    if (!pes) {
      this.lost += 1
      return
    }
    this.bytes += pes.payload.length
    this.captions.push(pes)
  }

  /** A PES still open when the next one starts, or at the end of the file, was cut short. */
  flush(): void {
    if (this.chunks.length > 0) this.lost += 1
    this.chunks = []
  }
}

class CaptionScanner {
  private readonly patReader = new SectionReader()
  private pmtReader = new SectionReader()
  private program = -1
  private pmtPid = -1
  private hasProgram = false
  private readonly streams = new Map<number, CaptionStream>()

  packet(buf: Uint8Array, pos: number): void {
    const b1 = buf[pos + 1] as number
    const pid = ((b1 & 0x1f) << 8) | (buf[pos + 2] as number)
    const stream = this.streams.get(pid)
    if (pid !== 0 && pid !== this.pmtPid && !stream) return
    const b3 = buf[pos + 3] as number
    const offset = b3 & 0x20 ? 5 + (buf[pos + 4] as number) : 4
    // transport_error_indicator, scrambled or malformed.
    if (b1 & 0x80 || b3 & 0xc0 || (b3 & 0x10 && offset >= PACKET_SIZE)) {
      if (stream) stream.lost += 1
      return
    }
    if (!(b3 & 0x10)) return
    const payload = buf.subarray(pos + offset, pos + PACKET_SIZE)
    const start = (b1 & 0x40) !== 0
    if (pid === 0) this.pat(payload, start)
    else if (pid === this.pmtPid) this.pmt(payload, start)
    else if (stream) {
      stream.push(payload, start, b3 & 0x0f)
      if (stream.bytes > MAX_CAPTION_BYTES) throw new Error('caption stream too large')
    }
  }

  finish(): CaptionScan {
    for (const stream of this.streams.values()) stream.flush()
    return {
      streams: [...this.streams].map(([pid, { captions }]) => ({ pid, captions })),
      lost: [...this.streams.values()].reduce((sum, s) => sum + s.lost, 0),
      hasProgram: this.hasProgram
    }
  }

  private pat(payload: Uint8Array, start: boolean): void {
    for (const section of this.patReader.push(payload, start)) {
      const entry = section[0] === 0x00 ? parsePat(section) : null
      if (!entry || (entry.pid === this.pmtPid && entry.program === this.program)) continue
      this.program = entry.program
      this.pmtPid = entry.pid
      this.pmtReader = new SectionReader()
    }
  }

  private pmt(payload: Uint8Array, start: boolean): void {
    for (const section of this.pmtReader.push(payload, start)) {
      if (section[0] !== 0x02 || section.length < 16 || section.readUInt16BE(3) !== this.program) continue
      this.hasProgram = true
      // PIDs dropped by a later PMT (programme boundary) are kept: their captions still count.
      for (const pid of parsePmtCaptionPids(section)) {
        if (!this.streams.has(pid)) this.streams.set(pid, new CaptionStream())
      }
    }
  }
}

/** Caption PES packets of the first program, in stream order. Rejects on I/O errors and abort. */
export async function scanCaptionPes(filePath: string, signal: AbortSignal): Promise<CaptionScan> {
  const scanner = new CaptionScanner()
  const file = await open(filePath, 'r')
  try {
    const buf = Buffer.allocUnsafe(READ_SIZE)
    let held = 0
    let synced = false
    for (;;) {
      signal.throwIfAborted()
      const { bytesRead } = await file.read(buf, held, buf.length - held, null)
      if (bytesRead === 0) break
      const end = held + bytesRead
      let pos = 0
      while (pos + PACKET_SIZE <= end) {
        const next = pos + PACKET_SIZE
        // A lone 0x47 is common in payload data: regain sync only when the next packet agrees.
        if (buf[pos] !== 0x47 || (!synced && next < end && buf[next] !== 0x47)) {
          synced = false
          pos += 1
          continue
        }
        synced = true
        scanner.packet(buf, pos)
        pos = next
      }
      buf.copyWithin(0, pos, end)
      held = end - pos
    }
  } finally {
    await file.close()
  }
  return scanner.finish()
}
