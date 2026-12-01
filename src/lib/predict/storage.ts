import type { PredictKind, PredictNetworkId } from './constants'

export type PredictPositionPhase = 'open' | 'funded' | 'filled' | 'expired' | 'refunded' | 'settled'

export interface PredictPosition {
  id: string
  rfqId?: string
  network: PredictNetworkId
  mode: 'live' | 'demo'
  kind: PredictKind
  strikeCents: string
  stakeSats: string
  payoutSats: string
  multiplier: number
  expiry: number
  deadline: number
  exit: number
  voidAfter: number
  fallbackDelay: number
  finalExitDelay: number
  holderAddress: string
  holderPubkey: string
  deskName: string
  deskPkHex: string
  backupPkHex: string
  oraclePkHex: string
  intentAddress: string
  vaultAddress: string
  phase: PredictPositionPhase
  refundable: boolean
  fundingTxid?: string
  fillTxid?: string
  closeTxid?: string
  settleTxid?: string
  settleCents?: string
  userPayoutSats?: string
  deskPayoutSats?: string
  createdAt: number
}

const STORAGE_PREFIX = 'arkade-predict-positions-v1'
const predictListeners = new Set<() => void>()

function notifyPredictPositions(): void {
  for (const listener of predictListeners) listener()
}

export function subscribePredictPositions(listener: () => void): () => void {
  predictListeners.add(listener)
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key.startsWith(`${STORAGE_PREFIX}:`)) listener()
  }
  if (typeof window !== 'undefined') window.addEventListener('storage', onStorage)
  return () => {
    predictListeners.delete(listener)
    if (typeof window !== 'undefined') window.removeEventListener('storage', onStorage)
  }
}

function storageKey(network: PredictNetworkId, pubkey: string): string {
  return `${STORAGE_PREFIX}:${network}:${pubkey.toLowerCase()}`
}

export function readPredictPositions(network: PredictNetworkId, pubkey: string): PredictPosition[] {
  if (!pubkey || typeof localStorage === 'undefined') return []
  try {
    const raw = localStorage.getItem(storageKey(network, pubkey))
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return (parsed as PredictPosition[]).reduce<PredictPosition[]>((acc, item) => upsertPredictPosition(acc, item), [])
  } catch {
    return []
  }
}

export function readPredictPositionsForWallet(network: PredictNetworkId, keys: readonly string[]): PredictPosition[] {
  let merged: PredictPosition[] = []
  for (const key of keys) {
    if (!key) continue
    for (const item of readPredictPositions(network, key)) {
      merged = upsertPredictPosition(merged, item)
    }
  }
  return merged
}

export function writePredictPositions(network: PredictNetworkId, pubkey: string, positions: PredictPosition[]): void {
  if (!pubkey || typeof localStorage === 'undefined') return
  try {
    const sorted = [...positions].sort((a, b) => b.createdAt - a.createdAt)
    localStorage.setItem(storageKey(network, pubkey), JSON.stringify(sorted))
    notifyPredictPositions()
  } catch {
    // ignore storage quota errors
  }
}

const PHASE_RANK: Record<PredictPositionPhase, number> = {
  open: 0,
  funded: 1,
  expired: 2,
  filled: 3,
  refunded: 4,
  settled: 5,
}

export function upsertPredictPosition(list: PredictPosition[], next: PredictPosition): PredictPosition[] {
  const idx = list.findIndex(
    (item) => item.id === next.id || (next.vaultAddress && item.vaultAddress === next.vaultAddress),
  )
  if (idx < 0) return [next, ...list].sort((a, b) => b.createdAt - a.createdAt)
  const prev = list[idx]!
  // Never let a conflicting vault overwrite a locally funded position that shares an id.
  if (prev.intentAddress && prev.vaultAddress && next.vaultAddress && prev.vaultAddress !== next.vaultAddress) {
    return list
  }
  const keepPrevPhase = PHASE_RANK[prev.phase] > PHASE_RANK[next.phase] && next.phase !== 'refunded'
  const merged: PredictPosition = {
    ...prev,
    ...next,
    id: prev.id || next.id,
    phase: keepPrevPhase ? prev.phase : next.phase,
    deadline: prev.intentAddress && prev.deadline ? prev.deadline : next.deadline || prev.deadline,
    holderAddress: next.holderAddress || prev.holderAddress,
    holderPubkey: next.holderPubkey || prev.holderPubkey,
    deskName: prev.deskName || next.deskName,
    deskPkHex: next.deskPkHex || prev.deskPkHex,
    backupPkHex: next.backupPkHex || prev.backupPkHex,
    oraclePkHex: next.oraclePkHex || prev.oraclePkHex,
    intentAddress: next.intentAddress || prev.intentAddress,
    vaultAddress: next.vaultAddress || prev.vaultAddress,
    fundingTxid: next.fundingTxid || prev.fundingTxid,
    fillTxid: next.fillTxid || prev.fillTxid,
    closeTxid: next.closeTxid || prev.closeTxid,
    settleTxid: next.settleTxid || prev.settleTxid,
    settleCents: next.settleCents || prev.settleCents,
    userPayoutSats: next.userPayoutSats ?? prev.userPayoutSats,
    deskPayoutSats: next.deskPayoutSats ?? prev.deskPayoutSats,
    createdAt: prev.createdAt || next.createdAt,
  }
  const copy = [...list]
  copy[idx] = merged
  return copy.sort((a, b) => b.createdAt - a.createdAt)
}

export function isActivePosition(position: PredictPosition): boolean {
  return position.phase === 'open' || position.phase === 'funded' || position.phase === 'filled'
}
