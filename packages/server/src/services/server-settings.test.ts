// DB-backed unit tests for the persisted server settings cache (server-settings.ts): range checks,
// the `writeVersion` stale-read fence, failed-load retry and write-queue recovery after a rejected upsert.
// Prisma calls are paused / failed deterministically with spies; the developer's real row is preserved.
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { env } from '@server/lib/config'
import { prisma } from '@server/lib/prisma'
import {
  _resetServerSettingsForTests,
  ENCODE_CONCURRENCY_KEY,
  ensureServerSettingsLoaded,
  getEncodeConcurrency,
  isServerSettingsLoaded,
  loadServerSettings,
  setEncodeConcurrency
} from '@server/services/server-settings'

const originalConcurrency = env.ENCODE_CONCURRENCY
let savedRow: { value: string } | null = null

const storedRow = () => prisma.serverSetting.findUnique({ where: { key: ENCODE_CONCURRENCY_KEY } })
const clearRow = () => prisma.serverSetting.deleteMany({ where: { key: ENCODE_CONCURRENCY_KEY } })

type Deferred = { release: () => void; promise: Promise<void> }
function deferred(): Deferred {
  let release = () => {}
  const promise = new Promise<void>((r) => {
    release = r
  })
  return { release, promise }
}

describe('server settings', () => {
  beforeAll(async () => {
    savedRow = await storedRow()
  })

  beforeEach(async () => {
    env.ENCODE_CONCURRENCY = 2
    await clearRow()
    _resetServerSettingsForTests()
  })

  afterAll(async () => {
    await clearRow()
    if (savedRow) await prisma.serverSetting.create({ data: { key: ENCODE_CONCURRENCY_KEY, value: savedRow.value } })
    env.ENCODE_CONCURRENCY = originalConcurrency
    _resetServerSettingsForTests()
  })

  test('setEncodeConcurrency rejects out-of-range values without touching the DB', async () => {
    for (const v of [0, 9, 1.5, Number.NaN]) {
      await expect(setEncodeConcurrency(v)).rejects.toBeInstanceOf(RangeError)
    }
    expect(await storedRow()).toBeNull()
  })

  test('a stale in-flight reload never overwrites a newer write (writeVersion fence)', async () => {
    await prisma.serverSetting.create({ data: { key: ENCODE_CONCURRENCY_KEY, value: '3' } })
    await loadServerSettings()
    const readDone = deferred()
    const resumeRead = deferred()
    const findUnique = prisma.serverSetting.findUnique.bind(prisma.serverSetting)
    let staleValue: string | undefined
    const spy = spyOn(prisma.serverSetting, 'findUnique').mockImplementationOnce((async (args: never) => {
      const row = await findUnique(args)
      staleValue = row?.value
      readDone.release()
      await resumeRead.promise
      return row
    }) as never)
    try {
      // The cache is primed, so the write below does not join (and wait for) this reload.
      const reload = loadServerSettings()
      await readDone.promise
      expect(staleValue).toBe('3')
      expect(await setEncodeConcurrency(6)).toEqual({ concurrency: 6, previous: 3 })
      resumeRead.release()
      await reload
      expect(spy).toHaveBeenCalledTimes(1)
      expect(getEncodeConcurrency()).toBe(6)
      expect((await storedRow())?.value).toBe('6')
    } finally {
      spy.mockRestore()
    }
  })

  test('a failed load leaves the cache unloaded and is retried by the next caller', async () => {
    await prisma.serverSetting.create({ data: { key: ENCODE_CONCURRENCY_KEY, value: '5' } })
    const spy = spyOn(prisma.serverSetting, 'findUnique').mockRejectedValueOnce(new Error('db down'))
    try {
      await expect(loadServerSettings()).rejects.toThrow('db down')
      expect(isServerSettingsLoaded()).toBe(false)
      expect(getEncodeConcurrency()).toBe(2)
      await ensureServerSettingsLoaded()
      expect(spy).toHaveBeenCalledTimes(2)
      expect(isServerSettingsLoaded()).toBe(true)
      expect(getEncodeConcurrency()).toBe(5)
    } finally {
      spy.mockRestore()
    }
  })

  test('a write queued behind a rejected upsert still succeeds; DB and cache agree', async () => {
    await prisma.serverSetting.create({ data: { key: ENCODE_CONCURRENCY_KEY, value: '3' } })
    await loadServerSettings()
    const spy = spyOn(prisma.serverSetting, 'upsert').mockRejectedValueOnce(new Error('write failed'))
    try {
      const failed = setEncodeConcurrency(5)
      const next = setEncodeConcurrency(7)
      await expect(failed).rejects.toThrow('write failed')
      expect(await next).toEqual({ concurrency: 7, previous: 3 })
      expect(getEncodeConcurrency()).toBe(7)
      expect((await storedRow())?.value).toBe('7')
    } finally {
      spy.mockRestore()
    }
  })
})
