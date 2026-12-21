import type {
  BenchmarkRequest,
  CreateEncodeJob,
  EncodeMode,
  EncodeProfile,
  HwAccelType,
  RateControl,
  Resolution
} from '@/types/encode-profile'
import type { EncodeCodec, EncodeQuality, EncodeTiming } from '@/types/recording-rule'

export const CODEC_VALUES: readonly EncodeCodec[] = ['avc', 'hevc']
export const QUALITY_LABELS: Record<EncodeQuality, string> = { high: '高', medium: '中', low: '低' }
export const TIMING_LABELS: Record<EncodeTiming, string> = { immediate: '録画直後', idle: 'アイドル時' }

export interface HwAccelOption {
  value: HwAccelType
  /** Full descriptive label (profile dialog, hover tooltips). */
  label: string
  /** Compact label (inline summaries, profile rows, benchmark table). */
  shortLabel: string
}

export const HW_ACCEL_OPTIONS: readonly HwAccelOption[] = [
  { value: 'cpu', label: 'CPU', shortLabel: 'CPU' },
  { value: 'nvenc', label: 'NVIDIA NVENC', shortLabel: 'NVENC' },
  { value: 'qsv', label: 'Intel QSV', shortLabel: 'Intel QSV' },
  { value: 'vaapi', label: 'VA-API', shortLabel: 'VA-API' },
  { value: 'amf', label: 'AMD AMF', shortLabel: 'AMD AMF' }
]

export const HW_LABELS: Record<HwAccelType, string> = {
  cpu: 'CPU',
  nvenc: 'NVENC',
  qsv: 'Intel QSV',
  vaapi: 'VA-API',
  amf: 'AMD AMF'
}

export const HW_FULL_LABELS: Record<HwAccelType, string> = Object.fromEntries(
  HW_ACCEL_OPTIONS.map((o) => [o.value, o.label])
) as Record<HwAccelType, string>

// Codecs the hardware encoder cannot produce (no vp9_amf / vp9_nvenc in FFmpeg).
const UNSUPPORTED_CODECS: Readonly<Partial<Record<HwAccelType, readonly EncodeCodec[]>>> = {
  amf: ['vp9'],
  nvenc: ['vp9']
}

export function isCodecSupportedForHwAccel(codec: EncodeCodec, hwAccel: HwAccelType): boolean {
  return !(UNSUPPORTED_CODECS[hwAccel]?.includes(codec) ?? false)
}
export const RATE_LABELS: Record<RateControl, string> = { cbr: 'CBR', vbr: 'VBR', cqp: 'CQP' }

/** Intel QSV has no true CQP: the server maps `cqp` to ICQ (global_quality), so surface it as ICQ. */
export function rateControlLabel(hwAccel: HwAccelType, rateControl: RateControl): string {
  return hwAccel === 'qsv' && rateControl === 'cqp' ? 'ICQ' : RATE_LABELS[rateControl]
}

/** Server benchmarks only AVC / HEVC; other codecs (e.g. legacy VP9 profiles) always fail. */
export function isBenchmarkSupportedForCodec(codec: EncodeCodec): boolean {
  return codec === 'avc' || codec === 'hevc'
}

export const BENCHMARK_UNSUPPORTED_TITLE = 'VP9 プロファイルはベンチマーク非対応です'

export const HW_NOTES: Partial<Record<HwAccelType, string>> = {
  amf: 'AMD AMF は AVC / HEVC に対応（VP9 非対応）',
  qsv: 'Intel QSV は Linux (/dev/dri) または Windows で利用可能。CQP モードは Intel QSV の ICQ として動作します'
}
export const RESOLUTION_LABELS: Record<Resolution, string> = { hd1080: '1080p', hd720: '720p', sd480: '480p' }

// Picking a simple-mode preset writes these concrete values into the advanced
// fields so the profile always persists the resolved rateControl / bitrate /
// qp, regardless of which mode the user edited in.
export const QUALITY_PRESETS: Record<
  EncodeQuality,
  { rateControl: RateControl; bitrateKbps: number; qpValue: number }
> = {
  high: { rateControl: 'vbr', bitrateKbps: 6000, qpValue: 20 },
  medium: { rateControl: 'vbr', bitrateKbps: 3000, qpValue: 23 },
  low: { rateControl: 'vbr', bitrateKbps: 1500, qpValue: 28 }
}

export const TOGGLE_ON_CLS =
  'data-[state=on]:border-primary data-[state=on]:bg-primary data-[state=on]:text-primary-foreground data-[state=on]:hover:bg-primary/90 data-[state=on]:hover:text-primary-foreground'

export interface ProfileDraft {
  name: string
  mode: EncodeMode
  codec: EncodeCodec
  quality: EncodeQuality
  timing: EncodeTiming
  hwAccel: HwAccelType
  rateControl: RateControl
  bitrateKbps: number
  qpValue: number
  isDefault: boolean
  keepOriginalResolution: boolean
  resolution: Resolution
  /** Phase 2: delete the original media once the post-recording encode succeeds. */
  deleteOriginal: boolean
}

export const EMPTY_DRAFT: ProfileDraft = {
  name: '',
  mode: 'simple',
  codec: 'avc',
  quality: 'medium',
  timing: 'immediate',
  hwAccel: 'cpu',
  rateControl: 'vbr',
  bitrateKbps: 4000,
  qpValue: 23,
  isDefault: false,
  keepOriginalResolution: true,
  resolution: 'hd720',
  deleteOriginal: false
}

/** Switching to a backend that cannot encode the current codec falls back to AVC. */
export function withHwAccel(
  draft: ProfileDraft,
  hwAccel: HwAccelType
): { draft: ProfileDraft; codecAutoSwitched: boolean } {
  if (!isCodecSupportedForHwAccel(draft.codec, hwAccel)) {
    return { draft: { ...draft, hwAccel, codec: 'avc' }, codecAutoSwitched: true }
  }
  return { draft: { ...draft, hwAccel }, codecAutoSwitched: false }
}

/** Keeps 'vp9' visible when editing a legacy VP9 profile while defaulting new profiles to AVC/HEVC. */
export function visibleCodecsForDraft(codec: EncodeCodec): readonly EncodeCodec[] {
  return codec === 'vp9' ? ['avc', 'hevc', 'vp9'] : CODEC_VALUES
}

export function toDraft(profile: EncodeProfile): ProfileDraft {
  return {
    name: profile.name,
    mode: profile.mode,
    codec: profile.codec,
    quality: profile.quality,
    timing: profile.timing,
    hwAccel: profile.hwAccel,
    rateControl: profile.rateControl,
    bitrateKbps: profile.bitrateKbps,
    qpValue: profile.qpValue,
    isDefault: profile.isDefault,
    keepOriginalResolution: profile.keepOriginalResolution,
    resolution: profile.resolution,
    // Pre-Phase-2 servers omit the field.
    deleteOriginal: profile.deleteOriginal ?? false
  }
}

/** Benchmarks only exercise the encoder settings — name / default / deleteOriginal are irrelevant. */
export function toBenchmarkRequest(d: ProfileDraft | EncodeProfile, profileId?: string): BenchmarkRequest {
  return {
    codec: d.codec,
    quality: d.quality,
    timing: d.timing,
    hwAccel: d.hwAccel,
    mode: d.mode,
    rateControl: d.rateControl,
    bitrateKbps: d.bitrateKbps,
    qpValue: d.qpValue,
    keepOriginalResolution: d.keepOriginalResolution,
    resolution: d.resolution,
    ...(profileId !== undefined ? { profileId } : {})
  }
}

/** `HEVC · 中 · アイドル時` style one-line summary of a profile's encoder settings. */
export function profileSummary(p: EncodeProfile): string {
  const rate =
    p.mode === 'simple'
      ? QUALITY_LABELS[p.quality]
      : p.rateControl === 'cqp'
        ? `${rateControlLabel(p.hwAccel, 'cqp')} ${p.qpValue}`
        : `${RATE_LABELS[p.rateControl]} ${p.bitrateKbps}kbps`
  return [p.codec.toUpperCase(), rate, TIMING_LABELS[p.timing], HW_LABELS[p.hwAccel]].join(' · ')
}

interface EncodeRequestInput {
  profilesPending: boolean
  profilesError: boolean
  selected: Pick<EncodeProfile, 'id'> | null
  timing: EncodeTiming
  deleteOriginal: boolean
}

/** Explicit encode request body, or null when submission must stay disabled. */
export function buildEncodeRequest({
  profilesPending,
  profilesError,
  selected,
  timing,
  deleteOriginal
}: EncodeRequestInput): Required<CreateEncodeJob> | null {
  if (profilesPending || profilesError || !selected) return null
  return { profileId: selected.id, timing, deleteOriginal }
}
