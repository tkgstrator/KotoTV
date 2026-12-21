/**
 * KotoTV brand icon — 100 % flat (no gradients, shadows or gloss).
 * Rounded TV frame, minimal stand bar, REC dot top-right and two concentric
 * signal arcs radiating toward the bottom-left from the dot.
 *   - `mark`: inherits `currentColor`, for inline use next to the wordmark.
 *   - `tile`: self-contained slate-navy rounded square (light/dark aware).
 */
const ARC_NEAR = 'M18 10.5A5 5 0 0 0 23 15.5'
const ARC_FAR = 'M14 10.5A9 9 0 0 0 23 19.5'

export function KotoTVIcon({ className, variant = 'mark' }: { className?: string; variant?: 'mark' | 'tile' }) {
  if (variant === 'tile') {
    return (
      <svg viewBox='0 0 32 32' fill='none' aria-hidden='true' className={className}>
        <rect width='32' height='32' rx='8' className='fill-[#161c2c] dark:fill-[#1e2638]' />
        <rect x='6' y='7' width='20' height='15' rx='3.5' stroke='#f1f5f9' strokeWidth='1.9' />
        <line x1='12' y1='25.5' x2='20' y2='25.5' stroke='#f1f5f9' strokeWidth='1.9' strokeLinecap='round' />
        <path d='M18 11.5A4 4 0 0 0 22 15.5' stroke='#94a3b8' strokeWidth='1.6' strokeLinecap='round' />
        <path d='M14.5 11.5A7.5 7.5 0 0 0 22 19' stroke='#64748b' strokeWidth='1.6' strokeLinecap='round' />
        <circle cx='22' cy='11.5' r='1.9' fill='#ef4444' />
      </svg>
    )
  }
  return (
    <svg viewBox='0 0 32 32' fill='none' aria-hidden='true' className={className}>
      <rect x='3' y='5' width='26' height='18' rx='4' stroke='currentColor' strokeWidth='2.4' />
      <line x1='11' y1='27' x2='21' y2='27' stroke='currentColor' strokeWidth='2.4' strokeLinecap='round' />
      <path d={ARC_NEAR} stroke='currentColor' strokeOpacity='0.75' strokeWidth='2' strokeLinecap='round' />
      <path d={ARC_FAR} stroke='currentColor' strokeOpacity='0.4' strokeWidth='2' strokeLinecap='round' />
      <circle cx='23' cy='10.5' r='2.3' fill='#ef4444' />
    </svg>
  )
}
