/**
 * KotoTV brand icon (approved E1 mark) — 100 % flat, exact paths/colors/viewBox.
 *   - `mark`: the two-tone red mark on a transparent background.
 *   - `tile`: the same mark on a black rounded square.
 */
const MARK_BACK = 'M84 36h101v440H84z'
const MARK_FRONT = 'M84 36h101v133L84 301zM185 169 293 36h128L185 324zM185 324l58-71 185 223H275l-90-144z'

export function KotoTVIcon({ className, variant = 'mark' }: { className?: string; variant?: 'mark' | 'tile' }) {
  return (
    <svg viewBox='0 0 512 512' aria-hidden='true' className={className}>
      {variant === 'tile' && <rect width='512' height='512' rx='112' fill='#000' />}
      <path fill='#aa0014' d={MARK_BACK} />
      <path fill='#f60016' d={MARK_FRONT} />
    </svg>
  )
}
