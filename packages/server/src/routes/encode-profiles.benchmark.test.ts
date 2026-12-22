import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { prisma } from '@server/lib/prisma'
import { setupAdminSession } from '@server/routes/admin-session.fixture'
import { BenchmarkResponseSchema } from '@server/schemas/encode-profile.dto'

const request = setupAdminSession()

// ---------------------------------------------------------------------------
// Spawn stubbing — same pattern as encode-benchmark.test.ts.
// We stub Bun.spawn at the process level rather than using mock.module, which
// would contaminate other test files in the same Bun worker.
// ---------------------------------------------------------------------------

const encoder = new TextEncoder()

type FakeProc = {
  exited: Promise<number>
  stderr: ReadableStream<Uint8Array>
  kill: (signal?: string) => void
}

function fakeProc(stderrLines: string[], exitCode: number): FakeProc {
  let killed = false
  const stderrStream = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const line of stderrLines) {
        if (killed) break
        controller.enqueue(encoder.encode(`${line}\n`))
        await new Promise((r) => setTimeout(r, 0))
      }
      controller.close()
    }
  })

  let resolveExited: (code: number) => void = () => {}
  const exitedPromise = new Promise<number>((resolve) => {
    resolveExited = resolve
  })
  Promise.resolve().then(async () => {
    await new Promise((r) => setTimeout(r, 5))
    resolveExited(exitCode)
  })

  return {
    exited: exitedPromise,
    stderr: stderrStream,
    kill(signal?: string) {
      killed = true
      resolveExited(signal === 'SIGTERM' ? 143 : 137)
    }
  }
}

function progressLine(fps: number): string {
  return `frame=  150 fps= ${fps.toFixed(1)} q=28.0 size=N/A time=00:00:05.00 bitrate=N/A`
}

function withSpawnStub(stub: (...args: unknown[]) => FakeProc): () => void {
  const original = globalThis.Bun.spawn
  // biome-ignore lint/suspicious/noExplicitAny: test-only monkey-patch
  ;(globalThis.Bun as any).spawn = stub
  return () => {
    // biome-ignore lint/suspicious/noExplicitAny: test-only monkey-patch
    ;(globalThis.Bun as any).spawn = original
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function seedProfile(name = 'テスト') {
  return prisma.encodeProfile.create({
    data: {
      name,
      codec: 'avc',
      hwAccel: 'cpu',
      rateControl: 'vbr',
      bitrateKbps: 4000,
      qpValue: 23,
      keepOriginalResolution: true,
      resolution: 'hd720'
    }
  })
}

async function seedBenchmarkLog(overrides?: { createdAt?: Date; profileId?: string | null }) {
  return prisma.benchmarkLog.create({
    data: {
      codec: 'avc',
      hwAccel: 'cpu',
      rateControl: 'vbr',
      bitrateKbps: 1500,
      qpValue: 23,
      keepOriginalResolution: false,
      resolution: 'sd480',
      ok: true,
      fps: 42.5,
      wallSeconds: 5.1,
      reason: null,
      profileId: overrides?.profileId !== undefined ? overrides.profileId : null,
      ...(overrides?.createdAt ? { createdAt: overrides.createdAt } : {})
    }
  })
}

async function cleanup() {
  await prisma.benchmarkLog.deleteMany()
}

async function cleanupProfiles(ids: string[]) {
  await prisma.encodeProfile.deleteMany({ where: { id: { in: ids } } })
}

// ---------------------------------------------------------------------------
// POST /api/encode-profiles/benchmark
// ---------------------------------------------------------------------------

describe('POST /api/encode-profiles/benchmark', () => {
  afterEach(async () => {
    await cleanup()
  })

  test('returns 200 with BenchmarkResponse shape when benchmark succeeds (with profileId)', async () => {
    const profile = await seedProfile()
    const restore = withSpawnStub(() => fakeProc([progressLine(45.3)], 0))
    try {
      const res = await request('/api/encode-profiles/benchmark', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          codec: 'avc',
          quality: 'low',
          timing: 'immediate',
          hwAccel: 'cpu',
          mode: 'simple',
          rateControl: 'vbr',
          bitrateKbps: 1500,
          qpValue: 23,
          keepOriginalResolution: false,
          resolution: 'sd480',
          profileId: profile.id
        })
      })

      expect(res.status).toBe(200)
      const body = await res.json()
      const parsed = BenchmarkResponseSchema.safeParse(body)
      expect(parsed.success).toBe(true)
      expect(body.ok).toBe(true)
    } finally {
      restore()
      await cleanupProfiles([profile.id])
    }
  })

  test('returns 200 with BenchmarkResponse shape when no profileId supplied', async () => {
    const restore = withSpawnStub(() => fakeProc([progressLine(45.3)], 0))
    try {
      const res = await request('/api/encode-profiles/benchmark', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          codec: 'avc',
          quality: 'low',
          timing: 'immediate',
          hwAccel: 'cpu',
          mode: 'simple',
          rateControl: 'vbr',
          bitrateKbps: 1500,
          qpValue: 23,
          keepOriginalResolution: false,
          resolution: 'sd480'
        })
      })

      expect(res.status).toBe(200)
      const body = await res.json()
      const parsed = BenchmarkResponseSchema.safeParse(body)
      expect(parsed.success).toBe(true)
    } finally {
      restore()
    }
  })

  test('returns 409 with benchmark_busy message when a benchmark is already running', async () => {
    let resolveExit: (n: number) => void = () => {}
    const hangingExited = new Promise<number>((resolve) => {
      resolveExit = resolve
    })
    const restore = withSpawnStub(() => ({
      exited: hangingExited,
      stderr: new ReadableStream({
        start(c) {
          c.close()
        }
      }),
      kill() {
        resolveExit(137)
      }
    }))

    const { benchmarkProfile } = await import('@server/services/encode-benchmark')
    let firstRun: Promise<unknown> | null = null
    try {
      firstRun = benchmarkProfile({
        hwAccel: 'none',
        codec: 'avc',
        rateControl: 'vbr',
        bitrateKbps: 1500,
        qpValue: 23,
        keepOriginalResolution: false,
        resolution: 'sd480'
      })
      await new Promise((r) => setTimeout(r, 0))

      const res = await request('/api/encode-profiles/benchmark', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          codec: 'avc',
          quality: 'low',
          timing: 'immediate',
          hwAccel: 'cpu',
          mode: 'simple',
          rateControl: 'vbr',
          bitrateKbps: 1500,
          qpValue: 23,
          keepOriginalResolution: false,
          resolution: 'sd480'
        })
      })

      expect(res.status).toBe(409)
      const body = await res.json()
      expect(body.error.message).toBe('benchmark_busy')
    } finally {
      resolveExit(0)
      await firstRun?.catch(() => {})
      restore()
    }
  })

  test('returns 400 when hwAccel has an invalid enum value', async () => {
    const res = await request('/api/encode-profiles/benchmark', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        codec: 'avc',
        quality: 'low',
        timing: 'immediate',
        hwAccel: 'not-a-valid-accel',
        mode: 'simple',
        rateControl: 'vbr',
        bitrateKbps: 1500,
        qpValue: 23,
        keepOriginalResolution: false,
        resolution: 'sd480'
      })
    })

    expect(res.status).toBe(400)
  })
})

describe('Intel QSV / AMD AMF encoder combinations', () => {
  const created: string[] = []
  afterEach(async () => {
    await cleanup()
    await cleanupProfiles(created.splice(0))
  })

  async function postProfile(hwAccel: string, codec: string) {
    return request('/api/encode-profiles', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: `hw-${hwAccel}-${codec}`, hwAccel, codec })
    })
  }

  async function patchProfile(id: string, body: Record<string, string>) {
    return request(`/api/encode-profiles/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    })
  }

  const accepted = [
    ['qsv', 'avc'],
    ['qsv', 'hevc'],
    ['qsv', 'vp9'],
    ['amf', 'avc'],
    ['amf', 'hevc']
  ] as const
  for (const [hwAccel, codec] of accepted) {
    test(`POST accepts hwAccel=${hwAccel} codec=${codec}`, async () => {
      const res = await postProfile(hwAccel, codec)
      expect(res.status).toBe(201)
      const body = await res.json()
      created.push(body.id)
      expect(body.hwAccel).toBe(hwAccel)
      expect(body.codec).toBe(codec)
    })
  }

  test('POST rejects amf + vp9 with 400', async () => {
    const res = await postProfile('amf', 'vp9')
    expect(res.status).toBe(400)
  })

  test('PATCH rejects amf + vp9 in the body with 400', async () => {
    const profile = await seedProfile('hw-patch-body')
    created.push(profile.id)
    expect((await patchProfile(profile.id, { hwAccel: 'amf', codec: 'vp9' })).status).toBe(400)
  })

  test('PATCH rejects a partial update merging into amf + vp9 (both directions)', async () => {
    const vp9 = await prisma.encodeProfile.create({ data: { name: 'hw-cpu-vp9', codec: 'vp9', hwAccel: 'cpu' } })
    const amf = await prisma.encodeProfile.create({ data: { name: 'hw-amf-avc', codec: 'avc', hwAccel: 'amf' } })
    created.push(vp9.id, amf.id)
    expect((await patchProfile(vp9.id, { hwAccel: 'amf' })).status).toBe(400)
    expect((await patchProfile(amf.id, { codec: 'vp9' })).status).toBe(400)
    expect((await prisma.encodeProfile.findUniqueOrThrow({ where: { id: vp9.id } })).hwAccel).toBe('cpu')
    expect((await prisma.encodeProfile.findUniqueOrThrow({ where: { id: amf.id } })).codec).toBe('avc')
    // A compatible partial update still succeeds.
    expect((await patchProfile(amf.id, { codec: 'hevc' })).status).toBe(200)
  })

  test('concurrent partial PATCHes (hwAccel=amf vs codec=vp9) never persist amf + vp9', async () => {
    for (let i = 0; i < 10; i++) {
      const profile = await prisma.encodeProfile.create({
        data: { name: `hw-race-${i}`, codec: 'avc', hwAccel: 'cpu' }
      })
      created.push(profile.id)
      const [hw, codec] = await Promise.all([
        patchProfile(profile.id, { hwAccel: 'amf' }),
        patchProfile(profile.id, { codec: 'vp9' })
      ])
      const statuses = [hw.status, codec.status]
      expect(statuses).toContain(400)
      expect(statuses.every((s) => s === 200 || s === 400)).toBe(true)
      const stored = await prisma.encodeProfile.findUniqueOrThrow({ where: { id: profile.id } })
      expect(stored.hwAccel === 'amf' && stored.codec === 'vp9').toBe(false)
    }
  })

  test('DB CHECK constraint rejects amf + vp9 even when written directly', async () => {
    const profile = await prisma.encodeProfile.create({ data: { name: 'hw-db-chk', codec: 'avc', hwAccel: 'amf' } })
    created.push(profile.id)
    await expect(prisma.encodeProfile.update({ where: { id: profile.id }, data: { codec: 'vp9' } })).rejects.toThrow(
      /encode_profiles_hw_accel_codec_chk/
    )
  })

  for (const hwAccel of ['qsv', 'amf'] as const) {
    test(`POST /benchmark succeeds and persists hwAccel=${hwAccel}`, async () => {
      const restore = withSpawnStub(() => fakeProc([progressLine(45.3)], 0))
      try {
        const res = await request('/api/encode-profiles/benchmark', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ codec: 'avc', hwAccel, mode: 'advanced', rateControl: 'vbr', bitrateKbps: 4000 })
        })
        expect(res.status).toBe(200)
        expect((await res.json()).ok).toBe(true)
        expect((await prisma.benchmarkLog.findFirstOrThrow()).hwAccel).toBe(hwAccel)
      } finally {
        restore()
      }
    })
  }
})

// ---------------------------------------------------------------------------
// GET /api/encode-profiles/benchmark/history
// ---------------------------------------------------------------------------

describe('GET /api/encode-profiles/benchmark/history', () => {
  beforeEach(async () => {
    await cleanup()
  })

  afterEach(async () => {
    await cleanup()
  })

  test('returns 200 with empty items array when table is empty', async () => {
    const res = await request('/api/encode-profiles/benchmark/history')

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toEqual({ items: [] })
  })

  test('returns profileId and profileName derived from JOIN when profile exists', async () => {
    const profile = await seedProfile('テスト')
    await seedBenchmarkLog({ profileId: profile.id })

    try {
      const res = await request('/api/encode-profiles/benchmark/history')

      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.items).toHaveLength(1)
      expect(body.items[0].profileId).toBe(profile.id)
      expect(body.items[0].profileName).toBe('テスト')
    } finally {
      await cleanupProfiles([profile.id])
    }
  })

  test('returns null profileId and profileName when no profile linked', async () => {
    await seedBenchmarkLog()

    const res = await request('/api/encode-profiles/benchmark/history')

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.items).toHaveLength(1)
    expect(body.items[0].profileId).toBeNull()
    expect(body.items[0].profileName).toBeNull()
  })

  test('SetNull on delete — profile deleted → history row has profileId: null, profileName: null', async () => {
    const profile = await seedProfile('削除テスト')
    await seedBenchmarkLog({ profileId: profile.id })

    // Delete the profile — FK onDelete: SetNull should null out profile_id in bench row.
    await prisma.encodeProfile.delete({ where: { id: profile.id } })

    const res = await request('/api/encode-profiles/benchmark/history')

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.items).toHaveLength(1)
    expect(body.items[0].profileId).toBeNull()
    expect(body.items[0].profileName).toBeNull()
  })

  test('returns 200 with 3 items; mixed profileId values round-trip', async () => {
    const profile = await seedProfile('プロファイルA')
    await seedBenchmarkLog({ profileId: null })
    await seedBenchmarkLog({ profileId: null })
    await seedBenchmarkLog({ profileId: profile.id })

    try {
      const res = await request('/api/encode-profiles/benchmark/history')

      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.items).toHaveLength(3)

      const ids = body.items.map((item: { profileId: string | null }) => item.profileId)
      expect(ids).toContain(null)
      expect(ids).toContain(profile.id)
    } finally {
      await cleanupProfiles([profile.id])
    }
  })

  test('returns items ordered by createdAt DESC (newest first)', async () => {
    const now = Date.now()
    await seedBenchmarkLog({ createdAt: new Date(now - 2000) })
    await seedBenchmarkLog({ createdAt: new Date(now - 1000) })
    await seedBenchmarkLog({ createdAt: new Date(now) })

    const res = await request('/api/encode-profiles/benchmark/history')

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.items).toHaveLength(3)

    const timestamps = body.items.map((item: { createdAt: string }) => new Date(item.createdAt).getTime())
    expect(timestamps[0]).toBeGreaterThan(timestamps[1])
    expect(timestamps[1]).toBeGreaterThan(timestamps[2])
  })

  test('returns at most 100 items when 150 rows are seeded', async () => {
    const now = Date.now()
    // Single round trip: 150 sequential inserts can exceed the 5s test timeout on slow DB hosts.
    const template = await seedBenchmarkLog({ createdAt: new Date(now) })
    const { id: _id, createdAt: _createdAt, ...base } = template
    await prisma.benchmarkLog.createMany({
      data: Array.from({ length: 149 }, (_, i) => ({ ...base, createdAt: new Date(now - (i + 1) * 1000) }))
    })

    const res = await request('/api/encode-profiles/benchmark/history')

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.items).toHaveLength(100)
  })
})
