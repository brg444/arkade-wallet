/**
 * Live multi-MM wallet adapters for Tokenized Fungible Non-Callable BTC-Backed Loans (NCL V1):
 * - Standardized series catalog discovery & zero-trust verification across competing MM desks
 * - Client-side C1 genesis audit against Arkade indexer
 * - Multi-MM competitive open & early-exit RFQs (`rankNclOpenQuotes`, `rankNclCashlessExitQuotes`, `rankNclUsdRepayQuotes`)
 * - Atomic funding, polling, and permissionless `cancelCltv` refund for open & exit intents
 * - Live Arkade Long-token balance scanning & permissionless post-maturity 2-of-3 quorum redemption (`NclVaultV1.redeemLong`)
 */
import {
  arkade,
  ArkAddress,
  asset,
  buildOffchainTx,
  ConditionWitness,
  CSVMultisigTapscript,
  DefaultVtxo,
  EmulatorPacket,
  Extension,
  isVtxoSpent,
  P2A,
  PrevArkTxField,
  RestArkProvider,
  RestEmulatorProvider,
  RestIndexerProvider,
  setArkPsbtField,
  Transaction,
  VtxoScript,
  type ArkTxInput,
  type ExtendedVirtualCoin,
  type ExtensionPacket,
  type IWallet,
  type ServiceWorkerWallet,
} from '@arkade-os/sdk'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { base64 } from '@scure/base'
import { InsufficientFundsError, sendAssets, sendOffChain } from '../operator'
import { resolvePinnedEmulatorPubkeyHex, type NclWalletConfig, type SovereignNetwork } from './config'

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>

/** Decode an Arkade Bech32m address into its canonical lowercase P2TR `5120<64-hex>` script. */
export const arkAddressToPkScriptHex = (address: string): string =>
  bytesToHex(ArkAddress.decode(address).pkScript).toLowerCase()

/**
 * Inspect wallet's spendable non-asset BTC VTXOs and map them into explicit funding coin summaries
 * carrying their Arkade expiry timestamps for fail-closed coin-expiry verification.
 */
export const selectWalletFundingCoins = async (
  wallet: Pick<ServiceWorkerWallet, 'getVtxos'>,
): Promise<{ valueSats: bigint; expiresAtSec?: number }[]> => {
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
import {
  assertV1ProgramVersion,
  bindAndVerifyNclExitQuote,
  bindAndVerifyNclOpenQuote,
  bindNclExitIntentClient,
  bindNclOpenIntentClient,
  bindNclSeriesClient,
  NCL_CARRIER_SATS,
  NCL_DUST_SATS,
  nclLongPayoff,
  parseNclOracleFixing,
  rankNclCashlessExitQuotes,
  rankNclOpenQuotes,
  rankNclUsdRepayQuotes,
  selectNclQuorumFixing,
  verifyNclSeriesDescriptor,
  verifyNclSeriesGenesisAudit,
  type BoundNclSeriesClient,
  type NclGenesisAuditOutcome,
  type NclLiveControlHolder,
  type NclPinnedVerificationKeys,
  type NclPositionRecord,
  type NclQuorumFixing,
  type NclWireExitQuote,
  type NclWireOpenQuote,
  type NclWireSeriesDescriptor,
  type VerifiedNclExitQuote,
  type VerifiedNclOpenQuote,
  type VerifiedNclOracleFixing,
} from './ncl'
import { saveNclPosition } from './storage'
import {
  nclRepaymentCents,
  normalizeBorrowPubkey,
  toNclPositionBase,
  type NclFundingAttemptedPosition,
  type NclOpenPosition,
} from './types'

const { AssetGroup, AssetId, AssetInput, AssetOutput, Packet } = asset
const MAX_INDEXER_PAGES = 20
const DEFAULT_POLL_MS = 2_000

const DEFINITE_PRE_SEND_ERROR_RE =
  /insufficient\s+(?:funds|balance|assets?)|not enough\s+(?:funds|balance|btc|sats|assets?)|below dust/i

/** True only for definite local/pre-broadcast rejections where zero funds left the wallet. */
export const isDefiniteNclPreSendError = (err: unknown): boolean => {
  if (err instanceof InsufficientFundsError) return true
  const msg = err instanceof Error ? err.message : typeof err === 'string' ? err : ''
  return DEFINITE_PRE_SEND_ERROR_RE.test(msg)
}

/** Restore an active NCL loan by clearing all in-flight early-exit intent fields. */
export const clearNclExitIntentState = (
  pos: NclPositionRecord,
  updatedAt = Math.floor(Date.now() / 1000),
): NclOpenPosition => ({
  ...toNclPositionBase(pos),
  status: 'open',
  updatedAt,
})

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export interface NclCatalogEntry {
  series: BoundNclSeriesClient
  /** Competing MM desk base URLs advertising this exact verified series. */
  deskUrls: string[]
  /** Best indicative metrics merged across all reporting MMs (highest LTV / lowest APR). */
  bestIndicative: {
    openingLtv: number
    simpleApr: number
    advanceCentsPerBtc: bigint
    repaymentCentsPerBtc: bigint
    capCentsPerBtc: bigint | null
    daysToMaturity: number
    bestDeskUrl: string
  } | null
  usdAssetId: string | null
  usdDecimals: number
  spotCents: number | null
  /** The largest loan any desk advertising this series says it can fill now, when desks report it. */
  maxLoanCents?: bigint | null
  /** False when every desk advertising this series has paused new opens (e.g. `accepting_opens: false` / draining). */
  acceptingOpens?: boolean
}

export interface NclPreviewQuoteSummary {
  deskUrl: string
  mmId: string
  seriesId: string
  payoutRail: 'btc' | 'usd'
  loanAmountCents: bigint
  btcNotionalSats: bigint
  payoutAmount: bigint
  payoutAssetId: string | null
  repaymentAmountCents: bigint
  capAmountCents: bigint | null
  openingLtv: number
  simpleApr: number
  validUntil: number
}

export interface NclExitPreviewSummary {
  deskUrl: string
  mmId: string
  seriesId: string
  mode: 'cashless' | 'usd_repay'
  btcNotionalSats: bigint
  netBtcOutSats: bigint
  repayUsdCents: bigint | null
  repayUsdUnits: bigint | null
  repayAssetId: string | null
  validUntil: number
}

interface NclWireCatalogResponse {
  mm_id?: string
  network?: string
  usd_asset_id?: string | null
  usd_decimals?: number
  spot_cents?: string | null
  draining?: boolean
  accepting_opens?: boolean
  /** The most this desk can lend on one loan right now (its cap and its float), integer cents. */
  max_loan_cents?: string | null
  series?: NclWireSeriesDescriptor[]
}

/**
 * Fetch and cryptographically verify active standardized NCL series across all configured MM desk URLs.
 * Series failing local Taproot / assetId / pinned-key verification are silently dropped (fail-closed).
 */
export const fetchNclSeriesCatalog = async (opts: {
  deskUrls: readonly string[]
  pins: NclPinnedVerificationKeys
  /** Optional wallet-pinned Rail B USD AssetId; desk-advertised USD assets are ignored unless matching this pin. */
  pinnedUsdAssetId?: string
  pinnedUsdDecimals?: number
  includeExpired?: boolean
  fetchFn?: FetchLike
}): Promise<{ entries: NclCatalogEntry[]; failedDesks: { deskUrl: string; error: string }[] }> => {
  const fetchFn = opts.fetchFn ?? fetch
  const qs = opts.includeExpired ? '?include_expired=1' : ''
  const byId = new Map<string, NclCatalogEntry>()
  const failedDesks: { deskUrl: string; error: string }[] = []
  const pinnedUsdId = opts.pinnedUsdAssetId?.trim().toLowerCase()
  const pinnedUsdDec = opts.pinnedUsdDecimals ?? 2

  await Promise.all(
    opts.deskUrls.map(async (rawUrl) => {
      const deskUrl = rawUrl.replace(/\/+$/, '')
      try {
        const res = await fetchFn(`${deskUrl}/api/v1/ncl/series${qs}`, {
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(8_000),
        })
        if (!res.ok) {
          failedDesks.push({ deskUrl, error: `HTTP ${res.status}` })
          return
        }
        const body = (await res.json()) as NclWireCatalogResponse
        const spotCents = body.spot_cents && /^[0-9]+$/.test(body.spot_cents) ? Number(body.spot_cents) : null
        const deskUsdId = typeof body.usd_asset_id === 'string' ? body.usd_asset_id.trim().toLowerCase() : ''
        const deskUsdDec =
          typeof body.usd_decimals === 'number' && Number.isInteger(body.usd_decimals) ? body.usd_decimals : 2
        // Only enable Rail B USD asset when it strictly matches wallet-pinned USD asset & decimals (Case D).
        const usdAssetId = pinnedUsdId && deskUsdId === pinnedUsdId && deskUsdDec === pinnedUsdDec ? pinnedUsdId : null
        const usdDecimals = pinnedUsdDec
        const maxLoanCents =
          typeof body.max_loan_cents === 'string' && /^[0-9]{1,15}$/.test(body.max_loan_cents)
            ? BigInt(body.max_loan_cents)
            : null
        const deskAcceptingOpens = body.accepting_opens !== false && body.draining !== true

        for (const wire of body.series ?? []) {
          let verified: BoundNclSeriesClient
          try {
            verified = verifyNclSeriesDescriptor(wire, opts.pins)
          } catch {
            continue
          }
          const ind = wire.indicative
            ? {
                openingLtv: wire.indicative.opening_ltv,
                simpleApr: wire.indicative.simple_apr,
                advanceCentsPerBtc: BigInt(wire.indicative.advance_cents_per_btc),
                repaymentCentsPerBtc: BigInt(wire.indicative.repayment_cents_per_btc),
                capCentsPerBtc: wire.indicative.cap_cents_per_btc ? BigInt(wire.indicative.cap_cents_per_btc) : null,
                daysToMaturity: wire.indicative.days_to_maturity,
                bestDeskUrl: deskUrl,
              }
            : null
          const existing = byId.get(verified.seriesId)
          if (!existing) {
            byId.set(verified.seriesId, {
              series: verified,
              deskUrls: [deskUrl],
              bestIndicative: ind,
              usdAssetId,
              usdDecimals,
              spotCents,
              maxLoanCents,
              acceptingOpens: deskAcceptingOpens,
            })
          } else {
            if (!existing.deskUrls.includes(deskUrl)) existing.deskUrls.push(deskUrl)
            if (ind && (!existing.bestIndicative || ind.openingLtv > existing.bestIndicative.openingLtv)) {
              existing.bestIndicative = ind
            }
            if (maxLoanCents !== null && (existing.maxLoanCents ?? BigInt(-1)) < maxLoanCents) {
              existing.maxLoanCents = maxLoanCents
            }
            if (deskAcceptingOpens) existing.acceptingOpens = true
            if (!existing.usdAssetId && usdAssetId) {
              existing.usdAssetId = usdAssetId
              existing.usdDecimals = usdDecimals
            }
          }
        }
      } catch (err) {
        failedDesks.push({ deskUrl, error: err instanceof Error ? err.message : 'fetch failed' })
      }
    }),
  )

  const entries = [...byId.values()].sort((a, b) => {
    if (a.series.expiry !== b.series.expiry) return a.series.expiry < b.series.expiry ? -1 : 1
    if (a.series.strike1 !== b.series.strike1) return a.series.strike1 < b.series.strike1 ? -1 : 1
    return a.series.strike2 < b.series.strike2 ? -1 : a.series.strike2 > b.series.strike2 ? 1 : 0
  })
  return { entries, failedDesks }
}

/**
 * Full zero-trust client-side C1 genesis audit against live Arkade indexer (`arkServerUrl`).
 */
export const auditNclSeriesLive = async (opts: {
  arkServerUrl: string
  series: BoundNclSeriesClient
  fetchFn?: FetchLike
}): Promise<NclGenesisAuditOutcome> => {
  const fetchFn = opts.fetchFn ?? fetch
  const arkOrigin = opts.arkServerUrl.replace(/\/+$/, '')
  const indexer = new RestIndexerProvider(arkOrigin)

  const getVirtualTx = async (txid: string): Promise<Transaction | null> => {
    const res = await indexer.getVirtualTxs([txid])
    for (const raw of res.txs ?? []) {
      try {
        const tx = Transaction.fromPSBT(base64.decode(raw))
        if (tx.id.toLowerCase() === txid.toLowerCase()) return tx
      } catch {
        continue
      }
    }
    return null
  }

  const genesisTx = await getVirtualTx(opts.series.genesisTxid)
  if (!genesisTx) return { ok: false, errors: [`genesis tx ${opts.series.genesisTxid} not found`], laneCount: 0 }
  const placeholderBurnTx = await getVirtualTx(opts.series.placeholderBurnTxid)
  if (!placeholderBurnTx) {
    return { ok: false, errors: [`placeholderBurnTx ${opts.series.placeholderBurnTxid} not found`], laneCount: 0 }
  }
  const bindTxs: Transaction[] = []
  for (const txid of opts.series.bindTxids) {
    const tx = await getVirtualTx(txid)
    if (!tx) return { ok: false, errors: [`bindTx ${txid} not found`], laneCount: 0 }
    bindTxs.push(tx)
  }

  const parentMap = new Map<string, { txid: string; vout: number }>()
  const inspectInputs = async (tx: Transaction) => {
    for (let i = 0; i < tx.inputsLength; i++) {
      const inp = tx.getInput(i)
      if (!inp.txid || inp.index === undefined) continue
      const txid = bytesToHex(inp.txid).toLowerCase()
      const vout = inp.index
      if (txid === opts.series.genesisTxid) {
        parentMap.set(`${txid}:${vout}`, { txid, vout })
        continue
      }
      const cp = await getVirtualTx(txid)
      if (cp && cp.inputsLength === 1) {
        const p = cp.getInput(0)
        if (p.txid && p.index !== undefined) {
          parentMap.set(`${txid}:${vout}`, { txid: bytesToHex(p.txid).toLowerCase(), vout: p.index })
        }
      }
    }
  }
  await inspectInputs(placeholderBurnTx)
  for (const btx of bindTxs) await inspectInputs(btx)

  // Paginated control-asset query across ALL Arkade scripts (fail-closed if indexer errors).
  const liveControlHolders: NclLiveControlHolder[] = []
  let pageIdx = 1
  for (;;) {
    const url = `${arkOrigin}/v1/indexer/vtxos?assetIds=${encodeURIComponent(opts.series.assetIds.controlAssetId)}&spendableOnly=true&page.size=200&page.index=${pageIdx}`
    const res = await fetchFn(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(8_000) })
    if (!res.ok) {
      return { ok: false, errors: [`indexer control-asset query failed (${res.status})`], laneCount: 0 }
    }
    const body = (await res.json()) as {
      vtxos?: {
        outpoint?: { txid?: string; vout?: number }
        script?: string
        assets?: { assetId?: string; amount?: string | number }[]
      }[]
      page?: { current?: number; next?: number; total?: number }
    }
    for (const v of body.vtxos ?? []) {
      for (const a of v.assets ?? []) {
        if (a.assetId?.toLowerCase() === opts.series.assetIds.controlAssetId.toLowerCase()) {
          liveControlHolders.push({
            txid: String(v.outpoint?.txid ?? ''),
            vout: Number(v.outpoint?.vout ?? 0),
            pkScriptHex: String(v.script ?? '').toLowerCase(),
            amount: BigInt(a.amount ?? 0),
          })
        }
      }
    }
    const current = Number(body.page?.current ?? pageIdx)
    const total = Number(body.page?.total ?? pageIdx)
    if (!(current < total) || pageIdx >= MAX_INDEXER_PAGES) break
    pageIdx = Number(body.page?.next ?? pageIdx + 1)
  }

  return verifyNclSeriesGenesisAudit({
    series: opts.series,
    genesisTx,
    placeholderBurnTx,
    bindTxs,
    resolveSpentOutpoint: (txid, vout) => parentMap.get(`${txid.toLowerCase()}:${vout}`) ?? null,
    liveControlHolders,
  })
}

// -----------------------------------------------------------------------------
// Multi-MM Competitive Opening & Early-Exit RFQs
// -----------------------------------------------------------------------------

/** Request stateless preview quotes across competing MM desks and pick lowest `btcNotionalSats`. */
export const requestBestNclOpenPreview = async (opts: {
  deskUrls: readonly string[]
  seriesId: string
  loanAmountCents: bigint
  payoutRail: 'btc' | 'usd'
  nowSec?: number
  fetchFn?: FetchLike
}): Promise<{
  best: NclPreviewQuoteSummary | null
  all: NclPreviewQuoteSummary[]
  errors: { deskUrl: string; error: string }[]
}> => {
  const fetchFn = opts.fetchFn ?? fetch
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000)
  const valid: NclPreviewQuoteSummary[] = []
  const errors: { deskUrl: string; error: string }[] = []

  await Promise.all(
    opts.deskUrls.map(async (rawUrl) => {
      const deskUrl = rawUrl.replace(/\/+$/, '')
      try {
        const res = await fetchFn(`${deskUrl}/api/v1/ncl/quote`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            series_id: opts.seriesId,
            loan_amount_cents: opts.loanAmountCents.toString(),
            payout_rail: opts.payoutRail,
            preview: true,
          }),
          signal: AbortSignal.timeout(8_000),
        })
        const body = (await res.json().catch(() => ({}))) as NclWireOpenQuote & { error?: string }
        if (!res.ok) {
          const msg = body.error ? (res.status === 409 ? `HTTP 409: ${body.error}` : body.error) : `HTTP ${res.status}`
          errors.push({ deskUrl, error: msg })
          return
        }
        valid.push({
          deskUrl,
          mmId: body.mm_id,
          seriesId: body.series_id.toLowerCase(),
          payoutRail: body.payout_rail,
          loanAmountCents: BigInt(body.loan_amount_cents),
          btcNotionalSats: BigInt(body.btc_notional_sats),
          payoutAmount: BigInt(body.payout_amount),
          payoutAssetId: body.payout_asset_id,
          repaymentAmountCents: BigInt(body.repayment_amount_cents),
          capAmountCents: body.cap_amount_cents ? BigInt(body.cap_amount_cents) : null,
          openingLtv: body.opening_ltv,
          simpleApr: body.simple_apr,
          validUntil: body.valid_until,
        })
      } catch (err) {
        errors.push({ deskUrl, error: err instanceof Error ? err.message : 'quote failed' })
      }
    }),
  )

  const ranked = rankNclOpenQuotes(valid, {
    seriesId: opts.seriesId.toLowerCase(),
    loanAmountCents: opts.loanAmountCents,
    nowSec,
  })
  return { best: ranked[0] ?? null, all: ranked, errors }
}

/**
 * Fan out firm loan-opening RFQs across all competing MM desks, cryptographically verify EVERY
 * returned `NclOpenIntentV1` against locally pinned keys, caller payout script, and economic bounds,
 * and select the winning MM (lowest `btcNotionalSats`).
 */
export const requestBestNclOpenQuote = async (opts: {
  deskUrls: readonly string[]
  series: BoundNclSeriesClient
  loanAmountCents: bigint
  payoutRail: 'btc' | 'usd'
  userPkHex: string
  userPayoutKeyHex?: string
  /** REQUIRED caller-chosen destination P2TR script (`5120<64-hex>`). */
  payoutPkScriptHex: string
  /** REQUIRED collateral ceiling in sats (e.g. preview + 1%). */
  maxCollateralSats: bigint
  /** REQUIRED for Rail A (and recommended for Rail B): wallet-verified BTC/USD spot price in cents. */
  walletSpotCents?: number
  maxSpotDeviationBps?: number
  minOpeningLtv?: number
  /** Optional caller-pinned exact Rail A payout sats (e.g. matching a created Satora VHTLC). */
  pinnedPayoutAmount?: bigint
  /** Optional minimum coin expiry in Unix seconds required for chained Satora VHTLC funding. */
  minCoinExpiry?: number
  /** Optional prior unfunded open quote IDs per desk URL to release before booking a replacement quote. */
  replaceQuoteIdByDesk?: Readonly<Record<string, string>>
  /** REQUIRED for Rail B: wallet-pinned USD AssetId and decimals. */
  expectedUsdAssetId?: string
  expectedUsdDecimals?: number
  serverKeyHex: string
  pinnedEmulatorKeyHex: string
  nowSec?: number
  fetchFn?: FetchLike
}): Promise<{
  best: VerifiedNclOpenQuote | null
  all: VerifiedNclOpenQuote[]
  errors: { deskUrl: string; error: string }[]
}> => {
  const fetchFn = opts.fetchFn ?? fetch
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000)
  const verifiedQuotes: VerifiedNclOpenQuote[] = []
  const errors: { deskUrl: string; error: string }[] = []

  await Promise.all(
    opts.deskUrls.map(async (rawUrl) => {
      const deskUrl = rawUrl.replace(/\/+$/, '')
      const replaceQuoteId = opts.replaceQuoteIdByDesk?.[deskUrl]
      try {
        const res = await fetchFn(`${deskUrl}/api/v1/ncl/quote`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            series_id: opts.series.seriesId,
            loan_amount_cents: opts.loanAmountCents.toString(),
            payout_rail: opts.payoutRail,
            user_pk: opts.userPkHex,
            ...(opts.userPayoutKeyHex ? { user_payout_key: opts.userPayoutKeyHex } : {}),
            payout_pk_script: opts.payoutPkScriptHex,
            ...(opts.pinnedPayoutAmount !== undefined ? { payout_amount: opts.pinnedPayoutAmount.toString() } : {}),
            ...(opts.minCoinExpiry !== undefined ? { min_coin_expiry: opts.minCoinExpiry } : {}),
            ...(replaceQuoteId ? { replace_quote_id: replaceQuoteId } : {}),
            preview: false,
          }),
          signal: AbortSignal.timeout(10_000),
        })
        const body = (await res.json().catch(() => ({}))) as NclWireOpenQuote & { error?: string }
        if (!res.ok) {
          const msg = body.error ? (res.status === 409 ? `HTTP 409: ${body.error}` : body.error) : `HTTP ${res.status}`
          errors.push({ deskUrl, error: msg })
          return
        }
        const verified = bindAndVerifyNclOpenQuote({
          deskUrl,
          wire: body,
          series: opts.series,
          expectedLoanAmountCents: opts.loanAmountCents,
          expectedPayoutRail: opts.payoutRail,
          expectedPayoutPkScriptHex: opts.payoutPkScriptHex,
          maxCollateralSats: opts.maxCollateralSats,
          walletSpotCents: opts.walletSpotCents,
          maxSpotDeviationBps: opts.maxSpotDeviationBps,
          minOpeningLtv: opts.minOpeningLtv,
          expectedPayoutAmount: opts.pinnedPayoutAmount,
          expectedMinCoinExpiry: opts.minCoinExpiry,
          expectedUsdAssetId: opts.expectedUsdAssetId,
          expectedUsdDecimals: opts.expectedUsdDecimals,
          userPkHex: opts.userPkHex,
          userPayoutKeyHex: opts.userPayoutKeyHex,
          serverKeyHex: opts.serverKeyHex,
          pinnedEmulatorKeyHex: opts.pinnedEmulatorKeyHex,
          nowSec,
        })
        verifiedQuotes.push(verified)
      } catch (err) {
        errors.push({ deskUrl, error: err instanceof Error ? err.message : 'quote failed' })
      }
    }),
  )

  const ranked = rankNclOpenQuotes(verifiedQuotes, {
    seriesId: opts.series.seriesId,
    loanAmountCents: opts.loanAmountCents,
    nowSec,
  })
  return { best: ranked[0] ?? null, all: ranked, errors }
}

/**
 * Fan out firm early-exit RFQs (`cashless` or `usd_repay`) across all competing MM desks,
 * cryptographically verify EVERY returned `NclExitIntentV1`, and return the winning MM.
 */
export const requestBestNclExitQuote = async (opts: {
  deskUrls: readonly string[]
  series: BoundNclSeriesClient
  mode: 'cashless' | 'usd_repay'
  btcNotionalSats: bigint
  userPkHex: string
  userPayoutKeyHex?: string
  serverKeyHex: string
  pinnedEmulatorKeyHex: string
  /** Optional prior unfunded exit quote IDs per desk URL to release before booking a replacement quote. */
  replaceQuoteIdByDesk?: Readonly<Record<string, string>>
  preview?: boolean
  nowSec?: number
  fetchFn?: FetchLike
}): Promise<{
  best: VerifiedNclExitQuote | null
  bestPreview: NclExitPreviewSummary | null
  all: VerifiedNclExitQuote[]
  errors: { deskUrl: string; error: string }[]
}> => {
  const fetchFn = opts.fetchFn ?? fetch
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000)
  const verifiedQuotes: VerifiedNclExitQuote[] = []
  const previews: NclExitPreviewSummary[] = []
  const errors: { deskUrl: string; error: string }[] = []

  await Promise.all(
    opts.deskUrls.map(async (rawUrl) => {
      const deskUrl = rawUrl.replace(/\/+$/, '')
      const replaceQuoteId = opts.replaceQuoteIdByDesk?.[deskUrl]
      try {
        const res = await fetchFn(`${deskUrl}/api/v1/ncl/exit/quote`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            series_id: opts.series.seriesId,
            mode: opts.mode,
            btc_notional_sats: opts.btcNotionalSats.toString(),
            user_pk: opts.userPkHex,
            ...(opts.userPayoutKeyHex ? { user_payout_key: opts.userPayoutKeyHex } : {}),
            ...(replaceQuoteId && !opts.preview ? { replace_quote_id: replaceQuoteId } : {}),
            preview: Boolean(opts.preview),
          }),
          signal: AbortSignal.timeout(10_000),
        })
        const body = (await res.json().catch(() => ({}))) as NclWireExitQuote & { error?: string }
        if (!res.ok) {
          const msg = body.error ? (res.status === 409 ? `HTTP 409: ${body.error}` : body.error) : `HTTP ${res.status}`
          errors.push({ deskUrl, error: msg })
          return
        }
        if (opts.preview) {
          previews.push({
            deskUrl,
            mmId: body.mm_id,
            seriesId: body.series_id.toLowerCase(),
            mode: body.mode,
            btcNotionalSats: BigInt(body.btc_notional_sats),
            netBtcOutSats: BigInt(body.net_btc_out_sats),
            repayUsdCents: body.repay_usd_cents ? BigInt(body.repay_usd_cents) : null,
            repayUsdUnits: body.repay_usd_units ? BigInt(body.repay_usd_units) : null,
            repayAssetId: body.repay_asset_id,
            validUntil: body.valid_until,
          })
          return
        }
        verifiedQuotes.push(
          bindAndVerifyNclExitQuote({
            deskUrl,
            wire: body,
            series: opts.series,
            expectedMode: opts.mode,
            expectedBtcNotionalSats: opts.btcNotionalSats,
            userPkHex: opts.userPkHex,
            userPayoutKeyHex: opts.userPayoutKeyHex,
            serverKeyHex: opts.serverKeyHex,
            pinnedEmulatorKeyHex: opts.pinnedEmulatorKeyHex,
            nowSec,
          }),
        )
      } catch (err) {
        errors.push({ deskUrl, error: err instanceof Error ? err.message : 'exit quote failed' })
      }
    }),
  )

  if (opts.preview) {
    if (opts.mode === 'cashless') {
      const ranked = rankNclCashlessExitQuotes(previews, {
        seriesId: opts.series.seriesId,
        btcNotionalSats: opts.btcNotionalSats,
        nowSec,
      })
      return { best: null, bestPreview: ranked[0] ?? null, all: [], errors }
    }
    const ranked = rankNclUsdRepayQuotes(
      previews.filter((p): p is NclExitPreviewSummary & { repayUsdCents: bigint } => p.repayUsdCents !== null),
      { seriesId: opts.series.seriesId, btcNotionalSats: opts.btcNotionalSats, nowSec },
    )
    return { best: null, bestPreview: ranked[0] ?? null, all: [], errors }
  }

  const ranked =
    opts.mode === 'cashless'
      ? rankNclCashlessExitQuotes(verifiedQuotes, {
          seriesId: opts.series.seriesId,
          btcNotionalSats: opts.btcNotionalSats,
          nowSec,
        })
      : rankNclUsdRepayQuotes(
          verifiedQuotes.filter((q): q is VerifiedNclExitQuote & { repayUsdCents: bigint } => q.repayUsdCents !== null),
          { seriesId: opts.series.seriesId, btcNotionalSats: opts.btcNotionalSats, nowSec },
        )
  return { best: ranked[0] ?? null, bestPreview: null, all: ranked, errors }
}

// -----------------------------------------------------------------------------
// Live Funding, Polling, Cancel & Maturity 2-of-3 Quorum Redemption
// -----------------------------------------------------------------------------

const recordFromVerifiedOpen = (
  series: BoundNclSeriesClient,
  quote: VerifiedNclOpenQuote,
  nowSec: number,
  satora?: { swapId: string; targetUsdc: string },
): NclFundingAttemptedPosition => ({
  id: quote.quoteId,
  programVersion: series.programVersion,
  seriesId: series.seriesId,
  symbol: series.symbol,
  network: series.network,
  walletPubkey: normalizeBorrowPubkey(quote.userPkHex),
  deskUrl: quote.deskUrl,
  mmId: quote.mmId,
  payoutRail: quote.payoutRail,
  strike1Cents: series.strike1.toString(),
  strike2Cents: series.strike2.toString(),
  expiry: Number(series.expiry),
  longAssetId: series.assetIds.longAssetId,
  shortAssetId: series.assetIds.shortAssetId,
  controlAssetId: series.assetIds.controlAssetId,
  vaultAddress: series.vaultAddress,
  mintAddress: series.mintAddress,
  genesisTxid: series.genesisTxid,
  placeholderBurnTxid: series.placeholderBurnTxid,
  bindTxids: series.bindTxids,
  genesisVaultPkScriptHex: series.genesisVaultPkScriptHex,
  oracles: series.oracles,
  backupPkA: series.backupPkA,
  backupPkB: series.backupPkB,
  emergencyDelay: Number(series.emergencyDelay),
  loanAmountCents: quote.loanAmountCents.toString(),
  btcNotionalSats: quote.btcNotionalSats.toString(),
  payoutAmount: quote.payoutAmount.toString(),
  payoutAssetId: quote.payoutAssetId,
  payoutPkScriptHex: quote.payoutPkScriptHex,
  userPkHex: quote.userPkHex,
  userPayoutKeyHex: quote.userPayoutKeyHex,
  intentAddress: quote.intentAddress,
  intentPkScriptHex: quote.intentPkScriptHex,
  deadline: quote.deadline,
  exitDelay: Number(quote.exitDelay),
  status: 'funding_attempted',
  ...(satora ? { swapId: satora.swapId, satoraTargetUsdc: satora.targetUsdc } : {}),
  createdAt: nowSec,
  updatedAt: nowSec,
})

/**
 * Execute an atomic NCL loan open:
 *  1. Persists the position record BEFORE funding (H-3 crash safety).
 *  2. Sends `btcNotionalSats` to the locally-verified `NclOpenIntentV1` address.
 *  3. Polls the winning MM desk until filled or deadline expires; on fill, marks any linked
 *     Satora USDC swap funded so `UsdcProvider` drives the gasless Arbitrum claim immediately.
 */
export const executeNclOpen = async (opts: {
  wallet: IWallet
  series: BoundNclSeriesClient
  quote: VerifiedNclOpenQuote
  satora?: {
    swapId: string
    targetUsdc: string
    markSwapFunded: (swapId: string, fillTxid: string) => void
  }
  onRecord?: (record: NclPositionRecord) => void
  pollMs?: number
  fetchFn?: FetchLike
}): Promise<NclPositionRecord> => {
  assertV1ProgramVersion(opts.series.programVersion, { requireExplicit: true })
  assertV1ProgramVersion(opts.quote.programVersion, { requireExplicit: true })
  const fetchFn = opts.fetchFn ?? fetch
  const nowSec = Math.floor(Date.now() / 1000)
  let record = saveNclPosition(
    recordFromVerifiedOpen(
      opts.series,
      opts.quote,
      nowSec,
      opts.satora ? { swapId: opts.satora.swapId, targetUsdc: opts.satora.targetUsdc } : undefined,
    ),
  )
  opts.onRecord?.(record)

  try {
    const fundingTxid = await sendOffChain(opts.wallet, Number(opts.quote.btcNotionalSats), opts.quote.intentAddress)
    record = saveNclPosition({
      ...toNclPositionBase(record),
      status: 'funding_attempted',
      fundingTxid,
      updatedAt: Math.floor(Date.now() / 1000),
    })
    opts.onRecord?.(record)
  } catch (err) {
    if (isDefiniteNclPreSendError(err)) {
      record = saveNclPosition({
        ...toNclPositionBase(record),
        status: 'cancelled',
        error: err instanceof Error ? err.message : 'Insufficient funds',
        updatedAt: Math.floor(Date.now() / 1000),
      })
      opts.onRecord?.(record)
      throw err
    }
    record = saveNclPosition({
      ...toNclPositionBase(record),
      status: 'funding_attempted',
      error: err instanceof Error ? err.message : 'Funding uncertain',
      updatedAt: Math.floor(Date.now() / 1000),
    })
    opts.onRecord?.(record)
    throw err
  }

  // Poll desk status until filled or deadline + small grace passes.
  const pollMs = opts.pollMs ?? DEFAULT_POLL_MS
  const stopAt = opts.quote.deadline + 10
  while (Math.floor(Date.now() / 1000) <= stopAt) {
    try {
      const res = await fetchFn(`${opts.quote.deskUrl}/api/v1/ncl/quote/${opts.quote.quoteId}`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(6_000),
      })
      if (res.ok) {
        const body = (await res.json()) as { status?: string; fill_txid?: string | null }
        if (body.status === 'filled' && body.fill_txid) {
          if (opts.satora) opts.satora.markSwapFunded(opts.satora.swapId, body.fill_txid)
          record = saveNclPosition({
            ...toNclPositionBase(record),
            status: 'open',
            fillTxid: body.fill_txid,
            updatedAt: Math.floor(Date.now() / 1000),
          })
          opts.onRecord?.(record)
          return record
        }
      }
    } catch {
      // transient poll error; keep polling until deadline
    }
    await sleep(pollMs)
  }

  record = saveNclPosition({
    ...toNclPositionBase(record),
    status: 'recovery_needed',
    recoveryKind: 'open',
    error: 'Desk did not fill before deadline; you can cancel and reclaim your Bitcoin.',
    updatedAt: Math.floor(Date.now() / 1000),
  })
  opts.onRecord?.(record)
  return record
}

/**
 * Reconcile an interrupted NCL position:
 * - Open (`funding_attempted` / `recovery_needed` without `fillTxid`): checks desk fill status and
 *   marks any linked Satora swap funded so `UsdcProvider` drives the Arbitrum claim automatically.
 * - Exit (`exiting` / `recovery_needed` with `exitIntentPkScriptHex` and no `exitTxid`): checks desk
 *   exit fill status, or if past `exitDeadline + 60s` with zero VTXOs ever sent to the exit intent
 *   script, restores the loan cleanly back to `open`.
 */
export const reconcileLiveNclPosition = async (opts: {
  position: NclPositionRecord
  arkServerUrl?: string
  markSwapFunded?: (swapId: string, fillTxid: string) => void
  onRecord?: (record: NclPositionRecord) => void
  nowSec?: number
  fetchFn?: FetchLike
  checkScriptFunded?: (pkScriptHex: string) => Promise<boolean>
}): Promise<NclPositionRecord> => {
  const { position } = opts
  assertV1ProgramVersion(position.programVersion)
  const fetchFn = opts.fetchFn ?? fetch
  const now = opts.nowSec ?? Math.floor(Date.now() / 1000)

  // 1. Interrupted early exit reconciliation
  if (position.status === 'exiting' || (position.status === 'recovery_needed' && position.recoveryKind === 'exit')) {
    if (position.exitQuoteId) {
      try {
        const res = await fetchFn(`${position.deskUrl}/api/v1/ncl/exit/quote/${position.exitQuoteId}`, {
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(8_000),
        })
        if (res.ok) {
          const body = (await res.json().catch(() => ({}))) as { status?: string; fill_txid?: string | null }
          if (body.status === 'filled' && body.fill_txid) {
            const updated = saveNclPosition({
              ...toNclPositionBase(position),
              status: 'exited',
              exitTxid: body.fill_txid,
              exitMode: position.exitMode,
              exitMinBtcOutSats: position.exitMinBtcOutSats,
              exitQuoteId: position.exitQuoteId,
              exitIntentAddress: position.exitIntentAddress,
              exitIntentPkScriptHex: position.exitIntentPkScriptHex,
              exitDeadline: position.exitDeadline,
              updatedAt: now,
            })
            opts.onRecord?.(updated)
            return updated
          }
        }
      } catch {
        // transient desk error; fall through to indexer check only if past deadline + grace
      }
    }
    if (
      position.exitDeadline > 0 &&
      position.exitIntentPkScriptHex &&
      now >= position.exitDeadline + 60 &&
      (opts.checkScriptFunded || opts.arkServerUrl)
    ) {
      try {
        const funded = opts.checkScriptFunded
          ? await opts.checkScriptFunded(position.exitIntentPkScriptHex)
          : ((
              await new RestIndexerProvider(opts.arkServerUrl!).getVtxos({
                scripts: [position.exitIntentPkScriptHex],
                spendableOnly: false,
              })
            ).vtxos?.length ?? 0) > 0
        if (!funded) {
          const restored = saveNclPosition(clearNclExitIntentState(position, now))
          opts.onRecord?.(restored)
          return restored
        }
      } catch {
        // keep current state on transient indexer error
      }
    }
    return position
  }

  // 2. Interrupted open reconciliation
  if (
    position.fillTxid ||
    (position.status !== 'funding_attempted' &&
      !(position.status === 'recovery_needed' && position.recoveryKind === 'open'))
  ) {
    return position
  }
  const res = await fetchFn(`${position.deskUrl}/api/v1/ncl/quote/${position.id}`, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(8_000),
  })
  if (!res.ok) return position
  const body = (await res.json().catch(() => ({}))) as { status?: string; fill_txid?: string | null }
  if (body.status === 'filled' && body.fill_txid) {
    if (position.swapId) opts.markSwapFunded?.(position.swapId, body.fill_txid)
    const updated = saveNclPosition({
      ...toNclPositionBase(position),
      status: 'open',
      fillTxid: body.fill_txid,
      updatedAt: now,
    })
    opts.onRecord?.(updated)
    return updated
  }
  return position
}

/**
 * Execute an atomic NCL early exit (`cashless` BTC or `usd_repay`):
 * persists `status: 'exiting'` BEFORE sending Long (+ optional USD) tokens to `NclExitIntentV1`.
 */
export const executeNclExit = async (opts: {
  wallet: IWallet
  position: NclPositionRecord
  quote: VerifiedNclExitQuote
  onRecord?: (record: NclPositionRecord) => void
  pollMs?: number
  fetchFn?: FetchLike
}): Promise<NclPositionRecord> => {
  assertV1ProgramVersion(opts.position.programVersion)
  assertV1ProgramVersion(opts.quote.programVersion, { requireExplicit: true })
  const fetchFn = opts.fetchFn ?? fetch
  const exitFields = {
    exitQuoteId: opts.quote.quoteId,
    exitIntentAddress: opts.quote.intentAddress,
    exitIntentPkScriptHex: opts.quote.intentPkScriptHex,
    exitDeadline: opts.quote.deadline,
    exitMode: opts.quote.mode,
    exitMinBtcOutSats: opts.quote.netBtcOutSats.toString(),
  }
  const base = toNclPositionBase(opts.position)
  let record = saveNclPosition({
    ...base,
    ...exitFields,
    status: 'exiting',
    updatedAt: Math.floor(Date.now() / 1000),
  })
  opts.onRecord?.(record)

  const assetsToSend = [
    { assetId: opts.position.longAssetId, amount: opts.quote.btcNotionalSats },
    ...(opts.quote.mode === 'usd_repay' && opts.quote.repayAssetId && opts.quote.repayUsdUnits
      ? [{ assetId: opts.quote.repayAssetId, amount: opts.quote.repayUsdUnits }]
      : []),
  ]
  try {
    await sendAssets(opts.wallet, opts.quote.intentAddress, assetsToSend)
  } catch (err) {
    if (isDefiniteNclPreSendError(err)) {
      const restored = saveNclPosition(clearNclExitIntentState(opts.position))
      opts.onRecord?.(restored)
      throw err
    }
    record = saveNclPosition({
      ...base,
      ...exitFields,
      status: 'exiting',
      error: err instanceof Error ? err.message : 'Exit funding uncertain',
      updatedAt: Math.floor(Date.now() / 1000),
    })
    opts.onRecord?.(record)
    throw err
  }

  const pollMs = opts.pollMs ?? DEFAULT_POLL_MS
  const stopAt = opts.quote.deadline + 10
  while (Math.floor(Date.now() / 1000) <= stopAt) {
    try {
      const res = await fetchFn(`${opts.quote.deskUrl}/api/v1/ncl/exit/quote/${opts.quote.quoteId}`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(6_000),
      })
      if (res.ok) {
        const body = (await res.json()) as { status?: string; fill_txid?: string | null }
        if (body.status === 'filled' && body.fill_txid) {
          record = saveNclPosition({
            ...base,
            ...exitFields,
            status: 'exited',
            exitTxid: body.fill_txid,
            updatedAt: Math.floor(Date.now() / 1000),
          })
          opts.onRecord?.(record)
          return record
        }
      }
    } catch {
      // retry until deadline
    }
    await sleep(pollMs)
  }

  record = saveNclPosition({
    ...base,
    ...exitFields,
    status: 'recovery_needed',
    recoveryKind: 'exit',
    error: 'Exit quote expired unfilled; you can cancel and reclaim your tokens.',
    updatedAt: Math.floor(Date.now() / 1000),
  })
  opts.onRecord?.(record)
  return record
}

type CovenantBuilderInput =
  | {
      kind: 'covenant'
      script: InstanceType<typeof arkade.ArkadeProgramScript>
      fn: string
      callArgs?: Record<string, bigint | Uint8Array>
      txid: string
      vout: number
      value: bigint
      prevTx: Uint8Array
    }
  | {
      kind: 'signed'
      txid: string
      vout: number
      value: bigint
      prevTx: Uint8Array
      tapLeafScript: ArkTxInput['tapLeafScript']
      tapTree: Uint8Array
    }

const anchorIndexOf = (tx: Transaction): number => {
  for (let i = tx.outputsLength - 1; i >= 0; i--) {
    const sc = tx.getOutput(i).script
    if (sc && sc.length === P2A.script.length && sc.every((b, idx) => b === P2A.script[idx])) return i
  }
  throw new Error('P2A anchor output missing')
}

const attachExtensionPackets = (tx: Transaction, packets: ExtensionPacket[]): void => {
  const out = Extension.create(packets).txOut()
  const anchorIdx = anchorIndexOf(tx)
  const anchorOut = tx.getOutput(anchorIdx)
  tx.updateOutput(anchorIdx, { script: out.script, amount: out.amount })
  tx.addOutput({ script: anchorOut.script!, amount: anchorOut.amount ?? BigInt(0) })
}

const buildNclCovenantV3 = (input: {
  spends: CovenantBuilderInput[]
  outputs: { script: Uint8Array; amount: bigint }[]
  packets: ExtensionPacket[]
  checkpoint: CSVMultisigTapscript.Type
  lockTime?: number
}): { arkTx: Transaction; checkpoints: Transaction[]; signIndexes: number[] } => {
  const txInputs: ArkTxInput[] = []
  const emuEntries: { vin: number; script: Uint8Array; witness: Uint8Array }[] = []
  const conditions = new Map<number, Uint8Array[]>()
  const signIndexes: number[] = []

  input.spends.forEach((sp, vin) => {
    if (sp.kind === 'signed') {
      txInputs.push({
        txid: sp.txid,
        vout: sp.vout,
        value: Number(sp.value),
        tapLeafScript: sp.tapLeafScript,
        tapTree: sp.tapTree,
        ...(input.lockTime ? { sequence: 0xfffffffe } : {}),
      })
      signIndexes.push(vin)
      return
    }
    const fn = sp.script.functionByName(sp.fn)
    if (!fn?.arkadeScript) throw new Error(`${sp.script.program.name}.${sp.fn} covenant leaf unavailable`)
    const callArgs = sp.callArgs ?? {}
    const stack = (fn.def.arkadeScript?.witness ?? []).map((ref) =>
      arkade.witnessRefToBytes(ref, callArgs, sp.script.args),
    )
    const cond = (fn.def.tapscript.witness ?? []).map((ref) => arkade.witnessRefToBytes(ref, callArgs, sp.script.args))
    txInputs.push({
      txid: sp.txid,
      vout: sp.vout,
      value: Number(sp.value),
      tapLeafScript: fn.tapLeafScript,
      tapTree: sp.script.encode(),
      ...(input.lockTime ? { sequence: 0xfffffffe } : {}),
    })
    emuEntries.push({ vin, script: fn.arkadeScript, witness: ConditionWitness.encode(stack)[1] })
    if (cond.length > 0) conditions.set(vin, cond)
  })

  const { arkTx, checkpoints } = buildOffchainTx(txInputs, input.outputs, input.checkpoint)
  if (input.lockTime) {
    ;(arkTx as unknown as { lockTime: number }).lockTime = input.lockTime
    for (const cp of checkpoints) {
      ;(cp as unknown as { lockTime: number }).lockTime = input.lockTime
    }
  }
  input.spends.forEach((sp, vin) => {
    setArkPsbtField(arkTx, vin, PrevArkTxField, sp.prevTx)
    const cond = conditions.get(vin)
    if (cond) {
      setArkPsbtField(arkTx, vin, ConditionWitness, cond)
      setArkPsbtField(checkpoints[vin]!, 0, ConditionWitness, cond)
    }
  })
  attachExtensionPackets(arkTx, [...input.packets, EmulatorPacket.create(emuEntries)])
  return { arkTx, checkpoints, signIndexes }
}

const fetchPrevTxDetailsMap = async (
  indexer: Pick<RestIndexerProvider, 'getVirtualTxs'>,
  txids: readonly string[],
): Promise<Map<string, { bytes: Uint8Array; tx: Transaction }>> => {
  const unique = [...new Set(txids)]
  const out = new Map<string, { bytes: Uint8Array; tx: Transaction }>()
  if (unique.length === 0) return out
  const res = await indexer.getVirtualTxs(unique)
  for (const raw of res.txs ?? []) {
    try {
      const tx = Transaction.fromPSBT(base64.decode(raw))
      out.set(tx.id.toLowerCase(), { bytes: tx.toBytes(true, true), tx })
    } catch {
      continue
    }
  }
  return out
}

const fetchPrevTxMap = async (
  indexer: Pick<RestIndexerProvider, 'getVirtualTxs'>,
  txids: readonly string[],
): Promise<Map<string, Uint8Array>> => {
  const details = await fetchPrevTxDetailsMap(indexer, txids)
  const out = new Map<string, Uint8Array>()
  for (const [txid, entry] of details) out.set(txid, entry.bytes)
  return out
}

export type NclCancelResult =
  | { outcome: 'cancelled'; txid: string }
  | { outcome: 'already_filled'; txid: string }
  | { outcome: 'never_funded' }

/**
 * Permissionless post-deadline `cancelCltv` refund for an unfilled `NclOpenIntentV1` or `NclExitIntentV1`.
 * Returns 100% of locked BTC (open intent) or 100% of Long + USD + carrier sats via `OP_TUNNEL` (exit intent).
 * If no coin ever arrived at the intent script (e.g. a local pre-send failure), safely reports `never_funded`
 * or `already_filled` after verifying both desk status and full indexer history (`spendableOnly: false`).
 */
export const cancelNclIntentAfterDeadline = async (opts: {
  arkServerUrl: string
  emulatorUrl: string
  position: NclPositionRecord
  target: 'open' | 'exit'
  fetchFn?: FetchLike
}): Promise<NclCancelResult> => {
  const fetchFn = opts.fetchFn ?? fetch
  assertV1ProgramVersion(opts.position.programVersion)
  const ark = new RestArkProvider(opts.arkServerUrl)
  const indexer = new RestIndexerProvider(opts.arkServerUrl)
  const emulator = new RestEmulatorProvider(opts.emulatorUrl)
  const [arkInfo, emuInfo] = await Promise.all([ark.getInfo(), emulator.getInfo()])

  const pinnedEmulatorHex = resolvePinnedEmulatorPubkeyHex(opts.position.network)
  if (!pinnedEmulatorHex || emuInfo.signerPubkey.toLowerCase() !== pinnedEmulatorHex) {
    throw new Error('Emulator key does not match wallet pin')
  }
  const serverKey = hexToBytes(arkInfo.signerPubkey)
  const emulatorKey = hexToBytes(pinnedEmulatorHex)
  const checkpoint = CSVMultisigTapscript.decode(hexToBytes(arkInfo.checkpointTapscript))

  const exitPos =
    opts.position.status === 'exiting' ||
    (opts.position.status === 'recovery_needed' && opts.position.recoveryKind === 'exit')
      ? opts.position
      : null
  const deadline = opts.target === 'open' ? opts.position.deadline : (exitPos?.exitDeadline ?? opts.position.deadline)
  const scriptHex = opts.target === 'open' ? opts.position.intentPkScriptHex : (exitPos?.exitIntentPkScriptHex ?? '')
  if (!scriptHex) throw new Error('No exit intent script recorded')

  const boundSeries = bindNclSeriesClient({
    network: opts.position.network,
    strike1: BigInt(opts.position.strike1Cents),
    strike2: BigInt(opts.position.strike2Cents),
    expiry: BigInt(opts.position.expiry),
    laneCount: opts.position.bindTxids.length || 1,
    active: true,
    genesisTxid: opts.position.genesisTxid,
    placeholderBurnTxid: opts.position.placeholderBurnTxid,
    bindTxids: opts.position.bindTxids,
    genesisVaultPkScriptHex: opts.position.genesisVaultPkScriptHex,
    oracles: opts.position.oracles,
    backupPkA: opts.position.backupPkA,
    backupPkB: opts.position.backupPkB,
    emergencyDelay: BigInt(opts.position.emergencyDelay),
    serverKey,
    emulatorKey,
  })

  const intentScript =
    opts.target === 'open'
      ? bindNclOpenIntentClient({
          userPk: hexToBytes(opts.position.userPkHex),
          userPayoutKey: hexToBytes(opts.position.userPayoutKeyHex),
          series: boundSeries,
          payoutPkScript: hexToBytes(opts.position.payoutPkScriptHex),
          collateral: BigInt(opts.position.btcNotionalSats),
          ...(opts.position.payoutRail === 'btc'
            ? { payoutAmount: BigInt(opts.position.payoutAmount) }
            : { payoutAssetId: opts.position.payoutAssetId!, payoutAssetAmount: BigInt(opts.position.payoutAmount) }),
          deadline: BigInt(deadline),
          serverKey,
          emulatorKey,
          exit: BigInt(opts.position.exitDelay),
        }).script
      : bindNclExitIntentClient({
          network: opts.position.network,
          userPk: hexToBytes(opts.position.userPkHex),
          userPayoutKey: hexToBytes(opts.position.userPayoutKeyHex),
          minBtcOut: BigInt(exitPos?.exitMinBtcOutSats ?? opts.position.btcNotionalSats),
          deadline: BigInt(deadline),
          serverKey,
          emulatorKey,
          exit: BigInt(opts.position.exitDelay),
        }).script

  if (bytesToHex(intentScript.pkScript) !== scriptHex.toLowerCase()) {
    throw new Error('Rebuilt NCL intent script does not match stored position')
  }

  const page = await indexer.getVtxos({ scripts: [scriptHex], spendableOnly: true })
  const coins = (page.vtxos ?? []).filter((c) => !c.isSpent && !c.spentBy && !c.isUnrolled)
  if (coins.length === 0) {
    // Check if the desk already filled the intent before concluding nothing is spendable.
    const statusUrl =
      opts.target === 'open'
        ? `${opts.position.deskUrl}/api/v1/ncl/quote/${opts.position.id}`
        : exitPos?.exitQuoteId
          ? `${opts.position.deskUrl}/api/v1/ncl/exit/quote/${exitPos.exitQuoteId}`
          : ''
    if (statusUrl) {
      try {
        const res = await fetchFn(statusUrl, {
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(8_000),
        })
        if (res.ok) {
          const body = (await res.json().catch(() => ({}))) as { status?: string; fill_txid?: string | null }
          if (body.status === 'filled' && body.fill_txid) {
            return { outcome: 'already_filled', txid: body.fill_txid }
          }
        }
      } catch {
        // continue to indexer history check
      }
    }
    // Check full history on the intent script: if zero VTXOs ever existed, funding never left the wallet.
    const allPage = await indexer.getVtxos({ scripts: [scriptHex], spendableOnly: false })
    if ((allPage.vtxos ?? []).length === 0) {
      return { outcome: 'never_funded' }
    }
    throw new Error('Intent coin was already spent; refresh your wallet to verify your balance.')
  }
  const prevMap = await fetchPrevTxMap(
    indexer,
    coins.map((c) => c.txid),
  )
  const userScript = hexToBytes(`5120${opts.position.userPayoutKeyHex}`)

  let lastTxid = ''
  for (const coin of coins) {
    const prevTx = prevMap.get(coin.txid.toLowerCase())
    if (!prevTx) continue
    const coinAssets = (coin.assets ?? []).map((a) => ({ assetId: a.assetId, amount: BigInt(a.amount) }))
    const assetPacket =
      coinAssets.length > 0
        ? Packet.create(
            coinAssets.map((a) =>
              AssetGroup.create(
                AssetId.fromString(a.assetId),
                null,
                [AssetInput.create(0, a.amount)],
                [AssetOutput.create(0, a.amount)],
                [],
              ),
            ),
          )
        : undefined

    const { arkTx, checkpoints } = buildNclCovenantV3({
      spends: [
        {
          kind: 'covenant',
          script: intentScript,
          fn: 'cancelCltv',
          txid: coin.txid,
          vout: coin.vout,
          value: BigInt(coin.value),
          prevTx,
        },
      ],
      outputs: [{ script: userScript, amount: BigInt(coin.value) }],
      packets: assetPacket ? [assetPacket] : [],
      checkpoint,
      lockTime: deadline,
    })
    const res = await emulator.submitTx(
      base64.encode(arkTx.toPSBT()),
      checkpoints.map((cp) => base64.encode(cp.toPSBT())),
    )
    lastTxid = Transaction.fromPSBT(base64.decode(res.signedArkTx)).id
  }
  if (!lastTxid) throw new Error('Cancel transaction could not be built')
  return { outcome: 'cancelled', txid: lastTxid }
}

/**
 * Fetch fixings from up to 3 pinned NCL oracles and resolve the first agreeing 2-of-3 quorum pair.
 */
export const fetchNclQuorumFixingLive = async (opts: {
  oracleUrls: readonly [string | undefined, string | undefined, string | undefined]
  expectedOracles: readonly [string, string, string]
  expiry: number
  fetchFn?: FetchLike
}): Promise<{ quorum: NclQuorumFixing | null; fixings: (VerifiedNclOracleFixing | null)[] }> => {
  const fetchFn = opts.fetchFn ?? fetch
  const fixings = await Promise.all(
    opts.oracleUrls.map(async (url, idx) => {
      if (!url) return null
      try {
        const endpoint = url.includes('/fixing')
          ? `${url}${url.includes('?') ? '&' : '?'}expiry=${opts.expiry}`
          : `${url.replace(/\/+$/, '')}/api/fixing?expiry=${opts.expiry}`
        const res = await fetchFn(endpoint, {
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(8_000),
        })
        if (!res.ok) return null
        return parseNclOracleFixing(await res.json(), opts.expectedOracles[idx]!)
      } catch {
        return null
      }
    }),
  )
  return { quorum: selectNclQuorumFixing(fixings, opts.expectedOracles), fixings }
}

const bytesEqual = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((v, idx) => v === b[idx])

const verifyTapTreeMatchesOutput = (
  expectedPkScript: Uint8Array,
  tapTree: Uint8Array,
  tapLeafScript: ArkTxInput['tapLeafScript'],
): boolean => {
  try {
    const decoded = VtxoScript.decode(tapTree)
    if (!bytesEqual(decoded.pkScript, expectedPkScript)) return false
    const [cb, leafScript] = tapLeafScript
    return decoded.leaves.some(
      ([decodedCb, candidateScript]) =>
        bytesEqual(candidateScript, leafScript) &&
        decodedCb.version === cb.version &&
        bytesEqual(decodedCb.internalKey, cb.internalKey) &&
        decodedCb.merklePath.length === cb.merklePath.length &&
        decodedCb.merklePath.every((hash, i) => bytesEqual(hash, cb.merklePath[i]!)),
    )
  } catch {
    return false
  }
}

/**
 * Resolve and cryptographically verify the Taproot spending script (`forfeit` leaf + `tapTree`)
 * for a user's Long token VTXO against the coin's actual `prevTx` output script.
 *
 * Supports both 3-leaf `DelegateVtxo.Script` (the wallet's default mode) and 2-leaf
 * `DefaultVtxo.Script` (and any rotated HD wallet address) by preferring the wallet's own
 * annotated VTXO script metadata, falling back to `DefaultVtxo.Script` with the operator's live
 * `unilateralExitDelay` only when byte-verified against `expectedPkScript`. Fails closed otherwise.
 */
export const resolveNclLongCoinSpendingScript = (opts: {
  expectedPkScript: Uint8Array
  walletCoin?: Pick<ExtendedVirtualCoin, 'forfeitTapLeafScript' | 'tapTree'>
  knownScriptByPkScript?: ReadonlyMap<string, { tapLeafScript: ArkTxInput['tapLeafScript']; tapTree: Uint8Array }>
  userPkHex: string
  serverKey: Uint8Array
  exitDelays: readonly bigint[]
}): { tapLeafScript: ArkTxInput['tapLeafScript']; tapTree: Uint8Array } => {
  if (
    opts.walletCoin?.forfeitTapLeafScript &&
    opts.walletCoin?.tapTree &&
    verifyTapTreeMatchesOutput(opts.expectedPkScript, opts.walletCoin.tapTree, opts.walletCoin.forfeitTapLeafScript)
  ) {
    return {
      tapLeafScript: opts.walletCoin.forfeitTapLeafScript,
      tapTree: opts.walletCoin.tapTree,
    }
  }

  const expectedHex = bytesToHex(opts.expectedPkScript).toLowerCase()
  const known = opts.knownScriptByPkScript?.get(expectedHex)
  if (known && verifyTapTreeMatchesOutput(opts.expectedPkScript, known.tapTree, known.tapLeafScript)) {
    return known
  }

  const xOnlyServer = opts.serverKey.length === 33 ? opts.serverKey.subarray(1) : opts.serverKey
  const seenDelays = new Set<bigint>()
  for (const delay of opts.exitDelays) {
    if (delay <= BigInt(0) || seenDelays.has(delay)) continue
    seenDelays.add(delay)
    try {
      const candidate = new DefaultVtxo.Script({
        pubKey: hexToBytes(opts.userPkHex),
        serverPubKey: xOnlyServer,
        csvTimelock: { value: delay, type: 'seconds' },
      })
      const tapTree = candidate.encode()
      const tapLeafScript = candidate.forfeit()
      if (verifyTapTreeMatchesOutput(opts.expectedPkScript, tapTree, tapLeafScript)) {
        return { tapLeafScript, tapTree }
      }
    } catch {
      continue
    }
  }

  throw new Error('Cannot verify Taproot spending script for Long token VTXO; refresh your wallet and try again.')
}

/**
 * Permissionless post-maturity 2-of-3 quorum redemption (`NclVaultV1.redeemLong`):
 * burns the user's Long tokens for a matured series and delivers pro-rata pure BTC straight to the user's Arkade wallet.
 *
 * When the verified 2-of-3 oracle fixing settles at or below Strike 1 (`payoutSats === 0`), returns
 * cleanly with `{ txid: '', payoutSats: 0n, settlementCents }` so the UI can mark the loan settled.
 */
export const redeemNclLongAtMaturity = async (opts: {
  arkServerUrl: string
  emulatorUrl: string
  svcWallet: Pick<ServiceWorkerWallet, 'identity'> & Partial<Pick<ServiceWorkerWallet, 'getVtxos' | 'getAddress'>>
  position: NclPositionRecord
  oracleUrls: readonly [string | undefined, string | undefined, string | undefined]
  fetchFn?: FetchLike
  arkProvider?: Pick<RestArkProvider, 'getInfo' | 'finalizeTx'>
  indexerProvider?: Pick<RestIndexerProvider, 'getVtxos' | 'getVirtualTxs'>
  emulatorProvider?: Pick<RestEmulatorProvider, 'getInfo' | 'submitTx'>
  emulatorPubkeyOverride?: string
}): Promise<{ txid: string; payoutSats: bigint; settlementCents: bigint }> => {
  assertV1ProgramVersion(opts.position.programVersion)
  const { quorum } = await fetchNclQuorumFixingLive({
    oracleUrls: opts.oracleUrls,
    expectedOracles: opts.position.oracles,
    expiry: opts.position.expiry,
    fetchFn: opts.fetchFn,
  })
  if (!quorum) {
    throw new Error('2-of-3 oracle fixing quorum is not yet available for this maturity')
  }

  const strike1 = BigInt(opts.position.strike1Cents)
  if (quorum.fixing.cents <= strike1) {
    return { txid: '', payoutSats: BigInt(0), settlementCents: quorum.fixing.cents }
  }

  const ark = opts.arkProvider ?? new RestArkProvider(opts.arkServerUrl)
  const indexer = opts.indexerProvider ?? new RestIndexerProvider(opts.arkServerUrl)
  const emulator = opts.emulatorProvider ?? new RestEmulatorProvider(opts.emulatorUrl)
  const [arkInfo, emuInfo] = await Promise.all([ark.getInfo(), emulator.getInfo()])

  const pinnedEmulatorHex = resolvePinnedEmulatorPubkeyHex(opts.position.network, opts.emulatorPubkeyOverride)
  if (!pinnedEmulatorHex || emuInfo.signerPubkey.toLowerCase() !== pinnedEmulatorHex) {
    throw new Error('Emulator key does not match wallet pin')
  }
  const serverKey = hexToBytes(arkInfo.signerPubkey)
  const emulatorKey = hexToBytes(pinnedEmulatorHex)
  const checkpoint = CSVMultisigTapscript.decode(hexToBytes(arkInfo.checkpointTapscript))

  const boundSeries = bindNclSeriesClient({
    network: opts.position.network,
    strike1,
    strike2: BigInt(opts.position.strike2Cents),
    expiry: BigInt(opts.position.expiry),
    laneCount: opts.position.bindTxids.length || 1,
    active: true,
    genesisTxid: opts.position.genesisTxid,
    placeholderBurnTxid: opts.position.placeholderBurnTxid,
    bindTxids: opts.position.bindTxids,
    genesisVaultPkScriptHex: opts.position.genesisVaultPkScriptHex,
    oracles: opts.position.oracles,
    backupPkA: opts.position.backupPkA,
    backupPkB: opts.position.backupPkB,
    emergencyDelay: BigInt(opts.position.emergencyDelay),
    serverKey,
    emulatorKey,
  })

  // Find user's spendable Long token VTXOs from BOTH wallet-annotated VTXOs (covers 3-leaf DelegateVtxo,
  // 2-leaf DefaultVtxo, and rotated HD addresses) and the indexer at `userPkScriptHex`.
  const userPkScriptHex = `5120${opts.position.userPayoutKeyHex}`
  const longAssetLower = opts.position.longAssetId.toLowerCase()
  const [vaultPage, userPage, walletVtxos] = await Promise.all([
    indexer.getVtxos({ scripts: [bytesToHex(boundSeries.vaultPkScript)], spendableOnly: true }),
    indexer.getVtxos({ scripts: [userPkScriptHex], spendableOnly: true }),
    typeof opts.svcWallet.getVtxos === 'function'
      ? opts.svcWallet
          .getVtxos({ withRecoverable: false, withUnrolled: false })
          .catch(() => [] as ExtendedVirtualCoin[])
      : Promise.resolve([] as ExtendedVirtualCoin[]),
  ])

  const walletCoinByOutpoint = new Map<string, ExtendedVirtualCoin>()
  const knownScriptByPkScript = new Map<string, { tapLeafScript: ArkTxInput['tapLeafScript']; tapTree: Uint8Array }>()
  for (const v of walletVtxos) {
    if (isVtxoSpent(v) || v.isSwept || v.isUnrolled) continue
    walletCoinByOutpoint.set(`${v.txid.toLowerCase()}:${v.vout}`, v)
    if (v.forfeitTapLeafScript && v.tapTree) {
      try {
        const pkHex = bytesToHex(VtxoScript.decode(v.tapTree).pkScript).toLowerCase()
        if (!knownScriptByPkScript.has(pkHex)) {
          knownScriptByPkScript.set(pkHex, { tapLeafScript: v.forfeitTapLeafScript, tapTree: v.tapTree })
        }
      } catch {
        // ignore malformed wallet tapTree entries
      }
    }
  }

  type SpendableLongCoin = {
    txid: string
    vout: number
    value: number
    longAmount: bigint
    walletCoin?: ExtendedVirtualCoin
  }
  const longCoinMap = new Map<string, SpendableLongCoin>()
  for (const v of walletVtxos) {
    if (isVtxoSpent(v) || v.isSwept || v.isUnrolled) continue
    if (v.assets?.length !== 1) continue
    const a = v.assets[0]!
    if (a.assetId.toLowerCase() !== longAssetLower || BigInt(a.amount) <= BigInt(0)) continue
    longCoinMap.set(`${v.txid.toLowerCase()}:${v.vout}`, {
      txid: v.txid,
      vout: v.vout,
      value: v.value,
      longAmount: BigInt(a.amount),
      walletCoin: v,
    })
  }
  for (const c of userPage.vtxos ?? []) {
    if (c.isSpent || c.spentBy || c.isUnrolled) continue
    if (c.assets?.length !== 1) continue
    const a = c.assets[0]!
    if (a.assetId.toLowerCase() !== longAssetLower || BigInt(a.amount) <= BigInt(0)) continue
    const key = `${c.txid.toLowerCase()}:${c.vout}`
    if (!longCoinMap.has(key)) {
      longCoinMap.set(key, {
        txid: c.txid,
        vout: c.vout,
        value: c.value,
        longAmount: BigInt(a.amount),
        walletCoin: walletCoinByOutpoint.get(key),
      })
    }
  }

  const longCoins = [...longCoinMap.values()]
  if (longCoins.length === 0) throw new Error('No spendable Long tokens found for this series')
  const burnQty = longCoins.reduce((s, c) => s + c.longAmount, BigInt(0))
  const payoutSats = nclLongPayoff(burnQty, boundSeries.strike1, boundSeries.strike2, quorum.fixing.cents)
  if (payoutSats <= BigInt(0)) {
    return { txid: '', payoutSats: BigInt(0), settlementCents: quorum.fixing.cents }
  }

  const vaultCoins = (vaultPage.vtxos ?? [])
    .filter(
      (c) =>
        !c.isSpent &&
        !c.spentBy &&
        !c.isUnrolled &&
        (!c.assets || c.assets.length === 0) &&
        BigInt(c.value) >= payoutSats,
    )
    .sort((a, b) => (BigInt(b.value) > BigInt(a.value) ? 1 : -1))
  const vaultCoin = vaultCoins[0]
  if (!vaultCoin) throw new Error('No vault coin large enough to satisfy redemption; wait for pool merge')

  const prevDetails = await fetchPrevTxDetailsMap(indexer, [vaultCoin.txid, ...longCoins.map((c) => c.txid)])
  const vaultPrev = prevDetails.get(vaultCoin.txid.toLowerCase())
  if (!vaultPrev) throw new Error('Failed to load vault previous transaction')

  const rem = BigInt(vaultCoin.value) - payoutSats
  const vaultOutSats = rem === BigInt(0) ? BigInt(0) : rem < NCL_DUST_SATS ? NCL_DUST_SATS : rem
  const vaultTopUp = vaultOutSats - rem
  const tokenSatsIn = longCoins.reduce((s, c) => s + BigInt(c.value), BigInt(0))
  const recipientSats = payoutSats + tokenSatsIn - vaultTopUp
  if (recipientSats < NCL_DUST_SATS) throw new Error('Redemption output below dust')

  let recipientScript = hexToBytes(userPkScriptHex)
  if (typeof opts.svcWallet.getAddress === 'function') {
    try {
      const liveAddr = await opts.svcWallet.getAddress()
      if (liveAddr) recipientScript = ArkAddress.decode(liveAddr).pkScript
    } catch {
      // fall back to recorded userPayoutKeyHex script
    }
  }

  const candidateExitDelays: bigint[] = [
    ...(arkInfo.unilateralExitDelay && arkInfo.unilateralExitDelay > BigInt(0) ? [arkInfo.unilateralExitDelay] : []),
    BigInt(opts.position.exitDelay),
  ]
  const resolvedLongSpends = longCoins.map((c) => {
    const prev = prevDetails.get(c.txid.toLowerCase())
    if (!prev) throw new Error(`Missing prevTx for Long coin ${c.txid}`)
    const prevOut = prev.tx.getOutput(c.vout)
    if (!prevOut?.script) throw new Error(`Missing output script for Long coin ${c.txid}:${c.vout}`)
    const resolved = resolveNclLongCoinSpendingScript({
      expectedPkScript: prevOut.script,
      walletCoin: c.walletCoin,
      knownScriptByPkScript,
      userPkHex: opts.position.userPkHex,
      serverKey,
      exitDelays: candidateExitDelays,
    })
    return {
      kind: 'signed' as const,
      txid: c.txid,
      vout: c.vout,
      value: BigInt(c.value),
      prevTx: prev.bytes,
      tapLeafScript: resolved.tapLeafScript,
      tapTree: resolved.tapTree,
    }
  })

  const outputs: { script: Uint8Array; amount: bigint }[] = [
    ...(vaultOutSats > BigInt(0) ? [{ script: boundSeries.vaultPkScript, amount: vaultOutSats }] : []),
    { script: recipientScript, amount: recipientSats },
  ]
  const assetPacket = Packet.create([
    AssetGroup.create(
      AssetId.fromString(opts.position.longAssetId),
      null,
      longCoins.map((c, idx) => AssetInput.create(1 + idx, c.longAmount)),
      [],
      [],
    ),
  ])

  const { arkTx, checkpoints, signIndexes } = buildNclCovenantV3({
    spends: [
      {
        kind: 'covenant',
        script: boundSeries.vaultScript,
        fn: 'redeemLong',
        callArgs: {
          price: quorum.fixing.price,
          time: BigInt(quorum.fixing.time),
          nonce: quorum.fixing.nonce,
          intentExpiry: BigInt(quorum.fixing.intentExpiry),
          diaKey: BigInt(quorum.fixing.diaKey),
          sig: quorum.fixing.sig,
          idx1: BigInt(quorum.oracleIdx1),
          sig1: quorum.oracleSig1,
          idx2: BigInt(quorum.oracleIdx2),
          sig2: quorum.oracleSig2,
        },
        txid: vaultCoin.txid,
        vout: vaultCoin.vout,
        value: BigInt(vaultCoin.value),
        prevTx: vaultPrev.bytes,
      },
      ...resolvedLongSpends,
    ],
    outputs,
    packets: [assetPacket],
    checkpoint,
  })

  const signedArk = await opts.svcWallet.identity.sign(arkTx, signIndexes)
  const signedCheckpoints = await Promise.all(
    checkpoints.map((cp, idx) =>
      signIndexes.includes(idx) ? opts.svcWallet.identity.sign(cp, [0]) : Promise.resolve(cp),
    ),
  )
  const emuRes = await emulator.submitTx(
    base64.encode(signedArk.toPSBT()),
    signedCheckpoints.map((cp) => base64.encode(cp.toPSBT())),
  )
  const txid = Transaction.fromPSBT(base64.decode(emuRes.signedArkTx)).id
  if (emuRes.signedCheckpointTxs?.length) {
    const userXOnlyHex = bytesToHex(await opts.svcWallet.identity.xOnlyPublicKey()).toLowerCase()
    const finalCheckpoints = await Promise.all(
      emuRes.signedCheckpointTxs.map(async (rawCp, idx) => {
        if (!signIndexes.includes(idx)) return rawCp
        const cpTx = Transaction.fromPSBT(base64.decode(rawCp))
        const alreadySignedByUser = (cpTx.getInput(0).tapScriptSig ?? []).some(
          ([{ pubKey }]) => bytesToHex(pubKey).toLowerCase() === userXOnlyHex,
        )
        if (alreadySignedByUser) return rawCp
        const signed = await opts.svcWallet.identity.sign(cpTx, [0])
        return base64.encode(signed.toPSBT())
      }),
    )
    await ark.finalizeTx(txid, finalCheckpoints)
  }
  return { txid, payoutSats, settlementCents: quorum.fixing.cents }
}

/**
 * Reconstruct a local `discovered:<seriesId>` open position from verified catalog metadata
 * and live spendable Long token VTXOs so seed-only restores & reinstalls recover active/matured loans.
 */
export const buildDiscoveredNclPosition = (opts: {
  entry: NclCatalogEntry
  longBalanceSats: bigint
  userPkHex: string
  userPayoutKeyHex: string
  nowSec?: number
}): NclOpenPosition => {
  const { entry, longBalanceSats } = opts
  const { series } = entry
  assertV1ProgramVersion(series.programVersion, { requireExplicit: true })
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000)
  const normalizedPk = normalizeBorrowPubkey(opts.userPkHex)
  const payoutKey = normalizeBorrowPubkey(opts.userPayoutKeyHex) || normalizedPk
  const estimatedLoanCents = entry.bestIndicative
    ? (longBalanceSats * entry.bestIndicative.advanceCentsPerBtc) / BigInt(100_000_000)
    : nclRepaymentCents(longBalanceSats, series.strike1)
  const createdAt = Math.min(nowSec, Math.max(0, Number(series.expiry) - 86_400))
  return {
    id: `discovered:${series.seriesId}`,
    programVersion: series.programVersion,
    network: series.network,
    walletPubkey: normalizedPk,
    seriesId: series.seriesId,
    symbol: series.symbol,
    deskUrl: entry.bestIndicative?.bestDeskUrl ?? entry.deskUrls[0] ?? '',
    mmId: 'discovered',
    payoutRail: entry.usdAssetId ? 'usd' : 'btc',
    strike1Cents: series.strike1.toString(),
    strike2Cents: series.strike2.toString(),
    expiry: Number(series.expiry),
    longAssetId: series.assetIds.longAssetId,
    shortAssetId: series.assetIds.shortAssetId,
    controlAssetId: series.assetIds.controlAssetId,
    vaultAddress: series.vaultAddress,
    mintAddress: series.mintAddress,
    genesisTxid: series.genesisTxid,
    placeholderBurnTxid: series.placeholderBurnTxid,
    bindTxids: series.bindTxids,
    genesisVaultPkScriptHex: series.genesisVaultPkScriptHex,
    oracles: series.oracles,
    backupPkA: series.backupPkA,
    backupPkB: series.backupPkB,
    emergencyDelay: Number(series.emergencyDelay),
    loanAmountCents: (estimatedLoanCents > BigInt(0) ? estimatedLoanCents : BigInt(1)).toString(),
    btcNotionalSats: longBalanceSats.toString(),
    payoutAmount: '0',
    payoutAssetId: entry.usdAssetId,
    payoutPkScriptHex: `5120${payoutKey}`,
    userPkHex: normalizedPk,
    userPayoutKeyHex: payoutKey,
    intentAddress: series.vaultAddress,
    intentPkScriptHex: bytesToHex(series.vaultPkScript),
    deadline: createdAt,
    exitDelay: 12_800,
    status: 'open',
    discovered: true,
    createdAt,
    updatedAt: nowSec,
  }
}

/**
 * Scan user's spendable Arkade VTXOs for live NCL Long token balances per seriesId.
 * Combines wallet-annotated VTXOs (covering DelegateVtxo + rotated HD addresses) with the
 * indexer query at `userPkScriptHex` so seed-only recovery never misses Long holdings.
 */
export const scanUserNclLongBalances = async (opts: {
  arkServerUrl: string
  userPkScriptHex: string
  catalog: readonly NclCatalogEntry[]
  wallet?: Pick<ServiceWorkerWallet, 'getVtxos'>
  indexerProvider?: Pick<RestIndexerProvider, 'getVtxos'>
}): Promise<Map<string, bigint>> => {
  const balances = new Map<string, bigint>()
  if (opts.catalog.length === 0) return balances
  const assetToSeries = new Map<string, string>()
  for (const entry of opts.catalog) {
    assetToSeries.set(entry.series.assetIds.longAssetId.toLowerCase(), entry.series.seriesId)
  }
  const seenOutpoints = new Set<string>()
  const addCoin = (
    txid: string,
    vout: number,
    assets: readonly { assetId: string; amount: number | string | bigint }[] | undefined,
  ) => {
    const key = `${txid.toLowerCase()}:${vout}`
    if (seenOutpoints.has(key)) return
    seenOutpoints.add(key)
    for (const a of assets ?? []) {
      const seriesId = assetToSeries.get(a.assetId.toLowerCase())
      if (!seriesId) continue
      const amount = BigInt(a.amount)
      if (amount > BigInt(0)) balances.set(seriesId, (balances.get(seriesId) ?? BigInt(0)) + amount)
    }
  }
  if (opts.wallet) {
    const walletVtxos = await opts.wallet
      .getVtxos({ withRecoverable: false, withUnrolled: false })
      .catch(() => [] as ExtendedVirtualCoin[])
    for (const v of walletVtxos) {
      if (isVtxoSpent(v) || v.isSwept || v.isUnrolled) continue
      addCoin(v.txid, v.vout, v.assets)
    }
  }
  const indexer = opts.indexerProvider ?? new RestIndexerProvider(opts.arkServerUrl)
  const page = await indexer.getVtxos({ scripts: [opts.userPkScriptHex.toLowerCase()], spendableOnly: true })
  for (const v of page.vtxos ?? []) {
    if (v.isSpent || v.spentBy || v.isUnrolled) continue
    addCoin(v.txid, v.vout, v.assets)
  }
  return balances
}

export type { NclWalletConfig }
export { NCL_CARRIER_SATS, type SovereignNetwork }
