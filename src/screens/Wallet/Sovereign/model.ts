import type { Disclosure } from '../../../components/Contract'
import {
  CAPS,
  LIMITS,
  STRIKES,
  TENORS,
  UW_STRIKES,
  AMOUNTS,
  clientAt,
  flowTerms,
  indicativePremium,
  premiumRate,
  valueAt,
  type FlowPicks,
  type OptionFlow,
  type OptionTerms,
  type SurfacePoint,
} from '../../../lib/sovereign/adapter'
import { formatExpiryShort, formatUsdCents, formatUsdCompact, t } from './format'

/** A term of the contract the person sets: how much, until when, then the one or two prices it turns on. */
export type StepKind = 'amount' | 'date' | 'near' | 'far'

export const isEarnFlow = (flow: OptionFlow): boolean => flow === 'cap' || flow === 'carry'

/** The choices offered for the step's price, as percentages away from today's price. */
export function choicesFor(flow: OptionFlow, step: 'near' | 'far'): number[] {
  if (step === 'far') return LIMITS
  return flow === 'cap' ? CAPS : flow === 'carry' ? UW_STRIKES : STRIKES
}

export function defaultPicks(flow: OptionFlow, minCollateral: bigint): FlowPicks {
  const amount = AMOUNTS.find((a) => a >= minCollateral) ?? minCollateral
  return {
    amount,
    days: TENORS[1] ?? 30,
    near: flow === 'cap' ? (CAPS[1] ?? 15) : flow === 'carry' ? (UW_STRIKES[1] ?? 10) : (STRIKES[1] ?? 5),
    far: LIMITS[1] ?? 30,
  }
}

export interface Market {
  spotCents: number | null
  surface: SurfacePoint[] | null
  now: number
}

export interface Estimate {
  terms: OptionTerms
  premium: bigint | null
  /** What an Earn contract pays up front, as a share of the Bitcoin locked. */
  share: number | null
}

/**
 * What a set of picks would be worth at today's market: the contract terms and the
 * desk's indicative premium. Terms fall back to a nominal $100,000 until the first
 * price arrives so the flow can still be walked.
 */
export function estimate(flow: OptionFlow, picks: FlowPicks, market: Market): Estimate {
  const spot = market.spotCents ?? 10_000_000
  const terms = flowTerms(flow, picks, spot, market.now)
  const live = market.spotCents && market.surface && market.surface.length > 0 ? market.surface : null
  const ind = live ? indicativePremium(terms, spot, live, market.now) : null
  const premium = ind?.premium ?? null
  const rate = premium !== null && isEarnFlow(flow) ? premiumRate(terms, premium, market.now) : null
  return { terms, premium, share: rate?.term ?? null }
}

interface BalanceBreakdown {
  pendingSettlement?: number
  reserved?: number
  contractLocked?: number
  boarding?: number
  recoverable?: number
}

type Translate = (key: string, params?: Record<string, string | number>) => string

/**
 * Why `needed` sats cannot be spent right now, naming the part of the balance
 * that is still on its way when there is one, or '' when it can.
 */
export function shortfall(
  t: Translate,
  needed: bigint,
  balance: number,
  available: number,
  breakdown: BalanceBreakdown | undefined,
  fmt: (sats: number) => string,
): string {
  if (needed <= 0n || needed <= BigInt(Math.max(0, available))) return ''
  if (balance <= available) return t('sovereign.notEnough', { available: fmt(available) })
  const settling = (breakdown?.pendingSettlement ?? 0) + (breakdown?.reserved ?? 0)
  if (settling > 0) return t('sovereign.notEnoughSettling', { available: fmt(available), amount: fmt(settling) })
  const swaps = breakdown?.contractLocked ?? 0
  if (swaps > 0) return t('sovereign.notEnoughSwaps', { available: fmt(available), amount: fmt(swaps) })
  const boarding = breakdown?.boarding ?? 0
  if (boarding > 0) return t('sovereign.notEnoughBoarding', { available: fmt(available), amount: fmt(boarding) })
  const recoverable = breakdown?.recoverable ?? 0
  if (recoverable > 0) {
    return t('sovereign.notEnoughRecoverable', { available: fmt(available), amount: fmt(recoverable) })
  }
  return t('sovereign.notEnough', { available: fmt(available) })
}

/** The contract as it stood when the firm price was asked for: the firm price is compared against its estimate. */
export interface DealSnapshot {
  flow: OptionFlow
  terms: OptionTerms
  indicative: bigint | null
  spotCents: number | null
  surfaceUnavailable: boolean
}

interface ContractCopy {
  recap: string
  disclosure: Disclosure
  ack: string
  /** How it ends at the two prices that matter, Bitcoin first. */
  ends: [string, string][]
}

/**
 * The contract in the holder's own numbers: the recap, the three answers, the
 * acknowledgement and the two end rows. `paid` is the premium as it should read,
 * an estimate on Choose and the firm figure once there is one.
 */
export function contractCopy(
  flow: OptionFlow,
  terms: OptionTerms,
  premium: bigint,
  paid: string,
  spotCents: number | null,
  btc: (sats: bigint) => string,
): ContractCopy {
  const date = formatExpiryShort(terms.expiry)
  const strike = formatUsdCents(terms.strike)
  const floor = formatUsdCents(terms.floor)
  const back = (sats: bigint) =>
    sats > 0n ? t('sovereign.amountBack', { amount: btc(sats) }) : t('sovereign.nothingBack')
  if (flow === 'protect') {
    const amount = btc(terms.notional)
    return {
      recap: t('sovereign.recapProtect', { amount, date, strike, floor }),
      disclosure: {
        lose: t('sovereign.loseProtect', { paid }),
        when: t('sovereign.whenProtect', { strike }),
        falls: t('sovereign.fallsProtect', { date, strike, amount, floor }),
      },
      ack: t('sovereign.ackProtect', { paid, strike, date }),
      ends: [
        [t('sovereign.endsAbove', { price: strike }), t('sovereign.nothingPaid')],
        [
          t('sovereign.endsAtOrUnder', { price: floor }),
          t('sovereign.toYou', { amount: btc(clientAt(terms, terms.floor)) }),
        ],
      ],
    }
  }
  const amount = btc(terms.collateral)
  const when = t('sovereign.whenEarn', { date })
  if (flow === 'cap') {
    const most = formatUsdCompact(valueAt(terms, premium, terms.strike, spotCents ?? terms.strike).with)
    return {
      recap: t('sovereign.recapCap', { amount, date, strike }),
      disclosure: {
        lose: t('sovereign.loseCap', { strike, most }),
        when,
        falls: t('sovereign.fallsCap', { amount, paid }),
      },
      ack: t('sovereign.ackCap', { amount, date, strike }),
      ends: [
        [
          t('sovereign.endsAtOrBelow', { price: strike }),
          t('sovereign.allBack', { amount: btc(clientAt(terms, terms.strike)) }),
        ],
        [t('sovereign.endsAbove', { price: strike }), t('sovereign.worthAtMost', { amount: most })],
      ],
    }
  }
  return {
    recap: t('sovereign.recapCarry', { amount, date, strike }),
    disclosure: {
      lose: t('sovereign.loseCarry', { amount, strike }),
      when,
      falls: t('sovereign.fallsCarry', { strike, date, paid }),
    },
    ack: t('sovereign.ackCarry', { amount, date, strike }),
    ends: [
      [
        t('sovereign.endsAtOrAbove', { price: strike }),
        t('sovereign.allBack', { amount: btc(clientAt(terms, terms.strike)) }),
      ],
      [t('sovereign.endsAtOrUnder', { price: floor }), back(clientAt(terms, terms.floor))],
    ],
  }
}

/**
 * Runs a payoff calculation that may refuse terms it cannot price (a recovered
 * position with a malformed cap, say), so one odd position never takes the screen down.
 */
export function safely<T>(fn: () => T, fallback: T): T {
  try {
    return fn()
  } catch {
    return fallback
  }
}
