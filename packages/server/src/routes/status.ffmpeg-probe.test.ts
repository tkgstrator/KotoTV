import { describe, expect, test } from 'bun:test'
import { runFfmpegProbe } from '@server/routes/status'

const encoder = new TextEncoder()

/** Fake subprocess: if `hang`, stdout/exited never settle until kill() is called. */
function fakeProc(opts: { hang: boolean; stdout?: string; exitCode?: number }) {
  let resolveExited: (code: number) => void = () => {}
  let closeStdout: () => void = () => {}
  const exited = new Promise<number>((resolve) => {
    resolveExited = resolve
  })
  const stdout = new ReadableStream<Uint8Array>({
    start(controller) {
      closeStdout = () => controller.close()
      if (!opts.hang) {
        controller.enqueue(encoder.encode(opts.stdout ?? ''))
        controller.close()
        resolveExited(opts.exitCode ?? 0)
      }
    }
  })
  const state = { killedWith: null as string | null }
  return {
    state,
    proc: {
      stdout,
      exited,
      kill(signal?: string) {
        state.killedWith = signal ?? 'SIGTERM'
        closeStdout()
        resolveExited(137)
      }
    }
  }
}

function withSpawn(proc: unknown, fn: () => Promise<void>): Promise<void> {
  const original = globalThis.Bun.spawn
  // biome-ignore lint/suspicious/noExplicitAny: test-only monkey-patch
  ;(globalThis.Bun as any).spawn = () => proc
  return fn().finally(() => {
    // biome-ignore lint/suspicious/noExplicitAny: test-only monkey-patch
    ;(globalThis.Bun as any).spawn = original
  })
}

describe('runFfmpegProbe', () => {
  test('kills a stalled subprocess and reports a timeout instead of hanging', async () => {
    const fake = fakeProc({ hang: true })
    await withSpawn(fake.proc, async () => {
      const started = Date.now()
      const result = await runFfmpegProbe(['-encoders'], 50)
      expect(result).toEqual({ ok: false, reason: 'timed out after 50ms' })
      expect(Date.now() - started).toBeLessThan(2_000)
      expect(fake.state.killedWith).toBe('SIGKILL')
    })
  })

  test('returns stdout on a zero exit', async () => {
    const fake = fakeProc({ hang: false, stdout: 'ffmpeg version 7.1\n', exitCode: 0 })
    await withSpawn(fake.proc, async () => {
      expect(await runFfmpegProbe(['-version'], 1_000)).toEqual({ ok: true, stdout: 'ffmpeg version 7.1\n' })
    })
  })

  test('distinguishes a non-zero exit as a failure', async () => {
    const fake = fakeProc({ hang: false, stdout: '', exitCode: 1 })
    await withSpawn(fake.proc, async () => {
      expect(await runFfmpegProbe(['-encoders'], 1_000)).toEqual({ ok: false, reason: 'exited with code 1' })
    })
  })

  test('reports not_found when spawn throws', async () => {
    const original = globalThis.Bun.spawn
    // biome-ignore lint/suspicious/noExplicitAny: test-only monkey-patch
    ;(globalThis.Bun as any).spawn = () => {
      throw new Error('ENOENT')
    }
    try {
      expect(await runFfmpegProbe(['-version'], 1_000)).toEqual({ ok: false, reason: 'not_found' })
    } finally {
      // biome-ignore lint/suspicious/noExplicitAny: test-only monkey-patch
      ;(globalThis.Bun as any).spawn = original
    }
  })
})
