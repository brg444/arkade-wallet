import { fromRuntimeEnv, getEmulatorPubkeyOverrideForNetwork } from '../constants'
import type { SovereignNetwork } from './types'

export type { SovereignNetwork }

const cleanUrl = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim().replace(/\/+$/, '')
  return trimmed && /^https?:\/\//i.test(trimmed) ? trimmed : undefined
}

const cleanHex64 = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim().toLowerCase()
  return trimmed && /^[0-9a-f]{64}$/.test(trimmed) ? trimmed : undefined
}

const cleanCompressedPubkeyHex = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim().toLowerCase()
  return trimmed && /^0[23][0-9a-f]{64}$/.test(trimmed) ? trimmed : undefined
}

const cleanUrlList = (raw: string | undefined): string[] => {
  if (!raw) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const part of raw.split(',')) {
    const u = cleanUrl(part)
    if (u && !seen.has(u)) {
      seen.add(u)
      out.push(u)
    }
  }
  return out
}

const cleanAssetIdHex = (raw: string | undefined): string | undefined => {
  const trimmed = raw?.trim().toLowerCase()
  return trimmed && /^[0-9a-f]{68}$/.test(trimmed) ? trimmed : undefined
}

const cleanUsdDecimals = (raw: string | undefined): number => {
  const trimmed = raw?.trim()
  if (!trimmed || !/^\d+$/.test(trimmed)) return 2
  const n = Number(trimmed)
  return Number.isInteger(n) && n >= 2 && n <= 18 ? n : 2
}

export const normalizeSovereignNetwork = (network: string | undefined | null): SovereignNetwork | undefined => {
  const clean = (network ?? '').trim().toLowerCase()
  if (clean === 'bitcoin' || clean === 'mainnet') return 'bitcoin'
  if (clean === 'mutinynet') return 'mutinynet'
  if (clean === 'regtest') return 'regtest'
  if (clean === 'testnet') return 'testnet'
  if (clean === 'signet') return 'signet'
  return undefined
}

const DEFAULT_SOVEREIGN_EMULATOR_URL: Record<SovereignNetwork, string> = {
  bitcoin: 'https://emulator.arkade.computer',
  mutinynet: 'https://emulator.mutinynet.arkade.sh',
  regtest: 'http://127.0.0.1:7073',
  testnet: 'https://emulator.mutinynet.arkade.sh',
  signet: 'https://emulator.mutinynet.arkade.sh',
}

/**
 * Provably unspendable NUMS x-only secp256k1 pubkeys (`sha256("sovereign:testnet:unused-oracle-b:0")`
 * and `sha256("sovereign:testnet:unused-oracle-c:1")`) used on non-mainnet networks when backup
 * DIA relayers are not configured. Mainnet (`bitcoin`) MUST always pin real backup oracle keys.
 */
const TESTNET_UNUSED_ORACLE_B_PUBKEY = 'ac7af4600606284cdea4b5d4d47edc09dcfe99ef8ddf778548a17abb33cf21a9'
const TESTNET_UNUSED_ORACLE_C_PUBKEY = 'c64e76cee6211357e6da117fe514cd785ee5f7403723b281fedbd389aaa5dd29'

export const isTestnetUnusedOracleKey = (pubkeyHex: string | undefined): boolean => {
  const clean = pubkeyHex?.trim().toLowerCase()
  return clean === TESTNET_UNUSED_ORACLE_B_PUBKEY || clean === TESTNET_UNUSED_ORACLE_C_PUBKEY
}

const resolveEnvEmulatorPubkey = (): string | undefined =>
  (
    fromRuntimeEnv(import.meta.env.VITE_ADVANCE_EMULATOR_PUBKEY) ??
    fromRuntimeEnv(import.meta.env.VITE_SOVEREIGN_EMULATOR_PUBKEY)
  )
    ?.trim()
    .toLowerCase() || undefined

/**
 * Resolve the wallet's locally pinned compressed Arkade emulator pubkey for `network`.
 * Uses explicit `VITE_ADVANCE_EMULATOR_PUBKEY` (or legacy `VITE_SOVEREIGN_EMULATOR_PUBKEY`)
 * when set, otherwise the wallet's compiled-in per-network pin (`getEmulatorPubkeyOverrideForNetwork`).
 * Fails closed (`undefined`) if absent or malformed; NEVER trusts desk-reported emulator keys.
 */
export const resolvePinnedEmulatorPubkeyHex = (
  network: SovereignNetwork,
  emulatorPubkeyOverride?: string,
): string | undefined => {
  const explicit = emulatorPubkeyOverride ?? resolveEnvEmulatorPubkey()
  if (explicit !== undefined) return cleanCompressedPubkeyHex(explicit)
  return cleanCompressedPubkeyHex(getEmulatorPubkeyOverrideForNetwork(network))
}

export interface NclWalletConfig {
  /** Ordered list of competing Market Maker desk base URLs (e.g. from `VITE_NCL_DESK_URLS` or `VITE_ADVANCE_DESK_URL`). */
  deskUrls: string[]
  emulatorUrl?: string
  emulatorPubkey?: string
  /** Up to 3 oracle origins matching `[oracleA, oracleB, oracleC]` for permissionless 2-of-3 maturity redemption. */
  oracleUrls: [string | undefined, string | undefined, string | undefined]
  /** Pinned oracle pubkey triad (REQUIRED on mainnet; enforced whenever configured). */
  pinnedOracles?: [string, string, string]
  /** Pinned 2-of-2 L1 emergency recovery pubkeys `[backupPkA, backupPkB]` (REQUIRED on mainnet; enforced whenever configured). */
  pinnedBackups?: [string, string]
  /** Wallet-pinned native Arkade USD AssetId for Rail B payouts & USD early repayment (NEVER taken from desk). */
  pinnedUsdAssetId?: string
  /** Decimal precision of `pinnedUsdAssetId` (default 2 = USD cents, e.g. 6 = micro-USD). */
  pinnedUsdDecimals: number
}

/**
 * Resolve multi-MM NCL V1 configuration.
 * Uses `VITE_NCL_DESK_URLS` when explicitly set, otherwise falls back to `VITE_ADVANCE_DESK_URL`
 * / `VITE_SOVEREIGN_DESK_URL` so existing Railway deployments keep discovering active NCL series.
 */
export const nclConfig = (network?: SovereignNetwork): NclWalletConfig => {
  const dedicatedDeskUrl = cleanUrl(fromRuntimeEnv(import.meta.env.VITE_ADVANCE_DESK_URL))
  const useLegacyFallback = !dedicatedDeskUrl
  const deskApiUrl = dedicatedDeskUrl ?? cleanUrl(fromRuntimeEnv(import.meta.env.VITE_SOVEREIGN_DESK_URL))
  const emulatorUrl =
    cleanUrl(fromRuntimeEnv(import.meta.env.VITE_ADVANCE_EMULATOR_URL)) ??
    cleanUrl(fromRuntimeEnv(import.meta.env.VITE_SOVEREIGN_EMULATOR_URL)) ??
    (network ? DEFAULT_SOVEREIGN_EMULATOR_URL[network] : undefined)
  const oraclePubkey =
    cleanHex64(fromRuntimeEnv(import.meta.env.VITE_ADVANCE_ORACLE_PUBKEY)) ??
    (useLegacyFallback ? cleanHex64(fromRuntimeEnv(import.meta.env.VITE_SOVEREIGN_ORACLE_PUBKEY)) : undefined)
  const oracleBPubkey =
    cleanHex64(fromRuntimeEnv(import.meta.env.VITE_ADVANCE_ORACLE_B_PUBKEY)) ??
    (useLegacyFallback ? cleanHex64(fromRuntimeEnv(import.meta.env.VITE_SOVEREIGN_ORACLE_B_PUBKEY)) : undefined)
  const oracleCPubkey =
    cleanHex64(fromRuntimeEnv(import.meta.env.VITE_ADVANCE_ORACLE_C_PUBKEY)) ??
    (useLegacyFallback ? cleanHex64(fromRuntimeEnv(import.meta.env.VITE_SOVEREIGN_ORACLE_C_PUBKEY)) : undefined)
  const legacyBackupPubkey =
    cleanHex64(fromRuntimeEnv(import.meta.env.VITE_ADVANCE_BACKUP_PUBKEY)) ??
    (useLegacyFallback ? cleanHex64(fromRuntimeEnv(import.meta.env.VITE_SOVEREIGN_BACKUP_PUBKEY)) : undefined)
  const explicitEmulatorPubkey = resolveEnvEmulatorPubkey()

  const explicitDesks = cleanUrlList(fromRuntimeEnv(import.meta.env.VITE_NCL_DESK_URLS))
  const deskUrls = explicitDesks.length > 0 ? explicitDesks : deskApiUrl ? [deskApiUrl] : []
  const explicitOracles = cleanUrlList(fromRuntimeEnv(import.meta.env.VITE_NCL_ORACLE_URLS))
  const fallbackPrimaryOracle = deskApiUrl ? `${deskApiUrl}/api/v1/oracle` : undefined
  const oracleUrls: [string | undefined, string | undefined, string | undefined] = [
    explicitOracles[0] ?? fallbackPrimaryOracle,
    explicitOracles[1],
    explicitOracles[2],
  ]
  const pinnedOracles: [string, string, string] | undefined =
    oraclePubkey &&
    oracleBPubkey &&
    oracleCPubkey &&
    !isTestnetUnusedOracleKey(oracleBPubkey) &&
    !isTestnetUnusedOracleKey(oracleCPubkey)
      ? [oraclePubkey, oracleBPubkey, oracleCPubkey]
      : undefined
  const backupA = cleanHex64(fromRuntimeEnv(import.meta.env.VITE_NCL_BACKUP_A_PUBKEY)) ?? legacyBackupPubkey
  const backupB = cleanHex64(fromRuntimeEnv(import.meta.env.VITE_NCL_BACKUP_B_PUBKEY))
  const pinnedBackups: [string, string] | undefined =
    backupA && backupB && backupA !== backupB ? [backupA, backupB] : undefined
  const pinnedUsdAssetId = cleanAssetIdHex(fromRuntimeEnv(import.meta.env.VITE_NCL_USD_ASSET_ID))
  const pinnedUsdDecimals = cleanUsdDecimals(fromRuntimeEnv(import.meta.env.VITE_NCL_USD_DECIMALS))
  return {
    deskUrls,
    emulatorUrl,
    emulatorPubkey: network ? resolvePinnedEmulatorPubkeyHex(network, explicitEmulatorPubkey) : explicitEmulatorPubkey,
    oracleUrls,
    pinnedOracles,
    pinnedBackups,
    pinnedUsdAssetId,
    pinnedUsdDecimals,
  }
}

/**
 * True when standardized NCL V1 borrowing is configured for `network`.
 * On Bitcoin mainnet (`bitcoin`), fails closed unless all five verification keys
 * (3 non-NUMS oracles + 2 distinct 30-day emergency backup keys) are pinned.
 */
export const nclAvailable = (network?: SovereignNetwork, cfg?: NclWalletConfig): boolean => {
  if (!network && !cfg) return false
  const resolved = cfg ?? nclConfig(network)
  if (resolved.deskUrls.length === 0 || !resolved.emulatorUrl || !resolved.emulatorPubkey) return false
  if (network === 'bitcoin') {
    return Boolean(resolved.pinnedOracles && resolved.pinnedBackups)
  }
  return true
}
