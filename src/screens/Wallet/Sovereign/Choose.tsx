import { useContext, useMemo, useState } from 'react'
import Button from '../../../components/Button'
import ButtonsOnBottom from '../../../components/ButtonsOnBottom'
import Content from '../../../components/Content'
import {
  Choice,
  ContractBody,
  Hero,
  HeroInput,
  KeyValue,
  LoseLine,
  AddBitcoinFoot,
  Notice,
  OptionsSheet,
  Terms,
  type PickOption,
  type TermRow,
} from '../../../components/Contract'
import Padded from '../../../components/Padded'
import type { UseSovereignResult } from '../../../hooks/useSovereign'
import { hapticLight } from '../../../lib/haptics'
import { AMOUNTS, TENORS, type FlowPicks, type OptionFlow } from '../../../lib/sovereign/adapter'
import type { WalletSovereignPosition } from '../../../lib/sovereign/storage'
import { Unit } from '../../../lib/types'
import { WalletContext } from '../../../providers/wallet'
import FirmPrice from './FirmPrice'
import { formatExpiryShort, formatShare, formatUsdCents, t, useMoney } from './format'
import {
  choicesFor,
  contractCopy,
  estimate,
  isEarnFlow,
  safely,
  shortfall,
  type DealSnapshot,
  type Market,
  type StepKind,
} from './model'

const DAY = 86_400

/** The amount typed into the picker, read in the wallet's Bitcoin unit; null while it is not a number yet. */
function readAmount(text: string, unit: Unit): bigint | null {
  const clean = text.replace(/[,\s_]/g, '')
  if (!clean) return null
  if (unit === Unit.BTC) {
    if (!/^\d*\.?\d{0,8}$/.test(clean)) return null
    const n = Number(clean)
    return Number.isFinite(n) && n > 0 ? BigInt(Math.round(n * 1e8)) : null
  }
  if (!/^\d+$/.test(clean)) return null
  const n = BigInt(clean)
  return n > 0n ? n : null
}

function writeAmount(sats: bigint, unit: Unit): string {
  if (unit !== Unit.BTC) return sats.toString()
  return (Number(sats) / 1e8).toLocaleString('en-US', { useGrouping: false, maximumFractionDigits: 8 })
}

/**
 * Choose: what the contract pays or costs today, its terms as rows that open their
 * choices, how it ends at the two prices that matter and what can be lost, then the
 * firm price in a drawer over it. Nothing is sent before that drawer's last button.
 */
export default function Choose({
  sov,
  flow,
  picks,
  nowSec,
  onFlow,
  onPicks,
  onFunded,
}: {
  sov: UseSovereignResult
  flow: OptionFlow
  picks: FlowPicks
  nowSec: number
  onFlow: (flow: 'cap' | 'carry') => void
  onPicks: (next: FlowPicks) => void
  onFunded: (pos: WalletSovereignPosition) => void
}) {
  const { config, spotCents, surface, surfaceLoading, surfaceUnavailable, addressError } = sov
  const { availableBalance, balance, balanceBreakdown } = useContext(WalletContext)
  const { btc, money, unit } = useMoney()
  const unitLabel = unit === Unit.BTC ? 'BTC' : 'sats'
  const [picking, setPicking] = useState<StepKind | null>(null)
  const [typed, setTyped] = useState('')
  const [snapshot, setSnapshot] = useState<DealSnapshot | null>(null)

  const earn = isEarnFlow(flow)
  // a minute is fine enough for prices quoted per day
  const minute = nowSec - (nowSec % 60)
  const market: Market = useMemo(() => ({ spotCents, surface, now: minute }), [minute, spotCents, surface])
  const est = useMemo(() => estimate(flow, picks, market), [flow, market, picks])
  const { terms, premium } = est
  const priced = spotCents !== null

  const min = config.profile.collateralMin
  const max = config.profile.collateralMax
  const rangeError =
    picks.amount < min
      ? t('sovereign.amountBelowMin', { min: btc(min) })
      : picks.amount > max
        ? t('sovereign.amountAboveMax', { max: btc(max) })
        : ''
  // the Bitcoin Earn locks, or what Protect costs
  const needed = earn ? picks.amount : (premium ?? 0n)
  const short = shortfall(t, needed, balance, availableBalance, balanceBreakdown, btc)
  const stop =
    config.configWarning === 'backup_key_conflict'
      ? t('sovereign.backupKeyConflict')
      : rangeError || short || addressError || ''
  const canQuote = config.rfqReady && priced && !stop
  // nothing pending would cover it either: the only way on is to add Bitcoin
  const needsBitcoin = Boolean(short) && stop === short && needed > BigInt(Math.max(0, balance))

  // the price a term turns on, and how far it sits from today's
  const days = (expiry: number) => t('sovereign.daysCount', { days: Math.max(1, Math.round((expiry - minute) / DAY)) })
  const usd = (cents: number) => (priced ? formatUsdCents(cents) : '—')
  const nearSub = (pct: number) =>
    flow === 'cap'
      ? t('sovereign.aboveToday', { pct })
      : pct === 0
        ? t('sovereign.todaysPrice')
        : t('sovereign.belowToday', { pct })
  const farSub = (pct: number) => (pct >= 50 ? t('sovereign.halfStart') : t('sovereign.belowStart', { pct }))
  const labels: Record<StepKind, string> = {
    amount: earn ? t('sovereign.termLock') : t('sovereign.termProtect'),
    date: t('sovereign.termUntil'),
    near:
      flow === 'cap'
        ? t('sovereign.termCap')
        : flow === 'carry'
          ? t('sovereign.termLossesStart')
          : t('sovereign.termPaysFrom'),
    far: flow === 'carry' ? t('sovereign.termLossesStop') : t('sovereign.termPaysDownTo'),
  }

  const open = (step: StepKind) => {
    if (step === 'amount') setTyped(writeAmount(picks.amount, unit))
    setPicking(step)
  }
  const rows: TermRow[] = [
    { label: labels.amount, value: btc(picks.amount), onClick: () => open('amount'), testId: 'sovereign-term-amount' },
    {
      label: labels.date,
      value: formatExpiryShort(terms.expiry),
      sub: days(terms.expiry),
      onClick: () => open('date'),
      testId: 'sovereign-term-date',
    },
    {
      label: labels.near,
      value: usd(terms.strike),
      sub: nearSub(picks.near),
      onClick: () => open('near'),
      testId: 'sovereign-term-near',
    },
    ...(flow === 'cap'
      ? []
      : [
          {
            label: labels.far,
            value: usd(terms.floor),
            sub: farSub(picks.far),
            onClick: () => open('far'),
            testId: 'sovereign-term-far',
          },
        ]),
  ]

  const copy = priced
    ? safely(
        () =>
          contractCopy(
            flow,
            terms,
            premium ?? 0n,
            premium !== null ? money(premium) : earn ? t('sovereign.thePayment') : t('sovereign.thePrice'),
            spotCents,
            btc,
          ),
        null,
      )
    : null

  // Each choice of the open term, with what it would pay or cost.
  const about = (next: FlowPicks) => {
    const p = estimate(flow, next, market).premium
    return p !== null ? t('sovereign.about', { amount: money(p) }) : ''
  }
  let options: PickOption<string>[] = []
  let value = ''
  let pick: (id: string) => void = () => undefined
  if (picking === 'amount') {
    const maxEarn = BigInt(Math.max(0, Math.min(Number(max), availableBalance)))
    const amounts = AMOUNTS.filter((a) => a >= min && a <= max)
    options = amounts.map((a) => ({ id: a.toString(), title: btc(a), right: about({ ...picks, amount: a }) }))
    if (earn && maxEarn >= min) {
      options.push({
        id: 'max',
        title: t('sovereign.max'),
        sub: btc(maxEarn),
        right: about({ ...picks, amount: maxEarn }),
      })
    }
    value = picks.amount === maxEarn && earn ? 'max' : picks.amount.toString()
    pick = (id) => onPicks({ ...picks, amount: id === 'max' ? maxEarn : BigInt(id) })
  } else if (picking === 'date') {
    options = TENORS.map((d) => {
      const next = { ...picks, days: d }
      const expiry = estimate(flow, next, market).terms.expiry
      return { id: String(d), title: formatExpiryShort(expiry), sub: days(expiry), right: about(next) }
    })
    value = String(picks.days)
    pick = (id) => onPicks({ ...picks, days: Number(id) })
  } else if (picking) {
    const level = picking
    options = choicesFor(flow, level).map((pct) => {
      const next = level === 'near' ? { ...picks, near: pct } : { ...picks, far: pct }
      const at = estimate(flow, next, market).terms
      return {
        id: String(pct),
        title: usd(level === 'near' ? at.strike : at.floor),
        sub: level === 'near' ? nearSub(pct) : farSub(pct),
        right: about(next),
      }
    })
    value = String(level === 'near' ? picks.near : picks.far)
    pick = (id) => onPicks(level === 'near' ? { ...picks, near: Number(id) } : { ...picks, far: Number(id) })
  }

  return (
    <>
      <Content>
        <Padded>
          <ContractBody testId='sovereign-screen'>
            {surfaceLoading ? (
              <>
                <div className='cx-skeleton' aria-hidden='true' />
                <p className='cx-note' role='status'>
                  {t('sovereign.readingPrices')}
                </p>
              </>
            ) : premium !== null ? (
              <Hero
                number={money(premium)}
                what={
                  earn ? t('sovereign.heroEarn') : t('sovereign.heroProtect', { strike: formatUsdCents(terms.strike) })
                }
                note={earn ? t('sovereign.noteEarn', { pct: formatShare(est.share ?? 0) }) : t('sovereign.noteProtect')}
                testId='sovereign-estimate'
              />
            ) : (
              <Notice testId='sovereign-estimate-unavailable'>
                {surfaceUnavailable
                  ? priced
                    ? t('sovereign.estimateUnavailable')
                    : t('sovereign.spotUnavailable')
                  : t('sovereign.refusalUnquotable')}
              </Notice>
            )}
            {earn ? (
              <Choice
                label={t('sovereign.chooseSide')}
                value={flow as 'cap' | 'carry'}
                onChange={onFlow}
                options={[
                  { id: 'cap', label: t('sovereign.capTitle') },
                  { id: 'carry', label: t('sovereign.carryTitle') },
                ]}
                testIdPrefix='sovereign-pick'
              />
            ) : null}
            <Terms rows={rows} />
            {copy ? (
              <>
                <KeyValue rows={copy.ends} testId='sovereign-ends' />
                <LoseLine recap={copy.recap} disclosure={copy.disclosure} testId='sovereign-lose' />
              </>
            ) : null}
          </ContractBody>
        </Padded>
      </Content>
      <ButtonsOnBottom>
        {needsBitcoin ? (
          <AddBitcoinFoot reason={stop} testId='sovereign-stop' />
        ) : stop ? (
          <Notice tone='stop' testId='sovereign-stop'>
            {stop}
          </Notice>
        ) : !config.rfqReady ? (
          <Notice testId='sovereign-preview-notice'>{t('sovereign.previewDealNote')}</Notice>
        ) : null}
        {needsBitcoin ? null : (
          <Button
            label={t('contract.getFirmPrice')}
            disabled={!canQuote}
            onClick={() => {
              hapticLight()
              setSnapshot({ flow, terms, indicative: premium, spotCents, surfaceUnavailable })
            }}
            testId='sovereign-get-firm-price'
          />
        )}
      </ButtonsOnBottom>

      <OptionsSheet
        isOpen={picking !== null}
        onClose={() => setPicking(null)}
        title={picking ? labels[picking] : ''}
        options={options}
        value={value}
        onChange={pick}
        note={
          picking !== 'amount'
            ? undefined
            : earn
              ? t('sovereign.amountNoteEarn', { available: btc(availableBalance), min: btc(min), max: btc(max) })
              : t('sovereign.amountNoteProtect', { min: btc(min), max: btc(max) })
        }
        testIdPrefix='sovereign-option'
      >
        {picking === 'amount' ? (
          <HeroInput
            label={t('sovereign.amountInputLabel', { unit: unitLabel })}
            value={typed}
            onChange={(text) => {
              setTyped(text)
              const sats = readAmount(text, unit)
              if (sats !== null) onPicks({ ...picks, amount: sats })
            }}
            what={unitLabel}
            note={rangeError || short || undefined}
            testId='sovereign-amount-input'
          />
        ) : null}
      </OptionsSheet>

      {snapshot ? (
        <FirmPrice
          snapshot={snapshot}
          requestQuotes={sov.requestQuotes}
          fundQuote={sov.fundQuote}
          onClose={() => setSnapshot(null)}
          onFunded={(pos) => {
            setSnapshot(null)
            onFunded(pos)
          }}
        />
      ) : null}
    </>
  )
}
