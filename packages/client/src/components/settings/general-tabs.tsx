import { RefreshCw } from 'lucide-react'
import type * as React from 'react'
import { SectHead } from '@/components/settings/settings-shared'
import { StatusChip } from '@/components/shared/status-chip'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { type ThemeChoice, useTheme } from '@/hooks/use-theme'
import { useServerVersion, useVersionCheck } from '@/hooks/use-version-check'
import { cn } from '@/lib/utils'

// ─── Shared key/value list ───────────────────────────────────────────────────

/** Single-layer key/value card: one bordered surface, hairline rows inside. */
function KeyValueCard({ children }: { children: React.ReactNode }) {
  return (
    <div className='overflow-hidden rounded-lg border border-border bg-card'>
      <dl className='divide-y divide-border/60 px-4 py-1 text-footnote'>{children}</dl>
    </div>
  )
}

function KeyValueRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className='flex min-h-9 items-center gap-3 py-1.5'>
      <dt className='w-[112px] shrink-0 font-semibold text-muted-foreground'>{label}</dt>
      <dd className='flex min-w-0 flex-1 items-center gap-1.5 text-foreground'>{children}</dd>
    </div>
  )
}

// ─── Display tab ─────────────────────────────────────────────────────────────

const THEME_OPTIONS: { value: ThemeChoice; label: string; detail: string }[] = [
  { value: 'light', label: 'LIGHT', detail: 'ブラウザのライトテーマを適用' },
  { value: 'dark', label: 'DARK', detail: 'ブラウザのダークテーマを適用' },
  { value: 'system', label: 'AUTO', detail: 'OS のダーク設定に追従して自動切替' }
]

export function DisplayTab() {
  const { theme, setTheme } = useTheme()
  return (
    <div className='px-4 pb-10 font-sans sm:px-6'>
      <div className='grid grid-cols-1 items-start gap-x-6 lg:grid-cols-2'>
        <div>
          <SectHead
            action={
              <Select value={theme} onValueChange={(v) => setTheme(v as ThemeChoice)}>
                <SelectTrigger size='sm' aria-label='テーマ選択' className='w-[120px]'>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent align='end'>
                  {THEME_OPTIONS.map((opt) => (
                    <SelectItem key={opt.value} value={opt.value}>
                      {opt.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            }
          >
            テーマ
          </SectHead>
          <KeyValueCard>
            {THEME_OPTIONS.map((o) => (
              <div key={o.value} className='flex min-h-9 items-center gap-3 py-1.5'>
                <dt
                  className={cn(
                    'w-[64px] shrink-0 font-semibold',
                    theme === o.value ? 'text-primary' : 'text-muted-foreground'
                  )}
                >
                  {o.label}
                </dt>
                <dd className='min-w-0 truncate text-muted-foreground'>{o.detail}</dd>
              </div>
            ))}
          </KeyValueCard>
          <p className='mt-2 text-footnote text-muted-foreground'>
            この端末のブラウザにのみ保存されます。上部バーのボタンでも切り替えられます。
          </p>
        </div>
      </div>
    </div>
  )
}

// ─── About tab ────────────────────────────────────────────────────────────────

const LINK_ROWS = [
  { key: 'リポジトリ', val: 'GitHub', href: 'https://github.com/tkgstrator/KotoTV' },
  { key: 'ライセンス', val: 'MIT License', href: 'https://github.com/tkgstrator/KotoTV/blob/master/LICENSE' }
]

function UpdatePrompt() {
  const { hasUpdate, state, prepare, reload } = useVersionCheck()
  if (!hasUpdate) return null
  return (
    <div className='mt-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-primary/35 bg-primary/8 px-4 py-3'>
      <div className='min-w-0'>
        <p className='text-subheadline font-semibold text-foreground'>新しいバージョンが利用可能です</p>
        <p className='text-footnote text-muted-foreground'>キャッシュを削除して管理コンソールを再読み込みします。</p>
      </div>
      {state === 'ready' ? (
        <Button size='sm' onClick={reload}>
          再読み込み
        </Button>
      ) : (
        <Button size='sm' disabled={state === 'preparing'} onClick={() => void prepare()}>
          <RefreshCw className={cn('size-3.5', state === 'preparing' && 'animate-spin')} />
          {state === 'preparing' ? '準備中...' : '更新を適用'}
        </Button>
      )}
    </div>
  )
}

export function AboutTab() {
  const { data: serverVersion, isPending, isError } = useServerVersion()
  const isDev = import.meta.env.DEV

  return (
    <div className='px-4 pb-10 font-sans sm:px-6'>
      <div className='grid grid-cols-1 items-start gap-x-6 lg:grid-cols-2'>
        <div>
          <SectHead>バージョン</SectHead>
          <KeyValueCard>
            <KeyValueRow label='サーバー'>
              <span className='truncate font-mono tabular-nums'>
                {isPending ? '取得中…' : isError ? '取得できません' : serverVersion}
              </span>
              {isDev && (
                <StatusChip variant='info' size='sm'>
                  DEV
                </StatusChip>
              )}
            </KeyValueRow>
            <KeyValueRow label='Web クライアント'>
              <span className='truncate font-mono tabular-nums'>{__APP_VERSION__}</span>
            </KeyValueRow>
            <KeyValueRow label='説明'>
              <span className='truncate text-muted-foreground'>KotoTV — サーバー管理コンソール</span>
            </KeyValueRow>
          </KeyValueCard>
          <UpdatePrompt />
        </div>

        <div>
          <SectHead>リンク</SectHead>
          <KeyValueCard>
            {LINK_ROWS.map(({ key, val, href }) => (
              <KeyValueRow key={key} label={key}>
                <a
                  href={href}
                  target='_blank'
                  rel='noopener noreferrer'
                  className='truncate text-primary hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:outline-none'
                >
                  {val}
                </a>
              </KeyValueRow>
            ))}
          </KeyValueCard>
          <p className='mt-2 text-footnote text-muted-foreground'>
            ライブ視聴・番組表・録画再生は Apple / Android のネイティブアプリで提供しています。
          </p>
        </div>
      </div>
    </div>
  )
}
