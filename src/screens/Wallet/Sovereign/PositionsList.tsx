import { useContext } from 'react'
import Content from '../../../components/Content'
import Header from '../../../components/Header'
import Padded from '../../../components/Padded'
import Glyph from '../../../icons/Glyph'
import { hapticLight } from '../../../lib/haptics'
import { isActiveSovereignPosition, type WalletSovereignPosition } from '../../../lib/sovereign/storage'
import { ConfigContext } from '../../../providers/config'
import { useTranslation } from '../../../providers/language'
import { formatExpiryShort, formatOptionBtc, formatUsdCents, statusLabel, strategyLabel } from './format'

interface PositionsListProps {
  positions: WalletSovereignPosition[]
  onBack: () => void
  onSelect: (pos: WalletSovereignPosition) => void
}

export default function PositionsList({ positions, onBack, onSelect }: PositionsListProps) {
  const { config: walletConfig } = useContext(ConfigContext)
  const { language, t } = useTranslation()

  const active = positions.filter(isActiveSovereignPosition)
  const earlier = positions.filter((p) => !isActiveSovereignPosition(p))

  const renderRow = (pos: WalletSovereignPosition) => {
    const isEarn = pos.side === 0
    const isSettledZeroProtect = pos.side === 1 && pos.status === 'settled' && (!pos.received || pos.received === '0')
    const primaryBtc = isEarn ? BigInt(pos.collateral) : BigInt(pos.notional || pos.collateral)
    const premiumBtc = BigInt(pos.premium)

    return (
      <button
        key={pos.rfqId}
        type='button'
        className='sovereign-pos-row focusable'
        data-testid={`sovereign-pos-${pos.rfqId}`}
        onClick={() => {
          hapticLight()
          onSelect(pos)
        }}
      >
        <div className='flex items-start justify-between gap-3'>
          <div className='min-w-0 flex-1 text-left'>
            <p className='sovereign-pos-row__title'>
              {strategyLabel(t, pos.side, pos.kind)} · {formatUsdCents(BigInt(pos.strike))}
            </p>
            <p className='sovereign-pos-row__sub'>
              {formatOptionBtc(primaryBtc, walletConfig.unit)} ·{' '}
              {isEarn
                ? t('sovereign.posYieldShort', { amount: formatOptionBtc(premiumBtc, walletConfig.unit) })
                : t('sovereign.posCostShort', { amount: formatOptionBtc(premiumBtc, walletConfig.unit) })}
            </p>
          </div>
          <span
            className={`sovereign-pill${
              pos.status === 'active' || pos.status === 'fixing' || pos.status === 'settled'
                ? ' sovereign-pill--brand'
                : ''
            }`}
          >
            {isSettledZeroProtect ? t('sovereign.settledZeroPayout') : statusLabel(t, pos.status)}
          </span>
        </div>
        <div className='sovereign-pos-row__foot'>
          <span>{t('sovereign.expiresShort', { date: formatExpiryShort(pos.expiry, language) })}</span>
          <span>{pos.desk || t('sovereign.recoveredLabel')}</span>
        </div>
      </button>
    )
  }

  return (
    <>
      <Header text={t('sovereign.positionsTitle')} back={onBack} />
      <Content>
        <Padded>
          <div className='sovereign-wrap' data-testid='sovereign-positions-list'>
            {positions.length === 0 ? (
              <div className='predict-empty'>
                <span className='predict-well predict-well--lg'>
                  <Glyph name='options' size={26} strokeWidth={1.8} />
                </span>
                <p className='predict-empty__title mt-3'>{t('sovereign.positionsEmptyTitle')}</p>
                <p className='sovereign-note'>{t('sovereign.positionsEmptyBody')}</p>
              </div>
            ) : (
              <>
                {active.length > 0 ? (
                  <section>
                    <h2 className='home-section-label'>{t('sovereign.positionsActiveGroup')}</h2>
                    <div className='mt-2'>{active.map(renderRow)}</div>
                  </section>
                ) : null}
                {earlier.length > 0 ? (
                  <section className={active.length > 0 ? 'mt-6' : ''}>
                    <h2 className='home-section-label'>{t('sovereign.positionsEarlierGroup')}</h2>
                    <div className='mt-2'>{earlier.map(renderRow)}</div>
                  </section>
                ) : null}
              </>
            )}
          </div>
        </Padded>
      </Content>
    </>
  )
}
