import { useEffect, useState } from 'react'
import Button from '../../../../components/Button'
import type { FirmPrice } from '../../../../components/Contract'
import ErrorMessage from '../../../../components/Error'
import Figure from '../../../../components/Figure'
import SheetModal from '../../../../components/SheetModal'
import Glyph from '../../../../icons/Glyph'
import { prettyDate } from '../../../../lib/format'
import { useTranslation } from '../../../../providers/language'
import { backAtEnd, btc } from './rows'
import type { useAdvance } from './useAdvance'

type Advance = ReturnType<typeof useAdvance>
type Field = [string, string]

// English-only copy, as in the review drawer before the shared contract flow.
const copy = {
  reviewHeadline: 'Lock {btc} until {date}',
  receiveAtLeast: 'You receive at least',
  receiveAbout: 'You receive about',
  receiveBitcoin: 'You receive',
  annualCost: 'Annual cost',
  perYear: 'a year',
  heldFor: 'Price held for',
  fetching: 'Asking the desk for a firm price.',
  expired: 'This price is no longer held. Ask the desk again for a fresh one.',
  freshQuote: 'Get a fresh quote',
  ltv: 'LTV',
  matures: 'Matures',
  days: 'days',
  settlement: 'Settlement at maturity',
  surplus: 'Expected surplus',
  totalCost: 'Total cost',
  upside: 'Upside',
  capAt: 'Capped at',
  allOfIt: 'All of it',
  termsTab: 'Terms',
  maturityTab: 'At maturity',
  ifPrice: 'What comes back if Bitcoin’s price is',
  at: 'At',
  nothingBack: 'Nothing, you keep the dollars',
  know: 'You do not send dollars back. At maturity the settlement amount is paid out of your locked Bitcoin at that day’s price and the rest returns to your wallet. Below your strike, the collateral covers it and you keep the dollars.',
  noEarlyExit: 'No margin calls during the term. You can settle early anytime from Your contracts.',
  ack: 'I understand I don’t send dollars back. At maturity {settlement} worth of my locked Bitcoin settles this, and below {strike} none of it comes back.',
  ackGuaranteedFloor:
    'I understand I receive at least {target}, or my Bitcoin back, and I don’t send dollars back. At maturity {settlement} worth of my locked Bitcoin settles this, and below {strike} none of it comes back.',
  cancel: 'Cancel',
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

/** The review drawer: what you receive, the terms and what comes back, then the acknowledgement. */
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
  const { language } = useTranslation()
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

  const termFields: Field[] =
    request && d
      ? [
          [copy.ltv, `${a.ltvPct}%`],
          [copy.matures, `${prettyDate(request.expirySec, language)} · ${Math.round(d.tenorDays)} ${copy.days}`],
          [copy.settlement, cents(d.strikeUsd)],
          ...(d.expectedUsdc !== null && a.usableTargetUsd && d.expectedUsdc > a.usableTargetUsd
            ? [[copy.surplus, cents(d.expectedUsdc - a.usableTargetUsd)] as Field]
            : []),
          [copy.totalCost, cents(d.allInCostUsd)],
          [copy.upside, request.limitCents > 0 ? `${copy.capAt} ${whole(request.limitCents / 100)}` : copy.allOfIt],
        ]
      : []

  const maturityFields: Field[] =
    request && spot
      ? [(request.strikeCents / 100) * 0.75, spot, spot * 1.5].map((priceUsd) => {
          const back = backAtEnd(request, priceUsd)
          return [
            `${copy.at} ${whole(priceUsd)}`,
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
      ? (a.promisesExactFloor && a.usableTargetUsd ? copy.ackGuaranteedFloor : copy.ack)
          .replace('{target}', cents(a.usableTargetUsd ?? 0))
          .replace('{settlement}', cents(d.strikeUsd))
          .replace('{strike}', whole(request.strikeCents / 100))
      : ''

  const actions =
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
      <div className='review' data-testid='contract-firm-sheet'>
        <div className='review__who'>
          <span className='predict-well predict-well--lg'>
            <Glyph name='lock' size={26} strokeWidth={2} />
          </span>
          <h2 id='advance-review-title' className='review__destination'>
            {request
              ? copy.reviewHeadline
                  .replace('{btc}', btc(request.collateralSats, true))
                  .replace('{date}', prettyDate(request.expirySec, language))
              : copy.fetching}
          </h2>
        </div>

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
          <p className='predict-note' role='status'>
            {copy.fetching}
          </p>
        ) : (
          <>
            <section className='transaction-amount-summary' aria-label={receiveLabel}>
              <span className='transaction-amount-summary__label'>{receiveLabel}</span>
              <span className='transaction-amount-summary__value' data-testid='contract-firm-figure'>
                <Figure value={price.number} />
              </span>
              <span className='transaction-amount-summary__label'>
                {d ? `${copy.annualCost} ${d.impliedAnnualizedRatePct.toFixed(1)}% ${copy.perYear} · ` : ''}
                {copy.heldFor} <b className='cx-num'>{clock(Math.max(0, price.secondsLeft))}</b>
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
              <h3 className='advance-pane-title'>{copy.ifPrice}</h3>
              <div className='predict-rows'>{maturityFields.map(fieldRow)}</div>
              <p className='advance-know'>{copy.know}</p>
              {d ? (
                <p className='advance-know' data-testid='collateral-advance-disclosure'>
                  {d.disclosureText}
                </p>
              ) : null}
            </div>

            <p className='predict-note'>{copy.noEarlyExit}</p>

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

        <div className='review__actions'>
          {actions}
          <Button onClick={onClose} label={copy.cancel} clear disabled={busy} />
        </div>
      </div>
    </SheetModal>
  )
}
