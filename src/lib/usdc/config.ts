import { fromRuntimeEnv, getEmulatorPubkeyOverrideForNetwork, isMainnet } from '../constants'

/**
 * Native Circle USDC on Arbitrum One: the only stablecoin rail this wallet
 * holds outside Arkade. Satora moves value between it and Arkade, and ZeroDev
 * carries plain USDC sends, so the account never needs ETH for gas.
 */
export const ARBITRUM_CHAIN_ID = 42161
export const USDC_ARBITRUM_ADDRESS = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831'
export const USDC_DECIMALS = 6

/**
 * The portfolio row id of the USD account. People see one USD balance; that it
 * is native USDC on Arbitrum is an implementation detail the UI keeps out of
 * sight, so a later chain can sit behind the same account.
 */
export const USD_ACCOUNT_ID = 'usd'

/** Kernel V3.3, the EIP-7702 delegate used for sends and supported by Satora. */
export const KERNEL_V3_3_DELEGATE = '0xd6CEDDe84be40893d153Be9d467CD6aD37875b28'

/** Permissionless Circle Paymaster v0.7 on Arbitrum One (gas paid in USDC via EIP-2612 permit). */
export const CIRCLE_PAYMASTER_V07 = '0x6C973eBe80dCD8660841D4356bf15c32460271C9'

/** Upper bound on what one send permits the paymaster to pull for gas. */
export const PAYMASTER_ALLOWANCE = BigInt(1_000_000) // 1 USDC

export interface SatoraArbitrumDeployment {
  readonly htlcAddress: `0x${string}`
  readonly coordinatorAddress: `0x${string}`
  readonly htlcVersion: number
}

/**
 * Compiled-in allowlist of verified Satora Arbitrum One contracts
 * (deterministic CREATE2 deployments from satoraHQ/lendaswap-contracts).
 * Epoch 2 (HTLCErc20 v7 / HTLCCoordinator v5) is current; Epoch 1 (v6 / v4)
 * remains allowlisted so in-flight swaps created under it still verify.
 */
export const SATORA_ARBITRUM_DEPLOYMENTS: readonly SatoraArbitrumDeployment[] = [
  {
    htlcAddress: '0x6C38bF44A327bf36BfbeFcedc514c0FB3Fec6748',
    coordinatorAddress: '0xb79118233552d4b7eD5c8D2d1E2BbA7e8eecb71f',
    htlcVersion: 7,
  },
  {
    htlcAddress: '0xf12A26a6CEfc1F5a0772fAf09F94c5e5662a3948',
    coordinatorAddress: '0xdb76F29f1d04D1202f56a34549869b070DFcBfF0',
    htlcVersion: 6,
  },
] as const

/** Arbitrum One BTC-pegged lock tokens accepted on Satora HTLCErc20 (tBTC current, WBTC legacy). */
export const SATORA_ARBITRUM_LOCK_TOKENS: readonly `0x${string}`[] = [
  '0x6c84a8f1c29108F47a79964b5Fe888D4f4D0dE40', // tBTC
  '0x2f2a2543B76A4166549F7aaB2e75Bef0aefC5B0f', // WBTC
] as const

/**
 * Compiled-in allowlist of Arbitrum One DEX routers that Satora's coordinator
 * may approve and call when swapping USDC into the HTLC lock token during
 * gasless Permit2 funding (`evm_to_arkade`). Any other target is rejected
 * before signing Permit2.
 */
export const SATORA_ARBITRUM_CALL_TARGETS: readonly `0x${string}`[] = [
  '0x111111125421cA6dc452d289314280a0f8842A65', // 1inch Aggregation Router v6
  '0x1111111254EEB25477B68fb85Ed929f73A960582', // 1inch Aggregation Router v5
  '0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE', // LI.FI Diamond
  '0xa51afAFe0263b40EdaEf0Df8781eA9aa03E381a3', // Uniswap Universal Router
  '0x5E325eDA8064b456f4781070C0738d849c824258', // Uniswap Universal Router (v1.2)
  '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45', // Uniswap SwapRouter02
  '0xE592427A0AEce92De3Edee1F18E0157C05861564', // Uniswap V3 SwapRouter
  '0x2191718CD32d02B8E60BAdFFeA33E4B5DD9A0A0D', // Curve Router NG
  '0x6A000F20005980200259B80c5102003040001068', // ParaSwap / Velora Augustus v6.2
  '0xdef171fe48cf0115b1d80b88dc8eab59176fee57', // ParaSwap Augustus v5
  '0x0D05a7D3448512B78fa8A9e46c4872C88C4a0D05', // Odos Router V3
  '0xa669e7A0d4b3e4Fa48af2dE86BD4CD7126Be4e13', // Odos Router V2
  '0x6131B5fae19EA4f9D964eAc0408E4408b66337b5', // KyberSwap MetaAggregationRouterV2
  '0x6352a56caadC4F1E25CD6c75970Fa768A3304e64', // OpenOcean Exchange V2
  '0xDef1C0ded9bec7F1a1670819833240f027b25EfF', // 0x Exchange Proxy
] as const

export const SATORA_DEFAULT_API_URL = 'https://api.satora.io'

/** Sponsored Arbitrum AA config matching `@lendasat/lendaswap-sdk-pure` defaults. */
export const SATORA_DEFAULT_AA_CONFIG = {
  bundlerUrl: 'https://arb-mainnet.g.alchemy.com/v2/ZaG_75AoAHzPqzmys5jpD',
  paymasterPolicyId: '878b1c90-5b53-4c9c-8892-6d7659dd2e72',
} as const

const DEFAULT_ARBITRUM_RPC_URL = 'https://arb1.arbitrum.io/rpc'
const DEFAULT_ARBITRUM_BUNDLER_URL = 'https://public.pimlico.io/v2/42161/rpc'
const DEFAULT_EXPLORER_URL = 'https://arbiscan.io'

export interface UsdcConfig {
  rpcUrl: string
  /** ERC-4337 bundler RPC for Arbitrum One sends (defaults to Pimlico's public Arbitrum bundler). */
  bundlerUrl: string
  /** Optional ZeroDev v3 project RPC (also used as bundler fallback if `VITE_ARBITRUM_BUNDLER_URL` is unset). */
  zerodevRpcUrl?: string
  satoraApiUrl?: string
  /** Optional Blockscout v2 compatible indexer; when unset, transfers read from the RPC. */
  historyUrl?: string
  historyApiKey?: string
  explorerUrl: string
}

export const usdcConfig = (): UsdcConfig => {
  const projectId = fromRuntimeEnv(import.meta.env.VITE_ZERODEV_PROJECT_ID)
  const zerodevRpcUrl = projectId ? `https://rpc.zerodev.app/api/v3/${projectId}/chain/${ARBITRUM_CHAIN_ID}` : undefined
  return {
    rpcUrl: fromRuntimeEnv(import.meta.env.VITE_ARBITRUM_RPC_URL) ?? DEFAULT_ARBITRUM_RPC_URL,
    bundlerUrl:
      fromRuntimeEnv(import.meta.env.VITE_ARBITRUM_BUNDLER_URL) ?? zerodevRpcUrl ?? DEFAULT_ARBITRUM_BUNDLER_URL,
    zerodevRpcUrl,
    satoraApiUrl: fromRuntimeEnv(import.meta.env.VITE_SATORA_API_URL),
    historyUrl: fromRuntimeEnv(import.meta.env.VITE_USDC_HISTORY_URL),
    historyApiKey: fromRuntimeEnv(import.meta.env.VITE_USDC_HISTORY_API_KEY),
    explorerUrl: DEFAULT_EXPLORER_URL,
  }
}

/**
 * The account only exists on mainnet (Satora runs no Arkade signet corridor
 * and Arbitrum USDC is real money), only behind the deployment flag, and only
 * for wallets with a mnemonic: an nsec-only wallet has no BIP-32 root to
 * derive the Arbitrum key from.
 */
export const usdcAvailable = (network: string | undefined, walletHasMnemonic: boolean): boolean =>
  fromRuntimeEnv(import.meta.env.VITE_USDC_ENABLED) === 'true' && !!network && isMainnet(network) && walletHasMnemonic

export const explorerTxUrl = (hash: string): string => `${usdcConfig().explorerUrl}/tx/${hash}`

export interface CollateralAdvanceConfig {
  deskApiUrl?: string
  emulatorUrl?: string
  executorUrl?: string
  deskPubkey?: string
  oraclePubkey?: string
  oracleBPubkey?: string
  oracleCPubkey?: string
  backupPubkey?: string
  emulatorPubkey?: string
  /** Optional minimum USD advance floor override (e.g. for capped mainnet smoke tests). */
  minAdvanceUsd?: number
}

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

export type SovereignNetwork = 'bitcoin' | 'mutinynet' | 'regtest' | 'testnet' | 'signet'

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

const DEFAULT_SOVEREIGN_EXECUTOR_URL: Record<SovereignNetwork, string> = {
  bitcoin: 'https://executor.arkade.sh',
  mutinynet: 'https://executor.mutinynet.arkade.sh',
  regtest: 'http://127.0.0.1:7080',
  testnet: 'https://executor.mutinynet.arkade.sh',
  signet: 'https://executor.mutinynet.arkade.sh',
}

const firstDeskPubkeyFromList = (raw: string | undefined): string | undefined => {
  if (!raw) return undefined
  for (const part of raw.split(',')) {
    const entry = part.trim()
    if (!entry) continue
    const sep = entry.indexOf(':')
    const candidate = cleanHex64(sep > 0 ? entry.slice(sep + 1) : entry)
    if (candidate) return candidate
  }
  return undefined
}

/**
 * Provably unspendable NUMS x-only secp256k1 pubkeys (`sha256("sovereign:testnet:unused-oracle-b:0")`
 * and `sha256("sovereign:testnet:unused-oracle-c:1")`) used on non-mainnet networks when backup
 * DIA relayers are not configured. Mainnet (`bitcoin`) MUST always pin real backup oracle keys.
 */
export const TESTNET_UNUSED_ORACLE_B_PUBKEY = 'ac7af4600606284cdea4b5d4d47edc09dcfe99ef8ddf778548a17abb33cf21a9'
export const TESTNET_UNUSED_ORACLE_C_PUBKEY = 'c64e76cee6211357e6da117fe514cd785ee5f7403723b281fedbd389aaa5dd29'

export const isTestnetUnusedOracleKey = (pubkeyHex: string | undefined): boolean => {
  const clean = pubkeyHex?.trim().toLowerCase()
  return clean === TESTNET_UNUSED_ORACLE_B_PUBKEY || clean === TESTNET_UNUSED_ORACLE_C_PUBKEY
}

const cleanMinAdvanceUsd = (value: string | undefined): number | undefined => {
  const trimmed = value?.trim()
  if (!trimmed || !/^\d+$/.test(trimmed)) return undefined
  const parsed = Number(trimmed)
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= 5_000 ? parsed : undefined
}

export const collateralAdvanceConfig = (network?: SovereignNetwork): CollateralAdvanceConfig => {
  const dedicatedDeskUrl = cleanUrl(fromRuntimeEnv(import.meta.env.VITE_ADVANCE_DESK_URL))
  const useLegacyFallback = !dedicatedDeskUrl
  const envExecutor = (
    fromRuntimeEnv(import.meta.env.VITE_ADVANCE_EXECUTOR_URL) ??
    fromRuntimeEnv(import.meta.env.VITE_SOVEREIGN_EXECUTOR_URL)
  )?.trim()
  const isNonMainnet = Boolean(network && network !== 'bitcoin')
  return {
    deskApiUrl: dedicatedDeskUrl ?? cleanUrl(fromRuntimeEnv(import.meta.env.VITE_SOVEREIGN_DESK_URL)),
    emulatorUrl:
      cleanUrl(fromRuntimeEnv(import.meta.env.VITE_ADVANCE_EMULATOR_URL)) ??
      cleanUrl(fromRuntimeEnv(import.meta.env.VITE_SOVEREIGN_EMULATOR_URL)) ??
      (network ? DEFAULT_SOVEREIGN_EMULATOR_URL[network] : undefined),
    executorUrl:
      envExecutor === 'none'
        ? undefined
        : (cleanUrl(envExecutor) ?? (network ? DEFAULT_SOVEREIGN_EXECUTOR_URL[network] : undefined)),
    deskPubkey:
      cleanHex64(fromRuntimeEnv(import.meta.env.VITE_ADVANCE_DESK_PUBKEY)) ??
      (useLegacyFallback
        ? (cleanHex64(fromRuntimeEnv(import.meta.env.VITE_SOVEREIGN_DESK_PUBKEY)) ??
          firstDeskPubkeyFromList(fromRuntimeEnv(import.meta.env.VITE_SOVEREIGN_DESKS)))
        : undefined),
    oraclePubkey:
      cleanHex64(fromRuntimeEnv(import.meta.env.VITE_ADVANCE_ORACLE_PUBKEY)) ??
      (useLegacyFallback ? cleanHex64(fromRuntimeEnv(import.meta.env.VITE_SOVEREIGN_ORACLE_PUBKEY)) : undefined),
    oracleBPubkey:
      cleanHex64(fromRuntimeEnv(import.meta.env.VITE_ADVANCE_ORACLE_B_PUBKEY)) ??
      (useLegacyFallback ? cleanHex64(fromRuntimeEnv(import.meta.env.VITE_SOVEREIGN_ORACLE_B_PUBKEY)) : undefined) ??
      (isNonMainnet ? TESTNET_UNUSED_ORACLE_B_PUBKEY : undefined),
    oracleCPubkey:
      cleanHex64(fromRuntimeEnv(import.meta.env.VITE_ADVANCE_ORACLE_C_PUBKEY)) ??
      (useLegacyFallback ? cleanHex64(fromRuntimeEnv(import.meta.env.VITE_SOVEREIGN_ORACLE_C_PUBKEY)) : undefined) ??
      (isNonMainnet ? TESTNET_UNUSED_ORACLE_C_PUBKEY : undefined),
    backupPubkey:
      cleanHex64(fromRuntimeEnv(import.meta.env.VITE_ADVANCE_BACKUP_PUBKEY)) ??
      (useLegacyFallback ? cleanHex64(fromRuntimeEnv(import.meta.env.VITE_SOVEREIGN_BACKUP_PUBKEY)) : undefined),
    emulatorPubkey:
      (
        fromRuntimeEnv(import.meta.env.VITE_ADVANCE_EMULATOR_PUBKEY) ??
        fromRuntimeEnv(import.meta.env.VITE_SOVEREIGN_EMULATOR_PUBKEY)
      )
        ?.trim()
        .toLowerCase() || undefined,
    minAdvanceUsd: cleanMinAdvanceUsd(fromRuntimeEnv(import.meta.env.VITE_ADVANCE_MIN_USD)),
  }
}

/**
 * Resolve the wallet's locally pinned compressed Arkade emulator pubkey for `network`.
 * Uses explicit `VITE_ADVANCE_EMULATOR_PUBKEY` (or legacy `VITE_SOVEREIGN_EMULATOR_PUBKEY`)
 * when set, otherwise the wallet's compiled-in per-network pin (`getEmulatorPubkeyOverrideForNetwork`).
 * Fails closed (`undefined`) if absent or malformed; NEVER trusts desk-reported emulator keys.
 */
export const resolvePinnedEmulatorPubkeyHex = (
  network: SovereignNetwork,
  cfg: CollateralAdvanceConfig = collateralAdvanceConfig(network),
): string | undefined => {
  if (cfg.emulatorPubkey !== undefined) {
    return cleanCompressedPubkeyHex(cfg.emulatorPubkey)
  }
  return cleanCompressedPubkeyHex(getEmulatorPubkeyOverrideForNetwork(network))
}

/**
 * True when Sovereign desk + emulator endpoints and all pinned V4 verification keys
 * (desk, primary oracle, independent backup relayers B/C, backup key, and network emulator pin)
 * are configured.
 */
export const collateralAdvanceAvailable = (cfg?: CollateralAdvanceConfig, network?: SovereignNetwork): boolean => {
  if (network === undefined && !cfg) return false
  const resolved = cfg ?? collateralAdvanceConfig(network)
  if (
    network === 'bitcoin' &&
    (isTestnetUnusedOracleKey(resolved.oracleBPubkey) || isTestnetUnusedOracleKey(resolved.oracleCPubkey))
  ) {
    return false
  }
  return Boolean(
    resolved.deskApiUrl &&
      resolved.emulatorUrl &&
      resolved.deskPubkey &&
      resolved.oraclePubkey &&
      resolved.oracleBPubkey &&
      resolved.oracleCPubkey &&
      resolved.backupPubkey &&
      (network === undefined || resolvePinnedEmulatorPubkeyHex(network, resolved)),
  )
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

/**
 * Resolve multi-MM NCL V1 configuration.
 * Uses `VITE_NCL_DESK_URLS` when explicitly set, otherwise falls back to the configured advance desk URL
 * so any deployment running the updated lending desk automatically discovers active NCL series.
 */
export const nclConfig = (network?: SovereignNetwork): NclWalletConfig => {
  const base = collateralAdvanceConfig(network)
  const explicitDesks = cleanUrlList(fromRuntimeEnv(import.meta.env.VITE_NCL_DESK_URLS))
  const deskUrls = explicitDesks.length > 0 ? explicitDesks : base.deskApiUrl ? [base.deskApiUrl] : []
  const explicitOracles = cleanUrlList(fromRuntimeEnv(import.meta.env.VITE_NCL_ORACLE_URLS))
  const fallbackPrimaryOracle = base.deskApiUrl ? `${base.deskApiUrl}/api/v1/oracle` : undefined
  const oracleUrls: [string | undefined, string | undefined, string | undefined] = [
    explicitOracles[0] ?? fallbackPrimaryOracle,
    explicitOracles[1],
    explicitOracles[2],
  ]
  const pinnedOracles: [string, string, string] | undefined =
    base.oraclePubkey &&
    base.oracleBPubkey &&
    base.oracleCPubkey &&
    !isTestnetUnusedOracleKey(base.oracleBPubkey) &&
    !isTestnetUnusedOracleKey(base.oracleCPubkey)
      ? [base.oraclePubkey, base.oracleBPubkey, base.oracleCPubkey]
      : undefined
  const backupA = cleanHex64(fromRuntimeEnv(import.meta.env.VITE_NCL_BACKUP_A_PUBKEY)) ?? base.backupPubkey
  const backupB = cleanHex64(fromRuntimeEnv(import.meta.env.VITE_NCL_BACKUP_B_PUBKEY))
  const pinnedBackups: [string, string] | undefined =
    backupA && backupB && backupA !== backupB ? [backupA, backupB] : undefined
  const pinnedUsdAssetId = cleanAssetIdHex(fromRuntimeEnv(import.meta.env.VITE_NCL_USD_ASSET_ID))
  const pinnedUsdDecimals = cleanUsdDecimals(fromRuntimeEnv(import.meta.env.VITE_NCL_USD_DECIMALS))
  return {
    deskUrls,
    emulatorUrl: base.emulatorUrl,
    emulatorPubkey: network ? resolvePinnedEmulatorPubkeyHex(network, base) : base.emulatorPubkey,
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
