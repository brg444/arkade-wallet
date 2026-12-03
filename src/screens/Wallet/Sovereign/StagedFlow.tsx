import { useContext, useMemo, useState } from 'react'
import Button from '../../../components/Button'
import ButtonsOnBottom from '../../../components/ButtonsOnBottom'
import Figure from '../../../components/Figure'
import Keyboard, { type KeyboardInputMode } from '../../../components/Keyboard'
import Glyph from '../../../icons/Glyph'
import { prettyNumber, toSatoshis } from '../../../lib/format'
import { hapticLight, hapticSubtle } from '../../../lib/haptics'
import {
  AMOUNTS,
  CAPS,
  LIMITS,
  STRIKES,
  TENORS,
  UW_STRIKES,
  chanceBeyond,
  expiryFor,
  flowTerms,
  indicativePremium,
  premiumRate,
  protectCostRange,
  yieldRange,
  type FlowPicks,
  type OptionFlow,
  type OptionTerms,
  type SurfacePoint,
} from '../../../lib/sovereign/adapter'
import type { SovereignWalletConfig } from '../../../lib/sovereign/config'
import { ConfigContext } from '../../../providers/config'
import { FiatContext } from '../../../providers/fiat'
import { useTranslation } from '../../../providers/language'
import { WalletContext } from '../../../providers/wallet'
import PayoffChart from './PayoffChart'
import { formatApy, formatExpiryDate, formatOptionBtc, formatPercent, formatUsdCents } from './format'

export interface DealSnapshot {
  flow: OptionFlow
  picks: FlowPicks
  terms: OptionTerms
  indicative: { premium: bigint; vol: number } | null
  spotCents: number | null
  surfaceUnavailable: boolean
  createdAt: number
}

interface StagedFlowProps {
  flow: OptionFlow
  picks: FlowPicks
  stepIndex: number
  config: SovereignWalletConfig
  spotCents: number | null
  surface: SurfacePoint[] | null
  surfaceUnavailable: boolean
  onChangePicks: (next: FlowPicks) => void
  onChangeStep: (nextStep: number) => void
  onReviewDeal: (snapshot: DealSnapshot) => void
}

type StepKind = 'amount' | 'date' | 'near' | 'far'

const STEPS_FOR_FLOW: Record<OptionFlow, StepKind[]> = {
  cap: ['amount', 'date', 'near'],
  carry: ['amount', 'date', 'near', 'far'],
  protect: ['amount', 'date', 'near', 'far'],
}

export default function StagedFlow({
  flow,
  picks,
  stepIndex,
  config,
  spotCents,
  surface,
  surfaceUnavailable,
  onChangePicks,
  onChangeStep,
  onReviewDeal,
}: StagedFlowProps) {
  const { config: walletConfig } = useContext(ConfigContext)
  const { fromFiat } = useContext(FiatContext)
  const { availableBalance, balance, balanceBreakdown } = useContext(WalletContext)
  const { language, t } = useTranslation()

  const [keyboardOpen, setKeyboardOpen] = useState(false)
  const steps = STEPS_FOR_FLOW[flow]
  const currentStep = steps[Math.min(stepIndex, steps.length - 1)] ?? 'amount'
  const nowSec = Math.floor(Date.now() / 1000)
  const effectiveSpot = spotCents ?? 10_000_000 // $100k visual fallback when spot hasn't loaded yet
  const isEarn = flow === 'cap' || flow === 'carry'

  const minAmount = config.profile.collateralMin
  const maxAmount = config.profile.collateralMax
  const presets = useMemo(() => {
    const filtered = AMOUNTS.filter((a) => a >= minAmount && a <= maxAmount)
    return filtered.length > 0 ? filtered : [minAmount]
  }, [maxAmount, minAmount])

  const terms = useMemo(() => flowTerms(flow, picks, effectiveSpot, nowSec), [effectiveSpot, flow, nowSec, picks])

  const estimate = useMemo(() => {
    if (!spotCents || !surface || surface.length === 0) return null
    return indicativePremium(terms, spotCents, surface, nowSec)
  }, [nowSec, spotCents, surface, terms])

  const rate = useMemo(
    () => (estimate ? premiumRate(terms, estimate.premium, nowSec) : null),
    [estimate, nowSec, terms],
  )

  const amountBelowMin = picks.amount < minAmount
  const amountAboveMax = picks.amount > maxAmount
  const spendCheckSats = isEarn ? picks.amount : (estimate?.premium ?? 0n)
  const overBalance = spendCheckSats > 0n && spendCheckSats > BigInt(availableBalance)

  const overBalanceMessage = (() => {
    if (!overBalance) return ''
    if (balance <= availableBalance) {
      return isEarn ? t('send.insufficientFunds') : t('sovereign.insufficientProtectPremium')
    }
    const available = prettyNumber(availableBalance)
    const settling = (balanceBreakdown?.pendingSettlement ?? 0) + (balanceBreakdown?.reserved ?? 0)
    if (settling > 0) return t('sovereign.insufficientSettling', { available, amount: prettyNumber(settling) })
    const swapLocked = balanceBreakdown?.contractLocked ?? 0
    if (swapLocked > 0) return t('sovereign.insufficientSwapLocked', { available, amount: prettyNumber(swapLocked) })
    const boarding = balanceBreakdown?.boarding ?? 0
    if (boarding > 0) return t('sovereign.insufficientBoarding', { available, amount: prettyNumber(boarding) })
    const recoverable = balanceBreakdown?.recoverable ?? 0
    if (recoverable > 0) return t('sovereign.insufficientRecoverable', { available, amount: prettyNumber(recoverable) })
    return t('sovereign.insufficientAvailable', { available })
  })()

  const amountError = amountBelowMin
    ? t('sovereign.amountBelowMin', { min: formatOptionBtc(minAmount, walletConfig.unit) })
    : amountAboveMax
      ? t('sovereign.amountAboveMax', { max: formatOptionBtc(maxAmount, walletConfig.unit) })
      : isEarn
        ? overBalanceMessage
        : ''

  const maxEarnSats = useMemo(() => {
    const cap = Number(maxAmount)
    const avail = Math.max(0, availableBalance)
    return BigInt(Math.min(cap, avail))
  }, [availableBalance, maxAmount])

  const saveAmount = (value: string, mode: KeyboardInputMode) => {
    const n = Number(value.replaceAll(',', ''))
    const sats = mode === 'fiat' ? fromFiat(n) : mode === 'btc' ? toSatoshis(n) : Math.floor(n)
    if (Number.isFinite(sats) && sats > 0) {
      onChangePicks({ ...picks, amount: BigInt(Math.round(sats)) })
    }
    setKeyboardOpen(false)
  }

  const handleContinue = () => {
    hapticLight()
    if (stepIndex < steps.length - 1) {
      onChangeStep(stepIndex + 1)
      return
    }
    onReviewDeal({
      flow,
      picks,
      terms,
      indicative: estimate,
      spotCents,
      surfaceUnavailable,
      createdAt: Math.floor(Date.now() / 1000),
    })
  }

  const liveSentence = useMemo(() => {
    const amt = formatOptionBtc(picks.amount, walletConfig.unit)
    const exp = formatExpiryDate(terms.expiry, language)
    const strike = formatUsdCents(terms.strike)
    if (flow === 'cap') {
      return t('sovereign.sentenceCap', { amount: amt, date: exp, strike })
    }
    const floor = formatUsdCents(terms.floor)
    if (flow === 'carry') {
      return t('sovereign.sentenceCarry', { amount: amt, date: exp, strike, floor })
    }
    return t('sovereign.sentenceProtect', { amount: amt, date: exp, strike, floor })
  }, [flow, language, picks.amount, t, terms.expiry, terms.floor, terms.strike, walletConfig.unit])

  if (keyboardOpen) {
    return (
      <div className='fixed inset-0 z-20 bg-[var(--bg)]'>
        <Keyboard
          back={() => setKeyboardOpen(false)}
          onSave={saveAmount}
          initialValue={picks.amount}
          saveLabel={t('common.save')}
          hideBalance={!isEarn}
          accessory={
            <div className='sovereign-presets' role='group' aria-label={t('sovereign.quickAmounts')}>
              {presets.map((preset) => (
                <button
                  key={preset.toString()}
                  type='button'
                  className='predict-preset'
                  aria-pressed={picks.amount === preset}
                  data-testid={`sovereign-preset-${preset.toString()}`}
                  onClick={() => {
                    hapticSubtle()
                    onChangePicks({ ...picks, amount: preset })
                    setKeyboardOpen(false)
                  }}
                >
                  {formatOptionBtc(preset, walletConfig.unit)}
                </button>
              ))}
              {isEarn && maxEarnSats >= minAmount ? (
                <button
                  type='button'
                  className='predict-preset'
                  data-testid='sovereign-preset-max'
                  onClick={() => {
                    hapticSubtle()
                    onChangePicks({ ...picks, amount: maxEarnSats })
                    setKeyboardOpen(false)
                  }}
                >
                  {t('components.max')}
                </button>
              ) : null}
              <p className='predict-presets__hint'>
                {t('sovereign.amountRange', {
                  min: formatOptionBtc(minAmount, walletConfig.unit),
                  max: formatOptionBtc(maxAmount, walletConfig.unit),
                })}
              </p>
            </div>
          }
        />
      </div>
    )
  }

  const nearChoices = flow === 'cap' ? CAPS : flow === 'carry' ? UW_STRIKES : STRIKES
  const ctx = { spot: spotCents, points: surface, now: nowSec }

  const answeredRows = steps.slice(0, stepIndex).map((step, idx) => {
    let label = ''
    let value = ''
    if (step === 'amount') {
      label = isEarn ? t('sovereign.stepAmountEarnLabel') : t('sovereign.stepAmountProtectLabel')
      value = formatOptionBtc(picks.amount, walletConfig.unit)
    } else if (step === 'date') {
      label = t('sovereign.stepDateLabel')
      value = `${picks.days}d · ${formatExpiryDate(terms.expiry, language)}`
    } else if (step === 'near') {
      label =
        flow === 'cap'
          ? t('sovereign.stepCapLabel')
          : flow === 'carry'
            ? t('sovereign.stepStartEarnLabel')
            : t('sovereign.stepStartProtectLabel')
      value = formatUsdCents(terms.strike)
    }
    return { step, idx, label, value }
  })

  return (
    <div className='sovereign-flow' data-testid={`sovereign-flow-${flow}`}>
      <div className='sovereign-layout'>
        <div className='sovereign-flow__main'>
          {/* Progress segments */}
          <div
            className='sovereign-progress'
            aria-label={t('sovereign.stepProgress', { current: stepIndex + 1, total: steps.length })}
          >
            {steps.map((s, idx) => (
              <span
                key={s}
                className={`sovereign-progress__seg${idx <= stepIndex ? ' sovereign-progress__seg--on' : ''}`}
              />
            ))}
          </div>

          {/* Tappable answered summary rows */}
          {answeredRows.length > 0 ? (
            <div className='sovereign-answered'>
              {answeredRows.map((row) => (
                <button
                  key={row.step}
                  type='button'
                  className='sovereign-answered__row focusable'
                  onClick={() => {
                    hapticSubtle()
                    onChangeStep(row.idx)
                  }}
                >
                  <span className='sovereign-answered__label'>{row.label}</span>
                  <span className='sovereign-answered__value'>
                    {row.value}
                    <Glyph name='chevronRight' size={15} strokeWidth={2} />
                  </span>
                </button>
              ))}
            </div>
          ) : null}

          {/* Active step */}
          {currentStep === 'amount' ? (
            <section className='sovereign-step' aria-labelledby='sovereign-step-heading'>
              <h2 id='sovereign-step-heading' className='sovereign-step__title'>
                {isEarn ? t('sovereign.askAmountEarn') : t('sovereign.askAmountProtect')}
              </h2>
              <p className='sovereign-note'>
                {isEarn ? t('sovereign.askAmountEarnHint') : t('sovereign.askAmountProtectHint')}
              </p>

              <button
                type='button'
                className='sovereign-amount-btn focusable'
                data-testid='sovereign-amount-trigger'
                onClick={() => {
                  hapticLight()
                  setKeyboardOpen(true)
                }}
              >
                <span className='sovereign-amount-btn__value'>
                  <Figure value={formatOptionBtc(picks.amount, walletConfig.unit)} />
                </span>
                <span className='sovereign-amount-btn__edit'>{t('sovereign.tapToEdit')}</span>
              </button>

              <div className='sovereign-chips' role='group' aria-label={t('sovereign.quickAmounts')}>
                {presets.map((preset) => (
                  <button
                    key={preset.toString()}
                    type='button'
                    className='predict-preset'
                    aria-pressed={picks.amount === preset}
                    data-testid={`sovereign-chip-${preset.toString()}`}
                    onClick={() => {
                      hapticSubtle()
                      onChangePicks({ ...picks, amount: preset })
                    }}
                  >
                    {formatOptionBtc(preset, walletConfig.unit)}
                  </button>
                ))}
                {isEarn && maxEarnSats >= minAmount ? (
                  <button
                    type='button'
                    className='predict-preset'
                    data-testid='sovereign-chip-max'
                    onClick={() => {
                      hapticSubtle()
                      onChangePicks({ ...picks, amount: maxEarnSats })
                    }}
                  >
                    {t('components.max')}
                  </button>
                ) : null}
              </div>

              {amountError ? (
                <p className='sovereign-error' role='alert' data-testid='sovereign-amount-error'>
                  {amountError}
                </p>
              ) : null}
            </section>
          ) : null}

          {currentStep === 'date' ? (
            <section className='sovereign-step' aria-labelledby='sovereign-step-heading'>
              <h2 id='sovereign-step-heading' className='sovereign-step__title'>
                {isEarn ? t('sovereign.askDateEarn') : t('sovereign.askDateProtect')}
              </h2>
              <div className='sovereign-radios' role='radiogroup' aria-labelledby='sovereign-step-heading'>
                {TENORS.map((days) => {
                  const selected = picks.days === days
                  const exp = expiryFor(days, nowSec)
                  const range = isEarn ? yieldRange(flow, { ...picks, days }, ctx) : null
                  const costRange = flow === 'protect' ? protectCostRange({ ...picks, days }, ctx) : null
                  return (
                    <button
                      key={days}
                      type='button'
                      role='radio'
                      aria-checked={selected}
                      className='sovereign-radio focusable'
                      data-testid={`sovereign-tenor-${days}`}
                      onClick={() => {
                        hapticSubtle()
                        onChangePicks({ ...picks, days })
                      }}
                    >
                      <div className='min-w-0 flex-1 text-left'>
                        <span className='sovereign-radio__title'>{t('sovereign.daysCount', { days })}</span>
                        <span className='sovereign-radio__sub'>{formatExpiryDate(exp, language)} · 08:00 UTC</span>
                      </div>
                      <span className='sovereign-radio__metric'>
                        {range
                          ? t('sovereign.apyRange', { lo: formatApy(range.lo), hi: formatApy(range.hi) })
                          : costRange
                            ? `${formatOptionBtc(costRange.loSats, walletConfig.unit)} – ${formatOptionBtc(costRange.hiSats, walletConfig.unit)}`
                            : '—'}
                      </span>
                    </button>
                  )
                })}
              </div>
              <p className='sovereign-callout'>
                {isEarn ? t('sovereign.lockNoteEarn') : t('sovereign.lockNoteProtect')}
              </p>
            </section>
          ) : null}

          {currentStep === 'near' ? (
            <section className='sovereign-step' aria-labelledby='sovereign-step-heading'>
              <h2 id='sovereign-step-heading' className='sovereign-step__title'>
                {flow === 'cap'
                  ? t('sovereign.askCap')
                  : flow === 'carry'
                    ? t('sovereign.askStartEarn')
                    : t('sovereign.askStartProtect')}
              </h2>
              <div className='sovereign-radios' role='radiogroup' aria-labelledby='sovereign-step-heading'>
                {nearChoices.map((pct) => {
                  const selected = picks.near === pct
                  const candidate = flowTerms(flow, { ...picks, near: pct }, effectiveSpot, nowSec)
                  const ind =
                    spotCents && surface && surface.length > 0
                      ? indicativePremium(candidate, spotCents, surface, nowSec)
                      : null
                  const indRate = ind ? premiumRate(candidate, ind.premium, nowSec) : null
                  const prob =
                    spotCents && surface && surface.length > 0
                      ? chanceBeyond({
                          levelCents: candidate.strike,
                          above: flow === 'cap',
                          spotCents,
                          points: surface,
                          expiry: candidate.expiry,
                          now: nowSec,
                        })
                      : null
                  return (
                    <button
                      key={pct}
                      type='button'
                      role='radio'
                      aria-checked={selected}
                      className='sovereign-radio focusable'
                      data-testid={`sovereign-near-${pct}`}
                      onClick={() => {
                        hapticSubtle()
                        onChangePicks({ ...picks, near: pct })
                      }}
                    >
                      <div className='min-w-0 flex-1 text-left'>
                        <span className='sovereign-radio__title'>
                          {formatUsdCents(candidate.strike)}
                          <span className='sovereign-radio__pct'>
                            {pct === 0 ? t('sovereign.atSpot') : flow === 'cap' ? `+${pct}%` : `−${pct}%`}
                          </span>
                        </span>
                        <span className='sovereign-radio__sub'>
                          {prob != null
                            ? t(flow === 'cap' ? 'sovereign.chanceAbove' : 'sovereign.chanceBelow', {
                                pct: formatPercent(prob * 100),
                              })
                            : t('sovereign.strikeUsdNote')}
                        </span>
                      </div>
                      <span className='sovereign-radio__metric'>
                        {isEarn
                          ? indRate
                            ? `${formatApy(indRate.apy)} APY`
                            : '—'
                          : ind
                            ? formatOptionBtc(ind.premium, walletConfig.unit)
                            : '—'}
                      </span>
                    </button>
                  )
                })}
              </div>
            </section>
          ) : null}

          {currentStep === 'far' ? (
            <section className='sovereign-step' aria-labelledby='sovereign-step-heading'>
              <h2 id='sovereign-step-heading' className='sovereign-step__title'>
                {flow === 'carry' ? t('sovereign.askFloorEarn') : t('sovereign.askFloorProtect')}
              </h2>
              <div className='sovereign-radios' role='radiogroup' aria-labelledby='sovereign-step-heading'>
                {LIMITS.map((limitPct) => {
                  const selected = picks.far === limitPct
                  const candidate = flowTerms(flow, { ...picks, far: limitPct }, effectiveSpot, nowSec)
                  const ind =
                    spotCents && surface && surface.length > 0
                      ? indicativePremium(candidate, spotCents, surface, nowSec)
                      : null
                  const indRate = ind ? premiumRate(candidate, ind.premium, nowSec) : null
                  return (
                    <button
                      key={limitPct}
                      type='button'
                      role='radio'
                      aria-checked={selected}
                      className='sovereign-radio focusable'
                      data-testid={`sovereign-far-${limitPct}`}
                      onClick={() => {
                        hapticSubtle()
                        onChangePicks({ ...picks, far: limitPct })
                      }}
                    >
                      <div className='min-w-0 flex-1 text-left'>
                        <span className='sovereign-radio__title'>
                          {formatUsdCents(candidate.floor)}
                          <span className='sovereign-radio__pct'>
                            {limitPct >= 50 ? t('sovereign.fullHalfStrike') : `−${limitPct}%`}
                          </span>
                        </span>
                        <span className='sovereign-radio__sub'>
                          {limitPct >= 50 ? t('sovereign.floorMaxDepth') : t('sovereign.floorCappedDepth')}
                        </span>
                      </div>
                      <span className='sovereign-radio__metric'>
                        {isEarn
                          ? indRate
                            ? `${formatApy(indRate.apy)} APY`
                            : '—'
                          : ind
                            ? formatOptionBtc(ind.premium, walletConfig.unit)
                            : '—'}
                      </span>
                    </button>
                  )
                })}
              </div>
            </section>
          ) : null}

          {!isEarn && overBalance ? (
            <p className='sovereign-error' role='alert'>
              {overBalanceMessage}
            </p>
          ) : null}
        </div>

        {/* Sticky preview column on desktop (>= 820px) and compact preview below on mobile */}
        <aside className='sovereign-flow__preview' aria-label={t('sovereign.livePreviewLabel')}>
          <p className='sovereign-sentence' data-testid='sovereign-live-sentence'>
            {liveSentence}
          </p>
          <div className='sovereign-preview-hero'>
            <span className='sovereign-preview-hero__label'>
              {isEarn ? t('sovereign.estYieldUpfront') : t('sovereign.estProtectCost')}
            </span>
            <p className='sovereign-preview-hero__figure'>
              {estimate ? (
                <Figure value={formatOptionBtc(estimate.premium, walletConfig.unit)} />
              ) : surfaceUnavailable ? (
                t('sovereign.estimateUnavailableShort')
              ) : (
                '—'
              )}
            </p>
            {isEarn && rate ? (
              <span className='sovereign-pill sovereign-pill--brand'>{formatApy(rate.apy)} APY</span>
            ) : null}
          </div>
          <PayoffChart
            terms={terms}
            premiumSats={estimate?.premium ?? 0n}
            spotCents={spotCents}
            unit={walletConfig.unit}
            compact
          />
        </aside>
      </div>

      <ButtonsOnBottom>
        <Button
          label={stepIndex < steps.length - 1 ? t('common.continue') : t('sovereign.reviewDeal')}
          disabled={Boolean(amountError)}
          onClick={handleContinue}
          testId='sovereign-flow-continue'
        />
      </ButtonsOnBottom>
    </div>
  )
}
