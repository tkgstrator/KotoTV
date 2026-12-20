import { realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { env } from '@server/lib/config'

/** Matches the media extensions a recording file may have on disk. */
export const RECORDING_MEDIA_EXT_RE = /\.(ts|mp4)$/i

type ResolveSafeOptions = {
  /** Reject paths whose name does not match this pattern. */
  allowedExts?: RegExp
  /** Reject empty (0-byte) files. */
  requireNonEmpty?: boolean
}

/**
 * Resolve `filePath` to its real path, only if it is a regular file strictly inside RECORDINGS_DIR
 * (symlink escapes and `..` traversal are rejected). Returns null on any failure.
 */
export async function resolveSafeRecordingPath(
  filePath: string,
  opts: ResolveSafeOptions = {}
): Promise<string | null> {
  if (opts.allowedExts && !opts.allowedExts.test(filePath)) return null
  try {
    const [realBase, realTarget] = await Promise.all([realpath(env.RECORDINGS_DIR), realpath(filePath)])
    const prefix = realBase.endsWith(path.sep) ? realBase : `${realBase}${path.sep}`
    if (!realTarget.startsWith(prefix)) return null
    const info = await stat(realTarget)
    if (!info.isFile()) return null
    if (opts.requireNonEmpty && info.size <= 0) return null
    return realTarget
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
  return tmpPath.replace(/\.tmp\.(ts|mp4)$/i, '.$1')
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
