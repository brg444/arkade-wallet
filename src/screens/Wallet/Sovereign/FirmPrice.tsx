import { useCallback, useContext, useEffect, useRef, useState } from 'react'
import { FirmPriceSheet, type FirmPrice as FirmPriceState } from '../../../components/Contract'
import type { UseSovereignResult } from '../../../hooks/useSovereign'
import { hapticLight, hapticSuccess } from '../../../lib/haptics'
import {
  QUOTE_SEND_MARGIN_S,
  SovereignFundingUncertain,
  classifyError,
  type FirmQuote,
} from '../../../lib/sovereign/adapter'
import type { WalletSovereignPosition } from '../../../lib/sovereign/storage'
import { WalletContext } from '../../../providers/wallet'
import { errorMessage, refusalMessage, t, useMoney } from './format'
import { contractCopy, isEarnFlow, safely, shortfall, type DealSnapshot } from './model'

/** A firm price moving more than this from the estimate is called out before sending. */
const DRIFT_WARN = 0.2

const nowSeconds = () => Math.floor(Date.now() / 1000)

/**
 * The desk's firm price for the contract as it stood on Choose, held for a short while,
 * and the one button that commits to it. While the transfer is in flight the drawer
 * cannot be dismissed; if the wallet cannot tell whether it landed, it opens the
 * position rather than offering to send again.
 */
export default function FirmPrice({
  snapshot,
  requestQuotes,
  fundQuote,
  onClose,
  onFunded,
}: {
  snapshot: DealSnapshot
  requestQuotes: UseSovereignResult['requestQuotes']
  fundQuote: UseSovereignResult['fundQuote']
  onClose: () => void
  onFunded: (pos: WalletSovereignPosition) => void
}) {
  const { availableBalance, balance, balanceBreakdown } = useContext(WalletContext)
  const { btc, money } = useMoney()
  const [loading, setLoading] = useState(false)
  const [funding, setFunding] = useState(false)
  const [firm, setFirm] = useState<{ quote: FirmQuote; at: number } | null>(null)
  const [refusal, setRefusal] = useState<{ message: string; retry: boolean } | null>(null)
  const [error, setError] = useState('')
  const [nowSec, setNowSec] = useState(nowSeconds)
  const requestQuotesRef = useRef(requestQuotes)
  requestQuotesRef.current = requestQuotes
  const seq = useRef(0)
  const fundingRef = useRef(false)

  useEffect(() => {
    const id = setInterval(() => setNowSec(nowSeconds()), 1_000)
    return () => clearInterval(id)
  }, [])

  const fetchQuote = useCallback(async () => {
    const mine = ++seq.current
    setLoading(true)
    setRefusal(null)
    setError('')
    setFirm(null)
    try {
      const res = await requestQuotesRef.current(snapshot.terms)
      if (mine !== seq.current) return
      if (res.quotes.length > 0) {
        const at = nowSeconds()
        setNowSec(at)
        setFirm({ quote: res.quotes[0]!, at })
      } else setRefusal({ message: refusalMessage(t, res.refusalCodes[0] ?? 'no_answer'), retry: false })
    } catch (err) {
      if (mine !== seq.current) return
      const code = classifyError('quote', err)
      setRefusal({
        message: err instanceof Error && code === 'unknown' ? err.message : errorMessage(t, code),
        retry: true,
      })
    } finally {
      if (mine === seq.current) setLoading(false)
    }
  }, [snapshot])

  useEffect(() => {
    if (fundingRef.current) return
    void fetchQuote()
    // a price that arrives after the drawer has closed is dropped
    return () => {
      seq.current += 1
    }
  }, [fetchQuote])

  const quote = firm?.quote
  // the price counts as gone once too little of it is left to send safely
  const left = quote ? quote.validUntil - nowSec - QUOTE_SEND_MARGIN_S : 0
  const sendSats = quote ? BigInt(quote.sendSats) : 0n
  const premium = quote ? BigInt(quote.premium) : 0n
  // spendable balance is checked again against the firm amount, for Earn and Protect alike
  const short = quote ? shortfall(t, sendSats, balance, availableBalance, balanceBreakdown, btc) : ''
  const indicative = snapshot.indicative
  const drift =
    quote && indicative && indicative > 0n ? Math.abs(Number(premium) - Number(indicative)) / Number(indicative) : null

  const confirm = async () => {
    if (!quote || funding || fundingRef.current || left <= 0 || short) return
    fundingRef.current = true
    hapticLight()
    setFunding(true)
    setError('')
    try {
      const pos = await fundQuote(quote, snapshot.spotCents ?? snapshot.terms.strike, snapshot.terms.notional)
      fundingRef.current = false
      hapticSuccess()
      onFunded(pos)
    } catch (err) {
      fundingRef.current = false
      if (err instanceof SovereignFundingUncertain) {
        // the transfer may have reached the operator: open the saved position instead of offering to send twice
        onFunded(err.position)
        return
      }
      const code = classifyError('send', err)
      setError(err instanceof Error && code === 'unknown' ? err.message : errorMessage(t, code))
      setFunding(false)
    }
  }

  const earn = isEarnFlow(snapshot.flow)
  const recap = safely(() => contractCopy(snapshot.flow, snapshot.terms, 0n, '', snapshot.spotCents, btc).recap, '')
  // what the desk or the wallet cannot do, that nothing was sent, and what to change
  const cannot = (message: string, retry = false): FirmPriceState => ({
    state: 'refused',
    message: t('sovereign.nothingSent', { reason: message }),
    cta: retry ? t('contract.firmRetry') : t('sovereign.changeAmount'),
    onCta: retry ? () => void fetchQuote() : onClose,
  })

  let price: FirmPriceState
  if (loading || (!quote && !refusal)) price = { state: 'fetching' }
  else if (refusal) price = cannot(refusal.message, refusal.retry)
  else if (quote && short && !funding) {
    price = cannot(earn ? short : t('sovereign.firmTooMuch', { amount: money(sendSats, true), reason: short }))
  } else if (quote && left <= 0 && !funding) price = { state: 'expired', error: error || undefined }
  else {
    const paid = money(premium, true)
    const copy = contractCopy(snapshot.flow, snapshot.terms, premium, paid, snapshot.spotCents, btc)
    const warning =
      drift !== null && drift > DRIFT_WARN
        ? t('sovereign.driftWarning', { pct: Math.round(drift * 100) })
        : snapshot.surfaceUnavailable
          ? t('sovereign.noEstimateToCompare')
          : ''
    price = {
      state: 'held',
      number: paid,
      what: earn ? t('sovereign.firmEarn') : t('sovereign.firmProtect'),
      secondsLeft: Math.max(0, left),
      secondsHeld: Math.max(1, quote!.validUntil - firm!.at - QUOTE_SEND_MARGIN_S),
      disclosure: copy.disclosure,
      ack: copy.ack,
      confirm: earn
        ? t('sovereign.confirmLock', { amount: btc(sendSats) })
        : t('sovereign.confirmPay', { amount: money(sendSats, true) }),
      busy: funding,
      warning,
      error,
    }
  }

  return (
    <FirmPriceSheet
      isOpen
      onClose={onClose}
      recap={recap}
      price={price}
      confirm={
        earn
          ? t('sovereign.confirmLock', { amount: btc(snapshot.terms.collateral) })
          : indicative !== null
            ? t('sovereign.confirmPay', { amount: money(indicative) })
            : t('sovereign.pay')
      }
      onConfirm={() => void confirm()}
      onRetry={() => void fetchQuote()}
    />
  )
}
