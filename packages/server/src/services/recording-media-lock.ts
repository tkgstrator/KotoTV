// Per-recording async mutex serializing media mutations: the final encode swap commit
// (rename + DB CAS) and recording deletion. NEVER hold it across FFmpeg execution or any other
// long-running work — only around the short critical section that touches files + rows.

const tails = new Map<string, Promise<void>>()

/** Run `fn` exclusively for `recordingId` (FIFO). The lock is released even when `fn` throws. */
export async function withRecordingMediaLock<T>(recordingId: string, fn: () => Promise<T>): Promise<T> {
  const previous = tails.get(recordingId) ?? Promise.resolve()
  let release: () => void = () => {}
  const current = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = previous.then(() => current)
  tails.set(recordingId, tail)
  await previous
  try {
    return await fn()
  } finally {
    release()
    // Drop the map entry once no later waiter has chained behind us (bounded memory).
    if (tails.get(recordingId) === tail) tails.delete(recordingId)
  }
}

/** True while some caller holds or waits for the media lock of `recordingId`. */
export function isRecordingMediaLocked(recordingId: string): boolean {
  return tails.has(recordingId)
}
