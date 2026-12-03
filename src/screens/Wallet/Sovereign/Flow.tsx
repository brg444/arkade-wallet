import { useContext, useMemo, useState } from 'react'
import Button from '../../../components/Button'
import ButtonsOnBottom from '../../../components/ButtonsOnBottom'
import Content from '../../../components/Content'
import Header from '../../../components/Header'
import Keyboard, { type KeyboardInputMode } from '../../../components/Keyboard'
import Padded from '../../../components/Padded'
import Glyph from '../../../icons/Glyph'
import { prettyFiatAmount, toSatoshis } from '../../../lib/format'
import { hapticLight, hapticSubtle } from '../../../lib/haptics'
import {
  AMOUNTS,
  TENORS,
  expiryFor,
  protectCostRange,
  type FlowPicks,
  type OptionFlow,
  type SurfacePoint,
} from '../../../lib/sovereign/adapter'
import type { SovereignWalletConfig } from '../../../lib/sovereign/config'
import { Currencies } from '../../../lib/types'
import { ConfigContext } from '../../../providers/config'
import { FiatContext } from '../../../providers/fiat'
import { useOptionsTranslation } from './english'
import { WalletContext } from '../../../providers/wallet'
import { formatExpiryShort, formatMove, formatOptionBtc, formatPercent, formatShare, formatUsdCents } from './format'
import {
  FLOW_STEPS,
  choicesFor,
  earnShareRange,
  estimate,
  isEarnFlow,
  shortfall,
  templateParts,
  type DealSnapshot,
  type Market,
  type StepKind,
} from './model'

interface FlowProps {
  flow: OptionFlow
  step: number
  picks: FlowPicks
  config: SovereignWalletConfig
  spotCents: number | null
  surface: SurfacePoint[] | null
  surfaceUnavailable: boolean
  nowSec: number
  onBack: () => void
  onPicks: (next: FlowPicks) => void
  onStep: (step: number) => void
  onDeal: (snapshot: DealSnapshot) => void
}

/**
 * One question per screen: how much, until when, then the price or prices the
 * contract turns on. The deal so far reads as a sentence above the question, and
 * each value in it goes back to the question that set it.
 */
export default function Flow({
  flow,
  step,
  picks,
  config,
  spotCents,
  surface,
  surfaceUnavailable,
  nowSec,
  onBack,
  onPicks,
  onStep,
  onDeal,
}: FlowProps) {
  const { config: walletConfig } = useContext(ConfigContext)
  const { fromFiat, toFiat } = useContext(FiatContext)
  const { availableBalance, balance, balanceBreakdown } = useContext(WalletContext)
  const { language, t } = useOptionsTranslation()
  const [keyboardOpen, setKeyboardOpen] = useState(false)

  const steps = FLOW_STEPS[flow]
  const index = Math.min(step, steps.length - 1)
  const current: StepKind = steps[index] ?? 'amount'
  const last = index === steps.length - 1
  const earn = isEarnFlow(flow)
  const unit = walletConfig.unit
  const btc = (sats: bigint | number) => formatOptionBtc(sats, unit)
  const showFiat = walletConfig.currency !== Currencies.BTC && toFiat(100_000_000) > 0
  const fiat = (sats: bigint | number) =>
    prettyFiatAmount(toFiat(Number(sats)), walletConfig.currency, { maximumFractionDigits: 0 })
  // A payout or cost at a glance: in fiat when the wallet shows one, else in Bitcoin.
  const money = (sats: bigint | number) => (showFiat ? fiat(sats) : btc(sats))

  // A minute is fine enough for prices quoted per day.
  const minute = nowSec - (nowSec % 60)
  const market: Market = useMemo(() => ({ spotCents, surface, now: minute }), [minute, spotCents, surface])
  const est = useMemo(() => estimate(flow, picks, market), [flow, market, picks])

  const min = config.profile.collateralMin
  const max = config.profile.collateralMax
  const presets = useMemo(() => {
    const inRange = AMOUNTS.filter((a) => a >= min && a <= max)
    return inRange.length ? inRange : [min]
  }, [max, min])
  const maxEarn = BigInt(Math.max(0, Math.min(Number(max), availableBalance)))

  const fmtSats = (sats: number) => btc(sats)
  const spend = earn ? picks.amount : (est.premium ?? 0n)
  const short = shortfall(t, spend, balance, availableBalance, balanceBreakdown, fmtSats)
  const amountError =
    picks.amount < min
      ? t('sovereign.amountBelowMin', { min: btc(min) })
      : picks.amount > max
        ? t('sovereign.amountAboveMax', { max: btc(max) })
        : earn
          ? short
          : ''
  // Protect only spends its cost, known once the price steps are answered.
  const error = amountError || (!earn && current !== 'amount' ? short : '')

  const title =
    flow === 'cap'
      ? t('sovereign.capTitle')
      : flow === 'carry'
        ? t('sovereign.carryTitle')
        : t('sovereign.protectFlowTitle')

  const next = () => {
    hapticLight()
    if (!last) return onStep(index + 1)
    onDeal({
      flow,
      picks,
      terms: est.terms,
      indicative: est.premium !== null ? { premium: est.premium, vol: est.vol ?? 0 } : null,
      spotCents,
      surfaceUnavailable,
      createdAt: Math.floor(Date.now() / 1000),
    })
  }

  const saveAmount = (value: string, mode: KeyboardInputMode) => {
    const n = Number(value.replaceAll(',', ''))
    const sats = mode === 'fiat' ? fromFiat(n) : mode === 'btc' ? toSatoshis(n) : Math.floor(n)
    if (Number.isFinite(sats) && sats > 0) onPicks({ ...picks, amount: BigInt(Math.round(sats)) })
    setKeyboardOpen(false)
  }

  const presetButtons = (onPicked?: () => void, withMax = true) => (
    <>
      {presets.map((preset) => (
        <button
          key={preset.toString()}
          type='button'
          className='predict-preset'
          aria-pressed={picks.amount === preset}
          data-testid={`sovereign-chip-${preset.toString()}`}
          onClick={() => {
            hapticSubtle()
            onPicks({ ...picks, amount: preset })
            onPicked?.()
          }}
        >
          {btc(preset)}
        </button>
      ))}
      {withMax && earn && maxEarn >= min ? (
        <button
          type='button'
          className='predict-preset'
          aria-pressed={picks.amount === maxEarn}
          data-testid='sovereign-chip-max'
          onClick={() => {
            hapticSubtle()
            onPicks({ ...picks, amount: maxEarn })
            onPicked?.()
          }}
        >
          {t('sovereign.max')}
        </button>
      ) : null}
    </>
  )

  if (keyboardOpen) {
    return (
      <div className='fixed inset-0 z-20 bg-[var(--bg)]'>
        <Keyboard
          back={() => setKeyboardOpen(false)}
          onSave={saveAmount}
          initialValue={picks.amount}
          saveLabel={t('common.save')}
          hideBalance={!earn}
          accessory={
            <div className='predict-presets sovereign-presets' role='group' aria-label={t('sovereign.quickAmounts')}>
              {presetButtons(() => setKeyboardOpen(false), false)}
              <p className='predict-presets__hint'>{t('sovereign.amountRange', { min: btc(min), max: btc(max) })}</p>
            </div>
          }
        />
      </div>
    )
  }

  // The deal so far, as a sentence; a value goes back to the question that set it.
  const slotValue: Record<string, string> = {
    amount: btc(picks.amount),
    date: formatExpiryShort(est.terms.expiry, language),
    near: formatUsdCents(est.terms.strike),
    far: formatUsdCents(est.terms.floor),
  }
  const slotStep: Record<string, number> = { amount: 0, date: 1, near: 2, far: 3 }
  const template =
    flow === 'cap' ? t('sovereign.sayCap') : flow === 'carry' ? t('sovereign.sayCarry') : t('sovereign.sayProtect')
  const said = templateParts(template).map((part) => {
    if (part.text !== undefined) return <span key={part.key}>{part.text}</span>
    const at = slotStep[part.slot!] ?? 0
    const value = slotValue[part.slot!] ?? ''
    if (at === index) {
      return (
        <span key={part.key} className='sovereign-said__now'>
          {value}
        </span>
      )
    }
    if (at > index) {
      return (
        <span key={part.key} className='sovereign-said__later'>
          {value}
        </span>
      )
    }
    return (
      <button
        key={part.key}
        type='button'
        className='sovereign-said__set'
        onClick={() => {
          hapticSubtle()
          onStep(at)
        }}
      >
        {value}
      </button>
    )
  })

  const question =
    current === 'amount'
      ? earn
        ? t('sovereign.askAmountEarn')
        : t('sovereign.askAmountProtect')
      : current === 'date'
        ? earn
          ? t('sovereign.askDateEarn')
          : t('sovereign.askDateProtect')
        : current === 'near'
          ? flow === 'cap'
            ? t('sovereign.askCap')
            : flow === 'carry'
              ? t('sovereign.askStartEarn')
              : t('sovereign.askStartProtect')
          : flow === 'carry'
            ? t('sovereign.askStopEarn')
            : t('sovereign.askStopProtect')

  const note =
    current === 'amount'
      ? earn
        ? t('sovereign.noteAmountEarn')
        : t('sovereign.noteAmountProtect')
      : current === 'date'
        ? earn
          ? t('sovereign.noteDateEarn')
          : t('sovereign.noteDateProtect')
        : current === 'near' && flow === 'cap'
          ? t('sovereign.noteNearCap')
          : current === 'near' && flow === 'carry'
            ? t('sovereign.noteNearCarry')
            : t('sovereign.noteChance')

  const choice = (
    key: string,
    selected: boolean,
    onPick: () => void,
    main: string,
    sub: string,
    metric: string,
    metricSub?: string,
  ) => (
    <button
      key={key}
      type='button'
      role='radio'
      aria-checked={selected}
      className='sovereign-choice'
      data-testid={`sovereign-${key}`}
      onClick={() => {
        hapticSubtle()
        onPick()
      }}
    >
      <span className='sovereign-choice__radio' aria-hidden='true' />
      <span className='sovereign-choice__main'>
        <span className='sovereign-choice__value'>{main}</span>
        <span className='sovereign-choice__sub'>{sub}</span>
      </span>
      <span className='sovereign-choice__metric'>
        <span>{metric}</span>
        {metricSub ? <span className='sovereign-choice__sub'>{metricSub}</span> : null}
      </span>
    </button>
  )

  let body: JSX.Element
  if (current === 'amount') {
    body = (
      <>
        <button
          type='button'
          className='sovereign-amount'
          data-testid='sovereign-amount-trigger'
          onClick={() => {
            hapticLight()
            setKeyboardOpen(true)
          }}
        >
          <span className='sovereign-amount__figure'>{btc(picks.amount)}</span>
          <span className='sovereign-amount__sub'>
            {showFiat ? `${fiat(picks.amount)} · ` : ''}
            {t('sovereign.change')}
            <Glyph name='chevronRight' size={16} strokeWidth={2} />
          </span>
        </button>
        <div className='predict-presets sovereign-presets' role='group' aria-label={t('sovereign.quickAmounts')}>
          {presetButtons()}
        </div>
      </>
    )
  } else if (current === 'date') {
    const ctx = { spot: spotCents, points: surface, now: minute }
    body = (
      <div className='sovereign-choices' role='radiogroup' aria-labelledby='sovereign-question'>
        {TENORS.map((days) => {
          const range = earn ? earnShareRange(flow as 'cap' | 'carry', { ...picks, days }, ctx) : null
          const cost = earn ? null : protectCostRange({ ...picks, days }, ctx)
          return choice(
            `tenor-${days}`,
            picks.days === days,
            () => onPicks({ ...picks, days }),
            t('sovereign.daysCount', { days }),
            t('sovereign.untilDate', { date: formatExpiryShort(expiryFor(days, minute), language) }),
            range
              ? t('sovereign.upTo', { amount: money(range.hiSats) })
              : cost
                ? t('sovereign.fromAmount', { amount: money(cost.loSats) })
                : '—',
            range ? t('sovereign.upTo', { amount: formatShare(range.hi) }) : undefined,
          )
        })}
      </div>
    )
  } else {
    const level = current as 'near' | 'far'
    body = (
      <div className='sovereign-choices' role='radiogroup' aria-labelledby='sovereign-question'>
        {choicesFor(flow, level).map((pct) => {
          const candidate = level === 'near' ? { ...picks, near: pct } : { ...picks, far: pct }
          const c = estimate(flow, candidate, market, level)
          // Downside protection's payout still turns on the lower price, picked next, so its first price shows the most it can pay.
          const upTo =
            flow === 'carry' && level === 'near'
              ? earnShareRange('carry', picks, { spot: spotCents, points: surface, now: minute }, pct)
              : null
          const from =
            flow === 'protect' && level === 'near'
              ? protectCostRange(picks, { spot: spotCents, points: surface, now: minute }, pct)
              : null
          const price = level === 'near' ? c.terms.strike : c.terms.floor
          const move = spotCents ? ((price - spotCents) / spotCents) * 100 : flow === 'cap' ? pct : -pct
          const chance =
            c.chance !== null
              ? t(flow === 'cap' ? 'sovereign.chanceAbove' : 'sovereign.chanceBelow', {
                  pct: formatPercent(c.chance * 100),
                })
              : ''
          return choice(
            `${level}-${pct}`,
            (level === 'near' ? picks.near : picks.far) === pct,
            () => onPicks(candidate),
            formatUsdCents(price),
            [formatMove(move), chance].filter(Boolean).join(' · '),
            upTo
              ? t('sovereign.upTo', { amount: money(upTo.hiSats) })
              : from
                ? t('sovereign.fromAmount', { amount: money(from.loSats) })
                : c.premium === null
                  ? '—'
                  : earn
                    ? t('sovereign.amountToday', { amount: money(c.premium) })
                    : money(c.premium),
            upTo
              ? t('sovereign.upTo', { amount: formatShare(upTo.hi) })
              : earn && c.share !== null
                ? formatShare(c.share)
                : !earn && !from && c.premium !== null && showFiat
                  ? btc(c.premium)
                  : undefined,
          )
        })}
      </div>
    )
  }

  const summary = error ? (
    <p className='predict-estimate predict-estimate--error' role='alert' data-testid='sovereign-amount-error'>
      {error}
    </p>
  ) : est.premium !== null ? (
    <p className='predict-estimate' data-testid='sovereign-estimate'>
      {earn
        ? t('sovereign.estimateEarn', {
            amount: btc(est.premium),
            pct: formatShare(est.share ?? 0),
            days: est.days ?? picks.days,
          })
        : t('sovereign.estimateProtect', { amount: btc(est.premium) })}
    </p>
  ) : (
    <p className='predict-estimate' data-testid='sovereign-estimate'>
      {surfaceUnavailable ? t('sovereign.estimateUnavailable') : t('sovereign.estimateLoading')}
    </p>
  )

  return (
    <>
      <Header text={title} back={onBack} />
      <Content className='sovereign-content'>
        <Padded>
          <div className='sovereign-wrap sovereign-flow' data-testid={`sovereign-flow-${flow}`}>
            <div
              className='sovereign-progress'
              role='progressbar'
              aria-valuemin={1}
              aria-valuemax={steps.length}
              aria-valuenow={index + 1}
              aria-label={t('sovereign.stepOf', { current: index + 1, total: steps.length })}
            >
              {steps.map((s, i) => (
                <span key={s} className={i <= index ? 'sovereign-progress__on' : undefined} />
              ))}
            </div>
            <p className='sovereign-said' data-testid='sovereign-said'>
              {said}
            </p>
            <h2 id='sovereign-question' className='predict-sheet-title sovereign-question'>
              {question}
            </h2>
            {body}
            <p className='predict-note sovereign-step-note'>{note}</p>
          </div>
        </Padded>
      </Content>
      <ButtonsOnBottom>
        {summary}
        <Button
          label={last ? t('sovereign.seeDeal') : t('common.continue')}
          disabled={Boolean(amountError)}
          onClick={next}
          testId='sovereign-flow-continue'
        />
      </ButtonsOnBottom>
    </>
  )
}
