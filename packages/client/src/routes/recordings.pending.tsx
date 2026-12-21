import { createFileRoute, redirect } from '@tanstack/react-router'

/** Legacy bookmark: pending/active recordings now live under reservations. */
export const Route = createFileRoute('/recordings/pending')({
  beforeLoad: () => {
    throw redirect({ to: '/recordings/reservations' })
  }
})
