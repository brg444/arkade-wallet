import { UNFUNDED_RECHECK_WINDOW_S, type CollateralAdvancePositionRecord } from './collateralAdvance'

/** Local index of Sovereign collateral-advance positions persisted strictly before funding. */
export const COLLATERAL_ADVANCE_POSITIONS_KEY = 'usdcCollateralAdvances'

export const MAX_STORED_POSITIONS = 100

const terminalRank = (record: CollateralAdvancePositionRecord): number => {
  if (record.status === 'closed' || record.status === 'settled') return 2
  if (record.status === 'filled') return 1
  if (record.status === 'cancelled' && Boolean(record.cancelTxid)) return 2
  return 0
}

const isRecord = (value: unknown): value is CollateralAdvancePositionRecord => {
  if (!value || typeof value !== 'object') return false
  const r = value as Partial<CollateralAdvancePositionRecord>
  return (
    typeof r.rfqId === 'string' &&
    typeof r.status === 'string' &&
    (r.payoutMode === 'usdc' || r.payoutMode === 'btc') &&
    typeof r.intentAddress === 'string' &&
    typeof r.intentPkScriptHex === 'string' &&
    typeof r.vaultAddress === 'string' &&
    typeof r.vaultPkScriptHex === 'string' &&
    typeof r.payoutPkScriptHex === 'string' &&
    typeof r.collateralSats === 'string' &&
    typeof r.premiumSats === 'string' &&
    typeof r.payoutSats === 'string' &&
    typeof r.deadline === 'number' &&
    typeof r.expiry === 'number'
  )
}

export const loadCollateralAdvancePositions = (): CollateralAdvancePositionRecord[] => {
  if (typeof localStorage === 'undefined') return []
  try {
    const raw = localStorage.getItem(COLLATERAL_ADVANCE_POSITIONS_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter(isRecord).sort((a, b) => b.createdAt - a.createdAt)
  } catch {
    return []
  }
}

const mergePosition = (
  prev: CollateralAdvancePositionRecord | undefined,
  next: CollateralAdvancePositionRecord,
): CollateralAdvancePositionRecord => {
  if (!prev) return next
  // Never regress a proven-terminal position (`filled` may advance to `settled` or `closed`; `settled`,
  // `closed`, and proven `cancelled` with on-chain `cancelTxid` never regress). A cancelled-without-cancelTxid record MAY upgrade.
  const prevRank = terminalRank(prev)
  const nextRank = terminalRank(next)
  const keepPrevStatus = prevRank > nextRank || (prevRank === 2 && nextRank === 2 && prev.status !== next.status)
  return {
    ...prev,
    ...next,
    status: keepPrevStatus ? prev.status : next.status,
    createdAt: prev.createdAt,
    fundingTxid: next.fundingTxid ?? prev.fundingTxid,
    fillTxid: next.fillTxid ?? prev.fillTxid,
    settleTxid: next.settleTxid ?? prev.settleTxid,
    settlePayoutSats: next.settlePayoutSats ?? prev.settlePayoutSats,
    settledAt: next.settledAt ?? prev.settledAt,
    closeTxid: next.closeTxid ?? prev.closeTxid,
    closePayoutSats: next.closePayoutSats ?? prev.closePayoutSats,
    closedAt: next.closedAt ?? prev.closedAt,
    cancelTxid: next.cancelTxid ?? prev.cancelTxid,
    swapId: next.swapId ?? prev.swapId,
    vhtlcCoinExpiryWarning: next.vhtlcCoinExpiryWarning ?? prev.vhtlcCoinExpiryWarning,
  }
}

export const needsCollateralAdvanceReconcile = (
  record: CollateralAdvancePositionRecord,
  nowSec = Math.floor(Date.now() / 1000),
): boolean => {
  if (record.status === 'funding_attempted' || record.status === 'cancelling' || record.status === 'recovery_needed') {
    return true
  }
  if (record.status === 'filled' && nowSec >= record.expiry) {
    return true
  }
  if (record.swapForgetPending) return true
  // M-1: Re-check unfunded cancellations (no on-chain cancelTxid) for 24h past deadline.
  if (record.status === 'cancelled' && !record.cancelTxid && nowSec < record.deadline + UNFUNDED_RECHECK_WINDOW_S) {
    return true
  }
  return false
}

export const saveCollateralAdvancePosition = (
  record: CollateralAdvancePositionRecord,
  nowSec = Math.floor(Date.now() / 1000),
): CollateralAdvancePositionRecord[] => {
  const existing = loadCollateralAdvancePositions()
  const prev = existing.find((item) => item.rfqId === record.rfqId)
  const merged = mergePosition(prev, record)
  const combined = [merged, ...existing.filter((item) => item.rfqId !== record.rfqId)].sort(
    (a, b) => b.createdAt - a.createdAt,
  )
  // L-1: Never evict unresolved/reconcilable records; evict oldest terminal records first.
  let next: CollateralAdvancePositionRecord[]
  if (combined.length <= MAX_STORED_POSITIONS) {
    next = combined
  } else {
    const unresolved = combined.filter((item) => needsCollateralAdvanceReconcile(item, nowSec))
    const settled = combined.filter((item) => !needsCollateralAdvanceReconcile(item, nowSec))
    const keepSettled = Math.max(0, MAX_STORED_POSITIONS - unresolved.length)
    next = [...unresolved, ...settled.slice(0, keepSettled)].sort((a, b) => b.createdAt - a.createdAt)
  }
  if (typeof localStorage !== 'undefined') {
    localStorage.setItem(COLLATERAL_ADVANCE_POSITIONS_KEY, JSON.stringify(next))
  }
  return next
}

export const clearCollateralAdvancePositions = (): void => {
  if (typeof localStorage !== 'undefined') {
    localStorage.removeItem(COLLATERAL_ADVANCE_POSITIONS_KEY)
  }
}
