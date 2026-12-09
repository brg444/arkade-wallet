/**
 * Live wallet adapters for Arrangement B collateral-funded USD/BTC advances:
 * - Sovereign desk HTTP REST RFQ client (`GET /api/v1/info`, `POST /api/v1/rfq`)
 * - Wallet VTXO selection & offchain funding (`sendOffChain`)
 * - Arkade indexer chain-state inspection & post-fill VHTLC coin-expiry check
 * - Permissionless `OptionIntentV2.cancelAuto` execution & optional `executord` delegation
 * - Live Satora BTC -> Arbitrum USDC wiring & background crash-recovery reconciler
 */
import {
  arkade,
  ArkAddress,
  isVtxoSpent,
  networks,
  RestArkProvider,
  RestEmulatorProvider,
  RestIndexerProvider,
  SingleKey,
  Transaction,
  type ExtendedVirtualCoin,
  type IWallet,
  type ServiceWorkerWallet,
} from '@arkade-os/sdk'
import { planOffer, sideLimits, type DiscoveredMarket, type OfferPlan, type Side } from '@arkade-os/solver-discovery'
import { BTC_ASSET_ID, findMarket, QUOTE_OPTIONS } from '@arkade-os/swap/protocol'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { base64 } from '@scure/base'
import { normalizeAssetMinorUnits } from '../accountAssets'
import { getReceivingAddresses, sendOffChain } from '../asp'
import { consoleError } from '../logs'
import optionIntentV2ArtifactJson from './artifacts/option_intent_v2.artifact.json'
import {
  COLLATERAL_ADVANCE_DUST_SATS,
  CollateralAdvanceRejected,
  SOVEREIGN_OPTION_INTENT_V2_PROGRAM_ID,
  SOVEREIGN_OPTION_VAULT_V4_PROGRAM_ID,
  executeCollateralAdvance,
  reconcileCollateralAdvance,
  type CollateralAdvanceChainState,
  type CollateralAdvanceOutcome,
  type CollateralAdvancePositionRecord,
  type CollateralAdvanceRequestParams,
  type FundingCoinSummary,
  type PinnedSovereignKeys,
  type ReconcileCollateralAdvanceResult,
  type SovereignCollateralQuote,
  type VerifiedCollateralAdvance,
} from './collateralAdvance'
import { saveCollateralAdvancePosition } from './collateralAdvanceStorage'
import {
  USDC_DECIMALS,
  collateralAdvanceConfig,
  isTestnetUnusedOracleKey,
  resolvePinnedEmulatorPubkeyHex,
  type CollateralAdvanceConfig,
} from './config'
import type { UsdcSession } from './keys'
import type { UsdcSwapQuote } from './satora'
import { loadUsdcSwaps, removeUnfundedUsdcSwap, saveUsdcSwap, type UsdcSwapRecord } from './swaps'

export const SOVEREIGN_OPTION_PAIR = 'arkade:BTC->arkade:BTC-OPTION'
export const DEFAULT_FALLBACK_DELAY_S = BigInt(22_016)
export const DEFAULT_FINAL_EXIT_DELAY_S = BigInt(108_032)
export const MAINNET_FALLBACK_DELAY_S = BigInt(605_184)
export const MAINNET_FINAL_EXIT_DELAY_S = BigInt(691_200)
export const expectedFallbackDelayForNetwork = (network: PinnedSovereignKeys['network']): bigint =>
  network === 'bitcoin' ? MAINNET_FALLBACK_DELAY_S : DEFAULT_FALLBACK_DELAY_S
export const expectedFinalExitDelayForNetwork = (network: PinnedSovereignKeys['network']): bigint =>
  network === 'bitcoin' ? MAINNET_FINAL_EXIT_DELAY_S : DEFAULT_FINAL_EXIT_DELAY_S
export const DEFAULT_FILL_POLL_MS = 2_000
const FILL_DEADLINE_GRACE_S = 5
const TXID_RE = /^[0-9a-f]{64}$/

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>

export class CollateralAdvanceDeskRefusal extends Error {
  readonly reason: string
  readonly status: number

  constructor(reason: string, status: number) {
    super(`Desk refused quote: ${reason}`)
    this.name = 'CollateralAdvanceDeskRefusal'
    this.reason = reason
    this.status = status
  }
}

export interface SovereignDeskInfo {
  network: string
  deskPubkey: string
  oraclePubkey: string | null
  backupPubkey: string
  serverKey: string
  emulatorKey: string
  executorUrl: string | null
  spotCents: number | null
  collateralMinSats: bigint
  collateralMaxSats: bigint
  /** Per-position USD advance cap in cents advertised by desk `/api/v1/info` (e.g. 500_000 = $5,000). */
  maxAdvanceCents?: number | null
  draining: boolean
  oracleStale: boolean
  supportsV4: boolean
  supportsIntentV2: boolean
}

export interface IndexerCoinLike {
  txid: string
  vout: number
  value: number
  isSpent?: boolean
  spentBy?: string
  settledBy?: string
  arkTxId?: string
  isSwept?: boolean
  isUnrolled?: boolean
  expiresAt?: Date
}

export interface IndexerPageLike {
  current: number
  next: number
  total: number
}

export interface CollateralIndexerLike {
  getVtxos: (opts: {
    scripts: string[]
    spendableOnly?: boolean
    pageIndex?: number
    pageSize?: number
  }) => Promise<{ vtxos?: IndexerCoinLike[]; page?: IndexerPageLike }>
  getVirtualTxs: (txids: string[]) => Promise<{ txs?: string[] }>
}

const MAX_INDEXER_PAGES = 20

/** Fetch all indexer pages for a single script (L-3), deduplicating by `txid:vout`. */
export const getAllScriptVtxos = async (
  indexer: CollateralIndexerLike,
  scriptHex: string,
  spendableOnly?: boolean,
): Promise<IndexerCoinLike[]> => {
  const seen = new Set<string>()
  const out: IndexerCoinLike[] = []
  let pageIndex: number | undefined
  for (let i = 0; i < MAX_INDEXER_PAGES; i++) {
    const res = await indexer.getVtxos({
      scripts: [scriptHex],
      ...(spendableOnly !== undefined ? { spendableOnly } : {}),
      ...(pageIndex !== undefined ? { pageIndex } : {}),
    })
    for (const coin of res.vtxos ?? []) {
      const key = `${coin.txid.toLowerCase()}:${coin.vout}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push(coin)
    }
    const page = res.page
    if (!page || page.next <= page.current || page.next >= page.total) break
    pageIndex = page.next
  }
  return out
}

const randomHex32 = (): string => {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  return bytesToHex(bytes)
}

const isCoinSpentLike = (coin: IndexerCoinLike): boolean =>
  Boolean(coin.isSpent || coin.spentBy || coin.settledBy || coin.arkTxId)

const cleanTxid = (value: string | undefined): string => {
  const lower = (value ?? '').trim().toLowerCase()
  return TXID_RE.test(lower) ? lower : ''
}

const bip68ExitSequence = (seconds: bigint): bigint => {
  if (seconds <= BigInt(0) || seconds % BigInt(512) !== BigInt(0)) {
    throw new CollateralAdvanceRejected('exit delay must be a positive multiple of 512s')
  }
  return (BigInt(1) << BigInt(22)) | (seconds / BigInt(512))
}

const xOnlyBytes = (key: Uint8Array): Uint8Array => (key.length === 33 ? key.subarray(1) : key)

/**
 * Snap a target tenor in days to the nearest Friday 08:00 UTC aligned to Sovereign's 300s grid,
 * clamped safely inside `[nowSec + 2d, nowSec + 205d]`.
 */
export const nextFridayExpirySec = (daysFromNow: number, nowSec = Math.floor(Date.now() / 1000)): number => {
  const target = nowSec + Math.max(7, Math.min(200, Math.round(daysFromNow))) * 86_400
  const date = new Date(target * 1000)
  const utcDay = date.getUTCDay()
  let deltaDays = 5 - utcDay
  if (deltaDays > 3) deltaDays -= 7
  if (deltaDays < -3) deltaDays += 7
  const fridayUtc = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + deltaDays, 8, 0, 0) / 1000
  let expiry = Math.floor(fridayUtc / 300) * 300
  if (expiry < nowSec + 2 * 86_400) expiry += 7 * 86_400
  if (expiry > nowSec + 205 * 86_400) expiry -= 7 * 86_400
  return expiry
}

/** Fetch live desk capabilities, spot price, and emulator key from `GET /api/v1/info`. */
export const fetchSovereignDeskInfo = async (
  deskApiUrl: string,
  fetchFn: FetchLike = fetch,
  signal?: AbortSignal,
): Promise<SovereignDeskInfo> => {
  const res = await fetchFn(`${deskApiUrl.replace(/\/+$/, '')}/api/v1/info`, {
    headers: { Accept: 'application/json' },
    signal,
  })
  if (!res.ok) throw new Error(`Sovereign desk info failed: HTTP ${res.status}`)
  const body = (await res.json()) as {
    network?: string
    deskPubkey?: string
    oraclePubkey?: string | null
    backupPubkey?: string
    serverKey?: string
    emulatorKey?: string
    executorUrl?: string | null
    spotCents?: string | null
    limits?: { collateralMin?: string; collateralMax?: string; qMax?: string; maxAdvanceCents?: number | string }
    supportedPrograms?: { vault?: string[]; intent?: string[] }
    draining?: boolean
    oracleStale?: boolean
  }
  const vaultProgs = body.supportedPrograms?.vault ?? []
  const intentProgs = body.supportedPrograms?.intent ?? []
  const spotNum = body.spotCents ? Number(body.spotCents) : Number.NaN
  const rawMaxAdvance = body.limits?.maxAdvanceCents
  const parsedMaxAdvance =
    typeof rawMaxAdvance === 'number'
      ? rawMaxAdvance
      : typeof rawMaxAdvance === 'string' && rawMaxAdvance.trim()
        ? Number(rawMaxAdvance)
        : Number.NaN
  return {
    network: body.network ?? '',
    deskPubkey: (body.deskPubkey ?? '').toLowerCase(),
    oraclePubkey: body.oraclePubkey ? body.oraclePubkey.toLowerCase() : null,
    backupPubkey: (body.backupPubkey ?? '').toLowerCase(),
    serverKey: (body.serverKey ?? '').toLowerCase(),
    emulatorKey: (body.emulatorKey ?? '').toLowerCase(),
    executorUrl: body.executorUrl ?? null,
    spotCents: Number.isFinite(spotNum) && spotNum > 0 ? spotNum : null,
    collateralMinSats: BigInt(body.limits?.collateralMin ?? '10000'),
    collateralMaxSats: BigInt(body.limits?.collateralMax ?? body.limits?.qMax ?? '50000000'),
    maxAdvanceCents: Number.isFinite(parsedMaxAdvance) && parsedMaxAdvance > 0 ? Math.floor(parsedMaxAdvance) : null,
    draining: Boolean(body.draining),
    oracleStale: Boolean(body.oracleStale),
    supportsV4: vaultProgs.includes(SOVEREIGN_OPTION_VAULT_V4_PROGRAM_ID),
    supportsIntentV2: intentProgs.includes(SOVEREIGN_OPTION_INTENT_V2_PROGRAM_ID),
  }
}

export interface ArkadeUsdSwapPlan {
  market: DiscoveredMarket
  give: Side
  plan: OfferPlan
  quote: UsdcSwapQuote
}

/**
 * Quote a BTC -> Arkade USD asset swap (e.g. Mutinynet USDT `f121ac9b...0000`) using the
 * wallet's discovered `@arkade-os/swap` market, normalizing the output into 6-decimal
 * `UsdcSwapQuote` shape so all disclosure and cap checks share one code path with Satora.
 */
export const quoteArkadeUsdAssetSwap = (input: {
  markets: readonly DiscoveredMarket[]
  usdAssetId: string
  sats: bigint
  spotUsd: number
  carrierSats?: bigint
  safetyBps?: number
}): ArkadeUsdSwapPlan | null => {
  if (!(input.sats > BigInt(0)) || !Number.isFinite(input.spotUsd) || !(input.spotUsd > 0)) return null
  const found = findMarket([...input.markets], BTC_ASSET_ID, input.usdAssetId)
  if (!found?.market) return null
  const { market, give } = found
  const plan = planOffer({
    market,
    give,
    giveAmount: input.sats,
    feedValue: input.spotUsd,
    ...(input.carrierSats !== undefined ? { carrierSats: input.carrierSats } : {}),
    ...QUOTE_OPTIONS,
    ...(input.safetyBps !== undefined ? { safetyBps: input.safetyBps } : {}),
  })
  const giveLimits = sideLimits(market, give)
  const receiveSide: Side = give === 'base' ? 'quote' : 'base'
  const receiveLimits = sideLimits(market, receiveSide)
  const targetDecimals = give === 'base' ? market.quote_asset.decimals : market.base_asset.decimals
  const targetAmount = normalizeAssetMinorUnits(plan.receive.atomic, targetDecimals, USDC_DECIMALS)
  const feeSats = Math.ceil((Number(input.sats) * market.fee_bps) / 10_000)

  let minSats = giveLimits?.min ?? BigInt(1_000)
  let maxSats = giveLimits?.max ?? BigInt(100_000_000)
  if (receiveLimits?.max && receiveLimits.max > BigInt(0)) {
    const maxReceiveUsd = Number(normalizeAssetMinorUnits(receiveLimits.max, targetDecimals, USDC_DECIMALS)) / 1e6
    const maxReceiveSats = BigInt(Math.floor((maxReceiveUsd / input.spotUsd) * 1e8))
    if (maxReceiveSats > BigInt(0) && maxReceiveSats < maxSats) maxSats = maxReceiveSats
  }
  if (receiveLimits?.min && receiveLimits.min > BigInt(0)) {
    const minReceiveUsd = Number(normalizeAssetMinorUnits(receiveLimits.min, targetDecimals, USDC_DECIMALS)) / 1e6
    const minReceiveSats = BigInt(Math.ceil((minReceiveUsd / input.spotUsd) * 1e8))
    if (minReceiveSats > minSats) minSats = minReceiveSats
  }
  if (!plan.limits.withinLimits && input.sats <= maxSats) {
    maxSats = input.sats > BigInt(1) ? input.sats - BigInt(1) : BigInt(0)
  }

  return {
    market,
    give,
    plan,
    quote: {
      sourceAmount: input.sats,
      targetAmount,
      minSats,
      maxSats,
      feeSats,
    },
  }
}

/** Request an indicative or bound Arrangement B (`side=1, funding_mode=1`) quote over Sovereign HTTP REST. */
export const fetchDeskCollateralQuote = async (input: {
  deskApiUrl: string
  request: CollateralAdvanceRequestParams
  payoutPkScript: string
  payoutAmount?: bigint
  minCoinExpiry?: number
  indicative?: boolean
  rfqId?: string
  fetchFn?: FetchLike
  signal?: AbortSignal
}): Promise<SovereignCollateralQuote> => {
  const fetchFn = input.fetchFn ?? fetch
  const rfqId = input.rfqId ?? randomHex32()
  const payload = {
    v: 1,
    type: 'rfq_request',
    rfq_id: rfqId,
    pair: SOVEREIGN_OPTION_PAIR,
    amount_side: 'from',
    amount: input.request.collateralSats.toString(),
    supported_vault_programs: [SOVEREIGN_OPTION_VAULT_V4_PROGRAM_ID],
    supported_intent_programs: [SOVEREIGN_OPTION_INTENT_V2_PROGRAM_ID],
    ...(input.indicative ? { indicative: true } : {}),
    profile: {
      side: 1,
      funding_mode: 1,
      kind: input.request.kind,
      strike: input.request.strikeCents,
      limit: input.request.limitCents,
      expiry: input.request.expirySec,
      user_pubkey: input.request.userPubkey.toLowerCase(),
      user_pk_script: input.request.userPkScript.toLowerCase(),
      payout_pk_script: input.payoutPkScript.toLowerCase(),
      ...(input.payoutAmount !== undefined ? { payout_amount: input.payoutAmount.toString() } : {}),
      ...(input.minCoinExpiry !== undefined ? { min_coin_expiry: input.minCoinExpiry } : {}),
    },
  }

  const res = await fetchFn(`${input.deskApiUrl.replace(/\/+$/, '')}/api/v1/rfq`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(payload),
    signal: input.signal,
  })
  const body = (await res.json().catch(() => ({}))) as {
    type?: string
    rfq_id?: string
    reason?: string
    error?: string
  }
  if (!res.ok || body.type === 'rfq_refusal') {
    throw new CollateralAdvanceDeskRefusal(body.reason ?? body.error ?? `HTTP ${res.status}`, res.status)
  }
  if (body.type !== 'rfq_quote' || body.rfq_id !== rfqId) {
    throw new CollateralAdvanceRejected('desk returned malformed or mismatched rfq_quote')
  }
  return body as unknown as SovereignCollateralQuote
}

/**
 * Inspect wallet's spendable non-asset BTC VTXOs and map them into explicit `FundingCoinSummary[]`
 * carrying their Arkade expiry timestamps for fail-closed coin-expiry verification.
 */
export const selectWalletFundingCoins = async (
  wallet: Pick<ServiceWorkerWallet, 'getVtxos'>,
): Promise<FundingCoinSummary[]> => {
  const vtxos: ExtendedVirtualCoin[] = await wallet.getVtxos()
  return vtxos
    .filter((v) => !isVtxoSpent(v) && !v.isSwept && !v.isUnrolled && !(v.assets && v.assets.length > 0) && v.value > 0)
    .map((v) => ({
      valueSats: BigInt(v.value),
      ...(v.expiresAt && Number.isFinite(v.expiresAt.getTime())
        ? { expiresAtSec: Math.floor(v.expiresAt.getTime() / 1000) }
        : {}),
    }))
}

/** Inspect on-chain/Arkade state of a collateral-advance intent and vault directly from the indexer. */
export const inspectCollateralAdvanceChainState = async (
  position: Pick<
    CollateralAdvancePositionRecord,
    'intentPkScriptHex' | 'vaultPkScriptHex' | 'userPkScriptHex' | 'collateralSats'
  > & { writerPkScriptHex?: string },
  indexer: CollateralIndexerLike,
): Promise<CollateralAdvanceChainState> => {
  const collateral = BigInt(position.collateralSats)
  const vaultScript = position.vaultPkScriptHex.toLowerCase()
  const intentScript = position.intentPkScriptHex.toLowerCase()
  const userScript = position.userPkScriptHex.toLowerCase()
  const writerScript = position.writerPkScriptHex?.toLowerCase()

  const vaultVtxos = await getAllScriptVtxos(indexer, vaultScript)
  const matchingVaults = vaultVtxos.filter((c) => BigInt(c.value) >= collateral && Boolean(cleanTxid(c.txid)))

  // Any live unspent vault coin means the vault is still open (covers reboarded vaults).
  const liveVault = matchingVaults.find((c) => !isCoinSpentLike(c) && !c.isSwept && !c.isUnrolled)
  if (liveVault) {
    return { state: 'filled', fillTxid: cleanTxid(liveVault.txid) }
  }

  const spentVaults = matchingVaults.filter((c) => isCoinSpentLike(c))
  if (spentVaults.length > 0) {
    const spentVaultTxids = new Set(spentVaults.map((c) => cleanTxid(c.txid)))
    const fillTxid = cleanTxid(spentVaults[0]!.txid)
    const virtualIds: string[] = []
    const settledByIds: string[] = []
    const seen = new Set<string>()
    const pushId = (list: string[], raw: string | undefined) => {
      const id = cleanTxid(raw)
      if (!id || seen.has(id)) return
      seen.add(id)
      list.push(id)
    }
    for (const c of spentVaults) pushId(virtualIds, c.arkTxId)
    for (const c of spentVaults) pushId(virtualIds, c.spentBy)
    for (const c of spentVaults) pushId(settledByIds, c.settledBy)

    if (virtualIds.length > 0) {
      const txPage = await indexer.getVirtualTxs(virtualIds).catch(() => ({ txs: [] }))
      let settledTxid = ''
      let settledUserPayout: bigint | undefined
      for (const raw of txPage.txs ?? []) {
        let tx: Transaction
        try {
          tx = Transaction.fromPSBT(base64.decode(raw))
        } catch {
          continue
        }
        const txid = tx.id.toLowerCase()
        let toVault = BigInt(0)
        let toUser = BigInt(0)
        let toWriter = BigInt(0)
        let hasNonZeroOutput = false
        for (let i = 0; i < tx.outputsLength; i++) {
          const out = tx.getOutput(i)
          if (!out.script || out.amount === undefined) continue
          if (out.amount > BigInt(0)) hasNonZeroOutput = true
          const outScript = bytesToHex(out.script).toLowerCase()
          if (outScript === vaultScript) toVault += out.amount
          if (outScript === userScript) toUser += out.amount
          if (writerScript && outScript === writerScript) toWriter += out.amount
        }
        // A spend that recreates the vault coin is a reboard/renewal unless that renewed coin was also spent.
        if (toVault >= collateral) {
          if (!spentVaultTxids.has(txid)) {
            return { state: 'filled', fillTxid: txid }
          }
          continue
        }
        const verifiedRecipient = writerScript
          ? toUser > BigInt(0) || toWriter > BigInt(0)
          : toUser > BigInt(0) || hasNonZeroOutput
        if (!settledTxid && verifiedRecipient) {
          settledTxid = txid
          if (toUser > BigInt(0) || Boolean(writerScript)) {
            settledUserPayout = toUser
          }
        }
      }
      if (settledTxid) {
        return {
          state: 'settled',
          fillTxid,
          settleTxid: settledTxid,
          ...(settledUserPayout !== undefined ? { settlePayoutSats: settledUserPayout.toString() } : {}),
        }
      }
    }

    const allSpendIds = [...virtualIds, ...settledByIds]
    const fallbackSettleTxid = allSpendIds.find((id) => !spentVaultTxids.has(id)) ?? allSpendIds[0] ?? ''
    return {
      state: 'settled',
      fillTxid,
      settleTxid: fallbackSettleTxid,
    }
  }

  // Vault coin exists (e.g. swept or unrolled) without a spend tx — keep filled rather than falling through to intent.
  if (matchingVaults.length > 0) {
    return { state: 'filled', fillTxid: cleanTxid(matchingVaults[0]!.txid) }
  }

  const allIntentVtxos = await getAllScriptVtxos(indexer, intentScript)
  const intentCoins = allIntentVtxos.filter((c) => BigInt(c.value) >= collateral)
  const liveIntent = intentCoins.find((c) => !isCoinSpentLike(c))
  if (liveIntent) {
    return { state: 'intent_open' }
  }

  const spentCoins = intentCoins.filter((c) => isCoinSpentLike(c))
  const spentIds = [
    ...new Set(
      spentCoins.map((c) => cleanTxid(c.arkTxId || c.spentBy || c.settledBy)).filter((id): id is string => Boolean(id)),
    ),
  ]
  if (spentIds.length > 0) {
    const txPage = await indexer.getVirtualTxs(spentIds)
    for (const raw of txPage.txs ?? []) {
      let tx: Transaction
      try {
        tx = Transaction.fromPSBT(base64.decode(raw))
      } catch {
        continue
      }
      let toVault = BigInt(0)
      let toUser = BigInt(0)
      for (let i = 0; i < tx.outputsLength; i++) {
        const out = tx.getOutput(i)
        if (!out.script || out.amount === undefined) continue
        const outScript = bytesToHex(out.script).toLowerCase()
        if (outScript === vaultScript) toVault += out.amount
        if (outScript === userScript) toUser += out.amount
      }
      if (toVault >= collateral) return { state: 'filled', fillTxid: tx.id.toLowerCase() }
      if (toUser >= collateral) return { state: 'intent_cancelled', cancelTxid: tx.id.toLowerCase() }
    }
  }

  return { state: 'unfunded' }
}

/** Inspect the actual funded Satora VHTLC VTXO expiry after desk fill (M-4 post-fill defense). */
export const inspectFundedVhtlcCoinLive = async (
  fillTxid: string,
  vhtlcPkScriptHex: string,
  indexer: CollateralIndexerLike,
): Promise<{ expiresAtSec?: number } | null> => {
  const vtxos = await getAllScriptVtxos(indexer, vhtlcPkScriptHex.toLowerCase())
  const target =
    vtxos.find((c) => c.txid.toLowerCase() === fillTxid.toLowerCase()) ??
    vtxos.find((c) => !isCoinSpentLike(c)) ??
    vtxos[0]
  if (!target) return null
  if (target.expiresAt && Number.isFinite(target.expiresAt.getTime())) {
    return { expiresAtSec: Math.floor(target.expiresAt.getTime() / 1000) }
  }
  return {}
}

/** Poll the Arkade indexer until the desk fills `OptionVaultV4` or `OptionIntentV2.deadline` passes. */
export const waitForCollateralAdvanceFillLive = async (
  verified: VerifiedCollateralAdvance,
  indexer: CollateralIndexerLike,
  opts?: {
    nowSec?: () => number
    pollIntervalMs?: number
    sleep?: (ms: number) => Promise<void>
    signal?: AbortSignal
  },
): Promise<{ status: 'filled'; fillTxid: string } | { status: 'expired' }> => {
  const nowSec = opts?.nowSec ?? (() => Math.floor(Date.now() / 1000))
  const pollMs = opts?.pollIntervalMs ?? DEFAULT_FILL_POLL_MS
  const sleep =
    opts?.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve, reject) => {
        if (opts?.signal?.aborted) return reject(new Error('Fill polling aborted'))
        const id = setTimeout(() => {
          opts?.signal?.removeEventListener('abort', onAbort)
          resolve()
        }, ms)
        const onAbort = () => {
          clearTimeout(id)
          reject(new Error('Fill polling aborted'))
        }
        opts?.signal?.addEventListener('abort', onAbort, { once: true })
      }))

  const probe = {
    intentPkScriptHex: verified.intentPkScriptHex,
    vaultPkScriptHex: verified.vaultPkScriptHex,
    userPkScriptHex: verified.userPkScriptHex,
    writerPkScriptHex: verified.writerPkScriptHex,
    collateralSats: verified.collateralSats.toString(),
  }

  for (;;) {
    const chain = await inspectCollateralAdvanceChainState(probe, indexer)
    if (chain.state === 'filled' || chain.state === 'settled') return { status: 'filled', fillTxid: chain.fillTxid }
    if (chain.state === 'intent_cancelled') return { status: 'expired' }
    if (nowSec() >= verified.quote.deadline + FILL_DEADLINE_GRACE_S) {
      // One final check past deadline before declaring expired.
      const finalChain = await inspectCollateralAdvanceChainState(probe, indexer)
      if (finalChain.state === 'filled' || finalChain.state === 'settled') {
        return { status: 'filled', fillTxid: finalChain.fillTxid }
      }
      return { status: 'expired' }
    }
    await sleep(pollMs)
  }
}

export interface CancelIntentClientLike {
  serverKey: Uint8Array
  emulatorKey?: Uint8Array
  contract: (
    program: ReturnType<typeof arkade.programFromArtifact>,
    args: Record<string, bigint | Uint8Array>,
  ) => {
    functions: {
      cancel: () => {
        from: (coin: never) => {
          to: (script: Uint8Array, amount: bigint) => { send: () => Promise<{ txid: string }> }
        }
      }
    }
  }
}

/**
 * Execute permissionless `OptionIntentV2.cancel()` past wall-clock `deadline`, returning 100% of
 * locked collateral directly back to `userPkScriptHex`. Requires no user private key.
 */
export const cancelCollateralAdvanceIntentLive = async (
  position: CollateralAdvancePositionRecord,
  opts: {
    arkServerUrl: string
    emulatorUrl: string
    network: PinnedSovereignKeys['network']
    nowSec?: () => number
    sleep?: (ms: number) => Promise<void>
    connectClient?: () => Promise<{ client: CancelIntentClientLike; indexer: CollateralIndexerLike }>
  },
): Promise<string> => {
  const nowSec = opts.nowSec ?? (() => Math.floor(Date.now() / 1000))
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const waitSecs = position.deadline - nowSec()
  if (waitSecs > 0 && waitSecs <= 15) {
    await sleep((waitSecs + 1) * 1000)
  } else if (waitSecs > 15) {
    throw new Error(`Intent cannot be cancelled until deadline (${waitSecs}s remaining)`)
  }

  const { client, indexer } = opts.connectClient
    ? await opts.connectClient()
    : await (async () => {
        const indexerProvider = new RestIndexerProvider(opts.arkServerUrl)
        const connected = await arkade.Arkade.connect({
          arkade: new RestArkProvider(opts.arkServerUrl),
          indexer: indexerProvider,
          emulator: new RestEmulatorProvider(opts.emulatorUrl),
          identity: SingleKey.fromRandomBytes(),
          network: networks[opts.network],
        })
        return {
          client: connected as unknown as CancelIntentClientLike,
          indexer: indexerProvider as unknown as CollateralIndexerLike,
        }
      })()

  if (!client.emulatorKey) throw new Error('Arkade emulator key unavailable for cancel')
  const pinnedEmulatorHex = resolvePinnedEmulatorPubkeyHex(opts.network)
  if (!opts.connectClient && pinnedEmulatorHex && bytesToHex(client.emulatorKey).toLowerCase() !== pinnedEmulatorHex) {
    throw new CollateralAdvanceRejected('Arkade emulator key during cancel does not match wallet pin')
  }
  const serverKey = xOnlyBytes(client.serverKey)
  const intentProgram = arkade.programFromArtifact(optionIntentV2ArtifactJson as unknown as arkade.ContractArtifact)
  const intent = client.contract(intentProgram, {
    userPk: hexToBytes(position.userPubkey.toLowerCase().slice(-64)),
    'userScript.program': hexToBytes(position.userPkScriptHex.slice(4)),
    'userScript.version': BigInt(1),
    'solverScript.program': hexToBytes(position.writerPkScriptHex.slice(4)),
    'solverScript.version': BigInt(1),
    'optionScript.program': hexToBytes(position.vaultPkScriptHex.slice(4)),
    'optionScript.version': BigInt(1),
    'payoutScript.program': hexToBytes(position.payoutPkScriptHex.slice(4)),
    'payoutScript.version': BigInt(1),
    side: BigInt(1),
    fundingMode: BigInt(1),
    collateral: BigInt(position.collateralSats),
    premium: BigInt(position.premiumSats),
    payoutAmount: BigInt(position.payoutSats),
    deadline: BigInt(position.deadline),
    exit: bip68ExitSequence(BigInt(position.exitSec)),
    server: serverKey,
  })
  const rebuiltIntentScript = (intent as unknown as { pkScript?: Uint8Array }).pkScript
  if (
    rebuiltIntentScript &&
    bytesToHex(rebuiltIntentScript).toLowerCase() !== position.intentPkScriptHex.toLowerCase()
  ) {
    throw new CollateralAdvanceRejected('rebuilt OptionIntentV2 script does not match stored position')
  }

  const spendableVtxos = await getAllScriptVtxos(indexer, position.intentPkScriptHex.toLowerCase(), true)
  const coins = spendableVtxos.filter((c) => !isCoinSpentLike(c) && BigInt(c.value) > COLLATERAL_ADVANCE_DUST_SATS)
  if (coins.length === 0) {
    const chain = await inspectCollateralAdvanceChainState(position, indexer)
    if (chain.state === 'intent_cancelled') return chain.cancelTxid
    if (chain.state === 'filled' || chain.state === 'settled') {
      throw new Error(`Intent already filled by desk (${chain.fillTxid}); reconcile instead of cancelling`)
    }
    throw new Error('No refundable intent coin found to cancel')
  }

  const userScript = hexToBytes(position.userPkScriptHex)
  let lastTxid = ''
  for (const coin of coins) {
    const sent = await intent.functions
      .cancel()
      .from(coin as never)
      .to(userScript, BigInt(coin.value))
      .send()
    lastTxid = sent.txid
  }
  return lastTxid
}

const scriptNumHex = (n: bigint): string => {
  const out: number[] = []
  for (let v = n; v > BigInt(0); v >>= BigInt(8)) out.push(Number(v & BigInt(0xff)))
  if (out.length && out[out.length - 1]! & 0x80) out.push(0)
  return out.map((b) => b.toString(16).padStart(2, '0')).join('')
}

const flattenArtifact = (artifact: arkade.ContractArtifact): Record<string, unknown> => ({
  ...artifact,
  constructorInputs: (artifact.constructorInputs ?? []).flatMap((inp) =>
    inp.type === 'ScriptPubKey'
      ? [
          { name: `${inp.name}.program`, type: 'bytes32' },
          { name: `${inp.name}.version`, type: 'int' },
        ]
      : [inp],
  ),
})

const buildCancelIntentV2Template = (artifactId: string) => ({
  format: 'template/v1',
  type: 'virtual',
  variables: {
    user_pk: 'pubkey',
    user_program: 'bytes32',
    solver_program: 'bytes32',
    option_program: 'bytes32',
    payout_program: 'bytes32',
    side: 'int',
    funding_mode: 'int',
    collateral: 'int',
    premium: 'int',
    payout_amount: 'int',
    deadline: 'int',
    exit: 'int',
  },
  inputs: [
    {
      name: 'intent',
      contract: {
        definition: { artifact: artifactId },
        arguments: {
          userPk: '<user_pk>',
          'userScript.program': '<user_program>',
          'userScript.version': '01',
          'solverScript.program': '<solver_program>',
          'solverScript.version': '01',
          'optionScript.program': '<option_program>',
          'optionScript.version': '01',
          'payoutScript.program': '<payout_program>',
          'payoutScript.version': '01',
          side: '<side>',
          fundingMode: '<funding_mode>',
          collateral: '<collateral>',
          premium: '<premium>',
          payoutAmount: '<payout_amount>',
          deadline: '<deadline>',
          exit: '<exit>',
        },
      },
      spend: { function: 'cancelAuto', leaf: 'cancelCltv' },
    },
  ],
  outputs: [{ name: 'refund', index: 0, value: { from: 'intent' }, locking: '5120<user_program>' }],
  packets: { output_index: 1 },
})

/**
 * Best-effort registration of `OptionIntentV2.cancelAuto` on Sovereign `executord` prior to funding.
 * Verifies `GET /v1/info` against pinned Arkade server + emulator keys, then submits
 * `POST /v1/artifact`, `POST /v1/template`, and `POST /v1/delegation`.
 */
export const registerIntentV2AutoCancel = async (
  verified: VerifiedCollateralAdvance,
  executorUrl: string | undefined,
  pinned?: Pick<PinnedSovereignKeys, 'serverKey' | 'emulatorKey'>,
  fetchFn: FetchLike = fetch,
): Promise<boolean> => {
  if (!executorUrl) return false
  const base = executorUrl.replace(/\/+$/, '')
  const artifact = optionIntentV2ArtifactJson as unknown as arkade.ContractArtifact
  try {
    if (pinned) {
      const infoRes = await fetchFn(`${base}/v1/info`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(5_000),
      })
      if (!infoRes.ok) return false
      const info = (await infoRes.json()) as {
        operatorPubkey?: string
        serverPubkey?: string
        emulatorPubkey?: string
      }
      const tail64 = (raw = '') => raw.trim().toLowerCase().slice(-64)
      const expectedServer = bytesToHex(xOnlyBytes(pinned.serverKey)).toLowerCase()
      const expectedEmulator = bytesToHex(xOnlyBytes(pinned.emulatorKey)).toLowerCase()
      if (tail64(info.operatorPubkey ?? info.serverPubkey) !== expectedServer) return false
      if (tail64(info.emulatorPubkey) !== expectedEmulator) return false
    }

    const artifactRes = await fetchFn(`${base}/v1/artifact`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ document: JSON.stringify(flattenArtifact(artifact)) }),
      signal: AbortSignal.timeout(8_000),
    })
    if (!artifactRes.ok) return false
    const artifactBody = (await artifactRes.json()) as { artifact?: { id?: string }; id?: string }
    const artifactId = artifactBody.artifact?.id ?? artifactBody.id
    if (!artifactId) return false

    const tmplRes = await fetchFn(`${base}/v1/template`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ document: JSON.stringify(buildCancelIntentV2Template(artifactId)) }),
      signal: AbortSignal.timeout(8_000),
    })
    if (!tmplRes.ok) return false
    const tmplBody = (await tmplRes.json()) as { template?: { id?: string }; id?: string }
    const templateId = tmplBody.template?.id ?? tmplBody.id
    if (!templateId) return false

    const delRes = await fetchFn(`${base}/v1/delegation`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        templateId,
        variables: {
          user_pk: `02${verified.userPubkey}`,
          user_program: verified.userPkScriptHex.slice(4),
          solver_program: verified.writerPkScriptHex.slice(4),
          option_program: verified.vaultPkScriptHex.slice(4),
          payout_program: verified.payoutPkScriptHex.slice(4),
          side: '01',
          funding_mode: '01',
          collateral: scriptNumHex(verified.collateralSats),
          premium: scriptNumHex(verified.premiumSats),
          payout_amount: scriptNumHex(verified.payoutSats),
          deadline: scriptNumHex(BigInt(verified.quote.deadline)),
          exit: scriptNumHex(bip68ExitSequence(BigInt(verified.exitSec))),
        },
      }),
      signal: AbortSignal.timeout(8_000),
    })
    return delRes.ok
  } catch (err) {
    // Non-fatal: UsdcProvider's background reconciler also executes permissionless cancelAuto past deadline.
    consoleError(err, 'failed to register OptionIntentV2 auto-cancel delegation')
    return false
  }
}

export const resolvePinnedSovereignKeys = (input: {
  cfg: CollateralAdvanceConfig
  arkServerPubkey: string
  network: PinnedSovereignKeys['network']
  /** Optional emulator key advertised by desk `/api/v1/info`, checked strictly against local pin (never trusted). */
  reportedDeskEmulatorKeyHex?: string
}): PinnedSovereignKeys => {
  const { cfg, arkServerPubkey, network, reportedDeskEmulatorKeyHex } = input
  if (!cfg.deskPubkey || !cfg.oraclePubkey || !cfg.oracleBPubkey || !cfg.oracleCPubkey || !cfg.backupPubkey) {
    throw new CollateralAdvanceRejected('Sovereign V4 pinned keys are not fully configured')
  }
  if (
    network === 'bitcoin' &&
    (isTestnetUnusedOracleKey(cfg.oracleBPubkey) || isTestnetUnusedOracleKey(cfg.oracleCPubkey))
  ) {
    throw new CollateralAdvanceRejected('mainnet requires real pinned backup oracle relayers, not testnet NUMS keys')
  }
  const cleanServer = arkServerPubkey.trim().toLowerCase()
  if (!/^[0-9a-f]{64,66}$/.test(cleanServer)) {
    throw new CollateralAdvanceRejected('invalid Arkade server pubkey')
  }
  const pinnedEmulator = resolvePinnedEmulatorPubkeyHex(network, cfg)
  if (!pinnedEmulator) {
    throw new CollateralAdvanceRejected(`no pinned compressed Arkade emulator pubkey configured for network ${network}`)
  }
  const deskReported = reportedDeskEmulatorKeyHex?.trim().toLowerCase()
  if (deskReported && deskReported !== pinnedEmulator) {
    throw new CollateralAdvanceRejected(
      'desk advertised a foreign emulator pubkey that does not match this wallet’s pinned key',
    )
  }
  return {
    deskPubkey: cfg.deskPubkey,
    oraclePubkey: cfg.oraclePubkey,
    oracleBPubkey: cfg.oracleBPubkey,
    oracleCPubkey: cfg.oracleCPubkey,
    backupPubkey: cfg.backupPubkey,
    serverKey: xOnlyBytes(hexToBytes(cleanServer)),
    emulatorKey: hexToBytes(pinnedEmulator),
    network,
  }
}

/**
 * Execute the complete live Arrangement B flow against Sovereign desk, Arkade, and Satora,
 * wiring durable position storage, Satora swap persistence, and permissionless cancelAuto.
 */
export const runLiveCollateralAdvance = async (input: {
  request: CollateralAdvanceRequestParams
  wallet: ServiceWorkerWallet
  arkServerUrl: string
  arkServerPubkey: string
  network: PinnedSovereignKeys['network']
  expectedExitSec: bigint
  spotCents: number
  /** Optional desk-advertised emulator key to cross-check against wallet pin (never used as fallback). */
  reportedDeskEmulatorKeyHex?: string
  session?: UsdcSession
  config?: CollateralAdvanceConfig
  advanceBufferBps?: number
  minTargetUsdc?: bigint
  minPayoutSats?: bigint
  recordSwap: (record: UsdcSwapRecord) => void
  recordPosition?: (record: CollateralAdvancePositionRecord) => void
  onStage?: (stage: 'quoting' | 'verifying' | 'funding' | 'waiting_fill' | 'cancelling') => void
  signal?: AbortSignal
  /** Injectable test hooks (defaults use real HTTP, Arkade SDK, and Satora SDK). */
  deps?: {
    fetchFn?: FetchLike
    indexer?: CollateralIndexerLike
    fundIntent?: (intentAddress: string, amountSats: bigint) => Promise<string>
    fundingCoins?: readonly FundingCoinSummary[]
    cancelIntent?: (position: CollateralAdvancePositionRecord) => Promise<string>
    nowSec?: () => number
    pollIntervalMs?: number
    sleep?: (ms: number) => Promise<void>
  }
}): Promise<CollateralAdvanceOutcome> => {
  const cfg = input.config ?? collateralAdvanceConfig(input.network)
  if (!cfg.deskApiUrl || !cfg.emulatorUrl) {
    throw new CollateralAdvanceRejected('Sovereign deskApiUrl and emulatorUrl must be configured')
  }
  const deskApiUrl = cfg.deskApiUrl
  const emulatorUrl = cfg.emulatorUrl
  const pinned = resolvePinnedSovereignKeys({
    cfg,
    arkServerPubkey: input.arkServerPubkey,
    network: input.network,
    reportedDeskEmulatorKeyHex: input.reportedDeskEmulatorKeyHex,
  })
  const fetchFn = input.deps?.fetchFn ?? fetch
  const indexer: CollateralIndexerLike =
    input.deps?.indexer ?? (new RestIndexerProvider(input.arkServerUrl) as unknown as CollateralIndexerLike)
  const nowSec = input.deps?.nowSec ?? (() => Math.floor(Date.now() / 1000))
  const persistPosition = (record: CollateralAdvancePositionRecord) => {
    saveCollateralAdvancePosition(record, nowSec())
    input.recordPosition?.(record)
  }

  const fundingCoins = input.deps?.fundingCoins ?? (await selectWalletFundingCoins(input.wallet))

  let satoraHandlers: Parameters<typeof executeCollateralAdvance>[0]['satora']
  if (input.request.payoutMode === 'usdc') {
    if (!input.session) {
      throw new CollateralAdvanceRejected('Unlock your USD account before starting a USD collateral advance')
    }
    const satoraMod = await import('./satora')
    const client = await satoraMod.satoraClient(input.session, input.arkServerUrl)
    const { offchainAddr } = await getReceivingAddresses(input.wallet as unknown as IWallet)
    const usdcSession = input.session
    satoraHandlers = {
      fetchQuote: (sats) => satoraMod.quoteToUsdc(client, sats),
      createSwap: async (sats) => {
        const swap = await satoraMod.createToUsdcSwap(client, usdcSession, sats, offchainAddr, {
          arkServerPubkey: input.arkServerPubkey,
          network: input.network,
        })
        if (!swap.vhtlcRefundLocktimeSec) {
          await satoraMod.forgetUnfundedSwap(client, swap.record.id)
          throw new CollateralAdvanceRejected('Satora swap missing verified vhtlcRefundLocktimeSec')
        }
        return {
          swap,
          vhtlcRefundLocktimeSec: swap.vhtlcRefundLocktimeSec,
          evmRefundLocktimeSec: swap.record.evmTerms?.refundLocktime,
          swapCreatedAtSec: swap.swapCreatedAtSec,
        }
      },
      createdTerms: satoraMod.createdTerms,
      forgetSwap: async (swapId) => {
        await satoraMod.forgetUnfundedSwap(client, swapId)
        removeUnfundedUsdcSwap(swapId)
      },
      recordSwap: input.recordSwap,
    }
  }

  return executeCollateralAdvance({
    request: input.request,
    pinned,
    spotCents: input.spotCents,
    nowSec,
    expectedExitSec: input.expectedExitSec,
    expectedFallbackDelaySec: expectedFallbackDelayForNetwork(input.network),
    expectedFinalExitDelaySec: expectedFinalExitDelayForNetwork(input.network),
    advanceBufferBps: input.advanceBufferBps,
    minTargetUsdc: input.minTargetUsdc,
    minPayoutSats: input.minPayoutSats,
    fundingCoins,
    requestQuote: async ({ payoutPkScript, payoutAmount, minCoinExpiry, indicative }) => {
      input.onStage?.('quoting')
      return fetchDeskCollateralQuote({
        deskApiUrl,
        request: input.request,
        payoutPkScript,
        payoutAmount,
        minCoinExpiry,
        indicative,
        fetchFn,
        signal: input.signal,
      })
    },
    registerAutoCancel: async (verified) => {
      input.onStage?.('verifying')
      await registerIntentV2AutoCancel(verified, cfg.executorUrl, pinned, fetchFn)
    },
    recordPosition: persistPosition,
    inspectFundedVhtlcCoin: (fillTxid, vhtlcPkScriptHex) =>
      inspectFundedVhtlcCoinLive(fillTxid, vhtlcPkScriptHex, indexer),
    satora: satoraHandlers,
    fundIntent: async (intentAddress, amountSats) => {
      input.onStage?.('funding')
      if (input.deps?.fundIntent) return input.deps.fundIntent(intentAddress, amountSats)
      return sendOffChain(input.wallet as unknown as IWallet, Number(amountSats), intentAddress)
    },
    waitForFill: async (verified) => {
      input.onStage?.('waiting_fill')
      return waitForCollateralAdvanceFillLive(verified, indexer, {
        nowSec,
        pollIntervalMs: input.deps?.pollIntervalMs,
        sleep: input.deps?.sleep,
        signal: input.signal,
      })
    },
    cancelIntent: async (verified) => {
      input.onStage?.('cancelling')
      const posSnapshot: CollateralAdvancePositionRecord = {
        rfqId: verified.quote.rfqId,
        status: 'cancelling',
        payoutMode: input.request.payoutMode,
        kind: verified.kind,
        strikeCents: verified.strikeCents,
        limitCents: verified.limitCents,
        userPubkey: verified.userPubkey,
        userPkScriptHex: verified.userPkScriptHex,
        writerPkScriptHex: verified.writerPkScriptHex,
        exitSec: verified.exitSec,
        intentAddress: verified.intentAddress,
        intentPkScriptHex: verified.intentPkScriptHex,
        vaultAddress: verified.vaultAddress,
        vaultPkScriptHex: verified.vaultPkScriptHex,
        payoutPkScriptHex: verified.payoutPkScriptHex,
        collateralSats: verified.collateralSats.toString(),
        premiumSats: verified.premiumSats.toString(),
        payoutSats: verified.payoutSats.toString(),
        deadline: verified.quote.deadline,
        expiry: verified.quote.expiry,
        voidAfter: verified.quote.voidAfter,
        createdAt: nowSec() * 1000,
        updatedAt: nowSec() * 1000,
      }
      if (input.deps?.cancelIntent) return input.deps.cancelIntent(posSnapshot)
      return cancelCollateralAdvanceIntentLive(posSnapshot, {
        arkServerUrl: input.arkServerUrl,
        emulatorUrl,
        network: input.network,
        nowSec,
        sleep: input.deps?.sleep,
      })
    },
  })
}

/**
 * Live crash-recovery reconciler called by `UsdcProvider` on boot / interval for any persisted
 * `CollateralAdvancePositionRecord` left in `'funding_attempted'`, `'cancelling'`, or `'recovery_needed'`.
 */
export const reconcileLiveCollateralAdvance = async (input: {
  position: CollateralAdvancePositionRecord
  arkServerUrl: string
  emulatorUrl: string
  network: PinnedSovereignKeys['network']
  session?: UsdcSession
  nowSec?: number
  recordPosition?: (record: CollateralAdvancePositionRecord) => void
  recordSwap?: (record: UsdcSwapRecord) => void
  deps?: {
    indexer?: CollateralIndexerLike
    cancelIntent?: (position: CollateralAdvancePositionRecord) => Promise<string>
    forgetSwap?: (swapId: string) => Promise<void>
  }
}): Promise<ReconcileCollateralAdvanceResult> => {
  const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000)
  const indexer: CollateralIndexerLike =
    input.deps?.indexer ?? (new RestIndexerProvider(input.arkServerUrl) as unknown as CollateralIndexerLike)

  const persistPosition = (record: CollateralAdvancePositionRecord) => {
    saveCollateralAdvancePosition(record, nowSec)
    input.recordPosition?.(record)
  }

  const markSwapFunded = (swapId: string, fillTxid: string) => {
    const existing = loadUsdcSwaps().find((s) => s.id === swapId)
    if (!existing) return
    const updated: UsdcSwapRecord = {
      ...existing,
      funded: true,
      arkadeTxid: fillTxid,
      updatedAt: nowSec * 1000,
    }
    saveUsdcSwap(updated)
    input.recordSwap?.(updated)
  }

  const forgetSwap = async (swapId: string) => {
    if (input.deps?.forgetSwap) {
      await input.deps.forgetSwap(swapId)
      return
    }
    if (!input.session) {
      throw new Error('USD account session is locked; retry swap cleanup once unlocked')
    }
    const satoraMod = await import('./satora')
    const client = await satoraMod.satoraClient(input.session, input.arkServerUrl)
    await satoraMod.forgetUnfundedSwap(client, swapId)
    removeUnfundedUsdcSwap(swapId)
  }

  return reconcileCollateralAdvance({
    position: input.position,
    nowSec,
    inspectChainState: (pos) => inspectCollateralAdvanceChainState(pos, indexer),
    cancelIntent: (pos) =>
      input.deps?.cancelIntent
        ? input.deps.cancelIntent(pos)
        : cancelCollateralAdvanceIntentLive(pos, {
            arkServerUrl: input.arkServerUrl,
            emulatorUrl: input.emulatorUrl,
            network: input.network,
            nowSec: () => nowSec,
          }),
    recordPosition: persistPosition,
    satora: input.position.swapId ? { markSwapFunded, forgetSwap } : undefined,
  })
}

/** Decode an Arkade Bech32m address into its canonical lowercase P2TR `5120<64-hex>` script. */
export const arkAddressToPkScriptHex = (address: string): string =>
  bytesToHex(ArkAddress.decode(address).pkScript).toLowerCase()
