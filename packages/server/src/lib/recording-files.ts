import { lstat, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { env } from '@server/lib/config'

/** Matches the media extensions a recording file may have on disk. */
export const RECORDING_MEDIA_EXT_RE = /\.(ts|mp4|mkv)$/i

type ResolveSafeOptions = {
  /** Reject paths whose name does not match this pattern. */
  allowedExts?: RegExp
  /** Reject empty (0-byte) files. */
  requireNonEmpty?: boolean
}

/**
 * Outcome of a checked resolve. `missing` is a CONFIRMED absence (ENOENT / ENOTDIR on the target);
 * `unsafe` is a permanent rejection (outside RECORDINGS_DIR, not a regular file, wrong extension,
 * empty, symlink loop); `io_error` is a transient / unknown failure (EIO, EACCES, EBUSY, an
 * unreadable or unmounted RECORDINGS_DIR, ...) that callers must retry rather than treat as gone.
 */
export type SafeRecordingPathResult =
  | { status: 'ok'; path: string }
  | { status: 'missing' }
  | { status: 'unsafe' }
  | { status: 'io_error'; code: string }

const MISSING_CODES = new Set(['ENOENT', 'ENOTDIR'])
const PERMANENT_CODES = new Set(['ELOOP', 'ENAMETOOLONG', 'EINVAL'])

const errCode = (err: unknown): string => {
  const code = (err as { code?: unknown } | null)?.code
  return typeof code === 'string' && code.length > 0 ? code : 'EUNKNOWN'
}

function classifyTargetError(err: unknown): SafeRecordingPathResult {
  const code = errCode(err)
  if (MISSING_CODES.has(code)) return { status: 'missing' }
  if (PERMANENT_CODES.has(code)) return { status: 'unsafe' }
  return { status: 'io_error', code }
}

async function realBasePrefix(): Promise<string> {
  const realBase = await realpath(env.RECORDINGS_DIR)
  return realBase.endsWith(path.sep) ? realBase : `${realBase}${path.sep}`
}

/**
 * Like {@link resolveSafeRecordingPath} but distinguishes a confirmed-missing file from a transient
 * I/O failure, so durable cleanup can keep retrying instead of silently forgetting the path.
 */
export async function resolveSafeRecordingPathChecked(
  filePath: string,
  opts: ResolveSafeOptions = {}
): Promise<SafeRecordingPathResult> {
  if (opts.allowedExts && !opts.allowedExts.test(filePath)) return { status: 'unsafe' }
  let prefix: string
  try {
    prefix = await realBasePrefix()
  } catch (err) {
    // The recordings root itself is unavailable (unmounted NAS, permissions): never "missing".
    return { status: 'io_error', code: errCode(err) }
  }
  let realTarget: string
  try {
    realTarget = await realpath(filePath)
  } catch (err) {
    return classifyTargetError(err)
  }
  if (!realTarget.startsWith(prefix)) return { status: 'unsafe' }
  try {
    const info = await stat(realTarget)
    if (!info.isFile()) return { status: 'unsafe' }
    if (opts.requireNonEmpty && info.size <= 0) return { status: 'unsafe' }
  } catch (err) {
    return classifyTargetError(err)
  }
  return { status: 'ok', path: realTarget }
}

/**
 * Resolve `filePath` to its real path, only if it is a regular file strictly inside RECORDINGS_DIR
 * (symlink escapes and `..` traversal are rejected). Returns null on any failure.
 */
export async function resolveSafeRecordingPath(
  filePath: string,
  opts: ResolveSafeOptions = {}
): Promise<string | null> {
  const res = await resolveSafeRecordingPathChecked(filePath, opts)
  return res.status === 'ok' ? res.path : null
}

/**
 * Validate a path we are about to CREATE: its parent must resolve strictly inside RECORDINGS_DIR
 * and nothing (not even a dangling symlink) may exist at it yet. Returns the canonical path or null.
 */
export async function resolveSafeRecordingDestination(filePath: string): Promise<string | null> {
  try {
    const prefix = await realBasePrefix()
    const parent = await realpath(path.dirname(filePath))
    const dest = path.join(parent, path.basename(filePath))
    if (!dest.startsWith(prefix)) return null
    const present = await lstat(dest).then(
      () => true,
      (err) => (MISSING_CODES.has(errCode(err)) ? false : null)
    )
    return present === false ? dest : null
  } catch {
    return null
  }
}

/** Resolve `<recording>_thumb.jpg` to its real path, only if it is a non-empty file inside RECORDINGS_DIR. */
export async function resolveSafeThumbnailPath(sourceFilePath: string): Promise<string | null> {
  if (!RECORDING_MEDIA_EXT_RE.test(sourceFilePath)) return null
  return resolveSafeRecordingPath(sourceFilePath.replace(RECORDING_MEDIA_EXT_RE, '_thumb.jpg'), {
    requireNonEmpty: true
  })
}

/** Deterministically map an in-progress path to its final path (`foo.tmp.ts` -> `foo.ts`). */
export function deriveFinalRecordingPath(tmpPath: string): string {
  return tmpPath.replace(/\.tmp\.(ts|mp4|mkv)$/i, '.$1')
}

function encodeRfc5987(value: string): string {
  return encodeURIComponent(value).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)
}

/** Build an RFC 6266 / 5987 Content-Disposition header for a recording download. */
export function buildContentDisposition(title: string, ext: string, inline = false): string {
  const safeExt = ext.replace(/^\./, '').replace(/[^a-zA-Z0-9]/g, '') || 'bin'
  const cleaned = Array.from(
    title
      // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point.
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .replace(/[\\/:*?"<>|]/g, '')
      .trim()
  )
    .slice(0, 120)
    .join('')
    .replace(/^\.+/, '')
    .trim()
  const stem = cleaned.length > 0 ? cleaned : 'recording'
  const disposition = inline ? 'inline' : 'attachment'
  return `${disposition}; filename="recording.${safeExt}"; filename*=UTF-8''${encodeRfc5987(`${stem}.${safeExt}`)}`
}

type FileResponseOptions = {
  cacheControl?: string
  contentDisposition?: string
  headOnly?: boolean
  ifRangeHeader?: string
}

type ParsedRange = { kind: 'full' } | { kind: 'unsatisfiable' } | { kind: 'partial'; start: number; end: number }

function stripWeak(tag: string): string {
  return tag.trim().replace(/^W\//, '')
}

function ifRangeMatches(ifRange: string, etag: string, lastModified: string): boolean {
  const value = ifRange.trim()
  if (value.startsWith('"') || value.startsWith('W/')) return stripWeak(value) === stripWeak(etag)
  return value === lastModified
}

/** RFC 9110 §14: malformed / multi-range => ignore (full 200); unsatisfiable => 416; else clamped partial. */
function parseRange(rangeHeader: string | undefined, size: number): ParsedRange {
  if (!rangeHeader) return { kind: 'full' }
  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim())
  if (!match) return { kind: 'full' }
  const [, rawStart = '', rawEnd = ''] = match
  if (rawStart === '' && rawEnd === '') return { kind: 'unsatisfiable' }
  if (rawStart === '') {
    const suffix = Number(rawEnd)
    if (!Number.isSafeInteger(suffix) || suffix <= 0 || size === 0) return { kind: 'unsatisfiable' }
    return { kind: 'partial', start: Math.max(0, size - suffix), end: size - 1 }
  }
  const start = Number(rawStart)
  if (!Number.isSafeInteger(start) || start >= size) return { kind: 'unsatisfiable' }
  if (rawEnd === '') return { kind: 'partial', start, end: size - 1 }
  const end = Number(rawEnd)
  if (!Number.isSafeInteger(end) || start > end) return { kind: 'unsatisfiable' }
  return { kind: 'partial', start, end: Math.min(end, size - 1) }
}

/**
 * Serve a file with RFC 9110 conditional/range semantics (ETag, Last-Modified, If-Range, single byte range).
 * `filePath` must already be validated (see resolveSafeRecordingPath).
 */
export async function buildFileResponse(
  filePath: string,
  contentType: string,
  rangeHeader?: string,
  opts: FileResponseOptions = {}
): Promise<Response> {
  let info: Awaited<ReturnType<typeof stat>>
  try {
    info = await stat(filePath)
  } catch {
    return new Response(null, { status: 404 })
  }
  const size = info.size
  const mtimeMs = Math.trunc(info.mtimeMs)
  const etag = `W/"${size}-${mtimeMs}"`
  const lastModified = new Date(Math.trunc(mtimeMs / 1000) * 1000).toUTCString()

  const headers: Record<string, string> = {
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
    ETag: etag,
    'Last-Modified': lastModified
  }
  if (opts.cacheControl) headers['Cache-Control'] = opts.cacheControl
  if (opts.contentDisposition) headers['Content-Disposition'] = opts.contentDisposition

  const ignoreRange = opts.ifRangeHeader !== undefined && !ifRangeMatches(opts.ifRangeHeader, etag, lastModified)
  const range = ignoreRange ? ({ kind: 'full' } as const) : parseRange(rangeHeader, size)

  if (range.kind === 'unsatisfiable') {
    headers['Content-Range'] = `bytes */${size}`
    return new Response(null, { status: 416, headers })
  }

  const file = Bun.file(filePath)
  if (range.kind === 'partial') {
    const length = range.end - range.start + 1
    headers['Content-Range'] = `bytes ${range.start}-${range.end}/${size}`
    headers['Content-Length'] = String(length)
    return new Response(opts.headOnly ? null : file.slice(range.start, range.end + 1), { status: 206, headers })
  }
  headers['Content-Length'] = String(size)
  return new Response(opts.headOnly ? null : file, { status: 200, headers })
}
