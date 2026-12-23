import { describe, expect, test } from 'bun:test'
import {
  EMPTY_DRAFT,
  HW_ACCEL_OPTIONS,
  HW_FULL_LABELS,
  HW_LABELS,
  isBenchmarkSupportedForCodec,
  isCodecSupportedForHwAccel,
  profileSummary,
  visibleCodecsForDraft,
  withHwAccel
} from '@/lib/encode-profile-options'
import type { EncodeProfile, HwAccelType } from '@/types/encode-profile'

const ALL: HwAccelType[] = ['cpu', 'nvenc', 'qsv', 'vaapi', 'amf']

function profile(over: Partial<EncodeProfile>): EncodeProfile {
  return {
    id: 'p1',
    name: 'test',
    mode: 'advanced',
    codec: 'hevc',
    quality: 'medium',
    timing: 'idle',
    hwAccel: 'cpu',
    rateControl: 'vbr',
    bitrateKbps: 3000,
    qpValue: 23,
    isDefault: false,
    keepOriginalResolution: true,
    resolution: 'hd720',
    deleteOriginal: false,
    createdAt: '',
    updatedAt: '',
    ...over
  }
}

describe('HW option tables', () => {
  test('options cover all backends in order with non-empty labels', () => {
    expect(HW_ACCEL_OPTIONS.map((o) => o.value)).toEqual(ALL)
    for (const o of HW_ACCEL_OPTIONS) {
      expect(o.label.length).toBeGreaterThan(0)
      expect(o.shortLabel.length).toBeGreaterThan(0)
    }
  })

  test('HW_LABELS and HW_FULL_LABELS have entries for every backend', () => {
    for (const h of ALL) {
      expect(HW_LABELS[h]).toBeTruthy()
      expect(HW_FULL_LABELS[h]).toBeTruthy()
    }
    expect(HW_LABELS.qsv).toBe('Intel QSV')
    expect(HW_FULL_LABELS.qsv).toBe('Intel QSV')
  })

  test('compact labels match option shortLabels', () => {
    for (const o of HW_ACCEL_OPTIONS) expect(HW_LABELS[o.value]).toBe(o.shortLabel)
  })
})

describe('isCodecSupportedForHwAccel', () => {
  test('vp9 is unsupported on amf and nvenc, supported elsewhere', () => {
    expect(isCodecSupportedForHwAccel('vp9', 'amf')).toBe(false)
    expect(isCodecSupportedForHwAccel('vp9', 'nvenc')).toBe(false)
    expect(isCodecSupportedForHwAccel('vp9', 'qsv')).toBe(true)
    expect(isCodecSupportedForHwAccel('vp9', 'cpu')).toBe(true)
    expect(isCodecSupportedForHwAccel('vp9', 'vaapi')).toBe(true)
  })

  test('avc and hevc are supported on every backend', () => {
    for (const h of ALL) {
      expect(isCodecSupportedForHwAccel('avc', h)).toBe(true)
      expect(isCodecSupportedForHwAccel('hevc', h)).toBe(true)
    }
  })
})

describe('withHwAccel', () => {
  test('vp9 draft switching to amf falls back to avc', () => {
    const res = withHwAccel({ ...EMPTY_DRAFT, codec: 'vp9' }, 'amf')
    expect(res.codecAutoSwitched).toBe(true)
    expect(res.draft.codec).toBe('avc')
    expect(res.draft.hwAccel).toBe('amf')
  })

  test('vp9 draft switching to qsv keeps vp9', () => {
    const res = withHwAccel({ ...EMPTY_DRAFT, codec: 'vp9' }, 'qsv')
    expect(res.codecAutoSwitched).toBe(false)
    expect(res.draft.codec).toBe('vp9')
  })

  test('avc / hevc drafts keep their codec on every backend', () => {
    for (const codec of ['avc', 'hevc'] as const) {
      for (const h of ALL) {
        const res = withHwAccel({ ...EMPTY_DRAFT, codec }, h)
        expect(res.codecAutoSwitched).toBe(false)
        expect(res.draft.codec).toBe(codec)
        expect(res.draft.hwAccel).toBe(h)
      }
    }
  })
})

describe('visibleCodecsForDraft', () => {
  test('hides vp9 unless the draft already uses it', () => {
    expect(visibleCodecsForDraft('avc')).toEqual(['avc', 'hevc'])
    expect(visibleCodecsForDraft('vp9')).toEqual(['avc', 'hevc', 'vp9'])
  })
})

describe('profileSummary', () => {
  test('formats qsv and amf profiles', () => {
    expect(profileSummary(profile({ hwAccel: 'qsv' }))).toBe('HEVC · VBR 3000kbps · アイドル時 · Intel QSV')
    expect(profileSummary(profile({ hwAccel: 'amf', codec: 'avc', rateControl: 'cqp' }))).toBe(
      'AVC · CQP 23 · アイドル時 · AMD AMF'
    )
  })

  test('shows ICQ for qsv + cqp only', () => {
    expect(profileSummary(profile({ hwAccel: 'qsv', rateControl: 'cqp' }))).toBe(
      'HEVC · ICQ 23 · アイドル時 · Intel QSV'
    )
    expect(profileSummary(profile({ hwAccel: 'nvenc', rateControl: 'cqp' }))).toContain('CQP 23')
  })
})

describe('isBenchmarkSupportedForCodec', () => {
  test('supports avc and hevc only', () => {
    expect(isBenchmarkSupportedForCodec('avc')).toBe(true)
    expect(isBenchmarkSupportedForCodec('hevc')).toBe(true)
    expect(isBenchmarkSupportedForCodec('vp9')).toBe(false)
  })
})
