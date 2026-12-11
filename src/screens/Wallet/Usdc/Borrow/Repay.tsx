import { useContext, useEffect } from 'react'
import Button from '../../../../components/Button'
import ErrorMessage from '../../../../components/Error'
import Figure from '../../../../components/Figure'
import SheetModal from '../../../../components/SheetModal'
import { hapticLight, hapticSubtle } from '../../../../lib/haptics'
import type { NclPositionRecord } from '../../../../lib/usdc/ncl'
import { WalletContext } from '../../../../providers/wallet'
import type { useNcl } from '../Advance/useNcl'
import { copy } from './copy'
import { bitcoin, dayShort, dollars, fill, loanTerms } from './model'
import '../Advance/Choose.css'
import './Borrow.css'

type Ncl = ReturnType<typeof useNcl>
export type RepayMode = 'usd_repay' | 'cashless'

const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`

/**
 * Repay: with dollars, the desk takes the repayment in USD and every locked sat comes back;
 * with Bitcoin, the desk keeps enough of the locked Bitcoin to repay and the rest comes back.
 * Both are verified exit quotes, held for a short while before the one button that sends.
 */
export default function Repay({
  pos,
  ncl,
  now,
  mode,
  onMode,
  usdReady,
  isOpen,
  onClose,
}: {
  pos: NclPositionRecord
  ncl: Ncl
  now: number
  mode: RepayMode
  onMode: (mode: RepayMode) => void
  usdReady: boolean
  isOpen: boolean
  onClose: () => void
}) {
  const { availableAssetBalances } = useContext(WalletContext)
  const activeOnSeries = ncl.positions.filter(
    (p) => p.seriesId === pos.seriesId && (p.status === 'open' || p.status === 'exiting'),
  ).length
  const live = activeOnSeries <= 1 ? ncl.longBalances.get(pos.seriesId) : undefined
  const terms = loanTerms(pos, live)
  const spotUsd = ncl.walletSpotCents / 100

  // Ask the desks for this way of repaying each time the drawer opens or the way changes.
  const { requestEarlyExit, clearExitQuote, clearError } = ncl
  useEffect(() => {
    if (!isOpen) return
    clearExitQuote()
    clearError()
    void requestEarlyExit(pos, mode)
    // Only opening the drawer or changing the way asks again: the hook's helpers are new each
    // render and a refreshed record must not re-ask while a price is held.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, mode])

  const quote =
    ncl.exitQuote && ncl.exitQuote.seriesId === pos.seriesId && ncl.exitQuote.mode === mode ? ncl.exitQuote : null
  const busy = ncl.busy
  const secondsLeft = quote ? Math.max(0, Math.min(quote.validUntil, quote.deadline) - now) : 0
  const state =
    ncl.exitQuotingId === pos.id
      ? 'fetching'
      : quote
        ? secondsLeft <= 0 && !busy
          ? 'expired'
          : 'held'
        : ncl.actionError
          ? 'refused'
          : 'fetching'

  const payCents = quote?.repayUsdCents ?? null
  const usdEntry = ncl.entries.find((e) => e.series.seriesId === pos.seriesId)
  const usdScale =
    usdEntry?.usdDecimals != null
      ? BigInt(10) ** BigInt(Math.max(0, usdEntry.usdDecimals - 2))
      : quote?.repayUsdUnits != null &&
          quote.repayUsdCents != null &&
          quote.repayUsdCents > BigInt(0) &&
          quote.repayUsdUnits >= quote.repayUsdCents
        ? quote.repayUsdUnits / quote.repayUsdCents
        : BigInt(1)
  const spendableUsdUnits =
    mode === 'usd_repay' && quote?.repayAssetId
      ? (availableAssetBalances.find((a) => a.assetId.toLowerCase() === quote.repayAssetId!.toLowerCase())?.amount ??
        BigInt(0))
      : null
  const insufficientUsd =
    mode === 'usd_repay' &&
    Boolean(quote?.repayAssetId) &&
    quote?.repayUsdUnits != null &&
    quote.repayUsdUnits > BigInt(0) &&
    spendableUsdUnits !== null &&
    spendableUsdUnits < quote.repayUsdUnits
  const usdHaveCents = spendableUsdUnits !== null ? spendableUsdUnits / usdScale : BigInt(0)
  const usdShortCents =
    insufficientUsd && quote?.repayUsdUnits != null && spendableUsdUnits !== null
      ? (quote.repayUsdUnits - spendableUsdUnits + usdScale - BigInt(1)) / usdScale
      : BigInt(0)

  const rows: [string, string][] = !quote
    ? []
    : mode === 'usd_repay'
      ? [
          [copy.payToday, payCents !== null ? dollars(payCents) : '—'],
          [fill(copy.dueOn, { date: dayShort(pos.expiry) }), dollars(terms.repayCents)],
          ...(payCents !== null && terms.repayCents > payCents
            ? ([[copy.saves, dollars(terms.repayCents - payCents)]] as [string, string][])
            : []),
          [copy.paidFrom, copy.usdAccount],
        ]
      : [
          [copy.bitcoinLocked, bitcoin(quote.btcNotionalSats, true)],
          [
            copy.paidFromLocked,
            `${bitcoin(quote.btcNotionalSats - quote.netBtcOutSats)}${
              spotUsd > 0
                ? ` · ${dollars(Math.round((Number(quote.btcNotionalSats - quote.netBtcOutSats) / 1e8) * spotUsd * 100))}`
                : ''
            }`,
          ],
          [fill(copy.dueOn, { date: dayShort(pos.expiry) }), dollars(terms.repayCents)],
        ]

  const what =
    mode === 'usd_repay'
      ? terms.capCents !== null
        ? copy.allBackCap
        : copy.allBack
      : fill(copy.backNow, { loan: dollars(terms.loanCents, false) })

  const retry = () => {
    clearExitQuote()
    clearError()
    void requestEarlyExit(pos, mode)
  }

  const action =
    state === 'refused' ? (
      <Button label={copy.tryAgain} onClick={retry} testId='borrow-repay-retry' />
    ) : state === 'expired' ? (
      <Button label={copy.freshPrice} onClick={retry} testId='borrow-repay-fresh' />
    ) : state === 'held' && insufficientUsd ? (
      <Button
        label={copy.useLockedBitcoin}
        onClick={() => {
          hapticLight()
          onMode('cashless')
        }}
        testId='borrow-repay-switch-btc'
      />
    ) : (
      <Button
        label={
          busy
            ? copy.repaying
            : mode === 'usd_repay'
              ? fill(copy.repayAmount, { usd: payCents !== null ? dollars(payCents) : '' })
              : copy.repayWithBitcoin
        }
        loading={busy}
        disabled={state !== 'held'}
        onClick={() => {
          hapticLight()
          void ncl.confirmEarlyExit(pos).then((ok) => {
            if (ok) onClose()
          })
        }}
        testId='borrow-repay-confirm'
      />
    )

  return (
    <SheetModal isOpen={isOpen} onClose={onClose} dismissible={!busy} labelledBy='borrow-repay-title'>
      <div className='review advance-review borrow-review' data-testid='borrow-repay-sheet'>
        <h2 id='borrow-repay-title' className='advance-review__title'>
          {copy.repayTitle}
        </h2>
        {usdReady ? (
          <div className='predict-calls' role='radiogroup' aria-label={copy.repayWith}>
            {(['usd_repay', 'cashless'] as const).map((id) => (
              <button
                key={id}
                type='button'
                role='radio'
                aria-checked={mode === id}
                className='predict-call'
                disabled={busy}
                data-testid={`borrow-repay-${id}`}
                onClick={() => {
                  hapticSubtle()
                  onMode(id)
                }}
              >
                {id === 'usd_repay' ? copy.withDollars : copy.withBitcoin}
              </button>
            ))}
          </div>
        ) : null}

        {state === 'refused' ? (
          <div data-testid='borrow-repay-refused'>
            <ErrorMessage error text={copy.repayRefused} />
          </div>
        ) : state === 'expired' ? (
          <ErrorMessage error text={copy.repayExpired} />
        ) : state === 'fetching' || !quote ? (
          <p className='advance-review__wait' role='status'>
            {copy.repayingFetch}
          </p>
        ) : (
          <>
            <section className='advance-review__hero' aria-label={copy.cameBack}>
              <span className='advance-review__figure cx-num' data-testid='borrow-repay-figure'>
                <Figure value={bitcoin(mode === 'usd_repay' ? quote.btcNotionalSats : quote.netBtcOutSats, true)} />
              </span>
              <span className='advance-review__label'>{what}</span>
              <span className='advance-review__meta'>
                <span className='advance-review__chip cx-num'>
                  {fill(copy.priceHeld, { clock: clock(secondsLeft) })}
                </span>
              </span>
            </section>
            <div className='predict-rows' data-testid='borrow-repay-terms'>
              {rows.map(([label, value]) => (
                <div key={label} className='predict-field'>
                  <span className='predict-field__label'>{label}</span>
                  <span className='predict-field__value cx-num'>{value}</span>
                </div>
              ))}
            </div>
            {insufficientUsd ? (
              <div data-testid='borrow-repay-short-usd'>
                <ErrorMessage
                  error
                  text={fill(copy.repayShortUsd, { have: dollars(usdHaveCents), short: dollars(usdShortCents) })}
                />
              </div>
            ) : ncl.actionError ? (
              <ErrorMessage error text={ncl.actionError} />
            ) : null}
          </>
        )}

        <div className='review__actions'>{action}</div>
      </div>
    </SheetModal>
  )
}
