import { useContext, useState } from 'react'
import Button from '../../../components/Button'
import SheetModal from '../../../components/SheetModal'
import { hapticSubtle } from '../../../lib/haptics'
import { premiumRate, type OptionTerms } from '../../../lib/sovereign/adapter'
import { ConfigContext } from '../../../providers/config'
import { useOptionsTranslation } from './english'
import {
  formatExpiryDate,
  formatMove,
  formatOptionBtc,
  formatShare,
  formatUsdCents,
  formatUsdCompact,
  strategyLabel,
} from './format'
import { safely, scenarios } from './model'

interface TermsSheetProps {
  isOpen: boolean
  onClose: () => void
  terms: OptionTerms
  premiumSats: bigint
  spotCents: number | null
  /** Adds the four worked prices as their own tab. */
  showWorked?: boolean
  /** One part on its own, without the tabs, for a screen that has its own. */
  section?: 'terms' | 'settle'
}

type Tab = 'terms' | 'worked' | 'settle'

/** Every term the contract fixes, what it pays at four prices, and how it settles: one tab each, so each fits. */
type TermsPanelProps = Pick<TermsSheetProps, 'terms' | 'premiumSats' | 'spotCents' | 'showWorked' | 'section'>

export default function TermsSheet({ isOpen, onClose, ...panel }: TermsSheetProps) {
  const { t } = useOptionsTranslation()
  return (
    <SheetModal isOpen={isOpen} onClose={onClose} labelledBy='sovereign-terms-title'>
      <div className='sovereign-sheet' data-testid='sovereign-term-sheet'>
        <h2 id='sovereign-terms-title' className='predict-sheet-title'>
          {t('sovereign.fullTerms')}
        </h2>
        <TermsPanel {...panel} />
        <div className='sovereign-sheet__close'>
          <Button label={t('common.close')} secondary onClick={onClose} />
        </div>
      </div>
    </SheetModal>
  )
}

/** The terms, worked prices and how it settles, as tabs: in the sheet on a phone, beside the deal on a desktop window. */
export function TermsPanel({ terms, premiumSats, spotCents, showWorked, section }: TermsPanelProps) {
  const { config: walletConfig } = useContext(ConfigContext)
  const { language, t } = useOptionsTranslation()
  const [picked, setPicked] = useState<Tab>('terms')
  const tab: Tab = section ?? picked
  const btc = (sats: bigint | number) => formatOptionBtc(sats, walletConfig.unit)
  const earn = terms.side === 0
  const upfront = (on: typeof terms, premium: bigint) => {
    const rate = premiumRate(on, premium, Math.floor(Date.now() / 1000))
    return t('sovereign.shareFor', { pct: formatShare(rate.term), days: rate.days })
  }

  const rows: [string, string][] = [
    [t('sovereign.termStrategy'), strategyLabel(t, terms.side, terms.kind)],
    [t('sovereign.termNotional'), btc(terms.notional)],
    [t('sovereign.termCollateral'), btc(terms.collateral)],
    [t('sovereign.termStrike'), formatUsdCents(terms.strike)],
    ...(terms.floor > 0 ? ([[t('sovereign.termFloor'), formatUsdCents(terms.floor)]] as [string, string][]) : []),
    [t('sovereign.termExpiry'), `${formatExpiryDate(terms.expiry, language)} · 08:00 UTC`],
    [
      earn ? t('sovereign.termPremiumEarn') : t('sovereign.termPremiumProtect'),
      premiumSats > 0n ? btc(premiumSats) : '—',
    ],
    ...(earn && premiumSats > 0n
      ? ([[t('sovereign.termReturn'), upfront(terms, premiumSats)]] as [string, string][])
      : []),
  ]
  const tabs: [Tab, string][] = [
    ['terms', t('sovereign.tabTerms')],
    ...(showWorked ? ([['worked', t('sovereign.tabWorked')]] as [Tab, string][]) : []),
    ['settle', t('sovereign.tabSettle')],
  ]
  const worked = showWorked ? safely(() => scenarios(terms, premiumSats, spotCents), []) : []

  return (
    <>
      {section ? null : (
        <div className='predict-calls sovereign-sheet__tabs' role='tablist' aria-label={t('sovereign.fullTerms')}>
          {tabs.map(([id, label]) => (
            <button
              key={id}
              type='button'
              role='tab'
              aria-selected={tab === id}
              aria-checked={tab === id}
              className='predict-call'
              data-testid={`sovereign-terms-tab-${id}`}
              onClick={() => {
                hapticSubtle()
                setPicked(id)
              }}
            >
              {label}
            </button>
          ))}
        </div>
      )}

      {tab === 'terms' ? (
        <div className='predict-rows sovereign-sheet__rows' role='tabpanel'>
          {rows.map(([label, value]) => (
            <div key={label} className='predict-field'>
              <span className='predict-field__label'>{label}</span>
              <span className='predict-field__value'>{value}</span>
            </div>
          ))}
        </div>
      ) : tab === 'worked' ? (
        <div className='predict-rows sovereign-sheet__rows' role='tabpanel' data-testid='sovereign-outcomes'>
          <p className='predict-note'>
            {t('sovereign.workedLead', { date: formatExpiryDate(terms.expiry, language) })}
          </p>
          {worked.map((row) => (
            <div key={row.priceCents} className='predict-field'>
              <span className='sovereign-outcome__side'>
                <span className='predict-field__value'>{formatUsdCents(row.priceCents)}</span>
                <span className='predict-note'>{formatMove(row.move)}</span>
              </span>
              <span className='sovereign-outcome__side sovereign-outcome__side--end'>
                <span className='predict-field__value'>{btc(row.btc)}</span>
                <span className='predict-note'>
                  {formatUsdCompact(row.usd)} · {t('sovereign.holdingWorth', { amount: formatUsdCompact(row.holdUsd) })}
                </span>
              </span>
            </div>
          ))}
        </div>
      ) : (
        <div role='tabpanel'>
          <ul className='sovereign-list'>
            <li>{t('sovereign.settleFixing')}</li>
            <li>{t('sovereign.settleAnyone')}</li>
            <li>{t('sovereign.settleVoid')}</li>
            <li>{t('sovereign.settleExit')}</li>
            <li>{t('sovereign.howRelays')}</li>
          </ul>
        </div>
      )}
    </>
  )
}
