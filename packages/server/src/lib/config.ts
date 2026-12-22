import { z } from 'zod'

const BooleanEnvSchema = z
  .enum(['true', 'false', '1', '0', ''])
  .optional()
  .default('false')
  .transform((v) => v === 'true' || v === '1')

/** Like BooleanEnvSchema but defaults to true; only an explicit 'false' / '0' disables. */
const BooleanEnvTrueDefaultSchema = z
  .enum(['true', 'false', '1', '0', ''])
  .optional()
  .default('true')
  .transform((v) => v !== 'false' && v !== '0')

/** Webhook event catalog (Phase 2). Kept here so config parsing can validate WEBHOOK_EVENTS. */
export const WEBHOOK_EVENT_NAMES = [
  'recording_started',
  'recording_completed',
  'recording_failed',
  'tuner_conflict',
  'disk_low',
  'encode_completed',
  'encode_failed'
] as const

/** compose passes unset variables through as '', so an empty string has to mean "not set". */
const emptyAsUnset = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? undefined : v)

/** At least 32 bytes of key material: hex (64+ chars) or base64 / base64url (43+ chars). */
function isStrongHmacKey(value: string): boolean {
  if (/^[0-9a-f]+$/i.test(value)) return value.length >= 64
  return /^[A-Za-z0-9+/_-]{43,}={0,2}$/.test(value)
}

const EMAIL_OTP_REQUIRED_KEYS = ['EMAIL_OTP_CF_ACCOUNT_ID', 'EMAIL_OTP_CF_API_TOKEN', 'EMAIL_OTP_HMAC_KEY'] as const

const CF_ACCESS_KEYS = ['CF_ACCESS_TEAM_DOMAIN', 'CF_ACCESS_AUD', 'CF_ACCESS_AUTHORIZE_URL'] as const

/** The exact public sign-in URL: https on the default port, nothing but the fixed path. */
function isAccessAuthorizeUrl(value: string): boolean {
  if (!URL.canParse(value)) return false
  const url = new URL(value)
  return url.protocol === 'https:' && value === `https://${url.hostname}/api/auth/access/authorize`
}

const BaseEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(11575),
  DATABASE_URL: z.string().url(),
  MIRAKC_URL: z.string().url().default('http://mirakc:40772'),
  HW_ACCEL_TYPE: z.enum(['nvenc', 'qsv', 'vaapi', 'amf', 'none']).default('none'),
  /* Workspace-relative. Prod mounts this path as tmpfs via compose. */
  HLS_DIR: z.string().default('./data/hls'),
  /* Milliseconds of zero-viewer idle time before the FFmpeg process is killed. */
  HLS_IDLE_KILL_MS: z.coerce.number().int().positive().default(15_000),
  /* Absolute watchdog: kill a session if no playlist/segment GET has arrived
   * within this window, regardless of viewerCount. Protects against orphaned
   * sessions when the client DELETE never reaches the server (tab crash,
   * network drop, HMR race). */
  HLS_ACCESS_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  /* Scan interval for the access watchdog. */
  HLS_WATCHDOG_INTERVAL_MS: z.coerce.number().int().positive().default(10_000),
  /* Maximum number of concurrent live transcoding sessions. */
  MAX_LIVE_SESSIONS: z.coerce.number().int().min(1).max(64).default(8),
  /* Maximum number of concurrent active VOD (recording playback) FFmpeg transcodes.
   * Completed disk-cache hits do not consume a slot. */
  MAX_VOD_SESSIONS: z.coerce.number().int().min(1).max(32).default(4),
  /* VOD watchdog idle timeout (separate from the 30s live HLS_ACCESS_TIMEOUT_MS). */
  VOD_ACCESS_TIMEOUT_MS: z.coerce.number().int().positive().default(1_800_000),
  /* Grace period after the last VOD viewer detaches before an in-progress VOD transcode is stopped. */
  VOD_IDLE_KILL_MS: z.coerce.number().int().positive().default(300_000),
  /* Hard cap on how long an expired VOD lease may be revived (capped at 4h maximum). */
  VOD_REVIVAL_MAX_TTL_MS: z.coerce.number().int().positive().max(14_400_000).default(14_400_000),
  /* Maximum disk usage (in GiB) for the persistent VOD HLS cache under RECORDINGS_DIR/.hls-cache. */
  VOD_CACHE_MAX_GB: z.coerce.number().min(1).max(1000).default(20),
  /* When true/1, openLiveStream uses synthetic testsrc2 instead of hitting mirakc. */
  MIRAKC_MOCK_STREAM: BooleanEnvSchema,
  /* VAAPI render-node device path. Override when the kernel assigns a node
   * number other than renderD128 (e.g. renderD129 on multi-GPU hosts). */
  VAAPI_DEVICE: z.string().startsWith('/dev/dri/').default('/dev/dri/renderD128'),
  /* Optional QSV render-node device path (Linux DRM node, e.g. /dev/dri/renderD128).
   * When unset, auto-resolves renderD128 / first /dev/dri/renderD* on Linux,
   * or omits child_device on non-Linux hosts so FFmpeg selects its default QSV device. */
  QSV_DEVICE: z.string().startsWith('/dev/dri/').optional(),
  RECORDINGS_DIR: z.string().default('./data/recordings'),
  /* Minimum free space (MiB) required on the RECORDINGS_DIR filesystem before a recording may start.
   * 0 disables the check. */
  RECORDING_MIN_FREE_MB: z.coerce.number().int().min(0).max(1_000_000).default(512),
  CLIENT_DIST_DIR: z.string().optional(),
  BUILD_VERSION: z.string().optional(),
  /* Authentication policy:
   * - 'auto' (default): setup-locked while zero users exist, enforced once initial admin is created.
   * - 'required': always require authentication for protected endpoints.
   * - 'disabled': bypass authentication (dev/test escape hatch). */
  AUTH_MODE: z.enum(['auto', 'required', 'disabled']).default('auto'),
  /* Optional bootstrap secret required to call POST /api/auth/setup when configured. */
  SETUP_TOKEN: z.string().min(16).optional(),
  /* Session cookie Secure flag policy:
   * - 'auto': true on HTTPS (or X-Forwarded-Proto=https when TRUST_PROXY=true) or production
   * - 'true' / 'false': force explicitly */
  COOKIE_SECURE: z.enum(['auto', 'true', 'false']).default('auto'),
  /* Trust X-Forwarded-For and X-Forwarded-Proto headers from a reverse proxy. */
  TRUST_PROXY: BooleanEnvSchema,
  /* Exact number of trusted reverse proxies when TRUST_PROXY=true. The client IP is
   * parts[parts.length - hops] of X-Forwarded-For; shorter chains fall back to the socket IP. */
  TRUSTED_PROXY_HOPS: z.coerce.number().int().min(1).max(10).default(1),
  /* Optional comma-separated CIDR allowlist of trusted proxy peers (IPv4/IPv6). When non-empty and
   * TRUST_PROXY=true, X-Forwarded-For is honoured only if the socket peer matches one of them. */
  TRUSTED_PROXY_CIDRS: z.string().default(''),
  SESSION_TTL_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  QUICK_CONNECT_TTL_SEC: z.coerce.number().int().min(60).max(900).default(300),
  /* ── Phase 2 ── */
  /* Cumulative MPEG-TS drop count at/above which a completed recording gets warningReason 'ts_drops'. */
  TS_DROP_WARNING_THRESHOLD: z.coerce.number().int().min(1).max(1_000_000).default(100),
  /* Subscribe to mirakc GET /events (SSE) for real-time EPG updates. Always skipped with MIRAKC_MOCK_STREAM. */
  MIRAKC_SSE_ENABLED: BooleanEnvTrueDefaultSchema,
  /* Comma-separated webhook endpoint URLs (Discord / Slack / generic JSON). Empty disables webhooks. */
  WEBHOOK_URLS: z.string().default(''),
  /* Comma-separated webhook event allowlist, or '*' for every event. */
  WEBHOOK_EVENTS: z.string().default('*'),
  /* Per-request webhook HTTP timeout (ms). */
  WEBHOOK_TIMEOUT_MS: z.coerce.number().int().min(1000).max(30_000).default(5000),
  /* Opt-in: allow RFC1918 / loopback / ULA / CGNAT webhook targets. Link-local & cloud metadata stay blocked. */
  WEBHOOK_ALLOW_PRIVATE_NETWORKS: BooleanEnvSchema,
  /* Maximum simultaneous post-recording encode jobs. */
  ENCODE_CONCURRENCY: z.coerce.number().int().min(1).max(8).default(1),
  /* Server-wide default: delete the original after a successful encode (OR-ed with the profile flag). */
  ENCODE_DELETE_ORIGINAL: BooleanEnvSchema,
  /* Tick interval (ms) to re-evaluate 'idle' timing encode jobs. */
  ENCODE_IDLE_POLL_MS: z.coerce.number().int().min(1000).max(300_000).default(15_000),
  /* Extra free space (MiB) above RECORDING_MIN_FREE_MB required to start/keep chase playback. */
  CHASE_FREE_MARGIN_MB: z.coerce.number().int().min(0).max(100_000).default(256),
  /* ── Email OTP sign-in (Cloudflare Email Sending) ──
   * Disabled while all three required values are unset; a partial set aborts startup.
   * Messages must never echo the value: they end up in the startup error. */
  EMAIL_OTP_CF_ACCOUNT_ID: z.preprocess(
    emptyAsUnset,
    z
      .string()
      .regex(/^[0-9a-f]{32}$/i, 'must be a 32-character hex Cloudflare account ID')
      .optional()
  ),
  EMAIL_OTP_CF_API_TOKEN: z.preprocess(
    emptyAsUnset,
    z
      .string()
      .regex(/^[\x21-\x7e]{20,}$/, 'must be a Cloudflare API token without whitespace')
      .optional()
  ),
  /* Server-side key for hashing one-time codes. Rotating it invalidates outstanding codes. */
  EMAIL_OTP_HMAC_KEY: z.preprocess(
    emptyAsUnset,
    z.string().refine(isStrongHmacKey, 'must encode at least 32 random bytes (e.g. `openssl rand -hex 32`)').optional()
  ),
  /* Bare sender address on a domain onboarded to Email Sending; the display name is fixed to KotoTV. */
  EMAIL_OTP_FROM: z.preprocess(emptyAsUnset, z.string().email().default('noreply@qleap.jp')),
  /* Opt-in: a verified address without an account becomes an ordinary member. */
  EMAIL_OTP_AUTO_PROVISION: BooleanEnvSchema,
  /* ── Cloudflare Access browser sign-in ──
   * Disabled while all three are unset; a partial set aborts startup.
   * Team domain: signing keys are only ever fetched from here, and it must match the token issuer. */
  CF_ACCESS_TEAM_DOMAIN: z.preprocess(
    emptyAsUnset,
    z
      .string()
      .trim()
      .toLowerCase()
      .regex(/^(https:\/\/)?[a-z0-9-]+\.cloudflareaccess\.com\/?$/, 'must look like <team>.cloudflareaccess.com')
      .transform((v) => v.replace(/^https:\/\/|\/$/g, ''))
      .optional()
  ),
  /* Application Audience (AUD) tag of the Access application on the public sign-in host. */
  CF_ACCESS_AUD: z.preprocess(
    emptyAsUnset,
    z
      .string()
      .regex(/^[0-9a-f]{64}$/, 'must be a 64-character lowercase hex AUD tag')
      .optional()
  ),
  /* Public sign-in URL. On its host every other path and method is refused (see access-host-guard). */
  CF_ACCESS_AUTHORIZE_URL: z.preprocess(
    emptyAsUnset,
    z
      .string()
      .refine(isAccessAuthorizeUrl, 'must be https://<lowercase public host>/api/auth/access/authorize')
      .optional()
  )
})

/** Exported for tests; runtime code reads the parsed `env`. */
export const EnvSchema = BaseEnvSchema.superRefine((value, ctx) => {
  const groups = [
    { feature: 'email OTP', keys: EMAIL_OTP_REQUIRED_KEYS },
    { feature: 'Cloudflare Access sign-in', keys: CF_ACCESS_KEYS }
  ]
  for (const { feature, keys } of groups) {
    const missing = keys.filter((key) => value[key] === undefined)
    if (missing.length === keys.length) continue
    for (const key of missing) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [key],
        message: `required when ${feature} is configured; set all of ${keys.join(', ')} or none`
      })
    }
  }
  if (value.EMAIL_OTP_AUTO_PROVISION && EMAIL_OTP_REQUIRED_KEYS.every((key) => value[key] === undefined)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['EMAIL_OTP_AUTO_PROVISION'],
      message: `requires email OTP; set ${EMAIL_OTP_REQUIRED_KEYS.join(', ')} as well`
    })
  }
})

const result = EnvSchema.safeParse(Bun.env)

if (!result.success) {
  const issues = result.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n')
  throw new Error(`Environment configuration is invalid:\n${issues}`)
}

export const env = result.data

/** `env.TRUSTED_PROXY_CIDRS` parsed into trimmed, non-empty CIDR entries. */
export const trustedProxyCidrs: readonly string[] = env.TRUSTED_PROXY_CIDRS.split(',')
  .map((entry) => entry.trim())
  .filter((entry) => entry.length > 0)

/** `env.WEBHOOK_URLS` parsed into trimmed, non-empty endpoint URLs (validated later by the notifier). */
export const webhookUrls: readonly string[] = env.WEBHOOK_URLS.split(',')
  .map((entry) => entry.trim())
  .filter((entry) => entry.length > 0)

type KnownWebhookEvent = (typeof WEBHOOK_EVENT_NAMES)[number]

function parseWebhookEvents(raw: string): ReadonlySet<KnownWebhookEvent> | '*' {
  const names = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
  if (names.length === 0 || names.includes('*')) return '*'
  const known = new Set<string>(WEBHOOK_EVENT_NAMES)
  const unknown = names.filter((n) => !known.has(n))
  // config.ts cannot import the pino logger (logger depends on env), so warn via console once at startup.
  if (unknown.length > 0) console.warn(`[config] WEBHOOK_EVENTS contains unknown event names: ${unknown.join(', ')}`)
  return new Set(names.filter((n): n is KnownWebhookEvent => known.has(n)))
}

/** `env.WEBHOOK_EVENTS` parsed into an allowlist (unknown names dropped with a startup warning), or '*'. */
export const webhookEvents: ReadonlySet<KnownWebhookEvent> | '*' = parseWebhookEvents(env.WEBHOOK_EVENTS)
