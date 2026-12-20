import { z } from 'zod'

const BooleanEnvSchema = z
  .enum(['true', 'false', '1', '0', ''])
  .optional()
  .default('false')
  .transform((v) => v === 'true' || v === '1')

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(11575),
  DATABASE_URL: z.string().url(),
  MIRAKC_URL: z.string().url().default('http://mirakc:40772'),
  HW_ACCEL_TYPE: z.enum(['nvenc', 'qsv', 'vaapi', 'none']).default('none'),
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
  QUICK_CONNECT_TTL_SEC: z.coerce.number().int().min(60).max(900).default(300)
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
