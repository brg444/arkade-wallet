import Button from '../../../../components/Button'
import SheetModal from '../../../../components/SheetModal'
import { hapticLight } from '../../../../lib/haptics'
import { copy } from './copy'
import { fill } from './model'
import '../Advance/Choose.css'
import './Borrow.css'

/** How is this safe? The four questions a borrower asks, answered in a drawer. */
export function SafeSheet({
  isOpen,
  onClose,
  emergencyDays,
}: {
  isOpen: boolean
  onClose: () => void
  emergencyDays: number
}) {
  const answers: [string, string][] = [
    [copy.safeLiquidatedQ, copy.safeLiquidatedA],
    [copy.safeCrashQ, copy.safeCrashA],
    [copy.safeHoldsQ, copy.safeHoldsA],
    [copy.safeStopsQ, fill(copy.safeStopsA, { days: emergencyDays })],
  ]
  return (
    <SheetModal isOpen={isOpen} onClose={onClose} labelledBy='borrow-safe-title'>
      <div className='borrow-sheet' data-testid='borrow-safe-sheet'>
        <h2 id='borrow-safe-title' className='advance-review__title'>
          {copy.safeTitle}
        </h2>
        <dl className='borrow-faq'>
          {answers.map(([q, a]) => (
            <div key={q}>
              <dt>{q}</dt>
              <dd>{a}</dd>
            </div>
          ))}
        </dl>
        <div className='review__actions'>
          <Button
            label={copy.gotIt}
            onClick={() => {
              hapticLight()
              onClose()
            }}
            testId='borrow-safe-done'
          />
        </div>
      </div>
    </SheetModal>
  )
}
