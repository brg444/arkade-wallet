/**
 * Pure Borrow dollars (NCL V1) domain types, discriminated-union state machine,
 * and integer loan-term helpers.
 *
 * Intentionally imports ZERO heavy runtime modules (`@arkade-os/sdk`,
 * `@arkade-os/derivatives-pricing`, or `.ark` artifacts) so boot-path providers,
 * storage, and Home/Activity views never pull Borrow contract code into the initial bundle.
 */

export type SovereignNetwork = 'bitcoin' | 'mutinynet' | 'regtest' | 'testnet' | 'signet'

export const NCL_V1_PROGRAM_VERSION = 'ncl_v1' as const
export const NATIVE_SERIES_PROGRAM_VERSION = 'series_native_v1' as const
export type NclProgramVersion = typeof NCL_V1_PROGRAM_VERSION | typeof NATIVE_SERIES_PROGRAM_VERSION

export type NclPayoutRail = 'btc' | 'usd'
export type NclExitMode = 'cashless' | 'usd_repay'

export type NclPositionStatus =
  | 'funding_attempted'
  | 'open'
  | 'exiting'
  | 'exited'
  | 'redeemed'
  | 'cancelled'
  | 'recovery_needed'

export interface NclExitIntentFields {
  exitQuoteId: string
  exitIntentAddress: string
  exitIntentPkScriptHex: string
  exitDeadline: number
  exitMode: NclExitMode
  exitMinBtcOutSats: string
}

export interface NclPositionBase {
  /** Primary key (`quoteId` of the opening quote, or `discovered:<seriesId>` for seed-recovered tokens). */
  id: string
  /** Explicit program version (`ncl_v1` or `series_native_v1`) so native series slot cleanly into the state machine later. */
  programVersion: NclProgramVersion
  /** Network scope (`bitcoin`, `mutinynet`, `regtest`, etc.). */
  network: SovereignNetwork
  /** Wallet scope: lowercase 32-byte x-only pubkey hex of the owning wallet. */
  walletPubkey: string
  seriesId: string
  symbol: string
  deskUrl: string
  mmId: string
  payoutRail: NclPayoutRail
  strike1Cents: string
  strike2Cents: string
  expiry: number
  longAssetId: string
  shortAssetId: string
  controlAssetId: string
  vaultAddress: string
  mintAddress: string
  genesisTxid: string
  placeholderBurnTxid: string
  bindTxids: string[]
  genesisVaultPkScriptHex: string
  oracles: [string, string, string]
  backupPkA: string
  backupPkB: string
  emergencyDelay: number
  loanAmountCents: string
  btcNotionalSats: string
  payoutAmount: string
  payoutAssetId: string | null
  payoutPkScriptHex: string
  userPkHex: string
  userPayoutKeyHex: string
  intentAddress: string
  intentPkScriptHex: string
  deadline: number
  exitDelay: number
  /** Linked Satora Arbitrum USDC swap ID when Rail A BTC fills atomically into a Satora VHTLC. */
  swapId?: string
  /** Expected net USDC target amount in 6-decimal base units for a Satora-bridged loan. */
  satoraTargetUsdc?: string
  fundingTxid?: string
  fillTxid?: string
  /** Last cancel refund txid (either open cancel or a prior restored exit cancel). */
  cancelTxid?: string
  /** True when the loan record was reconstructed from spendable wallet Long tokens without localStorage history. */
  discovered?: boolean
  createdAt: number
  updatedAt: number
}

export type NclFundingAttemptedPosition = NclPositionBase & {
  status: 'funding_attempted'
  error?: string
}

export type NclOpenPosition = NclPositionBase & {
  status: 'open'
  error?: undefined
}

export type NclExitingPosition = NclPositionBase &
  NclExitIntentFields & {
    status: 'exiting'
    error?: string
  }

export type NclRecoveryOpenPosition = NclPositionBase & {
  status: 'recovery_needed'
  recoveryKind: 'open'
  error?: string
}

export type NclRecoveryExitPosition = NclPositionBase &
  NclExitIntentFields & {
    status: 'recovery_needed'
    recoveryKind: 'exit'
    error?: string
  }

export type NclExitedPosition = NclPositionBase & {
  status: 'exited'
  exitTxid: string
  exitMode: NclExitMode
  exitMinBtcOutSats: string
  exitQuoteId?: string
  exitIntentAddress?: string
  exitIntentPkScriptHex?: string
  exitDeadline?: number
  error?: undefined
}

export type NclRedeemedPosition = NclPositionBase & {
  status: 'redeemed'
  /** Empty string when BTC closed at or below Strike 1 and 0 sats came back. */
  redeemTxid: string
  redeemPayoutSats: string
  /** The 2-of-3 quorum closing price the redemption settled at (cents per Bitcoin). */
  redeemSettlementCents?: string
  error?: undefined
}

export type NclCancelledPosition = NclPositionBase & {
  status: 'cancelled'
  error?: string
}

export type NclPositionRecord =
  | NclFundingAttemptedPosition
  | NclOpenPosition
  | NclExitingPosition
  | NclRecoveryOpenPosition
  | NclRecoveryExitPosition
  | NclExitedPosition
  | NclRedeemedPosition
  | NclCancelledPosition

export interface NclPositionScope {
  network?: SovereignNetwork
  walletPubkey?: string
}

const SATS = BigInt(100_000_000)

export const nclRepaymentCents = (btcNotionalSats: bigint, strike1: bigint): bigint =>
  (strike1 * btcNotionalSats) / SATS

export const nclCapCents = (btcNotionalSats: bigint, strike2: bigint): bigint | null =>
  strike2 > BigInt(0) ? (strike2 * btcNotionalSats) / SATS : null

export const isNclTerminalStatus = (status: NclPositionStatus): boolean => {
  switch (status) {
    case 'exited':
    case 'redeemed':
    case 'cancelled':
      return true
    case 'funding_attempted':
    case 'open':
    case 'exiting':
    case 'recovery_needed':
      return false
  }
}

export const needsNclReconcile = (pos: NclPositionRecord): boolean => {
  switch (pos.status) {
    case 'funding_attempted':
    case 'exiting':
    case 'recovery_needed':
      return true
    case 'open':
    case 'exited':
    case 'redeemed':
    case 'cancelled':
      return false
  }
}

/** Normalize a 32-byte x-only or 33-byte compressed secp256k1 pubkey hex to lowercase 64-hex x-only. */
export const normalizeBorrowPubkey = (pubkey: string | undefined | null): string => {
  const clean = (pubkey ?? '').trim().toLowerCase()
  if (/^0[23][0-9a-f]{64}$/.test(clean)) return clean.slice(2)
  if (/^[0-9a-f]{64}$/.test(clean)) return clean
  return ''
}

export const matchesNclScope = (pos: NclPositionRecord, scope?: NclPositionScope): boolean => {
  if (!scope) return true
  if (scope.network && pos.network !== scope.network) return false
  if (scope.walletPubkey !== undefined) {
    const target = normalizeBorrowPubkey(scope.walletPubkey)
    if (!target) return false
    const owner = normalizeBorrowPubkey(pos.walletPubkey || pos.userPkHex)
    if (!owner || owner !== target) return false
  }
  return true
}

/** Extract the shared base fields of a position, stripping any transient exit/recovery/terminal fields. */
export const toNclPositionBase = (pos: NclPositionRecord): NclPositionBase => ({
  id: pos.id,
  programVersion: pos.programVersion,
  network: pos.network,
  walletPubkey: normalizeBorrowPubkey(pos.walletPubkey || pos.userPkHex),
  seriesId: pos.seriesId,
  symbol: pos.symbol,
  deskUrl: pos.deskUrl,
  mmId: pos.mmId,
  payoutRail: pos.payoutRail,
  strike1Cents: pos.strike1Cents,
  strike2Cents: pos.strike2Cents,
  expiry: pos.expiry,
  longAssetId: pos.longAssetId,
  shortAssetId: pos.shortAssetId,
  controlAssetId: pos.controlAssetId,
  vaultAddress: pos.vaultAddress,
  mintAddress: pos.mintAddress,
  genesisTxid: pos.genesisTxid,
  placeholderBurnTxid: pos.placeholderBurnTxid,
  bindTxids: pos.bindTxids,
  genesisVaultPkScriptHex: pos.genesisVaultPkScriptHex,
  oracles: pos.oracles,
  backupPkA: pos.backupPkA,
  backupPkB: pos.backupPkB,
  emergencyDelay: pos.emergencyDelay,
  loanAmountCents: pos.loanAmountCents,
  btcNotionalSats: pos.btcNotionalSats,
  payoutAmount: pos.payoutAmount,
  payoutAssetId: pos.payoutAssetId,
  payoutPkScriptHex: pos.payoutPkScriptHex,
  userPkHex: pos.userPkHex,
  userPayoutKeyHex: pos.userPayoutKeyHex,
  intentAddress: pos.intentAddress,
  intentPkScriptHex: pos.intentPkScriptHex,
  deadline: pos.deadline,
  exitDelay: pos.exitDelay,
  ...(pos.swapId ? { swapId: pos.swapId } : {}),
  ...(pos.satoraTargetUsdc ? { satoraTargetUsdc: pos.satoraTargetUsdc } : {}),
  ...(pos.fundingTxid ? { fundingTxid: pos.fundingTxid } : {}),
  ...(pos.fillTxid ? { fillTxid: pos.fillTxid } : {}),
  ...(pos.cancelTxid ? { cancelTxid: pos.cancelTxid } : {}),
  ...(pos.discovered ? { discovered: pos.discovered } : {}),
  createdAt: pos.createdAt,
  updatedAt: pos.updatedAt,
})
