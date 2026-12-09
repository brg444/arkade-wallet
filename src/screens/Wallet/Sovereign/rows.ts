import type { ContractRowData, ContractStatus } from '../../../components/Contract'
import type { OptionFlow } from '../../../lib/sovereign/adapter'
import { SOVEREIGN_FIX_EXPIRY_LAG_S, type WalletSovereignPosition } from '../../../lib/sovereign/storage'
import { formatExpiryShort, formatOptionBtc, formatUsdCents, t } from './format'

/** The writer's side is Earn; the holder's is Protect. */
export const isEarnPosition = (pos: Pick<WalletSovereignPosition, 'side'>): boolean => pos.side === 0

/** The flow a position reads as; recovered kinds read as the nearest one. */
export const flowOf = (pos: Pick<WalletSovereignPosition, 'side' | 'kind'>): OptionFlow =>
  pos.side === 1 ? 'protect' : pos.kind === 0 || pos.kind === 3 ? 'cap' : 'carry'

/** What the holder can do with a position right now (the void window mirrors the client's 24 hours). */
export function actionsFor(pos: WalletSovereignPosition, nowSec: number) {
  const fixing = pos.status === 'fixing'
  return {
    cancel: Boolean(pos.refundable && pos.intentAddress),
    settle: fixing && nowSec >= pos.expiry + SOVEREIGN_FIX_EXPIRY_LAG_S,
    refundVoid: fixing && nowSec >= pos.expiry + (pos.voidAfter || 86_400),
    reboard: Boolean(pos.unrolled),
  }
}

/** Every position state as one of the six contract statuses. */
export function contractStatus(pos: WalletSovereignPosition, nowSec: number): ContractStatus {
  const can = actionsFor(pos, nowSec)
  if (can.cancel || can.refundVoid || can.reboard) return 'action'
  if (pos.status === 'settled') return 'settled'
  if (pos.status === 'returned' || pos.status === 'refunded' || pos.status === 'lapsed') {
    return 'returned'
  }
  if (pos.status === 'fixing' || (pos.status === 'active' && nowSec >= pos.expiry)) return 'settling'
  if (pos.status === 'active') return 'open'
  return 'waiting'
}

/** The Bitcoin a position is about: what Earn locks, what Protect covers. */
export const positionAmount = (pos: WalletSovereignPosition): bigint =>
  BigInt(isEarnPosition(pos) ? pos.collateral : pos.notional || pos.collateral)

export function positionTitle(pos: WalletSovereignPosition): string {
  const strike = formatUsdCents(BigInt(pos.strike))
  if (pos.side === 1 && (pos.kind === 0 || pos.kind === 3)) return t('sovereign.rowUpside', { strike })
  const flow = flowOf(pos)
  if (flow === 'cap') return t('sovereign.rowCap', { strike })
  if (flow === 'carry') return t('sovereign.rowCarry', { strike })
  return t('sovereign.rowProtect', { strike })
}

export function sovereignRow(pos: WalletSovereignPosition, nowSec: number): ContractRowData {
  const status = contractStatus(pos, nowSec)
  const amount = formatOptionBtc(positionAmount(pos))
  const date = formatExpiryShort(pos.expiry)
  return {
    id: pos.rfqId,
    icon: isEarnPosition(pos) ? 'layers' : 'shield',
    title: positionTitle(pos),
    sub:
      status === 'settled' || status === 'returned'
        ? t('sovereign.rowEnded', { amount, date })
        : t('sovereign.rowUntil', { amount, date }),
    status,
    endsAt: pos.expiry,
  }
}
