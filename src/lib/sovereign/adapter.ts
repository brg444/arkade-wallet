import { ArkAddress, type ExtendedVirtualCoin, type IWallet } from '@arkade-os/sdk'
import {
  AMOUNTS,
  CAPS,
  DESK_SPREAD_BPS,
  DUST_SATS,
  FIX_EXPIRY_LAG,
  LIMITS,
  OPTION_GOLDEN_VECTORS,
  QUOTE_TTL_S,
  RANK,
  STRIKES,
  TENORS,
  UW_STRIKES,
  VOID_AFTER,
  applyUpdate,
  apy,
  baselineDefaultAddress,
  bindContracts,
  btcUsdCents,
  canForget,
  chanceBeyond,
  classifyError,
  clientAt,
  clientBitcoinAt,
  clientLocks,
  createSovereignClient,
  earnTerms,
  expiryFor,
  fetchSurface,
  flowTerms,
  fromQuote,
  holderAt,
  indicativePremium,
  isWatched,
  normalizeRefusalCode,
  notionalOf,
  paymentUri,
  premiumRate,
  protectCostRange,
  protectTerms,
  recoverAnnouncement,
  roundStrike,
  termsOf,
  underwriteTerms,
  valueAt,
  verifiedSignerKey,
  watchRowFor,
  yieldRange,
  type ChainUpdate,
  type FirmQuote,
  type FlowPicks,
  type NetworkProfile,
  type OptionFlow,
  type OptionKind,
  type OptionPosition,
  type OptionSide,
  type OptionTerms,
  type Position,
  type PositionDelegations,
  type QuoteResult,
  type SettleVaultOutcome,
  type SovereignClient,
  type SovereignErrorCode,
  type SovereignRefusalCode,
  type Status,
  type SurfacePoint,
  type WatchRow,
} from '@arkade-os/sovereign-client'
import { sendOffChain } from '../operator'
import type { SovereignWalletConfig } from './config'
import {
  readSovereignPositions,
  upsertSovereignPosition,
  writeSovereignPositions,
  type WalletSovereignPosition,
} from './storage'

// Re-export the narrow pure surface for hooks and screens so the bare specifier
// `@arkade-os/sovereign-client` stays confined strictly to `src/lib/sovereign/`.
export {
  AMOUNTS,
  CAPS,
  DESK_SPREAD_BPS,
  DUST_SATS,
  FIX_EXPIRY_LAG,
  LIMITS,
  OPTION_GOLDEN_VECTORS,
  QUOTE_TTL_S,
  RANK,
  STRIKES,
  TENORS,
  UW_STRIKES,
  VOID_AFTER,
  applyUpdate,
  apy,
  baselineDefaultAddress,
  bindContracts,
  btcUsdCents,
  canForget,
  chanceBeyond,
  classifyError,
  clientAt,
  clientBitcoinAt,
  clientLocks,
  earnTerms,
  expiryFor,
  fetchSurface,
  flowTerms,
  holderAt,
  indicativePremium,
  isWatched,
  normalizeRefusalCode,
  notionalOf,
  premiumRate,
  protectCostRange,
  protectTerms,
  recoverAnnouncement,
  roundStrike,
  termsOf,
  underwriteTerms,
  valueAt,
  verifiedSignerKey,
  watchRowFor,
  yieldRange,
}

export type {
  ChainUpdate,
  FirmQuote,
  FlowPicks,
  OptionFlow,
  OptionKind,
  OptionPosition,
  OptionSide,
  OptionTerms,
  Position,
  PositionDelegations,
  QuoteResult,
  SettleVaultOutcome,
  SovereignClient,
  SovereignErrorCode,
  SovereignRefusalCode,
  Status,
  SurfacePoint,
  WatchRow,
}

/** Minimum seconds remaining on `quote.validUntil` required before broadcasting a funding transfer. */
export const QUOTE_SEND_MARGIN_S = 10

const AUTO_SETTLE_THROTTLE_MS = 30_000
const REBOARD_THROTTLE_MS = 60_000
const DELEGATION_BACKOFF_MS = [60_000, 120_000, 300_000] as const
const DELEGATION_TIMEOUT_MS = 3_000
const DERIBIT_PREVIEW_TTL_MS = 5 * 60_000
const HEX64 = /^[0-9a-f]{64}$/

function bytesToHex(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i++) out += bytes[i]!.toString(16).padStart(2, '0')
  return out
}

function xOnly(key: Uint8Array): Uint8Array {
  if (key.length === 32) return key
  if (key.length === 33 && (key[0] === 0x02 || key[0] === 0x03)) return key.subarray(1)
  throw new Error(`Expected 32-byte or 33-byte pubkey, got ${key.length} bytes`)
}

/**
 * Thrown when `fundSovereignOffChain` fails with an ambiguous error after the
 * transfer may already have reached the operator. The position was persisted
 * synchronously with `sendAttemptedAt` before sending so refresh/cancel can recover it.
 */
export class SovereignFundingUncertain extends Error {
  readonly position: WalletSovereignPosition
  constructor(position: WalletSovereignPosition, cause: unknown) {
    super('Option funding status is uncertain — check Positions before trying again')
    this.name = 'SovereignFundingUncertain'
    this.position = position
    this.cause = cause
  }
}

export interface ResolvedSovereignAddress {
  address: string
  pkScript: string
  signerPubkey: string
  /** Wallet's active displayed address (e.g., delegate address when delegate mode is on), for recovery watching. */
  displayedAddress: string
  displayedPkScript: string
}

/**
 * Derive the wallet's canonical baseline `DefaultVtxo` address for Sovereign options.
 * Works deterministically across Static, Delegate (`delegate: true`), and HD wallet modes
 * because `@arkade-os/sdk` unconditionally registers the baseline `DefaultVtxo` script for
 * `identity.xOnlyPublicKey()` alongside any delegate/executor scripts.
 *
 * Fails closed if the wallet's server pubkey disagrees or `verifiedSignerKey` fails.
 */
export async function resolveSovereignAddress(
  svcWallet: Pick<IWallet, 'getAddress'>,
  signerPubkeyHex: string,
  serverKey: Uint8Array,
  profile: Pick<NetworkProfile, 'hrp' | 'exit' | 'label'>,
): Promise<ResolvedSovereignAddress> {
  const cleanPubkey = signerPubkeyHex.trim().toLowerCase()
  if (!HEX64.test(cleanPubkey)) {
    throw new Error('Wallet signer public key is unavailable')
  }
  const walletAddress = await svcWallet.getAddress()
  const decoded = ArkAddress.decode(walletAddress)
  if (decoded.hrp !== profile.hrp) {
    throw new Error(`Wallet address network (${decoded.hrp}) does not match ${profile.label}`)
  }
  if (bytesToHex(xOnly(decoded.serverPubKey)) !== bytesToHex(xOnly(serverKey))) {
    throw new Error('Wallet address belongs to a different Arkade server')
  }
  const baseline = baselineDefaultAddress(cleanPubkey, serverKey, profile)
  const verified = verifiedSignerKey(baseline.address, cleanPubkey, serverKey, profile.exit)
  if (!verified) {
    throw new Error('Baseline options address failed signer key verification')
  }
  return {
    address: baseline.address,
    pkScript: baseline.pkScript,
    signerPubkey: cleanPubkey,
    displayedAddress: walletAddress,
    displayedPkScript: bytesToHex(decoded.pkScript),
  }
}

/**
 * Pick a single plain (non-asset) VTXO covering `targetAmount` with minimal
 * leftover change so an option send doesn't tie up an oversized or asset-bearing coin.
 */
export function pickSmallestFitVtxo<T extends Pick<ExtendedVirtualCoin, 'value' | 'expiresAt' | 'assets'>>(
  vtxos: readonly T[],
  targetAmount: number,
  minChange = Number(DUST_SATS),
): T | undefined {
  if (!Number.isSafeInteger(targetAmount) || targetAmount <= 0) return undefined
  const expiryOf = (vtxo: T) => vtxo.expiresAt?.getTime() ?? Number.POSITIVE_INFINITY
  let best: T | undefined
  for (const vtxo of vtxos) {
    if (vtxo.assets && vtxo.assets.length > 0) continue
    const fitsExact = vtxo.value === targetAmount
    const fitsWithChange = vtxo.value >= targetAmount + minChange
    if (!fitsExact && !fitsWithChange) continue
    if (!best) {
      best = vtxo
      continue
    }
    if (vtxo.value !== best.value) {
      if (vtxo.value < best.value) best = vtxo
      continue
    }
    if (expiryOf(vtxo) < expiryOf(best)) {
      best = vtxo
    }
  }
  return best
}

const isPreSubmitSelectionError = (err: unknown): boolean => {
  if (!(err instanceof Error)) return false
  if (err.name === 'VtxoReservedError') return true
  return err.message.includes('send({ selectedVtxos }):')
}

export async function fundSovereignOffChain(wallet: IWallet, amount: number, address: string): Promise<string> {
  let picked: ExtendedVirtualCoin | undefined
  if (typeof wallet.getSpendableVtxos === 'function') {
    try {
      const spendable = await wallet.getSpendableVtxos({
        withRecoverable: false,
        genericallySpendableOnly: true,
      })
      picked = pickSmallestFitVtxo(spendable, amount)
    } catch {
      // Fall back to default SDK coin selection if reading spendable VTXOs fails.
    }
  }
  if (picked) {
    try {
      return await wallet.send({
        recipients: [{ address, amount }],
        selectedVtxos: [picked],
        maxChangeFee: 0,
      })
    } catch (err) {
      if (!isPreSubmitSelectionError(err)) throw err
    }
  }
  return sendOffChain(wallet, amount, address)
}

export interface RefreshPositionResult {
  dropped: boolean
  changed: boolean
  settledNow: boolean
  position: WalletSovereignPosition
}

export interface RefundVoidResult {
  result: 'settled' | 'refunded' | 'waiting' | 'unavailable' | 'mismatch' | 'spent'
  outcome?: SettleVaultOutcome
  txid?: string
  position: WalletSovereignPosition
}

export interface WalletSovereignService {
  readonly config: SovereignWalletConfig
  readonly client: SovereignClient
  resolveAddress(signerPubkeyHex: string): Promise<ResolvedSovereignAddress>
  requestQuotes(terms: OptionTerms, userAddress: string, signerPubkeyHex: string): Promise<QuoteResult>
  fundQuote(
    quote: FirmQuote,
    spotCents: number,
    notional: bigint,
    options?: {
      onBeforeSend?: (openPosition: WalletSovereignPosition) => void
      onPreSubmitFailed?: (openPosition: WalletSovereignPosition) => void
      nowSec?: number
    },
  ): Promise<WalletSovereignPosition>
  applyChainUpdate(
    pos: WalletSovereignPosition,
    update: ChainUpdate,
    nowSec?: number,
  ):
    | { action: 'drop' }
    | { action: 'noop' }
    | { action: 'update'; position: WalletSovereignPosition; changed: boolean; needsReboard: boolean }
  refreshPosition(
    pos: WalletSovereignPosition,
    options?: { nowSec?: number; autoSettle?: boolean; autoReboard?: boolean },
  ): Promise<RefreshPositionResult>
  settlePosition(
    pos: WalletSovereignPosition,
    nowSec?: number,
  ): Promise<{ outcome: SettleVaultOutcome; position: WalletSovereignPosition }>
  refundVoidPosition(pos: WalletSovereignPosition, nowSec?: number): Promise<RefundVoidResult>
  cancelPosition(pos: WalletSovereignPosition): Promise<{ txid: string; position: WalletSovereignPosition }>
  reboardPosition(
    pos: WalletSovereignPosition,
  ): Promise<{ result: 'reboarded'; commitmentTxid: string; intentId: string } | { result: 'missing' }>
  forgetPosition(pos: WalletSovereignPosition): Promise<{ allowed: boolean; latest?: ChainUpdate }>
  watchRows(
    positions: readonly WalletSovereignPosition[],
    onUpdate: (pos: WalletSovereignPosition, update: ChainUpdate) => void,
    signal: AbortSignal,
  ): Promise<void>
  watchAnnouncements(
    userPkScript: string,
    onPosition: (announcement: OptionPosition) => void,
    userPubkey?: string,
  ): { close(): void }
  dispose(): void
}

function withSettledOutcome(
  pos: WalletSovereignPosition,
  outcome: Extract<SettleVaultOutcome, { result: 'settled' }>,
): WalletSovereignPosition {
  const userPaid = pos.side === 0 ? outcome.writer : outcome.holder
  return {
    ...pos,
    status: 'settled',
    refundable: false,
    settleTxid: outcome.txid || pos.settleTxid,
    fixCents: outcome.price != null ? outcome.price.toString() : pos.fixCents,
    received: userPaid != null ? userPaid.toString() : pos.received,
  }
}

export function createWalletSovereignService(
  config: SovereignWalletConfig,
  svcWallet: IWallet | undefined,
  clientOverride?: SovereignClient,
): WalletSovereignService {
  const client = clientOverride ?? createSovereignClient({ ...config.clientConfig, storageMode: 'memory' })
  const missCounts = new Map<string, number>()
  const autoSettleAttempts = new Map<string, number>()
  const delegationBackoff = new Map<string, { nextTryMs: number; attempts: number }>()
  const reboardAttempts = new Map<string, number>()

  const service: WalletSovereignService = {
    config,
    client,

    async resolveAddress(signerPubkeyHex) {
      if (!svcWallet) throw new Error('Wallet is not ready')
      const { serverKey } = await client.sessionKeys()
      return resolveSovereignAddress(svcWallet, signerPubkeyHex, serverKey, config.profile)
    },

    async requestQuotes(terms, userAddress, signerPubkeyHex) {
      if (!config.rfqReady) {
        return { quotes: [], refusalCodes: ['no_answer'], note: 'Sovereign desk is not configured for this network.' }
      }
      const { serverKey } = await client.sessionKeys()
      const verified = verifiedSignerKey(userAddress, signerPubkeyHex, serverKey, config.profile.exit)
      if (!verified) {
        throw new Error('Wallet address does not match verified baseline signer key')
      }
      return client.requestQuotes({
        terms,
        userAddress,
        userPubkey: signerPubkeyHex,
      })
    },

    async fundQuote(quote, spotCents, notional, options) {
      if (!svcWallet) throw new Error('Wallet is not ready')
      const nowSec = options?.nowSec ?? Math.floor(Date.now() / 1000)
      if (quote.validUntil - nowSec < QUOTE_SEND_MARGIN_S) {
        throw new Error('Quote is about to expire — get a fresh price')
      }
      if (quote.deadline <= nowSec) {
        throw new Error('Fill deadline passed — get a fresh price')
      }

      const { serverKey } = await client.sessionKeys()
      const verified = verifiedSignerKey(quote.userAddress, quote.userPubkey, serverKey, BigInt(quote.exit))
      if (!verified) {
        throw new Error('Quote address failed baseline signer key verification')
      }

      const uri = paymentUri(quote.intentAddress, BigInt(quote.sendSats))
      let openPos: WalletSovereignPosition = {
        ...fromQuote(quote, spotCents, uri, notional, nowSec),
        sendAttemptedAt: nowSec,
        network: config.profile.id,
      }
      // Persist synchronously with sendAttemptedAt BEFORE any coins move.
      options?.onBeforeSend?.(openPos)

      // Bounded executor registration (auto-cancel + vault reboard); persisted so 90d vaults retry until covered.
      if (config.resolved.executorUrl) {
        try {
          const delegations = await client.registerExecutorDelegations(openPos, DELEGATION_TIMEOUT_MS)
          openPos = { ...openPos, delegations }
          options?.onBeforeSend?.(openPos)
        } catch {
          openPos = { ...openPos, delegations: { cancel: false, reboard: false } }
          options?.onBeforeSend?.(openPos)
        }
      }

      let walletTxid: string
      try {
        walletTxid = await fundSovereignOffChain(svcWallet, Number(quote.sendSats), quote.intentAddress)
      } catch (err) {
        const definitePreSubmit =
          isPreSubmitSelectionError(err) || (err instanceof Error && /insufficient/i.test(err.message))
        if (definitePreSubmit) {
          options?.onPreSubmitFailed?.(openPos)
          throw err
        }
        throw new SovereignFundingUncertain(openPos, err)
      }

      return {
        ...openPos,
        walletTxid,
      }
    },

    applyChainUpdate(pos, update, nowSec = Math.floor(Date.now() / 1000)) {
      const priorMisses = missCounts.get(pos.rfqId) ?? 0
      const res = applyUpdate(pos, update, nowSec, priorMisses)
      if (res.action === 'drop') {
        missCounts.delete(pos.rfqId)
        return { action: 'drop' }
      }
      missCounts.set(pos.rfqId, res.missCount)
      if (res.action === 'noop') return { action: 'noop' }
      return {
        action: 'update',
        position: { ...res.position, network: pos.network },
        changed: res.changed,
        needsReboard: res.needsReboard,
      }
    },

    async refreshPosition(pos, options) {
      const nowSec = options?.nowSec ?? Math.floor(Date.now() / 1000)
      const update = await client.readPosition(watchRowFor(pos), nowSec)
      const applied = service.applyChainUpdate(pos, update, nowSec)
      if (applied.action === 'drop') {
        return { dropped: true, changed: true, settledNow: false, position: pos }
      }
      let next: WalletSovereignPosition = applied.action === 'update' ? applied.position : pos
      let changed = applied.action === 'update' ? applied.changed : false
      let settledNow = false

      // Retry executord delegations with exponential backoff until both cancel & reboard are registered (critical for 90d vaults).
      if (
        config.resolved.executorUrl &&
        (next.status === 'deposited' || next.status === 'active') &&
        (!next.delegations?.cancel || !next.delegations?.reboard)
      ) {
        const nowMs = Date.now()
        const backoff = delegationBackoff.get(next.rfqId)
        if (!backoff || nowMs >= backoff.nextTryMs) {
          const nextAttempt = (backoff?.attempts ?? 0) + 1
          const delayMs = DELEGATION_BACKOFF_MS[Math.min(nextAttempt - 1, DELEGATION_BACKOFF_MS.length - 1)]!
          delegationBackoff.set(next.rfqId, { nextTryMs: nowMs + delayMs, attempts: nextAttempt })
          try {
            const reg = await client.registerExecutorDelegations(next, DELEGATION_TIMEOUT_MS)
            const merged: PositionDelegations = {
              cancel: Boolean(next.delegations?.cancel || reg.cancel),
              reboard: Boolean(next.delegations?.reboard || reg.reboard),
            }
            if (merged.cancel && merged.reboard) {
              delegationBackoff.delete(next.rfqId)
            }
            if (
              merged.cancel !== Boolean(next.delegations?.cancel) ||
              merged.reboard !== Boolean(next.delegations?.reboard)
            ) {
              next = { ...next, delegations: merged }
              changed = true
            }
          } catch {
            // Non-fatal: retried after backoff window.
          }
        }
      }

      // Auto-reboard unrolled vaults with cooldown so refreshes don't spam reboard attempts.
      if (options?.autoReboard !== false && next.unrolled) {
        const nowMs = Date.now()
        const lastReboard = reboardAttempts.get(next.rfqId) ?? 0
        if (nowMs - lastReboard >= REBOARD_THROTTLE_MS) {
          reboardAttempts.set(next.rfqId, nowMs)
          try {
            await client.reboardVault(next)
          } catch {
            // Non-fatal: manual Reboard action stays available in PositionDetail.
          }
        }
      }

      // Auto-settle vaults once past expiry + FIX_EXPIRY_LAG (throttled per position).
      if (options?.autoSettle !== false && next.status === 'fixing' && nowSec >= next.expiry + Number(FIX_EXPIRY_LAG)) {
        const lastTry = autoSettleAttempts.get(next.rfqId) ?? 0
        if (Date.now() - lastTry >= AUTO_SETTLE_THROTTLE_MS) {
          autoSettleAttempts.set(next.rfqId, Date.now())
          try {
            const { outcome, position: settledPos } = await service.settlePosition(next, nowSec)
            if (outcome.result === 'settled') {
              next = settledPos
              changed = true
              settledNow = true
            }
          } catch {
            // Non-fatal: manual Settle now remains available.
          }
        }
      }

      return { dropped: false, changed, settledNow, position: next }
    },

    async settlePosition(pos, nowSec) {
      const configuredOracle = config.resolved.oraclePubkey?.toLowerCase() ?? null
      const posOracle = pos.oraclePubkey?.toLowerCase() ?? null
      if (configuredOracle && posOracle && configuredOracle !== posOracle) {
        return {
          outcome: { result: 'mismatch', error: 'Position oracle key does not match configured network oracle pin' },
          position: pos,
        }
      }
      const expectedOraclePubkey = configuredOracle || posOracle
      if (!expectedOraclePubkey) {
        return {
          outcome: { result: 'mismatch', error: 'Oracle public key is missing' },
          position: pos,
        }
      }
      const outcome = await client.settleVault(pos, {
        expectedOraclePubkey,
        oracleFixingUrl: config.resolved.oracleFixingUrl,
        now: nowSec,
      })
      if (outcome.result === 'settled') {
        return { outcome, position: withSettledOutcome(pos, outcome) }
      }
      return { outcome, position: pos }
    },

    async refundVoidPosition(pos, nowSec) {
      // Strictly settle against a verified fixing first. ONLY HTTP 404 (`unfixed`)
      // may fall through to void-refund; transient errors (425/502/400) and oracle
      // signature/key mismatches MUST block the refund!
      const { outcome, position: settledPos } = await service.settlePosition(pos, nowSec)
      if (outcome.result === 'settled') {
        return { result: 'settled', outcome, txid: outcome.txid, position: settledPos }
      }
      if (outcome.result !== 'unfixed') {
        return { result: outcome.result, outcome, position: pos }
      }
      const refunded = await client.refundVault(pos, nowSec)
      if (refunded.result === 'refunded') {
        const userPaid = pos.side === 0 ? refunded.writer : refunded.holder
        return {
          result: 'refunded',
          txid: refunded.txid,
          position: {
            ...pos,
            status: 'refunded',
            refundable: false,
            settleTxid: refunded.txid || pos.settleTxid,
            received: userPaid.toString(),
          },
        }
      }
      if (refunded.result === 'spent') {
        return { result: 'spent', txid: refunded.txid, position: pos }
      }
      return { result: 'waiting', position: pos }
    },

    async cancelPosition(pos) {
      if (!pos.intentAddress) {
        throw new Error('No funding intent address recorded for this position')
      }
      const latest = await client.readPosition(watchRowFor(pos))
      if (!latest.refundable) {
        throw new Error('This deposit cannot be taken back right now')
      }
      const txid = await client.cancelIntent(pos)
      return {
        txid,
        position: {
          ...pos,
          status: 'returned',
          refundable: false,
          refundTxid: txid || pos.refundTxid,
        },
      }
    },

    async reboardPosition(pos) {
      return client.reboardVault(pos)
    },

    async forgetPosition(pos) {
      if (!pos.intentAddress) return { allowed: true }
      const latest = await client.readPosition(watchRowFor(pos))
      return { allowed: canForget(pos, latest), latest }
    },

    async watchRows(positions, onUpdate, signal) {
      const watched = positions.filter((p) => isWatched(p))
      if (watched.length === 0) return
      const byVault = new Map<string, WalletSovereignPosition>()
      const rows: WatchRow[] = watched.map((p) => {
        byVault.set(p.vaultAddress, p)
        return watchRowFor(p, p.intentAddress ? () => client.registerIntent(p) : undefined)
      })
      await client.watchRows(
        rows,
        (row, update) => {
          const match = byVault.get(row.vaultAddress)
          if (match) onUpdate(match, update)
        },
        signal,
      )
    },

    watchAnnouncements(userPkScript, onPosition, userPubkey) {
      return client.watchMyPositions(userPkScript, onPosition, userPubkey)
    },

    dispose() {
      missCounts.clear()
      autoSettleAttempts.clear()
      delegationBackoff.clear()
      reboardAttempts.clear()
      client.dispose()
    },
  }

  return service
}

export interface DeribitPreviewSnapshot {
  spotCents: number | null
  points: SurfacePoint[] | null
  earnApyLo: number | null
  earnApyHi: number | null
  updatedAt: number
}

let previewCache: DeribitPreviewSnapshot | null = null
let previewInFlight: Promise<DeribitPreviewSnapshot> | null = null

export function resetDeribitPreviewCache(): void {
  previewCache = null
  previewInFlight = null
}

/**
 * Lightweight 5-minute TTL cached Deribit preview for the Home card.
 * Opens zero Arkade or Nostr sockets.
 */
export async function fetchCachedDeribitPreview(options?: {
  ttlMs?: number
  force?: boolean
}): Promise<DeribitPreviewSnapshot> {
  const ttlMs = options?.ttlMs ?? DERIBIT_PREVIEW_TTL_MS
  const nowMs = Date.now()
  if (!options?.force && previewCache && nowMs - previewCache.updatedAt < ttlMs) {
    return previewCache
  }
  if (!options?.force && previewInFlight) return previewInFlight

  previewInFlight = (async () => {
    const nowSec = Math.floor(Date.now() / 1000)
    const [spotBig, points] = await Promise.all([
      btcUsdCents().catch(() => null),
      fetchSurface(nowSec).catch(() => null),
    ])
    const spotCents = spotBig !== null ? Number(spotBig) : null
    let earnApyLo: number | null = null
    let earnApyHi: number | null = null
    if (spotCents !== null && points && points.length > 0) {
      const basePicks: FlowPicks = {
        amount: AMOUNTS[0] ?? 1_000_000n,
        days: TENORS[1] ?? 30,
        near: CAPS[1] ?? 10,
        far: LIMITS[1] ?? 30,
      }
      const ctx = { spot: spotCents, points, now: nowSec }
      const capRange = yieldRange('cap', basePicks, ctx)
      const carryRange = yieldRange('carry', { ...basePicks, near: UW_STRIKES[1] ?? 10 }, ctx)
      const lows = [capRange?.lo, carryRange?.lo].filter(
        (v): v is number => typeof v === 'number' && Number.isFinite(v),
      )
      const highs = [capRange?.hi, carryRange?.hi].filter(
        (v): v is number => typeof v === 'number' && Number.isFinite(v),
      )
      if (lows.length > 0) earnApyLo = Math.min(...lows)
      if (highs.length > 0) earnApyHi = Math.max(...highs)
    }
    const snap: DeribitPreviewSnapshot = {
      spotCents,
      points: points && points.length > 0 ? points : null,
      earnApyLo,
      earnApyHi,
      updatedAt: Date.now(),
    }
    previewCache = snap
    return snap
  })().finally(() => {
    previewInFlight = null
  })

  return previewInFlight
}

/**
 * Provider-level due-settlement sweep: invoked lazily by `WalletProvider` ONLY when
 * `hasDueSovereignPositions(...)` is true, settling any due vaults before the 24h void window
 * and immediately disposing the temporary Sovereign client.
 */
export async function settleDueSovereignPositions(
  config: SovereignWalletConfig,
  svcWallet: IWallet,
  xOnlyPubkey: string,
  duePositions: readonly WalletSovereignPosition[],
  nowSec = Math.floor(Date.now() / 1000),
  clientOverride?: SovereignClient,
): Promise<number> {
  if (duePositions.length === 0) return 0
  const service = createWalletSovereignService(config, svcWallet, clientOverride)
  let settledCount = 0
  try {
    for (const pos of duePositions) {
      try {
        const { outcome, position: updated } = await service.settlePosition(pos, nowSec)
        if (outcome.result === 'settled') {
          // Re-read immediately before writing so concurrent writes from the Options screen are never overwritten.
          const fresh = readSovereignPositions(config.profile.id, xOnlyPubkey)
          writeSovereignPositions(config.profile.id, xOnlyPubkey, upsertSovereignPosition(fresh, updated))
          settledCount += 1
        }
      } catch {
        // Continue checking remaining due vaults.
      }
    }
    return settledCount
  } finally {
    service.dispose()
  }
}
