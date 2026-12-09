import { useCallback, useEffect, useRef, useState } from 'react'
import { FirmPriceSheet, type FirmPrice } from '../../../components/Contract'
import { hapticLight, hapticSuccess } from '../../../lib/haptics'
import { type PredictKind } from '../../../lib/predict/constants'
import { PredictFundingUncertain, type PredictQuote } from '../../../lib/predict/engine'
import type { PredictPosition } from '../../../lib/predict/storage'
import { formatSats, predictTerms, t } from './rows'

// The desk's refusal codes in plain words; any other reason is the desk's own sentence.
const refusalText = (note: string) =>
  note === 'no_answer'
    ? t('predict.refusedNoAnswer')
    : note === 'price_skew'
      ? t('predict.refusedPriceMoved')
      : note === 'payout'
        ? t('predict.refusedPayout')
        : t('predict.refusedReason', { reason: note || t('common.unknown') })

interface FirmPriceProps {
  isOpen: boolean
  onClose: () => void
  kind: PredictKind
  lineCents: number
  expiry: number
  stakeSats: bigint
  demoMode: boolean
  nowSec: number
  requestQuote: (kind: PredictKind, stakeSats: bigint) => Promise<{ quotes: PredictQuote[]; note: string }>
  fundQuote: (quote: PredictQuote) => Promise<PredictPosition>
  onPlaced: (position: PredictPosition) => void
}

/** Asks the desk for a firm price, holds it while it lasts, and funds it once acknowledged. */
export default function PredictFirmPrice({
  isOpen,
  onClose,
  kind,
  lineCents,
  expiry,
  stakeSats,
  demoMode,
  nowSec,
  requestQuote,
  fundQuote,
  onPlaced,
}: FirmPriceProps) {
  const [loading, setLoading] = useState(false)
  const [funding, setFunding] = useState(false)
  const [quote, setQuote] = useState<{ quote: PredictQuote; heldFor: number } | null>(null)
  const [refusal, setRefusal] = useState('')
  const [error, setError] = useState('')

  const requestQuoteRef = useRef(requestQuote)
  requestQuoteRef.current = requestQuote
  const quoteSeqRef = useRef(0)
  const fundingRef = useRef(false)

  const fetchQuote = useCallback(async () => {
    const seq = ++quoteSeqRef.current
    setLoading(true)
    setRefusal('')
    setError('')
    setQuote(null)
    try {
      const res = await requestQuoteRef.current(kind, stakeSats)
      if (quoteSeqRef.current !== seq) return
      const first = res.quotes[0]
      if (first) setQuote({ quote: first, heldFor: Math.max(1, first.validUntil - Math.floor(Date.now() / 1000)) })
      else setRefusal(refusalText(res.note))
    } catch (err) {
      if (quoteSeqRef.current !== seq) return
      setRefusal(err instanceof Error ? err.message : t('predict.quoteFailed'))
    } finally {
      if (quoteSeqRef.current === seq) setLoading(false)
    }
  }, [kind, stakeSats])

  useEffect(() => {
    if (!isOpen) {
      quoteSeqRef.current += 1
      fundingRef.current = false
      setQuote(null)
      setRefusal('')
      setError('')
      setFunding(false)
      return
    }
    if (fundingRef.current) return
    void fetchQuote()
    return () => {
      quoteSeqRef.current += 1
    }
  }, [isOpen, expiry, fetchQuote])

  const secondsLeft = quote ? Math.max(0, quote.quote.validUntil - nowSec) : 0
  const stake = formatSats(quote?.quote.stakeSats ?? stakeSats)
  const confirm = t(demoMode ? 'predict.stakeConfirmDemo' : 'predict.stakeConfirm', { stake })
  const terms = predictTerms(
    kind,
    quote?.quote.lineCents ?? lineCents,
    quote?.quote.expiry ?? expiry,
    quote?.quote.stakeSats ?? stakeSats,
  )

  const handleConfirm = async () => {
    if (!quote || secondsLeft <= 0 || funding || fundingRef.current) return
    fundingRef.current = true
    hapticLight()
    setFunding(true)
    setError('')
    try {
      const pos = await fundQuote(quote.quote)
      fundingRef.current = false
      hapticSuccess()
      onPlaced(pos)
    } catch (err) {
      fundingRef.current = false
      if (err instanceof PredictFundingUncertain) {
        // The transfer may already have reached the operator; navigate to the
        // persisted open position instead of re-arming Confirm for a duplicate bet.
        onPlaced(err.position)
        return
      }
      setError(err instanceof Error ? err.message : t('predict.placeFailed'))
      setFunding(false)
    }
  }

  const price: FirmPrice =
    loading || (!quote && !refusal)
      ? { state: 'fetching' }
      : refusal
        ? { state: 'refused', message: refusal, cta: t('predict.changeClose'), onCta: onClose }
        : quote && (secondsLeft > 0 || funding)
          ? {
              state: 'held',
              number: formatSats(quote.quote.payoutSats),
              what: t('predict.toYouIfRight'),
              secondsLeft,
              secondsHeld: quote.heldFor,
              disclosure: terms.disclosure,
              ack: t(kind === 2 ? 'predict.ackHigher' : 'predict.ackLower', terms.vars),
              busy: funding,
              error,
            }
          : { state: 'expired', error: error || undefined }

  return (
    <FirmPriceSheet
      isOpen={isOpen}
      onClose={onClose}
      recap={terms.recap}
      price={price}
      confirm={confirm}
      onConfirm={() => void handleConfirm()}
      onRetry={() => void fetchQuote()}
    />
  )
}
