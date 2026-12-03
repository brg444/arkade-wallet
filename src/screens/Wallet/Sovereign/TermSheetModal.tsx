import { useMemo, useState } from 'react'
import Button from '../../../components/Button'
import SheetModal from '../../../components/SheetModal'
import { hapticSubtle } from '../../../lib/haptics'
import { clientBitcoinAt, valueAt, type OptionTerms } from '../../../lib/sovereign/adapter'
import { Unit } from '../../../lib/types'
import { useTranslation } from '../../../providers/language'
import { formatExpiryDate, formatOptionBtc, formatUsdCents, formatUsdCompact, strategyLabel } from './format'

interface TermSheetModalProps {
  isOpen: boolean
  onClose: () => void
  terms: OptionTerms
  premiumSats: bigint
  spotCents: number | null
  unit: Unit
}

type TermTab = 'worked' | 'terms' | 'settle'

const SCENARIO_PCTS = [-30, -10, 10, 30]

export default function TermSheetModal({ isOpen, onClose, terms, premiumSats, spotCents, unit }: TermSheetModalProps) {
  const { language, t } = useTranslation()
  const [tab, setTab] = useState<TermTab>('worked')

  const anchor = spotCents && spotCents > 0 ? spotCents : terms.strike
  const scenarios = useMemo(
    () =>
      SCENARIO_PCTS.map((pct) => {
        const priceCents = Math.max(100, Math.round(anchor * (1 + pct / 100)))
        const btc = clientBitcoinAt(terms, premiumSats, priceCents)
        const val = valueAt(terms, premiumSats, priceCents, spotCents ?? undefined)
        return { pct, priceCents, btc, val }
      }),
    [anchor, premiumSats, spotCents, terms],
  )

  return (
    <SheetModal isOpen={isOpen} onClose={onClose} labelledBy='sovereign-terms-title'>
      <div className='sovereign-sheet' data-testid='sovereign-term-sheet'>
        <h2 id='sovereign-terms-title' className='sovereign-sheet__title'>
          {t('sovereign.termSheetTitle')}
        </h2>

        <div className='sovereign-tabs' role='tablist' aria-label={t('sovereign.termSheetTitle')}>
          {(
            [
              { id: 'worked', label: t('sovereign.termTabWorked') },
              { id: 'terms', label: t('sovereign.termTabContract') },
              { id: 'settle', label: t('sovereign.termTabSettle') },
            ] as const
          ).map((item) => (
            <button
              key={item.id}
              type='button'
              role='tab'
              aria-selected={tab === item.id}
              className='sovereign-tab'
              data-testid={`sovereign-terms-tab-${item.id}`}
              onClick={() => {
                hapticSubtle()
                setTab(item.id)
              }}
            >
              {item.label}
            </button>
          ))}
        </div>

        {tab === 'worked' ? (
          <div className='sovereign-terms-panel' role='tabpanel'>
            <p className='sovereign-note'>{t('sovereign.termWorkedHint')}</p>
            <div className='sovereign-table'>
              {scenarios.map((row) => (
                <div key={row.pct} className='sovereign-table__row'>
                  <div>
                    <span className='sovereign-table__primary'>{formatUsdCents(row.priceCents)}</span>
                    <span className='sovereign-table__sub'>{row.pct > 0 ? `+${row.pct}%` : `${row.pct}%`}</span>
                  </div>
                  <div className='text-right'>
                    <span className='sovereign-table__primary'>{formatOptionBtc(row.btc, unit)}</span>
                    <span className='sovereign-table__sub'>
                      {formatUsdCompact(row.val.with)} (
                      {t('sovereign.vsHoldShort', { usd: formatUsdCompact(row.val.without) })})
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        ) : null}

        {tab === 'terms' ? (
          <div className='sovereign-terms-panel' role='tabpanel'>
            <dl className='sovereign-dl'>
              <div className='sovereign-dl__row'>
                <dt>{t('sovereign.detailStrategy')}</dt>
                <dd>{strategyLabel(t, terms.side, terms.kind)}</dd>
              </div>
              <div className='sovereign-dl__row'>
                <dt>{t('sovereign.detailNotional')}</dt>
                <dd>{formatOptionBtc(terms.notional, unit)}</dd>
              </div>
              <div className='sovereign-dl__row'>
                <dt>{t('sovereign.detailVaultCollateral')}</dt>
                <dd>{formatOptionBtc(terms.collateral, unit)}</dd>
              </div>
              <div className='sovereign-dl__row'>
                <dt>{t('sovereign.detailStrike')}</dt>
                <dd>{formatUsdCents(terms.strike)} USD</dd>
              </div>
              {terms.floor > 0 ? (
                <div className='sovereign-dl__row'>
                  <dt>{t('sovereign.detailFloor')}</dt>
                  <dd>{formatUsdCents(terms.floor)} USD</dd>
                </div>
              ) : null}
              <div className='sovereign-dl__row'>
                <dt>{t('sovereign.detailExpiry')}</dt>
                <dd>{formatExpiryDate(terms.expiry, language)} · 08:00 UTC</dd>
              </div>
            </dl>
          </div>
        ) : null}

        {tab === 'settle' ? (
          <div className='sovereign-terms-panel' role='tabpanel'>
            <ul className='sovereign-bullets'>
              <li>{t('sovereign.termSettleRule1')}</li>
              <li>{t('sovereign.termSettleRule2')}</li>
              <li>{t('sovereign.termSettleRule3')}</li>
              <li>{t('sovereign.termSettleRule4')}</li>
            </ul>
          </div>
        ) : null}

        <div className='mt-4'>
          <Button label={t('common.close')} secondary onClick={onClose} />
        </div>
      </div>
    </SheetModal>
  )
}
