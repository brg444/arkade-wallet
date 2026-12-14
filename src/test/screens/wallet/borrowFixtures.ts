import type { NclCatalogEntry } from '../../../lib/borrow/live'
import { NCL_V1_PROGRAM_VERSION, type NclPositionRecord } from '../../../lib/borrow/types'

/** A fixed Borrow dollars catalog and loan record, priced like the retail mocks (spot $46,458). */
export const NOW = 1_796_000_000
export const DAY = 86_400

export const catalogEntry = (
  seriesId: string,
  expiry: number,
  strike1: number,
  strike2: number,
  advanceCentsPerBtc: number,
  apr: number,
  usd = true,
): NclCatalogEntry =>
  ({
    series: {
      seriesId,
      symbol: seriesId,
      expiry: BigInt(expiry),
      strike1: BigInt(strike1),
      strike2: BigInt(strike2),
      emergencyDelay: BigInt(30 * DAY),
    },
    deskUrls: ['https://desk.ncl.test'],
    bestIndicative: {
      openingLtv: 0.5,
      simpleApr: apr,
      advanceCentsPerBtc: BigInt(advanceCentsPerBtc),
      repaymentCentsPerBtc: BigInt(strike1),
      capCentsPerBtc: strike2 ? BigInt(strike2) : null,
      daysToMaturity: Math.round((expiry - NOW) / DAY),
      bestDeskUrl: 'https://desk.ncl.test',
    },
    usdAssetId: usd ? 'ab'.repeat(32) : null,
    usdDecimals: 6,
    spotCents: 4_645_800,
  }) as unknown as NclCatalogEntry

export const in3m = NOW + 105 * DAY
export const sampleCatalog = (now = NOW): NclCatalogEntry[] =>
  [30, 105, 180].flatMap((days) => {
    const expiry = now + days * DAY
    return [
      catalogEntry(`u0-${days}`, expiry, 2_340_000, 0, 2_272_727, 0.103),
      catalogEntry(`u1-${days}`, expiry, 1_850_000, 0, 1_818_182, 0.079),
      catalogEntry(`c0-${days}`, expiry, 2_340_000, 8_000_000, 2_286_760, 0.081),
      catalogEntry(`c1-${days}`, expiry, 1_850_000, 8_000_000, 1_830_000, 0.062),
    ]
  })

export const samplePosition = (over: Record<string, unknown> = {}): NclPositionRecord =>
  ({
    id: 'q1',
    programVersion: NCL_V1_PROGRAM_VERSION,
    seriesId: 'c0-105',
    symbol: 'NCL-2027-03-26-K23400-C80000',
    network: 'mutinynet',
    walletPubkey: 'aa'.repeat(32),
    deskUrl: 'https://desk.ncl.test',
    mmId: 'mm-a',
    payoutRail: 'usd',
    strike1Cents: '2340000',
    strike2Cents: '8000000',
    expiry: in3m,
    loanAmountCents: '100000',
    btcNotionalSats: '4373000',
    userPkHex: 'aa'.repeat(32),
    userPayoutKeyHex: 'aa'.repeat(32),
    emergencyDelay: 30 * DAY,
    deadline: NOW + 180,
    exitDelay: 2_048,
    status: 'open',
    createdAt: NOW,
    updatedAt: NOW,
    ...over,
  }) as unknown as NclPositionRecord
