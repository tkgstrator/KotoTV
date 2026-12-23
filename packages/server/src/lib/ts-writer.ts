// Minimal MPEG-TS writer (PSI sections and PES packets, ITU-T H.222.0) used to hand ts2ass a small,
// clean caption-only stream instead of the whole recording.

const PACKET_SIZE = 188
const PAYLOAD_SIZE = PACKET_SIZE - 4
const PTS_30 = 2 ** 30
const PTS_15 = 2 ** 15

/** CRC-32/MPEG-2. Zero over a whole section means its trailing CRC is valid. */
export function crc32Mpeg(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte << 24
    for (let bit = 0; bit < 8; bit += 1) crc = crc & 0x80000000 ? (crc << 1) ^ 0x04c11db7 : crc << 1
  }
  return crc >>> 0
}

function buildSection(tableId: number, id: number, body: readonly number[]): Uint8Array {
  const length = 5 + body.length + 4
  const head = [tableId, 0xb0 | (length >> 8), length & 0xff, id >> 8, id & 0xff, 0xc1, 0, 0, ...body]
  const crc = crc32Mpeg(Uint8Array.from(head))
  return Uint8Array.from([...head, crc >>> 24, (crc >>> 16) & 0xff, (crc >>> 8) & 0xff, crc & 0xff])
}

export function buildPat(programNumber: number, pmtPid: number): Uint8Array {
  return buildSection(0x00, 1, [programNumber >> 8, programNumber & 0xff, 0xe0 | (pmtPid >> 8), pmtPid & 0xff])
}

export type PmtStream = { type: number; pid: number; componentTag?: number }

export function buildPmt(programNumber: number, pcrPid: number, streams: readonly PmtStream[]): Uint8Array {
  const body = [0xe0 | (pcrPid >> 8), pcrPid & 0xff, 0xf0, 0]
  for (const { type, pid, componentTag } of streams) {
    // stream_identifier + ARIB data_component descriptor (0x0008: caption profile A).
    const descriptors = componentTag === undefined ? [] : [0x52, 1, componentTag, 0xfd, 3, 0x00, 0x08, 0x3d]
    body.push(type, 0xe0 | (pid >> 8), pid & 0xff, 0xf0, descriptors.length, ...descriptors)
  }
  return buildSection(0x02, programNumber, body)
}

export class TsWriter {
  private readonly packets: Uint8Array[] = []
  private readonly counters = new Map<number, number>()

  section(pid: number, section: Uint8Array): void {
    const data = new Uint8Array(Math.ceil((section.length + 1) / PAYLOAD_SIZE) * PAYLOAD_SIZE).fill(0xff)
    data[0] = 0 // pointer_field
    data.set(section, 1)
    this.write(pid, data)
  }

  pes(pid: number, streamId: number, pts: number, payload: Uint8Array): void {
    const hi = Math.floor(pts / PTS_30) & 0x07
    const mid = Math.floor(pts / PTS_15) % PTS_15
    const lo = pts % PTS_15
    const length = 8 + payload.length
    const data = new Uint8Array(6 + length)
    data.set([0, 0, 1, streamId, length >> 8, length & 0xff, 0x80, 0x80, 5])
    data.set([0x21 | (hi << 1), mid >> 7, ((mid << 1) & 0xff) | 1, lo >> 7, ((lo << 1) & 0xff) | 1], 9)
    data.set(payload, 14)
    this.write(pid, data)
  }

  bytes(): Uint8Array {
    return Buffer.concat(this.packets)
  }

  private write(pid: number, data: Uint8Array): void {
    for (let pos = 0; pos < data.length; pos += PAYLOAD_SIZE) {
      const chunk = data.subarray(pos, pos + PAYLOAD_SIZE)
      const stuffing = PAYLOAD_SIZE - chunk.length
      const counter = this.counters.get(pid) ?? 0
      this.counters.set(pid, (counter + 1) & 0x0f)
      const packet = new Uint8Array(PACKET_SIZE).fill(0xff)
      packet.set([0x47, (pos === 0 ? 0x40 : 0) | (pid >> 8), pid & 0xff, (stuffing > 0 ? 0x30 : 0x10) | counter])
      if (stuffing > 0) packet[4] = stuffing - 1
      if (stuffing > 1) packet[5] = 0
      packet.set(chunk, 4 + stuffing)
      this.packets.push(packet)
    }
  }
}
