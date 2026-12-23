// MKV encode jobs end to end (DB-backed): real caption extraction, FFmpeg / ffprobe replaced by fakes.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readdir, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  brokenStatementPayload,
  managementPayload,
  spliceCaptions,
  statementPayload
} from '@server/lib/arib-caption.fixture'
import { env } from '@server/lib/config'
import type { ProbeSummary } from '@server/lib/ffmpeg-encode'
import { prisma } from '@server/lib/prisma'
import { _encodeQueueStateForTests, _resetEncodeQueueForTests, startEncodeQueue } from '@server/services/encode-queue'
import { _setEncodeRunnerDepsForTests } from '@server/services/encode-runner'
import { _setAdvisoryLockBypassForTests, acquireRecordingManagerLock } from '@server/services/recording-lock'

const PREFIX = '__test_encmkv__'
const originalDir = env.RECORDINGS_DIR
const savedContainer = process.env.ENCODE_CONTAINER
let dir = ''
let profileId = ''
let ffmpegArgs: string[] = []

const sourceProbe: ProbeSummary = {
  durationSec: 60,
  videoStreams: 1,
  audioStreams: 2,
  startTimeSec: 10,
  audioChannels: [2, 6],
  subtitleCodecs: ['arib_caption']
}

function installFakes(output: Partial<ProbeSummary> = {}) {
  _setEncodeRunnerDepsForTests({
    probe: async (file) =>
      file.includes('.encode.') ? { ...sourceProbe, subtitleCodecs: ['ass'], ...output } : sourceProbe,
    runProcess: async (args) => {
      ffmpegArgs = args
      await Bun.write(args.at(-1) as string, 'encoded-bytes')
      return { exitCode: 0, stderrTail: '' }
    }
  })
}

async function runJob(payloads: readonly Uint8Array[], deleteOriginal = true) {
  const filePath = path.join(dir, `${PREFIX}${randomUUID()}.ts`)
  const captions = payloads.map((payload, i) => ({ pts: (10 + i) * 90_000, payload }))
  await Bun.write(filePath, spliceCaptions(new Uint8Array(), 2, captions))
  const common = { channelId: '1', title: `${PREFIX}rec`, status: 'completed' as const }
  const s = await prisma.recordingSchedule.create({
    data: { ...common, programId: `${PREFIX}${randomUUID()}`, startAt: new Date(), endAt: new Date() }
  })
  const rec = await prisma.recording.create({
    data: { ...common, scheduleId: s.id, startedAt: new Date(), filePath, durationSec: 60 }
  })
  const job = await prisma.encodeJob.create({ data: { recordingId: rec.id, profileId, deleteOriginal } })
  startEncodeQueue()
  const end = Date.now() + 10_000
  for (;;) {
    const row = await prisma.encodeJob.findUniqueOrThrow({ where: { id: job.id } })
    const settled = row.status !== 'pending' && row.status !== 'running'
    if (settled && _encodeQueueStateForTests().running.length === 0) {
      const after = await prisma.recording.findUniqueOrThrow({ where: { id: rec.id } })
      return { filePath, job: row, rec: after, sourceExists: await Bun.file(filePath).exists() }
    }
    if (Date.now() > end) throw new Error(`job stuck: ${row.status}`)
    await Bun.sleep(10)
  }
}

async function cleanup() {
  await prisma.recording.deleteMany({ where: { title: { startsWith: PREFIX } } })
  await prisma.recordingSchedule.deleteMany({ where: { title: { startsWith: PREFIX } } })
}

describe('MKV encode jobs', () => {
  beforeAll(async () => {
    dir = await realpath(await mkdtemp(path.join(tmpdir(), 'kototv-encmkv-')))
    env.RECORDINGS_DIR = dir
    _setAdvisoryLockBypassForTests(true)
    await acquireRecordingManagerLock()
    await cleanup()
    const name = `${PREFIX}profile`
    profileId = (await prisma.encodeProfile.upsert({ where: { name }, update: {}, create: { name } })).id
  })
  beforeEach(() => {
    process.env.ENCODE_CONTAINER = 'mkv'
    installFakes()
  })
  afterEach(async () => {
    await _resetEncodeQueueForTests()
    await cleanup()
  })
  afterAll(async () => {
    _setEncodeRunnerDepsForTests(null)
    if (savedContainer === undefined) delete process.env.ENCODE_CONTAINER
    else process.env.ENCODE_CONTAINER = savedContainer
    await prisma.encodeProfile.deleteMany({ where: { name: { startsWith: PREFIX } } })
    env.RECORDINGS_DIR = originalDir
    await rm(dir, { recursive: true, force: true })
  })

  const good = [managementPayload(['jpn']), statementPayload(0, 'あ')]

  test('complete captions: MKV replaces the TS, which is deleted as requested', async () => {
    const res = await runJob(good)
    expect(res.job.status).toBe('completed')
    expect(res.rec).toMatchObject({ filePath: res.filePath.replace(/\.ts$/, '.mkv'), originalFilePath: null })
    expect(res.sourceExists).toBe(false)
    expect(ffmpegArgs.join(' ')).toContain('-map 1:s:0')
    const sidecar = ffmpegArgs[ffmpegArgs.indexOf('ass') + 2] as string
    expect(sidecar).toEndWith('.ass')
    expect(await Bun.file(sidecar).exists()).toBe(false)
  })

  test('damaged or missing captions: the job completes but the TS survives deleteOriginal', async () => {
    for (const payloads of [[...good, brokenStatementPayload(0)], []]) {
      const res = await runJob(payloads)
      expect(res.job.status).toBe('completed')
      expect(res.rec.originalFilePath).toBe(res.filePath)
      expect(res.sourceExists).toBe(true)
      await _resetEncodeQueueForTests()
    }
    expect(ffmpegArgs).not.toContain('ass')
  })

  test('an output that lost a subtitle or audio track is rejected and the source kept', async () => {
    for (const [output, reason] of [
      [{ subtitleCodecs: [] }, 'output_subtitles_missing'],
      [{ audioStreams: 1 }, 'output_audio_missing']
    ] as const) {
      installFakes(output as Partial<ProbeSummary>)
      const res = await runJob(good)
      expect(res.job).toMatchObject({ status: 'failed', errorReason: reason })
      expect(res.rec.filePath).toBe(res.filePath)
      expect(res.sourceExists).toBe(true)
      await _resetEncodeQueueForTests()
    }
    expect((await readdir(dir)).filter((f) => f.includes('.encode.'))).toEqual([])
  })
})
