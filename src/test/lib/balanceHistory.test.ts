import { describe, expect, it } from 'vitest'
import { balanceHistory, satsDelta, type PricePoint } from '../../lib/balanceHistory'
import type { Tx } from '../../lib/types'

const tx = (type: string, amount: number, atS: number, extra: Partial<Tx> = {}): Tx => ({
  amount,
  boardingTxid: '',
  createdAt: atS,
  explorable: undefined,
  preconfirmed: false,
  redeemTxid: '',
  roundTxid: '',
  settled: true,
  type,
  ...extra,
})

describe('satsDelta', () => {
  it('adds receives and takes away sends and exits', () => {
    expect(satsDelta(tx('received', 500, 1))).toBe(500)
    expect(satsDelta(tx('sent', 200, 1))).toBe(-200)
    expect(satsDelta(tx('exit', 300, 1))).toBe(-300)
  })

  // the shape activityHistory and swapDisplay give a swap: the Bitcoin leg is asset `btc`, ticker `sats`
  const swap = (from: 'btc' | 'usd', status: string) =>
    tx('swap', 0, 1, {
      assetSwap: {
        fromAssetId: from === 'btc' ? 'btc' : undefined,
        fromTicker: from === 'btc' ? 'sats' : 'USD',
        fromAmount: BigInt(1_000),
        toAssetId: from === 'btc' ? undefined : 'btc',
        toTicker: from === 'btc' ? 'USD' : 'sats',
        toAmount: BigInt(700),
        status: status as never,
      },
    })

  it('counts a swap on its Bitcoin side, the leg whose asset is btc', () => {
    expect(satsDelta(swap('btc', 'completed'))).toBe(-1_000)
    expect(satsDelta(swap('usd', 'completed'))).toBe(700)
  })

  it('takes the sats a pending swap sends at once and adds the sats it receives only when it completes', () => {
    expect(satsDelta(swap('btc', 'pending'))).toBe(-1_000)
    expect(satsDelta(swap('usd', 'pending'))).toBe(0)
  })

  it('counts nothing for a swap that gave the sats back', () => {
    for (const status of ['failed', 'cancelled', 'refunded']) {
      expect(satsDelta(swap('btc', status))).toBe(0)
      expect(satsDelta(swap('usd', status))).toBe(0)
    }
  })

  it('counts nothing for a refunded Lightning send or a Lightning receive that never arrived', () => {
    expect(satsDelta(tx('sent', 400, 1, { lnSwap: { outcome: 'refunded' } }))).toBe(0)
    expect(satsDelta(tx('sent', 400, 1, { lnSwap: { outcome: 'pending' } }))).toBe(-400)
    expect(satsDelta(tx('received', 400, 1, { lnSwap: { outcome: 'pending' } }))).toBe(0)
    expect(satsDelta(tx('received', 400, 1, { lnSwap: { outcome: 'lost' } }))).toBe(0)
  })

  it('ignores asset-only rows', () => {
    expect(satsDelta(tx('received', 0, 1, { assets: [{ assetId: 'a', amount: BigInt(5) }] }))).toBe(0)
  })
})

describe('balanceHistory', () => {
  const prices: PricePoint[] = [
    [1_000_000, 50_000],
    [2_000_000, 60_000],
    [3_000_000, 80_000],
    [4_000_000, 100_000],
  ]

  it('walks back from today, undoing each row after a point before pricing it', () => {
    const txs = [tx('received', 1e8, 1_500), tx('sent', 5e7, 2_500), tx('received', 2e7, 3_500)]
    // today: 1 - 0.5 + 0.2 = 0.7 BTC
    const out = balanceHistory(txs, 7e7, prices)
    expect(out.map((p) => p.sats)).toEqual([0, 1e8, 5e7, 7e7])
    expect(out.map((p) => Math.round(p.usd))).toEqual([0, 60_000, 40_000, 70_000])
    expect(out.map((p) => p.at)).toEqual([1_000_000, 2_000_000, 3_000_000, 4_000_000])
  })

  it('never goes below zero when history is incomplete', () => {
    const out = balanceHistory([tx('received', 2e8, 3_500)], 1e8, prices)
    expect(out[0].sats).toBe(0)
  })

  it('returns nothing without prices', () => {
    expect(balanceHistory([tx('received', 1, 1)], 1, [])).toEqual([])
  })
})
