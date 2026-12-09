import { useState } from 'react'
import Button from '../../../components/Button'
import ButtonsOnBottom from '../../../components/ButtonsOnBottom'
import Content from '../../../components/Content'
import Padded from '../../../components/Padded'
import { ContractBody, KeyValue, LoseLine, Notice, Status, Summary, isEnded } from '../../../components/Contract'
import { hapticLight, hapticSuccess } from '../../../lib/haptics'
import { VAULT_EXPIRY_LAG } from '../../../lib/predict/constants'
import { formatCountdown, usdFromCents } from '../../../lib/predict/pricing'
import type { PredictPosition } from '../../../lib/predict/storage'
import { formatClockTime, formatGap, formatSats, pastVoid, predictStatus, predictTerms, t } from './rows'

type Settle = (pos: PredictPosition) => Promise<{ position: PredictPosition; result: string }>

interface TrackProps {
  position: PredictPosition
  priceCents: number | null
  nowSec: number
  onCancel: (pos: PredictPosition) => Promise<PredictPosition>
  onSettle: Settle
  onRefundVoid: Settle
}

/** Status word and detail for a position, in the holder's own numbers. */
function describe(pos: PredictPosition, priceCents: number | null, nowSec: number): [string, string] {
  const stake = formatSats(pos.stakeSats)
  const payout = formatSats(pos.payoutSats)
  const line = usdFromCents(BigInt(pos.strikeCents))
  switch (predictStatus(pos, nowSec)) {
    case 'waiting':
      return [t('predict.waitingDesk'), t('predict.waitingDetail', { stake })]
    case 'open': {
      const word = t('predict.openWord', { time: formatCountdown(pos.expiry - nowSec) })
      if (priceCents == null) return [word, t('predict.openNoPrice', { payout })]
      const strike = Number(pos.strikeCents)
      const winning = pos.kind === 2 ? priceCents > strike : priceCents < strike
      const where = t(priceCents >= strike ? 'predict.openAbove' : 'predict.openBelow', {
        price: usdFromCents(priceCents),
        gap: formatGap(priceCents - strike),
      })
      return [word, `${where} ${winning ? t('predict.closePays', { payout }) : t('predict.closeLoses', { stake })}`]
    }
    case 'settling':
      return [t('predict.settling'), t('predict.settlingDetail', { time: formatClockTime(pos.expiry) })]
    case 'settled': {
      const got = BigInt(pos.userPayoutSats ?? '0')
      const closed = pos.settleCents
        ? t('predict.closedDetail', { price: usdFromCents(BigInt(pos.settleCents)), line })
        : t('predict.closedUnknown')
      return [got > 0n ? t('predict.wonWord', { payout: formatSats(got) }) : t('predict.lostWord', { stake }), closed]
    }
    case 'returned':
      return pos.phase === 'refunded'
        ? [t('predict.returnedWord', { stake }), t('predict.returnedDetail')]
        : [t('predict.unfundedWord'), t('predict.unfundedDetail')]
    case 'action':
      return [t('contract.statusAction'), pastVoid(pos, nowSec) ? t('predict.actionVoid') : t('predict.actionExpired')]
  }
}

function results(pos: PredictPosition): [string, string][] {
  if (pos.phase !== 'settled') {
    const back = pos.phase === 'refunded' ? formatSats(pos.stakeSats) : t('predict.nothing')
    return [
      [t('predict.youStaked'), formatSats(pos.stakeSats)],
      [t('predict.cameBack'), back],
    ]
  }
  const got = BigInt(pos.userPayoutSats ?? '0')
  return [
    [t('predict.youStaked'), formatSats(pos.stakeSats)],
    [t('predict.priceToBeat'), usdFromCents(BigInt(pos.strikeCents))],
    ...(pos.settleCents
      ? [[t('predict.closedAtLabel'), usdFromCents(BigInt(pos.settleCents))] as [string, string]]
      : []),
    [t('predict.youGot'), got > 0n ? formatSats(got) : t('predict.nothing')],
  ]
}

/** One position: what it is, its status, and the one thing to do when the holder must act. */
export default function Track({ position, priceCents, nowSec, onCancel, onSettle, onRefundVoid }: TrackProps) {
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')

  const status = predictStatus(position, nowSec)
  const terms = predictTerms(position.kind, BigInt(position.strikeCents), position.expiry, position.stakeSats)
  const [word, detail] = describe(position, priceCents, nowSec)
  const sub = t(position.mode === 'demo' ? 'predict.summarySubDemo' : 'predict.summarySub', terms.vars)

  const run = async (fn: () => Promise<string>) => {
    hapticLight()
    setBusy(true)
    setError('')
    setNotice('')
    try {
      setNotice(await fn())
      hapticSuccess()
    } catch (err) {
      setError(err instanceof Error ? err.message : t('predict.actionFailed'))
    } finally {
      setBusy(false)
    }
  }

  const takeBack = () =>
    void run(async () => {
      if (position.phase === 'expired') {
        await onCancel(position)
        return ''
      }
      const res = await onRefundVoid(position)
      return res.result === 'settled' || res.result === 'refunded' ? '' : t('predict.voidRefundNotReady')
    })

  const settle = () =>
    void run(async () => {
      const res = await onSettle(position)
      if (res.result === 'settled') return ''
      return res.result === 'unfixed' ? t('predict.settleUnfixed') : t('predict.settleNotReady')
    })

  const body = (
    <ContractBody testId='predict-track'>
      <Summary
        icon={position.kind === 2 ? 'trendUp' : 'trendDown'}
        title={t(position.kind === 2 ? 'predict.callHigherShort' : 'predict.callLowerShort', terms.vars)}
        sub={sub}
      />
      <Status word={word} detail={detail} testId='predict-track-status' />
      {isEnded(status) ? (
        <KeyValue rows={results(position)} testId='predict-track-results' />
      ) : (
        <LoseLine recap={terms.recap} disclosure={terms.disclosure} />
      )}
      {error ? <Notice tone='stop'>{error}</Notice> : notice ? <Notice>{notice}</Notice> : null}
    </ContractBody>
  )

  const canSettle = status === 'settling' && nowSec >= position.expiry + Number(VAULT_EXPIRY_LAG)
  const foot =
    status === 'action' ? (
      <>
        <Button
          label={t('predict.takeBack', { stake: terms.vars.stake })}
          loading={busy}
          disabled={busy}
          onClick={takeBack}
          testId='predict-take-back'
        />
        {position.phase === 'filled' ? (
          <Button label={t('predict.settleNow')} secondary disabled={busy} onClick={settle} testId='predict-settle' />
        ) : null}
      </>
    ) : canSettle ? (
      <Button
        label={t('predict.settleNow')}
        secondary
        loading={busy}
        disabled={busy}
        onClick={settle}
        testId='predict-settle'
      />
    ) : isEnded(status) ? null : (
      <p className='cx-note'>{t('contract.nothingToDo')}</p>
    )

  return (
    <>
      <Content>
        <Padded>{body}</Padded>
      </Content>
      {foot ? <ButtonsOnBottom>{foot}</ButtonsOnBottom> : null}
    </>
  )
}
