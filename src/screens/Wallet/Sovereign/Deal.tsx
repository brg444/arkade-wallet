import { useContext, useState } from 'react'
import Button from '../../../components/Button'
import ButtonsOnBottom from '../../../components/ButtonsOnBottom'
import Content from '../../../components/Content'
import Figure from '../../../components/Figure'
import Header from '../../../components/Header'
import Padded from '../../../components/Padded'
import Glyph from '../../../icons/Glyph'
import { prettyFiatAmount } from '../../../lib/format'
import { hapticLight, hapticSubtle } from '../../../lib/haptics'
import { premiumRate, type FirmQuote, type QuoteResult } from '../../../lib/sovereign/adapter'
import type { WalletSovereignPosition } from '../../../lib/sovereign/storage'
import { Currencies } from '../../../lib/types'
import { ConfigContext } from '../../../providers/config'
import { FiatContext } from '../../../providers/fiat'
import { useOptionsTranslation } from './english'
import { useIsDesktop } from '../../../hooks/useIsDesktop'
import PayoffChart from './PayoffChart'
import ReviewSheet from './ReviewSheet'
import TermsSheet, { TermsPanel } from './TermsSheet'
import { formatExpiryShort, formatShare, formatOptionBtc, formatUsdCents } from './format'
import { isEarnFlow, templateParts, type DealSnapshot } from './model'

interface DealProps {
  snapshot: DealSnapshot
  rfqReady: boolean
  addressError: string | null
  nowSec: number
  onBack: () => void
  onEdit: (step: number) => void
  onRequestQuotes: (terms: DealSnapshot['terms']) => Promise<QuoteResult>
  onFundQuote: (quote: FirmQuote, spotCents: number, notional: bigint) => Promise<WalletSovereignPosition>
  onFunded: (pos: WalletSovereignPosition) => void
}

/**
 * The deal before any price is firm: what lands in the wallet today, the terms as
 * one sentence, and what comes back on the date at four prices. The firm price,
 * and the commitment, come in the review sheet.
 */
export default function Deal({
  snapshot,
  rfqReady,
  addressError,
  nowSec,
  onBack,
  onEdit,
  onRequestQuotes,
  onFundQuote,
  onFunded,
}: DealProps) {
  const { config: walletConfig } = useContext(ConfigContext)
  const { toFiat } = useContext(FiatContext)
  const { language, t } = useOptionsTranslation()
  const [termsOpen, setTermsOpen] = useState(false)
  const [reviewOpen, setReviewOpen] = useState(false)
  const desktop = useIsDesktop()

  const { flow, terms, indicative, spotCents, surfaceUnavailable } = snapshot
  const earn = isEarnFlow(flow)
  const unit = walletConfig.unit
  const btc = (sats: bigint | number) => formatOptionBtc(sats, unit)
  const showFiat = walletConfig.currency !== Currencies.BTC && toFiat(100_000_000) > 0
  const premium = indicative?.premium ?? null
  const rate = premium !== null ? premiumRate(terms, premium, snapshot.createdAt) : null
  const canQuote = rfqReady && !addressError

  const slotValue: Record<string, string> = {
    amount: btc(snapshot.picks.amount),
    date: formatExpiryShort(terms.expiry, language),
    near: formatUsdCents(terms.strike),
    far: formatUsdCents(terms.floor),
  }
  const slotStep: Record<string, number> = { amount: 0, date: 1, near: 2, far: 3 }
  const template =
    flow === 'cap' ? t('sovereign.sayCap') : flow === 'carry' ? t('sovereign.sayCarry') : t('sovereign.sayProtect')

  const title =
    flow === 'cap'
      ? t('sovereign.capTitle')
      : flow === 'carry'
        ? t('sovereign.carryTitle')
        : t('sovereign.protectFlowTitle')

  // One screen: the figure, the sentence and the chart, which takes whatever height is left.
  // Anything worth saying about the estimate rides in the line above the button.
  // Missing live prices outrank the preview note: they mean the figure itself is a rough guess.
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
  ) : (
    <p className='predict-estimate'>{t('sovereign.firmNext')}</p>
  )

  // The deal itself; a desktop window puts its full terms beside it.
  const dealBody = (
    <>
      <Content className='sovereign-content'>
        <Padded>
          <div className='sovereign-wrap sovereign-fill' data-testid='sovereign-deal-view'>
            <div className='sovereign-hero'>
              <span className='predict-field__label'>{earn ? t('sovereign.paidToday') : t('sovereign.payOnce')}</span>
              <p className='predict-price sovereign-hero__figure' data-testid='sovereign-deal-figure'>
                {premium !== null ? <Figure value={btc(premium)} /> : t('sovereign.estimateUnavailableShort')}
              </p>
              <p className='predict-status sovereign-hero__status'>
                {earn && rate ? (
                  <span className='predict-tag predict-tag--won'>
                    {t('sovereign.shareFor', { pct: formatShare(rate.term), days: rate.days })}
                  </span>
                ) : null}
                {premium !== null && showFiat
                  ? t('sovereign.aboutFiat', {
                      amount: prettyFiatAmount(toFiat(Number(premium)), walletConfig.currency, {
                        maximumFractionDigits: 0,
                      }),
                    })
                  : t('sovereign.estimateTag')}
              </p>
            </div>

            <p className='sovereign-said sovereign-said--deal'>
              {templateParts(template).map((part) =>
                part.text !== undefined ? (
                  <span key={part.key}>{part.text}</span>
                ) : (
                  <button
                    key={part.key}
                    type='button'
                    className='sovereign-said__set'
                    onClick={() => {
                      hapticSubtle()
                      onEdit(slotStep[part.slot!] ?? 0)
                    }}
                  >
                    {slotValue[part.slot!]}
                  </button>
                ),
              )}
            </p>

            <PayoffChart terms={terms} premiumSats={premium ?? 0n} spotCents={spotCents} unit={unit} fill />

            {desktop ? null : (
              <button
                type='button'
                className='predict-field sovereign-terms-row'
                data-testid='sovereign-open-terms'
                onClick={() => {
                  hapticLight()
                  setTermsOpen(true)
                }}
              >
                <span className='predict-field__label'>{t('sovereign.fullTermsRow')}</span>
                <span className='predict-field__value'>
                  <Glyph name='chevronRight' size={18} strokeWidth={2} />
                </span>
              </button>
            )}
          </div>
        </Padded>
      </Content>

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
    </>
  )

  return (
    <>
      <Header text={title} back={onBack} />
      {desktop ? (
        <div className='sovereign-desk'>
          <div className='sovereign-desk__main'>{dealBody}</div>
          <aside className='sovereign-desk__side sovereign-desk__terms' aria-labelledby='sovereign-desk-terms'>
            <h2 id='sovereign-desk-terms' className='home-section-label'>
              {t('sovereign.fullTerms')}
            </h2>
            <TermsPanel terms={terms} premiumSats={premium ?? 0n} spotCents={spotCents} showWorked />
          </aside>
        </div>
      ) : (
        dealBody
      )}

      <TermsSheet
        isOpen={desktop ? false : termsOpen}
        onClose={() => setTermsOpen(false)}
        terms={terms}
        premiumSats={premium ?? 0n}
        spotCents={spotCents}
        showWorked
      />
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
