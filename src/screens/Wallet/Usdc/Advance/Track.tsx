import Button from '../../../../components/Button'
import ButtonsOnBottom from '../../../../components/ButtonsOnBottom'
import Content from '../../../../components/Content'
import {
  ContractBody,
  FirmPriceSheet,
  isEnded,
  KeyValue,
  Notice,
  Status,
  Summary,
  type FirmPrice,
} from '../../../../components/Contract'
import Padded from '../../../../components/Padded'
import type { CollateralAdvancePositionRecord } from '../../../../lib/usdc/collateralAdvance'
import { canEarlySettlePosition } from '../../../../lib/usdc/collateralAdvanceClose'
import { needsCollateralAdvanceReconcile } from '../../../../lib/usdc/collateralAdvanceStorage'
import { advanceStatus, advanceTitle, backAtEnd, btc, day, daysUntil, t, time, usd } from './rows'
import type { useAdvance } from './useAdvance'

// English-only copy for the open position's terms, in the same words as Get dollars and Review terms.
const copy = {
  terms: 'Your terms',
  locked: 'Bitcoin locked',
  owed: 'Owed at maturity',
  capAt: 'Upside capped at',
  noCap: 'No cap',
  marginCalls: 'Margin calls',
  none: 'None',
  outcomes: 'What comes back on {date}',
  ifAt: 'If Bitcoin ends at',
  getBack: 'You get back',
  nothing: 'Nothing',
  know: 'You never send dollars back. If your Bitcoin is worth less than what you owe, nothing comes back and you keep the dollars.',
}

const cents = (value: number) =>
  `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

/** One position: what it is, its status, its terms and what comes back, or what happened, and the one action. */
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

  // An open position's terms, in dollars, and what would come back at three prices on the end date.
  const lockedBtc = Number(pos.collateralSats) / 1e8
  const termRows: [string, string][] = [
    [copy.locked, a.spotUsd > 0 ? `${locked} · ${cents(lockedBtc * a.spotUsd)}` : locked],
    [copy.owed, cents((lockedBtc * pos.strikeCents) / 100)],
    [copy.capAt, pos.limitCents > 0 ? cents((lockedBtc * pos.limitCents) / 100) : copy.noCap],
    [copy.marginCalls, copy.none],
  ]
  const outcomeRows: [string, string][] =
    a.spotUsd > 0
      ? [(pos.strikeCents / 100) * 0.75, a.spotUsd, a.spotUsd * 1.5].map((price) => {
          const sats = backAtEnd(pos, price)
          return [usd(price), sats > 0 ? `${btc(sats)} · ${usd((sats / 1e8) * price)}` : copy.nothing] as [
            string,
            string,
          ]
        })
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
              <>
                <section className='advance-terms' aria-labelledby='advance-terms-title'>
                  <h3 id='advance-terms-title' className='advance-terms__title'>
                    {copy.terms}
                  </h3>
                  <div className='advance-summary' data-testid='collateral-position-terms'>
                    {termRows.map(([label, value]) => (
                      <div key={label} className='advance-summary__row'>
                        <span className='advance-summary__label'>{label}</span>
                        <span className='advance-summary__value'>{value}</span>
                      </div>
                    ))}
                  </div>
                </section>
                {outcomeRows.length ? (
                  <section className='advance-terms' aria-labelledby='advance-outcomes-title'>
                    <h3 id='advance-outcomes-title' className='advance-terms__title'>
                      {copy.outcomes.replace('{date}', day(pos.expiry))}
                    </h3>
                    <div className='advance-summary' data-testid='collateral-position-outcomes'>
                      <div className='advance-outcomes' role='table' aria-labelledby='advance-outcomes-title'>
                        <div className='advance-outcomes__row advance-outcomes__head' role='row'>
                          <span role='columnheader'>{copy.ifAt}</span>
                          <span role='columnheader'>{copy.getBack}</span>
                        </div>
                        {outcomeRows.map(([price, back]) => (
                          <div key={price} className='advance-outcomes__row' role='row'>
                            <span role='cell'>{price}</span>
                            <span role='cell'>{back}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                    <p className='advance-terms__note'>{copy.know}</p>
                  </section>
                ) : null}
              </>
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
