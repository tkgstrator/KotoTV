// Inline, zero-copy MPEG-TS packet diagnostics (ITU-T H.222.0 §§2.4.3.2–2.4.3.5) fed with every chunk
// the recording writer receives. Counts continuity drops, transport/continuity errors and scrambled
// payload packets without ever buffering more than 3 packets (resync window) of data.
//
// Validation order per packet (spec-mandated; each step short-circuits):
//   1. transport_error_indicator (TEI) set   -> errorCount (PID / CC are untrustworthy)
//   2. PID 0x1FFF (null packets)              -> ignored (CC undefined for null packets)
//   3. adaptation_field_control = 0 (reserved) -> errorCount
//   4. AFC = 2 requires adaptation_field_length === 183, AFC = 3 requires <= 182 -> else errorCount
//   5. AFC = 2 (no payload): CC must not change (unless discontinuity_indicator) -> else errorCount; the
//      first AFC = 2 packet on a PID establishes the CC baseline (duplicate eligibility stays payload-only)
//   6. payload-bearing (AFC = 1 | 3): transport_scrambling_control != 0 -> scrambleCount; then the
//      continuity check with a payload-verified (FNV-1a + length) single duplicate allowance.
// Sync loss (byte at a packet boundary != 0x47) counts one error, resets per-PID state and is only
// left once three consecutive sync bytes (offsets 0, 188, 376) confirm the packet grid again.

import type { TsPacketStats } from '@server/services/recording-types'

export const TS_PACKET_SIZE = 188
export const INT32_MAX = 2_147_483_647
const SYNC_BYTE = 0x47
const NULL_PID = 0x1fff
const PID_COUNT = 8192
/** Lookahead needed to confirm sync: packets at pos, pos + 188 and pos + 376. */
const RESYNC_SPAN = 2 * TS_PACKET_SIZE
const RESYNC_BUF_CAP = 3 * TS_PACKET_SIZE
const FNV_OFFSET = 0x811c9dc5
const FNV_PRIME = 0x01000193

export const ZERO_TS_STATS: Readonly<TsPacketStats> = Object.freeze({ dropCount: 0, errorCount: 0, scrambleCount: 0 })

/** Clamp to a non-negative PostgreSQL INTEGER. */
export function clampInt32(n: number): number {
  if (!Number.isFinite(n) || n <= 0) return 0
  return n >= INT32_MAX ? INT32_MAX : Math.floor(n)
}

/** `base + delta`, each counter clamped to INT32_MAX (DB column type). */
export function addTsStats(base: TsPacketStats, delta: TsPacketStats): TsPacketStats {
  return {
    dropCount: clampInt32(base.dropCount + delta.dropCount),
    errorCount: clampInt32(base.errorCount + delta.errorCount),
    scrambleCount: clampInt32(base.scrambleCount + delta.scrambleCount)
  }
}

export function sameTsStats(a: TsPacketStats, b: TsPacketStats): boolean {
  return a.dropCount === b.dropCount && a.errorCount === b.errorCount && a.scrambleCount === b.scrambleCount
}

function fnv1a(buf: Uint8Array, start: number, end: number): number {
  let h = FNV_OFFSET
  for (let i = start; i < end; i += 1) h = Math.imul(h ^ (buf[i] as number), FNV_PRIME)
  return h >>> 0
}

export class TsPacketScanner {
  private synced = true
  private readonly carry = new Uint8Array(RESYNC_BUF_CAP)
  private carryLen = 0
  private readonly lastCc = new Int8Array(PID_COUNT).fill(-1)
  private readonly dupCount = new Uint8Array(PID_COUNT)
  /** 1 once a payload packet on the PID has been seen (only payload packets may be verified duplicates). */
  private readonly hasLastPayload = new Uint8Array(PID_COUNT)
  private readonly lastPayloadHash = new Uint32Array(PID_COUNT)
  private readonly lastPayloadLen = new Uint8Array(PID_COUNT)
  private dropCount = 0
  private errorCount = 0
  private scrambleCount = 0

  /** Inspect `chunk` (any length / alignment). Never retains a reference to `chunk`. */
  feed(chunk: Uint8Array): void {
    const len = chunk.byteLength
    let off = 0
    while (off < len) {
      off = this.synced ? this.feedSynced(chunk, off) : this.feedUnsynced(chunk, off)
    }
  }

  /** Forget partial packets and per-PID continuity state (file truncated to a packet boundary). */
  resetSync(): void {
    this.carryLen = 0
    this.synced = true
    this.resetPidState()
  }

  getStats(): TsPacketStats {
    return { dropCount: this.dropCount, errorCount: this.errorCount, scrambleCount: this.scrambleCount }
  }

  private resetPidState(): void {
    this.lastCc.fill(-1)
    this.dupCount.fill(0)
    this.hasLastPayload.fill(0)
    this.lastPayloadHash.fill(0)
    this.lastPayloadLen.fill(0)
  }

  private incError(): void {
    if (this.errorCount < INT32_MAX) this.errorCount += 1
  }

  private addDrops(n: number): void {
    this.dropCount = Math.min(INT32_MAX, this.dropCount + n)
  }

  private enterSyncLoss(): void {
    this.incError()
    this.synced = false
    this.resetPidState()
  }

  private appendCarry(src: Uint8Array, start: number, end: number): void {
    this.carry.set(src.subarray(start, end), this.carryLen)
    this.carryLen += end - start
  }

  /** Returns the next read offset into `chunk`. */
  private feedSynced(chunk: Uint8Array, start: number): number {
    const len = chunk.byteLength
    let off = start
    if (this.carryLen > 0) {
      // Whole packets confirmed by a resync may already sit in the carry (up to 2).
      let c = 0
      while (this.carryLen - c >= TS_PACKET_SIZE) {
        if (this.carry[c] !== SYNC_BYTE) return this.loseSyncInCarry(c, off)
        this.inspectPacket(this.carry, c)
        c += TS_PACKET_SIZE
      }
      if (c > 0) {
        this.carry.copyWithin(0, c, this.carryLen)
        this.carryLen -= c
      }
      if (this.carryLen > 0) {
        if (this.carry[0] !== SYNC_BYTE) return this.loseSyncInCarry(0, off)
        const need = TS_PACKET_SIZE - this.carryLen
        if (len - off < need) {
          this.appendCarry(chunk, off, len)
          return len
        }
        this.appendCarry(chunk, off, off + need)
        off += need
        this.inspectPacket(this.carry, 0)
        this.carryLen = 0
      }
    }
    while (off + TS_PACKET_SIZE <= len && chunk[off] === SYNC_BYTE) {
      this.inspectPacket(chunk, off)
      off += TS_PACKET_SIZE
    }
    if (off >= len) return len
    if (chunk[off] !== SYNC_BYTE) {
      this.enterSyncLoss()
      return off
    }
    this.appendCarry(chunk, off, len)
    return len
  }

  /** Sync byte missing at carry offset `c`: drop the bytes before it and resync from there. */
  private loseSyncInCarry(c: number, off: number): number {
    if (c > 0) {
      this.carry.copyWithin(0, c, this.carryLen)
      this.carryLen -= c
    }
    this.enterSyncLoss()
    return off
  }

  /** Search for 3 consecutive sync bytes across `carry` + `chunk[start..]`. Returns the next offset. */
  private feedUnsynced(chunk: Uint8Array, start: number): number {
    const len = chunk.byteLength
    const carryLen = this.carryLen
    if (carryLen > 0) {
      // Boundary region: candidate positions inside the carry need at most RESYNC_SPAN bytes of chunk.
      const headLen = Math.min(len - start, RESYNC_SPAN)
      const view = new Uint8Array(carryLen + headLen)
      view.set(this.carry.subarray(0, carryLen), 0)
      view.set(chunk.subarray(start, start + headLen), carryLen)
      for (let pos = 0; pos < carryLen && pos + RESYNC_SPAN < view.length; pos += 1) {
        if (isSyncTriple(view, pos)) {
          this.carry.copyWithin(0, pos, carryLen)
          this.carryLen = carryLen - pos
          this.synced = true
          return start
        }
      }
    }
    for (let pos = start; pos + RESYNC_SPAN < len; pos += 1) {
      if (isSyncTriple(chunk, pos)) {
        this.carryLen = 0
        this.synced = true
        return pos
      }
    }
    // Not found: keep only the trailing bytes whose sync triple could not be checked yet.
    const total = carryLen + (len - start)
    const keep = Math.min(RESYNC_SPAN, total)
    const fromChunk = Math.min(keep, len - start)
    const fromCarry = keep - fromChunk
    if (fromCarry > 0) this.carry.copyWithin(0, carryLen - fromCarry, carryLen)
    this.carry.set(chunk.subarray(len - fromChunk, len), fromCarry)
    this.carryLen = keep
    return len
  }

  private inspectPacket(buf: Uint8Array, off: number): void {
    const b1 = buf[off + 1] as number
    const b2 = buf[off + 2] as number
    const b3 = buf[off + 3] as number
    if ((b1 & 0x80) !== 0) {
      this.incError()
      return
    }
    const pid = ((b1 & 0x1f) << 8) | b2
    if (pid === NULL_PID) return
    const afc = (b3 >>> 4) & 0x03
    const cc = b3 & 0x0f
    if (afc === 0) {
      this.incError()
      return
    }
    let afl = 0
    let discontinuity = false
    if (afc >= 2) {
      afl = buf[off + 4] as number
      if ((afc === 2 && afl !== 183) || (afc === 3 && afl > 182)) {
        this.incError()
        return
      }
      discontinuity = afl >= 1 && ((buf[off + 5] as number) & 0x80) !== 0
    }
    if (afc === 2) {
      if (discontinuity) {
        this.dupCount[pid] = 0
        this.hasLastPayload[pid] = 0
      } else if (this.lastCc[pid] !== -1 && cc !== this.lastCc[pid]) {
        this.incError()
      }
      // Establish (or re-anchor) the CC baseline from adaptation-only packets too: AFC = 2 never increments.
      this.lastCc[pid] = cc
      return
    }
    if ((b3 & 0xc0) !== 0 && this.scrambleCount < INT32_MAX) this.scrambleCount += 1
    this.checkContinuity(buf, off, pid, cc, afc === 1 ? off + 4 : off + 5 + afl, discontinuity)
  }

  private checkContinuity(
    buf: Uint8Array,
    off: number,
    pid: number,
    cc: number,
    payloadStart: number,
    discontinuity: boolean
  ): void {
    const end = off + TS_PACKET_SIZE
    const payloadLen = end - payloadStart
    const hash = fnv1a(buf, payloadStart, end)
    const prev = this.lastCc[pid] as number
    if (prev !== -1 && !discontinuity) {
      if (cc === prev) {
        // A baseline from an AFC = 2 packet only is unverifiable (its payload packet was never seen).
        if (this.hasLastPayload[pid] === 1) {
          const samePayload = payloadLen === this.lastPayloadLen[pid] && hash === this.lastPayloadHash[pid]
          if (samePayload) {
            // §2.4.3.3: exactly one duplicate packet is permitted; more is a continuity error.
            if (this.dupCount[pid] === 0) this.dupCount[pid] = 1
            else this.incError()
            return
          }
          // Same CC with different data: the counter wrapped after 15 lost packets.
          this.addDrops(15)
        }
      } else {
        const expected = (prev + 1) & 0x0f
        if (cc !== expected) this.addDrops((cc - expected) & 0x0f)
      }
    }
    this.rememberPayload(pid, cc, hash, payloadLen)
  }

  private rememberPayload(pid: number, cc: number, hash: number, payloadLen: number): void {
    this.lastCc[pid] = cc
    this.dupCount[pid] = 0
    this.hasLastPayload[pid] = 1
    this.lastPayloadHash[pid] = hash
    this.lastPayloadLen[pid] = payloadLen
  }
}

function isSyncTriple(buf: Uint8Array, pos: number): boolean {
  return buf[pos] === SYNC_BYTE && buf[pos + TS_PACKET_SIZE] === SYNC_BYTE && buf[pos + RESYNC_SPAN] === SYNC_BYTE
}

export type StatsCheckpointer = { maybe: () => void; settle: () => Promise<void> }

/**
 * Throttled, single-flight checkpoint driver: `maybe()` invokes `cb` with `getStats()` at most every
 * `intervalMs` and only when the stats changed since the last SUCCESSFUL checkpoint (a failed one is
 * retried on the next tick even if the counters did not move); `settle()` awaits the in-flight call.
 */
export function createStatsCheckpointer(
  getStats: () => TsPacketStats,
  cb: ((stats: TsPacketStats) => Promise<void> | void) | undefined,
  intervalMs: number,
  onError: (err: unknown) => void
): StatsCheckpointer {
  let last: TsPacketStats = ZERO_TS_STATS
  let lastAt = Date.now()
  let inFlight: Promise<void> | null = null
  return {
    maybe: () => {
      if (!cb || inFlight || Date.now() - lastAt < intervalMs) return
      lastAt = Date.now()
      const stats = getStats()
      if (sameTsStats(stats, last)) return
      let pending: Promise<void> | void
      try {
        pending = cb(stats)
      } catch (err) {
        onError(err)
        return
      }
      inFlight = Promise.resolve(pending)
        .then(() => {
          last = stats
        }, onError)
        .finally(() => {
          inFlight = null
        })
    },
    settle: async () => {
      if (inFlight) await inFlight
    }
  }
}
