import { describe, expect, test } from 'bun:test'
import {
  addTsStats,
  clampInt32,
  createStatsCheckpointer,
  INT32_MAX,
  TS_PACKET_SIZE,
  TsPacketScanner
} from '@server/services/ts-packet-scanner'

type PacketOpts = {
  pid?: number
  cc?: number
  afc?: number
  tei?: boolean
  scrambling?: number
  afl?: number
  discontinuity?: boolean
  fill?: number
}

/** Build one 188-byte TS packet. */
function pkt(opts: PacketOpts = {}): Uint8Array {
  const { pid = 0x100, cc = 0, afc = 1, tei = false, scrambling = 0, fill = 0xaa } = opts
  const p = new Uint8Array(TS_PACKET_SIZE).fill(fill)
  p[0] = 0x47
  p[1] = (tei ? 0x80 : 0) | ((pid >> 8) & 0x1f)
  p[2] = pid & 0xff
  p[3] = ((scrambling & 0x03) << 6) | ((afc & 0x03) << 4) | (cc & 0x0f)
  if (afc === 2 || afc === 3) {
    const afl = opts.afl ?? (afc === 2 ? 183 : 7)
    p[4] = afl
    if (afl >= 1) p[5] = opts.discontinuity ? 0x80 : 0x00
  }
  return p
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0))
  let off = 0
  for (const p of parts) {
    out.set(p, off)
    off += p.byteLength
  }
  return out
}

/** Continuous CC sequence on one PID. */
function seq(count: number, opts: PacketOpts = {}, startCc = 0): Uint8Array[] {
  return Array.from({ length: count }, (_, i) => pkt({ ...opts, cc: (startCc + i) & 0x0f, fill: i & 0xff }))
}

function scan(...chunks: Uint8Array[]) {
  const s = new TsPacketScanner()
  for (const c of chunks) s.feed(c)
  return s.getStats()
}

describe('TsPacketScanner continuity', () => {
  test('clean continuous stream (incl. 15 -> 0 wrap) has zero counters', () => {
    expect(scan(concat(...seq(40)))).toEqual({ dropCount: 0, errorCount: 0, scrambleCount: 0 })
  })

  test('counts the number of missing packets on a CC gap', () => {
    const [a, , , , e] = seq(5)
    expect(scan(concat(a as Uint8Array, e as Uint8Array)).dropCount).toBe(3)
  })

  test('gap across the 15 -> 0 wrap', () => {
    expect(scan(concat(pkt({ cc: 14 }), pkt({ cc: 1, fill: 1 }))).dropCount).toBe(2)
  })

  test('tracks PIDs independently', () => {
    const data = concat(pkt({ pid: 0x100, cc: 0 }), pkt({ pid: 0x200, cc: 7 }), pkt({ pid: 0x100, cc: 1, fill: 1 }))
    expect(scan(data)).toEqual({ dropCount: 0, errorCount: 0, scrambleCount: 0 })
  })

  test('one duplicate is permitted; a second duplicate is an error, not a drop', () => {
    const p = pkt({ cc: 3 })
    expect(scan(concat(p, p))).toEqual({ dropCount: 0, errorCount: 0, scrambleCount: 0 })
    expect(scan(concat(p, p, p))).toEqual({ dropCount: 0, errorCount: 1, scrambleCount: 0 })
  })

  test('same CC with a different payload is a 15-packet wrap-around drop', () => {
    expect(scan(concat(pkt({ cc: 3, fill: 1 }), pkt({ cc: 3, fill: 2 }))).dropCount).toBe(15)
  })

  test('duplicate after a continuing packet is accepted again', () => {
    const [a, b] = seq(2)
    expect(scan(concat(a as Uint8Array, a as Uint8Array, b as Uint8Array, b as Uint8Array)).errorCount).toBe(0)
  })

  test('discontinuity_indicator resets continuity', () => {
    const data = concat(pkt({ cc: 2 }), pkt({ cc: 9, afc: 3, discontinuity: true }), pkt({ cc: 10, fill: 3 }))
    expect(scan(data)).toEqual({ dropCount: 0, errorCount: 0, scrambleCount: 0 })
  })

  test('null PID 0x1FFF is ignored entirely', () => {
    const data = concat(pkt({ pid: 0x1fff, cc: 0 }), pkt({ pid: 0x1fff, cc: 9, scrambling: 2 }))
    expect(scan(data)).toEqual({ dropCount: 0, errorCount: 0, scrambleCount: 0 })
  })
})

describe('TsPacketScanner header validation', () => {
  test('TEI packet is an error and never touches CC state', () => {
    const data = concat(pkt({ cc: 0 }), pkt({ cc: 9, tei: true, scrambling: 3 }), pkt({ cc: 1, fill: 1 }))
    expect(scan(data)).toEqual({ dropCount: 0, errorCount: 1, scrambleCount: 0 })
  })

  test('TEI on a null-PID packet still counts as an error (TEI first)', () => {
    expect(scan(pkt({ pid: 0x1fff, tei: true })).errorCount).toBe(1)
  })

  test('AFC = 0 (reserved) is an error', () => {
    expect(scan(pkt({ afc: 0 })).errorCount).toBe(1)
  })

  test('AFC = 2 requires afl === 183', () => {
    expect(scan(pkt({ afc: 2, afl: 183 })).errorCount).toBe(0)
    expect(scan(pkt({ afc: 2, afl: 100 })).errorCount).toBe(1)
  })

  test('AFC = 2 must not change CC (unless discontinuity)', () => {
    expect(scan(concat(pkt({ cc: 4 }), pkt({ cc: 4, afc: 2 }))).errorCount).toBe(0)
    expect(scan(concat(pkt({ cc: 4 }), pkt({ cc: 5, afc: 2 })))).toEqual({
      dropCount: 0,
      errorCount: 1,
      scrambleCount: 0
    })
    expect(scan(concat(pkt({ cc: 4 }), pkt({ cc: 11, afc: 2, discontinuity: true }), pkt({ cc: 0 }))).errorCount).toBe(
      0
    )
  })

  test('AFC = 2 establishes the CC baseline: adaptation-only CC 1 -> 2 is a continuity error', () => {
    expect(scan(concat(pkt({ cc: 1, afc: 2 }), pkt({ cc: 2, afc: 2 })))).toEqual({
      dropCount: 0,
      errorCount: 1,
      scrambleCount: 0
    })
    expect(scan(concat(pkt({ cc: 1, afc: 2 }), pkt({ cc: 1, afc: 2 }))).errorCount).toBe(0)
    // The following payload packet continues from the AFC = 2 baseline (1 -> 2 clean, 1 -> 5 drops 3).
    expect(scan(concat(pkt({ cc: 1, afc: 2 }), pkt({ cc: 2 })))).toEqual({
      dropCount: 0,
      errorCount: 0,
      scrambleCount: 0
    })
    expect(scan(concat(pkt({ cc: 1, afc: 2 }), pkt({ cc: 5 }))).dropCount).toBe(3)
    // A same-CC payload after an AFC = 2-only baseline is unverifiable, never a 15-packet wrap drop.
    expect(scan(concat(pkt({ cc: 1, afc: 2 }), pkt({ cc: 1 })))).toEqual({
      dropCount: 0,
      errorCount: 0,
      scrambleCount: 0
    })
  })

  test('AFC = 3 allows afl 0..182 and rejects 183+', () => {
    expect(scan(pkt({ afc: 3, afl: 0 })).errorCount).toBe(0)
    expect(scan(pkt({ afc: 3, afl: 182 })).errorCount).toBe(0)
    expect(scan(pkt({ afc: 3, afl: 183 })).errorCount).toBe(1)
  })

  test('scrambling counted only on payload-bearing packets', () => {
    const data = concat(pkt({ cc: 0, scrambling: 2 }), pkt({ cc: 1, scrambling: 3, afc: 3, fill: 1 }))
    expect(scan(data).scrambleCount).toBe(2)
    expect(scan(concat(pkt({ cc: 0 }), pkt({ cc: 0, afc: 2, scrambling: 2 }))).scrambleCount).toBe(0)
  })
})

describe('TsPacketScanner chunking & sync', () => {
  const stream = concat(...seq(12), pkt({ cc: 15, fill: 9 }), pkt({ cc: 0, scrambling: 2, fill: 8 }), pkt({ afc: 0 }))
  const expected = scan(stream)

  test('identical results for every split size 1..187 and odd chunkings', () => {
    expect(expected).toEqual({ dropCount: 3, errorCount: 1, scrambleCount: 1 })
    for (let size = 1; size < TS_PACKET_SIZE; size += 1) {
      const s = new TsPacketScanner()
      for (let off = 0; off < stream.byteLength; off += size) s.feed(stream.subarray(off, off + size))
      expect(s.getStats()).toEqual(expected)
    }
    const s = new TsPacketScanner()
    s.feed(stream.subarray(0, 1))
    s.feed(stream.subarray(1, 377))
    s.feed(stream.subarray(377, 378))
    s.feed(stream.subarray(378))
    expect(s.getStats()).toEqual(expected)
  })

  test('sync loss counts one error and requires 3 sync bytes to relock', () => {
    const garbage = new Uint8Array(50).fill(0x47) // sync-byte-rich garbage must not relock
    garbage[0] = 0 // (a leading 0x47 would legitimately parse as one more malformed packet)
    const data = concat(...seq(3), garbage, ...seq(4, { pid: 0x101 }))
    expect(scan(data)).toEqual({ dropCount: 0, errorCount: 1, scrambleCount: 0 })
  })

  test('resync resets per-PID state (no bogus drop across the gap)', () => {
    const data = concat(...seq(3), new Uint8Array(17), ...seq(5, {}, 9))
    expect(scan(data)).toEqual({ dropCount: 0, errorCount: 1, scrambleCount: 0 })
  })

  test('resync works for every split size and with a 3-packet window spanning chunks', () => {
    const data = concat(...seq(3), new Uint8Array(17).fill(1), ...seq(6, {}, 9), pkt({ cc: 2, fill: 77 }))
    const whole = scan(data)
    expect(whole).toEqual({ dropCount: 3, errorCount: 1, scrambleCount: 0 })
    for (const size of [1, 7, 100, 187, 188, 189, 376, 377]) {
      const s = new TsPacketScanner()
      for (let off = 0; off < data.byteLength; off += size) s.feed(data.subarray(off, off + size))
      expect(s.getStats()).toEqual(whole)
    }
  })

  test('never relocks on fewer than 3 consecutive packets', () => {
    const data = concat(pkt(), new Uint8Array(5), pkt({ cc: 1 }), pkt({ cc: 2 }), new Uint8Array(5))
    // Only one error for the initial loss; the 2-packet island never relocks (no further counting).
    expect(scan(data)).toEqual({ dropCount: 0, errorCount: 1, scrambleCount: 0 })
  })

  test('resetSync discards partial packets and CC state but keeps counters', () => {
    const s = new TsPacketScanner()
    s.feed(concat(pkt({ cc: 0 }), pkt({ cc: 5, fill: 1 })))
    expect(s.getStats().dropCount).toBe(4)
    s.feed(pkt({ cc: 6, fill: 2 }).subarray(0, 100))
    s.resetSync()
    s.feed(pkt({ cc: 12, fill: 3 }))
    expect(s.getStats()).toEqual({ dropCount: 4, errorCount: 0, scrambleCount: 0 })
  })
})

describe('INT32 clamping & helpers', () => {
  test('clampInt32 / addTsStats clamp to INT32_MAX and floor at zero', () => {
    expect(clampInt32(INT32_MAX + 10)).toBe(INT32_MAX)
    expect(clampInt32(-5)).toBe(0)
    expect(clampInt32(Number.NaN)).toBe(0)
    const big = { dropCount: INT32_MAX - 1, errorCount: 5, scrambleCount: INT32_MAX }
    expect(addTsStats(big, { dropCount: 10, errorCount: 1, scrambleCount: 1 })).toEqual({
      dropCount: INT32_MAX,
      errorCount: 6,
      scrambleCount: INT32_MAX
    })
  })

  test('scanner counters saturate at INT32_MAX', () => {
    const s = new TsPacketScanner()
    const internals = s as unknown as { dropCount: number; errorCount: number; scrambleCount: number }
    internals.dropCount = INT32_MAX - 2
    internals.errorCount = INT32_MAX
    internals.scrambleCount = INT32_MAX
    s.feed(concat(pkt({ cc: 0, scrambling: 1 }), pkt({ cc: 8, scrambling: 1, fill: 1 }), pkt({ afc: 0 })))
    expect(s.getStats()).toEqual({ dropCount: INT32_MAX, errorCount: INT32_MAX, scrambleCount: INT32_MAX })
  })

  test('checkpointer throttles, skips unchanged stats and settles in-flight calls', async () => {
    let stats = { dropCount: 0, errorCount: 0, scrambleCount: 0 }
    const seen: number[] = []
    let release: () => void = () => {}
    const cp = createStatsCheckpointer(
      () => stats,
      (s) =>
        new Promise<void>((resolve) => {
          seen.push(s.dropCount)
          release = resolve
        }),
      0,
      () => {}
    )
    cp.maybe() // unchanged (all zero) -> skipped
    stats = { ...stats, dropCount: 1 }
    cp.maybe()
    stats = { ...stats, dropCount: 2 }
    cp.maybe() // in flight -> skipped
    expect(seen).toEqual([1])
    const settled = cp.settle()
    release()
    await settled
    cp.maybe()
    expect(seen).toEqual([1, 2])
    release()
    await cp.settle()
  })

  test('a failed checkpoint is retried on the next tick even when the counters did not change', async () => {
    const stats = { dropCount: 3, errorCount: 0, scrambleCount: 0 }
    const seen: number[] = []
    const errors: unknown[] = []
    let fail = true
    const cp = createStatsCheckpointer(
      () => stats,
      async (s) => {
        seen.push(s.dropCount)
        if (fail) throw new Error('db down')
      },
      0,
      (err) => errors.push(err)
    )
    cp.maybe()
    await cp.settle()
    expect(errors).toHaveLength(1)
    fail = false
    cp.maybe() // unchanged stats, but the previous persist failed -> retried
    await cp.settle()
    expect(seen).toEqual([3, 3])
    cp.maybe() // now persisted -> skipped
    await cp.settle()
    expect(seen).toEqual([3, 3])
  })

  test('a synchronously throwing checkpoint is also retried', () => {
    let calls = 0
    const cp = createStatsCheckpointer(
      () => ({ dropCount: 1, errorCount: 0, scrambleCount: 0 }),
      () => {
        calls++
        throw new Error('sync failure')
      },
      0,
      () => {}
    )
    cp.maybe()
    cp.maybe()
    expect(calls).toBe(2)
  })
})
