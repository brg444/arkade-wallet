import type { ContractRowData, ContractStatus } from '../../../../components/Contract'
import { nclCapCents, nclRepaymentCents, type NclPositionRecord } from '../../../../lib/usdc/ncl'
import type { NclCatalogEntry } from '../../../../lib/usdc/nclLive'

/**
 * Borrow dollars: the tokenized non-callable series (NCL V1) shown as a Bitcoin-backed loan.
 * The Long side is the loan: the borrower locks Bitcoin, gets the dollars today and gets back
 * whatever the Bitcoin is worth above the repayment at maturity, up to the cap when there is one.
 * Ships in English only, like the other contract features.
 */

const DAY = 86_400

export const fill = (template: string, values: Record<string, string | number>) =>
  Object.entries(values).reduce((out, [key, value]) => out.split(`{${key}}`).join(String(value)), template)

export const dollars = (cents: bigint | number, exact = true) => {
  const value = Number(cents) / 100
  return `$${value.toLocaleString('en-US', {
    minimumFractionDigits: exact ? 2 : 0,
    maximumFractionDigits: exact ? 2 : 0,
  })}`
}

/** A round dollar price, shortened on buttons and pills ($80,000 → $80k). */
export const shortPrice = (cents: bigint | number) => {
  const value = Number(cents) / 100
  return value >= 1000 && value % 1000 === 0 ? `$${value / 1000}k` : dollars(cents, false)
}

/** A rate as a percentage; a desk can price a capped loan at or below zero, shown as 0.0%. */
export const percent = (ratio: number) => `${(Math.max(0, ratio) * 100).toFixed(1)}%`

/** Bitcoin with up to four decimals for estimates, every sat once a figure is firm. */
export const bitcoin = (sats: bigint | number, exact = false) => {
  const value = Number(sats) / 1e8
  const text = exact ? value.toFixed(8) : value.toFixed(4)
  return `${text.replace(/\.?0+$/, '') || '0'} BTC`
}

const longDay = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
const shortDay = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' })
export const dayLong = (unixSec: number) => longDay.format(unixSec * 1000)
export const dayShort = (unixSec: number) => shortDay.format(unixSec * 1000)

/** How long a loan runs, in months once it passes three weeks, otherwise in days. */
export const durationLabel = (expiry: number, fromSec: number) => {
  const days = Math.max(1, Math.round((expiry - fromSec) / DAY))
  if (days < 21) return `${days} day${days === 1 ? '' : 's'}`
  const months = Math.max(1, Math.round(days / 30.44))
  return `${months} month${months === 1 ? '' : 's'}`
}

export const loanDays = (pos: Pick<NclPositionRecord, 'createdAt' | 'expiry'>) =>
  Math.max(1, Math.round((pos.expiry - pos.createdAt) / DAY))

/** The simple annual rate a loan costs: what is repaid over what was borrowed, per year. */
export const simpleApr = (loanCents: bigint, repayCents: bigint, days: number) =>
  loanCents > BigInt(0) && days > 0 ? ((Number(repayCents) - Number(loanCents)) / Number(loanCents)) * (365 / days) : 0

export interface LoanTerms {
  lockedSats: bigint
  loanCents: bigint
  repayCents: bigint
  /** The most the locked Bitcoin counts for at maturity (Strike 2 × the Bitcoin locked), null when uncapped. */
  capCents: bigint | null
  strike1Cents: bigint
  strike2Cents: bigint
}

export const loanTerms = (pos: NclPositionRecord, lockedSats?: bigint): LoanTerms => {
  const locked = lockedSats ?? BigInt(pos.btcNotionalSats)
  const strike1 = BigInt(pos.strike1Cents)
  const strike2 = BigInt(pos.strike2Cents)
  return {
    lockedSats: locked,
    loanCents: BigInt(pos.loanAmountCents),
    repayCents: nclRepaymentCents(locked, strike1),
    capCents: nclCapCents(locked, strike2),
    strike1Cents: strike1,
    strike2Cents: strike2,
  }
}

/**
 * The closing price a loan settled at: the quorum price the redemption recorded when there is one.
 * Older records only hold the payout, and the vault pays the Long side q·(S−K1)/S below the cap
 * and q·(K2−K1)/S above it, so one payout can come from a price on either side of the cap; the
 * fallback reads it as below the cap whenever that price is consistent. Display only.
 */
export const impliedClose = (
  terms: LoanTerms,
  payoutSats: bigint,
  settlementCents?: bigint,
): { closeCents: number; aboveCap: boolean } | null => {
  const k1 = Number(terms.strike1Cents)
  const k2 = Number(terms.strike2Cents)
  if (settlementCents !== undefined && settlementCents > BigInt(0)) {
    const close = Number(settlementCents)
    return { closeCents: close, aboveCap: k2 > 0 && close > k2 }
  }
  const q = Number(terms.lockedSats)
  const paid = Number(payoutSats)
  if (!(q > 0) || !(paid > 0) || paid >= q) return null
  const below = (q * k1) / (q - paid)
  if (k2 <= 0 || below <= k2) return { closeCents: below, aboveCap: false }
  return { closeCents: (q * (k2 - k1)) / paid, aboveCap: true }
}

/** The wallet's six status words, from the stored record. */
export const loanStatus = (pos: NclPositionRecord, nowSec: number): ContractStatus => {
  switch (pos.status) {
    case 'open':
      return nowSec < pos.expiry ? 'open' : 'settling'
    case 'exited':
    case 'redeemed':
      return 'settled'
    case 'cancelled':
      return 'returned'
    case 'recovery_needed':
      return 'action'
    case 'funding_attempted':
      return pos.error || nowSec >= pos.deadline ? 'action' : 'waiting'
    case 'exiting':
      return pos.error || (pos.exitDeadline && nowSec >= pos.exitDeadline) ? 'action' : 'waiting'
    case 'cancelling':
      return 'waiting'
  }
}

/** One loan in the contracts list and on Home. */
export const loanRow = (pos: NclPositionRecord, nowSec: number): ContractRowData => {
  const status = loanStatus(pos, nowSec)
  const terms = loanTerms(pos)
  return {
    id: `ncl:${pos.id}`,
    icon: 'dollar',
    title: `${dollars(terms.loanCents, false)} loan`,
    sub:
      status === 'open' || status === 'waiting'
        ? `Repay ${dollars(terms.repayCents)} by ${dayShort(pos.expiry)}`
        : `Due ${dayLong(pos.expiry)}`,
    status,
    endsAt: pos.expiry,
  }
}

/** A loan on offer: one series, what it asks to lock for the amount, and its rate. */
export interface LockOption {
  entry: NclCatalogEntry
  lockSats: bigint
  apr: number
}

export interface DurationOption {
  expiry: number
  label: string
}

/** The standard dates on offer, nearest first, at most three, one per label. */
export const durationOptions = (entries: NclCatalogEntry[], nowSec: number, max = 3): DurationOption[] => {
  const expiries = [...new Set(entries.map((e) => Number(e.series.expiry)))]
    .filter((expiry) => expiry > nowSec + 3_600)
    .sort((a, b) => a - b)
  const out: DurationOption[] = []
  const seen = new Set<string>()
  for (const expiry of expiries) {
    const label = durationLabel(expiry, nowSec)
    if (seen.has(label)) continue
    seen.add(label)
    out.push({ expiry, label })
    if (out.length === max) break
  }
  return out
}

/** What the series asks to lock for this many dollars, from its best indicative price per Bitcoin. */
export const lockFor = (entry: NclCatalogEntry, loanCents: bigint): bigint | null => {
  const per = entry.bestIndicative?.advanceCentsPerBtc
  if (!per || per <= BigInt(0) || loanCents <= BigInt(0)) return null
  return (loanCents * BigInt(100_000_000) + per - BigInt(1)) / per
}

/** The cap on offer for a date: the most common Strike 2 among its capped series, lowest first. */
export const capFor = (entries: NclCatalogEntry[], expiry: number): bigint | null => {
  const counts = new Map<bigint, number>()
  for (const e of entries) {
    if (Number(e.series.expiry) !== expiry || e.series.strike2 <= BigInt(0)) continue
    counts.set(e.series.strike2, (counts.get(e.series.strike2) ?? 0) + 1)
  }
  let best: bigint | null = null
  for (const [strike2, count] of counts) {
    const bestCount = best === null ? -1 : counts.get(best)!
    if (count > bestCount || (count === bestCount && best !== null && strike2 < best)) best = strike2
  }
  return best
}

/**
 * How much to lock, for a date and a cap (0 for keep all): the two series that lend the most
 * per Bitcoin, least Bitcoin first. Choosing one of them is choosing the loan's Strike 1.
 */
export const lockOptions = (
  entries: NclCatalogEntry[],
  expiry: number,
  strike2: bigint,
  loanCents: bigint,
): LockOption[] => {
  const out: LockOption[] = []
  const strikes = new Set<bigint>()
  const pool = entries
    .filter((e) => Number(e.series.expiry) === expiry && e.series.strike2 === strike2 && e.bestIndicative)
    .sort((a, b) => Number(b.bestIndicative!.advanceCentsPerBtc - a.bestIndicative!.advanceCentsPerBtc))
  for (const entry of pool) {
    if (strikes.has(entry.series.strike1)) continue
    const lockSats = lockFor(entry, loanCents)
    if (lockSats === null) continue
    strikes.add(entry.series.strike1)
    out.push({ entry, lockSats, apr: entry.bestIndicative!.simpleApr })
    if (out.length === 2) break
  }
  return out
}

/** What comes back at maturity, in dollars, if Bitcoin closes at this price. */
export const backAt = (lockSats: bigint, strike1Cents: bigint, strike2Cents: bigint, closeCents: number) => {
  const k1 = Number(strike1Cents)
  const effective = strike2Cents > BigInt(0) ? Math.min(closeCents, Number(strike2Cents)) : closeCents
  return effective > k1 ? (Number(lockSats) / 1e8) * (effective - k1) : 0
}
