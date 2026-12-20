import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  alignTsFileToPacketBoundary,
  checkRecordingDiskSpace,
  DiskWriteError,
  MAX_CONSECUTIVE_RECONNECT_RETRIES,
  type OpenRecordingStream,
  RecordingFileWriter,
  runRecordingStreamLoop,
  type StreamLoopState,
  type WriterFileHandle
} from '@server/services/recording-writer'

let dir = ''
const quietLog = { warn: () => {}, error: () => {} }

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kototv-writer-'))
})
afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

function errno(code: string): Error {
  return Object.assign(new Error(code), { code })
}

/** In-memory FileHandle double recording every positional write. */
function fakeHandle(opts: { failWriteAt?: number; zeroProgress?: boolean; failSync?: boolean; failClose?: boolean }) {
  const data: number[] = []
  let writes = 0
  let closed = false
  const fh = {
    write: async (buf: Uint8Array, offset: number, length: number, position: number) => {
      writes += 1
      if (opts.failWriteAt !== undefined && writes >= opts.failWriteAt) throw errno('ENOSPC')
      if (opts.zeroProgress) return { bytesWritten: 0, buffer: buf }
      // Partial write: only half of the request (at least 1 byte) to exercise the loop.
      const n = Math.max(1, Math.floor(length / 2))
      for (let i = 0; i < n; i += 1) data[position + i] = buf[offset + i] ?? 0
      return { bytesWritten: n, buffer: buf }
    },
    stat: async () => ({ size: data.length }),
    truncate: async (len: number) => {
      data.length = len
    },
    datasync: async () => {
      if (opts.failSync) throw errno('EIO')
    },
    close: async () => {
      closed = true
      if (opts.failClose) throw errno('EBADF')
    }
  }
  return { fh: fh as unknown as WriterFileHandle, data, isClosed: () => closed }
}

describe('DiskWriteError', () => {
  test('classifies ENOSPC / EDQUOT as disk full and others as disk_error', () => {
    expect(new DiskWriteError(errno('ENOSPC')).isDiskFull).toBe(true)
    expect(new DiskWriteError(errno('EDQUOT')).reason).toBe('disk_full')
    const eio = new DiskWriteError(errno('EIO'))
    expect(eio.isDiskFull).toBe(false)
    expect(eio.reason).toBe('disk_error')
    expect(new DiskWriteError({ cause: { code: 'ENOSPC' } }).code).toBe('ENOSPC')
  })
})

describe('RecordingFileWriter', () => {
  test('buffers writes and persists them on close (real file)', async () => {
    const file = path.join(dir, 'buffered.tmp.ts')
    const writer = await RecordingFileWriter.open(file, { append: false })
    await writer.write(new Uint8Array(100).fill(1))
    await writer.write(new Uint8Array(88).fill(2))
    expect((await stat(file)).size).toBe(0)
    await writer.close()
    const bytes = await readFile(file)
    expect(bytes.length).toBe(188)
    expect(bytes[0]).toBe(1)
    expect(bytes[187]).toBe(2)
  })

  test('append mode continues after existing bytes', async () => {
    const file = path.join(dir, 'append.tmp.ts')
    await writeFile(file, new Uint8Array(188).fill(7))
    const writer = await RecordingFileWriter.open(file, { append: true })
    expect(writer.size).toBe(188)
    await writer.write(new Uint8Array(188).fill(8))
    await writer.close()
    expect((await stat(file)).size).toBe(376)
  })

  test('handles partial writes in a loop', async () => {
    const { fh, data } = fakeHandle({})
    const writer = new RecordingFileWriter(fh, 'x', 0)
    await writer.write(new Uint8Array([1, 2, 3, 4, 5]))
    await writer.flush()
    expect(data).toEqual([1, 2, 3, 4, 5])
    expect(writer.size).toBe(5)
  })

  test('poisons on flush error and never replays the prefix on close', async () => {
    const { fh, data, isClosed } = fakeHandle({ failWriteAt: 2 })
    const writer = new RecordingFileWriter(fh, 'x', 0)
    await writer.write(new Uint8Array([1, 2, 3, 4]))
    const err = await writer.flush().catch((e) => e)
    expect(err).toBeInstanceOf(DiskWriteError)
    expect((err as DiskWriteError).isDiskFull).toBe(true)
    expect(writer.poisoned).toBe(true)
    const before = [...data]
    await expect(writer.write(new Uint8Array([9]))).rejects.toBeInstanceOf(DiskWriteError)
    await writer.close()
    expect(data).toEqual(before)
    expect(isClosed()).toBe(true)
  })

  test('rejects zero-progress writes as DiskWriteError(EIO)', async () => {
    const { fh } = fakeHandle({ zeroProgress: true })
    const writer = new RecordingFileWriter(fh, 'x', 0)
    await writer.write(new Uint8Array([1]))
    const err = (await writer.flush().catch((e) => e)) as DiskWriteError
    expect(err).toBeInstanceOf(DiskWriteError)
    expect(err.code).toBe('EIO')
    expect(writer.poisoned).toBe(true)
  })

  test('propagates datasync failure from close and still closes the handle', async () => {
    const { fh, isClosed } = fakeHandle({ failSync: true })
    const writer = new RecordingFileWriter(fh, 'x', 0)
    await writer.write(new Uint8Array([1]))
    await expect(writer.close()).rejects.toBeInstanceOf(DiskWriteError)
    expect(isClosed()).toBe(true)
  })

  test('propagates close failure', async () => {
    const { fh } = fakeHandle({ failClose: true })
    const writer = new RecordingFileWriter(fh, 'x', 0)
    await expect(writer.close()).rejects.toBeInstanceOf(DiskWriteError)
  })

  test('flushAndAlign188 truncates to a packet boundary', async () => {
    const file = path.join(dir, 'align-writer.tmp.ts')
    const writer = await RecordingFileWriter.open(file, { append: false })
    await writer.write(new Uint8Array(188 * 2 + 50))
    expect(await writer.flushAndAlign188()).toBe(376)
    await writer.write(new Uint8Array(188))
    await writer.close()
    expect((await stat(file)).size).toBe(564)
  })
})

describe('file helpers', () => {
  test('alignTsFileToPacketBoundary truncates a misaligned file', async () => {
    const file = path.join(dir, 'align.ts')
    await writeFile(file, new Uint8Array(188 * 3 + 7))
    expect(await alignTsFileToPacketBoundary(file)).toBe(564)
    expect((await stat(file)).size).toBe(564)
    expect(await alignTsFileToPacketBoundary(file)).toBe(564)
  })

  test('checkRecordingDiskSpace reports free bytes, disk_full and disk_error', async () => {
    const ok = await checkRecordingDiskSpace(dir, 0)
    expect(ok.ok).toBe(true)
    const full = await checkRecordingDiskSpace(dir, Number.MAX_SAFE_INTEGER)
    expect(full).toMatchObject({ ok: false, reason: 'disk_full' })
    const missing = await checkRecordingDiskSpace(path.join(dir, 'nope', 'deeper'), 1)
    expect(missing).toMatchObject({ ok: false, reason: 'disk_error' })
  })
})

// ---------------------------------------------------------------------------
// Reconnect loop
// ---------------------------------------------------------------------------

function loopState(endInMs: number): StreamLoopState {
  return {
    scheduleId: 's',
    recordingId: 'r',
    channelId: '1',
    abortController: new AbortController(),
    endAtMs: Date.now() + endInMs,
    bytesWritten: 0,
    interruptedReason: null,
    stopMode: 'none'
  }
}

function streamOf(chunks: Uint8Array[], error?: Error): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(c)
      if (error) controller.error(error)
      else controller.close()
    }
  })
}

const fastTuning = { backoffMs: () => 0, eofRetryDelayMs: 0, sustainedResetMs: 30_000 }

describe('runRecordingStreamLoop', () => {
  test('aligns to 188 bytes before every reconnect append', async () => {
    const file = path.join(dir, 'reconnect.tmp.ts')
    const writer = await RecordingFileWriter.open(file, { append: false })
    const state = loopState(60_000)
    const sizesAtOpen: number[] = []
    let calls = 0
    const open: OpenRecordingStream = async () => {
      calls += 1
      sizesAtOpen.push(writer.size)
      if (calls === 3) state.abortController.abort()
      return { stream: streamOf([new Uint8Array(200)], errno('ECONNRESET')), cancel: async () => {} }
    }
    await runRecordingStreamLoop(state, writer, open, quietLog, fastTuning)
    expect(sizesAtOpen.slice(1).every((n) => n % 188 === 0)).toBe(true)
    expect(state.interruptedReason).toBeNull()
  })

  test('flapping short connections hit the consecutive retry cap (stream_failed)', async () => {
    const writer = await RecordingFileWriter.open(path.join(dir, 'flap.tmp.ts'), { append: false })
    const state = loopState(60_000)
    let calls = 0
    const open: OpenRecordingStream = async () => {
      calls += 1
      return { stream: streamOf([new Uint8Array(188)], errno('ECONNRESET')), cancel: async () => {} }
    }
    await runRecordingStreamLoop(state, writer, open, quietLog, fastTuning)
    expect(state.interruptedReason).toBe('stream_failed')
    expect(calls).toBe(MAX_CONSECUTIVE_RECONNECT_RETRIES + 1)
  })

  test('clean early EOF retries then reports stream_ended_early', async () => {
    const writer = await RecordingFileWriter.open(path.join(dir, 'eof.tmp.ts'), { append: false })
    const state = loopState(60_000)
    const open: OpenRecordingStream = async () => ({ stream: streamOf([new Uint8Array(188)]), cancel: async () => {} })
    await runRecordingStreamLoop(state, writer, open, quietLog, fastTuning)
    expect(state.interruptedReason).toBe('stream_ended_early')
  })

  test('DiskWriteError aborts immediately with zero retries even when racing an abort', async () => {
    const state = loopState(60_000)
    const { fh } = fakeHandle({})
    // The end timer fires while the flush is in progress, then the write fails with ENOSPC.
    const racingFh = {
      ...fh,
      write: async () => {
        state.abortController.abort()
        throw errno('ENOSPC')
      }
    } as unknown as WriterFileHandle
    const writer = new RecordingFileWriter(racingFh, 'x', 0)
    let calls = 0
    const open: OpenRecordingStream = async () => {
      calls += 1
      // 300 KiB exceeds the buffer threshold and forces an immediate flush.
      return { stream: streamOf([new Uint8Array(300 * 1024)]), cancel: async () => {} }
    }
    await runRecordingStreamLoop(state, writer, open, quietLog, fastTuning)
    expect(calls).toBe(1)
    expect(state.interruptedReason).toBe('disk_full')
    expect(state.stopMode).toBe('fatal_error')
  })

  test('close failure after a normal run is classified as disk_error', async () => {
    const { fh } = fakeHandle({ failSync: true })
    const writer = new RecordingFileWriter(fh, 'x', 0)
    const state = loopState(60_000)
    const open: OpenRecordingStream = async () => {
      state.abortController.abort()
      return { stream: streamOf([new Uint8Array(188)]), cancel: async () => {} }
    }
    await runRecordingStreamLoop(state, writer, open, quietLog, fastTuning)
    expect(state.interruptedReason).toBe('disk_error')
  })
})

// ---------------------------------------------------------------------------
// Inline TS packet stats (Phase 2)
// ---------------------------------------------------------------------------

/** 188-byte TS packets on PID 0x100 with the given continuity counters (payload differs per packet). */
function packets(ccs: number[]): Uint8Array {
  const out = new Uint8Array(ccs.length * 188)
  ccs.forEach((cc, i) => {
    out.fill(i + 1, i * 188, (i + 1) * 188)
    out.set([0x47, 0x01, 0x00, 0x10 | (cc & 0x0f)], i * 188)
  })
  return out
}

/** Delivers every chunk (pull-based, unlike controller.error() which discards the queue), then fails. */
function chunksThenError(chunks: Uint8Array[], err: Error = errno('ECONNRESET')): ReadableStream<Uint8Array> {
  const queue = [...chunks]
  return new ReadableStream({
    pull(controller) {
      const next = queue.shift()
      if (next) controller.enqueue(next)
      else controller.error(err)
    }
  })
}

/** Connection `n` (1-based) streams `conns[n - 1]` then drops; the loop is aborted once they run out. */
function connections(state: StreamLoopState, conns: Uint8Array[][]): OpenRecordingStream {
  let calls = 0
  return async () => {
    const chunks = conns[calls] ?? []
    calls += 1
    if (calls > conns.length) state.abortController.abort()
    return { stream: chunksThenError(chunks), cancel: async () => {} }
  }
}

describe('inline TS packet stats', () => {
  test('writer scans every written chunk regardless of chunk alignment', async () => {
    const writer = new RecordingFileWriter(fakeHandle({}).fh, 'x', 0)
    const data = packets([0, 1, 5, 6])
    for (const [a, b] of [
      [0, 100],
      [100, 500],
      [500, 752]
    ])
      await writer.write(data.subarray(a, b))
    expect(writer.getPacketStats()).toEqual({ dropCount: 3, errorCount: 0, scrambleCount: 0 })
  })

  test('reconnect: flushAndAlign188 resets sync (truncated partial packet + CC restart not counted)', async () => {
    const writer = await RecordingFileWriter.open(path.join(dir, 'stats-reconnect.tmp.ts'), { append: false })
    const state = loopState(60_000)
    const partial = Buffer.concat([packets([0, 1]), packets([2]).subarray(0, 50)])
    await runRecordingStreamLoop(
      state,
      writer,
      connections(state, [[partial], [packets([7, 8])]]),
      quietLog,
      fastTuning
    )
    expect(writer.size).toBe(188 * 4)
    expect(writer.getPacketStats()).toEqual({ dropCount: 0, errorCount: 0, scrambleCount: 0 })
  })

  test('checkpoint fires only when stats changed and settles before the loop resolves', async () => {
    const writer = await RecordingFileWriter.open(path.join(dir, 'stats-checkpoint.tmp.ts'), { append: false })
    const state = loopState(60_000)
    const conns = [[packets([0, 1]), packets([2, 3]), packets([9]), packets([10])]]
    const seen: number[] = []
    let settled = false
    await runRecordingStreamLoop(state, writer, connections(state, conns), quietLog, {
      ...fastTuning,
      checkpointIntervalMs: 0,
      onStatsCheckpoint: async (stats) => {
        seen.push(stats.dropCount)
        await new Promise((resolve) => setTimeout(resolve, 5))
        settled = true
      }
    })
    // Clean chunks never checkpoint; the CC gap (3 -> 9) triggers exactly one.
    expect(seen).toEqual([5])
    expect(settled).toBe(true)
  })

  test('checkpoint respects the interval', async () => {
    const writer = await RecordingFileWriter.open(path.join(dir, 'stats-interval.tmp.ts'), { append: false })
    const state = loopState(60_000)
    const seen: number[] = []
    const conns = [[packets([0, 5]), packets([9])]]
    await runRecordingStreamLoop(state, writer, connections(state, conns), quietLog, {
      ...fastTuning,
      checkpointIntervalMs: 60_000,
      onStatsCheckpoint: (stats) => {
        seen.push(stats.dropCount)
      }
    })
    expect(seen).toEqual([])
    expect(writer.getPacketStats().dropCount).toBe(7)
  })

  test('a failing checkpoint is logged and never aborts the recording', async () => {
    const writer = await RecordingFileWriter.open(path.join(dir, 'stats-fail.tmp.ts'), { append: false })
    const state = loopState(60_000)
    const warnings: unknown[] = []
    const log = { warn: (o: unknown) => warnings.push(o), error: () => {} }
    await runRecordingStreamLoop(state, writer, connections(state, [[packets([0, 4])]]), log, {
      ...fastTuning,
      checkpointIntervalMs: 0,
      onStatsCheckpoint: () => {
        throw new Error('db down')
      }
    })
    expect(state.interruptedReason).toBeNull()
    expect(writer.getPacketStats().dropCount).toBe(3)
    // One checkpoint failure + one reconnect warning.
    expect(warnings.length).toBe(2)
  })
})
