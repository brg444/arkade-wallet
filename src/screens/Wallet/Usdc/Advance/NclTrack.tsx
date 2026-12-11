import Button from '../../../../components/Button'
import ButtonsOnBottom from '../../../../components/ButtonsOnBottom'
import Content from '../../../../components/Content'
import { ContractBody, KeyValue, Notice, Status } from '../../../../components/Contract'
import Padded from '../../../../components/Padded'
import { nclCapCents, nclRepaymentCents, type NclPositionRecord } from '../../../../lib/usdc/ncl'
import { btc, day, usd } from './rows'
import type { useNcl } from './useNcl'

export const nclContractStatus = (pos: NclPositionRecord, nowSec: number) => {
  switch (pos.status) {
    case 'open':
      return nowSec < pos.expiry ? ('open' as const) : ('settling' as const)
    case 'exited':
    case 'redeemed':
      return 'settled' as const
    case 'cancelled':
      return 'returned' as const
    case 'recovery_needed':
      return 'action' as const
    case 'funding_attempted':
      return pos.error || nowSec >= pos.deadline ? ('action' as const) : ('waiting' as const)
    case 'exiting':
      return pos.error || (pos.exitDeadline && nowSec >= pos.exitDeadline) ? ('action' as const) : ('waiting' as const)
    case 'cancelling':
      return 'waiting' as const
  }
}

export default function NclTrack({
  pos,
  ncl,
  now,
}: {
  pos: NclPositionRecord
  ncl: ReturnType<typeof useNcl>
  now: number
}) {
  const status = nclContractStatus(pos, now)
  const liveLongSats = ncl.longBalances.get(pos.seriesId) ?? BigInt(pos.btcNotionalSats)
  const repaymentCents = nclRepaymentCents(liveLongSats, BigInt(pos.strike1Cents))
  const capCents = nclCapCents(liveLongSats, BigInt(pos.strike2Cents))
  const matured = now >= pos.expiry + 60
  const hasUsdRepay = Boolean(ncl.entries.find((e) => e.series.seriesId === pos.seriesId)?.usdAssetId)
  const activeExitQuote = ncl.exitQuote && ncl.exitQuote.seriesId === pos.seriesId ? ncl.exitQuote : null

  const [word, detail] =
    status === 'open'
      ? [
          `Holding ${btc(liveLongSats, true)} Long`,
          `Fungible NCL tokens on ${pos.symbol}. Exit early anytime against competing market makers or redeem at ${day(pos.expiry)}.`,
        ]
      : status === 'settling'
        ? [
            'Ready to redeem',
            `Maturity ${day(pos.expiry)} reached. Redeem permissionlessly with the 2-of-3 oracle quorum.`,
          ]
        : status === 'settled'
          ? [
              pos.status === 'redeemed' ? 'Redeemed at maturity' : 'Exited early',
              pos.redeemPayoutSats ? `Received ${btc(pos.redeemPayoutSats, true)}.` : 'Loan closed and settled.',
            ]
          : status === 'returned'
            ? ['Returned', 'Locked Bitcoin was refunded from the expired open intent.']
            : status === 'waiting'
              ? ['Waiting for fill', 'Monitoring market maker atomic fill on Arkade.']
              : [
                  'Action needed',
                  pos.error ?? 'Intent expired before fill; cancel permissionlessly to reclaim your funds.',
                ]

  const terms: [string, string][] = [
    ['Series', pos.symbol],
    ['Long tokens', btc(liveLongSats, true)],
    ['Loan received', usd(Number(pos.loanAmountCents) / 100, true)],
    ['Repayment amount', usd(Number(repaymentCents) / 100, true)],
    ['Upside cap', capCents ? usd(Number(capCents) / 100, true) : 'No cap'],
    ['Maturity', day(pos.expiry)],
    ['Market maker', pos.mmId],
  ]

  const canCancelOpen =
    (pos.status === 'funding_attempted' || pos.status === 'recovery_needed') && !pos.fillTxid && now >= pos.deadline
  const canCancelExit =
    (pos.status === 'exiting' || pos.status === 'recovery_needed') &&
    Boolean(pos.exitIntentPkScriptHex) &&
    !pos.exitTxid &&
    now >= (pos.exitDeadline ?? 0)

  return (
    <>
      <Content>
        <Padded>
          <ContractBody>
            <Status word={word} detail={detail} />
            <KeyValue rows={terms} />
            {activeExitQuote ? (
              <Notice tone='act'>
                {activeExitQuote.mode === 'cashless'
                  ? `Best cashless exit (${activeExitQuote.mmId}): receive ${btc(activeExitQuote.netBtcOutSats, true)} pure BTC for ${btc(activeExitQuote.btcNotionalSats, true)} Long.`
                  : `Best USD repayment (${activeExitQuote.mmId}): pay ${usd(Number(activeExitQuote.repayUsdCents ?? BigInt(0)) / 100, true)} + Long tokens to unlock ${btc(activeExitQuote.btcNotionalSats, true)} BTC.`}
              </Notice>
            ) : null}
            {ncl.actionError ? <Notice tone='stop'>{ncl.actionError}</Notice> : null}
          </ContractBody>
        </Padded>
      </Content>

      <ButtonsOnBottom>
        {activeExitQuote ? (
          <>
            <Button
              label='Confirm early exit'
              loading={ncl.busy}
              disabled={ncl.busy}
              onClick={() => void ncl.confirmEarlyExit(pos)}
            />
            <Button label='Cancel quote' secondary onClick={ncl.clearExitQuote} />
          </>
        ) : pos.status === 'open' && !matured ? (
          <>
            <Button
              label='Exit early (cashless BTC)'
              loading={ncl.exitQuotingId === pos.id}
              disabled={ncl.busy || ncl.exitQuotingId === pos.id}
              onClick={() => void ncl.requestEarlyExit(pos, 'cashless')}
            />
            {hasUsdRepay ? (
              <Button
                label='Repay in USD for full BTC'
                secondary
                loading={ncl.exitQuotingId === pos.id}
                disabled={ncl.busy || ncl.exitQuotingId === pos.id}
                onClick={() => void ncl.requestEarlyExit(pos, 'usd_repay')}
              />
            ) : null}
          </>
        ) : pos.status === 'open' && matured ? (
          <Button
            label='Redeem at maturity (2-of-3 oracle)'
            loading={ncl.busy}
            disabled={ncl.busy}
            onClick={() => void ncl.redeemAtMaturity(pos)}
          />
        ) : canCancelExit ? (
          <Button
            label='Reclaim tokens from expired exit'
            loading={ncl.busy}
            disabled={ncl.busy}
            onClick={() => void ncl.cancelExpiredIntent(pos, 'exit')}
          />
        ) : canCancelOpen ? (
          <Button
            label='Cancel and refund Bitcoin'
            loading={ncl.busy}
            disabled={ncl.busy}
            onClick={() => void ncl.cancelExpiredIntent(pos, 'open')}
          />
        ) : null}
      </ButtonsOnBottom>
    </>
  )
}
