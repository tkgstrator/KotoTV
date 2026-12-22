import { expect, spyOn, test } from 'bun:test'
import { withSanitizedDbErrors } from '@server/lib/db-errors'
import { logger } from '@server/lib/logger'
import { prisma } from '@server/lib/prisma'
import { HTTPException } from 'hono/http-exception'

const EMAIL = 'private-address@example.com'

// Rejected by Prisma before it reaches the database; the error quotes every argument.
const invalidQuery = async () =>
  prisma.user.update({ where: { id: 'x' }, data: { email: EMAIL, unknownField: 1 } as never })

async function captureOutput(run: () => Promise<unknown>): Promise<{ error: unknown; output: string }> {
  const lines: string[] = []
  const capture = (...args: unknown[]) => void lines.push(args.map((a) => Bun.inspect(a)).join(' '))
  const spies = [
    spyOn(console, 'log').mockImplementation(capture),
    spyOn(console, 'error').mockImplementation(capture),
    spyOn(logger, 'error').mockImplementation(capture)
  ]
  try {
    const error = await run().then(
      () => null,
      (err: unknown) => err
    )
    return { error, output: lines.join('\n') }
  } finally {
    for (const spy of spies) spy.mockRestore()
  }
}

test('neither Prisma itself nor the wrapper outputs query arguments', async () => {
  const raw = await captureOutput(invalidQuery)
  expect(Bun.inspect(raw.error)).toContain(EMAIL) // the reason both layers exist
  expect(raw.output).toContain('user.update')
  expect(raw.output).not.toContain(EMAIL)

  const wrapped = await captureOutput(() => withSanitizedDbErrors('users.update', invalidQuery))
  expect(wrapped.output).toContain('PrismaClientValidationError')
  expect(`${wrapped.output}${Bun.inspect(wrapped.error)}`).not.toContain(EMAIL)
})

test('withSanitizedDbErrors logs only the error name and code, and throws a generic 500', async () => {
  const failure = Object.assign(new Error(`duplicate ${EMAIL}`), { code: 'P2002', meta: { email: EMAIL } })
  const { error, output } = await captureOutput(() =>
    withSanitizedDbErrors('users.update', () => Promise.reject(failure))
  )
  expect(error).toBeInstanceOf(HTTPException)
  expect((error as HTTPException).status).toBe(500)
  expect(output).toContain('P2002')
  expect(`${output}${Bun.inspect(error)}`).not.toContain(EMAIL)
})
