import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from '@server/generated/prisma/client'
import { env } from '@server/lib/config'
import { logger } from '@server/lib/logger'

const globalForPrisma = globalThis as unknown as { prisma: PrismaClient }

function createClient(): PrismaClient {
  const adapter = new PrismaPg({ connectionString: env.DATABASE_URL })
  const client = new PrismaClient({
    adapter,
    // Query-level logging floods stdout during EPG sync (~20k program
    // upserts); keep it to warn/error unless DEBUG_PRISMA=1 is set.
    log: [
      ...(Bun.env.DEBUG_PRISMA === '1' ? [{ emit: 'stdout' as const, level: 'query' as const }] : []),
      { emit: 'stdout', level: 'warn' },
      { emit: 'event', level: 'error' }
    ]
  })
  // Prisma's own error output quotes query arguments (e.g. a user's email) whatever errorFormat is set.
  // Log only the operation; the thrown error still reaches the caller.
  client.$on('error', ({ target }) => logger.error({ target }, 'prisma operation failed'))
  return client
}

export const prisma = globalForPrisma.prisma ?? createClient()

// Reuse across bun --hot reloads instead of leaking connections
if (env.NODE_ENV !== 'production') {
  globalForPrisma.prisma = prisma
}
