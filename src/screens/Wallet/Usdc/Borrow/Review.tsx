import { useEffect, useState } from 'react'
import Button from '../../../../components/Button'
import ErrorMessage from '../../../../components/Error'
import Figure from '../../../../components/Figure'
import SheetModal from '../../../../components/SheetModal'
import Glyph from '../../../../icons/Glyph'
import { hapticLight } from '../../../../lib/haptics'
import type { useNcl } from '../Advance/useNcl'
import { copy } from './copy'
import { bitcoin, dayLong, dollars, fill, percent } from './model'
import '../Advance/Choose.css'
import './Borrow.css'

type Ncl = ReturnType<typeof useNcl>

const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`

/** What stopped the firm rate, in the borrower's words: what happened, that nothing was sent, what to do. */
export const refusal = (raw: string) => {
  const text = raw.toLowerCase()
  if (text.includes('unlock your usd account')) return raw
  if (text.includes('satora')) return raw
  if (text.includes('expired')) return copy.expired
  // "No verified market maker quote" means no desk answered in time, not a failed check
  if (/no (verified )?market maker quote/.test(text)) return copy.refusedNoDesk
  if (text.includes('audit') || text.includes('verif') || text.includes('pinned') || text.includes('emulator'))
    return copy.refusedAudit
  if (text.includes('spot') || text.includes('price')) return copy.refusedPrice
  if (text.includes('quote') || text.includes('market maker') || text.includes('desk')) return copy.refusedNoDesk
  return copy.refusedOther
}

/**
 * Review loan: the firm rate the wallet verified, held for a short while, with every term, the
 * acknowledgement in the borrower's own numbers, and the one button that locks the Bitcoin.
 */
export default function BorrowReview({
  ncl,
  now,
  isOpen,
  onClose,
  onSafe,
  onRetry,
}: {
  ncl: Ncl
  now: number
  isOpen: boolean
  onClose: () => void
  onSafe: () => void
  onRetry: () => void
}) {
  const [understood, setUnderstood] = useState(false)
  const firm = ncl.firmOpen
  const quote = firm?.quote ?? null
  useEffect(() => setUnderstood(false), [isOpen, quote?.quoteId])

  const busy = ncl.busy
  const endsAt = quote ? Math.min(quote.validUntil, quote.deadline) : 0
  const secondsLeft = Math.max(0, endsAt - now)
  const state = ncl.firmLoading
    ? 'fetching'
    : quote
      ? secondsLeft <= 0 && !busy
        ? 'expired'
        : 'held'
      : ncl.actionError
        ? 'refused'
        : 'fetching'

  const expiry = firm ? Number(firm.series.expiry) : 0
  const capped = firm ? firm.series.strike2 > BigInt(0) : false
  const receivesUsd = Boolean(quote && (quote.payoutRail === 'usd' || firm?.satoraSwap))
  const heroValue = quote
    ? firm?.satoraSwap
      ? dollars(firm.satoraSwap.targetUsdcCents)
      : quote.payoutRail === 'usd'
        ? dollars(quote.loanAmountCents)
        : bitcoin(quote.payoutAmount, true)
    : ''
  // On mainnet the Bitcoin payout is converted to USDC by Satora, so less than the loan arrives:
  // the fee is shown, and the rate and total cost are worked out on what the borrower receives.
  const receivedCents = quote ? (firm?.satoraSwap?.targetUsdcCents ?? quote.loanAmountCents) : BigInt(0)
  const conversionFeeCents = quote ? quote.loanAmountCents - receivedCents : BigInt(0)
  const costCents = quote ? quote.repaymentAmountCents - receivedCents : BigInt(0)
  const daysLeft = quote ? Math.max(1 / 24, (expiry - now) / 86_400) : 1
  const effectiveApr =
    quote && receivedCents > BigInt(0) ? (Number(costCents) / Number(receivedCents)) * (365 / daysLeft) : 0
  const ack = quote
    ? [
        fill(copy.ack, {
          strike: dollars(firm!.series.strike1, false),
          date: dayLong(expiry).replace(/, \d{4}$/, ''),
          loan: dollars(receivedCents, conversionFeeCents > BigInt(0)),
        }),
        capped ? fill(copy.ackCap, { cap: dollars(firm!.series.strike2, false) }) : '',
        copy.ackNever,
      ]
        .filter(Boolean)
        .join(' ')
    : ''

  const rows: [string, string][] = quote
    ? [
        [copy.youLock, bitcoin(quote.btcNotionalSats, true)],
        [copy.youRepay, fill(copy.repayBy, { usd: dollars(quote.repaymentAmountCents), date: dayLong(expiry) })],
        ...(conversionFeeCents > BigInt(0)
          ? ([[copy.conversionFee, dollars(conversionFeeCents)]] as [string, string][])
          : []),
        [
          copy.apr,
          costCents > BigInt(0)
            ? fill(copy.aprTotal, { rate: percent(effectiveApr), usd: dollars(costCents) })
            : copy.noInterest,
        ],
        ...(capped
          ? ([[copy.gains, fill(copy.cappedAt, { price: dollars(firm!.series.strike2, false) })]] as [string, string][])
          : []),
        [copy.repayEarly, copy.anytime],
      ]
    : []

  const action =
    state === 'refused' ? (
      <Button label={copy.tryAgain} onClick={onRetry} testId='borrow-firm-retry' />
    ) : state === 'expired' ? (
      <Button label={copy.freshRate} onClick={onRetry} testId='borrow-firm-fresh' />
    ) : (
      <Button
        label={
          busy ? copy.opening : quote ? fill(copy.borrow, { usd: dollars(quote.loanAmountCents, false) }) : copy.review
        }
        loading={busy}
        disabled={state !== 'held' || !understood}
        onClick={() => void ncl.confirmFirmOpen().then((ok) => ok && onClose())}
        testId='borrow-confirm'
      />
    )

  return (
    <SheetModal isOpen={isOpen} onClose={onClose} dismissible={!busy} labelledBy='borrow-review-title'>
      <div className='review advance-review borrow-review' data-testid='borrow-review-sheet'>
        <h2 id='borrow-review-title' className='advance-review__title'>
          {copy.reviewTitle}
        </h2>

        {state === 'refused' ? (
          <div data-testid='borrow-refused'>
            <ErrorMessage error text={refusal(ncl.actionError)} />
          </div>
        ) : state === 'expired' ? (
          <div data-testid='borrow-expired'>
            <ErrorMessage error text={copy.expired} />
          </div>
        ) : state === 'fetching' || !quote ? (
          <p className='advance-review__wait' role='status'>
            {copy.fetching}
          </p>
        ) : (
          <>
            <section className='advance-review__hero' aria-label={copy.youBorrowed}>
              <span className='advance-review__figure cx-num' data-testid='borrow-firm-figure'>
                <Figure value={heroValue} />
              </span>
              <span className='advance-review__label'>{receivesUsd ? copy.toUsdAccount : copy.toWallet}</span>
              <span className='advance-review__meta'>
                <span className='advance-review__chip borrow-chip'>
                  <Glyph name='check' size={14} strokeWidth={2.25} />
                  {copy.noLiquidations}
                </span>
                <span className='advance-review__chip cx-num'>
                  {fill(copy.rateHeld, { clock: clock(secondsLeft) })}
                </span>
              </span>
            </section>

            <div className='predict-rows' data-testid='borrow-firm-terms'>
              {rows.map(([label, value]) => (
                <div key={label} className='predict-field'>
                  <span className='predict-field__label'>{label}</span>
                  <span className='predict-field__value cx-num'>{value}</span>
                </div>
              ))}
              <button
                type='button'
                className='predict-field borrow-link'
                aria-haspopup='dialog'
                data-testid='borrow-safe'
                onClick={() => {
                  hapticLight()
                  onSafe()
                }}
              >
                <span>{copy.howSafe}</span>
                <Glyph name='chevronRight' size={18} strokeWidth={2} />
              </button>
            </div>

            <label className='predict-ack'>
              <input
                type='checkbox'
                checked={understood}
                disabled={busy}
                onChange={(event) => setUnderstood(event.target.checked)}
                data-testid='borrow-ack'
              />
              <span>{ack}</span>
            </label>
            {ncl.actionError ? <ErrorMessage error text={ncl.actionError} /> : null}
          </>
        )}

        <div className='review__actions'>{action}</div>
      </div>
    </SheetModal>
  )
}
