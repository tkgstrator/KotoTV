// Subtitles of one encode job: ARIB captions of a `.ts` source become ASS sidecar files (MKV output
// only), subtitle streams already embedded in an MKV / MP4 source are carried over by FFmpeg.

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { extractAribCaptions } from '@server/lib/arib-caption-ass'
import {
  type EmbeddedSubtitle,
  type EncodeContainer,
  planEmbeddedSubtitles,
  type SidecarSubtitle
} from '@server/lib/encode-container'
import type { ProbeSummary } from '@server/lib/ffmpeg-encode'

export type EncodeSubtitles = {
  embedded: EmbeddedSubtitle[]
  sidecars: SidecarSubtitle[]
  /** False when the source holds subtitles the output will lack: its original must be kept. */
  complete: boolean
  cleanup: () => Promise<void>
}

const noCleanup = async () => {}

/** Rejects only when aborted (nothing is left behind); otherwise the caller must run `cleanup`. */
export async function prepareEncodeSubtitles(
  input: {
    container: EncodeContainer
    inputPath: string
    source: ProbeSummary
    /** Broadcast original kept by an earlier encode of this recording, if any. */
    originalPath?: string | null
  },
  signal: AbortSignal
): Promise<EncodeSubtitles> {
  const { container, inputPath, source, originalPath } = input
  if (!/\.ts$/i.test(inputPath)) {
    const { embedded, complete } = planEmbeddedSubtitles(container, source.subtitleCodecs ?? [])
    // An earlier encode may have kept the broadcast `.ts` precisely because its captions did not convert.
    const unverified = container === 'mkv' && !!originalPath && /\.ts$/i.test(originalPath)
    return { embedded, sidecars: [], complete: complete && !unverified, cleanup: noCleanup }
  }
  // MP4 output has never carried broadcast captions; that stays as it is.
  if (container !== 'mkv') return { embedded: [], sidecars: [], complete: true, cleanup: noCleanup }

  const workDir = await mkdtemp(path.join(tmpdir(), 'kototv-captions-')).catch(() => null)
  if (!workDir) return { embedded: [], sidecars: [], complete: false, cleanup: noCleanup }
  const cleanup = () => rm(workDir, { recursive: true, force: true }).catch(() => {})
  try {
    const { startTimeSec = null, subtitleCodecs = [] } = source
    const durationSec = source.mappedDurationSec ?? source.durationSec
    const probedStreams = subtitleCodecs.filter((codec) => codec === 'arib_caption').length
    const { tracks, complete } = await extractAribCaptions(
      { inputPath, workDir, startTimeSec, durationSec, probedStreams },
      signal
    )
    return { embedded: [], sidecars: tracks, complete, cleanup }
  } catch (err) {
    await cleanup()
    throw err
  }
}
