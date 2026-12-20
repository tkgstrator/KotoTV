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
