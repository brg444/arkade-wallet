import { useState, type ReactNode } from 'react'
import Button from '../../../../components/Button'
import ButtonsOnBottom from '../../../../components/ButtonsOnBottom'
import Content from '../../../../components/Content'
import { ContractBody, KeyValue, Notice, Status } from '../../../../components/Contract'
import Padded from '../../../../components/Padded'
import Glyph from '../../../../icons/Glyph'
import { hapticLight } from '../../../../lib/haptics'
import type { NclPositionRecord } from '../../../../lib/borrow/types'
import type { useNcl } from './useNcl'
import { copy } from './copy'
import {
  bitcoin,
  countdownClock,
  dayLong,
  dayShort,
  dollars,
  fill,
  impliedClose,
  loanDays,
  loanStatus,
  loanTerms,
  percent,
  simpleApr,
} from './model'
import Repay, { type RepayMode } from './Repay'
import { SafeSheet } from './Sheets'
import './Borrow.css'

type Ncl = ReturnType<typeof useNcl>

/** One loan: what is owed and when while it runs, then how it ended and what came back. */
export default function Loan({
  pos,
  ncl,
  now,
  onBorrowAgain,
}: {
  pos: NclPositionRecord
  ncl: Ncl
  now: number
  onBorrowAgain: () => void
}) {
  const [repayOpen, setRepayOpen] = useState(false)
  const [repayMode, setRepayMode] = useState<RepayMode>('usd_repay')
  const [safeOpen, setSafeOpen] = useState(false)

  const status = loanStatus(pos, now)
  const activeOnSeries = ncl.positions.filter(
    (p) => p.seriesId === pos.seriesId && (p.status === 'open' || p.status === 'exiting'),
  ).length
  const terms = loanTerms(pos, activeOnSeries <= 1 ? ncl.longBalances.get(pos.seriesId) : undefined)
  const days = loanDays(pos)
  const day = Math.min(days, Math.max(1, Math.ceil((now - pos.createdAt) / 86_400)))
  const spotCents = ncl.walletSpotCents
  const lockedUsd = spotCents > 0 ? dollars(Math.round((Number(terms.lockedSats) / 1e8) * spotCents)) : ''
  const entry = ncl.entries.find((e) => e.series.seriesId === pos.seriesId)
  // Never gate early USD repayment on the active open catalog (catalog may be loading or opens paused).
  const usdReady = Boolean(entry?.usdAssetId || pos.payoutRail === 'usd' || pos.payoutAssetId || ncl.pinnedUsdAssetId)
  const emergencyDays = Math.max(1, Math.round((pos.emergencyDelay || 30 * 86_400) / 86_400))
  const capPrice = terms.capCents !== null ? dollars(terms.strike2Cents, false) : null

  const openRepay = (mode: RepayMode) => {
    hapticLight()
    setRepayMode(mode)
    setRepayOpen(true)
  }

  const safeLink = (
    <button
      type='button'
      className='predict-field borrow-link'
      aria-haspopup='dialog'
      data-testid='borrow-loan-safe'
      onClick={() => {
        hapticLight()
        setSafeOpen(true)
      }}
    >
      <span>{copy.howSafe}</span>
      <Glyph name='chevronRight' size={18} strokeWidth={2} />
    </button>
  )

  const canCancelOpen =
    (pos.status === 'funding_attempted' || (pos.status === 'recovery_needed' && pos.recoveryKind === 'open')) &&
    !pos.fillTxid &&
    now >= pos.deadline
  const canCancelExit =
    (pos.status === 'exiting' || (pos.status === 'recovery_needed' && pos.recoveryKind === 'exit')) &&
    Boolean(pos.exitIntentPkScriptHex) &&
    now >= pos.exitDeadline

  // While it runs: the repayment leads, then the term and every number of the loan.
  if (status === 'open') {
    const rows: [string, string][] = [
      [copy.bitcoinLocked, lockedUsd ? `${bitcoin(terms.lockedSats)} · ${lockedUsd}` : bitcoin(terms.lockedSats)],
      [copy.youBorrowed, dollars(terms.loanCents)],
      [copy.apr, percent(simpleApr(terms.loanCents, terms.repayCents, days))],
      [copy.gains, capPrice ? fill(copy.cappedAt, { price: capPrice }) : copy.keepAllValue],
      [copy.liquidation, copy.never],
      [copy.onDueDate, copy.repaidFromBitcoin],
    ]
    return (
      <>
        <Content>
          <Padded>
            <ContractBody testId={`borrow-loan-${pos.id}`}>
              <div className='borrow-hero'>
                <p className='borrow-hero__number cx-num' aria-label={copy.youRepay} data-testid='borrow-loan-repay'>
                  {dollars(terms.repayCents)}
                </p>
                <p className='borrow-hero__what'>
                  {fill(copy.toRepayBy, { date: dayLong(pos.expiry) })}
                  <span className='cx-tag cx-tag--open'>{copy.active}</span>
                </p>
              </div>
              <div className='borrow-term'>
                <div
                  className='cx-meter'
                  role='progressbar'
                  aria-label={copy.loanTerm}
                  aria-valuemin={0}
                  aria-valuemax={days}
                  aria-valuenow={day}
                >
                  <i style={{ width: `${Math.round((day / days) * 100)}%` }} />
                </div>
                <span className='cx-note'>{fill(copy.dayOf, { day, days })}</span>
              </div>
              <div className='predict-rows'>
                <KeyValue rows={rows} testId='borrow-loan-terms' />
                {safeLink}
              </div>
              {ncl.actionError && !repayOpen ? <Notice tone='stop'>{ncl.actionError}</Notice> : null}
            </ContractBody>
          </Padded>
        </Content>
        <ButtonsOnBottom>
          {usdReady ? (
            <>
              <Button label={copy.repayNow} onClick={() => openRepay('usd_repay')} testId='borrow-repay-now' />
              <Button
                label={copy.repayWithBitcoin}
                secondary
                onClick={() => openRepay('cashless')}
                testId='borrow-repay-bitcoin'
              />
            </>
          ) : (
            <Button label={copy.repayWithBitcoin} onClick={() => openRepay('cashless')} testId='borrow-repay-bitcoin' />
          )}
        </ButtonsOnBottom>
        <Repay
          pos={pos}
          ncl={ncl}
          now={now}
          mode={repayMode}
          onMode={setRepayMode}
          usdReady={usdReady}
          isOpen={repayOpen}
          onClose={() => {
            if (!ncl.busy) {
              setRepayOpen(false)
              ncl.clearExitQuote()
              ncl.clearError()
            }
          }}
        />
        <SafeSheet isOpen={safeOpen} onClose={() => setSafeOpen(false)} emergencyDays={emergencyDays} />
      </>
    )
  }

  // Every other state: one status line, what happened in numbers, and the one thing to do.
  let word = ''
  let detail = ''
  let rows: [string, string][] = []
  let foot: ReactNode = null

  if (status === 'settling') {
    word = copy.maturedWord
    detail = fill(copy.maturedDetail, { date: dayLong(pos.expiry) })
    rows = [
      [copy.bitcoinLocked, bitcoin(terms.lockedSats, true)],
      [copy.youRepay, dollars(terms.repayCents)],
      ...(capPrice ? ([[copy.gains, fill(copy.cappedAt, { price: capPrice })]] as [string, string][]) : []),
    ]
    foot = (
      <Button
        label={copy.collect}
        loading={ncl.busy}
        disabled={ncl.busy}
        onClick={() => void ncl.redeemAtMaturity(pos)}
        testId='borrow-collect'
      />
    )
  } else if (pos.status === 'redeemed') {
    const paid = BigInt(pos.redeemPayoutSats ?? '0')
    const close = impliedClose(terms, paid, pos.redeemSettlementCents ? BigInt(pos.redeemSettlementCents) : undefined)
    const date = dayShort(pos.expiry)
    if (paid <= BigInt(0)) {
      word = copy.repaidNone
      detail = fill(copy.repaidNothing, {
        strike: dollars(terms.strike1Cents, false),
        date,
        loan: dollars(terms.loanCents, false),
      })
      rows = [
        [copy.youBorrowed, dollars(terms.loanCents)],
        [copy.repaidFromBitcoin, bitcoin(terms.lockedSats, true)],
      ]
    } else if (close?.aboveCap && terms.capCents !== null) {
      const backCents = terms.capCents - terms.repayCents
      word = fill(copy.repaidWord, { btc: bitcoin(paid) })
      detail = fill(copy.repaidAbove, {
        close: dollars(Math.round(close.closeCents), false),
        date,
        cap: capPrice!,
        total: dollars(terms.capCents),
        repay: dollars(terms.repayCents),
        back: dollars(backCents),
      })
      const worth = Math.round((Number(terms.lockedSats) / 1e8) * close.closeCents)
      rows = [
        [copy.lockedWorth, dollars(worth)],
        [copy.countedToCap, dollars(terms.capCents)],
        [copy.repaidFromBitcoin, dollars(terms.repayCents)],
        [copy.aboveToDesk, dollars(Math.max(0, worth - Number(terms.capCents)))],
        [copy.cameBack, `${bitcoin(paid)} · ${dollars(backCents)}`],
      ]
    } else {
      word = fill(copy.repaidWord, { btc: bitcoin(paid) })
      detail = fill(copy.repaidBelow, {
        close: close ? dollars(Math.round(close.closeCents), false) : '—',
        date,
        capNote: capPrice ? fill(copy.repaidBelowCap, { cap: capPrice }) : '',
        repay: dollars(terms.repayCents),
      })
      rows = [
        [copy.youBorrowed, dollars(terms.loanCents)],
        [copy.repaidFromBitcoin, `${bitcoin(terms.lockedSats - paid)} · ${dollars(terms.repayCents)}`],
        [copy.cameBack, bitcoin(paid)],
        ...(close ? ([[copy.closingPrice, dollars(Math.round(close.closeCents), false)]] as [string, string][]) : []),
      ]
    }
    foot = <Button label={copy.borrowAgain} secondary onClick={onBorrowAgain} testId='borrow-again' />
  } else if (pos.status === 'exited') {
    const back = pos.exitMode === 'usd_repay' ? terms.lockedSats : BigInt(pos.exitMinBtcOutSats ?? pos.btcNotionalSats)
    word = fill(pos.exitMode === 'usd_repay' ? copy.repaidEarlyWord : copy.repaidBitcoinWord, { btc: bitcoin(back) })
    detail = pos.exitMode === 'usd_repay' ? copy.repaidEarlyDetail : copy.repaidBitcoinDetail
    rows = [
      [copy.youBorrowed, dollars(terms.loanCents)],
      [copy.bitcoinLocked, bitcoin(terms.lockedSats, true)],
      [copy.cameBack, bitcoin(back, true)],
    ]
    foot = <Button label={copy.borrowAgain} secondary onClick={onBorrowAgain} testId='borrow-again' />
  } else if (status === 'returned') {
    word = copy.returnedWord
    detail = copy.returnedDetail
    foot = <Button label={copy.borrowAgain} secondary onClick={onBorrowAgain} testId='borrow-again' />
  } else if (status === 'waiting') {
    word = pos.status === 'exiting' ? copy.waitingRepayWord : copy.waitingOpenWord
    detail = pos.status === 'exiting' ? copy.waitingRepayDetail : copy.waitingOpenDetail
  } else {
    word = copy.actionWord
    const isExitAction = pos.status === 'exiting' || (pos.status === 'recovery_needed' && pos.recoveryKind === 'exit')
    const pendingDeadline = isExitAction ? pos.exitDeadline : pos.deadline
    const secsUntilCancel = Math.max(0, pendingDeadline - now)
    detail = canCancelExit
      ? copy.actionRepayDetail
      : canCancelOpen
        ? copy.actionOpenDetail
        : secsUntilCancel > 0
          ? fill(isExitAction ? copy.actionRepayWait : copy.actionOpenWait, { clock: countdownClock(secsUntilCancel) })
          : copy.actionOther
    foot = canCancelExit ? (
      <Button
        label={copy.restoreLoan}
        loading={ncl.busy}
        disabled={ncl.busy}
        onClick={() => void ncl.cancelExpiredIntent(pos, 'exit')}
        testId='borrow-restore'
      />
    ) : canCancelOpen ? (
      <Button
        label={copy.getBitcoinBack}
        loading={ncl.busy}
        disabled={ncl.busy}
        onClick={() => void ncl.cancelExpiredIntent(pos, 'open')}
        testId='borrow-refund'
      />
    ) : (
      <Button
        label={ncl.busy ? copy.checkingStatus : copy.checkStatus}
        loading={ncl.busy}
        disabled={ncl.busy}
        onClick={() => void ncl.checkLoanStatus(pos)}
        testId='borrow-check-status'
      />
    )
  }

  return (
    <>
      <Content>
        <Padded>
          <ContractBody testId={`borrow-loan-${pos.id}`}>
            <Status word={word} detail={detail} testId='borrow-loan-status' />
            {rows.length ? <KeyValue rows={rows} testId='borrow-loan-result' /> : null}
            {pos.error && status === 'action' ? <Notice tone='stop'>{pos.error}</Notice> : null}
            {ncl.actionError ? <Notice tone='stop'>{ncl.actionError}</Notice> : null}
          </ContractBody>
        </Padded>
      </Content>
      {foot ? <ButtonsOnBottom>{foot}</ButtonsOnBottom> : null}
    </>
  )
}
