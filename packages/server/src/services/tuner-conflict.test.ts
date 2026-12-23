import { describe, expect, test } from 'bun:test'
import type { ConflictCandidate, TunerSpec } from '@server/services/recording-types'
import {
  normalizeTunerMasks,
  selectNonConflictingSchedules,
  selectNonConflictingSchedulesByTuner,
  toConflictCandidate
} from '@server/services/tuner-conflict'

const BASE = Date.parse('2026-12-20T10:00:00Z')
const min = (m: number) => new Date(BASE + m * 60_000)

function cand(
  id: string,
  type: NonNullable<ConflictCandidate['channelType']>,
  startMin: number,
  endMin: number,
  extra: Partial<ConflictCandidate> = {}
): ConflictCandidate {
  return {
    id,
    startAt: min(startMin),
    endAt: min(endMin),
    priority: 0,
    isManual: false,
    channelType: type,
    muxKey: `${type}:${id}`,
    ...extra
  }
}

const GR: TunerSpec = { types: ['GR'] }
const SAT: TunerSpec = { types: ['BS', 'CS'] }

describe('selectNonConflictingSchedulesByTuner: continuous non-migrating allocation', () => {
  test('hybrid counterexample {GR},{GR,BS},{BS,CS}: BS locked on T1 from t=0 rejects the 2nd GR at t=15', () => {
    const tuners: TunerSpec[] = [{ types: ['GR'] }, { types: ['GR', 'BS'] }, { types: ['BS', 'CS'] }]
    const failed = selectNonConflictingSchedulesByTuner(
      [
        cand('D', 'CS', 0, 15, { createdAt: min(-40) }),
        cand('A', 'BS', 0, 30, { createdAt: min(-30) }),
        cand('E', 'GR', 15, 30, { createdAt: min(-20) }),
        cand('F', 'GR', 15, 30, { createdAt: min(-10) })
      ],
      tuners
    )
    // Instantaneous Hall on [15,30) would accept 2 GR + 1 BS; mirakc cannot migrate A off T1.
    expect(failed).toEqual(['F'])
  })

  test('hybrid pool {GR,BS} + {BS,CS}: BS held on T0 since t=0 blocks a later GR even after CS frees T1', () => {
    const tuners: TunerSpec[] = [{ types: ['GR', 'BS'] }, { types: ['BS', 'CS'] }]
    const failed = selectNonConflictingSchedulesByTuner(
      [cand('B', 'BS', 0, 30), cand('C', 'CS', 0, 10), cand('G', 'GR', 10, 30)],
      tuners
    )
    expect(failed).toEqual(['G'])
  })

  test('hybrid pool {GR} + {GR,BS}: hybrid tuner is reused for GR once the BS recording ends', () => {
    const tuners: TunerSpec[] = [{ types: ['GR'] }, { types: ['GR', 'BS'] }]
    const failed = selectNonConflictingSchedulesByTuner(
      [cand('G1', 'GR', 0, 30), cand('B', 'BS', 0, 10), cand('G2', 'GR', 10, 30)],
      tuners
    )
    expect(failed).toEqual([])
    // ...but a GR occupying T1 first leaves no tuner for BS.
    expect(
      selectNonConflictingSchedulesByTuner(
        [cand('G1', 'GR', 0, 30), cand('G2', 'GR', 0, 30), cand('B', 'BS', 5, 10)],
        tuners
      )
    ).toEqual(['B'])
  })

  test('GR and BS/CS pools are separate: 2 GR + 2 BS/CS fit, a 3rd GR does not', () => {
    const tuners = [GR, GR, SAT, SAT]
    const items = [
      cand('g1', 'GR', 0, 60),
      cand('g2', 'GR', 0, 60),
      cand('b1', 'BS', 0, 60),
      cand('c1', 'CS', 0, 60),
      cand('g3', 'GR', 0, 60)
    ]
    expect(selectNonConflictingSchedulesByTuner(items, tuners)).toEqual(['g3'])
  })

  test('same muxKey overlapping spans (back-to-back margins, same transponder) share one tuner', () => {
    const failed = selectNonConflictingSchedulesByTuner(
      [
        cand('ep1', 'GR', 0, 31, { muxKey: 'GR:27' }),
        cand('ep2', 'GR', 29, 60, { muxKey: 'GR:27' }),
        cand('sub', 'GR', 10, 20, { muxKey: 'GR:27' })
      ],
      [GR]
    )
    expect(failed).toEqual([])
    // A different mux overlapping the margin genuinely conflicts.
    expect(
      selectNonConflictingSchedulesByTuner(
        [cand('ep1', 'GR', 0, 31, { muxKey: 'GR:27' }), cand('other', 'GR', 30, 60, { muxKey: 'GR:26' })],
        [GR]
      )
    ).toEqual(['other'])
  })

  test('active isRecording schedules are pinned and never reported, even when over capacity', () => {
    const failed = selectNonConflictingSchedulesByTuner(
      [
        cand('rec1', 'GR', -10, 30, { isRecording: true }),
        cand('rec2', 'GR', -5, 30, { isRecording: true }),
        cand('manual', 'GR', 0, 30, { isManual: true, priority: Number.MAX_SAFE_INTEGER })
      ],
      [GR]
    )
    expect(failed).toEqual(['manual'])
  })

  test('manual tie-break prefers the incumbent (earlier createdAt) over a newer earlier-starting manual', () => {
    const manual = { isManual: true, priority: Number.MAX_SAFE_INTEGER }
    const failed = selectNonConflictingSchedulesByTuner(
      [
        cand('newer', 'GR', 0, 30, { ...manual, createdAt: min(-1) }),
        cand('incumbent', 'GR', 20, 50, { ...manual, createdAt: min(-600) })
      ],
      [GR]
    )
    expect(failed).toEqual(['newer'])
  })

  test('manual outranks any rule priority; higher rule priority outranks lower', () => {
    const failed = selectNonConflictingSchedulesByTuner(
      [
        cand('rule-hi', 'GR', 0, 30, { priority: 100 }),
        cand('rule-lo', 'GR', 0, 30, { priority: 1 }),
        cand('manual', 'GR', 0, 30, { isManual: true, priority: Number.MAX_SAFE_INTEGER })
      ],
      [GR, GR]
    )
    expect(failed).toEqual(['rule-lo'])
  })

  test('zero-type-mask tuners are ignored as capacity', () => {
    const tuners: TunerSpec[] = [{ types: [] }, GR, { types: [] }]
    expect(normalizeTunerMasks(tuners)).toEqual([1])
    expect(selectNonConflictingSchedulesByTuner([cand('a', 'GR', 0, 30), cand('b', 'GR', 0, 30)], tuners)).toEqual([
      'b'
    ])
    // No usable tuner at all: every non-recording candidate fails, recordings stay pinned.
    expect(
      selectNonConflictingSchedulesByTuner(
        [cand('a', 'GR', 0, 30), cand('r', 'GR', 0, 30, { isRecording: true })],
        [{ types: [] }]
      )
    ).toEqual(['a'])
  })

  test('tuners incompatible with the channel type are never used', () => {
    expect(selectNonConflictingSchedulesByTuner([cand('bs', 'BS', 0, 30)], [GR, GR])).toEqual(['bs'])
  })

  test('UNKNOWN channel type fits any usable tuner', () => {
    const failed = selectNonConflictingSchedulesByTuner(
      [
        cand('u1', 'UNKNOWN', 0, 30, { muxKey: 'ch:1' }),
        cand('u2', 'UNKNOWN', 0, 30, { muxKey: 'ch:2' }),
        cand('u3', 'UNKNOWN', 0, 30, { muxKey: 'ch:3' })
      ],
      [GR, SAT]
    )
    expect(failed).toEqual(['u3'])
  })

  test('disjoint time windows reuse the same tuner (independent overlap components)', () => {
    const items = Array.from({ length: 50 }, (_, i) => cand(`s${i}`, 'GR', i * 60, i * 60 + 59))
    expect(selectNonConflictingSchedulesByTuner(items, [GR])).toEqual([])
  })
})

describe('toConflictCandidate', () => {
  const row = {
    id: 'x',
    channelId: '3273601024',
    startAt: min(0),
    endAt: min(30),
    createdAt: min(-60),
    isManual: false,
    status: 'pending',
    rulePriority: 7
  }

  test('maps channel metadata to type + muxKey', () => {
    const meta = new Map([['3273601024', { type: 'GR' as const, muxKey: 'GR:27' }]])
    expect(toConflictCandidate(row, meta)).toMatchObject({
      priority: 7,
      isRecording: false,
      channelType: 'GR',
      muxKey: 'GR:27'
    })
  })

  test('missing channel metadata falls back to UNKNOWN + ch:<channelId>', () => {
    expect(toConflictCandidate({ ...row, status: 'recording' }, new Map())).toMatchObject({
      channelType: 'UNKNOWN',
      muxKey: 'ch:3273601024',
      isRecording: true
    })
  })

  test('manual rows get MAX priority regardless of rulePriority', () => {
    expect(toConflictCandidate({ ...row, isManual: true }, new Map()).priority).toBe(Number.MAX_SAFE_INTEGER)
  })
})

describe('selectNonConflictingSchedules (legacy tunerCount wrapper)', () => {
  test('equal priority: exactly the lowest-ranked overlapping schedule fails', () => {
    const items = ['a', 'b', 'c'].map((id) => ({ id, startAt: min(0), endAt: min(60), priority: 10, isManual: false }))
    expect(selectNonConflictingSchedules(items, 2)).toEqual(['c'])
  })

  test('tunerCount <= 0 fails everything', () => {
    expect(
      selectNonConflictingSchedules([{ id: 'a', startAt: min(0), endAt: min(1), priority: 0, isManual: true }], 0)
    ).toEqual(['a'])
  })
})
