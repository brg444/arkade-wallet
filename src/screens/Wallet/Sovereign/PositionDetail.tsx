import { useContext, useMemo, useState } from 'react'
import Button from '../../../components/Button'
import ButtonsOnBottom from '../../../components/ButtonsOnBottom'
import Content from '../../../components/Content'
import ErrorMessage from '../../../components/Error'
import Header from '../../../components/Header'
import Padded from '../../../components/Padded'
import SheetModal from '../../../components/SheetModal'
import Glyph from '../../../icons/Glyph'
import { hapticLight, hapticSubtle, hapticSuccess } from '../../../lib/haptics'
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
import { useOptionsTranslation } from './english'
import PayoffChart from './PayoffChart'
import { safely } from './model'
import { timeLeft, zeroPayout } from './PositionsList'
import {
  errorMessage,
  formatExpiryShort,
  formatOptionBtc,
  formatShortTxid,
  formatUsdCents,
  formatUsdCompact,
  statusLabel,
  strategyGlyph,
  strategyLabel,
  termsLine,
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

/**
 * One position: where it stands now, what it would pay at today's price, the
 * path from firm price to settlement, and whichever action the contract allows
 * at this moment. Settling on the date needs nothing from the person.
 */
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
  const { language, t } = useOptionsTranslation()
  const btc = (sats: bigint | number) => formatOptionBtc(sats, walletConfig.unit)

  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [tab, setTab] = useState<'details' | 'progress'>('details')

  const terms = useMemo(() => termsOf(position), [position])
  const premium = BigInt(position.premium)
  const earn = position.side === 0
  const fix = position.fixCents ? Number(position.fixCents) : null
  const running = position.status === 'active' || position.status === 'fixing'
  const received = position.received ? BigInt(position.received) : 0n

  const today = useMemo(() => {
    if (!spotCents || !running) return null
    return safely(
      () => ({
        btc: clientBitcoinAt(terms, premium, spotCents),
        value: valueAt(terms, premium, spotCents, position.spotCents ? Number(position.spotCents) : spotCents),
      }),
      null,
    )
  }, [position.spotCents, premium, running, spotCents, terms])

  const rank = RANK[position.status]
  const ended = position.status === 'settled' || position.status === 'returned' || position.status === 'refunded'
  const timeline = [
    { key: 'locked', label: t('sovereign.tlPrice'), done: true },
    {
      key: 'deposited',
      label: t('sovereign.tlSent'),
      done:
        Boolean(position.fundingTxid || position.walletTxid) ||
        (rank >= RANK.deposited && position.status !== 'lapsed'),
    },
    { key: 'active', label: t('sovereign.tlOpen'), done: rank >= RANK.active },
    {
      key: 'fixing',
      label: t('sovereign.tlDate', { date: formatExpiryShort(position.expiry, language) }),
      done: rank >= RANK.fixing,
    },
    {
      key: 'done',
      label:
        position.status === 'returned' || position.status === 'refunded'
          ? t('sovereign.tlRefunded')
          : t('sovereign.tlSettled'),
      done: ended,
    },
  ]

  const canCancel = Boolean(position.refundable && position.intentAddress)
  const canSettle = position.status === 'fixing' && nowSec >= position.expiry + Number(FIX_EXPIRY_LAG)
  const canVoid = position.status === 'fixing' && nowSec >= position.expiry + (position.voidAfter || Number(VOID_AFTER))
  const canReboard = Boolean(position.unrolled)
  const canRemove = ended || position.status === 'lapsed'
  const inFlight =
    position.status === 'sending' && Boolean(position.sendAttemptedAt) && !position.walletTxid && !position.fundingTxid

  const run = async (action: string, fn: () => Promise<void>) => {
    hapticLight()
    setBusy(true)
    setError('')
    setNotice('')
    try {
      await fn()
      hapticSuccess()
    } catch (err) {
      const code = classifyError(action, err)
      setError(err instanceof Error && code === 'unknown' ? err.message : errorMessage(t, code))
    } finally {
      setBusy(false)
    }
  }

  const detailRows: [string, string, boolean?][] = [
    [
      earn ? t('sovereign.youLocked') : t('sovereign.protects'),
      btc(BigInt(earn ? position.collateral : position.notional || position.collateral)),
    ],
    [t('sovereign.termStrike'), formatUsdCents(BigInt(position.strike))],
    ...(terms.floor > 0 ? ([[t('sovereign.termFloor'), formatUsdCents(terms.floor)]] as [string, string][]) : []),
    [earn ? t('sovereign.paidToYou') : t('sovereign.youPaid'), btc(premium)],
    [t('sovereign.desk'), position.desk || formatShortTxid(position.deskPubkey)],
    ...(
      [
        [t('sovereign.txFunding'), position.fundingTxid || position.walletTxid],
        [t('sovereign.txFill'), position.fillTxid],
        [t('sovereign.txRefund'), position.refundTxid],
        [t('sovereign.txSettle'), position.settleTxid],
      ] as [string, string][]
    )
      .filter(([, id]) => Boolean(id))
      .map(([label, id]) => [label, formatShortTxid(id), true] as [string, string, boolean]),
  ]

  const hero = running
    ? position.expiry > nowSec
      ? timeLeft(t, position.expiry - nowSec)
      : t('sovereign.settling')
    : position.status === 'settled'
      ? zeroPayout(position)
        ? t('sovereign.settledZero')
        : `+${btc(received)}`
      : statusLabel(t, position.status)

  return (
    <>
      <Header text={strategyLabel(t, position.side, position.kind)} back={onBack} />
      <Content className='sovereign-content'>
        <Padded>
          <div className='sovereign-wrap sovereign-fill' data-testid='sovereign-position-detail'>
            <div className='flex items-center gap-3'>
              <span className='predict-well predict-well--tint'>
                <Glyph name={strategyGlyph(position.side, position.kind)} size={20} strokeWidth={2} />
              </span>
              <div className='min-w-0'>
                <h2 className='predict-card__title'>
                  {termsLine(
                    t,
                    position.side,
                    position.kind,
                    btc(BigInt(position.side === 0 ? position.collateral : position.notional || position.collateral)),
                    formatUsdCents(BigInt(position.strike)),
                    formatUsdCents(terms.floor),
                  )}
                </h2>
                <p className='predict-note'>
                  {t('sovereign.untilDate', { date: formatExpiryShort(position.expiry, language) })} · 08:00 UTC
                </p>
              </div>
            </div>

            <div className='sovereign-detail-hero flex items-end justify-between gap-4'>
              <p
                className={position.status === 'settled' && !zeroPayout(position) ? 'predict-price' : 'predict-summary'}
                data-testid='sovereign-detail-hero'
              >
                {hero}
              </p>
              {hero !== statusLabel(t, position.status) && hero !== t('sovereign.settledZero') ? (
                <span
                  className={running || position.status === 'settled' ? 'predict-tag predict-tag--won' : 'predict-tag'}
                  data-testid='sovereign-detail-status'
                >
                  {statusLabel(t, position.status)}
                </span>
              ) : null}
            </div>

            {today && spotCents ? (
              <p className='predict-bubble' data-testid='sovereign-settled-today'>
                {t('sovereign.bubbleToday', {
                  price: formatUsdCents(spotCents),
                  amount: btc(today.btc),
                  usd: formatUsdCompact(today.value.with),
                })}{' '}
                <strong>
                  {today.value.with >= today.value.without
                    ? t('sovereign.bubbleAhead', { amount: formatUsdCompact(today.value.with - today.value.without) })
                    : t('sovereign.bubbleBehind', { amount: formatUsdCompact(today.value.without - today.value.with) })}
                </strong>
              </p>
            ) : null}

            {position.status === 'settled' ? (
              <p className='predict-bubble' data-testid='sovereign-settled-outcome'>
                {fix ? t('sovereign.fixedAt', { price: formatUsdCents(fix) }) : statusLabel(t, position.status)}
                {'. '}
                {earn
                  ? t('sovereign.returned', { amount: btc(received) })
                  : zeroPayout(position)
                    ? t('sovereign.noPayout')
                    : t('sovereign.paidOut', { amount: btc(received) })}
              </p>
            ) : null}

            {inFlight ? (
              <p
                className='sovereign-notice sovereign-notice--warn'
                role='status'
                data-testid='sovereign-in-flight-notice'
              >
                {t('sovereign.inFlight')}
              </p>
            ) : position.status === 'lapsed' && !position.sendAttemptedAt ? (
              <p className='sovereign-notice' role='status'>
                {t('sovereign.lapsedNothingSent')}
              </p>
            ) : null}

            <PayoffChart
              terms={terms}
              premiumSats={premium}
              spotCents={spotCents}
              fixCents={fix}
              unit={walletConfig.unit}
              fill
            />

            <button
              type='button'
              className='predict-field sovereign-terms-row'
              data-testid='sovereign-open-details'
              onClick={() => {
                hapticLight()
                setDetailsOpen(true)
              }}
            >
              <span className='predict-field__label'>{t('sovereign.detailsRow')}</span>
              <span className='predict-field__value'>
                <Glyph name='chevronRight' size={18} strokeWidth={2} />
              </span>
            </button>

            <ErrorMessage error={Boolean(error)} text={error} />
            {notice ? <p className='predict-note predict-note--after'>{notice}</p> : null}
            {running && !canVoid ? (
              <p className='predict-note predict-note--after text-center'>{t('sovereign.settlesOnItsOwn')}</p>
            ) : null}
          </div>
        </Padded>
      </Content>

      {canCancel || canSettle || canVoid || canReboard || canRemove ? (
        <ButtonsOnBottom>
          {canCancel ? (
            <Button
              label={t('sovereign.takeBack')}
              disabled={busy}
              testId='sovereign-action-cancel'
              onClick={() =>
                void run('cancel', async () => {
                  await onCancel(position)
                  setNotice(t('sovereign.tookBack'))
                })
              }
            />
          ) : null}
          {canSettle ? (
            <Button
              label={t('sovereign.settleNow')}
              disabled={busy}
              testId='sovereign-action-settle'
              onClick={() =>
                void run('settle', async () => {
                  const { outcome } = await onSettle(position)
                  if (outcome.result === 'settled') setNotice(t('sovereign.settledNotice'))
                  else if (outcome.result === 'waiting') setNotice(t('sovereign.waitingFixing'))
                  else if (outcome.result === 'unfixed') setError(t('sovereign.unfixed'))
                  else if (outcome.result === 'mismatch') setError(t('sovereign.oracleMismatch'))
                  else setError(t('sovereign.oracleUnavailable'))
                })
              }
            />
          ) : null}
          {canVoid ? (
            <Button
              label={t('sovereign.refundBoth')}
              clear={canSettle}
              disabled={busy}
              testId='sovereign-action-refund-void'
              onClick={() =>
                void run('refund', async () => {
                  const res = await onRefundVoid(position)
                  if (res.result === 'settled') setNotice(t('sovereign.settledInsteadOfVoid'))
                  else if (res.result === 'refunded') setNotice(t('sovereign.voidRefunded'))
                  else if (res.result === 'mismatch') setError(t('sovereign.oracleMismatch'))
                  else if (res.result === 'unavailable') setError(t('sovereign.oracleUnavailable'))
                  else setNotice(t('sovereign.waitingFixing'))
                })
              }
            />
          ) : null}
          {canReboard ? (
            <Button
              label={t('sovereign.reboard')}
              secondary
              disabled={busy}
              testId='sovereign-action-reboard'
              onClick={() =>
                void run('reboard', async () => {
                  const res = await onReboard(position)
                  setNotice(res.result === 'reboarded' ? t('sovereign.reboarded') : t('sovereign.alreadyOffchain'))
                })
              }
            />
          ) : null}
          {canRemove ? (
            <Button
              label={t('sovereign.remove')}
              clear
              disabled={busy}
              testId='sovereign-action-forget'
              onClick={() =>
                void run('forget', async () => {
                  const res = await onForget(position)
                  if (res.removed) onBack()
                  else setError(t('sovereign.cannotRemove'))
                })
              }
            />
          ) : null}
        </ButtonsOnBottom>
      ) : null}
      <SheetModal isOpen={detailsOpen} onClose={() => setDetailsOpen(false)} labelledBy='sovereign-details-title'>
        <div className='sovereign-sheet' data-testid='sovereign-details-sheet'>
          <h2 id='sovereign-details-title' className='predict-sheet-title'>
            {t('sovereign.detailsRow')}
          </h2>
          <div className='predict-calls sovereign-sheet__tabs' role='tablist' aria-label={t('sovereign.detailsRow')}>
            {(
              [
                ['details', t('sovereign.tabContract')],
                ['progress', t('sovereign.progress')],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type='button'
                role='tab'
                aria-selected={tab === id}
                aria-checked={tab === id}
                className='predict-call'
                onClick={() => {
                  hapticSubtle()
                  setTab(id)
                }}
              >
                {label}
              </button>
            ))}
          </div>
          {tab === 'details' ? (
            <div className='predict-rows sovereign-sheet__rows' role='tabpanel'>
              {detailRows.map(([label, value, mono]) => (
                <div key={label} className='predict-field'>
                  <span className='predict-field__label'>{label}</span>
                  <span className={mono ? 'predict-field__value font-mono' : 'predict-field__value'}>{value}</span>
                </div>
              ))}
            </div>
          ) : (
            <ol className='sovereign-timeline' role='tabpanel' aria-label={t('sovereign.progress')}>
              {timeline.map((step) => (
                <li key={step.key} className={step.done ? 'sovereign-timeline__done' : undefined}>
                  <span className='sovereign-timeline__dot' aria-hidden='true' />
                  {step.label}
                </li>
              ))}
            </ol>
          )}
          <div className='sovereign-sheet__close'>
            <Button label={t('common.close')} secondary onClick={() => setDetailsOpen(false)} />
          </div>
        </div>
      </SheetModal>
    </>
  )
}
