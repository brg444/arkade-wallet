import { useContext, useMemo, useState } from 'react'
import Button from '../../../components/Button'
import ButtonsOnBottom from '../../../components/ButtonsOnBottom'
import Content from '../../../components/Content'
import Header from '../../../components/Header'
import Padded from '../../../components/Padded'
import { hapticLight } from '../../../lib/haptics'
import {
  FIX_EXPIRY_LAG,
  RANK,
  VOID_AFTER,
  classifyError,
  clientBitcoinAt,
  termsOf,
  valueAt,
  type RefundVoidResult,
  type SettleVaultOutcome,
} from '../../../lib/sovereign/adapter'
import type { WalletSovereignPosition } from '../../../lib/sovereign/storage'
import { ConfigContext } from '../../../providers/config'
import { useTranslation } from '../../../providers/language'
import PayoffChart from './PayoffChart'
import {
  errorMessage,
  formatExpiryDate,
  formatOptionBtc,
  formatShortTxid,
  formatUsdCents,
  formatUsdCompact,
  statusLabel,
  strategyLabel,
} from './format'

interface PositionDetailProps {
  position: WalletSovereignPosition
  spotCents: number | null
  nowSec: number
  onBack: () => void
  onCancel: (pos: WalletSovereignPosition) => Promise<WalletSovereignPosition>
  onSettle: (
    pos: WalletSovereignPosition,
  ) => Promise<{ outcome: SettleVaultOutcome; position: WalletSovereignPosition }>
  onRefundVoid: (pos: WalletSovereignPosition) => Promise<RefundVoidResult>
  onReboard: (
    pos: WalletSovereignPosition,
  ) => Promise<{ result: 'reboarded'; commitmentTxid: string; intentId: string } | { result: 'missing' }>
  onForget: (pos: WalletSovereignPosition) => Promise<{ removed: boolean }>
}

export default function PositionDetail({
  position,
  spotCents,
  nowSec,
  onBack,
  onCancel,
  onSettle,
  onRefundVoid,
  onReboard,
  onForget,
}: PositionDetailProps) {
  const { config: walletConfig } = useContext(ConfigContext)
  const { language, t } = useTranslation()

  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState('')
  const [error, setError] = useState('')

  const terms = useMemo(() => termsOf(position), [position])
  const premiumSats = BigInt(position.premium)
  const isEarn = position.side === 0
  const fixCentsNum = position.fixCents ? Number(position.fixCents) : null

  const rank = RANK[position.status]
  const timelineSteps = [
    { key: 'locked', label: t('sovereign.tlLocked'), done: true },
    {
      key: 'deposited',
      label: t('sovereign.tlDeposited'),
      done:
        Boolean(position.fundingTxid || position.walletTxid) ||
        (rank >= RANK.deposited && position.status !== 'lapsed'),
    },
    { key: 'active', label: t('sovereign.tlActive'), done: rank >= RANK.active },
    { key: 'fixing', label: t('sovereign.tlFixing'), done: rank >= RANK.fixing },
    {
      key: 'done',
      label:
        position.status === 'returned' || position.status === 'refunded'
          ? t('sovereign.tlRefunded')
          : t('sovereign.tlSettled'),
      done: position.status === 'settled' || position.status === 'returned' || position.status === 'refunded',
    },
  ]

  const settledToday = useMemo(() => {
    if (!spotCents || (position.status !== 'active' && position.status !== 'fixing')) return null
    const btc = clientBitcoinAt(terms, premiumSats, spotCents)
    const val = valueAt(terms, premiumSats, spotCents, position.spotCents ? Number(position.spotCents) : spotCents)
    return { btc, val }
  }, [position.spotCents, position.status, premiumSats, spotCents, terms])

  const canCancel = Boolean(position.refundable && position.intentAddress)
  const canSettle = position.status === 'fixing' && nowSec >= position.expiry + Number(FIX_EXPIRY_LAG)
  const voidWindowOpen =
    position.status === 'fixing' && nowSec >= position.expiry + (position.voidAfter || Number(VOID_AFTER))
  const canReboard = Boolean(position.unrolled)
  const canRemove =
    position.status === 'settled' ||
    position.status === 'returned' ||
    position.status === 'refunded' ||
    position.status === 'lapsed'

  const uncertainInFlight =
    position.status === 'sending' && Boolean(position.sendAttemptedAt) && !position.walletTxid && !position.fundingTxid
  const isSettledZeroProtect =
    position.side === 1 && position.status === 'settled' && (!position.received || position.received === '0')

  const runAction = async (action: string, fn: () => Promise<void>) => {
    hapticLight()
    setBusy(true)
    setError('')
    setFeedback('')
    try {
      await fn()
    } catch (err) {
      const code = classifyError(action, err)
      setError(err instanceof Error && code === 'unknown' ? err.message : errorMessage(t, code))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <Header text={strategyLabel(t, position.side, position.kind)} back={onBack} />
      <Content>
        <Padded>
          <div className='sovereign-detail' data-testid='sovereign-position-detail'>
            <div className='sovereign-detail__hero'>
              <span className='sovereign-pill sovereign-pill--brand' data-testid='sovereign-detail-status'>
                {isSettledZeroProtect ? t('sovereign.settledZeroPayout') : statusLabel(t, position.status)}
              </span>
              <h2 className='sovereign-detail__headline'>
                {formatOptionBtc(BigInt(position.notional || position.collateral), walletConfig.unit)} @{' '}
                {formatUsdCents(BigInt(position.strike))}
              </h2>
              <p className='sovereign-note'>
                {t('sovereign.expiresOn', { date: formatExpiryDate(position.expiry, language) })} · 08:00 UTC
              </p>
            </div>

            {uncertainInFlight ? (
              <p className='sovereign-warning' role='status' data-testid='sovereign-in-flight-notice'>
                {t('sovereign.inFlightNotice')}
              </p>
            ) : position.status === 'lapsed' && !position.sendAttemptedAt ? (
              <p className='sovereign-banner' role='status'>
                {t('sovereign.lapsedNothingSent')}
              </p>
            ) : null}

            {feedback ? (
              <p className='sovereign-banner' role='status'>
                {feedback}
              </p>
            ) : null}
            {error ? (
              <p className='sovereign-error' role='alert' data-testid='sovereign-detail-error'>
                {error}
              </p>
            ) : null}

            {/* 5-step vertical timeline */}
            <ol className='sovereign-timeline' aria-label={t('sovereign.timelineLabel')}>
              {timelineSteps.map((step) => (
                <li
                  key={step.key}
                  className={`sovereign-timeline__step${step.done ? ' sovereign-timeline__step--done' : ''}`}
                >
                  <span className='sovereign-timeline__dot' aria-hidden='true' />
                  <span>{step.label}</span>
                </li>
              ))}
            </ol>

            {/* If settled today */}
            {settledToday ? (
              <div className='sovereign-card-panel' data-testid='sovereign-settled-today'>
                <span className='sovereign-note'>{t('sovereign.ifSettledToday')}</span>
                <p className='sovereign-card-panel__val'>
                  {formatOptionBtc(settledToday.btc, walletConfig.unit)} ({formatUsdCompact(settledToday.val.with)})
                </p>
              </div>
            ) : null}

            {/* Settled outcome summary */}
            {position.status === 'settled' ? (
              <div className='sovereign-card-panel' data-testid='sovereign-settled-outcome'>
                <span className='sovereign-note'>
                  {fixCentsNum
                    ? t('sovereign.settledAtPrice', { price: formatUsdCents(fixCentsNum) })
                    : t('sovereign.statusSettled')}
                </span>
                <p className='sovereign-card-panel__val'>
                  {isEarn
                    ? t('sovereign.returnedSummary', {
                        amount: formatOptionBtc(BigInt(position.received || '0'), walletConfig.unit),
                      })
                    : isSettledZeroProtect
                      ? t('sovereign.settledZeroPayout')
                      : t('sovereign.payoutSummary', {
                          amount: formatOptionBtc(BigInt(position.received || '0'), walletConfig.unit),
                        })}
                </p>
              </div>
            ) : null}

            <PayoffChart
              terms={terms}
              premiumSats={premiumSats}
              spotCents={spotCents}
              fixCents={fixCentsNum}
              unit={walletConfig.unit}
            />

            <details className='sovereign-details'>
              <summary className='sovereign-details__summary'>{t('sovereign.contractDetails')}</summary>
              <dl className='sovereign-dl mt-3'>
                <div className='sovereign-dl__row'>
                  <dt>{t('sovereign.detailDesk')}</dt>
                  <dd>{position.desk || formatShortTxid(position.deskPubkey)}</dd>
                </div>
                <div className='sovereign-dl__row'>
                  <dt>{t('sovereign.detailStrike')}</dt>
                  <dd>{formatUsdCents(BigInt(position.strike))} USD</dd>
                </div>
                {terms.floor > 0 ? (
                  <div className='sovereign-dl__row'>
                    <dt>{t('sovereign.detailFloor')}</dt>
                    <dd>{formatUsdCents(terms.floor)} USD</dd>
                  </div>
                ) : null}
                <div className='sovereign-dl__row'>
                  <dt>{isEarn ? t('sovereign.detailPremiumReceived') : t('sovereign.detailPremiumPaid')}</dt>
                  <dd>{formatOptionBtc(premiumSats, walletConfig.unit)}</dd>
                </div>
                {position.fundingTxid || position.walletTxid ? (
                  <div className='sovereign-dl__row'>
                    <dt>{t('sovereign.detailFundingTx')}</dt>
                    <dd className='font-mono'>{formatShortTxid(position.fundingTxid || position.walletTxid)}</dd>
                  </div>
                ) : null}
                {position.fillTxid ? (
                  <div className='sovereign-dl__row'>
                    <dt>{t('sovereign.detailFillTx')}</dt>
                    <dd className='font-mono'>{formatShortTxid(position.fillTxid)}</dd>
                  </div>
                ) : null}
                {position.refundTxid ? (
                  <div className='sovereign-dl__row'>
                    <dt>{t('sovereign.detailRefundTx')}</dt>
                    <dd className='font-mono'>{formatShortTxid(position.refundTxid)}</dd>
                  </div>
                ) : null}
                {position.settleTxid ? (
                  <div className='sovereign-dl__row'>
                    <dt>{t('sovereign.detailSettleTx')}</dt>
                    <dd className='font-mono'>{formatShortTxid(position.settleTxid)}</dd>
                  </div>
                ) : null}
              </dl>
            </details>
          </div>
        </Padded>
      </Content>

      {canCancel || canSettle || voidWindowOpen || canReboard || canRemove ? (
        <ButtonsOnBottom>
          {canCancel ? (
            <Button
              label={t('sovereign.actionTakeBack')}
              disabled={busy}
              testId='sovereign-action-cancel'
              onClick={() =>
                void runAction('cancel', async () => {
                  await onCancel(position)
                  setFeedback(t('sovereign.feedbackCancelled'))
                })
              }
            />
          ) : null}
          {canSettle ? (
            <Button
              label={t('sovereign.actionSettleNow')}
              disabled={busy}
              testId='sovereign-action-settle'
              onClick={() =>
                void runAction('settle', async () => {
                  const { outcome } = await onSettle(position)
                  if (outcome.result === 'settled') setFeedback(t('sovereign.feedbackSettled'))
                  else if (outcome.result === 'waiting') setFeedback(t('sovereign.feedbackWaitingFixing'))
                  else if (outcome.result === 'unfixed') setError(t('sovereign.feedbackUnfixed'))
                  else if (outcome.result === 'mismatch') setError(t('sovereign.feedbackOracleMismatch'))
                  else setError(t('sovereign.feedbackOracleUnavailable'))
                })
              }
            />
          ) : null}
          {voidWindowOpen ? (
            <Button
              label={t('sovereign.actionRefundVoid')}
              secondary={canSettle}
              disabled={busy}
              testId='sovereign-action-refund-void'
              onClick={() =>
                void runAction('refund', async () => {
                  const res = await onRefundVoid(position)
                  if (res.result === 'settled') setFeedback(t('sovereign.feedbackSettledInsteadOfVoid'))
                  else if (res.result === 'refunded') setFeedback(t('sovereign.feedbackVoidRefunded'))
                  else if (res.result === 'mismatch') setError(t('sovereign.feedbackOracleMismatch'))
                  else if (res.result === 'unavailable') setError(t('sovereign.feedbackOracleUnavailable'))
                  else setFeedback(t('sovereign.feedbackWaitingFixing'))
                })
              }
            />
          ) : null}
          {canReboard ? (
            <Button
              label={t('sovereign.actionReboard')}
              secondary
              disabled={busy}
              testId='sovereign-action-reboard'
              onClick={() =>
                void runAction('reboard', async () => {
                  const res = await onReboard(position)
                  setFeedback(
                    res.result === 'reboarded'
                      ? t('sovereign.feedbackReboarded')
                      : t('sovereign.feedbackAlreadyOffchain'),
                  )
                })
              }
            />
          ) : null}
          {canRemove ? (
            <Button
              label={t('sovereign.actionRemove')}
              secondary
              disabled={busy}
              testId='sovereign-action-forget'
              onClick={() =>
                void runAction('forget', async () => {
                  const res = await onForget(position)
                  if (res.removed) onBack()
                  else setError(t('sovereign.feedbackCannotRemove'))
                })
              }
            />
          ) : null}
        </ButtonsOnBottom>
      ) : null}
    </>
  )
}
