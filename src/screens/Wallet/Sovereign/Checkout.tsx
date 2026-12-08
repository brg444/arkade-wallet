import { useContext, useState } from 'react'
import Button from '../../../components/Button'
import ButtonsOnBottom from '../../../components/ButtonsOnBottom'
import Header from '../../../components/Header'
import { prettyFiatAmount } from '../../../lib/format'
import { hapticLight, hapticSubtle } from '../../../lib/haptics'
import {
  clientAt,
  clientBitcoinAt,
  premiumRate,
  valueAt,
  type FirmQuote,
  type OptionTerms,
  type QuoteResult,
} from '../../../lib/sovereign/adapter'
import type { WalletSovereignPosition } from '../../../lib/sovereign/storage'
import { Currencies } from '../../../lib/types'
import { ConfigContext } from '../../../providers/config'
import { FiatContext } from '../../../providers/fiat'
import { WalletContext } from '../../../providers/wallet'
import { useOptionsTranslation } from './english'
import PayoffChart from './PayoffChart'
import ReviewSheet from './ReviewSheet'
import { TermsPanel } from './TermsSheet'
import { formatExpiryShort, formatOptionBtc, formatShare, formatUsdCents, formatUsdCompact } from './format'
import { isEarnFlow, safely, shortfall, templateParts, type DealSnapshot } from './model'

type Tab = 'outcomes' | 'chart' | 'terms' | 'settle'

type Translate = (key: string, params?: Record<string, string | number>) => string

interface WorkedRow {
  cents: number
  label: string
  btc: bigint
  /** What that Bitcoin is worth at that price, or the reason there is none. */
  sub: string
  tone: '' | 'pos' | 'neg'
}

/** What the contract leaves you with, or pays you, at four prices that show each part of it once. */
function workedRows(t: Translate, terms: OptionTerms, premium: bigint, spotCents: number | null): WorkedRow[] {
  const spot = spotCents && spotCents > 0 ? spotCents : terms.strike
  if (terms.side === 0 && terms.kind === 0) {
    const pts: [number, string][] = [
      [spot * 0.8, t('sovereign.wBelowToday')],
      [spot, t('sovereign.wToday')],
      [terms.strike, t('sovereign.wCap')],
      [terms.strike * 1.15, t('sovereign.wAboveCap')],
    ]
    return pts.map(([cents, label]) => ({
      cents,
      label,
      btc: clientBitcoinAt(terms, premium, cents),
      sub: formatUsdCompact(valueAt(terms, premium, cents, spot).with),
      tone: cents <= terms.strike ? 'pos' : '',
    }))
  }
  if (terms.side === 0) {
    const pts: [number, string][] = [
      [spot, t('sovereign.wToday')],
      [terms.strike, t('sovereign.wLossesStart')],
      [(terms.strike + terms.floor) / 2, t('sovereign.wMidway')],
      [terms.floor, t('sovereign.wAllLost')],
    ]
    return pts.map(([cents, label]) => ({
      cents,
      label,
      btc: clientBitcoinAt(terms, premium, cents),
      sub: formatUsdCompact(valueAt(terms, premium, cents, spot).with),
      tone: cents >= terms.strike ? 'pos' : 'neg',
    }))
  }
  const pts: [number, string, string][] = [
    [terms.strike * 1.08, t('sovereign.wAboveStrike'), t('sovereign.wNotReturned')],
    [(terms.strike + terms.floor) / 2, t('sovereign.wMidway'), ''],
    [terms.floor, t('sovereign.wLimit'), ''],
    [terms.floor * 0.8, t('sovereign.wFurther'), t('sovereign.wNothingMore')],
  ]
  return pts.map(([cents, label, none]) => {
    const paid = clientAt(terms, cents)
    return {
      cents,
      label,
      btc: paid,
      sub: paid > 0n ? formatUsdCompact((Number(paid) * cents) / 1e10) : none,
      tone: paid > 0n ? 'pos' : '',
    }
  })
}

interface CheckoutProps {
  snapshot: DealSnapshot
  rfqReady: boolean
  addressError: string | null
  nowSec: number
  onChange: () => void
  onRequestQuotes: (terms: DealSnapshot['terms']) => Promise<QuoteResult>
  onFundQuote: (quote: FirmQuote, spotCents: number, notional: bigint) => Promise<WalletSovereignPosition>
  onFunded: (pos: WalletSovereignPosition) => void
}

/**
 * The deal before any price is firm: the sentence as agreed, what lands in the wallet
 * today or what it costs, then how it ends, its chart, its terms and how it settles,
 * one at a time. The firm price, and the commitment, come in the review sheet.
 */
export default function Checkout({
  snapshot,
  rfqReady,
  addressError,
  nowSec,
  onChange,
  onRequestQuotes,
  onFundQuote,
  onFunded,
}: CheckoutProps) {
  const { config: walletConfig } = useContext(ConfigContext)
  const { toFiat } = useContext(FiatContext)
  const { availableBalance, balance, balanceBreakdown } = useContext(WalletContext)
  const { language, t } = useOptionsTranslation()
  const [tab, setTab] = useState<Tab>('outcomes')
  const [reviewOpen, setReviewOpen] = useState(false)

  const { flow, terms, indicative, spotCents, surfaceUnavailable } = snapshot
  const earn = isEarnFlow(flow)
  const unit = walletConfig.unit
  const btc = (sats: bigint | number) => formatOptionBtc(sats, unit)
  const showFiat = walletConfig.currency !== Currencies.BTC && toFiat(100_000_000) > 0
  const money = (sats: bigint | number) =>
    showFiat ? prettyFiatAmount(toFiat(Number(sats)), walletConfig.currency, { maximumFractionDigits: 0 }) : btc(sats)
  const premium = indicative?.premium ?? null
  const rate = premium !== null && earn ? premiumRate(terms, premium, snapshot.createdAt) : null
  // what this deal would take from the wallet: the Bitcoin locked, or the cost of the protection
  const short = shortfall(
    t,
    earn ? terms.collateral : (premium ?? 0n),
    balance,
    availableBalance,
    balanceBreakdown,
    (s) => btc(s),
  )
  const canQuote = rfqReady && !addressError && !short
  const date = formatExpiryShort(terms.expiry, language)

  // The sentence from the composer, now as what you are doing.
  const recapValue: Record<string, string> = {
    amount: btc(snapshot.picks.amount),
    date,
    near: formatUsdCents(terms.strike),
    far: formatUsdCents(terms.floor),
  }
  const recap =
    flow === 'cap'
      ? t('sovereign.recapCap')
      : flow === 'carry'
        ? t('sovereign.recapCarry')
        : t('sovereign.recapProtect')

  const sub =
    premium === null
      ? t('sovereign.subPending')
      : earn && rate
        ? t('sovereign.subEarn', { amount: btc(premium), pct: formatShare(rate.term), days: rate.days })
        : t('sovereign.subProtect', {
            amount: btc(premium),
            pct: formatShare((Number(premium) / Number(terms.notional)) * 100),
          })

  const takeOn =
    flow === 'cap'
      ? t('sovereign.takeOnCap', { date, strike: formatUsdCents(terms.strike) })
      : flow === 'carry'
        ? t('sovereign.takeOnCarry', {
            date,
            strike: formatUsdCents(terms.strike),
            floor: formatUsdCents(terms.floor),
          })
        : t('sovereign.takeOnProtect', {
            date,
            cost: premium !== null ? money(premium) : t('sovereign.termPremiumProtect'),
          })

  const rows = safely(() => workedRows(t, terms, premium ?? 0n, spotCents), [])

  const footLine = surfaceUnavailable ? (
    <p className='predict-estimate' role='status' data-testid='sovereign-surface-unavailable'>
      {t('sovereign.surfaceUnavailable')}
    </p>
  ) : !rfqReady ? (
    <p className='predict-estimate' data-testid='sovereign-indicative-disabled-note'>
      {t('sovereign.previewDealNote')}
    </p>
  ) : addressError ? (
    <p className='predict-estimate predict-estimate--error' role='alert'>
      {addressError}
    </p>
  ) : short ? (
    <p className='predict-estimate predict-estimate--error' role='alert' data-testid='sovereign-deal-short'>
      {short}
    </p>
  ) : (
    <p className='predict-estimate'>{t('sovereign.firmNext')}</p>
  )

  const tabs: [Tab, string][] = [
    ['outcomes', t('sovereign.tabOutcomes')],
    ['chart', t('sovereign.tabChart')],
    ['terms', t('sovereign.tabTerms')],
    ['settle', t('sovereign.tabSettle')],
  ]

  return (
    <>
      <Header text={t('sovereign.yourDeal')} back={onChange} />
      <div className='sovereign-checkout' data-testid='sovereign-deal-view'>
        <p className='sovereign-recap'>
          {templateParts(recap).map((part) =>
            part.text !== undefined ? (
              <span key={part.key}>{part.text}</span>
            ) : (
              <span key={part.key} className='sovereign-recap__term'>
                {recapValue[part.slot!]}
              </span>
            ),
          )}
        </p>

        <section className='sovereign-pay' aria-label={earn ? t('sovereign.paidToday') : t('sovereign.payOnce')}>
          <p className='sovereign-pay__head'>
            <span>{earn ? t('sovereign.paidToday') : t('sovereign.payOnce')}</span>
            <b data-testid='sovereign-deal-figure'>
              {premium !== null ? money(premium) : t('sovereign.estimateUnavailableShort')}
            </b>
          </p>
          <p className='sovereign-pay__sub'>{sub}</p>
        </section>

        <div className='predict-calls sovereign-checkout__tabs' role='tablist' aria-label={t('sovereign.yourDeal')}>
          {tabs.map(([id, label]) => (
            <button
              key={id}
              type='button'
              role='tab'
              aria-selected={tab === id}
              aria-checked={tab === id}
              className='predict-call'
              data-testid={`sovereign-deal-tab-${id}`}
              onClick={() => {
                hapticSubtle()
                setTab(id)
              }}
            >
              {label}
            </button>
          ))}
        </div>

        <div className='sovereign-checkout__panel' role='tabpanel'>
          {tab === 'outcomes' ? (
            <div data-testid='sovereign-outcomes'>
              <div className='sovereign-worked__head'>
                <span>{t('sovereign.endsAt')}</span>
                <span>{earn ? t('sovereign.youEndWith') : t('sovereign.contractPays')}</span>
              </div>
              {rows.map((row) => (
                <div key={`${row.label}-${row.cents}`} className='sovereign-worked__row'>
                  <span className='sovereign-worked__at'>
                    <b>{formatUsdCents(row.cents)}</b>
                    <small>{row.label}</small>
                  </span>
                  <span className={`sovereign-worked__val ${row.tone ? `sovereign-worked__val--${row.tone}` : ''}`}>
                    <b>{btc(row.btc)}</b>
                    <small>{row.sub}</small>
                  </span>
                </div>
              ))}
              <div className='sovereign-takeon'>
                <b>{t('sovereign.takeOnTitle')}</b>
                <p>{takeOn}</p>
              </div>
            </div>
          ) : tab === 'chart' ? (
            <PayoffChart terms={terms} premiumSats={premium ?? 0n} spotCents={spotCents} unit={unit} fill />
          ) : (
            <TermsPanel terms={terms} premiumSats={premium ?? 0n} spotCents={spotCents} section={tab} />
          )}
        </div>
      </div>

      <ButtonsOnBottom>
        {footLine}
        <Button
          label={t('sovereign.getFirmPrice')}
          disabled={!canQuote}
          onClick={() => {
            hapticLight()
            setReviewOpen(true)
          }}
          testId='sovereign-get-firm-price'
        />
      </ButtonsOnBottom>

      <ReviewSheet
        isOpen={reviewOpen}
        snapshot={snapshot}
        nowSec={nowSec}
        onClose={() => setReviewOpen(false)}
        onRequestQuotes={onRequestQuotes}
        onFundQuote={onFundQuote}
        onFunded={(pos) => {
          setReviewOpen(false)
          onFunded(pos)
        }}
      />
    </>
  )
}
