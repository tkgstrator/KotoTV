import { logger } from '@server/lib/logger'
import { HTTPException } from 'hono/http-exception'

/** The parts of a database error that cannot contain query arguments: its class name and code. */
export function describeDbError(err: unknown): { errorName: string; errorCode?: string } {
  const errorName = err instanceof Error ? err.name : typeof err
  const code = (err as { code?: unknown } | null)?.code
  return typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code) ? { errorName, errorCode: code } : { errorName }
}

/** Run a query whose arguments are private (e.g. an email), so a failure never logs or returns them. */
export async function withSanitizedDbErrors<T>(operation: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (err) {
    logger.error({ operation, ...describeDbError(err) }, 'database operation failed')
    throw new HTTPException(500, { message: 'internal server error' })
  }
}
