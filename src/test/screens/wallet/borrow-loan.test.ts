import { describe, expect, it } from 'vitest'
import {
  backAt,
  capFor,
  durationLabel,
  durationOptions,
  impliedClose,
  lockFor,
  lockOptions,
  loanRow,
  loanStatus,
  loanTerms,
  percent,
  simpleApr,
} from '../../../screens/Wallet/Usdc/Borrow/model'
import { catalogEntry, DAY, in3m, NOW, sampleCatalog, samplePosition } from './borrowFixtures'

describe('Borrow loan maths', () => {
  it('labels durations in months past three weeks and in days below', () => {
    expect(durationLabel(NOW + 7 * DAY, NOW)).toBe('7 days')
    expect(durationLabel(NOW + 30 * DAY, NOW)).toBe('1 month')
    expect(durationLabel(NOW + 105 * DAY, NOW)).toBe('3 months')
    expect(durationLabel(NOW + 180 * DAY, NOW)).toBe('6 months')
  })

  it('offers the nearest three standard dates, one per label, never one that has passed', () => {
    const catalog = [...sampleCatalog(), catalogEntry('old', NOW - DAY, 2_000_000, 0, 2_000_000, 0.1)]
    expect(durationOptions(catalog, NOW).map((d) => d.label)).toEqual(['1 month', '3 months', '6 months'])
  })

  it('rounds the Bitcoin to lock up, so the loan is always covered', () => {
    expect(lockFor(sampleCatalog()[0]!, BigInt(100_000))).toBe(BigInt(4_400_001))
  })

  it('lists the two series that lend the most per Bitcoin first, one per Strike 1', () => {
    const options = lockOptions(sampleCatalog(), NOW + 105 * DAY, BigInt(0), BigInt(100_000))
    expect(options.map((o) => o.entry.series.seriesId)).toEqual(['u0-105', 'u1-105'])
    expect(options[0]!.lockSats < options[1]!.lockSats).toBe(true)
    const capped = lockOptions(sampleCatalog(), NOW + 105 * DAY, BigInt(8_000_000), BigInt(100_000))
    expect(capped.map((o) => o.entry.series.seriesId)).toEqual(['c0-105', 'c1-105'])
  })

  it('finds the cap on offer for a date, and none where every series keeps all gains', () => {
    expect(capFor(sampleCatalog(), NOW + 105 * DAY)).toBe(BigInt(8_000_000))
    expect(
      capFor(
        sampleCatalog().filter((e) => e.series.strike2 === BigInt(0)),
        NOW + 105 * DAY,
      ),
    ).toBeNull()
  })

  it('pays back what the locked Bitcoin is worth above the repayment, up to the cap', () => {
    const lock = BigInt(4_373_000)
    expect(backAt(lock, BigInt(2_340_000), BigInt(8_000_000), 2_000_000)).toBe(0)
    expect(Math.round(backAt(lock, BigInt(2_340_000), BigInt(8_000_000), 9_500_000))).toBe(247_512)
    expect(Math.round(backAt(lock, BigInt(2_340_000), BigInt(0), 9_500_000))).toBe(313_107)
  })

  it('works the closing price back out of a maturity payout, below and above the cap', () => {
    const terms = loanTerms(samplePosition())
    expect(terms.repayCents).toBe(BigInt(102_328))
    expect(terms.capCents).toBe(BigInt(349_840))
    // q·(S−K1)/S at S = $46,458 and q·(K2−K1)/S at S = $95,000
    const below = impliedClose(terms, BigInt(Math.floor((4_373_000 * (4_645_800 - 2_340_000)) / 4_645_800)))
    expect(below?.aboveCap).toBe(false)
    expect(Math.round(below!.closeCents / 100)).toBe(46_458)
    // Above the cap the payout alone is ambiguous, so the recorded quorum price decides.
    const abovePaid = BigInt(Math.floor((4_373_000 * (8_000_000 - 2_340_000)) / 9_500_000))
    expect(impliedClose(terms, abovePaid)?.aboveCap).toBe(false)
    const above = impliedClose(terms, abovePaid, BigInt(9_500_000))
    expect(above).toEqual({ closeCents: 9_500_000, aboveCap: true })
    expect(impliedClose(terms, BigInt(0))).toBeNull()
  })

  it('states the rate as simple APR over the loan’s own term', () => {
    expect(simpleApr(BigInt(100_000), BigInt(102_328), 105)).toBeCloseTo(0.081, 3)
    // A cap worth more than the interest prices the loan below zero; it reads as no interest
    expect(percent(simpleApr(BigInt(100_000), BigInt(99_950), 196))).toBe('0.0%')
  })

  it('maps the record to the wallet’s six status words and a loan row', () => {
    expect(loanStatus(samplePosition(), NOW)).toBe('open')
    expect(loanStatus(samplePosition(), in3m + 1)).toBe('settling')
    expect(loanStatus(samplePosition({ status: 'redeemed' }), NOW)).toBe('settled')
    expect(loanStatus(samplePosition({ status: 'cancelled' }), NOW)).toBe('returned')
    expect(loanStatus(samplePosition({ status: 'funding_attempted' }), NOW)).toBe('waiting')
    expect(loanStatus(samplePosition({ status: 'funding_attempted' }), NOW + 181)).toBe('action')
    const row = loanRow(samplePosition(), NOW)
    expect(row.id).toBe('ncl:q1')
    expect(row.title).toBe('$1,000 loan')
    expect(row.sub).toMatch(/^Repay \$1,023\.28 by /)
  })
})
