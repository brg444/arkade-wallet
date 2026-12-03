import {
  AMOUNTS,
  CAPS,
  LIMITS,
  STRIKES,
  TENORS,
  UW_STRIKES,
  chanceBeyond,
  clientBitcoinAt,
  flowTerms,
  indicativePremium,
  premiumRate,
  valueAt,
  yieldRange,
  type FlowPicks,
  type OptionFlow,
  type OptionTerms,
  type SurfacePoint,
} from '../../../lib/sovereign/adapter'

/** One question in a flow: how much, until when, then the one or two prices the contract turns on. */
export type StepKind = 'amount' | 'date' | 'near' | 'far'

export const FLOW_STEPS: Record<OptionFlow, StepKind[]> = {
  cap: ['amount', 'date', 'near'],
  carry: ['amount', 'date', 'near', 'far'],
  protect: ['amount', 'date', 'near', 'far'],
}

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
  vol: number | null
  /** What an Earn contract pays up front, as a share of the Bitcoin locked, and the days it runs. */
  share: number | null
  days: number | null
  chance: number | null
}

/**
 * What a set of picks would be worth at today's market: the contract terms, the
 * desk's indicative premium, what it pays for the term and how likely the price that
 * matters is to be crossed. Terms fall back to a nominal $100,000 until the
 * first price arrives so the flow can still be walked.
 */
export function estimate(flow: OptionFlow, picks: FlowPicks, market: Market, level: 'near' | 'far' = 'near'): Estimate {
  const spot = market.spotCents ?? 10_000_000
  const terms = flowTerms(flow, picks, spot, market.now)
  const live = market.spotCents && market.surface && market.surface.length > 0 ? market.surface : null
  const ind = live ? indicativePremium(terms, spot, live, market.now) : null
  const premium = ind?.premium ?? null
  const rate = premium !== null && isEarnFlow(flow) ? premiumRate(terms, premium, market.now) : null
  const chance =
    live && market.spotCents
      ? chanceBeyond({
          levelCents: level === 'far' ? terms.floor : terms.strike,
          above: flow === 'cap',
          spotCents: market.spotCents,
          points: live,
          expiry: terms.expiry,
          now: market.now,
        })
      : null
  return { terms, premium, vol: ind?.vol ?? null, share: rate?.term ?? null, days: rate?.days ?? null, chance }
}

export interface ShareRange {
  lo: number
  hi: number
  loSats: bigint
  hiSats: bigint
}

/**
 * The least and most an Earn flow pays up front across the price choices still
 * open, as a share of the Bitcoin locked. Every choice in the sweep runs for the
 * same days on the same amount, so the client's ordering by yearly rate is also
 * the ordering by payout.
 */
export function earnShareRange(
  flow: 'cap' | 'carry',
  picks: FlowPicks,
  ctx: { spot: number | null; points: SurfacePoint[] | null; now: number },
  fixedNear?: number,
): ShareRange | null {
  const range = yieldRange(flow, picks, ctx, fixedNear)
  if (!range || picks.amount <= 0n) return null
  const locked = Number(picks.amount)
  return {
    lo: (Number(range.loSats) / locked) * 100,
    hi: (Number(range.hiSats) / locked) * 100,
    loSats: range.loSats,
    hiSats: range.hiSats,
  }
}

export interface Scenario {
  priceCents: number
  /** Change from today's price, in percent. */
  move: number
  btc: bigint
  usd: number
  holdUsd: number
}

/**
 * Four prices that show how the contract pays: one on each side of every price it
 * turns on, so each part of the payout is shown once.
 */
export function scenarios(terms: OptionTerms, premium: bigint, spotCents: number | null): Scenario[] {
  const anchor = spotCents && spotCents > 0 ? spotCents : terms.strike
  const round = (cents: number) => Math.max(100_000, Math.round(cents / 100_000) * 100_000)
  let prices: number[]
  if (terms.side === 0 && terms.kind === 0) {
    prices = [anchor * 0.8, Math.min(anchor, terms.strike * 0.97), terms.strike, terms.strike * 1.15]
  } else {
    const floor = terms.floor > 0 ? terms.floor : terms.strike * 0.5
    prices = [Math.max(anchor, terms.strike * 1.05), terms.strike, (terms.strike + floor) / 2, floor * 0.85]
  }
  const seen = new Set<number>()
  return prices
    .map(round)
    .filter((p) => (seen.has(p) ? false : (seen.add(p), true)))
    .sort((a, b) => b - a)
    .map((priceCents) => {
      const value = valueAt(terms, premium, priceCents, spotCents ?? undefined)
      return {
        priceCents,
        move: ((priceCents - anchor) / anchor) * 100,
        btc: clientBitcoinAt(terms, premium, priceCents),
        usd: value.with,
        holdUsd: value.without,
      }
    })
}

export interface BalanceBreakdown {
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

/**
 * The pieces of a sentence template, with `{name}` placeholders kept as their own
 * parts. Each piece carries its offset in the template as a key, since the same
 * words can come twice (`até … até`).
 */
export function templateParts(template: string): { key: string; text?: string; slot?: string }[] {
  const out: { key: string; text?: string; slot?: string }[] = []
  let last = 0
  for (const match of template.matchAll(/\{(\w+)\}/g)) {
    if (match.index! > last) out.push({ key: `t${last}`, text: template.slice(last, match.index) })
    out.push({ key: `s${match.index}`, slot: match[1] })
    last = match.index! + match[0].length
  }
  if (last < template.length) out.push({ key: `t${last}`, text: template.slice(last) })
  return out
}

/** The deal as it stood when the person asked to see it: the firm price is compared against this estimate. */
export interface DealSnapshot {
  flow: OptionFlow
  picks: FlowPicks
  terms: OptionTerms
  indicative: { premium: bigint; vol: number } | null
  spotCents: number | null
  surfaceUnavailable: boolean
  createdAt: number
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
