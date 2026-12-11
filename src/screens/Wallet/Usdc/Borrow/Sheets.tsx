import Button from '../../../../components/Button'
import SheetModal from '../../../../components/SheetModal'
import { hapticLight } from '../../../../lib/haptics'
import { copy } from './copy'
import { backAt, dollars, fill, percent, type LockOption } from './model'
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

const whole = (cents: number) => dollars(Math.round(cents / 100) * 100, false)

/** Capping your gains: the two payoffs drawn, and what comes back at three closing prices. */
export function CapHelpSheet({
  isOpen,
  onClose,
  uncapped,
  capped,
  strike2,
  spotCents,
}: {
  isOpen: boolean
  onClose: () => void
  uncapped: LockOption | null
  capped: LockOption | null
  strike2: bigint
  spotCents: number
}) {
  const ready = uncapped && capped && strike2 > BigInt(0)
  const capCents = Number(strike2)
  const rows = ready
    ? [
        { cents: spotCents, note: copy.capHelpToday },
        { cents: capCents, note: copy.capHelpTheCap },
        { cents: Math.round((capCents * 1.25) / 1_000_000) * 1_000_000, note: '' },
      ]
        .filter((row) => row.cents > 0)
        .map(({ cents, note }) => ({
          price: whole(cents),
          note,
          all: whole(backAt(uncapped.lockSats, uncapped.entry.series.strike1, BigInt(0), cents)),
          cap: whole(backAt(capped.lockSats, capped.entry.series.strike1, strike2, cents)),
        }))
    : []

  return (
    <SheetModal isOpen={isOpen} onClose={onClose} labelledBy='borrow-cap-help-title'>
      <div className='predict-intro advance-cap-help' data-testid='borrow-cap-help-sheet'>
        <svg className='predict-intro__art' viewBox='0 0 320 112' aria-hidden='true'>
          <polygon className='advance-art__given' points='200,54 320,8 320,54' />
          <line className='predict-chart__close' x1='200' x2='200' y1='0' y2='112' />
          <path className='advance-art__all' d='M0,104 L70,104 L320,8' />
          <path className='advance-art__cap' d='M0,104 L70,104 L200,54 L320,54' />
        </svg>
        <p className='advance-art__legend'>
          <span>
            <i className='advance-art__key advance-art__key--all' />
            {copy.capHelpKeepAll}
          </span>
          <span>
            <i className='advance-art__key' />
            {copy.capHelpCapped}
          </span>
          <span>
            <i className='advance-art__key advance-art__key--given' />
            {copy.capHelpGiven}
          </span>
        </p>
        <h2 id='borrow-cap-help-title' className='predict-intro__title'>
          {copy.capHelpTitle}
        </h2>
        <p className='predict-intro__body'>
          {fill(copy.capHelpBody, {
            cap: dollars(strike2, false),
            all: uncapped ? percent(uncapped.apr) : '',
            capped: capped ? percent(capped.apr) : '',
          })}
        </p>
        {ready && rows.length > 0 ? (
          <div className='advance-compare' role='table' aria-label={copy.capHelpTitle}>
            <div className='advance-compare__row advance-compare__head' role='row'>
              <span role='columnheader'>{copy.capHelpEndsAt}</span>
              <span role='columnheader'>{copy.capHelpKeepAll}</span>
              <span role='columnheader'>{copy.capHelpCapped}</span>
            </div>
            {rows.map((row) => (
              <div key={row.price + row.note} className='advance-compare__row' role='row'>
                <span role='cell'>
                  {row.price}
                  {row.note ? <small>{row.note}</small> : null}
                </span>
                <span role='cell'>{row.all}</span>
                <span role='cell'>{row.cap}</span>
              </div>
            ))}
            <div className='advance-compare__row' role='row'>
              <span role='cell'>{copy.capHelpApr}</span>
              <span role='cell'>{percent(uncapped.apr)}</span>
              <span role='cell' className='advance-compare__win'>
                {percent(capped.apr)}
              </span>
            </div>
          </div>
        ) : null}
        <p className='predict-note mt-3'>{copy.capHelpNote}</p>
        <div className='mt-4'>
          <Button
            label={copy.gotIt}
            onClick={() => {
              hapticLight()
              onClose()
            }}
            testId='borrow-cap-help-done'
          />
        </div>
      </div>
    </SheetModal>
  )
}
