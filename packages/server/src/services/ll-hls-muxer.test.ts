import { describe, expect, test } from 'bun:test'
import { LlHlsMuxer } from '@server/services/ll-hls-muxer'

function makeBox(type: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + payload.length)
  const size = out.length
  out[0] = (size >>> 24) & 0xff
  out[1] = (size >>> 16) & 0xff
  out[2] = (size >>> 8) & 0xff
  out[3] = size & 0xff
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i)
  out.set(payload, 8)
  return out
}

function makeFakeMoov(): Uint8Array {
  // Minimal mdhd with timescale=15360 and hdlr='vide' inside trak->mdia
  const mdhdPayload = new Uint8Array(24)
  // version=0, timescale at offset 12 = 15360 (0x00003c00)
  mdhdPayload[14] = 0x3c
  const hdlrPayload = new Uint8Array(12)
  hdlrPayload.set([0x76, 0x69, 0x64, 0x65], 8) // 'vide'
  const tkhdPayload = new Uint8Array(24)
  tkhdPayload[15] = 1 // track_id = 1
  const mdia = makeBox('mdia', Buffer.concat([makeBox('mdhd', mdhdPayload), makeBox('hdlr', hdlrPayload)]))
  const trak = makeBox('trak', Buffer.concat([makeBox('tkhd', tkhdPayload), mdia]))
  return makeBox('moov', trak)
}

function makeFakeMoof(independent: boolean, durationTicks = 5120): Uint8Array {
  // tfhd: flags = 0x000008 (default-sample-duration), track_id = 1, default_sample_duration = durationTicks
  const tfhdPayload = new Uint8Array(12)
  tfhdPayload[3] = 0x08
  tfhdPayload[7] = 1
  tfhdPayload[8] = (durationTicks >>> 24) & 0xff
  tfhdPayload[9] = (durationTicks >>> 16) & 0xff
  tfhdPayload[10] = (durationTicks >>> 8) & 0xff
  tfhdPayload[11] = durationTicks & 0xff

  // trun: flags = 0x000004 (first-sample-flags), sample_count = 1
  const trunPayload = new Uint8Array(12)
  trunPayload[3] = 0x04
  trunPayload[7] = 1
  // first_sample_flags: bit 16 = sample_is_non_sync_sample
  if (!independent) {
    trunPayload[9] = 0x01
  }

  const traf = makeBox('traf', Buffer.concat([makeBox('tfhd', tfhdPayload), makeBox('trun', trunPayload)]))
  return makeBox('moof', traf)
}

describe('LlHlsMuxer', () => {
  test('parses ftyp+moov init and rolls over segments on keyframe boundaries', async () => {
    const muxer = new LlHlsMuxer()
    muxer.push(makeBox('ftyp', new Uint8Array([0, 0, 0, 0])))
    muxer.push(makeFakeMoov())

    expect(muxer.getInitSegment()).not.toBeNull()

    // 6 parts × 0.333333s (5120 / 15360) = 2.0s for segment 0
    for (let i = 0; i < 6; i++) {
      muxer.push(makeFakeMoof(i === 0, 5120))
      muxer.push(makeBox('mdat', new Uint8Array([1, 2, 3, i])))
    }
    // Next keyframe rolls over segment 0 to complete and starts segment 1
    muxer.push(makeFakeMoof(true, 5120))
    muxer.push(makeBox('mdat', new Uint8Array([9, 9, 9])))

    expect(await muxer.waitForReady(100)).toBe(true)
    expect(muxer.getSegment(0)).not.toBeNull()
    expect(await muxer.getPart(0, 0)).not.toBeNull()
    expect(await muxer.getPart(1, 0)).not.toBeNull()

    const m3u8 = await muxer.getPlaylist()
    expect(m3u8).toContain('#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES')
    expect(m3u8).toContain('#EXT-X-PART-INF:PART-TARGET=')
    expect(m3u8).toContain('seg.0.m4s')
    expect(m3u8).toContain('part.1.0.m4s')
    expect(m3u8).toContain('#EXT-X-PRELOAD-HINT:TYPE=PART,URI="part.1.1.m4s"')
  })

  test('blocking playlist reload resolves as soon as requested part arrives', async () => {
    const muxer = new LlHlsMuxer()
    muxer.push(makeBox('ftyp', new Uint8Array([0, 0, 0, 0])))
    muxer.push(makeFakeMoov())
    muxer.push(makeFakeMoof(true, 5120))
    muxer.push(makeBox('mdat', new Uint8Array([1])))

    const pending = muxer.getPlaylist({ msn: 0, part: 1 })
    setTimeout(() => {
      muxer.push(makeFakeMoof(false, 5120))
      muxer.push(makeBox('mdat', new Uint8Array([2])))
    }, 30)

    const m3u8 = await pending
    expect(m3u8).toContain('part.0.1.m4s')
    expect(m3u8).toContain('#EXT-X-PRELOAD-HINT:TYPE=PART,URI="part.0.2.m4s"')
  })
})
