// Real MKV recordings with text subtitle tracks for subtitle tests (callers skip when ffmpeg is not installed).
import { rm, writeFile } from 'node:fs/promises'
import { runFfmpegCapture } from '@server/lib/ffmpeg-capture'

export const HAS_FFMPEG = Bun.which('ffmpeg') !== null

const ASS = `[Script Info]
ScriptType: v4.00+
PlayResX: 960
PlayResY: 540

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Arial,36,&H0000FFFF,&H000000FF,&H00000000,&H00000000,-1,0,0,0,100,100,0,0,1,2,2,1,10,10,10,0

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,{\\pos(100,400)\\c&H00ff00&}上の行
Dialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,{\\pos(100,460)}下の行\\N<b>二行目</b>
Dialogue: 0,0:00:03.00,0:00:04.00,Default,,0,0,0,,{\\p1}m 0 0 l 100 0 100 100 0 100{\\p0}
Dialogue: 0,0:00:04.00,0:00:05.00,Default,,0,0,0,,{\\i1}次{\\i0}
`

const SRT = '1\n00:00:01,250 --> 00:00:02,750\n<i>Hello</i>\n\n'

export const ASS_CUES = [
  { startMs: 1000, endMs: 3000, text: '上の行\n下の行\n二行目' },
  { startMs: 4000, endMs: 5000, text: '次' }
]
export const SRT_CUES = [{ startMs: 1250, endMs: 2750, text: 'Hello' }]

/** Write an MKV with a video stream, an ASS track (jpn / 字幕) and an SRT track (eng, untitled). */
export async function writeSubtitledMkv(outputPath: string): Promise<void> {
  const ass = `${outputPath}.ass`
  const srt = `${outputPath}.srt`
  await Promise.all([writeFile(ass, ASS), writeFile(srt, SRT)])
  try {
    await runFfmpegCapture(
      [
        ...['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=s=64x64:r=5:d=6', '-i', ass, '-i', srt],
        ...['-map', '0:v', '-map', '1', '-map', '2', '-c:v', 'mpeg4', '-c:s:0', 'ass', '-c:s:1', 'subrip'],
        ...['-metadata:s:s:0', 'language=jpn', '-metadata:s:s:0', 'title=字幕', '-metadata:s:s:1', 'language=eng'],
        outputPath
      ],
      { timeoutMs: 20_000, maxBytes: 1024 }
    )
  } finally {
    await Promise.all([rm(ass, { force: true }), rm(srt, { force: true })])
  }
}
