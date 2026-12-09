/**
 * Cryptographic verifier, all-in cost disclosure, chained orchestration, and
 * crash-recovery engine for Arrangement B (collateral-funded USD/BTC advance)
 * on Sovereign's OptionIntentV2 + OptionVaultV4 stack chained onto Satora's
 * Arkade BTC -> Arbitrum USDC swap rail.
 *
 * Scope note: this module provides the local Taproot verification, pricing
 * disclosure, single-funding orchestration, and post-crash reconciliation core.
 * The live Nostr/Arkade wallet adapters (`requestQuote`, `fundIntent`,
 * `waitForFill`, `cancelIntent`) and wallet UI screen belong to Phase 6.
 *
 * Product note: this is NOT a loan and must never be described as borrowing.
 * The user posts full Bitcoin collateral into OptionVaultV4 (kind 0 uncapped or
 * kind 7 capped call), the desk advances BTC straight into Satora's VHTLC (or
 * back to the user's wallet in no-swap mode), and Satora delivers native Arbitrum
 * USDC into the USD account.
 */
import { arkade, ArkAddress, networks } from '@arkade-os/sdk'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import optionIntentV2ArtifactJson from './artifacts/option_intent_v2.artifact.json'
import optionVaultV4ArtifactJson from './artifacts/option_vault_v4.artifact.json'
import { isTestnetUnusedOracleKey } from './config'
import type { CreatedSwapTerms, ToUsdcSwap, UsdcSwapQuote } from './satora'
import { CLAIM_MIN_OUT_TOLERANCE_BPS, computeMinClaimOutput, MAX_VHTLC_REFUND_LOCKTIME_S } from './satoraVerify'
import { beginCreatingSwap, beginFunding, endCreatingSwap, endFunding, type UsdcSwapRecord } from './swaps'

const CREATED_QUOTE_TOLERANCE_BPS = BigInt(100) // 1% drift floor between /quote and createSwap

export const SOVEREIGN_OPTION_VAULT_V4_PROGRAM_ID = 'SovereignOptionVaultV4'
export const SOVEREIGN_OPTION_INTENT_V2_PROGRAM_ID = 'SovereignOptionIntentV2'
export const COLLATERAL_ADVANCE_DUST_SATS = BigInt(330)
export const COLLATERAL_ADVANCE_MIN_VOID_AFTER_S = BigInt(7 * 86_400)
export const COLLATERAL_ADVANCE_MAX_VOID_AFTER_S = BigInt(30 * 86_400)
/** Safety margin between OptionIntentV2 deadline and Satora VHTLC refund locktime (15 minutes). */
export const MIN_INTENT_TO_VHTLC_MARGIN_S = 15 * 60
/** Safety margin added on top of Satora VHTLC refund locktime for input coin expiry inheritance (1 hour). */
export const MIN_VHTLC_COIN_EXPIRY_MARGIN_S = 60 * 60
/**
 * Maximum delay allowed between Satora swap creation and `OptionIntentV2.deadline` (10 minutes).
 * Keeps desk fills well inside Satora's funding acceptance window so a late fill cannot trigger
 * `clientfundedtoolate` and trap the advance until `vhtlc_refund_locktime`.
 */
export const MAX_SATORA_FUNDING_WINDOW_S = 10 * 60
/** Maximum allowed OptionIntentV2 deadline beyond `nowSec` in both BTC and USDC modes (10 minutes). */
export const MAX_INTENT_DEADLINE_S = 10 * 60
/** Default buffer below indicative advance (10 bps = 0.10%) to absorb live market ticks before bound pinning. */
export const DEFAULT_ADVANCE_BUFFER_BPS = 10
/** Grace period past `deadline` before an unfunded ambiguous attempt may be marked cancelled (15 minutes). */
export const UNFUNDED_RECONCILE_GRACE_S = 15 * 60
/** Bounded window past `deadline` to keep re-checking cancelled-without-cancelTxid records (24 hours). */
export const UNFUNDED_RECHECK_WINDOW_S = 24 * 3_600

const HEX64_RE = /^[0-9a-f]{64}$/
const P2TR_SCRIPT_RE = /^5120[0-9a-f]{64}$/

export class CollateralAdvanceRejected extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CollateralAdvanceRejected'
  }
}

export type CollateralAdvancePositionStatus =
  | 'funding_attempted'
  | 'filled'
  | 'settled'
  | 'closed'
  | 'cancelling'
  | 'cancelled'
  | 'recovery_needed'

/**
 * Durable record persisted strictly BEFORE funding `OptionIntentV2` so a crash,
 * timeout, or ambiguous funding failure can never strand collateral without the
 * intent address, vault terms, or linked Satora swap id.
 */
export interface CollateralAdvancePositionRecord {
  rfqId: string
  status: CollateralAdvancePositionStatus
  payoutMode: 'usdc' | 'btc'
  kind: 0 | 7
  strikeCents: number
  limitCents: number
  userPubkey: string
  userPkScriptHex: string
  writerPkScriptHex: string
  exitSec: number
  intentAddress: string
  intentPkScriptHex: string
  vaultAddress: string
  vaultPkScriptHex: string
  payoutPkScriptHex: string
  collateralSats: string
  premiumSats: string
  payoutSats: string
  deadline: number
  expiry: number
  voidAfter: number
  requiredCoinExpirySec?: number
  swapId?: string
  fundingTxid?: string
  fillTxid?: string
  settleTxid?: string
  settlePayoutSats?: string
  settledAt?: number
  closeTxid?: string
  closePayoutSats?: string
  closedAt?: number
  cancelTxid?: string
  /** Set when `forgetSwap` failed after cancel finalized so subsequent reconcile ticks retry cleanup. */
  swapForgetPending?: boolean
  vhtlcCoinExpiryWarning?: string
  createdAt: number
  updatedAt: number
  error?: string
}

/**
 * Funding (or post-funding observation/cancel) failed after the position record was persisted.
 * Callers MUST NOT offer a retry — hand the persisted record to {@link reconcileCollateralAdvance}.
 */
export class CollateralAdvanceFundingUncertain extends Error {
  readonly rfqId: string
  readonly swapId?: string
  readonly position: CollateralAdvancePositionRecord

  constructor(position: CollateralAdvancePositionRecord, cause: unknown) {
    super('the collateral advance may already be funded; reconcile before taking further action')
    this.name = 'CollateralAdvanceFundingUncertain'
    this.rfqId = position.rfqId
    this.swapId = position.swapId
    this.position = position
    this.cause = cause
  }
}

export interface PinnedSovereignKeys {
  deskPubkey: string
  oraclePubkey: string
  oracleBPubkey: string
  oracleCPubkey: string
  backupPubkey: string
  serverKey: Uint8Array
  emulatorKey: Uint8Array
  network: 'bitcoin' | 'mutinynet' | 'regtest' | 'testnet' | 'signet'
}

export interface CollateralAdvanceRequestParams {
  kind: 0 | 7
  collateralSats: bigint
  strikeCents: number
  limitCents: number
  expirySec: number
  /** `'usdc'` chains Satora BTC -> Arbitrum USDC; `'btc'` delivers BTC advance directly to user wallet. */
  payoutMode: 'usdc' | 'btc'
  userPubkey: string
  userPkScript: string
}

export interface SovereignCollateralQuote {
  rfq_id: string
  from_amount: string
  to_amount: string
  vault_premium?: string
  solver_pubkey: string
  valid_until: number
  vault_program_id?: string
  intent_program_id?: string
  profile: {
    side: 0 | 1
    funding_mode?: 0 | 1
    kind: 0 | 7
    strike: number
    limit: number
    expiry: number
    payout_pk_script?: string
    payout_amount?: string
    min_coin_expiry?: number
    writer_pubkey: string
    writer_pk_script: string
    holder_pubkey: string
    holder_pk_script: string
    oracle_pubkey: string
    oracle_b_pubkey?: string
    oracle_c_pubkey?: string
    backup_pubkey: string
    void_after: number
    fallback_delay: number
    final_exit_delay: number
    deadline: number
    exit: number
    intent_address: string
    vault_address: string
  }
}

export interface AllInCostDisclosure {
  collateralSats: bigint
  btcAdvanceSats: bigint
  optionStakeSats: bigint
  strikeUsd: number
  capUsd: number | null
  spotUsd: number
  tenorDays: number
  /** Difference between strike USD and spot value of the BTC advance. */
  optionCostUsd: number
  /** Expected USDC received after Satora fees and quoted Arbitrum DEX impact (null in BTC mode). */
  expectedUsdc: number | null
  /** Wallet abort floor at claim time (2% below reviewed targetAmount). */
  minClaimFloorUsdc: number | null
  /** Maximum claim-time slippage/drift abort ceiling in bps (200 = 2%). */
  claimAbortCeilingBps: number
  /** Satora explicit protocol + network fee in sats (0 in BTC mode). */
  swapFeeSats: number
  /** Implied all-in swap drag (explicit fee + DEX impact) in bps vs spot (null in BTC mode). */
  swapAllInDragBps: number | null
  /** Total USD cost relative to strike (option cost + swap fees & DEX impact). */
  allInCostUsd: number
  /** Annualized all-in USD cost rate (%). */
  impliedAnnualizedRatePct: number
  /** True when the BTC advance exceeds Satora's per-swap `maxSats` ceiling (currently 0.20 BTC). */
  exceedsSwapCap: boolean
  maxSwapSats: bigint | null
  /** Non-loan user disclosure copy covering non-firm USD delivery and expiry settlement. */
  disclosureText: string
}

export interface SovereignCollateralAdvanceBound {
  rfqId: string
  vaultAddress: string
  intentAddress: string
  deadline: number
  expiry: number
  voidAfter: number
}

export interface VerifiedCollateralAdvance {
  quote: SovereignCollateralAdvanceBound
  kind: 0 | 7
  strikeCents: number
  limitCents: number
  userPubkey: string
  userPkScriptHex: string
  writerPkScriptHex: string
  exitSec: number
  vaultPkScriptHex: string
  intentPkScriptHex: string
  payoutPkScriptHex: string
  vaultAddress: string
  intentAddress: string
  collateralSats: bigint
  premiumSats: bigint
  payoutSats: bigint
  requiredCoinExpirySec?: number
  disclosure: AllInCostDisclosure
}

export interface FundingCoinSummary {
  valueSats: bigint
  expiresAtSec?: number
}

const xOnlyBytes = (key: Uint8Array): Uint8Array => {
  if (key.length === 32) return key
  if (key.length === 33) return key.subarray(1)
  throw new CollateralAdvanceRejected(`invalid public key length ${key.length}`)
}

const parsePositiveBigInt = (raw: string | undefined, label: string): bigint => {
  const clean = raw?.trim() ?? ''
  if (!/^[0-9]+$/.test(clean)) throw new CollateralAdvanceRejected(`invalid ${label} integer`)
  const value = BigInt(clean)
  if (value <= BigInt(0)) throw new CollateralAdvanceRejected(`${label} must be positive`)
  return value
}

const parseXOnlyHex = (raw: string | undefined, label: string): Uint8Array => {
  const clean = raw?.trim().toLowerCase() ?? ''
  if (!HEX64_RE.test(clean)) throw new CollateralAdvanceRejected(`invalid ${label} hex`)
  try {
    secp256k1.Point.fromHex(`02${clean}`)
  } catch {
    throw new CollateralAdvanceRejected(`off-curve ${label}`)
  }
  return hexToBytes(clean)
}

const parseP2trProgram = (
  scriptHex: string | undefined,
  label: string,
): { pkScriptHex: string; program: Uint8Array } => {
  const clean = scriptHex?.trim().toLowerCase() ?? ''
  if (!P2TR_SCRIPT_RE.test(clean)) throw new CollateralAdvanceRejected(`invalid ${label} P2TR script`)
  const program = parseXOnlyHex(clean.slice(4), `${label} output key`)
  return { pkScriptHex: clean, program }
}

const bip68ExitSequence = (seconds: bigint, label: string): bigint => {
  if (seconds <= BigInt(0) || seconds % BigInt(512) !== BigInt(0)) {
    throw new CollateralAdvanceRejected(`${label} must be a positive multiple of 512s`)
  }
  const units = seconds / BigInt(512)
  if (units > BigInt(0xffff)) throw new CollateralAdvanceRejected(`${label} exceeds BIP-68 seconds range`)
  return (BigInt(1) << BigInt(22)) | units
}

const scriptArg = (name: string, program: Uint8Array): Record<string, bigint | Uint8Array> => ({
  [`${name}.program`]: program,
  [`${name}.version`]: BigInt(1),
})

const hrpForNetwork = (network: PinnedSovereignKeys['network']): string =>
  network === 'bitcoin' ? networks.bitcoin.hrp : networks.mutinynet.hrp

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** Cryptographically rebuild OptionVaultV4 Taproot pkScript and Arkade address from compiled artifact. */
export const deriveOptionVaultV4 = (input: {
  kind: 0 | 7
  writerPk: Uint8Array
  holderPk: Uint8Array
  writerProgram: Uint8Array
  holderProgram: Uint8Array
  strike: bigint
  limit: bigint
  collateral: bigint
  premium: bigint
  expiry: bigint
  oraclePk: Uint8Array
  oracleBPk: Uint8Array
  oracleCPk: Uint8Array
  backupPk: Uint8Array
  voidAfter: bigint
  fallbackDelay: bigint
  finalExitDelay: bigint
  serverKey: Uint8Array
  emulatorKey: Uint8Array
  hrp: string
}): {
  script: InstanceType<typeof arkade.ArkadeProgramScript>
  pkScript: Uint8Array
  tweakedPublicKey: Uint8Array
  address: string
} => {
  const serverKey = xOnlyBytes(input.serverKey)
  const program = arkade.programFromArtifact(optionVaultV4ArtifactJson as unknown as arkade.ContractArtifact)
  const script = new arkade.ArkadeProgramScript(
    program,
    {
      kind: BigInt(input.kind),
      writerPk: xOnlyBytes(input.writerPk),
      holderPk: xOnlyBytes(input.holderPk),
      ...scriptArg('writerScript', input.writerProgram),
      ...scriptArg('holderScript', input.holderProgram),
      strike: input.strike,
      limit: input.limit,
      collateral: input.collateral,
      premium: input.premium,
      expiry: input.expiry,
      oraclePk: xOnlyBytes(input.oraclePk),
      oracleB: xOnlyBytes(input.oracleBPk),
      oracleC: xOnlyBytes(input.oracleCPk),
      backupPk: xOnlyBytes(input.backupPk),
      voidAfter: input.voidAfter,
      fallbackDelay: bip68ExitSequence(input.fallbackDelay, 'fallbackDelay'),
      finalExitDelay: bip68ExitSequence(input.finalExitDelay, 'finalExitDelay'),
      server: serverKey,
    },
    { serverKey, emulatorKey: input.emulatorKey },
  )
  return {
    script,
    pkScript: script.pkScript,
    tweakedPublicKey: script.tweakedPublicKey,
    address: script.address(input.hrp, serverKey).encode(),
  }
}

/** Cryptographically rebuild OptionIntentV2 Taproot pkScript and Arkade address from compiled artifact. */
export const deriveOptionIntentV2 = (input: {
  userPk: Uint8Array
  userProgram: Uint8Array
  solverProgram: Uint8Array
  optionProgram: Uint8Array
  payoutProgram: Uint8Array
  side: 0 | 1
  fundingMode: 0 | 1
  collateral: bigint
  premium: bigint
  payoutAmount: bigint
  deadline: bigint
  exit: bigint
  serverKey: Uint8Array
  emulatorKey: Uint8Array
  hrp: string
}): { pkScript: Uint8Array; tweakedPublicKey: Uint8Array; address: string } => {
  const serverKey = xOnlyBytes(input.serverKey)
  const program = arkade.programFromArtifact(optionIntentV2ArtifactJson as unknown as arkade.ContractArtifact)
  const script = new arkade.ArkadeProgramScript(
    program,
    {
      userPk: xOnlyBytes(input.userPk),
      ...scriptArg('userScript', input.userProgram),
      ...scriptArg('solverScript', input.solverProgram),
      ...scriptArg('optionScript', input.optionProgram),
      ...scriptArg('payoutScript', input.payoutProgram),
      side: BigInt(input.side),
      fundingMode: BigInt(input.fundingMode),
      collateral: input.collateral,
      premium: input.premium,
      payoutAmount: input.payoutAmount,
      deadline: input.deadline,
      exit: bip68ExitSequence(input.exit, 'exit'),
      server: serverKey,
    },
    { serverKey, emulatorKey: input.emulatorKey },
  )
  return {
    pkScript: script.pkScript,
    tweakedPublicKey: script.tweakedPublicKey,
    address: script.address(input.hrp, serverKey).encode(),
  }
}

/** Compute transparent all-in cost disclosure (option cost + Satora fees/DEX impact + claim abort floor). */
export const computeAllInCostDisclosure = (input: {
  collateralSats: bigint
  payoutSats: bigint
  strikeCents: number
  limitCents: number
  spotCents: number
  expirySec: number
  nowSec: number
  swapQuote?: UsdcSwapQuote | null
  /** Optional explicit user-requested minimum USDC output (6-decimal base units) enforced on Arbitrum claim. */
  minTargetUsdc?: bigint
  /** Identifies the USD conversion rail so disclosure text never misattributes Mutinynet swaps to Satora. */
  usdRail?: 'satora' | 'arkade'
}): AllInCostDisclosure => {
  const {
    collateralSats,
    payoutSats,
    strikeCents,
    limitCents,
    spotCents,
    expirySec,
    nowSec,
    swapQuote,
    minTargetUsdc,
    usdRail = 'satora',
  } = input
  if (collateralSats <= COLLATERAL_ADVANCE_DUST_SATS) {
    throw new CollateralAdvanceRejected('collateral must exceed dust')
  }
  if (payoutSats <= COLLATERAL_ADVANCE_DUST_SATS || payoutSats >= collateralSats) {
    throw new CollateralAdvanceRejected('advance payout must sit strictly between dust and collateral')
  }
  if (!(spotCents > 0) || !(strikeCents > 0) || expirySec <= nowSec) {
    throw new CollateralAdvanceRejected('invalid pricing parameters for disclosure')
  }
  const spotUsd = spotCents / 100
  const strikeUsd = (Number(collateralSats) / 1e8) * (strikeCents / 100)
  const capUsd = limitCents > 0 ? (Number(collateralSats) / 1e8) * (limitCents / 100) : null
  const tenorDays = Math.max(1 / 24, (expirySec - nowSec) / 86_400)
  const years = tenorDays / 365
  const advanceSpotUsd = (Number(payoutSats) / 1e8) * spotUsd
  const optionCostUsd = strikeUsd - advanceSpotUsd
  const optionStakeSats = collateralSats - payoutSats

  let expectedUsdc: number | null = null
  let minClaimFloorUsdc: number | null = null
  let swapFeeSats = 0
  let swapAllInDragBps: number | null = null
  let exceedsSwapCap = false
  let maxSwapSats: bigint | null = null

  if (swapQuote) {
    maxSwapSats = swapQuote.maxSats > BigInt(0) ? swapQuote.maxSats : null
    exceedsSwapCap = maxSwapSats !== null && payoutSats > maxSwapSats
    swapFeeSats = swapQuote.feeSats
    expectedUsdc = Number(swapQuote.targetAmount) / 1e6
    const defaultFloor = computeMinClaimOutput(swapQuote.targetAmount)
    const effectiveFloor = minTargetUsdc !== undefined && minTargetUsdc > defaultFloor ? minTargetUsdc : defaultFloor
    minClaimFloorUsdc = Number(effectiveFloor) / 1e6
    swapAllInDragBps = advanceSpotUsd > 0 ? ((advanceSpotUsd - expectedUsdc) / advanceSpotUsd) * 10_000 : 0
  }

  // Measured against what the holder is promised when there is a floor (the amount they asked for),
  // so the cost and the rate match the sum they can check on screen: asked for $10, owes $10.64.
  const floorUsd = minTargetUsdc !== undefined && minTargetUsdc > BigInt(0) ? Number(minTargetUsdc) / 1e6 : null
  const effectiveReceivedUsd =
    expectedUsdc !== null && floorUsd !== null ? Math.min(expectedUsdc, floorUsd) : (expectedUsdc ?? advanceSpotUsd)
  const allInCostUsd = strikeUsd - effectiveReceivedUsd
  const impliedAnnualizedRatePct =
    effectiveReceivedUsd > 0 && strikeUsd > 0
      ? ((strikeUsd - effectiveReceivedUsd) / effectiveReceivedUsd / years) * 100
      : 0

  const disclosureText = swapQuote
    ? usdRail === 'arkade'
      ? 'Estimated USD payout includes option cost plus the Arkade USD asset swap quote. Collateral settles in Bitcoin at expiry based on the fixing price; you never send dollars back.'
      : `Estimated USD payout includes option cost plus Satora fees and live Arbitrum DEX conversion (aborts if final payout falls below your minimum or more than ${Number(CLAIM_MIN_OUT_TOLERANCE_BPS) / 100}% below quote). Collateral settles in Bitcoin at expiry based on the fixing price; you never send dollars back.`
    : 'You receive the Bitcoin advance directly into your wallet. Collateral settles in Bitcoin at expiry based on the fixing price; you never send dollars back.'

  return {
    collateralSats,
    btcAdvanceSats: payoutSats,
    optionStakeSats,
    strikeUsd,
    capUsd,
    spotUsd,
    tenorDays,
    optionCostUsd,
    expectedUsdc,
    minClaimFloorUsdc,
    claimAbortCeilingBps: Number(CLAIM_MIN_OUT_TOLERANCE_BPS),
    swapFeeSats,
    swapAllInDragBps,
    allInCostUsd,
    impliedAnnualizedRatePct,
    exceedsSwapCap,
    maxSwapSats,
    disclosureText,
  }
}

/**
 * Cryptographic pre-funding gate for collateral-funded USD/BTC advances.
 * Rebuilds OptionVaultV4 and OptionIntentV2 locally from compiled artifacts and pinned keys,
 * cross-checks Satora's locally-verified VHTLC address, swap ceiling, Satora funding window,
 * refund timelock ordering, and fail-closed Arkade coin-expiry inheritance BEFORE any funds move.
 */
export const verifyCollateralAdvanceQuote = (input: {
  quote: SovereignCollateralQuote
  request: CollateralAdvanceRequestParams
  pinned: PinnedSovereignKeys
  spotCents: number
  nowSec: number
  expectedExitSec: bigint
  expectedFallbackDelaySec: bigint
  expectedFinalExitDelaySec: bigint
  swap?: {
    quote: UsdcSwapQuote
    created: ToUsdcSwap
    vhtlcRefundLocktimeSec: number
    evmRefundLocktimeSec?: number
    /** Unix seconds when the Satora swap was created (defaults to `Math.floor(created.record.createdAt / 1000)`). */
    swapCreatedAtSec?: number
    /** Maximum allowed `deadline - swapCreatedAtSec` so fills stay inside Satora's funding window (default 10m). */
    maxFundingWindowSec?: number
  }
  /** Candidate wallet coins that will fund OptionIntentV2. Required (with explicit `expiresAtSec`) in `'usdc'` mode. */
  fundingCoins?: readonly FundingCoinSummary[]
}): VerifiedCollateralAdvance => {
  const { quote, request, pinned, nowSec } = input
  const p = quote.profile

  if (quote.vault_program_id !== SOVEREIGN_OPTION_VAULT_V4_PROGRAM_ID) {
    throw new CollateralAdvanceRejected(
      `expected ${SOVEREIGN_OPTION_VAULT_V4_PROGRAM_ID}, got ${String(quote.vault_program_id)}`,
    )
  }
  if (quote.intent_program_id !== SOVEREIGN_OPTION_INTENT_V2_PROGRAM_ID) {
    throw new CollateralAdvanceRejected(
      `expected ${SOVEREIGN_OPTION_INTENT_V2_PROGRAM_ID}, got ${String(quote.intent_program_id)}`,
    )
  }
  if (p.side !== 1 || p.funding_mode !== 1) {
    throw new CollateralAdvanceRejected('collateral advance requires side=1 and funding_mode=1')
  }
  if (p.kind !== request.kind || (p.kind !== 0 && p.kind !== 7)) {
    throw new CollateralAdvanceRejected(`unexpected option kind ${String(p.kind)}`)
  }
  if (p.strike !== request.strikeCents || p.limit !== request.limitCents || p.expiry !== request.expirySec) {
    throw new CollateralAdvanceRejected('quote strike, limit, or expiry does not match request')
  }
  if (p.kind === 0 && p.limit !== 0) throw new CollateralAdvanceRejected('kind 0 must have limit=0')
  if (p.kind === 7 && p.limit <= p.strike) throw new CollateralAdvanceRejected('kind 7 requires limit > strike')

  const deskPkHex = bytesToHex(parseXOnlyHex(pinned.deskPubkey, 'pinned deskPubkey'))
  const userPkHex = bytesToHex(parseXOnlyHex(request.userPubkey, 'userPubkey'))
  const userScript = parseP2trProgram(request.userPkScript, 'userPkScript')
  const oraclePk = parseXOnlyHex(pinned.oraclePubkey, 'pinned oraclePubkey')
  const oracleBPk = parseXOnlyHex(pinned.oracleBPubkey, 'pinned oracleBPubkey')
  const oracleCPk = parseXOnlyHex(pinned.oracleCPubkey, 'pinned oracleCPubkey')
  if (
    pinned.network === 'bitcoin' &&
    (isTestnetUnusedOracleKey(pinned.oracleBPubkey) || isTestnetUnusedOracleKey(pinned.oracleCPubkey))
  ) {
    throw new CollateralAdvanceRejected('mainnet requires real pinned backup oracle relayers, not testnet NUMS keys')
  }
  const backupPk = parseXOnlyHex(pinned.backupPubkey, 'pinned backupPubkey')

  if (quote.solver_pubkey.toLowerCase() !== deskPkHex) {
    throw new CollateralAdvanceRejected('quote solver_pubkey does not match pinned desk')
  }
  if (p.writer_pubkey.toLowerCase() !== deskPkHex) {
    throw new CollateralAdvanceRejected('vault writer_pubkey does not match pinned desk')
  }
  if (p.holder_pubkey.toLowerCase() !== userPkHex) {
    throw new CollateralAdvanceRejected('vault holder_pubkey does not match user key')
  }
  const holderScript = parseP2trProgram(p.holder_pk_script, 'holder_pk_script')
  if (holderScript.pkScriptHex !== userScript.pkScriptHex) {
    throw new CollateralAdvanceRejected('vault holder_pk_script must equal user wallet script, never swap lock')
  }
  const writerScript = parseP2trProgram(p.writer_pk_script, 'writer_pk_script')
  if (writerScript.pkScriptHex === userScript.pkScriptHex) {
    throw new CollateralAdvanceRejected('writer_pk_script aliases user script')
  }

  // Verify pinned independent oracle trio & backup key
  if (p.oracle_pubkey.toLowerCase() !== bytesToHex(oraclePk)) {
    throw new CollateralAdvanceRejected('oracle_pubkey does not match pinned oracle')
  }
  if (p.oracle_b_pubkey?.toLowerCase() !== bytesToHex(oracleBPk)) {
    throw new CollateralAdvanceRejected('oracle_b_pubkey does not match pinned backup relayer B')
  }
  if (p.oracle_c_pubkey?.toLowerCase() !== bytesToHex(oracleCPk)) {
    throw new CollateralAdvanceRejected('oracle_c_pubkey does not match pinned backup relayer C')
  }
  if (p.backup_pubkey.toLowerCase() !== bytesToHex(backupPk)) {
    throw new CollateralAdvanceRejected('backup_pubkey does not match pinned backup key')
  }
  const oracleSet = new Set([bytesToHex(oraclePk), bytesToHex(oracleBPk), bytesToHex(oracleCPk)])
  if (oracleSet.size !== 3) {
    throw new CollateralAdvanceRejected('oraclePk, oracleB, and oracleC must be pairwise distinct')
  }
  if (oracleSet.has(deskPkHex) || oracleSet.has(userPkHex)) {
    throw new CollateralAdvanceRejected('oracle keys must not overlap desk or user keys')
  }
  if (bytesToHex(backupPk) === deskPkHex || bytesToHex(backupPk) === userPkHex || oracleSet.has(bytesToHex(backupPk))) {
    throw new CollateralAdvanceRejected('backupPk must be distinct from desk, user, and oracle keys')
  }

  // Amounts and timelock checks
  const collateralSats = parsePositiveBigInt(quote.from_amount, 'quote.from_amount')
  const payoutSats = parsePositiveBigInt(quote.to_amount, 'quote.to_amount')
  if (collateralSats !== request.collateralSats) {
    throw new CollateralAdvanceRejected('quote collateral does not match requested amount')
  }
  if (!p.payout_amount || parsePositiveBigInt(p.payout_amount, 'profile.payout_amount') !== payoutSats) {
    throw new CollateralAdvanceRejected('quote profile.payout_amount mismatch')
  }
  if (payoutSats <= COLLATERAL_ADVANCE_DUST_SATS || payoutSats >= collateralSats) {
    throw new CollateralAdvanceRejected('payoutAmount must sit strictly between dust and collateral')
  }
  const premiumSats = parsePositiveBigInt(
    quote.vault_premium ?? (collateralSats - payoutSats).toString(),
    'quote.vault_premium',
  )
  if (premiumSats !== collateralSats - payoutSats || premiumSats <= COLLATERAL_ADVANCE_DUST_SATS) {
    throw new CollateralAdvanceRejected('vault premium must equal collateral - payoutAmount and exceed dust')
  }
  const voidAfter = BigInt(p.void_after)
  if (voidAfter < COLLATERAL_ADVANCE_MIN_VOID_AFTER_S || voidAfter > COLLATERAL_ADVANCE_MAX_VOID_AFTER_S) {
    throw new CollateralAdvanceRejected(`OptionVaultV4 voidAfter must be between 7d and 30d, got ${p.void_after}s`)
  }
  if (BigInt(p.exit) !== input.expectedExitSec) {
    throw new CollateralAdvanceRejected('quote exit delay mismatch')
  }
  if (
    BigInt(p.fallback_delay) !== input.expectedFallbackDelaySec ||
    BigInt(p.final_exit_delay) !== input.expectedFinalExitDelaySec
  ) {
    throw new CollateralAdvanceRejected('quote L1 exit delay mismatch')
  }
  if (
    quote.valid_until <= nowSec ||
    p.deadline <= nowSec + 15 ||
    p.deadline > nowSec + MAX_INTENT_DEADLINE_S ||
    p.deadline >= p.expiry - 30
  ) {
    throw new CollateralAdvanceRejected('quote deadline or validity window is unsafe')
  }

  // Payout script verification (Satora VHTLC in 'usdc' mode; userScript in 'btc' mode)
  const payoutScript = parseP2trProgram(p.payout_pk_script, 'payout_pk_script')
  if (payoutScript.pkScriptHex === writerScript.pkScriptHex) {
    throw new CollateralAdvanceRejected('payout_pk_script must not alias desk script')
  }

  let requiredCoinExpirySec: number | undefined
  if (request.payoutMode === 'usdc') {
    if (!input.swap) throw new CollateralAdvanceRejected('USDC payout mode requires verified Satora swap terms')
    const {
      quote: swapQuote,
      created,
      vhtlcRefundLocktimeSec,
      evmRefundLocktimeSec,
      swapCreatedAtSec = Math.floor(created.record.createdAt / 1000),
      maxFundingWindowSec = MAX_SATORA_FUNDING_WINDOW_S,
    } = input.swap
    if (swapQuote.maxSats > BigInt(0) && payoutSats > swapQuote.maxSats) {
      throw new CollateralAdvanceRejected(
        `advance ${payoutSats.toString()} sats exceeds Satora per-swap cap ${swapQuote.maxSats.toString()} sats`,
      )
    }
    if (swapQuote.minSats > BigInt(0) && payoutSats < swapQuote.minSats) {
      throw new CollateralAdvanceRejected('advance is below Satora minimum swap size')
    }
    if (BigInt(created.fundSats) !== payoutSats) {
      throw new CollateralAdvanceRejected('Satora VHTLC fundSats does not exactly match quote payoutAmount')
    }
    let decodedVhtlc: ArkAddress
    try {
      decodedVhtlc = ArkAddress.decode(created.vhtlcAddress)
    } catch {
      throw new CollateralAdvanceRejected('invalid Satora VHTLC Arkade address')
    }
    const vhtlcPkScriptHex = bytesToHex(decodedVhtlc.pkScript).toLowerCase()
    if (payoutScript.pkScriptHex !== vhtlcPkScriptHex) {
      throw new CollateralAdvanceRejected('quote payout_pk_script does not match locally verified Satora VHTLC')
    }
    if (!Number.isSafeInteger(swapCreatedAtSec) || swapCreatedAtSec <= 0 || maxFundingWindowSec <= 0) {
      throw new CollateralAdvanceRejected('invalid Satora swap creation timestamp or funding window')
    }
    // M-3: OptionIntentV2 deadline must expire well inside Satora's funding acceptance window so a late
    // desk fill cannot trigger `clientfundedtoolate` and lock BTC until `vhtlc_refund_locktime`.
    if (p.deadline > swapCreatedAtSec + maxFundingWindowSec) {
      throw new CollateralAdvanceRejected(
        'OptionIntentV2 deadline exceeds Satora funding acceptance window; late fill could trap advance until refund locktime',
      )
    }
    if (vhtlcRefundLocktimeSec - nowSec > MAX_VHTLC_REFUND_LOCKTIME_S) {
      throw new CollateralAdvanceRejected('Satora VHTLC refund locktime exceeds maximum allowed 7d bound')
    }
    if (p.deadline + MIN_INTENT_TO_VHTLC_MARGIN_S >= vhtlcRefundLocktimeSec) {
      throw new CollateralAdvanceRejected(
        'Satora VHTLC refund locktime does not safely outlast OptionIntentV2 deadline',
      )
    }
    if (evmRefundLocktimeSec !== undefined && vhtlcRefundLocktimeSec <= evmRefundLocktimeSec) {
      throw new CollateralAdvanceRejected('Satora VHTLC refund locktime must exceed Arbitrum HTLC refund locktime')
    }
    requiredCoinExpirySec = vhtlcRefundLocktimeSec + MIN_VHTLC_COIN_EXPIRY_MARGIN_S
    if ((p.min_coin_expiry ?? 0) < requiredCoinExpirySec) {
      throw new CollateralAdvanceRejected('quote min_coin_expiry does not cover Satora VHTLC refund locktime + margin')
    }
    // M-4: Fail closed on user funding coins — every coin must carry a known expiry >= requiredCoinExpirySec.
    if (!input.fundingCoins || input.fundingCoins.length === 0) {
      throw new CollateralAdvanceRejected(
        'USDC payout mode requires explicit fundingCoins with known expiresAtSec before funding',
      )
    }
    let fundingTotal = BigInt(0)
    for (const coin of input.fundingCoins) {
      if (coin.expiresAtSec === undefined || !Number.isFinite(coin.expiresAtSec)) {
        throw new CollateralAdvanceRejected(
          'wallet coin is missing expiresAtSec; inspect or renew VTXOs before funding a chained swap',
        )
      }
      if (coin.expiresAtSec < requiredCoinExpirySec) {
        throw new CollateralAdvanceRejected(
          'wallet coin expires before Satora VHTLC refund locktime + margin; renew VTXOs before funding',
        )
      }
      fundingTotal += coin.valueSats
    }
    if (fundingTotal < collateralSats) {
      throw new CollateralAdvanceRejected('eligible fundingCoins do not cover full collateral amount')
    }
  } else if (payoutScript.pkScriptHex !== userScript.pkScriptHex) {
    throw new CollateralAdvanceRejected('BTC payout mode requires payout_pk_script == userPkScript')
  }

  // Cryptographically rebuild OptionVaultV4 and OptionIntentV2 from compiled artifacts
  const hrp = hrpForNetwork(pinned.network)
  const rebuiltVault = deriveOptionVaultV4({
    kind: p.kind,
    writerPk: hexToBytes(deskPkHex),
    holderPk: hexToBytes(userPkHex),
    writerProgram: writerScript.program,
    holderProgram: holderScript.program,
    strike: BigInt(p.strike),
    limit: BigInt(p.limit),
    collateral: collateralSats,
    premium: premiumSats,
    expiry: BigInt(p.expiry),
    oraclePk,
    oracleBPk,
    oracleCPk,
    backupPk,
    voidAfter,
    fallbackDelay: BigInt(p.fallback_delay),
    finalExitDelay: BigInt(p.final_exit_delay),
    serverKey: pinned.serverKey,
    emulatorKey: pinned.emulatorKey,
    hrp,
  })
  const vaultPkScriptHex = bytesToHex(rebuiltVault.pkScript).toLowerCase()
  if (rebuiltVault.address !== p.vault_address) {
    throw new CollateralAdvanceRejected('rebuilt OptionVaultV4 address does not match quote vault_address')
  }
  if (payoutScript.pkScriptHex === vaultPkScriptHex) {
    throw new CollateralAdvanceRejected('payout_pk_script must not alias OptionVaultV4 script')
  }

  const rebuiltIntent = deriveOptionIntentV2({
    userPk: hexToBytes(userPkHex),
    userProgram: userScript.program,
    solverProgram: writerScript.program,
    optionProgram: rebuiltVault.tweakedPublicKey,
    payoutProgram: payoutScript.program,
    side: 1,
    fundingMode: 1,
    collateral: collateralSats,
    premium: premiumSats,
    payoutAmount: payoutSats,
    deadline: BigInt(p.deadline),
    exit: BigInt(p.exit),
    serverKey: pinned.serverKey,
    emulatorKey: pinned.emulatorKey,
    hrp,
  })
  const intentPkScriptHex = bytesToHex(rebuiltIntent.pkScript).toLowerCase()
  if (rebuiltIntent.address !== p.intent_address) {
    throw new CollateralAdvanceRejected('rebuilt OptionIntentV2 address does not match quote intent_address')
  }

  const disclosure = computeAllInCostDisclosure({
    collateralSats,
    payoutSats,
    strikeCents: p.strike,
    limitCents: p.limit,
    spotCents: input.spotCents,
    expirySec: p.expiry,
    nowSec,
    swapQuote: input.swap?.quote ?? null,
  })

  return {
    quote: {
      rfqId: quote.rfq_id,
      vaultAddress: rebuiltVault.address,
      intentAddress: rebuiltIntent.address,
      deadline: p.deadline,
      expiry: p.expiry,
      voidAfter: p.void_after,
    },
    kind: p.kind,
    strikeCents: p.strike,
    limitCents: p.limit,
    userPubkey: userPkHex,
    userPkScriptHex: userScript.pkScriptHex,
    writerPkScriptHex: writerScript.pkScriptHex,
    exitSec: p.exit,
    vaultPkScriptHex,
    intentPkScriptHex,
    payoutPkScriptHex: payoutScript.pkScriptHex,
    vaultAddress: rebuiltVault.address,
    intentAddress: rebuiltIntent.address,
    collateralSats,
    premiumSats,
    payoutSats,
    ...(requiredCoinExpirySec !== undefined ? { requiredCoinExpirySec } : {}),
    disclosure,
  }
}

export type CollateralAdvanceFillResult = { status: 'filled'; fillTxid: string } | { status: 'expired' }

export type CollateralAdvanceOutcome =
  | {
      status: 'filled'
      fillTxid: string
      verified: VerifiedCollateralAdvance
      position: CollateralAdvancePositionRecord
      swapRecord?: UsdcSwapRecord
      vhtlcCoinExpiryWarning?: string
    }
  | {
      status: 'cancelled'
      cancelTxid: string
      verified: VerifiedCollateralAdvance
      position: CollateralAdvancePositionRecord
      swapForgotten: boolean
    }

const buildPositionRecord = (
  verified: VerifiedCollateralAdvance,
  payoutMode: 'usdc' | 'btc',
  swapId: string | undefined,
  nowMs: number,
): CollateralAdvancePositionRecord => ({
  rfqId: verified.quote.rfqId,
  status: 'funding_attempted',
  payoutMode,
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
  ...(verified.requiredCoinExpirySec !== undefined ? { requiredCoinExpirySec: verified.requiredCoinExpirySec } : {}),
  ...(swapId ? { swapId } : {}),
  createdAt: nowMs,
  updatedAt: nowMs,
})

/**
 * Orchestrates the single-funding Arrangement B flow end-to-end:
 * 1. Indicative desk quote -> `indicativeAdvance`
 * 2. (USDC mode) Sizes Satora swap at `indicativeAdvance * (1 - advanceBufferBps / 10_000)` to absorb
 *    live price ticks between quote review and bound pinning, verifies cap & 1% quote drift
 * 3. Bound OptionIntentV2 quote pinning exact `payoutAmount`, `payoutPkScript`, and `minCoinExpiry`
 * 4. Full local cryptographic verification via {@link verifyCollateralAdvanceQuote}
 * 5. Registers optional automatic cancel + persists BOTH `CollateralAdvancePositionRecord` AND
 *    `UsdcSwapRecord (fundingAttempted: true)` strictly BEFORE calling `fundIntent`
 * 6. Any failure after persistence throws {@link CollateralAdvanceFundingUncertain} (never retry;
 *    hand off to {@link reconcileCollateralAdvance})
 * 7. On desk fill, optionally inspects the funded VHTLC output expiry and persists `'filled'`;
 *    on desk no-fill, finalizes `cancelIntent` strictly BEFORE calling `forgetSwap`.
 */
export const executeCollateralAdvance = async (input: {
  request: CollateralAdvanceRequestParams
  pinned: PinnedSovereignKeys
  spotCents: number
  nowSec: () => number
  expectedExitSec: bigint
  expectedFallbackDelaySec: bigint
  expectedFinalExitDelaySec: bigint
  /** Basis-point buffer subtracted from indicative advance before creating Satora swap (default 10 bps). */
  advanceBufferBps?: number
  /** Optional explicit minimum USDC payout (6-decimal base units) promised to the user and enforced on claim. */
  minTargetUsdc?: bigint
  /** Optional minimum BTC advance (sats) verified before funding in BTC payout mode (prevents adverse quote slip). */
  minPayoutSats?: bigint
  /** Maximum delay allowed between Satora swap creation and OptionIntentV2 deadline (default 10m). */
  maxFundingWindowSec?: number
  fundingCoins?: readonly FundingCoinSummary[]
  requestQuote: (opts: {
    payoutPkScript: string
    payoutAmount?: bigint
    minCoinExpiry?: number
    indicative?: boolean
  }) => Promise<SovereignCollateralQuote>
  /** Durable persistence called strictly BEFORE funding in both BTC and USDC modes. */
  recordPosition: (record: CollateralAdvancePositionRecord) => void | Promise<void>
  /** Optional automatic intent cancel registration invoked after verification and before funding. */
  registerAutoCancel?: (verified: VerifiedCollateralAdvance) => Promise<void>
  /** Optional post-fill check on the actual funded VHTLC VTXO expiry after desk fill (M-4). */
  inspectFundedVhtlcCoin?: (fillTxid: string, vhtlcPkScriptHex: string) => Promise<{ expiresAtSec?: number } | null>
  satora?: {
    fetchQuote: (sats: bigint) => Promise<UsdcSwapQuote>
    createSwap: (sats: bigint) => Promise<{
      swap: ToUsdcSwap
      vhtlcRefundLocktimeSec: number
      evmRefundLocktimeSec?: number
      swapCreatedAtSec?: number
    }>
    createdTerms: (record: UsdcSwapRecord) => CreatedSwapTerms
    forgetSwap: (swapId: string) => Promise<void>
    recordSwap: (record: UsdcSwapRecord) => void
  }
  fundIntent: (intentAddress: string, amountSats: bigint) => Promise<string>
  waitForFill: (verified: VerifiedCollateralAdvance, fundingTxid: string) => Promise<CollateralAdvanceFillResult>
  cancelIntent: (verified: VerifiedCollateralAdvance) => Promise<string>
}): Promise<CollateralAdvanceOutcome> => {
  const { request, pinned } = input

  if (request.payoutMode === 'btc') {
    const quote = await input.requestQuote({ payoutPkScript: request.userPkScript })
    const verified = verifyCollateralAdvanceQuote({
      quote,
      request,
      pinned,
      spotCents: input.spotCents,
      nowSec: input.nowSec(),
      expectedExitSec: input.expectedExitSec,
      expectedFallbackDelaySec: input.expectedFallbackDelaySec,
      expectedFinalExitDelaySec: input.expectedFinalExitDelaySec,
      fundingCoins: input.fundingCoins,
    })
    if (input.minPayoutSats !== undefined && verified.payoutSats < input.minPayoutSats) {
      throw new CollateralAdvanceRejected(
        `desk BTC advance ${verified.payoutSats.toString()} sats fell below reviewed minimum ${input.minPayoutSats.toString()} sats`,
      )
    }
    if (input.registerAutoCancel) await input.registerAutoCancel(verified)

    let position = buildPositionRecord(verified, 'btc', undefined, input.nowSec() * 1000)
    await input.recordPosition(position)

    let fundingTxid: string
    try {
      fundingTxid = await input.fundIntent(verified.intentAddress, verified.collateralSats)
    } catch (err) {
      position = { ...position, error: errorMessage(err), updatedAt: input.nowSec() * 1000 }
      await input.recordPosition(position)
      throw new CollateralAdvanceFundingUncertain(position, err)
    }

    position = { ...position, fundingTxid, updatedAt: input.nowSec() * 1000 }
    await input.recordPosition(position)

    let fill: CollateralAdvanceFillResult
    try {
      fill = await input.waitForFill(verified, fundingTxid)
    } catch (err) {
      position = { ...position, status: 'recovery_needed', error: errorMessage(err), updatedAt: input.nowSec() * 1000 }
      await input.recordPosition(position)
      throw new CollateralAdvanceFundingUncertain(position, err)
    }

    if (fill.status === 'filled') {
      position = { ...position, status: 'filled', fillTxid: fill.fillTxid, updatedAt: input.nowSec() * 1000 }
      await input.recordPosition(position)
      return { status: 'filled', fillTxid: fill.fillTxid, verified, position }
    }

    position = { ...position, status: 'cancelling', updatedAt: input.nowSec() * 1000 }
    await input.recordPosition(position)
    let cancelTxid: string
    try {
      cancelTxid = await input.cancelIntent(verified)
    } catch (err) {
      position = { ...position, status: 'recovery_needed', error: errorMessage(err), updatedAt: input.nowSec() * 1000 }
      await input.recordPosition(position)
      throw new CollateralAdvanceFundingUncertain(position, err)
    }
    position = { ...position, status: 'cancelled', cancelTxid, updatedAt: input.nowSec() * 1000 }
    await input.recordPosition(position)
    return { status: 'cancelled', cancelTxid, verified, position, swapForgotten: false }
  }

  if (!input.satora) {
    throw new CollateralAdvanceRejected('USDC payout mode requires Satora swap handlers')
  }

  const bufferBps = BigInt(input.advanceBufferBps ?? DEFAULT_ADVANCE_BUFFER_BPS)
  if (bufferBps < BigInt(0) || bufferBps > BigInt(500)) {
    throw new CollateralAdvanceRejected('advanceBufferBps must sit within [0, 500]')
  }

  // Step 1: Indicative desk quote -> target advance sats (with small tick buffer for live markets).
  const indicative = await input.requestQuote({ payoutPkScript: request.userPkScript, indicative: true })
  const indicativeAdvance = parsePositiveBigInt(indicative.to_amount, 'indicative.to_amount')
  if (indicativeAdvance <= COLLATERAL_ADVANCE_DUST_SATS || indicativeAdvance >= request.collateralSats) {
    throw new CollateralAdvanceRejected('indicative advance out of bounds')
  }
  const targetAdvance = indicativeAdvance - (indicativeAdvance * bufferBps) / BigInt(10_000)
  if (targetAdvance <= COLLATERAL_ADVANCE_DUST_SATS || targetAdvance >= request.collateralSats) {
    throw new CollateralAdvanceRejected('buffered target advance out of bounds')
  }

  // Step 2: Check Satora /quote limits and create verified VHTLC swap for exact targetAdvance sats.
  const swapQuote = await input.satora.fetchQuote(targetAdvance)
  if (swapQuote.maxSats > BigInt(0) && targetAdvance > swapQuote.maxSats) {
    throw new CollateralAdvanceRejected(
      `advance ${targetAdvance.toString()} sats exceeds Satora per-swap cap ${swapQuote.maxSats.toString()} sats`,
    )
  }

  let createdSwap: ToUsdcSwap | undefined
  let vhtlcRefundLocktimeSec = 0
  let evmRefundLocktimeSec: number | undefined
  let swapCreatedAtSec: number | undefined
  let verified: VerifiedCollateralAdvance
  let swapRecord: UsdcSwapRecord
  let position: CollateralAdvancePositionRecord

  beginCreatingSwap()
  try {
    const createdRes = await input.satora.createSwap(targetAdvance)
    createdSwap = createdRes.swap
    vhtlcRefundLocktimeSec = createdRes.vhtlcRefundLocktimeSec
    evmRefundLocktimeSec = createdRes.evmRefundLocktimeSec
    swapCreatedAtSec = createdRes.swapCreatedAtSec

    const createdTerms = input.satora.createdTerms(createdSwap.record)
    const minCreatedTarget = (swapQuote.targetAmount * (BigInt(10_000) - CREATED_QUOTE_TOLERANCE_BPS)) / BigInt(10_000)
    if (createdTerms.sourceAmount !== swapQuote.sourceAmount || createdTerms.targetAmount < minCreatedTarget) {
      await input.satora.forgetSwap(createdSwap.record.id)
      throw new CollateralAdvanceRejected('Satora swap terms moved beyond 1% tolerance since quote review')
    }
    if (
      input.minTargetUsdc !== undefined &&
      input.minTargetUsdc > BigInt(0) &&
      createdTerms.targetAmount < input.minTargetUsdc
    ) {
      await input.satora.forgetSwap(createdSwap.record.id)
      throw new CollateralAdvanceRejected('Satora swap output fell below the requested minimum USD payout')
    }

    // Step 3: Request final bound OptionIntentV2 quote pinning exact payoutAmount, VHTLC script, and expiry floor.
    try {
      const decodedVhtlc = ArkAddress.decode(createdSwap.vhtlcAddress)
      const vhtlcPkScriptHex = bytesToHex(decodedVhtlc.pkScript).toLowerCase()
      const requiredCoinExpiry = vhtlcRefundLocktimeSec + MIN_VHTLC_COIN_EXPIRY_MARGIN_S
      const boundQuote = await input.requestQuote({
        payoutPkScript: vhtlcPkScriptHex,
        payoutAmount: targetAdvance,
        minCoinExpiry: requiredCoinExpiry,
      })
      // Step 4: Cryptographically verify rebuilt VaultV4 + IntentV2 + Satora VHTLC before moving any sats.
      verified = verifyCollateralAdvanceQuote({
        quote: boundQuote,
        request,
        pinned,
        spotCents: input.spotCents,
        nowSec: input.nowSec(),
        expectedExitSec: input.expectedExitSec,
        expectedFallbackDelaySec: input.expectedFallbackDelaySec,
        expectedFinalExitDelaySec: input.expectedFinalExitDelaySec,
        swap: {
          quote: swapQuote,
          created: createdSwap,
          vhtlcRefundLocktimeSec,
          evmRefundLocktimeSec,
          swapCreatedAtSec,
          maxFundingWindowSec: input.maxFundingWindowSec,
        },
        fundingCoins: input.fundingCoins,
      })
      if (input.minPayoutSats !== undefined && verified.payoutSats < input.minPayoutSats) {
        throw new CollateralAdvanceRejected(
          `desk BTC advance ${verified.payoutSats.toString()} sats fell below reviewed minimum ${input.minPayoutSats.toString()} sats`,
        )
      }
      if (input.registerAutoCancel) await input.registerAutoCancel(verified)
    } catch (err) {
      // Never funded: delete Satora record cleanly so unlock reconcile does not adopt it.
      await input.satora.forgetSwap(createdSwap.record.id)
      throw err
    }

    // Step 5: Persist BOTH position record AND swap record (fundingAttempted=true) strictly BEFORE funding.
    const minTarget =
      swapQuote.targetAmount < createdTerms.targetAmount ? swapQuote.targetAmount : createdTerms.targetAmount
    swapRecord = {
      ...createdSwap.record,
      targetAmount: minTarget.toString(),
      ...(input.minTargetUsdc !== undefined && input.minTargetUsdc > BigInt(0)
        ? { minTargetAmount: input.minTargetUsdc.toString() }
        : {}),
      fundingAttempted: true,
    }
    position = buildPositionRecord(verified, 'usdc', swapRecord.id, input.nowSec() * 1000)
    await input.recordPosition(position)
    beginFunding(swapRecord.id)
    try {
      input.satora.recordSwap(swapRecord)
    } catch (err) {
      endFunding(swapRecord.id)
      throw err
    }
  } finally {
    endCreatingSwap()
  }

  // Step 6: Fund OptionIntentV2 once; any error after persistence throws CollateralAdvanceFundingUncertain.
  let fundingTxid: string
  try {
    fundingTxid = await input.fundIntent(verified.intentAddress, verified.collateralSats)
  } catch (err) {
    position = { ...position, error: errorMessage(err), updatedAt: input.nowSec() * 1000 }
    await input.recordPosition(position)
    throw new CollateralAdvanceFundingUncertain(position, err)
  } finally {
    endFunding(swapRecord.id)
  }

  position = { ...position, fundingTxid, updatedAt: input.nowSec() * 1000 }
  await input.recordPosition(position)

  // Step 7: Observe desk fill or safely cancel BEFORE forgetting the unfunded swap.
  let fill: CollateralAdvanceFillResult
  try {
    fill = await input.waitForFill(verified, fundingTxid)
  } catch (err) {
    position = { ...position, status: 'recovery_needed', error: errorMessage(err), updatedAt: input.nowSec() * 1000 }
    await input.recordPosition(position)
    throw new CollateralAdvanceFundingUncertain(position, err)
  }

  if (fill.status === 'filled') {
    let vhtlcCoinExpiryWarning: string | undefined
    if (input.inspectFundedVhtlcCoin && verified.requiredCoinExpirySec !== undefined) {
      const fundedCoin = await input.inspectFundedVhtlcCoin(fill.fillTxid, verified.payoutPkScriptHex).catch(() => null)
      if (!fundedCoin || fundedCoin.expiresAtSec === undefined || !Number.isFinite(fundedCoin.expiresAtSec)) {
        vhtlcCoinExpiryWarning = 'funded Satora VHTLC VTXO expiry could not be verified post-fill'
      } else if (fundedCoin.expiresAtSec < verified.requiredCoinExpirySec) {
        vhtlcCoinExpiryWarning = `funded Satora VHTLC VTXO expires at ${fundedCoin.expiresAtSec}, before required ${verified.requiredCoinExpirySec}`
      }
    }
    const fundedRecord: UsdcSwapRecord = {
      ...swapRecord,
      funded: true,
      arkadeTxid: fill.fillTxid,
      updatedAt: input.nowSec() * 1000,
    }
    input.satora.recordSwap(fundedRecord)
    position = {
      ...position,
      status: 'filled',
      fillTxid: fill.fillTxid,
      ...(vhtlcCoinExpiryWarning ? { vhtlcCoinExpiryWarning } : {}),
      updatedAt: input.nowSec() * 1000,
    }
    await input.recordPosition(position)
    return {
      status: 'filled',
      fillTxid: fill.fillTxid,
      verified,
      position,
      swapRecord: fundedRecord,
      ...(vhtlcCoinExpiryWarning ? { vhtlcCoinExpiryWarning } : {}),
    }
  }

  // Desk never filled: cancel OptionIntentV2 FIRST (returning 100% collateral to userScript),
  // and ONLY AFTER cancel finalizes call forgetSwap so a late fill can never strand an untracked VHTLC.
  position = { ...position, status: 'cancelling', updatedAt: input.nowSec() * 1000 }
  await input.recordPosition(position)
  let cancelTxid: string
  try {
    cancelTxid = await input.cancelIntent(verified)
  } catch (err) {
    position = { ...position, status: 'recovery_needed', error: errorMessage(err), updatedAt: input.nowSec() * 1000 }
    await input.recordPosition(position)
    throw new CollateralAdvanceFundingUncertain(position, err)
  }
  position = { ...position, status: 'cancelled', cancelTxid, updatedAt: input.nowSec() * 1000 }
  await input.recordPosition(position)
  try {
    await input.satora.forgetSwap(swapRecord.id)
    return { status: 'cancelled', cancelTxid, verified, position, swapForgotten: true }
  } catch (err) {
    position = {
      ...position,
      swapForgetPending: true,
      error: errorMessage(err),
      updatedAt: input.nowSec() * 1000,
    }
    await input.recordPosition(position)
    return { status: 'cancelled', cancelTxid, verified, position, swapForgotten: false }
  }
}

export type CollateralAdvanceChainState =
  | { state: 'filled'; fillTxid: string }
  | { state: 'settled'; fillTxid: string; settleTxid: string; settlePayoutSats?: string }
  | { state: 'intent_open' }
  | { state: 'intent_cancelled'; cancelTxid: string }
  | { state: 'unfunded' }

export type ReconcileCollateralAdvanceResult =
  | { status: 'filled'; position: CollateralAdvancePositionRecord }
  | { status: 'settled'; position: CollateralAdvancePositionRecord }
  | { status: 'closed'; position: CollateralAdvancePositionRecord }
  | { status: 'cancelled'; position: CollateralAdvancePositionRecord; swapForgotten: boolean }
  | { status: 'pending'; position: CollateralAdvancePositionRecord }

/**
 * Crash-recovery / resume path for any persisted {@link CollateralAdvancePositionRecord}
 * left in `'funding_attempted'`, `'cancelling'`, `'recovery_needed'`, or mature `'filled'`.
 *
 * Strictly enforces the cancel-before-forget ordering invariant: a linked Satora swap is
 * NEVER forgotten until either `OptionIntentV2` cancel has finalized or the deadline has
 * passed with zero funding observed.
 */
export const reconcileCollateralAdvance = async (input: {
  position: CollateralAdvancePositionRecord
  nowSec: number
  inspectChainState: (position: CollateralAdvancePositionRecord) => Promise<CollateralAdvanceChainState>
  cancelIntent: (position: CollateralAdvancePositionRecord) => Promise<string>
  recordPosition: (record: CollateralAdvancePositionRecord) => void | Promise<void>
  satora?: {
    markSwapFunded: (swapId: string, fillTxid: string) => void | Promise<void>
    forgetSwap: (swapId: string) => Promise<void>
  }
}): Promise<ReconcileCollateralAdvanceResult> => {
  let current = input.position
  if (current.status === 'settled') return { status: 'settled', position: current }
  if (current.status === 'closed') return { status: 'closed', position: current }

  const toSettledPosition = (
    record: CollateralAdvancePositionRecord,
    chain: Extract<CollateralAdvanceChainState, { state: 'settled' }>,
  ): CollateralAdvancePositionRecord => ({
    ...record,
    status: 'settled',
    fillTxid: record.fillTxid ?? chain.fillTxid,
    settleTxid: chain.settleTxid || record.settleTxid,
    ...(chain.settlePayoutSats !== undefined ? { settlePayoutSats: chain.settlePayoutSats } : {}),
    settledAt: record.settledAt ?? input.nowSec * 1000,
    swapForgetPending: false,
    error: undefined,
    updatedAt: input.nowSec * 1000,
  })

  if (current.status === 'filled') {
    if (input.nowSec < current.expiry) return { status: 'filled', position: current }
    const chain = await input.inspectChainState(current)
    if (chain.state === 'settled') {
      current = toSettledPosition(current, chain)
      await input.recordPosition(current)
      return { status: 'settled', position: current }
    }
    return { status: 'filled', position: current }
  }

  const tryForgetSwap = async (
    record: CollateralAdvancePositionRecord,
  ): Promise<{ position: CollateralAdvancePositionRecord; swapForgotten: boolean }> => {
    if (!record.swapId || !input.satora) return { position: record, swapForgotten: false }
    try {
      await input.satora.forgetSwap(record.swapId)
      const cleaned: CollateralAdvancePositionRecord = {
        ...record,
        swapForgetPending: false,
        error: undefined,
        updatedAt: input.nowSec * 1000,
      }
      if (record.swapForgetPending) await input.recordPosition(cleaned)
      return { position: cleaned, swapForgotten: true }
    } catch (err) {
      const retryRecord: CollateralAdvancePositionRecord = {
        ...record,
        swapForgetPending: true,
        error: errorMessage(err),
        updatedAt: input.nowSec * 1000,
      }
      await input.recordPosition(retryRecord)
      return { position: retryRecord, swapForgotten: false }
    }
  }

  if (current.status === 'cancelled') {
    // M-1: If no on-chain cancelTxid was ever observed (cancelled as unfunded after grace),
    // keep re-checking chain state within the 24h bounded window in case a delayed tx lands.
    const shouldRecheckUnfunded = !current.cancelTxid && input.nowSec < current.deadline + UNFUNDED_RECHECK_WINDOW_S
    if (!shouldRecheckUnfunded) {
      if (current.swapForgetPending) {
        const cleaned = await tryForgetSwap(current)
        return { status: 'cancelled', position: cleaned.position, swapForgotten: cleaned.swapForgotten }
      }
      return { status: 'cancelled', position: current, swapForgotten: false }
    }
  }

  const chain = await input.inspectChainState(current)
  if (chain.state === 'settled') {
    if (current.swapId && input.satora) {
      await input.satora.markSwapFunded(current.swapId, chain.fillTxid)
    }
    current = toSettledPosition(current, chain)
    await input.recordPosition(current)
    return { status: 'settled', position: current }
  }

  if (chain.state === 'filled') {
    if (current.swapId && input.satora) {
      await input.satora.markSwapFunded(current.swapId, chain.fillTxid)
    }
    current = {
      ...current,
      status: 'filled',
      fillTxid: chain.fillTxid,
      swapForgetPending: false,
      error: undefined,
      updatedAt: input.nowSec * 1000,
    }
    await input.recordPosition(current)
    return { status: 'filled', position: current }
  }

  if (chain.state === 'intent_cancelled') {
    current = {
      ...current,
      status: 'cancelled',
      cancelTxid: chain.cancelTxid,
      error: undefined,
      updatedAt: input.nowSec * 1000,
    }
    await input.recordPosition(current)
    const cleaned = await tryForgetSwap(current)
    return { status: 'cancelled', position: cleaned.position, swapForgotten: cleaned.swapForgotten }
  }

  if (chain.state === 'intent_open') {
    if (input.nowSec < current.deadline) {
      return { status: 'pending', position: current }
    }
    current = { ...current, status: 'cancelling', updatedAt: input.nowSec * 1000 }
    await input.recordPosition(current)
    const cancelTxid = await input.cancelIntent(current)
    current = {
      ...current,
      status: 'cancelled',
      cancelTxid,
      error: undefined,
      updatedAt: input.nowSec * 1000,
    }
    await input.recordPosition(current)
    const cleaned = await tryForgetSwap(current)
    return { status: 'cancelled', position: cleaned.position, swapForgotten: cleaned.swapForgotten }
  }

  // chain.state === 'unfunded':
  // M-1: Never finalize as unfunded when `fundingTxid` was recorded (wait for indexer to show fill/open/cancel).
  if (current.fundingTxid) {
    if (current.status !== 'recovery_needed') {
      current = { ...current, status: 'recovery_needed', updatedAt: input.nowSec * 1000 }
      await input.recordPosition(current)
    }
    return { status: 'pending', position: current }
  }

  // M-1: Require grace period past deadline before marking an ambiguous unfunded attempt cancelled.
  if (input.nowSec < current.deadline + UNFUNDED_RECONCILE_GRACE_S) {
    return { status: 'pending', position: current }
  }

  if (current.status === 'cancelled') {
    if (current.swapForgetPending) {
      const cleaned = await tryForgetSwap(current)
      return { status: 'cancelled', position: cleaned.position, swapForgotten: cleaned.swapForgotten }
    }
    return { status: 'cancelled', position: current, swapForgotten: false }
  }

  current = {
    ...current,
    status: 'cancelled',
    error: undefined,
    updatedAt: input.nowSec * 1000,
  }
  await input.recordPosition(current)
  const cleaned = await tryForgetSwap(current)
  return { status: 'cancelled', position: cleaned.position, swapForgotten: cleaned.swapForgotten }
}
