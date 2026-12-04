import { fromSatoshis, prettyNumber } from '../../../lib/format'
import type {
  OptionKind,
  OptionSide,
  SovereignErrorCode,
  SovereignRefusalCode,
  Status,
} from '../../../lib/sovereign/adapter'
import { Unit } from '../../../lib/types'
import type { GlyphName } from '../../../icons/Glyph'

/**
 * Format cents as explicit USD (`$100,000` or `$100,000.50`).
 * Sovereign option strikes and fixings are defined in BTC/USD by contract construction,
 * so strikes always render in explicit USD regardless of wallet display currency.
 */
export function formatUsdCents(cents: number | bigint, showCents = false): string {
  const num = Number(cents) / 100
  if (!Number.isFinite(num)) return '$—'
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: showCents ? 2 : 0,
    maximumFractionDigits: showCents ? 2 : 0,
  }).format(num)
}

export function formatUsdCompact(dollars: number): string {
  if (!Number.isFinite(dollars)) return '$—'
  if (Math.abs(dollars) >= 1_000) {
    return `$${Math.round(dollars).toLocaleString('en-US')}`
  }
  return `$${dollars.toFixed(0)}`
}

/** Format satoshis in the user's preferred wallet Bitcoin unit (`BTC`, `sats`, or `₿`). */
export function formatOptionBtc(sats: bigint | number, unit: Unit = Unit.BTC): string {
  const n = Number(sats)
  if (!Number.isFinite(n)) return '—'
  if (unit === Unit.SATS) return `${prettyNumber(Math.round(n), 0)} sats`
  if (unit === Unit.BIP177) return `₿${prettyNumber(Math.round(n), 0)}`
  const btc = fromSatoshis(n)
  const decimals = Math.abs(btc) >= 1 ? 4 : Math.abs(btc) >= 0.01 ? 5 : 6
  const formatted = btc.toLocaleString('en-US', {
    minimumFractionDigits: 0,
    maximumFractionDigits: decimals,
  })
  return `${formatted} BTC`
}

/** 0.04% · 1.3% · 18%: what a contract pays for its term, as a share of the Bitcoin locked. */
export function formatShare(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '—'
  if (value < 0.1) return `${value.toFixed(2)}%`
  if (value < 10) return `${value.toFixed(1).replace(/\.0$/, '')}%`
  return `${Math.round(value)}%`
}

/** "1.2 to 2.8%" through the given template, or one figure when both ends round the same. */
export function formatShareRange(lo: number, hi: number, range: (lo: string, hi: string) => string): string {
  const a = formatShare(lo)
  const b = formatShare(hi)
  return a === b ? b : range(a.replace(/%$/, ''), b)
}

export function formatPercent(value: number): string {
  if (!Number.isFinite(value)) return '—'
  if (value < 1 && value > 0) return '<1%'
  if (value > 99 && value < 100) return '>99%'
  return `${Math.round(value)}%`
}

export function formatExpiryDate(unixSec: number, locale = 'en'): string {
  if (!unixSec) return '—'
  try {
    return new Intl.DateTimeFormat(locale, {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    }).format(new Date(unixSec * 1000))
  } catch {
    return new Date(unixSec * 1000).toISOString().slice(0, 10)
  }
}

export function formatExpiryShort(unixSec: number, locale = 'en'): string {
  if (!unixSec) return '—'
  try {
    return new Intl.DateTimeFormat(locale, {
      month: 'short',
      day: 'numeric',
    }).format(new Date(unixSec * 1000))
  } catch {
    return new Date(unixSec * 1000).toISOString().slice(5, 10)
  }
}

export function formatCountdownMmSs(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds))
  const m = Math.floor(s / 60)
  const r = s % 60
  return `${m}:${String(r).padStart(2, '0')}`
}

export function formatShortTxid(txid: string): string {
  if (!txid) return '—'
  if (txid.length <= 16) return txid
  return `${txid.slice(0, 8)}…${txid.slice(-8)}`
}

type Translator = (key: string, params?: Record<string, string | number>) => string

/** Localized strategy label covering all 5 Sovereign option kinds (including recovered kind 2/3 vaults). */
export function strategyLabel(t: Translator, side: OptionSide, kind: OptionKind): string {
  if (side === 0) {
    if (kind === 0) return t('sovereign.strategyCap')
    if (kind === 1 || kind === 4) return t('sovereign.strategyCarry')
    if (kind === 2) return t('sovereign.strategyPutSpreadWrite')
    return t('sovereign.strategyUpsideWrite')
  }
  if (kind === 3) return t('sovereign.strategyUpside')
  if (kind === 0) return t('sovereign.strategyCallBuy')
  return t('sovereign.strategyProtect')
}

/** What a contract covers in a few words, as the repo titles a position: "0.1 BTC up to $109,500". */
export function termsLine(
  t: Translator,
  side: OptionSide,
  kind: OptionKind,
  amount: string,
  strike: string,
  floor: string,
): string {
  if (side === 0 && kind === 0) return t('sovereign.termsUpTo', { amount, strike })
  if (kind === 3) return t('sovereign.termsFromTo', { amount, strike, floor })
  return t('sovereign.termsBelow', { amount, strike })
}

/** The icon a strategy wears in lists and headers. */
export function strategyGlyph(side: OptionSide, kind: OptionKind): GlyphName {
  if (side === 1) return kind === 3 || kind === 0 ? 'trendUp' : 'shield'
  return kind === 0 || kind === 3 ? 'trendUp' : 'trendDown'
}

/** A price's distance from today, signed: `+15%`, `−10%`, or `today` at zero. */
export function formatMove(pct: number): string {
  const r = Math.round(pct)
  if (r === 0) return '±0%'
  return r > 0 ? `+${r}%` : `−${Math.abs(r)}%`
}

export function statusLabel(t: Translator, status: Status): string {
  switch (status) {
    case 'checking':
      return t('sovereign.statusChecking')
    case 'sending':
      return t('sovereign.statusSending')
    case 'deposited':
      return t('sovereign.statusDeposited')
    case 'missed':
      return t('sovereign.statusMissed')
    case 'lapsed':
      return t('sovereign.statusLapsed')
    case 'returned':
      return t('sovereign.statusReturned')
    case 'active':
      return t('sovereign.statusActive')
    case 'fixing':
      return t('sovereign.statusFixing')
    case 'settled':
      return t('sovereign.statusSettled')
    case 'refunded':
      return t('sovereign.statusRefunded')
  }
}

export function refusalMessage(t: Translator, code: SovereignRefusalCode): string {
  switch (code) {
    case 'collateral':
      return t('sovereign.refusalCollateral')
    case 'expiry':
      return t('sovereign.refusalExpiry')
    case 'limit':
      return t('sovereign.refusalLimit')
    case 'premium':
    case 'unquotable':
      return t('sovereign.refusalUnquotable')
    case 'spot_unavailable':
    case 'deribit_unavailable':
    case 'oracle_stale':
      return t('sovereign.refusalMarket')
    case 'oracle':
    case 'oracle_mismatch':
    case 'backup_key':
    case 'user_script':
    case 'desk_script':
      return t('sovereign.refusalConfig')
    case 'draining':
    case 'float_short':
    case 'exposure':
    case 'desk_busy':
      return t('sovereign.refusalLiquidity')
    case 'rate_limit':
    case 'too_many_open_quotes':
      return t('sovereign.refusalRateLimit')
    case 'no_answer':
      return t('sovereign.refusalNoAnswer')
    default:
      return t('sovereign.refusalUnknown')
  }
}

export function errorMessage(t: Translator, code: SovereignErrorCode): string {
  switch (code) {
    case 'no_coin':
      return t('sovereign.errorNoCoin')
    case 'invalid_signature':
      return t('sovereign.errorInvalidSignature')
    case 'already_spent':
      return t('sovereign.errorAlreadySpent')
    case 'unrolled':
      return t('sovereign.errorUnrolled')
    case 'script_refused_settle':
      return t('sovereign.errorSettleRefused')
    case 'script_refused_refund':
      return t('sovereign.errorRefundRefused')
    case 'script_refused_cancel':
      return t('sovereign.errorCancelRefused')
    case 'script_refused_reboard':
      return t('sovereign.errorReboardRefused')
    case 'network':
      return t('sovereign.errorNetwork')
    default:
      return t('sovereign.errorUnknown')
  }
}
