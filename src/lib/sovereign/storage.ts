import type { NetworkId, Position, PositionDelegations, Status } from '@arkade-os/sovereign-client'
import { fromRuntimeEnv } from '../constants'

export type {
  NetworkId as SovereignNetworkId,
  OptionKind,
  OptionSide,
  Position as SovereignPosition,
  PositionDelegations,
  Status as SovereignStatus,
} from '@arkade-os/sovereign-client'

export type WalletSovereignPosition = Position & {
  network: NetworkId
}

/** Seconds after expiry before an oracle fixing is expected and vault settlement can run. */
export const SOVEREIGN_FIX_EXPIRY_LAG_S = 60

/** Mirrors `@arkade-os/sovereign-client`'s `RANK` without pulling the client bundle into initial chunks. */
export const SOVEREIGN_STATUS_RANK: Record<Status, number> = {
  checking: 0,
  sending: 0,
  deposited: 1,
  lapsed: 1,
  missed: 2,
  returned: 3,
  active: 4,
  fixing: 5,
  settled: 6,
  refunded: 6,
}

export const SOVEREIGN_TERMINAL_STATUSES: readonly Status[] = ['returned', 'settled', 'refunded']

const STORAGE_PREFIX = 'arkade-sovereign-positions-v1'
const sovereignListeners = new Set<() => void>()

function notifySovereignPositions(): void {
  for (const listener of sovereignListeners) listener()
}

export function normalizeSovereignNetwork(raw?: string | null): NetworkId {
  const clean = raw?.trim().toLowerCase() ?? ''
  if (clean === '' || clean === 'mainnet' || clean === 'bitcoin') return 'bitcoin'
  if (clean === 'mutinynet') return 'mutinynet'
  if (clean === 'regtest') return 'regtest'
  if (clean === 'testnet') return 'testnet'
  if (clean === 'signet') return 'signet'
  return 'bitcoin'
}

export function isSovereignEnabled(network?: string | null): boolean {
  const envEnabled = fromRuntimeEnv(import.meta.env.VITE_SOVEREIGN_ENABLED)
    ?.trim()
    .toLowerCase()
  if (envEnabled === 'false' || envEnabled === '0') return false
  if (envEnabled === 'true' || envEnabled === '1') return true
  const id = normalizeSovereignNetwork(network)
  return id === 'bitcoin' || id === 'mutinynet'
}

export function subscribeSovereignPositions(listener: () => void): () => void {
  sovereignListeners.add(listener)
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key.startsWith(`${STORAGE_PREFIX}:`)) listener()
  }
  if (typeof window !== 'undefined') window.addEventListener('storage', onStorage)
  return () => {
    sovereignListeners.delete(listener)
    if (typeof window !== 'undefined') window.removeEventListener('storage', onStorage)
  }
}

export function sovereignStorageKey(network: NetworkId, xOnlyPubkey: string): string {
  return `${STORAGE_PREFIX}:${network}:${xOnlyPubkey.trim().toLowerCase()}`
}

function mergeDelegations(prev?: PositionDelegations, next?: PositionDelegations): PositionDelegations | undefined {
  if (!prev && !next) return undefined
  return {
    cancel: Boolean(prev?.cancel || next?.cancel),
    reboard: Boolean(prev?.reboard || next?.reboard),
  }
}

function sortPositions(list: readonly WalletSovereignPosition[]): WalletSovereignPosition[] {
  return [...list].sort((a, b) => (b.createdAt || b.expiry) - (a.createdAt || a.expiry))
}

export function upsertSovereignPosition(
  list: readonly WalletSovereignPosition[],
  next: WalletSovereignPosition,
): WalletSovereignPosition[] {
  const idx = list.findIndex(
    (item) => item.rfqId === next.rfqId || (Boolean(next.vaultAddress) && item.vaultAddress === next.vaultAddress),
  )
  if (idx < 0) return sortPositions([next, ...list])

  const prev = list[idx]!
  // Never let a conflicting vault overwrite a locally funded position sharing an rfqId.
  if (prev.intentAddress && prev.vaultAddress && next.vaultAddress && prev.vaultAddress !== next.vaultAddress) {
    return [...list]
  }

  const nextRank = SOVEREIGN_STATUS_RANK[next.status]
  const prevRank = SOVEREIGN_STATUS_RANK[prev.status]
  const invalidLapse = next.status === 'lapsed' && prev.status !== 'sending'
  const keepPrevStatus = nextRank < prevRank || invalidLapse

  const merged: WalletSovereignPosition = {
    // Immutable contract terms belong to the locally validated record first.
    ...next,
    ...prev,
    network: prev.network || next.network,
    rfqId: prev.rfqId || next.rfqId,
    desk: prev.desk || next.desk,
    deskPubkey: prev.deskPubkey || next.deskPubkey,
    validUntil: prev.validUntil || next.validUntil,
    deadline: prev.intentAddress && prev.deadline ? prev.deadline : next.deadline || prev.deadline,
    intentAddress: prev.intentAddress || next.intentAddress,
    vaultAddress: prev.vaultAddress || next.vaultAddress,
    userAddress: prev.userAddress || next.userAddress,
    userPubkey: prev.userPubkey || next.userPubkey,
    userPkScript: prev.userPkScript || next.userPkScript,
    programId: prev.programId || next.programId,
    uri: prev.uri || next.uri,
    notional: prev.notional ?? next.notional,
    spotCents: prev.spotCents || next.spotCents,
    createdAt: prev.createdAt || next.createdAt,
    sendAttemptedAt: prev.sendAttemptedAt ?? next.sendAttemptedAt,
    // Monotonic status + split txid semantics.
    status: keepPrevStatus ? prev.status : next.status,
    refundable: keepPrevStatus ? prev.refundable : next.refundable,
    fundingTxid: next.fundingTxid || prev.fundingTxid,
    // Immutable fill txid & intent refund txid; vaultTxid tracks renewals/reboards.
    fillTxid: prev.fillTxid || next.fillTxid,
    refundTxid: prev.refundTxid || next.refundTxid,
    vaultTxid: next.vaultTxid || prev.vaultTxid,
    settleTxid: next.settleTxid || prev.settleTxid,
    walletTxid: prev.walletTxid || next.walletTxid,
    received: next.received || prev.received,
    fixCents: next.fixCents || prev.fixCents,
    unrolled: keepPrevStatus ? prev.unrolled : next.unrolled,
    delegations: mergeDelegations(prev.delegations, next.delegations),
  }

  const copy = [...list]
  copy[idx] = merged
  return sortPositions(copy)
}

export function removeSovereignPosition(
  list: readonly WalletSovereignPosition[],
  rfqId: string,
): WalletSovereignPosition[] {
  return list.filter((item) => item.rfqId !== rfqId)
}

export function readSovereignPositions(network: NetworkId, xOnlyPubkey: string): WalletSovereignPosition[] {
  const key = xOnlyPubkey.trim()
  if (!key || typeof localStorage === 'undefined') return []
  try {
    const raw = localStorage.getItem(sovereignStorageKey(network, key))
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return (parsed as WalletSovereignPosition[]).reduce<WalletSovereignPosition[]>(
      (acc, item) => upsertSovereignPosition(acc, { ...item, network: item.network ?? network }),
      [],
    )
  } catch {
    return []
  }
}

export function writeSovereignPositions(
  network: NetworkId,
  xOnlyPubkey: string,
  positions: readonly WalletSovereignPosition[],
): void {
  const key = xOnlyPubkey.trim()
  if (!key || typeof localStorage === 'undefined') return
  try {
    localStorage.setItem(sovereignStorageKey(network, key), JSON.stringify(sortPositions(positions)))
    notifySovereignPositions()
  } catch {
    // ignore storage quota errors
  }
}

export function isActiveSovereignPosition(position: Pick<Position, 'status'>): boolean {
  return !SOVEREIGN_TERMINAL_STATUSES.includes(position.status) && position.status !== 'lapsed'
}

export function isDueSovereignPosition(
  position: Pick<Position, 'status' | 'expiry' | 'vaultAddress'>,
  nowSec = Math.floor(Date.now() / 1000),
): boolean {
  if (!position.vaultAddress) return false
  if (position.status !== 'active' && position.status !== 'fixing') return false
  return nowSec >= position.expiry + SOVEREIGN_FIX_EXPIRY_LAG_S
}

export function getDueSovereignPositions(
  network: NetworkId,
  xOnlyPubkey: string,
  nowSec = Math.floor(Date.now() / 1000),
): WalletSovereignPosition[] {
  return readSovereignPositions(network, xOnlyPubkey).filter((pos) => isDueSovereignPosition(pos, nowSec))
}

export function hasDueSovereignPositions(
  network: NetworkId,
  xOnlyPubkey: string,
  nowSec = Math.floor(Date.now() / 1000),
): boolean {
  return getDueSovereignPositions(network, xOnlyPubkey, nowSec).length > 0
}
