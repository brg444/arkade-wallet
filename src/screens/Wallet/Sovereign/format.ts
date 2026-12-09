import { useContext } from 'react'
import { fromSatoshis, prettyFiatAmount, prettyNumber } from '../../../lib/format'
import { translate } from '../../../lib/i18n'
import type { SovereignErrorCode, SovereignRefusalCode } from '../../../lib/sovereign/adapter'
import { Currencies, Language, Unit } from '../../../lib/types'
import { ConfigContext } from '../../../providers/config'
import { FiatContext } from '../../../providers/fiat'

/**
 * Earn and Protect ship in English only, whatever language the wallet is set to: their
 * strings live in the English dictionary alone, and dates read in English too.
 */
export const t = (key: string, params?: Record<string, string | number>) => translate(Language.English, key, params)

/** Bitcoin in the wallet's unit, and money in its display currency (Bitcoin when it shows no fiat). */
export function useMoney() {
  const { config } = useContext(ConfigContext)
  const { toFiat } = useContext(FiatContext)
  const fiat = config.currency !== Currencies.BTC && toFiat(100_000_000) > 0
  const btc = (sats: bigint | number) => formatOptionBtc(sats, config.unit)
  // an estimate shows whole units, a firm price its cents
  const money = (sats: bigint | number, exact = false) =>
    fiat
      ? prettyFiatAmount(toFiat(Number(sats)), config.currency, {
          minimumFractionDigits: exact ? 2 : 0,
          maximumFractionDigits: exact ? 2 : 0,
        })
      : btc(sats)
  return { btc, money, unit: config.unit }
}

/**
 * Format cents as explicit USD (`$100,000`).
 * Sovereign option strikes and fixings are defined in BTC/USD by contract construction,
 * so strikes always render in explicit USD regardless of wallet display currency.
 */
export function formatUsdCents(cents: number | bigint): string {
  const num = Number(cents) / 100
  if (!Number.isFinite(num)) return '$—'
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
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

export function formatExpiryShort(unixSec: number): string {
  if (!unixSec) return '—'
  try {
    return new Intl.DateTimeFormat('en', {
      month: 'short',
      day: 'numeric',
    }).format(new Date(unixSec * 1000))
  } catch {
    return new Date(unixSec * 1000).toISOString().slice(5, 10)
  }
}

type Translator = (key: string, params?: Record<string, string | number>) => string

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
