import { useContext, useState } from 'react'
import Content from '../../../components/Content'
import Header from '../../../components/Header'
import Padded from '../../../components/Padded'
import Glyph from '../../../icons/Glyph'
import { hapticLight, hapticSubtle } from '../../../lib/haptics'
import { clientBitcoinAt, termsOf } from '../../../lib/sovereign/adapter'
import { isActiveSovereignPosition, type WalletSovereignPosition } from '../../../lib/sovereign/storage'
import { ConfigContext } from '../../../providers/config'
import { useOptionsTranslation } from './english'
import { safely } from './model'
import {
  formatExpiryShort,
  formatOptionBtc,
  formatUsdCents,
  statusLabel,
  strategyGlyph,
  strategyLabel,
  termsLine,
} from './format'

interface PositionsListProps {
  positions: WalletSovereignPosition[]
  spotCents: number | null
  nowSec: number
  onBack: () => void
  onSelect: (pos: WalletSovereignPosition) => void
}

type Translate = (key: string, params?: Record<string, string | number>) => string

const DAY = 86_400

/** Whole days to go, or hours on the last day. */
export function timeLeft(t: Translate, seconds: number): string {
  if (seconds <= 0) return t('sovereign.atExpiry')
  if (seconds < DAY) return t('sovereign.hoursLeft', { hours: Math.max(1, Math.round(seconds / 3600)) })
  const days = Math.round(seconds / DAY)
  return days === 1 ? t('sovereign.dayLeft') : t('sovereign.daysLeft', { days })
}

export const zeroPayout = (pos: WalletSovereignPosition): boolean =>
  pos.side === 1 && pos.status === 'settled' && (!pos.received || pos.received === '0')

export default function PositionsList({ positions, spotCents, nowSec, onBack, onSelect }: PositionsListProps) {
  const { config: walletConfig } = useContext(ConfigContext)
  const { language, t } = useOptionsTranslation()
  const btc = (sats: bigint | number) => formatOptionBtc(sats, walletConfig.unit)

  const live = positions.filter(isActiveSovereignPosition)
  const earlier = positions.filter((p) => !isActiveSovereignPosition(p))
  const working = live.reduce((sum, p) => sum + BigInt(p.notional || p.collateral), 0n)
  // Open and ended positions take turns on one screen rather than stacking into a long page.
  const [group, setGroup] = useState<'open' | 'ended'>(live.length || !earlier.length ? 'open' : 'ended')
  const showLive = group === 'open'

  const open = (pos: WalletSovereignPosition) => {
    hapticLight()
    onSelect(pos)
  }
  const title = (pos: WalletSovereignPosition) =>
    t('sovereign.rowTitle', {
      strategy: strategyLabel(t, pos.side, pos.kind),
      strike: formatUsdCents(BigInt(pos.strike)),
    })

  return (
    <>
      <Header text={t('sovereign.positionsTitle')} back={onBack} />
      <Content className='sovereign-content'>
        <Padded>
          <div className='sovereign-wrap' data-testid='sovereign-positions-list'>
            {positions.length === 0 ? (
              <div className='predict-empty'>
                <span className='predict-well predict-well--lg'>
                  <Glyph name='options' size={26} strokeWidth={1.8} />
                </span>
                <p className='predict-empty__title mt-3'>{t('sovereign.positionsEmptyTitle')}</p>
                <p className='predict-note'>{t('sovereign.positionsEmptyBody')}</p>
              </div>
            ) : null}

            {live.length > 0 && earlier.length > 0 ? (
              <div
                className='predict-calls sovereign-list-tabs'
                role='tablist'
                aria-label={t('sovereign.positionsTitle')}
              >
                {(
                  [
                    ['open', t('sovereign.groupOpen', { count: live.length })],
                    ['ended', t('sovereign.groupEnded', { count: earlier.length })],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type='button'
                    role='tab'
                    aria-selected={group === id}
                    aria-checked={group === id}
                    className='predict-call'
                    data-testid={`sovereign-group-${id}`}
                    onClick={() => {
                      hapticSubtle()
                      setGroup(id)
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
            ) : null}

            {showLive && live.length > 0 ? (
              <>
                <h2 className='predict-summary'>
                  {live.length === 1 ? t('sovereign.openOne') : t('sovereign.openMany', { count: live.length })}
                </h2>
                <p className='predict-note'>
                  {spotCents
                    ? t('sovereign.openSub', { amount: btc(working), price: formatUsdCents(spotCents) })
                    : t('sovereign.openSubNoPrice', { amount: btc(working) })}
                </p>
                <div className='mt-1'>
                  {live.map((pos) => {
                    const earn = pos.side === 0
                    const running = pos.status === 'active' || pos.status === 'fixing'
                    const span = Math.max(1, pos.expiry - pos.createdAt)
                    const elapsed = Math.min(1, Math.max(0, (nowSec - pos.createdAt) / span))
                    const btcNow =
                      running && spotCents
                        ? safely<bigint | null>(
                            () => clientBitcoinAt(termsOf(pos), BigInt(pos.premium), spotCents),
                            null,
                          )
                        : null
                    return (
                      <button
                        key={pos.rfqId}
                        type='button'
                        className='predict-card'
                        onClick={() => open(pos)}
                        data-testid={`sovereign-pos-${pos.rfqId}`}
                      >
                        <span className='flex items-start gap-3'>
                          <span className='predict-well predict-well--tint'>
                            <Glyph name={strategyGlyph(pos.side, pos.kind)} size={20} strokeWidth={2} />
                          </span>
                          <span className='flex min-w-0 flex-1 flex-col gap-0.5 text-left'>
                            <span className='predict-card__title'>{strategyLabel(t, pos.side, pos.kind)}</span>
                            <span className='predict-card__sub'>
                              {btcNow !== null
                                ? t('sovereign.todayWorth', { amount: btc(btcNow) })
                                : t('sovereign.untilDate', { date: formatExpiryShort(pos.expiry, language) })}
                            </span>
                          </span>
                        </span>
                        <span className='predict-progress' aria-hidden='true'>
                          <span style={{ width: `${(elapsed * 100).toFixed(1)}%` }} />
                        </span>
                        <span className='predict-card__foot'>
                          <span>
                            {termsLine(
                              t,
                              pos.side,
                              pos.kind,
                              btc(BigInt(earn ? pos.collateral : pos.notional || pos.collateral)),
                              formatUsdCents(BigInt(pos.strike)),
                              formatUsdCents(safely(() => termsOf(pos).floor, 0)),
                            )}
                          </span>
                          <span>{running ? timeLeft(t, pos.expiry - nowSec) : statusLabel(t, pos.status)}</span>
                        </span>
                      </button>
                    )
                  })}
                </div>
              </>
            ) : null}

            {!showLive && earlier.length > 0 ? (
              <>
                {earlier.map((pos) => {
                  const received = pos.received ? BigInt(pos.received) : 0n
                  const won = pos.status === 'settled' && received > 0n
                  return (
                    <button
                      key={pos.rfqId}
                      type='button'
                      className='activity-row activity-row--static predict-row'
                      onClick={() => open(pos)}
                      data-testid={`sovereign-pos-${pos.rfqId}`}
                    >
                      <span className='activity-row__left'>
                        <span className='predict-well'>
                          <Glyph name={strategyGlyph(pos.side, pos.kind)} size={20} strokeWidth={2} />
                        </span>
                        <span className='activity-row__copy text-left'>
                          <span className='activity-row__kind'>{title(pos)}</span>
                          <span className='activity-row__meta'>
                            {pos.fixCents
                              ? t('sovereign.fixedAt', { price: formatUsdCents(BigInt(pos.fixCents)) })
                              : t('sovereign.untilDate', { date: formatExpiryShort(pos.expiry, language) })}
                          </span>
                        </span>
                      </span>
                      <span className='activity-row__right'>
                        <span className={won ? 'predict-tag predict-tag--won' : 'predict-tag predict-tag--lost'}>
                          {zeroPayout(pos) ? t('sovereign.settledZero') : statusLabel(t, pos.status)}
                        </span>
                        <span className='activity-row__meta'>
                          {received > 0n ? `+${btc(received)}` : pos.desk || t('sovereign.recovered')}
                        </span>
                      </span>
                    </button>
                  )
                })}
              </>
            ) : null}
          </div>
        </Padded>
      </Content>
    </>
  )
}
