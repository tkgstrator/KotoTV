import { describe, expect, test } from 'bun:test'
import { MpegtsHub } from '@server/services/mpegts-hub'

/** Build `packets` aligned TS packets (sync byte every 188 bytes). */
function tsChunk(packets: number): Uint8Array {
  const buf = new Uint8Array(packets * 188)
  for (let i = 0; i < packets; i++) buf[i * 188] = 0x47
  return buf
}

describe('MpegtsHub backpressure', () => {
  test('fast subscriber receives everything while a stalled one is errored without affecting it', async () => {
    const hub = new MpegtsHub({ highWaterMarkBytes: 64 * 1024 })
    const fast = hub.subscribe().getReader()
    const slow = hub.subscribe().getReader() // never read -> queue fills
    expect(hub.getSubscriberCount()).toBe(2)

    const chunk = tsChunk(100) // 18_800 bytes
    let received = 0
    for (let i = 0; i < 10; i++) {
      hub.push(chunk)
      const r = await fast.read()
      received += r.value?.byteLength ?? 0
    }

    expect(received).toBe(10 * chunk.byteLength)
    expect(hub.getSubscriberCount()).toBe(1)
    expect(hub.getDroppedCount()).toBe(1)
    await expect(slow.read()).rejects.toThrow('slow_consumer')
    hub.close()
  })

  test('drops a subscriber whose remaining capacity is smaller than the next chunk', () => {
    const hub = new MpegtsHub({ highWaterMarkBytes: 20_000 })
    hub.subscribe().getReader()
    hub.push(tsChunk(100)) // 18_800 fits; 1_200 remains
    expect(hub.getSubscriberCount()).toBe(1)
    hub.push(tsChunk(100)) // does not fit
    expect(hub.getSubscriberCount()).toBe(0)
    expect(hub.getDroppedCount()).toBe(1)
    hub.close()
  })

  test('rejects a late joiner whose initial tail exceeds the budget', async () => {
    const hub = new MpegtsHub({ highWaterMarkBytes: 1024 })
    hub.push(tsChunk(100))
    const reader = hub.subscribe().getReader()
    await expect(reader.read()).rejects.toThrow('slow_consumer')
    expect(hub.getSubscriberCount()).toBe(0)
    expect(hub.getDroppedCount()).toBe(1)
    hub.close()
  })

  test('late joiner gets an aligned tail replay', async () => {
    const hub = new MpegtsHub()
    hub.push(tsChunk(200))
    const reader = hub.subscribe().getReader()
    const first = await reader.read()
    expect(first.value?.[0]).toBe(0x47)
    expect(first.value?.byteLength).toBeGreaterThan(0)
    hub.close()
  })

  test('close() ends streams cleanly and clears activity timers', async () => {
    const hub = new MpegtsHub()
    const reader = hub.subscribe(() => {}).getReader()
    hub.close()
    expect((await reader.read()).done).toBe(true)
    expect(hub.getSubscriberCount()).toBe(0)
  })

  test('activity timer fires while subscribed and stops after cancel / slow-drop', async () => {
    const realSetInterval = globalThis.setInterval
    const realClearInterval = globalThis.clearInterval
    const active = new Set<unknown>()
    globalThis.setInterval = ((fn: () => void, ms?: number) => {
      const t = realSetInterval(fn, ms)
      active.add(t)
      return t
    }) as typeof setInterval
    globalThis.clearInterval = ((t: Parameters<typeof clearInterval>[0]) => {
      active.delete(t)
      realClearInterval(t)
    }) as typeof clearInterval
    try {
      const hub = new MpegtsHub({ highWaterMarkBytes: 20_000 })
      const cancelled = hub.subscribe(() => {})
      const cancelReader = cancelled.getReader()
      hub.subscribe(() => {}).getReader() // will be dropped as slow
      expect(active.size).toBe(2)

      await cancelReader.cancel()
      expect(active.size).toBe(1)

      hub.push(tsChunk(100))
      hub.push(tsChunk(100))
      expect(active.size).toBe(0)
      hub.close()
    } finally {
      globalThis.setInterval = realSetInterval
      globalThis.clearInterval = realClearInterval
    }
  })

  test('waitForReady resolves once enough bytes were pushed', async () => {
    const hub = new MpegtsHub()
    const ready = hub.waitForReady(1_000)
    hub.push(tsChunk(100))
    expect(await ready).toBe(true)
    hub.close()
  })
})
