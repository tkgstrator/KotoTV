import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { env } from '@server/lib/config'
import {
  type RecoveryDb,
  type ResumeTarget,
  reconcileStoppedOrphan,
  recoverCrashedRecordings
} from '@server/services/recording-recovery'
import { _resetThumbnailServiceForTests, markThumbnailServiceStopping } from '@server/services/recording-thumbnail'
import type { DeliveredWebhookEvent } from '@server/services/recording-types'
import { registerWebhookSink } from '@server/services/webhook-bus'

// ---------------------------------------------------------------------------
// In-memory Prisma double (only the calls recording-recovery makes)
// ---------------------------------------------------------------------------

type Sched = {
  id: string
  channelId: string
  title: string
  startAt: Date
  endAt: Date
  ruleId: string | null
  status: string
  failureReason: string | null
}
type Rec = {
  id: string
  scheduleId: string
  channelId: string
  title: string
  startedAt: Date
  endedAt: Date | null
  filePath: string | null
  tempFilePath: string | null
  sizeBytes: bigint | null
  durationSec: number | null
  status: string
  isPartial: boolean
  warningReason: string | null
}

type StatusFilter = string | { in?: string[]; not?: string } | undefined

function statusMatches(value: string, filter: StatusFilter): boolean {
  if (filter === undefined) return true
  if (typeof filter === 'string') return value === filter
  if (filter.in) return filter.in.includes(value)
  if (filter.not !== undefined) return value !== filter.not
  return true
}

function createFakeDb() {
  const schedules = new Map<string, Sched>()
  const recordings = new Map<string, Rec>()
  const recBySchedule = (id: string) => [...recordings.values()].find((r) => r.scheduleId === id) ?? null
  const db = {
    recordingSchedule: {
      findMany: async ({ where }: { where: { status: string } }) =>
        [...schedules.values()]
          .filter((s) => s.status === where.status)
          .map((s) => ({ ...s, recording: recBySchedule(s.id) })),
      findUnique: async ({ where }: { where: { id: string } }) => {
        const s = schedules.get(where.id)
        return s ? { ...s, recording: recBySchedule(s.id) } : null
      },
      updateMany: async ({ where, data }: { where: { id: string; status?: StatusFilter }; data: Partial<Sched> }) => {
        const s = schedules.get(where.id)
        if (!s || !statusMatches(s.status, where.status)) return { count: 0 }
        Object.assign(s, data)
        return { count: 1 }
      }
    },
    recording: {
      findMany: async () =>
        [...recordings.values()]
          .filter((r) => r.status === 'recording' && schedules.get(r.scheduleId)?.status !== 'recording')
          .map((r) => ({ ...r, schedule: schedules.get(r.scheduleId) })),
      update: async ({ where, data }: { where: { id: string }; data: Partial<Rec> }) => {
        const r = recordings.get(where.id)
        if (!r) throw new Error('P2025')
        Object.assign(r, data)
        return { ...r }
      },
      create: async ({ data }: { data: Omit<Rec, 'id'> }) => {
        const row = { ...emptyRec(), ...data, id: randomUUID() }
        recordings.set(row.id, row)
        return { ...row }
      },
      upsert: async ({
        where,
        create,
        update
      }: {
        where: { scheduleId: string }
        create: Omit<Rec, 'id'>
        update: Partial<Rec>
      }) => {
        const existing = recBySchedule(where.scheduleId)
        if (existing) {
          Object.assign(existing, update)
          return { ...existing }
        }
        const row = { ...emptyRec(), ...create, id: randomUUID() }
        recordings.set(row.id, row)
        return { ...row }
      },
      updateMany: async ({
        where,
        data
      }: {
        where: { scheduleId: string; status?: StatusFilter }
        data: Partial<Rec>
      }) => {
        const r = recBySchedule(where.scheduleId)
        if (!r || !statusMatches(r.status, where.status)) return { count: 0 }
        Object.assign(r, data)
        return { count: 1 }
      }
    },
    // Supports both the batch (array) and the interactive (callback) transaction forms.
    $transaction: (arg: Promise<unknown>[] | ((tx: unknown) => Promise<unknown>)): Promise<unknown> =>
      typeof arg === 'function' ? arg(db) : Promise.all(arg)
  }
  return { db: db as unknown as RecoveryDb, schedules, recordings, recBySchedule }
}

function emptyRec(): Rec {
  return {
    id: '',
    scheduleId: '',
    channelId: '1',
    title: 't',
    startedAt: new Date(),
    endedAt: null,
    filePath: null,
    tempFilePath: null,
    sizeBytes: null,
    durationSec: null,
    status: 'recording',
    isPartial: false,
    warningReason: null
  }
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const originalDir = env.RECORDINGS_DIR
let dir = ''
let fake = createFakeDb()
const NOW = Date.now()

beforeAll(async () => {
  dir = await realpath(await mkdtemp(path.join(tmpdir(), 'kototv-recovery-')))
  env.RECORDINGS_DIR = dir
  markThumbnailServiceStopping()
})
afterAll(async () => {
  env.RECORDINGS_DIR = originalDir
  _resetThumbnailServiceForTests()
  await rm(dir, { recursive: true, force: true })
})
beforeEach(async () => {
  fake = createFakeDb()
  for (const name of await readdir(dir)) await rm(path.join(dir, name), { force: true })
})

function addSchedule(over: Partial<Sched> = {}): Sched {
  const s: Sched = {
    id: randomUUID(),
    channelId: '1',
    title: 'Show',
    startAt: new Date(NOW - 30 * 60_000),
    endAt: new Date(NOW - 60_000),
    ruleId: null,
    status: 'recording',
    failureReason: null,
    ...over
  }
  fake.schedules.set(s.id, s)
  return s
}

function addRecording(s: Sched, over: Partial<Rec> = {}): Rec {
  const r: Rec = { ...emptyRec(), id: randomUUID(), scheduleId: s.id, startedAt: s.startAt, ...over }
  fake.recordings.set(r.id, r)
  return r
}

function names(s: Sched): { tmp: string; final: string } {
  const base = `2026-12-20T00-00-00_${s.id.slice(0, 8)}_Show`
  return { tmp: path.join(dir, `${base}.tmp.ts`), final: path.join(dir, `${base}.ts`) }
}

async function run(resumed: ResumeTarget[] = [], retention: string[] = []) {
  return recoverCrashedRecordings({
    db: fake.db,
    now: NOW,
    resume: (t) => resumed.push(t),
    enforceRetention: async (id) => {
      if (id) retention.push(id)
    }
  })
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('recoverCrashedRecordings', () => {
  test('adopts an already-renamed final file as completed (crash between rename and DB commit)', async () => {
    const s = addSchedule({ endAt: new Date(NOW + 30 * 60_000), ruleId: 'rule-1' })
    const { tmp, final } = names(s)
    addRecording(s, { tempFilePath: tmp })
    await writeFile(final, new Uint8Array(188 * 4))
    const resumed: ResumeTarget[] = []
    const retention: string[] = []
    const summary = await run(resumed, retention)
    expect(summary.adopted).toBe(1)
    expect(resumed).toHaveLength(0)
    const rec = fake.recBySchedule(s.id)
    expect(rec).toMatchObject({ status: 'completed', filePath: final, tempFilePath: null, sizeBytes: 752n })
    expect(fake.schedules.get(s.id)?.status).toBe('completed')
    expect(retention).toEqual(['rule-1'])
  })

  test('salvages an ended non-empty .tmp.ts as a completed partial', async () => {
    const s = addSchedule()
    const { tmp, final } = names(s)
    addRecording(s, { tempFilePath: tmp })
    await writeFile(tmp, new Uint8Array(188 * 3 + 10))
    await run()
    expect(fake.recBySchedule(s.id)).toMatchObject({
      status: 'completed',
      filePath: final,
      tempFilePath: null,
      isPartial: true,
      warningReason: 'server_restart',
      sizeBytes: 564n
    })
    expect((await stat(final)).size).toBe(564)
    expect(fake.schedules.get(s.id)).toMatchObject({ status: 'completed', failureReason: null })
  })

  test('marks an ended recording with an empty .tmp.ts as failed and removes the file', async () => {
    const s = addSchedule()
    const { tmp } = names(s)
    addRecording(s, { tempFilePath: tmp })
    await writeFile(tmp, new Uint8Array(0))
    await run()
    expect(fake.recBySchedule(s.id)?.status).toBe('failed')
    expect(fake.schedules.get(s.id)).toMatchObject({ status: 'failed', failureReason: 'server_restart' })
    expect(await readdir(dir)).toHaveLength(0)
  })

  test('keeps a still-on-air recording pinned at recording and resumes it in place', async () => {
    const s = addSchedule({ endAt: new Date(NOW + 20 * 60_000) })
    const { tmp } = names(s)
    const r = addRecording(s, { tempFilePath: tmp })
    await writeFile(tmp, new Uint8Array(188 * 2 + 5))
    const resumed: ResumeTarget[] = []
    await run(resumed)
    expect(fake.schedules.get(s.id)?.status).toBe('recording')
    expect(fake.recBySchedule(s.id)).toMatchObject({
      id: r.id,
      status: 'recording',
      isPartial: true,
      warningReason: 'server_restart',
      tempFilePath: tmp,
      filePath: null
    })
    expect(resumed).toHaveLength(1)
    expect(resumed[0]?.recording).toMatchObject({ id: r.id, tempFilePath: tmp })
    expect((await stat(tmp)).size).toBe(376)
  })

  test('creates a Recording row for an on-air schedule that never got one', async () => {
    const s = addSchedule({ endAt: new Date(NOW + 20 * 60_000) })
    const resumed: ResumeTarget[] = []
    await run(resumed)
    const rec = fake.recBySchedule(s.id)
    expect(rec).toMatchObject({ status: 'recording', isPartial: true, tempFilePath: null })
    expect(resumed[0]?.recording.id).toBe(rec?.id ?? '')
  })

  test('reconciles an orphan Recording(status=recording) under a failed schedule', async () => {
    const s = addSchedule({ status: 'failed', failureReason: 'server_restart' })
    const { tmp, final } = names(s)
    addRecording(s, { tempFilePath: tmp })
    await writeFile(tmp, new Uint8Array(188))
    const summary = await run()
    expect(summary.orphans).toBe(1)
    expect(fake.recBySchedule(s.id)).toMatchObject({ status: 'completed', filePath: final, isPartial: true })
    expect(fake.schedules.get(s.id)?.status).toBe('completed')
  })

  test('leaves a cancelled parent cancelled and fails an orphan with no file', async () => {
    const withFile = addSchedule({ status: 'cancelled' })
    addRecording(withFile, { tempFilePath: names(withFile).tmp })
    await writeFile(names(withFile).tmp, new Uint8Array(188))
    const noFile = addSchedule({ status: 'pending' })
    addRecording(noFile)
    await run()
    expect(fake.recBySchedule(withFile.id)?.status).toBe('completed')
    expect(fake.schedules.get(withFile.id)?.status).toBe('cancelled')
    expect(fake.recBySchedule(noFile.id)?.status).toBe('failed')
    expect(fake.schedules.get(noFile.id)?.status).toBe('pending')
  })

  test('sweep keeps unreferenced non-empty temp recordings, removes empty ones and stale .tmp.jpg', async () => {
    await writeFile(path.join(dir, 'unknown.tmp.ts'), new Uint8Array(188))
    await writeFile(path.join(dir, 'empty.tmp.ts'), new Uint8Array(0))
    await writeFile(path.join(dir, 'x_thumb.abc.tmp.jpg'), new Uint8Array(4))
    await writeFile(path.join(dir, 'done.ts'), new Uint8Array(188))
    await run()
    expect((await readdir(dir)).sort()).toEqual(['done.ts', 'unknown.tmp.ts'])
  })
})

describe('reconcileStoppedOrphan', () => {
  test('salvages a stale recording schedule into a completed user-stopped partial', async () => {
    const s = addSchedule({ endAt: new Date(NOW + 20 * 60_000) })
    const { tmp, final } = names(s)
    addRecording(s, { tempFilePath: tmp })
    await writeFile(tmp, new Uint8Array(188 * 2))
    expect(await reconcileStoppedOrphan(s.id, fake.db)).toBe(true)
    expect(fake.recBySchedule(s.id)).toMatchObject({
      status: 'completed',
      filePath: final,
      warningReason: 'user_stopped'
    })
    expect(fake.schedules.get(s.id)?.status).toBe('completed')
  })

  test('fails the recording and cancels the schedule when nothing was recorded', async () => {
    const s = addSchedule({ endAt: new Date(NOW + 20 * 60_000) })
    addRecording(s)
    expect(await reconcileStoppedOrphan(s.id, fake.db)).toBe(true)
    expect(fake.recBySchedule(s.id)?.status).toBe('failed')
    expect(fake.schedules.get(s.id)).toMatchObject({ status: 'cancelled', failureReason: null })
  })

  test('returns false for schedules that are not recording', async () => {
    const s = addSchedule({ status: 'completed' })
    expect(await reconcileStoppedOrphan(s.id, fake.db)).toBe(false)
    expect(await reconcileStoppedOrphan(randomUUID(), fake.db)).toBe(false)
  })
})

describe('recovery webhooks', () => {
  test('salvage emits recording_completed with checkpointed TS stats; failures emit recording_failed', async () => {
    const events: DeliveredWebhookEvent[] = []
    const unregister = registerWebhookSink((e) => events.push(e))
    try {
      const salvaged = addSchedule()
      const { tmp } = names(salvaged)
      addRecording(salvaged, { tempFilePath: tmp, dropCount: 9, errorCount: 2 } as Partial<Rec>)
      await writeFile(tmp, new Uint8Array(188 * 2))
      const empty = addSchedule()
      addRecording(empty)
      await run()
      const completed = events.find((e) => e.event === 'recording_completed')
      expect(completed?.data).toMatchObject({ scheduleId: salvaged.id, dropCount: 9, errorCount: 2, scrambleCount: 0 })
      const failed = events.find((e) => e.event === 'recording_failed')
      expect(failed?.data).toMatchObject({ scheduleId: empty.id, reason: 'server_restart' })

      // A user stop with nothing recorded (schedule -> cancelled) is never announced as a failure.
      events.length = 0
      const stopped = addSchedule({ endAt: new Date(NOW + 20 * 60_000) })
      addRecording(stopped)
      await reconcileStoppedOrphan(stopped.id, fake.db)
      expect(events).toEqual([])
    } finally {
      unregister()
    }
  })
})
