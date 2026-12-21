import { useQueryClient } from '@tanstack/react-query'
import { createFileRoute, Link } from '@tanstack/react-router'
import { CalendarPlus, KeyRound, ListFilter, RefreshCw, Settings, Users } from 'lucide-react'
import type * as React from 'react'
import { useMemo, useState } from 'react'
import {
  ActiveOperationsSection,
  RecentAndUpcomingSection,
  SystemHealthStrip
} from '@/components/dashboard/dashboard-widgets'
import { RecordingScheduleForm } from '@/components/recording/recording-schedule-form'
import { StatusChip } from '@/components/shared/status-chip'
import { Button } from '@/components/ui/button'
import { QuickConnectDialog } from '@/components/users/quick-connect-dialog'
import { useAuthStatus, useCanManageServer } from '@/hooks/use-auth'
import { useChannels } from '@/hooks/use-channels'
import { ENCODE_JOBS_KEY, useEncodeQueue } from '@/hooks/use-encode-jobs'
import { useHealth } from '@/hooks/use-health'
import { RULES_KEY, useRecordingRules } from '@/hooks/use-recording-rules'
import { RECORDINGS_KEY, useRecordingEvents, useRecordings } from '@/hooks/use-recordings'
import { computeOverallHealth, deriveDashboardData } from '@/lib/dashboard-stats'
import { cn } from '@/lib/utils'

export const Route = createFileRoute('/')({
  component: DashboardPage
})

const HEALTH_CHIP = {
  ok: { variant: 'ok', label: 'すべて正常' },
  warn: { variant: 'warn', label: '注意あり' },
  err: { variant: 'err', label: '障害あり' }
} as const

function SectionTitle({ children, hint }: { children: React.ReactNode; hint?: React.ReactNode }) {
  return (
    <div className='flex items-baseline gap-3'>
      <h2 className='text-footnote font-semibold uppercase tracking-[0.1em] text-muted-foreground'>{children}</h2>
      {hint && <span className='text-footnote text-muted-foreground tabular-nums'>{hint}</span>}
    </div>
  )
}

interface QuickLinkProps {
  to: string
  search?: Record<string, string>
  icon: typeof Users
  children: React.ReactNode
}

function QuickLink({ to, search, icon: Icon, children }: QuickLinkProps) {
  return (
    <Link
      {...({ to, search } as unknown as React.ComponentProps<typeof Link>)}
      className='flex items-center gap-1.5 text-footnote font-medium text-muted-foreground transition-colors hover:text-foreground'
    >
      <Icon aria-hidden='true' className='size-3.5' />
      {children}
    </Link>
  )
}

function DashboardPage() {
  useRecordingEvents()
  const qc = useQueryClient()
  const canManageServer = useCanManageServer()
  const { data: authStatus } = useAuthStatus()
  const [quickConnectOpen, setQuickConnectOpen] = useState(false)
  const health = useHealth(canManageServer)
  const recordingsQuery = useRecordings()
  const encodeQueue = useEncodeQueue()
  const { data: rulesData } = useRecordingRules()
  const { data: channelsData } = useChannels()
  const [reserveOpen, setReserveOpen] = useState(false)
  const [refreshing, setRefreshing] = useState(false)

  const recordings = recordingsQuery.data?.recordings
  const schedules = recordingsQuery.data?.schedules
  const rules = rulesData?.rules

  const data = useMemo(
    () =>
      deriveDashboardData({
        recordings: recordings ?? [],
        schedules: schedules ?? [],
        encodeJobs: encodeQueue.jobs,
        rules: rules ?? []
      }),
    [recordings, schedules, encodeQueue.jobs, rules]
  )
  const channelNames = useMemo(() => new Map((channelsData?.channels ?? []).map((c) => [c.id, c.name])), [channelsData])
  const ruleNames = useMemo(() => new Map((rules ?? []).map((r) => [r.id, r.name])), [rules])
  const scheduleEnds = useMemo(() => new Map((schedules ?? []).map((s) => [s.id, s.endAt])), [schedules])

  // Never derive anything from cached health data unless this viewer may manage the server
  // (a member signing in after an admin must not see the admin's cached snapshot).
  const healthData = canManageServer ? health.data : undefined
  const overall = computeOverallHealth(healthData)

  async function refreshAll() {
    setRefreshing(true)
    try {
      await Promise.all([
        canManageServer ? qc.invalidateQueries({ queryKey: ['health'] }) : Promise.resolve(),
        qc.invalidateQueries({ queryKey: RECORDINGS_KEY }),
        qc.invalidateQueries({ queryKey: ENCODE_JOBS_KEY }),
        qc.invalidateQueries({ queryKey: RULES_KEY }),
        qc.invalidateQueries({ queryKey: ['channels'] })
      ])
    } finally {
      setRefreshing(false)
    }
  }

  return (
    <>
      <header className='sticky top-0 z-20 shrink-0 border-b border-border bg-background'>
        <div className='mx-auto flex min-h-page-header w-full max-w-[1360px] flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2 sm:px-6'>
          <h1 className='text-title3 font-bold text-foreground'>ダッシュボード</h1>
          {overall && <StatusChip variant={HEALTH_CHIP[overall].variant}>{HEALTH_CHIP[overall].label}</StatusChip>}
          {healthData && (
            <span className='hidden font-mono text-caption text-muted-foreground tabular-nums sm:inline'>
              {healthData.runtime.name} {healthData.runtime.version}
            </span>
          )}
          <div className='ml-auto flex items-center gap-1.5'>
            <Button
              variant='ghost'
              size='sm'
              onClick={() => void refreshAll()}
              disabled={refreshing}
              aria-label='状態を再取得'
            >
              <RefreshCw className={cn('size-3.5', refreshing && 'animate-spin')} />
              <span className='hidden md:inline'>状態を再取得</span>
            </Button>
            {canManageServer && (
              <Button variant='outline' size='sm' asChild className='hidden sm:inline-flex'>
                <Link to='/recordings/rules/new'>
                  <ListFilter className='size-3.5' />
                  新規ルール
                </Link>
              </Button>
            )}
            <Button size='sm' onClick={() => setReserveOpen(true)}>
              <CalendarPlus className='size-3.5' />
              新規予約
            </Button>
          </div>
        </div>
      </header>

      <div className='mx-auto flex w-full max-w-[1360px] flex-col gap-6 px-4 py-5 sm:px-6'>
        <section className='flex flex-col gap-3' aria-label='システム状態'>
          <SectionTitle hint={canManageServer ? '15 秒ごとに自動更新' : undefined}>システム状態</SectionTitle>
          <SystemHealthStrip
            health={healthData}
            canManageServer={canManageServer}
            isPending={canManageServer && health.isPending}
            isError={canManageServer && health.isError}
          />
        </section>

        <section className='flex flex-col gap-3' aria-label='進行中の処理'>
          <SectionTitle>進行中の処理</SectionTitle>
          <ActiveOperationsSection
            activeRecordings={data.activeRecordings}
            activeEncodeJobs={data.activeEncodeJobs}
            channelNames={channelNames}
            scheduleEnds={scheduleEnds}
          />
        </section>

        <section className='flex flex-col gap-3' aria-label='録画と予約'>
          <SectionTitle hint={`完了 ${data.completedRecordingCount} 件 · 予約 ${data.pendingScheduleCount} 件`}>
            録画と予約
          </SectionTitle>
          {recordingsQuery.isError ? (
            <p className='rounded-lg border border-destructive/40 bg-card px-4 py-3 text-footnote text-destructive'>
              録画データを取得できません
            </p>
          ) : (
            <RecentAndUpcomingSection
              recentRecordings={data.recentRecordings}
              upcomingSchedules={data.upcomingSchedules}
              channelNames={channelNames}
              ruleNames={ruleNames}
              warningRecordingCount={data.warningRecordingCount}
              failedScheduleCount={data.failedScheduleCount}
            />
          )}
        </section>

        <nav
          aria-label='クイックリンク'
          className='flex flex-wrap items-center gap-x-5 gap-y-2 border-t border-border pt-4'
        >
          <QuickLink to='/recordings/rules' icon={ListFilter}>
            自動録画ルール <span className='tabular-nums'>{data.enabledRuleCount}</span> /{' '}
            <span className='tabular-nums'>{data.totalRuleCount}</span> 有効
          </QuickLink>
          {authStatus?.authEnabled && authStatus.authenticated && (
            <button
              type='button'
              onClick={() => setQuickConnectOpen(true)}
              className='flex items-center gap-1.5 text-footnote font-medium text-muted-foreground transition-colors hover:text-foreground'
            >
              <KeyRound aria-hidden='true' className='size-3.5' />
              Quick Connect 承認
            </button>
          )}
          <QuickLink to='/users' icon={Users}>
            ユーザー管理
          </QuickLink>
          <QuickLink to='/settings' icon={Settings}>
            システム設定
          </QuickLink>
        </nav>
      </div>

      <RecordingScheduleForm open={reserveOpen} onOpenChange={setReserveOpen} />
      {authStatus?.authEnabled && authStatus.authenticated && (
        <QuickConnectDialog
          open={quickConnectOpen}
          onOpenChange={setQuickConnectOpen}
          enabled={authStatus.quickConnectEnabled}
        />
      )}
    </>
  )
}
