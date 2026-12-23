// Test-only: synthetic ARIB caption PES payloads and recordings.
import { buildPat, buildPmt, TsWriter } from '@server/lib/ts-writer'
import {
  ARIBB24CharacterToken,
  ARIBB24ClearScreenToken,
  type ARIBB24DataUnit,
  ARIBB24DRCSToken,
  ARIBB24JapaneseJIS8Encoder,
  muxDatagroup,
  muxIndependentPES
} from 'aribb24.js'

const wrap = (data: ArrayBufferLike) =>
  new Uint8Array(muxIndependentPES({ tag: 'Caption', data: new Uint8Array(data) }))

export function managementPayload(languages: readonly string[]): Uint8Array {
  return wrap(
    muxDatagroup({
      tag: 'CaptionManagement',
      group: 0,
      timeControlMode: 0,
      units: [],
      languages: languages.map((iso, lang) => ({
        lang,
        iso_639_language_code: iso,
        displayMode: 0,
        format: 8,
        TCS: 0,
        rollup: 0
      }))
    })
  )
}

function statement(lang: number, units: ARIBB24DataUnit[]): Uint8Array {
  return wrap(muxDatagroup({ tag: 'CaptionStatement', group: 0, lang, timeControlMode: 0, units }))
}

/** Clears the screen, then draws `text` ('' only clears). */
export function statementPayload(lang: number, text: string): Uint8Array {
  const tokens = [ARIBB24ClearScreenToken.from(), ...[...text].map((c) => ARIBB24CharacterToken.from(c))]
  return statement(lang, new ARIBB24JapaneseJIS8Encoder().encode(tokens))
}

/** Draws one broadcaster-defined glyph, which ASS text can only approximate. */
export function drcsStatementPayload(lang: number): Uint8Array {
  const glyph = ARIBB24DRCSToken.from(36, 36, 2, new ArrayBuffer((36 * 36 * 2) / 8))
  return statement(lang, new ARIBB24JapaneseJIS8Encoder().encode([ARIBB24ClearScreenToken.from(), glyph]))
}

/** Well-framed statement whose content (an undefined ESC sequence) makes ts2ass exit. */
export function brokenStatementPayload(lang: number): Uint8Array {
  return statement(lang, [{ tag: 'Statement', data: Uint8Array.from([0x1b, 0x01, 0x41]) }])
}

export type TimedPayload = { pts: number; payload: Uint8Array }

/**
 * Splice captions into an FFmpeg-muxed TS (default PIDs: PMT 0x1000, video 0x100, audio 0x101...),
 * replacing its PAT / PMT with ones that announce the caption stream.
 */
export function spliceCaptions(av: Uint8Array, audioTracks: number, captions: readonly TimedPayload[]): Uint8Array {
  const audio = Array.from({ length: audioTracks }, (_, i) => ({ type: 0x0f, pid: 0x101 + i }))
  const head = new TsWriter()
  head.section(0, buildPat(1, 0x1000))
  head.section(
    0x1000,
    buildPmt(1, 0x100, [{ type: 0x02, pid: 0x100 }, ...audio, { type: 0x06, pid: 0x130, componentTag: 0x30 }])
  )
  const packets: Uint8Array[] = []
  for (let pos = 0; pos + 188 <= av.length; pos += 188) {
    const pid = (((av[pos + 1] as number) & 0x1f) << 8) | (av[pos + 2] as number)
    if (pid !== 0 && pid !== 0x11 && pid !== 0x1000) packets.push(av.subarray(pos, pos + 188))
  }
  const caption = new TsWriter()
  for (const c of captions) caption.pes(0x130, 0xbd, c.pts, c.payload)
  // Captions sit in the middle of the file; players and ts2ass rely on PTS only.
  const middle = Math.floor(packets.length / 2)
  return Buffer.concat([head.bytes(), ...packets.slice(0, middle), caption.bytes(), ...packets.slice(middle)])
}
