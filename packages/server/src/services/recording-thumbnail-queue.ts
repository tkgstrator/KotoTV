// Thumbnail extraction infrastructure: bounded priority semaphore, FFmpeg process execution with
// timeout/abort escalation, and tracking of live processes / temp files for shutdown-safe cleanup.

import { open, rm, stat } from 'node:fs/promises'

const MAX_CONCURRENT_FFMPEG = 2
const MAX_PENDING_QUEUE = 16
export const KILL_ESCALATION_MS = 1_000
const STDERR_RING_LINES = 20

export type ThumbnailPriority = 'interactive' | 'background'

export interface ThumbnailProcess {
  readonly exited: Promise<number>
  readonly stderr: ReadableStream<Uint8Array> | null | undefined
  kill(signal?: NodeJS.Signals | number): void
}

export interface AttemptResult {
  exitCode: number | null
  timedOut: boolean
  aborted: boolean
  stderr: string
}

// ---------------------------------------------------------------------------
// Module state
// ---------------------------------------------------------------------------

let stopped = false
const activeProcs = new Set<ThumbnailProcess>()
const activeTempFiles = new Set<string>()

type Waiter = { priority: ThumbnailPriority; resolve: (release: (() => void) | null) => void }
let runningJobs = 0
const waitQueue: Waiter[] = []

export function isThumbnailQueueStopped(): boolean {
  return stopped
}

export function setThumbnailQueueStopped(value: boolean): void {
  stopped = value
  if (value) rejectAllWaiters()
}

/** True when `filePath` is a temp file owned by an in-flight thumbnail extraction. */
export function isActiveTempFile(filePath: string): boolean {
  return activeTempFiles.has(filePath)
}

export function trackTempFile(filePath: string): void {
  activeTempFiles.add(filePath)
}

export function untrackTempFile(filePath: string): void {
  activeTempFiles.delete(filePath)
}

// ---------------------------------------------------------------------------
// Concurrency: bounded priority semaphore
// ---------------------------------------------------------------------------

function makeRelease(): () => void {
  let released = false
  return () => {
    if (released) return
    released = true
    const next = waitQueue.shift()
    if (next) {
      // Hand the slot over directly; runningJobs stays the same.
      next.resolve(makeRelease())
    } else {
      runningJobs -= 1
    }
  }
}

/** Acquire an FFmpeg slot. Resolves null when stopped or the queue is full. */
export function acquireSlot(priority: ThumbnailPriority): Promise<(() => void) | null> {
  if (stopped) return Promise.resolve(null)
  if (runningJobs < MAX_CONCURRENT_FFMPEG) {
    runningJobs += 1
    return Promise.resolve(makeRelease())
  }
  if (waitQueue.length >= MAX_PENDING_QUEUE) return Promise.resolve(null)
  return new Promise((resolve) => {
    const waiter: Waiter = { priority, resolve }
    if (priority === 'interactive') {
      const firstBackground = waitQueue.findIndex((w) => w.priority === 'background')
      if (firstBackground === -1) waitQueue.push(waiter)
      else waitQueue.splice(firstBackground, 0, waiter)
    } else {
      waitQueue.push(waiter)
    }
  })
}

export function rejectAllWaiters(): void {
  for (const waiter of waitQueue.splice(0)) waiter.resolve(null)
}

// ---------------------------------------------------------------------------
// FFmpeg execution
// ---------------------------------------------------------------------------

async function drainStderr(stream: ReadableStream<Uint8Array> | null | undefined, ring: string[]): Promise<void> {
  if (!stream) return
  const decoder = new TextDecoder()
  let partial = ''
  const push = (line: string) => {
    if (line.length === 0) return
    ring.push(line)
    if (ring.length > STDERR_RING_LINES) ring.shift()
  }
  const reader = stream.getReader()
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      partial += decoder.decode(value, { stream: true })
      const lines = partial.split(/\r?\n/)
      partial = lines.pop() ?? ''
      for (const line of lines) push(line)
    }
    partial += decoder.decode()
  } catch {
    // stream torn down on kill
  } finally {
    reader.releaseLock()
  }
  push(partial)
}

function safeKill(proc: ThumbnailProcess, signal: NodeJS.Signals): void {
  try {
    proc.kill(signal)
  } catch {
    // already exited
  }
}

/** Run one FFmpeg invocation; SIGTERM -> SIGKILL on timeout or abort. Never rejects. */
export async function runFfmpegAttempt(
  spawn: (cmd: string[]) => ThumbnailProcess,
  args: string[],
  timeoutMs: number,
  signal: AbortSignal
): Promise<AttemptResult> {
  let proc: ThumbnailProcess
  try {
    proc = spawn(['ffmpeg', ...args])
  } catch (err) {
    return { exitCode: null, timedOut: false, aborted: false, stderr: String(err) }
  }
  activeProcs.add(proc)

  const ring: string[] = []
  // Continuous drain prevents the child blocking on a full stderr pipe.
  const drained = drainStderr(proc.stderr, ring)

  let timedOut = false
  let aborted = false
  let killTimer: ReturnType<typeof setTimeout> | null = null
  const terminate = () => {
    if (killTimer) return
    safeKill(proc, 'SIGTERM')
    killTimer = setTimeout(() => safeKill(proc, 'SIGKILL'), KILL_ESCALATION_MS)
    killTimer.unref?.()
  }
  const timer = setTimeout(() => {
    timedOut = true
    terminate()
  }, timeoutMs)
  timer.unref?.()
  const onAbort = () => {
    aborted = true
    terminate()
  }
  if (signal.aborted) onAbort()
  else signal.addEventListener('abort', onAbort, { once: true })

  let exitCode: number | null = null
  try {
    exitCode = await proc.exited
    await Promise.race([drained, Bun.sleep(KILL_ESCALATION_MS)])
  } catch {
    exitCode = null
  } finally {
    clearTimeout(timer)
    if (killTimer) clearTimeout(killTimer)
    signal.removeEventListener('abort', onAbort)
    activeProcs.delete(proc)
  }
  return { exitCode, timedOut, aborted, stderr: ring.join('\n') }
}

export async function isNonEmptyJpeg(filePath: string): Promise<boolean> {
  try {
    if ((await stat(filePath)).size <= 0) return false
    const fh = await open(filePath, 'r')
    try {
      const buf = Buffer.alloc(2)
      const { bytesRead } = await fh.read(buf, 0, 2, 0)
      return bytesRead === 2 && buf[0] === 0xff && buf[1] === 0xd8
    } finally {
      await fh.close()
    }
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Shutdown & test helpers
// ---------------------------------------------------------------------------

/** SIGTERM every live FFmpeg process; returns a timer that escalates to SIGKILL. */
export function terminateAllProcesses(): ReturnType<typeof setTimeout> {
  for (const proc of activeProcs) safeKill(proc, 'SIGTERM')
  const escalate = setTimeout(() => {
    for (const proc of activeProcs) safeKill(proc, 'SIGKILL')
  }, KILL_ESCALATION_MS)
  escalate.unref?.()
  return escalate
}

export async function removeAllTempFiles(): Promise<void> {
  await Promise.allSettled([...activeTempFiles].map((p) => rm(p, { force: true })))
  activeTempFiles.clear()
}

export function _resetThumbnailQueueForTests(): void {
  rejectAllWaiters()
  stopped = false
  activeProcs.clear()
  activeTempFiles.clear()
  runningJobs = 0
}

export function thumbnailQueueState(): { running: number; queued: number } {
  return { running: runningJobs, queued: waitQueue.length }
}
