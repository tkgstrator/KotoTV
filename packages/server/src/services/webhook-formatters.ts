// Webhook payload formatters (Discord embeds / Slack Block Kit / generic JSON) plus the redaction
// helpers shared with the notifier: endpoints are identified ONLY by `{ endpointId, origin }` and
// errors ONLY by sanitized name/code - never full URLs, paths, queries or raw error objects.

import type { DeliveredWebhookEvent } from '@server/services/recording-types'

export type WebhookFormat = 'discord' | 'slack' | 'generic'

export function detectFormat(url: URL): WebhookFormat {
  const host = url.hostname.toLowerCase()
  const discordHost = host === 'discord.com' || host === 'discordapp.com' || host.endsWith('.discord.com')
  if (discordHost && url.pathname.startsWith('/api/webhooks/')) return 'discord'
  if (host === 'hooks.slack.com') return 'slack'
  return 'generic'
}

// ---------------------------------------------------------------------------
// Redaction
// ---------------------------------------------------------------------------

export function endpointIdFor(index: number): string {
  return `ep-${index + 1}`
}

/** `scheme://host[:port]` only; never the path/query that may carry the webhook token. */
export function safeOrigin(raw: string): string {
  try {
    const url = new URL(raw)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : '(invalid)'
  } catch {
    return '(invalid)'
  }
}

export type SanitizedError = { errorName?: string | undefined; errorCode?: string | undefined }

/** Only `name` / `code` are ever extracted (and length-bounded); messages and stacks are dropped. */
export function sanitizeError(err: unknown): SanitizedError {
  if (typeof err !== 'object' || err === null) return { errorName: 'UnknownError' }
  const e = err as { name?: unknown; code?: unknown }
  const clean = (v: unknown) => (typeof v === 'string' || typeof v === 'number' ? String(v).slice(0, 64) : undefined)
  return { errorName: clean(e.name) ?? 'Error', errorCode: clean(e.code) }
}

// ---------------------------------------------------------------------------
// Neutral description of an event, rendered by each format
// ---------------------------------------------------------------------------

type Tone = 'green' | 'amber' | 'red' | 'blue'
type Summary = { title: string; tone: Tone; fields: Array<[name: string, value: string]> }

const COLORS: Record<Tone, number> = { green: 0x2ecc71, amber: 0xf39c12, red: 0xe74c3c, blue: 0x3498db }

function formatBytes(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes)) return 'n/a'
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let value = bytes
  let i = 0
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024
    i++
  }
  return `${i === 0 ? value : value.toFixed(1)} ${units[i]}`
}

function formatDuration(sec: number | null): string {
  if (sec === null || !Number.isFinite(sec)) return 'n/a'
  const s = Math.max(0, Math.round(sec))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  return h > 0 ? `${h}h ${m}m ${s % 60}s` : `${m}m ${s % 60}s`
}

function summarize(e: DeliveredWebhookEvent): Summary {
  switch (e.event) {
    case 'recording_started':
      return {
        title: 'Recording started',
        tone: 'blue',
        fields: [
          ['Title', e.data.title],
          ['Channel', e.data.channelId],
          ['Start', e.data.startedAt],
          ['End', e.data.endAt]
        ]
      }
    case 'recording_completed': {
      const d = e.data
      const warn = d.isPartial || d.warningReason !== null
      const fields: Summary['fields'] = [
        ['Title', d.title],
        ['Duration', formatDuration(d.durationSec)],
        ['Size', formatBytes(d.sizeBytes)],
        ['Drops', String(d.dropCount)],
        ['Errors', String(d.errorCount)],
        ['Scrambled', String(d.scrambleCount)]
      ]
      if (d.isPartial) fields.push(['Partial', 'yes'])
      if (d.warningReason) fields.push(['Warning', d.warningReason])
      return {
        title: warn ? 'Recording completed (with warnings)' : 'Recording completed',
        tone: warn ? 'amber' : 'green',
        fields
      }
    }
    case 'recording_failed':
      return {
        title: 'Recording failed',
        tone: 'red',
        fields: [
          ['Title', e.data.title],
          ['Channel', e.data.channelId],
          ['Reason', e.data.reason ?? 'unknown']
        ]
      }
    case 'tuner_conflict': {
      const shown = e.data.demoted.slice(0, 5).map((s) => `${s.title} (${s.startAt})`)
      const more = e.data.demoted.length - shown.length
      return {
        title: 'Tuner conflict',
        tone: 'amber',
        fields: [
          ['Cause', e.data.cause],
          ['Demoted', String(e.data.demoted.length)],
          ['Schedules', shown.join('\n') + (more > 0 ? `\n+${more} more` : '') || 'none']
        ]
      }
    }
    case 'disk_low':
      return {
        title: 'Recording disk space low',
        tone: 'red',
        fields: [
          ['Directory', e.data.dir],
          ['Free', formatBytes(e.data.freeBytes)],
          ['Required', formatBytes(e.data.requiredBytes)]
        ]
      }
    case 'encode_completed':
      return {
        title: 'Encode completed',
        tone: 'green',
        fields: [
          ['Title', e.data.title],
          ['Profile', e.data.profileName ?? 'n/a'],
          ['Size', `${formatBytes(e.data.originalSizeBytes)} -> ${formatBytes(e.data.encodedSizeBytes)}`]
        ]
      }
    case 'encode_failed':
      return {
        title: 'Encode failed',
        tone: 'red',
        fields: [
          ['Title', e.data.title],
          ['Profile', e.data.profileName ?? 'n/a'],
          ['Reason', e.data.errorReason]
        ]
      }
  }
}

const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s)

function discordPayload(e: DeliveredWebhookEvent) {
  const s = summarize(e)
  return {
    username: 'KotoTV',
    // Titles come from broadcast EPG data: never let them ping @everyone / roles.
    allowed_mentions: { parse: [] as string[] },
    embeds: [
      {
        title: clip(s.title, 256),
        color: COLORS[s.tone],
        timestamp: e.timestamp,
        fields: s.fields.slice(0, 25).map(([name, value]) => ({
          name: clip(name, 256),
          value: clip(value || '-', 1024),
          inline: value.length <= 40 && !value.includes('\n')
        })),
        footer: { text: 'KotoTV' }
      }
    ]
  }
}

const slackEscape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

function slackPayload(e: DeliveredWebhookEvent) {
  const s = summarize(e)
  const title = clip(s.title, 150)
  return {
    text: title,
    blocks: [
      { type: 'header', text: { type: 'plain_text', text: title } },
      {
        type: 'section',
        fields: s.fields
          .slice(0, 10)
          .map(([name, value]) => ({ type: 'mrkdwn', text: clip(`*${name}*\n${slackEscape(value || '-')}`, 2000) }))
      }
    ]
  }
}

function genericPayload(e: DeliveredWebhookEvent) {
  return { event: e.event, timestamp: e.timestamp, source: 'kototv', data: e.data }
}

export function formatPayload(format: WebhookFormat, event: DeliveredWebhookEvent): unknown {
  if (format === 'discord') return discordPayload(event)
  if (format === 'slack') return slackPayload(event)
  return genericPayload(event)
}
