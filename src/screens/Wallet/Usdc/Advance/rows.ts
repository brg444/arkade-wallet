import type { ContractRowData, ContractStatus, Disclosure } from '../../../../components/Contract'
import { translate } from '../../../../lib/i18n'
import { Language } from '../../../../lib/types'
import type { CollateralAdvancePositionRecord } from '../../../../lib/usdc/collateralAdvance'
import { needsCollateralAdvanceReconcile } from '../../../../lib/usdc/collateralAdvanceStorage'

/** Get dollars ships in English only, like the other contract features. */
export const t = (key: string, params?: Record<string, string | number>) => translate(Language.English, key, params)

/** A Bitcoin amount in BTC: three figures for estimates and lists, every sat once it is firm. */
export const btc = (sats: bigint | number | string, exact = false): string => {
  const value = Number(sats) / 1e8
  const formatted = exact
    ? value.toFixed(8).replace(/\.?0+$/, '')
    : Number(value.toPrecision(3))
        .toFixed(8)
        .replace(/\.?0+$/, '')
  return `${formatted} BTC`
}

/** Whole dollars for estimates, cents once a figure is firm. */
export const usd = (value: number, cents = false): string =>
  `$${value.toLocaleString('en-US', { minimumFractionDigits: cents ? 2 : 0, maximumFractionDigits: cents ? 2 : 0 })}`

const dayFormat = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
const timeFormat = new Intl.DateTimeFormat('en-US', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
export const day = (unixSec: number) => dayFormat.format(unixSec * 1000)
export const time = (unixSec: number) => timeFormat.format(unixSec * 1000)
export const daysUntil = (unixSec: number, nowSec: number) => Math.max(0, Math.round((unixSec - nowSec) / 86_400))

/** Bitcoin back at the end for a given price (kind 0 keeps every gain, kind 7 stops at the limit). */
export const backAtEnd = (
  terms: { collateralSats: bigint | string; strikeCents: number; limitCents: number },
  priceUsd: number,
): number => {
  const strikeUsd = terms.strikeCents / 100
  if (!(priceUsd > strikeUsd)) return 0
  const capUsd = terms.limitCents > 0 ? terms.limitCents / 100 : priceUsd
  const sats = (Number(terms.collateralSats) * (Math.min(priceUsd, capUsd) - strikeUsd)) / priceUsd
  return Math.max(0, Math.floor(sats))
}

/** The three answers in the holder's numbers; `kept` is what they got, as in "the $50". */
export const disclose = (terms: {
  locked: string
  kept: string
  expirySec: number
  strikeCents: number
  limitCents: number
}): Disclosure => ({
  lose:
    terms.limitCents > 0
      ? t('dollars.loseCapped', { btc: terms.locked, cap: usd(terms.limitCents / 100), kept: terms.kept })
      : t('dollars.lose', { btc: terms.locked, kept: terms.kept }),
  when: t('dollars.when', { date: day(terms.expirySec), time: time(terms.expirySec) }),
  falls: t('dollars.falls', { strike: usd(terms.strikeCents / 100) }),
})

/** Every stored position in exactly one of the six contract statuses. */
export const advanceStatus = (pos: CollateralAdvancePositionRecord, nowSec: number): ContractStatus => {
  switch (pos.status) {
    case 'filled':
      return nowSec < pos.expiry ? 'open' : 'settling'
    case 'settled':
    case 'closed':
      return 'settled'
    case 'cancelled':
      return needsCollateralAdvanceReconcile(pos, nowSec) ? 'waiting' : 'returned'
    case 'recovery_needed':
      return 'action'
    case 'cancelling':
      return 'waiting'
    case 'funding_attempted':
      return pos.error || nowSec >= pos.deadline ? 'action' : 'waiting'
  }
}

/** The record keeps the Bitcoin delivered, not the dollars it became, so USD positions read "Dollars". */
export const advanceTitle = (pos: CollateralAdvancePositionRecord) =>
  t('dollars.rowTitle', {
    got: pos.payoutMode === 'btc' ? btc(pos.payoutSats) : t('dollars.someDollars'),
    locked: btc(pos.collateralSats),
  })

export const advanceRow = (pos: CollateralAdvancePositionRecord, nowSec: number): ContractRowData => ({
  id: pos.rfqId,
  icon: 'dollar',
  title: advanceTitle(pos),
  sub: t('dollars.until', { date: day(pos.expiry) }),
  status: advanceStatus(pos, nowSec),
  endsAt: pos.expiry,
})
