import { useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import Button from '../../../components/Button'
import SheetModal from '../../../components/SheetModal'
import Glyph from '../../../icons/Glyph'
import { prettyFiatAmount } from '../../../lib/format'
import { hapticSubtle } from '../../../lib/haptics'
import { AMOUNTS, TENORS, expiryFor, type FlowPicks, type OptionFlow } from '../../../lib/sovereign/adapter'
import type { SovereignWalletConfig } from '../../../lib/sovereign/config'
import { Currencies, Unit } from '../../../lib/types'
import { ConfigContext } from '../../../providers/config'
import { FiatContext } from '../../../providers/fiat'
import { WalletContext } from '../../../providers/wallet'
import { useOptionsTranslation } from './english'
import { formatExpiryShort, formatOptionBtc, formatShare, formatUsdCents } from './format'
import { choicesFor, estimate, isEarnFlow, type Market, type StepKind } from './model'

type Translate = (key: string, params?: Record<string, string | number>) => string

/** "a 46% chance" or "under 1% chance", as option prices imply it; '' without live prices. */
export function chanceLabel(t: Translate, chance: number | null): string {
  if (chance === null) return ''
  const whole = Math.round(chance * 100)
  return whole < 1 ? t('sovereign.chanceUnder') : t('sovereign.chancePct', { pct: whole })
}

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

interface ChipPickerProps {
  chip: StepKind
  flow: OptionFlow
  picks: FlowPicks
  market: Market
  config: SovereignWalletConfig
  amountError: string
  onPicks: (next: FlowPicks) => void
  onClose: () => void
}

/**
 * What a highlighted term in the sentence opens: the amount typed or picked, or the
 * dates and prices on offer, each with what it would pay or cost right now.
 */
function ChipPickerBody({ chip, flow, picks, market, config, amountError, onPicks, onClose }: ChipPickerProps) {
  const { config: walletConfig } = useContext(ConfigContext)
  const { toFiat } = useContext(FiatContext)
  const { availableBalance } = useContext(WalletContext)
  const { language, t } = useOptionsTranslation()
  const unit = walletConfig.unit
  const unitLabel = unit === Unit.BTC ? 'BTC' : 'sats'
  const earn = isEarnFlow(flow)
  const btc = (sats: bigint | number) => formatOptionBtc(sats, unit)
  const showFiat = walletConfig.currency !== Currencies.BTC && toFiat(100_000_000) > 0
  const fiat = (sats: bigint | number) =>
    prettyFiatAmount(toFiat(Number(sats)), walletConfig.currency, { maximumFractionDigits: 0 })
  const money = (sats: bigint | number) => (showFiat ? fiat(sats) : btc(sats))
  const spot = market.spotCents

  const [typed, setTyped] = useState(() => writeAmount(picks.amount, unit))

  const lead = (premium: bigint | null) =>
    spot === null || !market.surface
      ? t('sovereign.waiting')
      : premium === null
        ? t('sovereign.tooSmall')
        : earn
          ? t('sovereign.amountToday', { amount: money(premium) })
          : money(premium)

  const row = (key: string, on: boolean, next: FlowPicks, main: string, sub: string, right: string, tail: string) => (
    <button
      key={key}
      type='button'
      role='radio'
      aria-checked={on}
      className='sovereign-choice sovereign-pop__row'
      data-testid={`sovereign-${key}`}
      onClick={() => {
        hapticSubtle()
        onPicks(next)
        onClose()
      }}
    >
      <span className='sovereign-choice__radio' aria-hidden='true' />
      <span className='sovereign-choice__main'>
        <span className='sovereign-choice__value'>{main}</span>
        <span className='sovereign-choice__sub'>{sub}</span>
      </span>
      <span className='sovereign-choice__metric'>
        <span>{right}</span>
        {tail ? <span className='sovereign-choice__sub'>{tail}</span> : null}
      </span>
    </button>
  )

  let title = ''
  let sub = ''
  let body: ReactNode = null
  let foot = ''

  if (chip === 'amount') {
    const min = config.profile.collateralMin
    const max = config.profile.collateralMax
    const presets = AMOUNTS.filter((a) => a >= min && a <= max)
    const maxEarn = BigInt(Math.max(0, Math.min(Number(max), availableBalance)))
    title = earn ? t('sovereign.askAmountEarn') : t('sovereign.askAmountProtect')
    const typedSats = readAmount(typed, unit)
    body = (
      <>
        <label className='sovereign-amount-input'>
          <input
            inputMode={unit === Unit.BTC ? 'decimal' : 'numeric'}
            autoComplete='off'
            spellCheck={false}
            aria-label={t('sovereign.amountInputLabel', { unit: unitLabel })}
            value={typed}
            data-testid='sovereign-amount-input'
            onChange={(event) => {
              setTyped(event.target.value)
              const sats = readAmount(event.target.value, unit)
              if (sats !== null) onPicks({ ...picks, amount: sats })
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') onClose()
            }}
          />
          <span className='sovereign-amount-input__unit'>{unitLabel}</span>
          {showFiat && typedSats !== null ? (
            <span className='sovereign-amount-input__fiat'>
              {t('sovereign.amountToday', { amount: fiat(typedSats) })}
            </span>
          ) : null}
        </label>
        <div className='predict-presets sovereign-presets' role='group' aria-label={t('sovereign.quickAmounts')}>
          {presets.map((preset) => (
            <button
              key={preset.toString()}
              type='button'
              className='predict-preset'
              aria-pressed={picks.amount === preset}
              data-testid={`sovereign-chip-${preset.toString()}`}
              onClick={() => {
                hapticSubtle()
                setTyped(writeAmount(preset, unit))
                onPicks({ ...picks, amount: preset })
              }}
            >
              {btc(preset)}
            </button>
          ))}
          {earn && maxEarn >= min ? (
            <button
              type='button'
              className='predict-preset'
              aria-pressed={picks.amount === maxEarn}
              data-testid='sovereign-chip-max'
              onClick={() => {
                hapticSubtle()
                setTyped(writeAmount(maxEarn, unit))
                onPicks({ ...picks, amount: maxEarn })
              }}
            >
              {t('sovereign.max')}
            </button>
          ) : null}
        </div>
        {amountError ? (
          <p className='predict-estimate predict-estimate--error sovereign-pop__err' role='alert'>
            {amountError}
          </p>
        ) : null}
        <div className='sovereign-pop__foot'>
          <p className='predict-note'>
            {earn
              ? `${t('sovereign.youHave', { amount: btc(availableBalance) })} ${t('sovereign.amountRange', { min: btc(min), max: btc(max) })}.`
              : t('sovereign.noteAmountProtect')}
          </p>
          <Button
            label={t('sovereign.done')}
            secondary
            className='sovereign-pop__done'
            onClick={onClose}
            testId='sovereign-amount-done'
          />
        </div>
      </>
    )
  } else if (chip === 'date') {
    title = earn ? t('sovereign.askDateEarn') : t('sovereign.askDateProtect')
    body = (
      <div className='sovereign-choices' role='radiogroup' aria-labelledby='sovereign-pop-title'>
        {TENORS.map((days) => {
          const next = { ...picks, days }
          const c = estimate(flow, next, market)
          const tail = earn
            ? c.share !== null
              ? formatShare(c.share)
              : ''
            : c.premium !== null
              ? t('sovereign.pctProtected', {
                  pct: formatShare((Number(c.premium) / Number(c.terms.notional)) * 100),
                })
              : ''
          return row(
            `tenor-${days}`,
            picks.days === days,
            next,
            t('sovereign.daysCount', { days }),
            t('sovereign.untilDate', { date: formatExpiryShort(expiryFor(days, market.now), language) }),
            lead(c.premium),
            tail,
          )
        })}
      </div>
    )
    foot = earn ? t('sovereign.popFootEarnDate') : t('sovereign.noteDateProtect')
  } else {
    const level = chip as 'near' | 'far'
    const today = spot !== null ? formatUsdCents(spot) : ''
    if (flow === 'cap') {
      title = t('sovereign.askCap')
      sub = today ? t('sovereign.popSubCap', { price: today }) : ''
    } else if (flow === 'carry') {
      title = level === 'near' ? t('sovereign.askStartEarn') : t('sovereign.askStopEarn')
      sub =
        level === 'near'
          ? today
            ? t('sovereign.popSubStartEarn', { price: today })
            : ''
          : t('sovereign.popSubStopEarn')
    } else {
      title = level === 'near' ? t('sovereign.askStartProtect') : t('sovereign.askStopProtect')
      sub =
        level === 'near'
          ? today
            ? t('sovereign.popSubStartProtect', { price: today })
            : ''
          : t('sovereign.popSubStopProtect')
    }
    body = (
      <div className='sovereign-choices' role='radiogroup' aria-labelledby='sovereign-pop-title'>
        {choicesFor(flow, level).map((pct) => {
          const next = level === 'near' ? { ...picks, near: pct } : { ...picks, far: pct }
          const c = estimate(flow, next, market, level)
          const price = level === 'near' ? c.terms.strike : c.terms.floor
          const where =
            level === 'far'
              ? pct >= 50
                ? t('sovereign.halfStart')
                : t('sovereign.belowStart', { pct })
              : flow === 'cap'
                ? t('sovereign.aboveToday', { pct })
                : pct === 0
                  ? t('sovereign.todaysPrice')
                  : t('sovereign.belowToday', { pct })
          const tail =
            flow === 'protect'
              ? level === 'near'
                ? pct === 0
                  ? t('sovereign.paysFirstDollar')
                  : t('sovereign.absorbFirst', { pct })
                : t('sovereign.capsAt', { amount: btc(c.terms.collateral) })
              : [c.share !== null ? formatShare(c.share) : '', chanceLabel(t, c.chance)].filter(Boolean).join(' · ')
          return row(
            `${level}-${pct}`,
            (level === 'near' ? picks.near : picks.far) === pct,
            next,
            formatUsdCents(price),
            where,
            lead(c.premium),
            tail,
          )
        })}
      </div>
    )
    const now = estimate(flow, picks, market, level)
    const chance = chanceLabel(t, now.chance)
    foot =
      flow === 'protect'
        ? chance
          ? t('sovereign.chanceFootBelow', {
              chance: chance,
              price: formatUsdCents(level === 'near' ? now.terms.strike : now.terms.floor),
            })
          : ''
        : t('sovereign.noteChance')
  }

  return (
    <div className='sovereign-pop__inner' data-chip={chip}>
      <div className='sovereign-pop__head'>
        <div>
          <h2 id='sovereign-pop-title' className='predict-sheet-title sovereign-pop__title'>
            {title}
          </h2>
          {sub ? <p className='predict-note sovereign-pop__sub'>{sub}</p> : null}
        </div>
        <button
          type='button'
          className='sovereign-pop__x'
          aria-label={t('common.close')}
          onClick={onClose}
          data-testid='sovereign-pop-close'
        >
          <Glyph name='close' size={18} strokeWidth={2} />
        </button>
      </div>
      {body}
      {foot ? <p className='predict-note sovereign-pop__cap'>{foot}</p> : null}
    </div>
  )
}

interface ChipPopoverProps extends ChipPickerProps {
  desktop: boolean
  /** The term in the sentence that opened it, which a desktop popover hangs from. */
  anchor: RefObject<HTMLElement | null>
  /** The stage the popover is positioned in. */
  stage: RefObject<HTMLElement | null>
}

/**
 * A desktop window hangs the picker under the term that opened it; a phone raises it as a sheet.
 * Either way the sentence and the estimate behind it update as you pick.
 */
export default function ChipPopover({ desktop, anchor, stage, ...picker }: ChipPopoverProps) {
  const pop = useRef<HTMLDivElement | null>(null)
  const [at, setAt] = useState<{ left: number; top: number } | null>(null)
  const close = useRef(picker.onClose)
  close.current = picker.onClose

  useLayoutEffect(() => {
    if (!desktop) return
    const place = () => {
      const a = anchor.current
      const s = stage.current
      const p = pop.current
      if (!a || !s || !p) return
      const ar = a.getBoundingClientRect()
      const sr = s.getBoundingClientRect()
      const width = p.offsetWidth
      const height = p.offsetHeight
      const left = Math.max(0, Math.min(ar.left - sr.left, sr.width - width))
      // under the term when it fits in the window, else above it, so it never runs off the bottom
      // and, in a window too short for either, as low as it can sit without leaving the window
      const room = window.innerHeight - 8
      const below = ar.bottom + 10 + height <= room
      const above = ar.top - 10 - height >= 8
      const viewTop = below ? ar.bottom + 10 : above ? ar.top - 10 - height : Math.max(8, room - height)
      setAt({ left, top: viewTop - sr.top })
    }
    place()
    window.addEventListener('resize', place)
    return () => window.removeEventListener('resize', place)
  }, [anchor, desktop, picker.chip, picker.picks, stage])

  useEffect(() => {
    if (!desktop) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        close.current()
        anchor.current?.focus()
      }
    }
    window.addEventListener('keydown', onKey)
    pop.current?.querySelector<HTMLElement>('input, [aria-checked="true"]')?.focus()
    return () => window.removeEventListener('keydown', onKey)
  }, [anchor, desktop, picker.chip])

  if (!desktop) {
    return (
      <SheetModal isOpen onClose={picker.onClose} labelledBy='sovereign-pop-title'>
        <div className='sovereign-sheet sovereign-pop sovereign-pop--sheet' data-testid='sovereign-pop'>
          <ChipPickerBody {...picker} />
        </div>
      </SheetModal>
    )
  }

  return (
    <>
      <div className='sovereign-pop__scrim' aria-hidden='true' onClick={picker.onClose} />
      <div
        ref={pop}
        className='sovereign-pop sovereign-pop--anchored'
        role='dialog'
        aria-modal='false'
        aria-labelledby='sovereign-pop-title'
        data-modal-layer=''
        data-testid='sovereign-pop'
        style={at ? { left: at.left, top: at.top } : { visibility: 'hidden' }}
      >
        <ChipPickerBody {...picker} />
      </div>
    </>
  )
}
