import type { ContractRowData, ContractStatus, Disclosure } from '../../../components/Contract'
import { prettyNumber } from '../../../lib/format'
import { translate } from '../../../lib/i18n'
import { PREDICT_VOID_AFTER, type PredictKind } from '../../../lib/predict/constants'
import { usdFromCents } from '../../../lib/predict/pricing'
import type { PredictPosition } from '../../../lib/predict/storage'
import { Language } from '../../../lib/types'

/** Predict ships in English only, whatever language the wallet is set to. */
export const t = (key: string, params?: Record<string, string | number>) => translate(Language.English, key, params)

export function formatClockTime(unixSec: number): string {
  return new Date(unixSec * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

export function formatSats(sats: bigint | number | string): string {
  return `${prettyNumber(Number(sats))} sats`
}

/** A whole-dollar gap reads cleaner than cents once it is past a dollar. */
export function formatGap(cents: number): string {
  const abs = Math.abs(Math.round(cents))
  if (abs >= 100) return `$${prettyNumber(Math.round(abs / 100), 0)}`
  return usdFromCents(abs)
}

/** The contract in one sentence and its three answers, in the holder's own numbers. */
export function predictTerms(
  kind: PredictKind,
  lineCents: number | bigint,
  expiry: number,
  stakeSats: bigint | string,
) {
  const vars = { line: usdFromCents(lineCents), time: formatClockTime(expiry), stake: formatSats(stakeSats) }
  const disclosure: Disclosure = {
    lose: t('predict.loseAnswer', vars),
    when: t('predict.whenAnswer', vars),
    falls: t(kind === 2 ? 'predict.fallsHigher' : 'predict.fallsLower', vars),
  }
  return { recap: t(kind === 2 ? 'predict.recapHigher' : 'predict.recapLower', vars), disclosure, vars }
}

/** A filled vault the desk has not settled a day after the close: the holder takes it back. */
export const pastVoid = (pos: PredictPosition, nowSec: number) =>
  pos.phase === 'filled' && nowSec >= pos.expiry + (pos.voidAfter || Number(PREDICT_VOID_AFTER))

/** Every stored phase onto the one status vocabulary the contract features share. */
export function predictStatus(pos: PredictPosition, nowSec: number): ContractStatus {
  switch (pos.phase) {
    case 'open':
    case 'funded':
      return 'waiting'
    case 'filled':
      return nowSec < pos.expiry ? 'open' : pastVoid(pos, nowSec) ? 'action' : 'settling'
    case 'expired':
      return pos.refundable ? 'action' : 'returned'
    case 'refunded':
      return 'returned'
    case 'settled':
      return 'settled'
  }
}

export function predictRow(pos: PredictPosition, nowSec: number): ContractRowData {
  return {
    id: pos.id,
    icon: pos.kind === 2 ? 'trendUp' : 'trendDown',
    title: t(pos.kind === 2 ? 'predict.callHigherShort' : 'predict.callLowerShort', {
      line: usdFromCents(BigInt(pos.strikeCents)),
    }),
    sub: t(nowSec < pos.expiry ? 'predict.rowCloses' : 'predict.rowClosed', { time: formatClockTime(pos.expiry) }),
    status: predictStatus(pos, nowSec),
    endsAt: pos.expiry,
  }
}
