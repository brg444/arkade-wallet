import Button from '../../../../components/Button'
import ButtonsOnBottom from '../../../../components/ButtonsOnBottom'
import Content from '../../../../components/Content'
import {
  ContractBody,
  FirmPriceSheet,
  isEnded,
  KeyValue,
  LoseLine,
  Notice,
  Status,
  Summary,
  type FirmPrice,
} from '../../../../components/Contract'
import Padded from '../../../../components/Padded'
import type { CollateralAdvancePositionRecord } from '../../../../lib/usdc/collateralAdvance'
import { canEarlySettlePosition } from '../../../../lib/usdc/collateralAdvanceClose'
import { needsCollateralAdvanceReconcile } from '../../../../lib/usdc/collateralAdvanceStorage'
import { advanceStatus, advanceTitle, backAtEnd, btc, day, daysUntil, disclose, t, time, usd } from './rows'
import type { useAdvance } from './useAdvance'

/** One position: what it is, its status, what can still be lost or what happened, and the one action. */
export default function Track({
  pos,
  advance: a,
  now,
}: {
  pos: CollateralAdvancePositionRecord
  advance: ReturnType<typeof useAdvance>
  now: number
}) {
  const status = advanceStatus(pos, now)
  const title = advanceTitle(pos)
  const locked = btc(pos.collateralSats, true)
  const swap = pos.swapId ? a.swaps.find((s) => s.id === pos.swapId) : undefined
  const got = swap
    ? usd(Number(swap.targetAmount) / 1e6, true)
    : pos.payoutMode === 'btc'
      ? btc(pos.payoutSats, true)
      : t('dollars.someDollars').toLowerCase()
  const kept = t('dollars.the', { what: got })
  const canSettleEarly = canEarlySettlePosition(pos, now)
  const back = backAtEnd(pos, a.spotUsd)
  const days = daysUntil(pos.expiry, now)
  const early = pos.status === 'closed'
  const rawBack = early ? pos.closePayoutSats : pos.settlePayoutSats
  const backSats = rawBack !== undefined ? Number(rawBack) : null
  const cameBack = backSats !== null && backSats > 0 ? btc(rawBack!, true) : ''

  const [word, detail] =
    status === 'waiting'
      ? [
          t('dollars.waitingWord'),
          pos.status === 'cancelling' ? t('dollars.waitingBack', { btc: locked }) : t('dollars.waitingDetail'),
        ]
      : status === 'open'
        ? [
            days ? t('dollars.openWord', { days }) : t('dollars.openToday'),
            [
              a.spotUsd > 0 &&
                (back > 0
                  ? t('dollars.openBack', { price: usd(a.spotUsd), btc: btc(back) })
                  : t('dollars.openNone', { price: usd(a.spotUsd) })),
              canSettleEarly && t('dollars.canSettleEarly'),
            ]
              .filter(Boolean)
              .join(' '),
          ]
        : status === 'settling'
          ? [t('contract.statusSettling'), t('dollars.settlingDetail', { date: day(pos.expiry) })]
          : status === 'settled'
            ? early
              ? [
                  cameBack ? t('dollars.settledWord', { btc: cameBack }) : t('dollars.settledEarly'),
                  t('dollars.settledDetail', { kept }),
                ]
              : [
                  cameBack
                    ? t('dollars.settledMaturityWord', { btc: cameBack })
                    : backSats === 0
                      ? t('dollars.settledMaturityNone')
                      : t('contract.statusSettled'),
                  t('dollars.settledMaturityDetail', { date: day(pos.expiry), kept }),
                ]
            : status === 'returned'
              ? pos.cancelTxid
                ? [t('dollars.returnedWord', { btc: locked }), t('dollars.returnedDetail')]
                : [t('contract.statusReturned'), t('dollars.returnedNothing')]
              : [
                  t('contract.statusAction'),
                  pos.status === 'recovery_needed' ? t('dollars.actionRecovery') : t('dollars.actionUnsure'),
                ]

  const results: [string, string][] =
    status === 'settled'
      ? [
          [t('dollars.youLocked'), locked],
          [t('dollars.youGot'), got],
          ...(cameBack ? [[t('dollars.cameBack'), cameBack] as [string, string]] : []),
        ]
      : pos.cancelTxid
        ? [
            [t('dollars.youSent'), locked],
            [t('dollars.cameBack'), locked],
          ]
        : []

  const trackError = a.errorFor(pos.rfqId)
  const expiryWarning = pos.vhtlcCoinExpiryWarning

  const closingTarget = a.closingTarget?.position.rfqId === pos.rfqId ? a.closingTarget : null
  const closing = closingTarget?.quote ?? null
  const closeSecondsLeft = closing ? Math.max(0, closing.validUntil - now) : 0
  const closePrice: FirmPrice =
    !closing || a.closeQuotingId === pos.rfqId
      ? { state: 'fetching' }
      : closeSecondsLeft <= 0 && !a.closeSubmitting
        ? { state: 'expired', error: a.closeError || undefined }
        : {
            state: 'held',
            number: btc(closing.userPayoutSats, true),
            what: t('dollars.closeWhat'),
            secondsLeft: closeSecondsLeft,
            secondsHeld: Math.max(1, closing.validUntil - closingTarget!.at),
            disclosure: {
              lose: t('dollars.closeLose', { kept }),
              when: t('dollars.closeWhen'),
              falls: t('dollars.closeFalls'),
            },
            ack: t('dollars.closeAck', { btc: btc(closing.userPayoutSats, true) }),
            confirm: t('dollars.takeBack', { btc: btc(closing.userPayoutSats, true) }),
            busy: a.closeSubmitting,
            error: a.closeError,
          }

  const foot = needsCollateralAdvanceReconcile(pos, now) ? (
    <Button
      label={t('dollars.checkAgain')}
      secondary={status !== 'action'}
      loading={a.reconcilingId === pos.rfqId}
      disabled={Boolean(a.reconcilingId)}
      onClick={() => void a.handleReconcile(pos)}
    />
  ) : canSettleEarly ? (
    <Button
      label={t('dollars.settleEarly')}
      secondary
      loading={a.closeQuotingId === pos.rfqId}
      disabled={Boolean(a.closeQuotingId) || a.closeSubmitting}
      testId={`collateral-early-settle-${pos.rfqId}`}
      onClick={() => void a.handleRequestCloseQuote(pos)}
    />
  ) : isEnded(status) ? null : (
    <p className='cx-note'>{t('contract.nothingToDo')}</p>
  )

  return (
    <>
      <Content>
        <Padded>
          <ContractBody testId={`collateral-position-${pos.rfqId}`}>
            <Summary
              icon='dollar'
              title={title}
              sub={t('dollars.untilAt', { date: day(pos.expiry), time: time(pos.expiry) })}
            />
            <Status word={word} detail={detail} testId='collateral-advance-status' />
            {trackError ? <Notice tone='stop'>{trackError}</Notice> : null}
            {expiryWarning ? <Notice tone='act'>{expiryWarning}</Notice> : null}
            {isEnded(status) ? (
              results.length ? (
                <KeyValue rows={results} />
              ) : null
            ) : (
              <LoseLine
                recap={t('dollars.trackRecap', { title, date: day(pos.expiry) })}
                disclosure={disclose({
                  locked,
                  kept,
                  expirySec: pos.expiry,
                  strikeCents: pos.strikeCents,
                  limitCents: pos.limitCents,
                })}
              />
            )}
          </ContractBody>
        </Padded>
      </Content>
      {foot ? <ButtonsOnBottom>{foot}</ButtonsOnBottom> : null}
      <FirmPriceSheet
        isOpen={Boolean(closing) || a.closeQuotingId === pos.rfqId}
        onClose={a.dismissClose}
        recap={t('dollars.closeRecap', { btc: locked })}
        price={closePrice}
        confirm={t('dollars.settleEarly')}
        onConfirm={() => void a.handleConfirmEarlySettle()}
        onRetry={() => void a.handleRequestCloseQuote(pos)}
      />
    </>
  )
}
