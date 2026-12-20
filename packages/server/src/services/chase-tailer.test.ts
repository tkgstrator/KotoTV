import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { appendFile, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { CHASE_CHUNK_BYTES, openChaseTsStream, TS_PACKET_BYTES } from '@server/services/chase-tailer'
import { emitRecordingEvent } from '@server/services/recording-events'

const REC = '11111111-1111-4111-8111-111111111111'
let root: string
let n = 0

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'kototv-chase-'))
})

afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

/** `count` TS packets whose bytes encode their packet number (to check order / alignment). */
function packets(count: number, start = 0): Uint8Array {
  const out = new Uint8Array(count * TS_PACKET_BYTES)
  for (let i = 0; i < count; i++) {
    out[i * TS_PACKET_BYTES] = 0x47
    out.fill((start + i) & 0xff, i * TS_PACKET_BYTES + 1, (i + 1) * TS_PACKET_BYTES)
  }
  return out
}

async function newTmp(initial: Uint8Array = new Uint8Array(0)): Promise<string> {
  const p = path.join(root, `rec-${n++}.tmp.ts`)
  await writeFile(p, initial)
  return p
}

/** Drain a stream in the background, collecting chunks. */
function collect(stream: ReadableStream<Uint8Array>) {
  const chunks: Uint8Array[] = []
  const reader = stream.getReader()
  const done = (async () => {
    for (;;) {
      const { value, done: end } = await reader.read()
      if (end) return
      if (value) chunks.push(value)
    }
  })()
  const total = () => chunks.reduce((s, c) => s + c.byteLength, 0)
  return { chunks, done, total, reader }
}

/** Poll until `cond()` holds (2s cap) so assertions never depend on fixed sleeps under load. */
async function waitUntil(cond: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!cond() && Date.now() < deadline) await Bun.sleep(2)
}

const active = (state: { on: boolean }) => async () => state.on

describe('chase tailer', () => {
  test('opening a missing tmp file throws ENOENT before streaming', async () => {
    await expect(
      openChaseTsStream({ recordingId: REC, tmpPath: path.join(root, 'nope.tmp.ts') })
    ).rejects.toMatchObject({ code: 'ENOENT' })
  })

  test('follows appends and only ever emits whole 188-byte packets', async () => {
    const tmp = await newTmp(packets(3))
    const state = { on: true }
    const t = await openChaseTsStream({ recordingId: REC, tmpPath: tmp, pollMs: 5, isRecordingActive: active(state) })
    const c = collect(t.stream)
    await waitUntil(() => c.total() === 3 * TS_PACKET_BYTES)
    expect(c.total()).toBe(3 * TS_PACKET_BYTES)
    // Append 2 packets + a partial third (100 bytes): the partial packet must not be delivered.
    const more = packets(3, 3)
    await appendFile(tmp, more.subarray(0, 2 * TS_PACKET_BYTES + 100))
    await waitUntil(() => c.total() === 5 * TS_PACKET_BYTES)
    await Bun.sleep(20)
    expect(c.total()).toBe(5 * TS_PACKET_BYTES)
    for (const chunk of c.chunks) expect(chunk.byteLength % TS_PACKET_BYTES).toBe(0)
    // Completing the partial packet releases it from the same offset.
    await appendFile(tmp, more.subarray(2 * TS_PACKET_BYTES + 100))
    await waitUntil(() => c.total() === 6 * TS_PACKET_BYTES)
    expect(c.total()).toBe(6 * TS_PACKET_BYTES)
    expect(t.bytesDelivered()).toBe(6 * TS_PACKET_BYTES)
    await t.cancel()
    await c.done
    expect(t.endedNaturally()).toBe(false)
  })

  test('short reads (< 188 bytes) never advance the offset', async () => {
    const tmp = await newTmp(packets(1).subarray(0, 50))
    const state = { on: true }
    const t = await openChaseTsStream({ recordingId: REC, tmpPath: tmp, pollMs: 5, isRecordingActive: active(state) })
    const c = collect(t.stream)
    await Bun.sleep(30) // must stay at 0: a partial packet is never delivered
    expect(c.total()).toBe(0)
    await appendFile(tmp, packets(1).subarray(50))
    await waitUntil(() => c.total() === TS_PACKET_BYTES)
    expect(c.total()).toBe(TS_PACKET_BYTES)
    expect(c.chunks[0]?.[0]).toBe(0x47)
    await t.cancel()
    await c.done
  })

  test('large files are delivered in bounded chunks', async () => {
    const count = Math.ceil((CHASE_CHUNK_BYTES * 2.5) / TS_PACKET_BYTES)
    const tmp = await newTmp(packets(count))
    const t = await openChaseTsStream({
      recordingId: REC,
      tmpPath: tmp,
      pollMs: 5,
      isRecordingActive: async () => true
    })
    const c = collect(t.stream)
    await waitUntil(() => c.total() === count * TS_PACKET_BYTES)
    expect(c.total()).toBe(count * TS_PACKET_BYTES)
    for (const chunk of c.chunks) expect(chunk.byteLength).toBeLessThanOrEqual(CHASE_CHUNK_BYTES)
    await t.cancel()
    await c.done
  })

  test('never stall-closes while the recording is active', async () => {
    const tmp = await newTmp(packets(1))
    const t = await openChaseTsStream({
      recordingId: REC,
      tmpPath: tmp,
      pollMs: 5,
      livenessIntervalMs: 1,
      isRecordingActive: async () => true
    })
    const c = collect(t.stream)
    let finished = false
    c.done.then(() => {
      finished = true
    })
    await Bun.sleep(120) // many liveness checks with zero growth
    expect(finished).toBe(false)
    await appendFile(tmp, packets(1, 1))
    await waitUntil(() => c.total() === 2 * TS_PACKET_BYTES)
    expect(c.total()).toBe(2 * TS_PACKET_BYTES)
    await t.cancel()
    await c.done
  })

  test('terminal event + rename: drains bytes written before rename, then ends naturally', async () => {
    const tmp = await newTmp(packets(2))
    const t = await openChaseTsStream({
      recordingId: REC,
      tmpPath: tmp,
      pollMs: 1_000, // long sleep: the terminal event must wake it
      isRecordingActive: async () => true
    })
    const c = collect(t.stream)
    await Bun.sleep(20)
    // Final bytes land, the file is renamed (inode kept open), then the status flips.
    await appendFile(tmp, packets(4, 2))
    await rename(tmp, tmp.replace(/\.tmp\.ts$/, '.ts'))
    emitRecordingEvent({ type: 'status-changed', recordingId: REC, status: 'completed' })
    await c.done
    expect(c.total()).toBe(6 * TS_PACKET_BYTES)
    expect(t.endedNaturally()).toBe(true)
  })

  test('throttled DB liveness check ends the stream when the recording is no longer active', async () => {
    const tmp = await newTmp(packets(2))
    const state = { on: true }
    const t = await openChaseTsStream({
      recordingId: REC,
      tmpPath: tmp,
      pollMs: 5,
      livenessIntervalMs: 10,
      isRecordingActive: active(state)
    })
    const c = collect(t.stream)
    await Bun.sleep(20)
    await appendFile(tmp, packets(1, 2))
    state.on = false
    await c.done
    expect(c.total()).toBe(3 * TS_PACKET_BYTES)
    expect(t.endedNaturally()).toBe(true)
  })

  test('events for other recordings are ignored', async () => {
    const tmp = await newTmp(packets(1))
    const t = await openChaseTsStream({
      recordingId: REC,
      tmpPath: tmp,
      pollMs: 5,
      isRecordingActive: async () => true
    })
    const c = collect(t.stream)
    emitRecordingEvent({
      type: 'status-changed',
      recordingId: '22222222-2222-4222-8222-222222222222',
      status: 'completed'
    })
    await Bun.sleep(30)
    expect(t.endedNaturally()).toBe(false)
    await t.cancel()
    await c.done
  })

  test('abort via signal ends the stream without endedNaturally', async () => {
    const tmp = await newTmp(packets(1))
    const ac = new AbortController()
    const t = await openChaseTsStream({
      recordingId: REC,
      tmpPath: tmp,
      pollMs: 1_000,
      signal: ac.signal,
      isRecordingActive: async () => true
    })
    const c = collect(t.stream)
    await Bun.sleep(10)
    ac.abort()
    await c.done
    expect(t.endedNaturally()).toBe(false)
    await t.cancel() // idempotent after close
  })

  test('cancel awaits the in-flight read before closing the handle (no EBADF) and is idempotent', async () => {
    const tmp = await newTmp(packets(50))
    const t = await openChaseTsStream({
      recordingId: REC,
      tmpPath: tmp,
      pollMs: 1,
      isRecordingActive: async () => true
    })
    const reader = t.stream.getReader()
    const read = reader.read() // starts a pull -> fh.read in flight
    const [a, b] = await Promise.all([t.cancel(), t.cancel(), reader.cancel()])
    expect(a).toBeUndefined()
    expect(b).toBeUndefined()
    const first = await read
    expect(first.done || (first.value?.byteLength ?? 0) % TS_PACKET_BYTES === 0).toBe(true)
    expect(t.endedNaturally()).toBe(false)
  })

  test('recording-deleted is terminal', async () => {
    const tmp = await newTmp(packets(1))
    const t = await openChaseTsStream({
      recordingId: REC,
      tmpPath: tmp,
      pollMs: 1_000,
      isRecordingActive: async () => true
    })
    const c = collect(t.stream)
    await Bun.sleep(10)
    emitRecordingEvent({ type: 'recording-deleted', recordingId: REC })
    await c.done
    expect(t.endedNaturally()).toBe(true)
  })
})
