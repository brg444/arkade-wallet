import { useCallback, useContext, useEffect, useRef, useState } from 'react'
import Button from '../../../components/Button'
import ErrorMessage from '../../../components/Error'
import SheetModal from '../../../components/SheetModal'
import Glyph from '../../../icons/Glyph'
import { prettyFiatAmount } from '../../../lib/format'
import { hapticLight, hapticSuccess } from '../../../lib/haptics'
import {
  QUOTE_SEND_MARGIN_S,
  SovereignFundingUncertain,
  classifyError,
  premiumRate,
  type FirmQuote,
  type QuoteResult,
} from '../../../lib/sovereign/adapter'
import type { WalletSovereignPosition } from '../../../lib/sovereign/storage'
import { Currencies } from '../../../lib/types'
import { ConfigContext } from '../../../providers/config'
import { FiatContext } from '../../../providers/fiat'
import { useOptionsTranslation } from './english'
import { WalletContext } from '../../../providers/wallet'
import {
  errorMessage,
  formatCountdownMmSs,
  formatExpiryShort,
  formatOptionBtc,
  formatShare,
  formatUsdCents,
  refusalMessage,
} from './format'
import { isEarnFlow, shortfall, type DealSnapshot } from './model'

interface ReviewSheetProps {
  isOpen: boolean
  snapshot: DealSnapshot
  nowSec: number
  onClose: () => void
  onRequestQuotes: (terms: DealSnapshot['terms']) => Promise<QuoteResult>
  onFundQuote: (quote: FirmQuote, spotCents: number, notional: bigint) => Promise<WalletSovereignPosition>
  onFunded: (pos: WalletSovereignPosition) => void
}

/** A firm price moving more than this from the estimate is called out before sending. */
const DRIFT_WARN = 0.2

/**
 * The desk's firm price, held for a short while, and the one tap that commits to
 * it. While the transfer is in flight the sheet cannot be dismissed; if the wallet
 * cannot tell whether it landed, it opens the position rather than offering to
 * send again.
 */
export default function ReviewSheet({
  isOpen,
  snapshot,
  nowSec,
  onClose,
  onRequestQuotes,
  onFundQuote,
  onFunded,
}: ReviewSheetProps) {
  const { config: walletConfig } = useContext(ConfigContext)
  const { toFiat } = useContext(FiatContext)
  const { availableBalance, balance, balanceBreakdown } = useContext(WalletContext)
  const { language, t } = useOptionsTranslation()

  const [loading, setLoading] = useState(false)
  const [funding, setFunding] = useState(false)
  const [quote, setQuote] = useState<FirmQuote | null>(null)
  const [error, setError] = useState('')
  const [understood, setUnderstood] = useState(false)
  const seq = useRef(0)

  const { terms, flow } = snapshot
  const earn = isEarnFlow(flow)
  const unit = walletConfig.unit
  const btc = (sats: bigint | number) => formatOptionBtc(sats, unit)
  const showFiat = walletConfig.currency !== Currencies.BTC && toFiat(100_000_000) > 0

  const fetchQuote = useCallback(async () => {
    const mine = ++seq.current
    setLoading(true)
    setError('')
    setQuote(null)
    try {
      const res = await onRequestQuotes(terms)
      if (mine !== seq.current) return
      if (res.quotes.length > 0) setQuote(res.quotes[0]!)
      else setError(refusalMessage(t, res.refusalCodes[0] ?? 'no_answer'))
    } catch (err) {
      if (mine !== seq.current) return
      const code = classifyError('quote', err)
      setError(err instanceof Error && code === 'unknown' ? err.message : errorMessage(t, code))
    } finally {
      if (mine === seq.current) setLoading(false)
    }
  }, [onRequestQuotes, t, terms])

  useEffect(() => {
    if (!isOpen) {
      seq.current += 1
      setQuote(null)
      setError('')
      setLoading(false)
      setFunding(false)
      setUnderstood(false)
      return
    }
    void fetchQuote()
  }, [fetchQuote, isOpen])

  const left = quote ? Math.max(0, quote.validUntil - nowSec) : 0
  const expiring = Boolean(quote && left < QUOTE_SEND_MARGIN_S)
  const sendSats = quote ? BigInt(quote.sendSats) : 0n
  const premium = quote ? BigInt(quote.premium) : 0n
  const rate = quote ? premiumRate(terms, premium, nowSec) : null

  // Spendable balance is checked again against the firm amount, for both Earn and Protect.
  const short = quote ? shortfall(t, sendSats, balance, availableBalance, balanceBreakdown, (s) => btc(s)) : ''

  const estimate = snapshot.indicative?.premium ?? null
  const drift =
    quote && estimate && estimate > 0n ? Math.abs(Number(premium) - Number(estimate)) / Number(estimate) : null

  const confirm = async () => {
    if (!quote || funding || expiring || short || !understood) return
    hapticLight()
    setFunding(true)
    setError('')
    try {
      const pos = await onFundQuote(quote, snapshot.spotCents ?? terms.strike, terms.notional)
      hapticSuccess()
      onFunded(pos)
    } catch (err) {
      if (err instanceof SovereignFundingUncertain) {
        // The transfer may have reached the operator: open the saved position instead of offering to send twice.
        onFunded(err.position)
        return
      }
      const code = classifyError('send', err)
      setError(err instanceof Error && code === 'unknown' ? err.message : errorMessage(t, code))
      setFunding(false)
    }
  }

  const title =
    flow === 'cap'
      ? t('sovereign.reviewCap', { strike: formatUsdCents(terms.strike) })
      : flow === 'carry'
        ? t('sovereign.reviewCarry', { strike: formatUsdCents(terms.strike) })
        : t('sovereign.reviewProtect', { strike: formatUsdCents(terms.strike) })

  return (
    <SheetModal isOpen={isOpen} onClose={onClose} labelledBy='sovereign-review-title' dismissible={!funding}>
      <div
        className='review sovereign-review'
        data-testid='sovereign-firm-quote-sheet'
        data-funding={funding ? 'true' : 'false'}
      >
        <div className='review__who'>
          <span className='predict-well predict-well--lg'>
            <Glyph
              name={flow === 'cap' ? 'trendUp' : flow === 'carry' ? 'trendDown' : 'shield'}
              size={26}
              strokeWidth={2}
            />
          </span>
          <h2 id='sovereign-review-title' className='review__destination'>
            {title}
          </h2>
          <p className='predict-note sovereign-review__meta'>
            {quote
              ? t('sovereign.reviewMeta', {
                  desk: quote.desk || t('sovereign.deskUnnamed'),
                  date: formatExpiryShort(terms.expiry, language),
                })
              : t('sovereign.reviewMetaNoDesk', { date: formatExpiryShort(terms.expiry, language) })}
          </p>
        </div>

        <section
          className='transaction-amount-summary'
          aria-label={earn ? t('sovereign.paidToday') : t('sovereign.payOnce')}
        >
          <span className='transaction-amount-summary__label'>
            {earn ? t('sovereign.paidToday') : t('sovereign.payOnce')}
          </span>
          <span className='transaction-amount-summary__value' data-testid='sovereign-firm-figure'>
            {quote ? btc(premium) : loading ? '…' : '—'}
          </span>
          {quote ? (
            <span className='transaction-amount-summary__label'>
              {earn && rate ? t('sovereign.shareFor', { pct: formatShare(rate.term), days: rate.days }) : ''}
              {earn && rate && showFiat ? ' · ' : ''}
              {showFiat
                ? t('sovereign.aboutFiat', {
                    amount: prettyFiatAmount(toFiat(Number(premium)), walletConfig.currency, {
                      maximumFractionDigits: 0,
                    }),
                  })
                : ''}
            </span>
          ) : null}
        </section>

        <ErrorMessage error={Boolean(error)} text={error} />

        {quote ? (
          <div className='predict-rows' data-testid='sovereign-quote-rows'>
            <div className='predict-field'>
              <span className='predict-field__label'>{earn ? t('sovereign.youLock') : t('sovereign.youSend')}</span>
              <span className='predict-field__value'>{btc(sendSats)}</span>
            </div>
            <div className='predict-field'>
              <span className='predict-field__label'>{t('sovereign.priceHolds')}</span>
              <span className='predict-field__value' data-testid='sovereign-quote-ttl'>
                {expiring ? t('sovereign.priceExpired') : formatCountdownMmSs(left)}
              </span>
            </div>
          </div>
        ) : loading ? (
          <p className='predict-note' data-testid='sovereign-quote-loading'>
            {t('sovereign.askingDesk')}
          </p>
        ) : null}

        {quote && drift !== null && drift > DRIFT_WARN ? (
          <p className='sovereign-notice sovereign-notice--warn' role='status' data-testid='sovereign-drift-warning'>
            {t('sovereign.driftWarning', { pct: Math.round(drift * 100) })}
          </p>
        ) : quote && snapshot.surfaceUnavailable ? (
          <p className='sovereign-notice' role='status'>
            {t('sovereign.noEstimateToCompare')}
          </p>
        ) : null}

        {short ? (
          <p
            className='predict-estimate predict-estimate--error'
            role='alert'
            data-testid='sovereign-firm-insufficient'
          >
            {short}
          </p>
        ) : null}

        {quote && !expiring ? (
          <label className='predict-ack'>
            <input
              type='checkbox'
              checked={understood}
              disabled={funding}
              onChange={(e) => setUnderstood(e.target.checked)}
              data-testid='sovereign-risk-ack'
            />
            <span>
              {earn
                ? t('sovereign.ackEarn', {
                    amount: btc(sendSats),
                    date: formatExpiryShort(terms.expiry, language),
                  })
                : t('sovereign.ackProtect', { amount: btc(premium) })}
            </span>
          </label>
        ) : null}

        <div className='review__actions'>
          {quote && !expiring ? (
            <Button
              label={
                funding
                  ? t('sovereign.sending')
                  : earn
                    ? t('sovereign.confirmLock', { amount: btc(sendSats) })
                    : t('sovereign.confirmPay', { amount: btc(sendSats) })
              }
              disabled={funding || Boolean(short) || !understood}
              onClick={() => void confirm()}
              testId='sovereign-confirm-send'
            />
          ) : (
            <Button
              label={loading ? t('sovereign.askingDeskShort') : t('sovereign.refreshPrice')}
              disabled={loading || funding}
              onClick={() => void fetchQuote()}
              testId='sovereign-refresh-quote'
            />
          )}
          <Button
            label={t('common.cancel')}
            clear
            disabled={funding}
            onClick={onClose}
            testId='sovereign-quote-cancel'
          />
        </div>
      </div>
    </SheetModal>
  )
}
