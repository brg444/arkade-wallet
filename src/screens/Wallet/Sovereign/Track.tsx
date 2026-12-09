import { useMemo, useState } from 'react'
import Button from '../../../components/Button'
import ButtonsOnBottom from '../../../components/ButtonsOnBottom'
import Content from '../../../components/Content'
import { ContractBody, isEnded, KeyValue, LoseLine, Notice, Status, Summary } from '../../../components/Contract'
import Padded from '../../../components/Padded'
import type { UseSovereignResult } from '../../../hooks/useSovereign'
import { hapticLight, hapticSuccess } from '../../../lib/haptics'
import { classifyError, clientAt, clientBitcoinAt, termsOf, valueAt } from '../../../lib/sovereign/adapter'
import type { WalletSovereignPosition } from '../../../lib/sovereign/storage'
import { errorMessage, formatExpiryShort, formatUsdCents, formatUsdCompact, t, useMoney } from './format'
import { contractCopy, safely } from './model'
import { actionsFor, contractStatus, flowOf, isEarnPosition, positionAmount, positionTitle } from './rows'

const DAY = 86_400

/** Whole days to go, or hours on the last day. */
function timeLeft(seconds: number): string {
  if (seconds < DAY) return t('sovereign.hoursLeft', { hours: Math.max(1, Math.round(seconds / 3600)) })
  const days = Math.round(seconds / DAY)
  return days === 1 ? t('sovereign.dayLeft') : t('sovereign.daysLeft', { days })
}

/**
 * Track: one contract, its status in words, what it would do at today's price or what
 * it did, and the one thing to do when it needs the holder. Settling on the date needs
 * nothing from the holder.
 */
export default function Track({
  position: pos,
  sov,
  nowSec,
  onRemoved,
}: {
  position: WalletSovereignPosition
  sov: UseSovereignResult
  nowSec: number
  onRemoved: () => void
}) {
  const { btc } = useMoney()
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')

  const terms = useMemo(() => safely(() => termsOf(pos), null), [pos])
  const spot = sov.spotCents
  const status = contractStatus(pos, nowSec)
  const can = actionsFor(pos, nowSec)
  const earn = isEarnPosition(pos)
  const amount = btc(positionAmount(pos))
  const premium = BigInt(pos.premium)
  const sent = btc(BigInt(pos.sendSats))
  const received = pos.received ? BigInt(pos.received) : 0n
  const date = formatExpiryShort(pos.expiry)
  const strike = formatUsdCents(BigInt(pos.strike))
  const fix = pos.fixCents ? formatUsdCents(BigInt(pos.fixCents)) : ''
  const ended = isEnded(status)
  const copy = terms ? safely(() => contractCopy(flowOf(pos), terms, premium, btc(premium), spot, btc), null) : null

  // What it would do at today's price, while it runs.
  const today = () => {
    if (!spot || !terms) return t('sovereign.openNoPrice', { date })
    const price = formatUsdCents(spot)
    if (!earn) {
      const pays = safely(() => clientAt(terms, spot), 0n)
      return pays > 0n
        ? t('sovereign.openProtectPays', { price, amount: btc(pays) })
        : t('sovereign.openProtectNothing', { price, strike })
    }
    const end = safely(() => clientBitcoinAt(terms, premium, spot), null)
    const value = safely(() => valueAt(terms, premium, spot, pos.spotCents ? Number(pos.spotCents) : spot), null)
    if (end === null || value === null) return t('sovereign.openNoPrice', { date })
    const diff = formatUsdCompact(Math.abs(value.with - value.without))
    return value.with >= value.without
      ? t('sovereign.openEarnAhead', { price, amount: btc(end), diff })
      : t('sovereign.openEarnBehind', { price, amount: btc(end), diff })
  }

  const inFlight = pos.status === 'sending' && Boolean(pos.sendAttemptedAt) && !pos.walletTxid && !pos.fundingTxid
  const [word, detail] =
    status === 'waiting'
      ? [
          t('sovereign.waitingWord'),
          inFlight ? t('sovereign.inFlight') : t('sovereign.waitingDetail', { amount: sent }),
        ]
      : status === 'open'
        ? [t('sovereign.openWord', { left: timeLeft(pos.expiry - nowSec) }), today()]
        : status === 'settling'
          ? [t('contract.statusSettling'), t('sovereign.settlingDetail', { date })]
          : status === 'action'
            ? [
                t('contract.statusAction'),
                can.cancel
                  ? t('sovereign.actionCancel', { amount: sent })
                  : can.refundVoid
                    ? t('sovereign.actionVoid', { date })
                    : t('sovereign.actionReboard'),
              ]
            : status === 'settled'
              ? [
                  earn
                    ? t('sovereign.settledEarn', { amount: btc(received) })
                    : received > 0n
                      ? t('sovereign.settledPaid', { amount: btc(received) })
                      : t('sovereign.settledNothing'),
                  fix ? t('sovereign.endedAt', { price: fix }) : t('sovereign.settledOn', { date }),
                ]
              : [
                  received > 0n ? t('sovereign.returnedWord', { amount: btc(received) }) : t('contract.statusReturned'),
                  pos.status === 'refunded'
                    ? t('sovereign.returnedVoid', { date })
                    : pos.status === 'lapsed'
                      ? pos.sendAttemptedAt
                        ? t('sovereign.lapsedSent')
                        : t('sovereign.lapsedNothingSent')
                      : t('sovereign.returnedDetail'),
                ]

  const results: [string, string][] =
    status === 'settled'
      ? earn
        ? [
            [t('sovereign.youLocked'), amount],
            [t('sovereign.paidToYou'), btc(premium)],
            [t('sovereign.endedAtLabel'), fix || '—'],
            [t('sovereign.cameBack'), btc(received)],
          ]
        : [
            [t('sovereign.youPaid'), btc(premium)],
            [t('sovereign.endedAtLabel'), fix || '—'],
            [t('sovereign.paidToYou'), received > 0n ? btc(received) : t('sovereign.nothing')],
          ]
      : pos.status === 'lapsed' && !pos.sendAttemptedAt
        ? []
        : [
            [t('sovereign.youSent'), sent],
            [t('sovereign.cameBack'), received > 0n ? btc(received) : '—'],
          ]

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

  const actions = [
    can.cancel ? (
      <Button
        key='cancel'
        label={t('sovereign.takeBack', { amount: sent })}
        disabled={busy}
        testId='sovereign-action-cancel'
        onClick={() =>
          void run('cancel', async () => {
            await sov.cancelPosition(pos)
            setNotice(t('sovereign.tookBack'))
          })
        }
      />
    ) : null,
    // a refund also settles, should a fixing turn up after all
    can.refundVoid ? (
      <Button
        key='void'
        label={t('sovereign.takeBack', { amount: btc(earn ? BigInt(pos.collateral) : premium) })}
        disabled={busy}
        testId='sovereign-action-refund-void'
        onClick={() =>
          void run('refund', async () => {
            const res = await sov.refundVoidPosition(pos)
            if (res.result === 'settled') setNotice(t('sovereign.settledInsteadOfVoid'))
            else if (res.result === 'refunded') setNotice(t('sovereign.voidRefunded'))
            else if (res.result === 'mismatch') setError(t('sovereign.oracleMismatch'))
            else if (res.result === 'unavailable') setError(t('sovereign.oracleUnavailable'))
            else setNotice(t('sovereign.waitingFixing'))
          })
        }
      />
    ) : can.settle ? (
      <Button
        key='settle'
        label={t('sovereign.settleNow')}
        secondary
        disabled={busy}
        testId='sovereign-action-settle'
        onClick={() =>
          void run('settle', async () => {
            const { outcome } = await sov.settlePosition(pos)
            if (outcome.result === 'settled') setNotice(t('sovereign.settledNotice'))
            else if (outcome.result === 'waiting') setNotice(t('sovereign.waitingFixing'))
            else if (outcome.result === 'unfixed') setError(t('sovereign.unfixed'))
            else if (outcome.result === 'mismatch') setError(t('sovereign.oracleMismatch'))
            else setError(t('sovereign.oracleUnavailable'))
          })
        }
      />
    ) : null,
    can.reboard ? (
      <Button
        key='reboard'
        label={t('sovereign.reboard')}
        disabled={busy}
        testId='sovereign-action-reboard'
        onClick={() =>
          void run('reboard', async () => {
            const res = await sov.reboardPosition(pos)
            setNotice(res.result === 'reboarded' ? t('sovereign.reboarded') : t('sovereign.alreadyOffchain'))
          })
        }
      />
    ) : null,
    ended ? (
      <Button
        key='forget'
        label={t('contract.remove')}
        secondary
        disabled={busy}
        testId='sovereign-action-forget'
        onClick={() =>
          void run('forget', async () => {
            const res = await sov.forgetPosition(pos)
            if (res.removed) onRemoved()
            else setError(t('sovereign.cannotRemove'))
          })
        }
      />
    ) : null,
  ].filter(Boolean)

  return (
    <>
      <Content>
        <Padded>
          <ContractBody testId='sovereign-track'>
            <Summary
              icon={earn ? 'layers' : 'shield'}
              title={positionTitle(pos)}
              sub={t('sovereign.trackSub', { amount, date })}
            />
            <Status word={word} detail={detail} testId='sovereign-status' />
            {ended ? (
              results.length ? (
                <KeyValue rows={results} testId='sovereign-results' />
              ) : null
            ) : copy ? (
              <LoseLine recap={copy.recap} disclosure={copy.disclosure} testId='sovereign-lose' />
            ) : null}
          </ContractBody>
        </Padded>
      </Content>
      <ButtonsOnBottom>
        {error ? <Notice tone='stop'>{error}</Notice> : notice ? <Notice>{notice}</Notice> : null}
        {actions.length ? actions : <p className='cx-note text-center'>{t('contract.nothingToDo')}</p>}
      </ButtonsOnBottom>
    </>
  )
}
