// DB-backed tests for rule schedule lifecycle + tuner-conflict re-evaluation (requires DATABASE_URL).
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { app } from '@server/app'
import { env } from '@server/lib/config'
import { prisma } from '@server/lib/prisma'
import { _setChannelMuxMapForTests, _setTunerInventoryForTests } from '@server/services/mirakc-client'
import { runConflictResolution, runRuleMatcher } from '@server/services/rule-matcher'

const PREFIX = '__test_rule_lifecycle__'
const CH = '9990001'
const CH2 = '9990002'
const HOUR = 3_600_000
const originalAuthMode = env.AUTH_MODE
const ONE_GR = { tuners: [{ name: 't0', types: ['GR' as const], isAvailable: true, isFree: true }], stale: false }

async function cleanup() {
  await prisma.recordingSchedule.deleteMany({ where: { title: { startsWith: PREFIX } } })
  await prisma.program.deleteMany({ where: { title: { startsWith: PREFIX } } })
  await prisma.recordingRule.deleteMany({ where: { name: { startsWith: PREFIX } } })
  await prisma.user.deleteMany({ where: { username: { startsWith: 'test-rule-lifecycle' } } })
}

async function program(title: string, startOffsetH: number, durationH = 1, channelId = CH) {
  const startAt = new Date(Date.now() + startOffsetH * HOUR)
  return prisma.program.create({
    data: {
      id: `${PREFIX}${randomUUID()}`,
      channelId,
      title: `${PREFIX}${title}`,
      startAt,
      endAt: new Date(startAt.getTime() + durationH * HOUR),
      genres: []
    }
  })
}

async function rule(keyword: string, extra: Record<string, unknown> = {}) {
  return prisma.recordingRule.create({
    data: { name: `${PREFIX}${keyword}`, keyword, channelIds: [CH, CH2], genres: [], dayOfWeek: [], ...extra }
  })
}

const match = (ruleId: string) => runRuleMatcher({ ruleIds: [ruleId], untilMs: Date.now() + 7 * 24 * HOUR })

async function schedulesOf(ruleId: string) {
  return prisma.recordingSchedule.findMany({ where: { ruleId }, orderBy: { startAt: 'asc' } })
}

function patchRule(id: string, body: Record<string, unknown>) {
  return app.request(`/api/recording-rules/${id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  })
}

describe('rule schedule lifecycle', () => {
  beforeAll(() => {
    env.AUTH_MODE = 'disabled'
    _setChannelMuxMapForTests(new Map())
  })
  beforeEach(async () => {
    _setTunerInventoryForTests(null)
    await cleanup()
  })
  afterAll(async () => {
    await cleanup()
    env.AUTH_MODE = originalAuthMode
    _setTunerInventoryForTests(undefined)
    _setChannelMuxMapForTests(null)
  })

  test('rule-created schedules inherit createdByUserId and persist margins (customTime=false)', async () => {
    const user = await prisma.user.create({
      data: { username: `test-rule-lifecycle-${randomUUID()}`, displayName: 'm', passwordHash: 'x', role: 'member' }
    })
    const p = await program('margin', 2)
    const r = await rule('margin', { marginStartMinutes: 1, marginEndMinutes: 2, createdByUserId: user.id })
    expect((await match(r.id)).created).toBe(1)
    const [s] = await schedulesOf(r.id)
    expect(s).toMatchObject({ createdByUserId: user.id, marginStartSec: 60, marginEndSec: 120, customTime: false })
    expect(s?.startAt.getTime()).toBe(p.startAt.getTime() - 60_000)
    expect(s?.endAt.getTime()).toBe(p.endAt.getTime() + 120_000)
  })

  test('existing rows register dedup keys before new matches (later-indexed existing row blocks earlier rerun)', async () => {
    const later = await program('アニメZ #01', 5)
    await program('アニメZ #01', 2)
    const r = await rule('アニメZ', { avoidDuplicates: true })
    await prisma.recordingSchedule.create({
      data: {
        channelId: CH,
        programId: later.id,
        title: later.title,
        startAt: later.startAt,
        endAt: later.endAt,
        ruleId: r.id,
        dedupKey: `ep:${later.title.toLowerCase()}`
      }
    })
    const res = await match(r.id)
    expect(res.created).toBe(0)
    expect(await schedulesOf(r.id)).toHaveLength(1)
  })

  test('user-cancelled rule schedule (failureReason null) is never resurrected', async () => {
    await program('usercancel', 2)
    const r = await rule('usercancel')
    await match(r.id)
    const [s] = await schedulesOf(r.id)
    const del = await app.request(`/api/recordings/${s?.id}`, { method: 'DELETE' })
    expect(del.status).toBe(204)
    await match(r.id)
    const [after] = await schedulesOf(r.id)
    expect(after).toMatchObject({ id: s?.id, status: 'cancelled', failureReason: null })
  })

  test('PATCH enabled=false cancels as rule_disabled; re-enabling reactivates them', async () => {
    await program('toggle', 2)
    const r = await rule('toggle')
    await match(r.id)
    expect((await patchRule(r.id, { enabled: false })).status).toBe(200)
    expect((await schedulesOf(r.id))[0]).toMatchObject({ status: 'cancelled', failureReason: 'rule_disabled' })
    expect((await patchRule(r.id, { enabled: true })).status).toBe(200)
    expect((await schedulesOf(r.id))[0]).toMatchObject({ status: 'pending', failureReason: null })
  })

  test('PATCH narrowing filters prunes newly-unmatched pending schedules as rule_narrowed', async () => {
    await program('narrow alpha', 2)
    await program('narrow beta', 4)
    const r = await rule('narrow')
    await match(r.id)
    expect(await schedulesOf(r.id)).toHaveLength(2)
    expect((await patchRule(r.id, { keyword: 'narrow alpha' })).status).toBe(200)
    const rows = await schedulesOf(r.id)
    expect(rows.map((s) => [s.title.slice(PREFIX.length), s.status, s.failureReason])).toEqual([
      ['narrow alpha', 'pending', null],
      ['narrow beta', 'cancelled', 'rule_narrowed']
    ])
    // Widening again revives it.
    await patchRule(r.id, { keyword: 'narrow' })
    expect((await schedulesOf(r.id)).every((s) => s.status === 'pending')).toBe(true)
  })

  test('DELETE rule cancels pending schedules (rule_deleted) and detaches them', async () => {
    await program('deleted', 2)
    const r = await rule('deleted')
    await match(r.id)
    const [s] = await schedulesOf(r.id)
    expect((await app.request(`/api/recording-rules/${r.id}`, { method: 'DELETE' })).status).toBe(204)
    const row = await prisma.recordingSchedule.findUnique({ where: { id: s?.id as string } })
    expect(row).toMatchObject({ ruleId: null, status: 'cancelled', failureReason: 'rule_deleted' })
  })

  test('tuner inventory unavailable: conflict resolution is skipped and schedules preserved', async () => {
    await program('nolimit a', 2)
    await program('nolimit b', 2)
    const r = await rule('nolimit')
    await match(r.id)
    const res = await runConflictResolution()
    expect(res.skipped).toBe(true)
    expect((await schedulesOf(r.id)).every((s) => s.status === 'pending')).toBe(true)
  })

  test('freed tuner reactivates a revalidated tuner_conflict loser; stale/unmatched/dup losers stay failed', async () => {
    _setTunerInventoryForTests(ONE_GR)
    await program('slot winner', 2)
    // Different channel => different mux => needs its own tuner.
    await program('slot loser', 2, 1, CH2)
    const hi = await rule('slot winner', { priority: 10 })
    const lo = await rule('slot loser', { priority: 1 })
    await match(hi.id)
    await match(lo.id)
    const [winner] = await schedulesOf(hi.id)
    expect(winner?.status).toBe('pending')
    expect((await schedulesOf(lo.id))[0]).toMatchObject({ status: 'failed', failureReason: 'tuner_conflict' })

    // Loser no longer matches its rule => must not be reactivated even when the slot frees up.
    await prisma.recordingRule.update({ where: { id: lo.id }, data: { keyword: 'something else' } })
    await prisma.recordingSchedule.update({ where: { id: winner?.id as string }, data: { status: 'cancelled' } })
    expect((await runConflictResolution()).reactivatedIds).toEqual([])
    expect((await schedulesOf(lo.id))[0]?.status).toBe('failed')

    // Restore the filter: it is revalidated and takes the freed tuner.
    await prisma.recordingRule.update({ where: { id: lo.id }, data: { keyword: 'slot loser' } })
    const res = await runConflictResolution()
    expect(res.reactivatedIds).toHaveLength(1)
    expect((await schedulesOf(lo.id))[0]).toMatchObject({ status: 'pending', failureReason: null })
  })

  test('avoidDuplicates loser is not reactivated while another schedule holds its dedupKey', async () => {
    _setTunerInventoryForTests(ONE_GR)
    const p = await program('dupe #02', 2)
    const r = await rule('dupe', { avoidDuplicates: true })
    const dedupKey = `ep:${p.title.toLowerCase()}`
    const base = { channelId: CH, title: p.title, startAt: p.startAt, endAt: p.endAt, ruleId: r.id, dedupKey }
    await prisma.recordingSchedule.create({
      data: { ...base, programId: p.id, status: 'failed', failureReason: 'tuner_conflict' }
    })
    await prisma.recordingSchedule.create({
      data: {
        ...base,
        programId: `${PREFIX}${randomUUID()}`,
        status: 'completed',
        startAt: new Date(Date.now() - HOUR)
      }
    })
    expect((await runConflictResolution()).reactivatedIds).toEqual([])
    expect((await prisma.recordingSchedule.findFirst({ where: { programId: p.id } }))?.status).toBe('failed')
  })
})
