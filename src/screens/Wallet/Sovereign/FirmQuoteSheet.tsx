import { useCallback, useContext, useEffect, useRef, useState } from 'react'
import Button from '../../../components/Button'
import Figure from '../../../components/Figure'
import SheetModal from '../../../components/SheetModal'
import { prettyNumber } from '../../../lib/format'
import { hapticLight } from '../../../lib/haptics'
import {
  DESK_SPREAD_BPS,
  QUOTE_SEND_MARGIN_S,
  QUOTE_TTL_S,
  SovereignFundingUncertain,
  classifyError,
  premiumRate,
  type FirmQuote,
  type QuoteResult,
} from '../../../lib/sovereign/adapter'
import type { WalletSovereignPosition } from '../../../lib/sovereign/storage'
import { ConfigContext } from '../../../providers/config'
import { useTranslation } from '../../../providers/language'
import { WalletContext } from '../../../providers/wallet'
import type { DealSnapshot } from './StagedFlow'
import { errorMessage, formatApy, formatCountdownMmSs, formatOptionBtc, refusalMessage } from './format'

interface FirmQuoteSheetProps {
  isOpen: boolean
  snapshot: DealSnapshot
  onClose: () => void
  onRequestQuotes: (terms: DealSnapshot['terms']) => Promise<QuoteResult>
  onFundQuote: (quote: FirmQuote, spotCents: number, notional: bigint) => Promise<WalletSovereignPosition>
  onFunded: (pos: WalletSovereignPosition) => void
}

const DRIFT_WARN_THRESHOLD = 0.2

export default function FirmQuoteSheet({
  isOpen,
  snapshot,
  onClose,
  onRequestQuotes,
  onFundQuote,
  onFunded,
}: FirmQuoteSheetProps) {
  const { config: walletConfig } = useContext(ConfigContext)
  const { availableBalance, balance, balanceBreakdown } = useContext(WalletContext)
  const { t } = useTranslation()

  const [loading, setLoading] = useState(false)
  const [funding, setFunding] = useState(false)
  const [quote, setQuote] = useState<FirmQuote | null>(null)
  const [error, setError] = useState('')
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000))
  const seqRef = useRef(0)

  const fetchQuote = useCallback(async () => {
    const seq = ++seqRef.current
    setLoading(true)
    setError('')
    setQuote(null)
    try {
      const res = await onRequestQuotes(snapshot.terms)
      if (seq !== seqRef.current) return
      if (res.quotes.length > 0) {
        setQuote(res.quotes[0]!)
      } else {
        const code = res.refusalCodes[0] ?? 'no_answer'
        setError(refusalMessage(t, code))
      }
    } catch (err) {
      if (seq !== seqRef.current) return
      const code = classifyError('quote', err)
      setError(err instanceof Error && code === 'unknown' ? err.message : errorMessage(t, code))
    } finally {
      if (seq === seqRef.current) setLoading(false)
    }
  }, [onRequestQuotes, snapshot.terms, t])

  useEffect(() => {
    if (!isOpen) {
      seqRef.current += 1
      setQuote(null)
      setError('')
      setLoading(false)
      setFunding(false)
      return
    }
    void fetchQuote()
  }, [fetchQuote, isOpen])

  useEffect(() => {
    if (!isOpen) return
    setNowSec(Math.floor(Date.now() / 1000))
    const id = setInterval(() => setNowSec(Math.floor(Date.now() / 1000)), 1_000)
    return () => clearInterval(id)
  }, [isOpen])

  const secondsLeft = quote ? Math.max(0, quote.validUntil - nowSec) : 0
  const expiringSoon = Boolean(quote && secondsLeft < QUOTE_SEND_MARGIN_S)
  const isEarn = snapshot.terms.side === 0
  const sendSats = quote ? BigInt(quote.sendSats) : 0n
  const premiumSats = quote ? BigInt(quote.premium) : 0n
  const rate = quote ? premiumRate(snapshot.terms, premiumSats, nowSec) : null

  // Re-check spendable balance at firm-quote time for BOTH Earn (collateral) and Protect (firm premium).
  const insufficientBalance = Boolean(quote && sendSats > BigInt(availableBalance))
  const insufficientMessage = (() => {
    if (!insufficientBalance) return ''
    if (balance <= availableBalance) return t('send.insufficientFunds')
    const available = prettyNumber(availableBalance)
    const settling = (balanceBreakdown?.pendingSettlement ?? 0) + (balanceBreakdown?.reserved ?? 0)
    if (settling > 0) return t('sovereign.insufficientSettling', { available, amount: prettyNumber(settling) })
    const swapLocked = balanceBreakdown?.contractLocked ?? 0
    if (swapLocked > 0) return t('sovereign.insufficientSwapLocked', { available, amount: prettyNumber(swapLocked) })
    const boarding = balanceBreakdown?.boarding ?? 0
    if (boarding > 0) return t('sovereign.insufficientBoarding', { available, amount: prettyNumber(boarding) })
    const recoverable = balanceBreakdown?.recoverable ?? 0
    if (recoverable > 0) return t('sovereign.insufficientRecoverable', { available, amount: prettyNumber(recoverable) })
    return t('sovereign.insufficientAvailable', { available })
  })()

  // Compare firm quote against frozen indicative estimate (>20% drift warning).
  const estSats = snapshot.indicative?.premium ?? null
  const driftRatio =
    quote && estSats && estSats > 0n ? Math.abs(Number(premiumSats) - Number(estSats)) / Number(estSats) : null
  const hasDriftWarning = driftRatio !== null && driftRatio > DRIFT_WARN_THRESHOLD

  const handleConfirm = async () => {
    if (!quote || funding || expiringSoon || insufficientBalance) return
    hapticLight()
    setFunding(true)
    setError('')
    try {
      const pos = await onFundQuote(quote, snapshot.spotCents ?? snapshot.terms.strike, snapshot.terms.notional)
      onFunded(pos)
    } catch (err) {
      if (err instanceof SovereignFundingUncertain) {
        onFunded(err.position)
        return
      }
      const code = classifyError('send', err)
      setError(err instanceof Error && code === 'unknown' ? err.message : errorMessage(t, code))
    } finally {
      setFunding(false)
    }
  }

  return (
    <SheetModal isOpen={isOpen} onClose={onClose} labelledBy='sovereign-quote-title' dismissible={!funding}>
      <div
        className='sovereign-sheet'
        data-testid='sovereign-firm-quote-sheet'
        data-funding={funding ? 'true' : 'false'}
      >
        <h2 id='sovereign-quote-title' className='sovereign-sheet__title'>
          {t('sovereign.firmQuoteTitle')}
        </h2>

        {loading ? (
          <div className='sovereign-quote-loading'>
            <p className='sovereign-note'>{t('sovereign.requestingFirmPrice')}</p>
          </div>
        ) : quote ? (
          <>
            <div className='sovereign-deal__hero'>
              <span className='sovereign-deal__hero-label'>
                {isEarn ? t('sovereign.firmYieldLabel') : t('sovereign.firmCostLabel')}
              </span>
              <p className='sovereign-deal__hero-figure' data-testid='sovereign-firm-figure'>
                <Figure value={formatOptionBtc(premiumSats, walletConfig.unit)} />
              </p>
              <div className='flex flex-wrap items-center justify-center gap-2'>
                {isEarn && rate ? (
                  <span className='sovereign-pill sovereign-pill--brand'>{formatApy(rate.apy)} APY</span>
                ) : null}
                <span className='sovereign-pill'>
                  {t('sovereign.quotedByDesk', { desk: quote.desk || 'Desk', spread: `${DESK_SPREAD_BPS / 100}%` })}
                </span>
              </div>
            </div>

            {/* TTL progress bar */}
            <div className='sovereign-ttl'>
              <div className='sovereign-ttl__row'>
                <span className='sovereign-note'>
                  {expiringSoon ? t('sovereign.quoteExpiredPrompt') : t('sovereign.priceValidFor')}
                </span>
                <span className='sovereign-ttl__clock' data-testid='sovereign-quote-ttl'>
                  {formatCountdownMmSs(secondsLeft)}
                </span>
              </div>
              <span className='predict-progress'>
                <span style={{ width: `${Math.min(100, (secondsLeft / QUOTE_TTL_S) * 100)}%` }} />
              </span>
            </div>

            {hasDriftWarning ? (
              <p className='sovereign-warning' role='status' data-testid='sovereign-drift-warning'>
                {t('sovereign.driftWarning', {
                  pct: Math.round((driftRatio ?? 0) * 100),
                })}
              </p>
            ) : snapshot.surfaceUnavailable ? (
              <p className='sovereign-banner' role='status'>
                {t('sovereign.firmNoEstimateNotice')}
              </p>
            ) : null}

            {insufficientMessage ? (
              <p className='sovereign-error' role='alert' data-testid='sovereign-firm-insufficient'>
                {insufficientMessage}
              </p>
            ) : null}

            <ol className='sovereign-steps-summary'>
              <li>{t('sovereign.sendStep1', { amount: formatOptionBtc(sendSats, walletConfig.unit) })}</li>
              <li>
                {isEarn
                  ? t('sovereign.sendStep2Earn', { premium: formatOptionBtc(premiumSats, walletConfig.unit) })
                  : t('sovereign.sendStep2Protect')}
              </li>
              <li>{t('sovereign.sendStep3')}</li>
            </ol>
          </>
        ) : null}

        {error ? (
          <p className='sovereign-error' role='alert' data-testid='sovereign-quote-error'>
            {error}
          </p>
        ) : null}

        <div className='mt-4 flex flex-col gap-2'>
          {quote && !expiringSoon ? (
            <Button
              label={
                funding
                  ? t('sovereign.sendingFunds')
                  : t('sovereign.confirmSend', { amount: formatOptionBtc(sendSats, walletConfig.unit) })
              }
              disabled={funding || insufficientBalance}
              onClick={handleConfirm}
              testId='sovereign-confirm-send'
            />
          ) : (
            <Button
              label={t('sovereign.refreshPrice')}
              disabled={loading || funding}
              onClick={() => void fetchQuote()}
              testId='sovereign-refresh-quote'
            />
          )}
          <Button
            label={t('common.cancel')}
            secondary
            disabled={funding}
            onClick={onClose}
            testId='sovereign-quote-cancel'
          />
        </div>
      </div>
    </SheetModal>
  )
}
