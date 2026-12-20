import { format } from 'date-fns'
import type * as React from 'react'
import { useEffect, useState } from 'react'
import { StatusChip } from '@/components/shared/status-chip'
import { useStreamInfo } from '@/hooks/use-stream-info'
import { cn } from '@/lib/utils'

// Unified typography scale for the live page info surfaces.
// Only four sizes in play: 10px (micro: labels / log / section headers),
// 12px (value: diagnostic values, meta rows), 14px (channel name / error title),
// 17px (program title, the only "large" anchor).
const SECTION_LABEL_CLS = 'font-mono text-[0.625rem] font-bold uppercase tracking-[0.12em] text-muted-foreground'
const STAT_LABEL_CLS = 'font-mono text-[0.625rem] tracking-[0.03em] text-muted-foreground'
const STAT_VAL_CLS = 'font-mono text-[0.75rem] font-semibold tabular-nums text-foreground'
const LOG_LINE_CLS = 'font-mono text-[0.625rem] leading-[1.6] text-muted-foreground'

export function DiagnosticSidebar({
  sessionId,
  streamStatus,
  videoRef
}: {
  sessionId: string | undefined
  streamStatus: string
  videoRef: React.RefObject<HTMLVideoElement | null>
}) {
  // 8-char prefix is enough to disambiguate sessions (UUIDv4 collision at
  // that width is astronomically unlikely). Dropping the trailing ellipsis
  // keeps the cell from wrapping in the narrow 240 px sidebar.
  const shortId = sessionId ? sessionId.slice(0, 8) : '—'
  const info = useStreamInfo(sessionId)

  const [bufferSec, setBufferSec] = useState<number | null>(null)

  // Snapshot the timestamp of each log-worthy state transition exactly once
  // so the rendered "HH:MM:SS" does not tick forward every second.
  const [logTimestamps, setLogTimestamps] = useState<{
    api?: string
    acquired?: string
    error?: string
  }>({})

  useEffect(() => {
    if (sessionId && !logTimestamps.api) {
      setLogTimestamps((prev) => ({ ...prev, api: format(new Date(), 'HH:mm:ss') }))
    }
  }, [sessionId, logTimestamps.api])

  useEffect(() => {
    if (streamStatus === 'ready' && !logTimestamps.acquired) {
      setLogTimestamps((prev) => ({ ...prev, acquired: format(new Date(), 'HH:mm:ss') }))
    }
    if (streamStatus === 'error' && !logTimestamps.error) {
      setLogTimestamps((prev) => ({ ...prev, error: format(new Date(), 'HH:mm:ss') }))
    }
  }, [streamStatus, logTimestamps.acquired, logTimestamps.error])

  // Client-side buffer measurement is more accurate than the server-estimated value.
  useEffect(() => {
    const tick = () => {
      const v = videoRef.current
      if (v && v.buffered.length > 0) {
        setBufferSec(v.buffered.end(v.buffered.length - 1) - v.currentTime)
      }
    }
    const id = setInterval(tick, 500)
    return () => clearInterval(id)
  }, [videoRef])

  const statusVariant = streamStatus === 'ready' ? 'ok' : streamStatus === 'error' ? 'err' : 'info'
  const statusLabel =
    streamStatus === 'ready' ? 'OK' : streamStatus === 'starting' ? 'INIT' : streamStatus === 'error' ? 'ERR' : 'IDLE'

  const codecDisplay = info ? info.codec.toUpperCase() : '—'
  const resolutionDisplay = info?.resolution ?? '—'
  const bitrateDisplay = info ? `${(info.bitrate / 1000).toFixed(1)} Mbps` : '— Mbps'
  const fpsDisplay = info ? info.fps.toFixed(0) : '—'
  const hwAccelDisplay = info?.hwAccel ?? '—'
  const viewersDisplay = info?.viewerCount ?? 1
  const droppedDisplay = info?.droppedFrames ?? 0
  const bufferDisplay = bufferSec !== null ? `${bufferSec.toFixed(1)}s` : '—'

  return (
    <section aria-label='診断情報パネル' className='flex h-full flex-col overflow-hidden bg-card'>
      {/* STREAM section */}
      <div className='border-b border-border px-3 py-2.5'>
        <SidebarSectionLabel>STREAM</SidebarSectionLabel>
        <StatRow label='status'>
          <StatusChip variant={statusVariant} size='sm'>
            {statusLabel}
          </StatusChip>
        </StatRow>
        <StatRow label='codec'>
          <span className={STAT_VAL_CLS}>{codecDisplay}</span>
        </StatRow>
        <StatRow label='resolution'>
          <span className={STAT_VAL_CLS}>{resolutionDisplay}</span>
        </StatRow>
        <StatRow label='hw_accel'>
          <span className={STAT_VAL_CLS}>{hwAccelDisplay}</span>
        </StatRow>
        <StatRow label='bitrate'>
          <span className={STAT_VAL_CLS}>{bitrateDisplay}</span>
        </StatRow>
        <StatRow label='fps'>
          <span className={STAT_VAL_CLS}>{fpsDisplay}</span>
        </StatRow>
      </div>

      {/* HLS section */}
      <div className='border-b border-border px-3 py-2.5'>
        <SidebarSectionLabel>HLS</SidebarSectionLabel>
        <StatRow label='segment'>
          <span className={STAT_VAL_CLS}>—</span>
        </StatRow>
        <StatRow label='buffer'>
          <span className={STAT_VAL_CLS}>{bufferDisplay}</span>
        </StatRow>
        <StatRow label='dropped_f'>
          <span className={STAT_VAL_CLS}>{droppedDisplay}</span>
        </StatRow>
      </div>

      {/* SESSION section */}
      <div className='border-b border-border px-3 py-2.5'>
        <SidebarSectionLabel>SESSION</SidebarSectionLabel>
        <StatRow label='viewers'>
          <span className={STAT_VAL_CLS}>{viewersDisplay}</span>
        </StatRow>
        <StatRow label='session_id'>
          <span className={cn(STAT_VAL_CLS, 'opacity-70')}>{shortId}</span>
        </StatRow>
        <StatRow label='started'>
          <span className={STAT_VAL_CLS}>{logTimestamps.api ?? '—'}</span>
        </StatRow>
      </div>

      {/* LOG section */}
      <div className='flex flex-1 flex-col overflow-hidden'>
        <div className='border-b border-border px-3 pb-1 pt-2'>
          <SidebarSectionLabel>LOG</SidebarSectionLabel>
        </div>
        <div className='flex-1 overflow-y-auto px-3 py-2 [scrollbar-width:thin]'>
          <LogLine ts='--:--:--' level='info'>
            [session] initializing…
          </LogLine>
          {sessionId && logTimestamps.api && (
            <LogLine ts={logTimestamps.api} level='info'>
              [api] POST /api/streams/live → 201
            </LogLine>
          )}
          {streamStatus === 'ready' && logTimestamps.acquired && (
            <>
              <LogLine ts={logTimestamps.acquired} level='ok'>
                [stream] session acquired
              </LogLine>
              <LogLine ts={logTimestamps.acquired} level='info'>
                [hls] waiting for playlist…
              </LogLine>
            </>
          )}
          {streamStatus === 'error' && logTimestamps.error && (
            <LogLine ts={logTimestamps.error} level='err'>
              [stream] start failed
            </LogLine>
          )}
        </div>
      </div>
    </section>
  )
}

function SidebarSectionLabel({ children }: { children: React.ReactNode }) {
  return (
    <div className={cn('mb-2 flex items-center gap-1.5', SECTION_LABEL_CLS)}>
      {children}
      <span aria-hidden='true' className='flex-1 h-px bg-border' />
    </div>
  )
}

function StatRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className='flex items-center justify-between gap-2 py-[3px]'>
      <span className={cn(STAT_LABEL_CLS, 'shrink-0')}>{label}</span>
      <span className='min-w-0 truncate text-right'>{children}</span>
    </div>
  )
}

export function LogLine({
  ts,
  level,
  children
}: {
  ts: string
  level: 'ok' | 'err' | 'info'
  children: React.ReactNode
}) {
  const levelClass = level === 'ok' ? 'text-green-500' : level === 'err' ? 'text-destructive' : 'text-primary'
  return (
    <div className={cn('flex items-baseline gap-1.5 py-[1px]', LOG_LINE_CLS)}>
      <span className='shrink-0 opacity-55'>{ts}</span>
      <span className={levelClass}>{children}</span>
    </div>
  )
}
