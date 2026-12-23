/**
 * Continuous, non-migrating physical-tuner conflict resolver (pure; no DB / network).
 *
 * mirakc binds each active mux subscription to ONE physical tuner (first free compatible tuner in
 * `/api/tuners` order) and cannot migrate it mid-broadcast. An instantaneous Hall-style capacity
 * check over each time slice is therefore unsound on hybrid pools: e.g. with `T0={GR}`,
 * `T1={GR,BS}`, `T2={BS,CS}`, a BS recording forced onto T1 at t=0 (because a CS one holds T2)
 * still blocks T1 after the CS recording ends, even though "2 GR + 1 BS" fits the pool on paper.
 *
 * This module instead simulates the allocation chronologically:
 *   1. overlapping schedules sharing a `muxKey` collapse into one continuous span (one tuner);
 *   2. spans are assigned first-fit in `/api/tuners` order, pinned `isRecording` spans first;
 *   3. candidates are admitted greedily in priority order (recording > manual by `createdAt` ASC >
 *      rule by priority DESC) and rejected if the simulation becomes infeasible.
 *
 * Exactness: exact for homogeneous/disjoint pools (`N x {GR}`, `M x {BS,CS}`) and for mirakc's
 * deterministic first-fit model without migration. Best-effort when mirakc uses custom
 * exclusive-tuner scripts, or when near-simultaneous starts reach mirakc in a different order.
 * Live viewing (priority 0) is preempted by recordings (priority 10) and intentionally ignored.
 */
import type { ConflictCandidate, TunerChannelType, TunerSpec } from '@server/services/recording-types'

type SpanType = TunerChannelType | 'UNKNOWN'

const TYPE_BITS: Record<TunerChannelType, number> = { GR: 1, BS: 2, CS: 4, SKY: 8 }

type Item = {
  id: string
  startMs: number
  endMs: number
  createdMs: number
  priority: number
  isManual: boolean
  isRecording: boolean
  channelType: SpanType
  muxKey: string
}

type Span = {
  channelType: SpanType
  startMs: number
  endMs: number
  isRecording: boolean
  tieId: string
}

function typeBit(type: SpanType): number {
  return type === 'UNKNOWN' ? 0 : TYPE_BITS[type]
}

/** Bitmask per usable tuner, preserving `/api/tuners` order. Zero-mask tuners are dropped. */
export function normalizeTunerMasks(tuners: ReadonlyArray<TunerSpec>): number[] {
  const masks: number[] = []
  for (const t of tuners) {
    let mask = 0
    for (const type of t.types) mask |= TYPE_BITS[type] ?? 0
    if (mask !== 0) masks.push(mask)
  }
  return masks
}

function toItem(c: ConflictCandidate): Item {
  return {
    id: c.id,
    startMs: c.startAt.getTime(),
    endMs: c.endAt.getTime(),
    createdMs: c.createdAt?.getTime() ?? 0,
    priority: c.priority,
    isManual: c.isManual,
    isRecording: c.isRecording === true,
    channelType: c.channelType ?? 'UNKNOWN',
    muxKey: c.muxKey ?? `ch:${c.id}`
  }
}

function cmpId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/** Admission order: pinned recordings, then manual (incumbents first), then rules by priority. */
function compareAdmission(a: Item, b: Item): number {
  if (a.isRecording !== b.isRecording) return a.isRecording ? -1 : 1
  if (a.isManual !== b.isManual) return a.isManual ? -1 : 1
  if (a.isManual) {
    return a.createdMs - b.createdMs || a.startMs - b.startMs || cmpId(a.id, b.id)
  }
  return b.priority - a.priority || a.startMs - b.startMs || a.createdMs - b.createdMs || cmpId(a.id, b.id)
}

function overlaps(a: { startMs: number; endMs: number }, b: { startMs: number; endMs: number }): boolean {
  return a.startMs < b.endMs && b.startMs < a.endMs
}

/** Merge overlapping same-mux items into continuous spans (one physical tuner each). */
function buildSpans(items: ReadonlyArray<Item>): Span[] {
  const byMux = new Map<string, Item[]>()
  for (const it of items) {
    const group = byMux.get(it.muxKey)
    if (group) group.push(it)
    else byMux.set(it.muxKey, [it])
  }
  const spans: Span[] = []
  for (const group of byMux.values()) {
    group.sort((a, b) => a.startMs - b.startMs || b.endMs - a.endMs || cmpId(a.id, b.id))
    let cur: Span | null = null
    for (const it of group) {
      if (cur && it.startMs < cur.endMs) {
        cur.endMs = Math.max(cur.endMs, it.endMs)
        if (cur.channelType === 'UNKNOWN') cur.channelType = it.channelType
        cur.isRecording ||= it.isRecording
        continue
      }
      if (cur) spans.push(cur)
      cur = {
        channelType: it.channelType,
        startMs: it.startMs,
        endMs: it.endMs,
        isRecording: it.isRecording,
        tieId: it.id
      }
    }
    if (cur) spans.push(cur)
  }
  return spans
}

function compareSpans(a: Span, b: Span): number {
  if (a.isRecording !== b.isRecording) return a.isRecording ? -1 : 1
  return a.startMs - b.startMs || b.endMs - a.endMs || cmpId(a.tieId, b.tieId)
}

/**
 * Simulate mirakc's first-fit, non-migrating assignment of `items` onto `masks`.
 * Pinned recording spans that cannot be placed are tolerated: the hardware is already allocated by
 * mirakc outside this model, so a running recording is never treated as infeasible.
 */
function isFeasibleContinuous(items: ReadonlyArray<Item>, masks: ReadonlyArray<number>): boolean {
  const spans = buildSpans(items).sort(compareSpans)
  const tunerIntervals: Array<Array<{ startMs: number; endMs: number }>> = masks.map(() => [])
  for (const span of spans) {
    const bit = typeBit(span.channelType)
    let placed = false
    for (let t = 0; t < masks.length; t++) {
      const mask = masks[t] ?? 0
      if (bit !== 0 && (mask & bit) === 0) continue
      const intervals = tunerIntervals[t] ?? []
      if (intervals.some((iv) => overlaps(iv, span))) continue
      intervals.push({ startMs: span.startMs, endMs: span.endMs })
      placed = true
      break
    }
    if (!placed && !span.isRecording) return false
  }
  return true
}

/** Items of `accepted` in the same connected time-overlap component as `cand` (plus `cand`). */
function overlapComponent(accepted: ReadonlyArray<Item>, cand: Item): Item[] {
  const all = [...accepted, cand].sort((a, b) => a.startMs - b.startMs)
  let cluster: Item[] = []
  let clusterEnd = Number.NEGATIVE_INFINITY
  let found = false
  for (const it of all) {
    if (cluster.length > 0 && it.startMs >= clusterEnd) {
      if (found) return cluster
      cluster = []
      clusterEnd = Number.NEGATIVE_INFINITY
    }
    cluster.push(it)
    clusterEnd = Math.max(clusterEnd, it.endMs)
    if (it === cand) found = true
  }
  return cluster
}

/**
 * Return the IDs of non-recording candidates that cannot be scheduled without conflicting with
 * higher-ranked ones. `isRecording` candidates are pinned and never returned.
 */
export function selectNonConflictingSchedulesByTuner(
  candidates: ReadonlyArray<ConflictCandidate>,
  tuners: ReadonlyArray<TunerSpec>
): string[] {
  const masks = normalizeTunerMasks(tuners)
  const items = candidates.map(toItem)
  if (masks.length === 0) return items.filter((it) => !it.isRecording).map((it) => it.id)

  const ordered = [...items].sort(compareAdmission)
  const accepted: Item[] = []
  const failedIds: string[] = []
  for (const cand of ordered) {
    if (cand.isRecording) {
      accepted.push(cand)
      continue
    }
    if (cand.endMs <= cand.startMs || isFeasibleContinuous(overlapComponent(accepted, cand), masks)) {
      accepted.push(cand)
    } else {
      failedIds.push(cand.id)
    }
  }
  return failedIds
}

export type ChannelMetaLookup = ReadonlyMap<string, { type: TunerChannelType; muxKey: string }>

/**
 * Build a resolver candidate from a schedule row. Channels without mirakc channel metadata map to
 * `UNKNOWN` (fits any usable tuner) on their own mux `ch:<channelId>`.
 */
export function toConflictCandidate(
  row: {
    id: string
    channelId: string
    startAt: Date
    endAt: Date
    createdAt: Date
    isManual: boolean
    status: string
    rulePriority?: number | null
  },
  channelMeta: ChannelMetaLookup
): ConflictCandidate {
  const meta = channelMeta.get(row.channelId)
  return {
    id: row.id,
    startAt: row.startAt,
    endAt: row.endAt,
    createdAt: row.createdAt,
    priority: row.isManual ? Number.MAX_SAFE_INTEGER : (row.rulePriority ?? 0),
    isManual: row.isManual,
    isRecording: row.status === 'recording',
    channelType: meta?.type ?? 'UNKNOWN',
    muxKey: meta?.muxKey ?? `ch:${row.channelId}`
  }
}

const ALL_TYPES: ReadonlyArray<TunerChannelType> = ['GR', 'BS', 'CS', 'SKY']

/**
 * Backward-compatible wrapper: `tunerCount` generic all-type tuners, every item on its own mux.
 */
export function selectNonConflictingSchedules(
  items: ReadonlyArray<{ id: string; startAt: Date; endAt: Date; priority: number; isManual: boolean }>,
  tunerCount: number
): string[] {
  if (tunerCount <= 0) return items.map((s) => s.id)
  const tuners = Array.from({ length: tunerCount }, () => ({ types: ALL_TYPES }))
  return selectNonConflictingSchedulesByTuner(
    items.map((s) => ({ ...s, channelType: 'UNKNOWN' as const, muxKey: `id:${s.id}` })),
    tuners
  )
}
