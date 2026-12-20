import type * as React from 'react'
import { SectHead } from '@/components/settings/settings-shared'
import { StatusChip } from '@/components/shared/status-chip'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import {
  type CodecChoice,
  type QualityChoice,
  type StreamModeChoice,
  usePlaybackPrefs
} from '@/hooks/use-playback-prefs'
import { type ThemeChoice, useTheme } from '@/hooks/use-theme'
import { cn } from '@/lib/utils'

// ─── Option picker (shared) ──────────────────────────────────────────────────

const THEME_OPTIONS: { value: ThemeChoice; label: string }[] = [
  { value: 'light', label: 'LIGHT' },
  { value: 'dark', label: 'DARK' },
  { value: 'system', label: 'AUTO' }
]

interface OptionPickerProps<T extends string> {
  ariaLabel: string
  value: T
  options: readonly { value: T; label: string }[]
  onChange: (v: T) => void
}

/**
 * The card above already shows every option + its description as a
 * breakdown row; the picker only needs to surface which one is active
 * and let the user change it. A compact Select stays out of the way,
 * works at any viewport width, and avoids the alignment juggling a
 * horizontal segment bar required.
 */
function OptionPicker<T extends string>({ ariaLabel, value, options, onChange }: OptionPickerProps<T>) {
  return (
    <Select value={value} onValueChange={(v) => onChange(v as T)}>
      <SelectTrigger size='sm' aria-label={ariaLabel} className='w-[120px]'>
        <SelectValue />
      </SelectTrigger>
      <SelectContent align='end'>
        {options.map((opt) => (
          <SelectItem key={opt.value} value={opt.value}>
            {opt.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

// ─── Display tab ─────────────────────────────────────────────────────────────

const THEME_LABELS: Record<ThemeChoice, string> = {
  light: 'ブラウザのライトテーマを適用',
  dark: 'ブラウザのダークテーマを適用',
  system: 'OS のダーク設定に追従して自動切替'
}

export function DisplayTab() {
  const { theme, setTheme } = useTheme()
  return (
    <div className='px-5 pb-10 font-sans max-[480px]:px-2.5'>
      {/* Single section today, but keep the 2-column grid so テーマ stays
          a half-width card on wide viewports instead of stretching edge
          to edge. Matches the Playback / About layout. */}
      <div className='grid grid-cols-1 items-start gap-2.5 lg:grid-cols-2'>
        <div>
          <SectHead
            action={
              <OptionPicker<ThemeChoice>
                ariaLabel='テーマ選択'
                value={theme}
                options={THEME_OPTIONS}
                onChange={setTheme}
              />
            }
          >
            テーマ
          </SectHead>
          <div className='overflow-hidden rounded-[4px] border border-border bg-card'>
            <dl className='divide-y divide-border/60 px-3.5 py-1 text-footnote'>
              {THEME_OPTIONS.map((o) => (
                <div key={o.value} className='flex h-7 items-center gap-3'>
                  <dt
                    className={cn(
                      'w-[64px] shrink-0 font-semibold',
                      theme === o.value ? 'text-primary' : 'text-muted-foreground'
                    )}
                  >
                    {o.label}
                  </dt>
                  <dd className='min-w-0 truncate text-muted-foreground'>{THEME_LABELS[o.value]}</dd>
                </div>
              ))}
            </dl>
          </div>
        </div>
      </div>
    </div>
  )
}

// ─── Playback tab ────────────────────────────────────────────────────────────

const QUALITY_OPTIONS: { value: QualityChoice; label: string; resolution: string; detail: string }[] = [
  { value: 'auto', label: 'AUTO', resolution: '可変', detail: '帯域と端末性能に応じて自動切替' },
  { value: 'high', label: 'HIGH', resolution: '1080p', detail: '地デジ相当の高画質。Wi-Fi 推奨' },
  { value: 'medium', label: 'MED', resolution: '720p', detail: '画質と帯域のバランス型。LTE でも可' },
  { value: 'low', label: 'LOW', resolution: '480p', detail: '省帯域。弱電波・モバイル回線向け' }
]

const CODEC_OPTIONS: { value: CodecChoice; label: string; detail: string }[] = [
  { value: 'auto', label: 'AUTO', detail: 'ブラウザが対応する中で最適なコーデックを自動選択' },
  { value: 'avc', label: 'AVC', detail: '最も互換性が高い。全ての環境で再生可能だが、同画質だと帯域が大きめ' },
  { value: 'hevc', label: 'HEVC', detail: 'AVC より 30-50% 省帯域。iOS/macOS Safari と対応 GPU 環境で再生可' },
  { value: 'vp9', label: 'VP9', detail: 'オープン規格で HEVC 同等の圧縮率。Chrome / Firefox / Edge で広くサポート' }
]

function Row({ title, sub, children }: { title: string; sub?: string; children: React.ReactNode }) {
  return (
    <div className='flex items-center justify-between gap-4 border-b border-border/60 px-3.5 py-3 last:border-b-0'>
      <div className='min-w-0'>
        <p className='text-body font-medium text-foreground'>{title}</p>
        {sub && <p className='mt-0.5 text-footnote text-muted-foreground'>{sub}</p>}
      </div>
      <div className='shrink-0'>{children}</div>
    </div>
  )
}

export function PlaybackTab() {
  const { prefs, update } = usePlaybackPrefs()

  return (
    <div className='px-5 pb-10 font-sans max-[480px]:px-2.5'>
      {/* Quality + codec share a row on wide screens — same grid gutter as
          Status so the settings page has a single visual rhythm. */}
      <div className='grid grid-cols-1 items-start gap-2.5 lg:grid-cols-2'>
        <div>
          <SectHead
            action={
              <OptionPicker<QualityChoice>
                ariaLabel='画質プリセット'
                value={prefs.quality}
                options={QUALITY_OPTIONS}
                onChange={(v) => update({ quality: v })}
              />
            }
          >
            画質
          </SectHead>
          <div className='overflow-hidden rounded-[4px] border border-border bg-card'>
            {/* Fixed h-7 per row so CJK glyphs in 可変 don't push the AUTO
                line taller than the ASCII-only rows below it. */}
            <dl className='divide-y divide-border/60 px-3.5 py-1 text-footnote'>
              {QUALITY_OPTIONS.map((o) => (
                <div key={o.value} className='flex h-7 items-center gap-3'>
                  <dt
                    className={cn(
                      'w-[64px] shrink-0 font-semibold',
                      prefs.quality === o.value ? 'text-primary' : 'text-muted-foreground'
                    )}
                  >
                    {o.label}
                  </dt>
                  <dd className='w-[56px] shrink-0 tabular-nums text-foreground'>{o.resolution}</dd>
                  <dd className='min-w-0 truncate text-muted-foreground'>{o.detail}</dd>
                </div>
              ))}
            </dl>
          </div>
        </div>

        <div>
          <SectHead
            action={
              <OptionPicker<CodecChoice>
                ariaLabel='コーデック'
                value={prefs.codec}
                options={CODEC_OPTIONS}
                onChange={(v) => update({ codec: v })}
              />
            }
          >
            コーデック
          </SectHead>
          <div className='overflow-hidden rounded-[4px] border border-border bg-card'>
            <dl className='divide-y divide-border/60 px-3.5 py-1 text-footnote'>
              {CODEC_OPTIONS.map((o) => (
                <div key={o.value} className='flex h-7 items-center gap-3'>
                  <dt
                    className={cn(
                      'w-[64px] shrink-0 font-semibold',
                      prefs.codec === o.value ? 'text-primary' : 'text-muted-foreground'
                    )}
                  >
                    {o.label}
                  </dt>
                  <dd className='min-w-0 truncate text-muted-foreground'>{o.detail}</dd>
                </div>
              ))}
            </dl>
          </div>
        </div>
      </div>

      {/* 再生動作 sits in the same 2-col rhythm so its card doesn't
          stretch across the full width on wide viewports. */}
      <div className='grid grid-cols-1 items-start gap-2.5 lg:grid-cols-2'>
        <div>
          <SectHead>再生動作</SectHead>
          <div className='overflow-hidden rounded-[4px] border border-border bg-card'>
            <Row title='自動再生' sub='チャンネル/録画を開いた直後に再生を開始'>
              <Switch checked={prefs.autoplay} onCheckedChange={(v) => update({ autoplay: v })} aria-label='自動再生' />
            </Row>
            <Row
              title='ライブ配信方式'
              sub='標準HLS (安定) / 低遅延HLS (1s+追従) / LL-HLS (約2s) / MPEG-TS (最短・KonomiTV方式)'
            >
              <Select
                value={prefs.streamMode}
                onValueChange={(v) => update({ streamMode: v as StreamModeChoice, lowLatency: v !== 'hls' })}
              >
                <SelectTrigger className='h-8 w-[160px] text-[0.75rem]' aria-label='ライブ配信方式'>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value='hls'>HLS (標準・安定)</SelectItem>
                  <SelectItem value='hls-low'>HLS (低遅延・追従)</SelectItem>
                  <SelectItem value='ll-hls'>LL-HLS (超低遅延)</SelectItem>
                  <SelectItem value='mpegts'>MPEG-TS (最短)</SelectItem>
                </SelectContent>
              </Select>
            </Row>
            <Row title='デフォルト音量' sub={`${Math.round(prefs.defaultVolume * 100)}%`}>
              <input
                type='range'
                min={0}
                max={100}
                step={5}
                value={Math.round(prefs.defaultVolume * 100)}
                onChange={(e) => update({ defaultVolume: Number(e.target.value) / 100 })}
                aria-label='デフォルト音量'
                className='h-[22px] w-[140px] accent-primary'
              />
            </Row>
          </div>
        </div>
      </div>

      <p className='mt-3 text-footnote text-muted-foreground'>
        ブラウザのローカルストレージに保存されます (端末ごと・アカウント同期なし)
      </p>
    </div>
  )
}

// ─── About tab ────────────────────────────────────────────────────────────────

const ABOUT_ROWS = [
  { key: 'バージョン', val: '0.1.0' },
  { key: 'コミット', val: 'dev' },
  { key: 'ビルド日時', val: '—' }
]

const LINK_ROWS = [
  { key: 'リポジトリ', val: 'GitHub', href: 'https://github.com/tkgstrator/KotoTV' },
  { key: 'ライセンス', val: 'MIT License', href: 'https://github.com/tkgstrator/KotoTV/blob/master/LICENSE' },
  { key: '説明', val: 'KotoTV — 外出先ライブ視聴', href: null }
]

export function AboutTab() {
  return (
    <div className='px-5 pb-10 font-sans max-[480px]:px-2.5'>
      <div className='grid grid-cols-1 items-start gap-2.5 lg:grid-cols-2'>
        <div>
          <SectHead>バージョン</SectHead>
          <div className='overflow-hidden rounded-[4px] border border-border bg-card'>
            <dl className='divide-y divide-border/60 px-3.5 py-1 text-footnote'>
              {ABOUT_ROWS.map(({ key, val }) => (
                <div key={key} className='flex h-7 items-center gap-3'>
                  <dt className='w-[100px] shrink-0 font-semibold text-muted-foreground'>{key}</dt>
                  <dd className='flex min-w-0 items-center gap-1.5 text-foreground'>
                    <span className='truncate'>{val}</span>
                    {key === 'バージョン' && (
                      <StatusChip variant='info' size='sm'>
                        DEV
                      </StatusChip>
                    )}
                  </dd>
                </div>
              ))}
            </dl>
          </div>
        </div>

        <div>
          <SectHead>リンク</SectHead>
          <div className='overflow-hidden rounded-[4px] border border-border bg-card'>
            <dl className='divide-y divide-border/60 px-3.5 py-1 text-footnote'>
              {LINK_ROWS.map(({ key, val, href }) => (
                <div key={key} className='flex h-7 items-center gap-3'>
                  <dt className='w-[100px] shrink-0 font-semibold text-muted-foreground'>{key}</dt>
                  <dd className='min-w-0 truncate'>
                    {href ? (
                      <a
                        href={href}
                        target='_blank'
                        rel='noopener noreferrer'
                        className='text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1'
                      >
                        {val}
                      </a>
                    ) : (
                      <span className='text-muted-foreground'>{val}</span>
                    )}
                  </dd>
                </div>
              ))}
            </dl>
          </div>
        </div>
      </div>
    </div>
  )
}
