import { createFileRoute, redirect } from '@tanstack/react-router'

/** `/recordings` is not a page itself — land on the recordings list. */
export const Route = createFileRoute('/recordings/')({
  beforeLoad: () => {
    throw redirect({ to: '/recordings/completed' })
  }
})
