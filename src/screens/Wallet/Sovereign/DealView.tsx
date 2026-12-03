import { useContext, useState } from 'react'
import Button from '../../../components/Button'
import ButtonsOnBottom from '../../../components/ButtonsOnBottom'
import Figure from '../../../components/Figure'
import Glyph from '../../../icons/Glyph'
import { hapticLight, hapticSubtle } from '../../../lib/haptics'
import { premiumRate } from '../../../lib/sovereign/adapter'
import { ConfigContext } from '../../../providers/config'
import { useTranslation } from '../../../providers/language'
import PayoffChart from './PayoffChart'
import type { DealSnapshot } from './StagedFlow'
import TermSheetModal from './TermSheetModal'
import { formatApy, formatExpiryDate, formatOptionBtc, formatUsdCents, strategyLabel } from './format'

interface DealViewProps {
  snapshot: DealSnapshot
  rfqReady: boolean
  addressError: string | null
  onEditTerms: () => void
  onGetFirmPrice: () => void
}

export default function DealView({ snapshot, rfqReady, addressError, onEditTerms, onGetFirmPrice }: DealViewProps) {
  const { config: walletConfig } = useContext(ConfigContext)
  const { language, t } = useTranslation()
  const [acknowledged, setAcknowledged] = useState(false)
  const [termsOpen, setTermsOpen] = useState(false)

  const { flow, terms, indicative, spotCents, surfaceUnavailable } = snapshot
  const isEarn = terms.side === 0
  const rate = indicative ? premiumRate(terms, indicative.premium, snapshot.createdAt) : null
  const canRequestQuote = acknowledged && rfqReady && !addressError

  return (
    <div className='sovereign-deal' data-testid='sovereign-deal-view'>
      <div className='sovereign-deal__head'>
        <span className='sovereign-pill'>{strategyLabel(t, terms.side, terms.kind)}</span>
        <span className='sovereign-note'>
          {formatExpiryDate(terms.expiry, language)} · {formatUsdCents(terms.strike)}
        </span>
      </div>

      <div className='sovereign-deal__hero'>
        <span className='sovereign-deal__hero-label'>
          {isEarn ? t('sovereign.estYieldUpfront') : t('sovereign.estProtectCost')}
        </span>
        <p className='sovereign-deal__hero-figure' data-testid='sovereign-deal-figure'>
          {indicative ? (
            <Figure value={formatOptionBtc(indicative.premium, walletConfig.unit)} />
          ) : (
            t('sovereign.estimateUnavailableShort')
          )}
        </p>
        {isEarn && rate ? (
          <span className='sovereign-pill sovereign-pill--brand'>{formatApy(rate.apy)} APY</span>
        ) : null}
      </div>

      {surfaceUnavailable ? (
        <p className='sovereign-banner' role='status' data-testid='sovereign-surface-unavailable'>
          {t('sovereign.surfaceUnavailableNotice')}
        </p>
      ) : null}

      <PayoffChart
        terms={terms}
        premiumSats={indicative?.premium ?? 0n}
        spotCents={spotCents}
        unit={walletConfig.unit}
      />

      <section className='sovereign-outcomes'>
        <h3 className='sovereign-section-title'>{t('sovereign.outcomesTitle')}</h3>
        <ul className='sovereign-bullets'>
          {flow === 'cap' ? (
            <>
              <li>
                {t('sovereign.outcomeCapBelow', {
                  strike: formatUsdCents(terms.strike),
                  amount: formatOptionBtc(terms.collateral, walletConfig.unit),
                })}
              </li>
              <li>{t('sovereign.outcomeCapAbove', { strike: formatUsdCents(terms.strike) })}</li>
            </>
          ) : flow === 'carry' ? (
            <>
              <li>
                {t('sovereign.outcomeCarryAbove', {
                  strike: formatUsdCents(terms.strike),
                  amount: formatOptionBtc(terms.collateral, walletConfig.unit),
                })}
              </li>
              <li>
                {t('sovereign.outcomeCarryBelow', {
                  strike: formatUsdCents(terms.strike),
                  floor: formatUsdCents(terms.floor),
                })}
              </li>
            </>
          ) : (
            <>
              <li>
                {t('sovereign.outcomeProtectBelow', {
                  strike: formatUsdCents(terms.strike),
                  floor: formatUsdCents(terms.floor),
                })}
              </li>
              <li>{t('sovereign.outcomeProtectAbove', { strike: formatUsdCents(terms.strike) })}</li>
            </>
          )}
        </ul>
      </section>

      <button
        type='button'
        className='sovereign-link-row focusable'
        data-testid='sovereign-open-terms'
        onClick={() => {
          hapticLight()
          setTermsOpen(true)
        }}
      >
        <span>{t('sovereign.viewTermSheet')}</span>
        <Glyph name='chevronRight' size={18} strokeWidth={2} />
      </button>

      <label className='predict-ack'>
        <input
          type='checkbox'
          checked={acknowledged}
          data-testid='sovereign-risk-ack'
          onChange={(e) => {
            hapticSubtle()
            setAcknowledged(e.target.checked)
          }}
        />
        <span>{isEarn ? t('sovereign.ackEarn') : t('sovereign.ackProtect')}</span>
      </label>

      {!rfqReady ? (
        <p className='sovereign-banner' data-testid='sovereign-indicative-disabled-note'>
          {t('sovereign.previewModeCtaNote')}
        </p>
      ) : addressError ? (
        <p className='sovereign-error' role='alert'>
          {addressError}
        </p>
      ) : null}

      <ButtonsOnBottom>
        <Button
          label={t('sovereign.getFirmPrice')}
          disabled={!canRequestQuote}
          onClick={() => {
            hapticLight()
            onGetFirmPrice()
          }}
          testId='sovereign-get-firm-price'
        />
        <Button label={t('sovereign.editTerms')} secondary onClick={onEditTerms} />
      </ButtonsOnBottom>

      <TermSheetModal
        isOpen={termsOpen}
        onClose={() => setTermsOpen(false)}
        terms={terms}
        premiumSats={indicative?.premium ?? 0n}
        spotCents={spotCents}
        unit={walletConfig.unit}
      />
    </div>
  )
}
