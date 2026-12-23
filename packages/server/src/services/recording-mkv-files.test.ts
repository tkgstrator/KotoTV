// MKV as a completed-recording container: path validation, download MIME and crash-recovery files.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { access, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { env } from '@server/lib/config'
import { thumbnailPathFor } from '@server/lib/ffmpeg-encode'
import {
  buildContentDisposition,
  deriveFinalRecordingPath,
  RECORDING_MEDIA_EXT_RE,
  resolveSafeRecordingPath,
  resolveSafeThumbnailPath
} from '@server/lib/recording-files'
import { recordingContentType } from '@server/routes/recordings-helpers'
import { locateArtifacts, salvageArtifacts, sweepTempFiles } from '@server/services/recording-recovery-files'

const originalDir = env.RECORDINGS_DIR
let dir = ''

const file = async (name: string, content = 'x') => {
  const p = path.join(dir, name)
  await writeFile(p, content)
  return p
}
const exists = (p: string) =>
  access(p).then(
    () => true,
    () => false
  )

beforeAll(async () => {
  dir = await realpath(await mkdtemp(path.join(tmpdir(), 'kototv-mkv-')))
  env.RECORDINGS_DIR = dir
})

afterAll(async () => {
  env.RECORDINGS_DIR = originalDir
  await rm(dir, { recursive: true, force: true })
})

describe('mkv path validation', () => {
  test('accepts ts / mp4 / mkv and nothing else', async () => {
    for (const name of ['a.ts', 'b.mp4', 'c.mkv', 'd.MKV']) {
      const p = await file(name)
      expect(await resolveSafeRecordingPath(p, { allowedExts: RECORDING_MEDIA_EXT_RE })).toBe(p)
    }
    for (const name of ['e.webm', 'f.avi', 'g.mka', 'h.mkv.exe', 'imkv']) {
      const p = await file(name)
      expect(await resolveSafeRecordingPath(p, { allowedExts: RECORDING_MEDIA_EXT_RE })).toBeNull()
    }
  })

  test('derives the final name, thumbnail and download headers', async () => {
    const source = await file('show.mkv')
    const thumb = await file('show_thumb.jpg')
    expect(deriveFinalRecordingPath('/r/show.tmp.mkv')).toBe('/r/show.mkv')
    expect(thumbnailPathFor(source)).toBe(thumb)
    expect(await resolveSafeThumbnailPath(source)).toBe(thumb)
    expect(recordingContentType('mkv')).toBe('video/x-matroska')
    expect(recordingContentType('MKV')).toBe('video/x-matroska')
    expect(recordingContentType('mp4')).toBe('video/mp4')
    expect(recordingContentType('ts')).toBe('video/mp2t')
    expect(buildContentDisposition('show', 'mkv')).toContain('filename="recording.mkv"')
  })
})

describe('mkv crash recovery', () => {
  const scheduleId = 'abcdef12-0000-4000-8000-000000000000'
  const row = (filePath: string | null) => ({
    id: 'r',
    startedAt: new Date(),
    filePath,
    tempFilePath: null
  })

  test('adopts a finished .mkv without realigning it', async () => {
    const final = await file('rec_abcdef12_show.mkv', 'matroska')
    const art = await locateArtifacts(scheduleId, row(null), ['rec_abcdef12_show.mkv'])
    expect(art).toEqual({ finalPath: final, tmpPath: null })
    expect(await salvageArtifacts(art)).toEqual({ path: final, size: 8, adopted: true })
  })

  test('never adopts a .tmp.mkv as the finished recording', async () => {
    const tmp = await file('rec_abcdef12_enc.encode.0a1b2c3d.tmp.mkv')
    const art = await locateArtifacts(scheduleId, row(tmp), [path.basename(tmp)])
    expect(art).toEqual({ finalPath: null, tmpPath: null })
  })

  test('sweeps an empty .tmp.mkv and keeps a non-empty one', async () => {
    const empty = await file('empty.tmp.mkv', '')
    const partial = await file('partial.tmp.mkv', 'data')
    await sweepTempFiles(new Set())
    expect(await exists(empty)).toBe(false)
    expect(await exists(partial)).toBe(true)
  })
})
