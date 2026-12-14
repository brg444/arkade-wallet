import {
  isNclTerminalStatus,
  matchesNclScope,
  NCL_V1_PROGRAM_VERSION,
  normalizeBorrowPubkey,
  toNclPositionBase,
  type NclExitMode,
  type NclPositionBase,
  type NclPositionRecord,
  type NclPositionScope,
  type NclProgramVersion,
} from './types'

export const NCL_POSITIONS_KEY = 'arkade-ncl-positions-v1'
const MAX_STORED_NCL_POSITIONS = 100

const listeners = new Set<() => void>()

export const subscribeNclPositions = (fn: () => void): (() => void) => {
  listeners.add(fn)
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === NCL_POSITIONS_KEY) fn()
  }
  if (typeof window !== 'undefined') window.addEventListener('storage', onStorage)
  return () => {
    listeners.delete(fn)
    if (typeof window !== 'undefined') window.removeEventListener('storage', onStorage)
  }
}

const notify = () => {
  for (const fn of listeners) fn()
}

type RawStoredPosition = Record<string, unknown>

const asExitMode = (value: unknown): NclExitMode => (value === 'usd_repay' ? 'usd_repay' : 'cashless')

/**
 * Normalize a persisted JSON object into the discriminated-union `NclPositionRecord`.
 * - Backfills `walletPubkey` from `userPkHex` for pre-scoping records.
 * - Preserves explicit `programVersion` verbatim (including `series_native_v1` or unknown strings
 *   so fail-closed verifiers still reject them), defaulting ONLY missing legacy fields to `ncl_v1`.
 * - Migrates legacy `cancelling` / untyped `recovery_needed` rows losslessly.
 */
const normalizeStoredPosition = (item: unknown): NclPositionRecord | null => {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null
  const raw = item as RawStoredPosition
  if (typeof raw.id !== 'string' || typeof raw.status !== 'string') return null

  const userPkHex = typeof raw.userPkHex === 'string' ? raw.userPkHex.toLowerCase() : ''
  const walletPubkey = normalizeBorrowPubkey(
    typeof raw.walletPubkey === 'string' && raw.walletPubkey ? raw.walletPubkey : userPkHex,
  )
  // Preserve explicit programVersion verbatim (even if native or unknown); fill legacy undefined with ncl_v1.
  const programVersion = (
    raw.programVersion === undefined ? NCL_V1_PROGRAM_VERSION : raw.programVersion
  ) as NclProgramVersion

  const base: NclPositionBase = {
    ...(raw as unknown as NclPositionBase),
    programVersion,
    walletPubkey,
    userPkHex,
  }
  const cleanBase = toNclPositionBase({ ...base, status: 'open', error: undefined })
  const error = typeof raw.error === 'string' ? raw.error : undefined
  const hasExitIntent = typeof raw.exitIntentPkScriptHex === 'string' && raw.exitIntentPkScriptHex.length > 0

  switch (raw.status) {
    case 'funding_attempted':
      return { ...cleanBase, status: 'funding_attempted', ...(error ? { error } : {}) }
    case 'open':
      return { ...cleanBase, status: 'open' }
    case 'exiting':
      return {
        ...cleanBase,
        status: 'exiting',
        exitQuoteId: typeof raw.exitQuoteId === 'string' ? raw.exitQuoteId : '',
        exitIntentAddress: typeof raw.exitIntentAddress === 'string' ? raw.exitIntentAddress : '',
        exitIntentPkScriptHex: typeof raw.exitIntentPkScriptHex === 'string' ? raw.exitIntentPkScriptHex : '',
        exitDeadline: typeof raw.exitDeadline === 'number' ? raw.exitDeadline : cleanBase.deadline,
        exitMode: asExitMode(raw.exitMode),
        exitMinBtcOutSats:
          typeof raw.exitMinBtcOutSats === 'string' ? raw.exitMinBtcOutSats : cleanBase.btcNotionalSats,
        ...(error ? { error } : {}),
      }
    case 'exited':
      return {
        ...cleanBase,
        status: 'exited',
        exitTxid: typeof raw.exitTxid === 'string' ? raw.exitTxid : '',
        exitMode: asExitMode(raw.exitMode),
        exitMinBtcOutSats:
          typeof raw.exitMinBtcOutSats === 'string' ? raw.exitMinBtcOutSats : cleanBase.btcNotionalSats,
        ...(typeof raw.exitQuoteId === 'string' ? { exitQuoteId: raw.exitQuoteId } : {}),
        ...(typeof raw.exitIntentAddress === 'string' ? { exitIntentAddress: raw.exitIntentAddress } : {}),
        ...(typeof raw.exitIntentPkScriptHex === 'string' ? { exitIntentPkScriptHex: raw.exitIntentPkScriptHex } : {}),
        ...(typeof raw.exitDeadline === 'number' ? { exitDeadline: raw.exitDeadline } : {}),
      }
    case 'redeemed':
      return {
        ...cleanBase,
        status: 'redeemed',
        redeemTxid: typeof raw.redeemTxid === 'string' ? raw.redeemTxid : '',
        redeemPayoutSats: typeof raw.redeemPayoutSats === 'string' ? raw.redeemPayoutSats : '0',
        ...(typeof raw.redeemSettlementCents === 'string' ? { redeemSettlementCents: raw.redeemSettlementCents } : {}),
      }
    case 'cancelled':
      return { ...cleanBase, status: 'cancelled', ...(error ? { error } : {}) }
    case 'recovery_needed':
    case 'cancelling': {
      const recoveryKind =
        raw.recoveryKind === 'exit' || (raw.recoveryKind !== 'open' && hasExitIntent) ? 'exit' : 'open'
      if (recoveryKind === 'exit') {
        return {
          ...cleanBase,
          status: 'recovery_needed',
          recoveryKind: 'exit',
          exitQuoteId: typeof raw.exitQuoteId === 'string' ? raw.exitQuoteId : '',
          exitIntentAddress: typeof raw.exitIntentAddress === 'string' ? raw.exitIntentAddress : '',
          exitIntentPkScriptHex: typeof raw.exitIntentPkScriptHex === 'string' ? raw.exitIntentPkScriptHex : '',
          exitDeadline: typeof raw.exitDeadline === 'number' ? raw.exitDeadline : cleanBase.deadline,
          exitMode: asExitMode(raw.exitMode),
          exitMinBtcOutSats:
            typeof raw.exitMinBtcOutSats === 'string' ? raw.exitMinBtcOutSats : cleanBase.btcNotionalSats,
          ...(error ? { error } : {}),
        }
      }
      return { ...cleanBase, status: 'recovery_needed', recoveryKind: 'open', ...(error ? { error } : {}) }
    }
    default:
      return null
  }
}

const loadAllNclPositions = (): NclPositionRecord[] => {
  if (typeof localStorage === 'undefined') return []
  try {
    const raw = localStorage.getItem(NCL_POSITIONS_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    const out: NclPositionRecord[] = []
    for (const item of parsed) {
      const normalized = normalizeStoredPosition(item)
      if (normalized) out.push(normalized)
    }
    return out.sort((a, b) => b.createdAt - a.createdAt)
  } catch {
    return []
  }
}

/** Load persisted Borrow positions, optionally filtered to a specific `(network, walletPubkey)` scope. */
export const loadNclPositions = (scope?: NclPositionScope): NclPositionRecord[] => {
  const all = loadAllNclPositions()
  return scope ? all.filter((pos) => matchesNclScope(pos, scope)) : all
}

const persistNclPositions = (records: NclPositionRecord[]) => {
  if (typeof localStorage === 'undefined') return
  // Evict terminal records first so unresolved positions are never dropped (L-1).
  let trimmed = records
  if (trimmed.length > MAX_STORED_NCL_POSITIONS) {
    const active = trimmed.filter((r) => !isNclTerminalStatus(r.status)).sort((a, b) => b.createdAt - a.createdAt)
    const terminal = trimmed.filter((r) => isNclTerminalStatus(r.status)).sort((a, b) => b.createdAt - a.createdAt)
    const remainingSlots = Math.max(0, MAX_STORED_NCL_POSITIONS - active.length)
    trimmed = [...active, ...terminal.slice(0, remainingSlots)].sort((a, b) => b.createdAt - a.createdAt)
  }
  localStorage.setItem(NCL_POSITIONS_KEY, JSON.stringify(trimmed))
  notify()
}

/**
 * Upsert an NCL position record while preventing terminal states (`exited`, `redeemed`, `cancelled`)
 * from regressing back to in-flight states.
 */
export const saveNclPosition = (record: NclPositionRecord): NclPositionRecord => {
  const normalized: NclPositionRecord = {
    ...record,
    walletPubkey: normalizeBorrowPubkey(record.walletPubkey || record.userPkHex),
  }
  const current = loadAllNclPositions()
  const idx = current.findIndex((item) => item.id === normalized.id)
  if (idx >= 0) {
    const existing = current[idx]!
    const next: NclPositionRecord =
      isNclTerminalStatus(existing.status) && !isNclTerminalStatus(normalized.status)
        ? { ...existing, updatedAt: Math.max(existing.updatedAt, normalized.updatedAt) }
        : { ...normalized, updatedAt: Math.max(existing.updatedAt, normalized.updatedAt) }
    const updated = [...current]
    updated[idx] = next
    persistNclPositions(updated)
    return next
  }
  persistNclPositions([normalized, ...current])
  return normalized
}

export const clearNclPositions = (): void => {
  if (typeof localStorage === 'undefined') return
  localStorage.removeItem(NCL_POSITIONS_KEY)
  notify()
}
