import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { env } from '@server/lib/config'
import type { RecordingEvent } from '@server/schemas/recording.dto'
import {
  _resetThumbnailServiceForTests,
  _setThumbnailDepsForTests,
  _thumbnailServiceStateForTests,
  cancelRecordingThumbnail,
  ensureRecordingThumbnail,
  type ThumbnailProcess,
  type ThumbnailRecordingInput
} from '@server/services/recording-thumbnail'

const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9])
const originalRecordingsDir = env.RECORDINGS_DIR
let recDir = ''
let updates: string[] = []
let events: RecordingEvent[] = []

/** Fake ffmpeg: writes a JPEG to the output path (last arg) after `delayMs`; kill() exits 143. */
function fakeSpawn(delayMs: number) {
  const calls: string[][] = []
  const spawn = (cmd: string[]): ThumbnailProcess => {
    const args = cmd.slice(1)
    calls.push(args)
    let settle: (code: number) => void = () => {}
    const exited = new Promise<number>((resolve) => {
      settle = resolve
    })
    const timer = setTimeout(async () => {
      await writeFile(args.at(-1) as string, JPEG_BYTES)
      settle(0)
    }, delayMs)
    return {
      exited,
      stderr: null,
      kill: () => {
        clearTimeout(timer)
        settle(143)
      }
    }
  }
  return { spawn, calls }
}

function deps(spawn: (cmd: string[]) => ThumbnailProcess) {
  return {
    spawn,
    updateThumbnailUrl: async (id: string) => {
      updates.push(id)
      return 1
    },
    emit: (event: RecordingEvent) => {
      events.push(event)
    }
  }
}

async function source(name: string): Promise<ThumbnailRecordingInput> {
  const filePath = path.join(recDir, name)
  await writeFile(filePath, new Uint8Array([0x47, 1, 2, 3]))
  return { id: randomUUID(), filePath, durationSec: 30, status: 'completed', thumbnailUrl: null }
}

beforeAll(async () => {
  recDir = await realpath(await mkdtemp(path.join(tmpdir(), 'kototv-thumb-cancel-')))
  env.RECORDINGS_DIR = recDir
})
afterAll(async () => {
  env.RECORDINGS_DIR = originalRecordingsDir
  _resetThumbnailServiceForTests()
  await rm(recDir, { recursive: true, force: true })
})
beforeEach(async () => {
  _resetThumbnailServiceForTests()
  for (const name of await readdir(recDir)) await rm(path.join(recDir, name), { force: true })
  updates = []
  events = []
})
afterEach(() => {
  _resetThumbnailServiceForTests()
})

describe('cancelRecordingThumbnail', () => {
  test('aborts in-flight FFmpeg and leaves no _thumb.jpg or .tmp.jpg', async () => {
    const target = await source('cancel-me.ts')
    const { spawn, calls } = fakeSpawn(5_000)
    _setThumbnailDepsForTests(deps(spawn))

    const job = ensureRecordingThumbnail(target)
    while (calls.length === 0) await Bun.sleep(5)
    await cancelRecordingThumbnail(target.id)

    expect(await job).toBeNull()
    expect(calls).toHaveLength(1)
    expect(updates).toHaveLength(0)
    expect(events).toHaveLength(0)
    expect((await readdir(recDir)).filter((n) => n.endsWith('.jpg'))).toEqual([])
    // A cancellation is not an extraction failure: no cooldown entry.
    expect(_thumbnailServiceStateForTests().cooldownIds).toEqual([])
  })

  test('refuses new jobs for a cancelled recording but not for others', async () => {
    const cancelled = await source('gone.ts')
    const other = await source('other.ts')
    const { spawn, calls } = fakeSpawn(0)
    _setThumbnailDepsForTests(deps(spawn))

    await cancelRecordingThumbnail(cancelled.id)
    expect(await ensureRecordingThumbnail(cancelled)).toBeNull()
    expect(await ensureRecordingThumbnail(other)).toEndWith('other_thumb.jpg')
    expect(calls).toHaveLength(1)
  })

  test('is a no-op for a recording with no job', async () => {
    await cancelRecordingThumbnail(randomUUID())
    expect(_thumbnailServiceStateForTests()).toMatchObject({ running: 0, queued: 0 })
  })
})
