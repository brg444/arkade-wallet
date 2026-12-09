import { useEffect, useState } from 'react'
import Button from '../../../../components/Button'
import type { FirmPrice } from '../../../../components/Contract'
import ErrorMessage from '../../../../components/Error'
import Figure from '../../../../components/Figure'
import SheetModal from '../../../../components/SheetModal'
import { backAtEnd, btc, day } from './rows'
import type { useAdvance } from './useAdvance'

type Advance = ReturnType<typeof useAdvance>
type Field = [string, string]

// English-only copy for the review drawer.
const copy = {
  title: 'Review terms',
  receiveAtLeast: 'You receive at least',
  receiveAbout: 'You receive about',
  receiveBitcoin: 'You receive',
  lockUntil: 'Lock {btc} until {date}',
  perYear: '{rate}% a year',
  heldFor: 'Price held {clock}',
  fetching: 'Asking the desk for a firm price.',
  expired: 'This price is no longer held. Ask the desk again for a fresh one.',
  freshQuote: 'Get a fresh quote',
  termsTab: 'Terms',
  maturityTab: 'At maturity',
  settlement: 'Owed at maturity',
  totalCost: 'Total cost',
  upside: 'Upside',
  capAt: 'Capped at {cap}',
  allOfIt: 'All of it',
  marginCalls: 'Margin calls',
  none: 'None',
  ifPrice: 'If Bitcoin ends at',
  getBack: 'You get back',
  nothingBack: 'Nothing',
  know: 'You never send dollars back. If your Bitcoin is worth less than what you owe at maturity, nothing comes back and you keep the dollars.',
  howCost: 'How the cost is worked out',
  ack: 'I never send dollars back. If Bitcoin ends at or below {price} on {date}, none of my locked Bitcoin comes back.',
  ackFloor:
    'I get at least {target} or my Bitcoin back, and never send dollars back. If Bitcoin ends at or below {price} on {date}, none of my locked Bitcoin comes back.',
  stage: {
    quoting: 'Asking the desk…',
    verifying: 'Checking the contract…',
    funding: 'Locking Bitcoin…',
    waiting_fill: 'Waiting for the desk…',
    swapping: 'Converting to USD…',
    cancelling: 'Cancelling…',
  } as Record<string, string>,
}

const cents = (value: number) =>
  `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
const whole = (value: number) => `$${Math.round(value).toLocaleString('en-US')}`
const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
const fill = (template: string, values: Record<string, string>) =>
  Object.entries(values).reduce((out, [key, value]) => out.replace(`{${key}}`, value), template)

/** Review terms: what you receive and what you lock up top, the terms in two short tabs, then the acknowledgement. */
export default function Review({
  a,
  price,
  isOpen,
  onClose,
  confirm,
  onConfirm,
  onRetry,
}: {
  a: Advance
  price: FirmPrice
  isOpen: boolean
  onClose: () => void
  confirm: string
  onConfirm: () => void
  onRetry: () => void
}) {
  const [tab, setTab] = useState<'terms' | 'maturity'>('terms')
  const [understood, setUnderstood] = useState(false)
  const held = price.state === 'held' ? price : null
  const heldNumber = held?.number
  // a new price is a new acknowledgement
  useEffect(() => setUnderstood(false), [isOpen, heldNumber])
  useEffect(() => {
    if (isOpen) setTab('terms')
  }, [isOpen])

  const request = a.requestParams
  const d = a.disclosure
  const busy = Boolean(held?.busy)
  const spot = a.spotCents ? a.spotCents / 100 : 0
  const date = request ? day(request.expirySec) : ''

  const termFields: Field[] =
    request && d
      ? [
          [copy.settlement, cents(d.strikeUsd)],
          [copy.totalCost, cents(d.allInCostUsd)],
          [
            copy.upside,
            request.limitCents > 0 ? fill(copy.capAt, { cap: whole(request.limitCents / 100) }) : copy.allOfIt,
          ],
          [copy.marginCalls, copy.none],
        ]
      : []

  const maturityFields: Field[] =
    request && spot
      ? [(request.strikeCents / 100) * 0.75, spot, spot * 1.5].map((priceUsd) => {
          const back = backAtEnd(request, priceUsd)
          return [
            whole(priceUsd),
            back > 0 ? `${btc(back)} · ${whole((back / 1e8) * priceUsd)}` : copy.nothingBack,
          ] as Field
        })
      : []

  const fieldRow = ([label, value]: Field, index: number) => (
    <div key={`${label}-${index}`} className='predict-field'>
      <span className='predict-field__label'>{label}</span>
      <span className='predict-field__value'>{value}</span>
    </div>
  )

  const receiveLabel = a.promisesExactFloor
    ? copy.receiveAtLeast
    : d && d.expectedUsdc !== null
      ? copy.receiveAbout
      : copy.receiveBitcoin

  const ack =
    request && d
      ? fill(a.promisesExactFloor && a.usableTargetUsd ? copy.ackFloor : copy.ack, {
          target: cents(a.usableTargetUsd ?? 0),
          price: whole(request.strikeCents / 100),
          date,
        })
      : ''

  const action =
    price.state === 'refused' ? (
      <Button label={price.cta} onClick={price.onCta} testId='contract-firm-refused-cta' />
    ) : price.state === 'expired' ? (
      <Button label={copy.freshQuote} onClick={onRetry} testId='contract-firm-retry' />
    ) : (
      <Button
        label={busy ? (copy.stage[a.stage] ?? confirm) : confirm}
        loading={busy}
        disabled={!held || !understood}
        onClick={onConfirm}
        testId='contract-firm-confirm'
      />
    )

  return (
    <SheetModal isOpen={isOpen} onClose={onClose} dismissible={!busy} labelledBy='advance-review-title'>
      <div className='review advance-review' data-testid='contract-firm-sheet'>
        <h2 id='advance-review-title' className='advance-review__title'>
          {copy.title}
        </h2>

        {price.state === 'refused' ? (
          <div data-testid='contract-firm-refused'>
            <ErrorMessage error text={price.message} />
          </div>
        ) : price.state === 'expired' ? (
          <>
            <div data-testid='contract-firm-expired'>
              <ErrorMessage error text={copy.expired} />
            </div>
            {price.error ? <ErrorMessage error text={price.error} /> : null}
          </>
        ) : price.state === 'fetching' ? (
          <p className='advance-review__wait' role='status'>
            {copy.fetching}
          </p>
        ) : (
          <>
            <section className='advance-review__hero' aria-label={receiveLabel}>
              <span className='advance-review__label'>{receiveLabel}</span>
              <span className='advance-review__figure cx-num' data-testid='contract-firm-figure'>
                <Figure value={price.number} />
              </span>
              {request ? (
                <span className='advance-review__label'>
                  {fill(copy.lockUntil, { btc: btc(request.collateralSats, true), date })}
                </span>
              ) : null}
              <span className='advance-review__meta'>
                {d ? (
                  <span className='advance-review__chip cx-num'>
                    {fill(copy.perYear, { rate: d.impliedAnnualizedRatePct.toFixed(1) })}
                  </span>
                ) : null}
                <span className='advance-review__chip cx-num'>
                  {fill(copy.heldFor, { clock: clock(Math.max(0, price.secondsLeft)) })}
                </span>
              </span>
            </section>

            {price.error ? <ErrorMessage error text={price.error} /> : null}

            <div className='predict-calls advance-tabs' role='tablist'>
              {(['terms', 'maturity'] as const).map((id) => (
                <button
                  key={id}
                  type='button'
                  role='tab'
                  aria-selected={tab === id}
                  aria-checked={tab === id}
                  className='predict-call'
                  disabled={busy}
                  onClick={() => setTab(id)}
                >
                  {id === 'terms' ? copy.termsTab : copy.maturityTab}
                </button>
              ))}
            </div>
            <div className='advance-pane' data-active={tab === 'terms'} data-testid='contract-firm-disclosure'>
              <div className='predict-rows'>{termFields.map(fieldRow)}</div>
            </div>
            <div className='advance-pane' data-active={tab === 'maturity'}>
              <div className='advance-outcomes' role='table' aria-label={copy.maturityTab}>
                <div className='advance-outcomes__row advance-outcomes__head' role='row'>
                  <span role='columnheader'>{copy.ifPrice}</span>
                  <span role='columnheader'>{copy.getBack}</span>
                </div>
                {maturityFields.map(([price, back]) => (
                  <div key={price} className='advance-outcomes__row' role='row'>
                    <span role='cell'>{price}</span>
                    <span role='cell'>{back}</span>
                  </div>
                ))}
              </div>
              <p className='advance-know'>{copy.know}</p>
              {d ? (
                <details className='advance-review__details'>
                  <summary>{copy.howCost}</summary>
                  <p className='advance-know' data-testid='collateral-advance-disclosure'>
                    {d.disclosureText}
                  </p>
                </details>
              ) : null}
            </div>

            <label className='predict-ack'>
              <input
                type='checkbox'
                checked={understood}
                disabled={busy}
                onChange={(event) => setUnderstood(event.target.checked)}
                data-testid='contract-firm-ack'
              />
              <span>{ack}</span>
            </label>
          </>
        )}

        <div className='review__actions'>{action}</div>
      </div>
    </SheetModal>
  )
}
