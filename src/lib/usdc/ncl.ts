/**
 * Zero-trust client library for Tokenized Fungible Non-Callable BTC-Backed Loans (NCL V1):
 * - Local Taproot binding & verification for NclVaultV1, NclMintV1, NclOpenIntentV1, NclExitIntentV1
 * - Client-side C1 genesis audit (placeholder burn + bind lineage + live controlAsset holder check)
 * - Multi-MM competitive quote ranking (exact request scoping)
 * - Pinned DIA Lasernet EIP-712 + 2-of-3 BIP-340 Schnorr oracle quorum verification
 * - Pure payoff & loan-term math matching contracts/ncl_payoffs.ark
 */
import { seriesLongPayoff, seriesShortPayoff } from '@arkade-os/derivatives-pricing'
import { arkade, ArkAddress, asset, DefaultVtxo, Extension, networks, Transaction } from '@arkade-os/sdk'
import { schnorr, secp256k1 } from '@noble/curves/secp256k1.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { keccak_256 } from '@noble/hashes/sha3.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import nclExitIntentV1ArtifactJson from './artifacts/ncl_exit_intent_v1.artifact.json'
import nclGenesisVaultV1ArtifactJson from './artifacts/ncl_genesis_vault_v1.artifact.json'
import nclMintV1ArtifactJson from './artifacts/ncl_mint_v1.artifact.json'
import nclOpenIntentV1ArtifactJson from './artifacts/ncl_open_intent_v1.artifact.json'
import nclVaultV1ArtifactJson from './artifacts/ncl_vault_v1.artifact.json'
import { isTestnetUnusedOracleKey, type SovereignNetwork } from './config'

const { AssetId, AssetRefType } = asset

export const NCL_V1_PROGRAM_VERSION = 'ncl_v1' as const
export const NATIVE_SERIES_PROGRAM_VERSION = 'series_native_v1' as const
export type NclProgramVersion = typeof NCL_V1_PROGRAM_VERSION | typeof NATIVE_SERIES_PROGRAM_VERSION

export const NCL_DUST_SATS = BigInt(330)
export const NCL_MIN_MINT_SATS = BigInt(10_000)
export const NCL_CARRIER_SATS = BigInt(330)
export const NCL_PRICE_MAX = BigInt(1_000_000_000)
export const NCL_Q_MAX = BigInt(1_000_000_000)
export const NCL_EXPIRY_GRID_S = 300
export const NCL_FIX_EXPIRY_LAG_S = 60
export const NCL_MAX_INTENT_DEADLINE_S = 10 * 60
export const NCL_DEFAULT_EXIT_S = BigInt(12_800)
export const NCL_MIN_EMERGENCY_DELAY_S = BigInt(2_591_744)
export const NCL_DUMMY_PAYOUT_ASSET_ID = AssetId.create(
  '0000000000000000000000000000000000000000000000000000000000000001',
  0,
).toString()

const SATS = BigInt(100_000_000)
const DIA_SCALE = BigInt(10) ** BigInt(16)
const DIA_HALF = DIA_SCALE / BigInt(2)
const FIX_DOMAIN = new TextEncoder().encode('BTCUSD-FIX')
const HEX64_RE = /^[0-9a-f]{64}$/
const P2TR_RE = /^5120[0-9a-f]{64}$/

/** Pinned DIA Lasernet BTC/USD signers (`0x10 ||` compressed 33-byte secp256k1 pubkey). */
export const NCL_DIA_PUBKEYS: readonly Uint8Array[] = [
  hexToBytes('1002b79a8537202478fb5285c4b580d32160471c2671ad8cc0711f9dd8c88f962277'),
  hexToBytes('100211ee120bca9f272034d98b1b026bb4ab735ebeb5da8be6a69bf7ee0ea24cfd48'),
]

const DIA_DOMAIN = hexToBytes('f57d55f057fd4aba6b1a7f8bccb6a3e826cf71fd34971f22a39d7ffd6e620fb3')
const DIA_TYPEHASH = hexToBytes('24e574fa7512cc24e9109b981256e33759d91bc2ee9b74a2bf633e013c0620b5')
const DIA_INTENT_TYPE = hexToBytes('ef9b6324ed493183babb66ed98fcf36e9bcb0243ae4c5a29fcd99184b08f1899')
const DIA_VERSION = hexToBytes('e6bbd6277e1bf288eed5e8d1780f9a50b239e86b153736bceebccf4ea79d90b3')
const DIA_SYMBOL = hexToBytes('ee62665949c883f9e0f6f002eac32e00bd59dfe6c34e92a91c37d6a8322d6489')
const DIA_SOURCE = hexToBytes('f5a695b63ab16fd8278cb1cf7d29f274a9574b64e0b894750e08c990fc8891bc')

export class NclVerificationError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'NclVerificationError'
    this.code = code
  }
}

type ArtifactInput = Parameters<typeof arkade.programFromArtifact>[0]
type CompiledProgram = ReturnType<typeof arkade.programFromArtifact>

let cachedVaultProgram: CompiledProgram | null = null
let cachedMintProgram: CompiledProgram | null = null
let cachedGenesisProgram: CompiledProgram | null = null
let cachedOpenIntentProgram: CompiledProgram | null = null
let cachedExitIntentProgram: CompiledProgram | null = null

export const nclVaultProgram = (): CompiledProgram =>
  (cachedVaultProgram ??= arkade.programFromArtifact(nclVaultV1ArtifactJson as unknown as ArtifactInput))
export const nclMintProgram = (): CompiledProgram =>
  (cachedMintProgram ??= arkade.programFromArtifact(nclMintV1ArtifactJson as unknown as ArtifactInput))
export const nclGenesisVaultProgram = (): CompiledProgram =>
  (cachedGenesisProgram ??= arkade.programFromArtifact(nclGenesisVaultV1ArtifactJson as unknown as ArtifactInput))
export const nclOpenIntentProgram = (): CompiledProgram =>
  (cachedOpenIntentProgram ??= arkade.programFromArtifact(nclOpenIntentV1ArtifactJson as unknown as ArtifactInput))
export const nclExitIntentProgram = (): CompiledProgram =>
  (cachedExitIntentProgram ??= arkade.programFromArtifact(nclExitIntentV1ArtifactJson as unknown as ArtifactInput))

export const hrpForSovereignNetwork = (network: SovereignNetwork): string => {
  if (network === 'bitcoin') return networks.bitcoin.hrp
  if (network === 'regtest') return networks.regtest.hrp
  return networks.mutinynet.hrp
}

const xOnlyBytes = (key: Uint8Array): Uint8Array => {
  if (key.length === 32) return key
  if (key.length === 33 && (key[0] === 0x02 || key[0] === 0x03)) return key.subarray(1)
  throw new NclVerificationError('invalid_key', `expected 32- or 33-byte pubkey, got ${key.length}`)
}

const exitSequence = (seconds: bigint): bigint => {
  const units = seconds >> BigInt(9)
  if (units < BigInt(1) || units > BigInt(0xffff)) {
    throw new NclVerificationError('invalid_exit', `exit delay out of BIP-68 time range: ${seconds}`)
  }
  return BigInt(0x400000) | units
}

const assetIdArg = (name: string, assetIdStr: string): Record<string, bigint | Uint8Array> => {
  const parsed = AssetId.fromString(assetIdStr)
  return {
    [`${name}.txid`]: Uint8Array.from(parsed.txid).reverse(),
    [`${name}.gidx`]: BigInt(parsed.groupIndex),
  }
}

const scriptArg = (name: string, programKey: Uint8Array): Record<string, bigint | Uint8Array> => ({
  [`${name}.program`]: programKey,
  [`${name}.version`]: BigInt(1),
})

const addressOfProgram = (
  script: InstanceType<typeof arkade.ArkadeProgramScript>,
  serverKey: Uint8Array,
  hrp: string,
): string => new ArkAddress(xOnlyBytes(serverKey), script.tweakedPublicKey, hrp).encode()

const payoutVtxo = (userPk: Uint8Array, serverKey: Uint8Array, exit: bigint = NCL_DEFAULT_EXIT_S): DefaultVtxo.Script =>
  new DefaultVtxo.Script({
    pubKey: xOnlyBytes(userPk),
    serverPubKey: xOnlyBytes(serverKey),
    csvTimelock: { value: exit, type: 'seconds' },
  })

const directPayout = (outputKey: Uint8Array): { pkScript: Uint8Array; tweakedPublicKey: Uint8Array } => {
  const key = xOnlyBytes(outputKey)
  const pkScript = new Uint8Array(34)
  pkScript[0] = 0x51
  pkScript[1] = 0x20
  pkScript.set(key, 2)
  return { pkScript, tweakedPublicKey: key }
}

const p2trOutputKey = (scriptHex: string): Uint8Array | null => {
  const clean = scriptHex.trim().toLowerCase()
  if (!P2TR_RE.test(clean)) return null
  return hexToBytes(clean.slice(4))
}

const concatBytes = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

const abiWord = (value: bigint): Uint8Array => {
  const out = new Uint8Array(32)
  let rest = value
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(rest & BigInt(0xff))
    rest >>= BigInt(8)
  }
  return out
}

const le64 = (value: bigint): Uint8Array => {
  const out = new Uint8Array(8)
  let rest = value
  for (let i = 0; i < 8; i++) {
    out[i] = Number(rest & BigInt(0xff))
    rest >>= BigInt(8)
  }
  return out
}

// -----------------------------------------------------------------------------
// Payoff Math & Deterministic Series IDs (matches contracts/ncl_payoffs.ark)
// -----------------------------------------------------------------------------

export interface NclSeriesAssetIds {
  controlAssetId: string
  longAssetId: string
  shortAssetId: string
}

export const deriveNclSeriesAssetIds = (genesisTxid: string): NclSeriesAssetIds => {
  const clean = genesisTxid.trim().toLowerCase()
  if (!HEX64_RE.test(clean)) {
    throw new NclVerificationError('invalid_genesis_txid', `invalid genesisTxid: ${genesisTxid}`)
  }
  return {
    controlAssetId: AssetId.create(clean, 0).toString(),
    longAssetId: AssetId.create(clean, 1).toString(),
    shortAssetId: AssetId.create(clean, 2).toString(),
  }
}

export const formatNclSeriesSymbol = (spec: { strike1: bigint; strike2: bigint; expiry: bigint }): string => {
  const iso = new Date(Number(spec.expiry) * 1000).toISOString().slice(0, 10).replace(/-/g, '')
  const fmt = (cents: bigint) => {
    const w = cents / BigInt(100)
    const r = cents % BigInt(100)
    return r === BigInt(0) ? w.toString() : `${w}.${r.toString().padStart(2, '0')}`
  }
  return spec.strike2 === BigInt(0)
    ? `NCL-${iso}-K${fmt(spec.strike1)}`
    : `NCL-${iso}-K${fmt(spec.strike1)}-C${fmt(spec.strike2)}`
}

export const computeNclSeriesId = (spec: {
  network: string
  strike1: bigint
  strike2: bigint
  expiry: bigint
}): string => {
  const canonical = `ncl:v1:${spec.network.trim().toLowerCase()}:${spec.strike1}:${spec.strike2}:${spec.expiry}`
  return bytesToHex(sha256(new TextEncoder().encode(canonical))).slice(0, 16)
}

/** Exact integer Long BTC payout at settlement price `stCents` (matches `NclPayoffs.longPayoff`). */
export const nclLongPayoff = (qSats: bigint, strike1: bigint, strike2: bigint, stCents: bigint): bigint => {
  if (qSats <= BigInt(0) || stCents <= strike1) return BigInt(0)
  return seriesLongPayoff({ kind: 0, qty: qSats, strike1, strike2, price: stCents })
}

/** Exact integer Short BTC payout at settlement price `stCents` (matches `NclPayoffs.shortPayoff`). */
export const nclShortPayoff = (qSats: bigint, strike1: bigint, strike2: bigint, stCents: bigint): bigint => {
  if (qSats <= BigInt(0)) return BigInt(0)
  if (stCents <= strike1) return qSats
  return seriesShortPayoff({ kind: 0, qty: qSats, strike1, strike2, price: stCents })
}

export const nclRepaymentCents = (btcNotionalSats: bigint, strike1: bigint): bigint =>
  (strike1 * btcNotionalSats) / SATS

export const nclCapCents = (btcNotionalSats: bigint, strike2: bigint): bigint | null =>
  strike2 > BigInt(0) ? (strike2 * btcNotionalSats) / SATS : null

/**
 * Wallet-computed Opening LTV = Loan Amount / (BTC Notional * Wallet BTC/USD Spot).
 * Used on the confirmation sheet and sanity floor instead of trusting a desk-reported `opening_ltv`.
 */
export const computeNclOpeningLtv = (
  loanAmountCents: bigint,
  btcNotionalSats: bigint,
  spotCents: number,
): number | null => {
  if (btcNotionalSats <= BigInt(0) || !Number.isFinite(spotCents) || spotCents <= 0) return null
  const collateralUsdCents = (Number(btcNotionalSats) / 1e8) * spotCents
  if (!(collateralUsdCents > 0)) return null
  return Number(loanAmountCents) / collateralUsdCents
}

// -----------------------------------------------------------------------------
// Local Contract Binding & Zero-Trust Verification
// -----------------------------------------------------------------------------

export const assertV1ProgramVersion = (
  raw: string | undefined,
  opts?: { requireExplicit?: boolean },
): typeof NCL_V1_PROGRAM_VERSION => {
  if (raw === undefined) {
    if (opts?.requireExplicit) {
      throw new NclVerificationError(
        'program_version_missing',
        `explicit program_version "${NCL_V1_PROGRAM_VERSION}" is required`,
      )
    }
    return NCL_V1_PROGRAM_VERSION
  }
  if (typeof raw !== 'string' || raw.trim() !== NCL_V1_PROGRAM_VERSION) {
    throw new NclVerificationError(
      'program_version_mismatch',
      `expected program_version "${NCL_V1_PROGRAM_VERSION}", got "${String(raw)}"`,
    )
  }
  return NCL_V1_PROGRAM_VERSION
}

export interface NclWireSeriesDescriptor {
  program_version?: string
  series_id: string
  symbol: string
  network: string
  strike1: string
  strike2: string
  expiry: number
  lane_count: number
  active: boolean
  assets: { control: string; long: string; short: string }
  addresses: { vault: string; mint: string }
  pk_scripts: { vault: string; mint: string }
  oracles: [string, string, string]
  emergency: { backup_pk_a: string; backup_pk_b: string; delay_s: number }
  audit: {
    genesis_txid: string
    placeholder_burn_txid: string
    bind_txids: string[]
    genesis_vault_pk_script: string
  }
  indicative: {
    opening_ltv: number
    simple_apr: number
    advance_cents_per_btc: string
    repayment_cents_per_btc: string
    cap_cents_per_btc: string | null
    days_to_maturity: number
  } | null
}

export interface BoundNclSeriesClient {
  programVersion: typeof NCL_V1_PROGRAM_VERSION
  seriesId: string
  symbol: string
  network: SovereignNetwork
  strike1: bigint
  strike2: bigint
  expiry: bigint
  laneCount: number
  active: boolean
  genesisTxid: string
  placeholderBurnTxid: string
  bindTxids: string[]
  genesisVaultPkScriptHex: string
  oracles: [string, string, string]
  backupPkA: string
  backupPkB: string
  emergencyDelay: bigint
  assetIds: NclSeriesAssetIds
  vaultAddress: string
  mintAddress: string
  vaultPkScript: Uint8Array
  mintPkScript: Uint8Array
  vaultProgramKey: Uint8Array
  mintProgramKey: Uint8Array
  vaultScript: InstanceType<typeof arkade.ArkadeProgramScript>
  mintScript: InstanceType<typeof arkade.ArkadeProgramScript>
}

export interface NclPinnedVerificationKeys {
  network: SovereignNetwork
  serverKeyHex: string
  pinnedEmulatorKeyHex: string
  /** Optional pinned issuance genesis txid; blocks swaps across issuances sharing economic terms. */
  expectedGenesisTxid?: string
  /** Require explicit `program_version: "ncl_v1"` on wire payloads. */
  requireExplicitProgramVersion?: boolean
  /** Pinned oracle triad (REQUIRED on mainnet; enforced whenever provided). */
  pinnedOracles?: readonly [string, string, string]
  /** Pinned 2-of-2 L1 emergency recovery keys `[backupPkA, backupPkB]` (REQUIRED on mainnet; enforced whenever provided). */
  pinnedBackups?: readonly [string, string]
}

export const bindNclSeriesClient = (params: {
  network: SovereignNetwork
  strike1: bigint
  strike2: bigint
  expiry: bigint
  laneCount: number
  active: boolean
  genesisTxid: string
  placeholderBurnTxid: string
  bindTxids: string[]
  genesisVaultPkScriptHex: string
  oracles: [string, string, string]
  backupPkA: string
  backupPkB: string
  emergencyDelay: bigint
  serverKey: Uint8Array
  emulatorKey: Uint8Array
}): BoundNclSeriesClient => {
  const serverKey = xOnlyBytes(params.serverKey)
  if (params.emulatorKey.length !== 33) {
    throw new NclVerificationError('invalid_emulator_key', 'pinned emulator key must be 33 bytes')
  }
  if (params.strike1 <= BigInt(0) || params.strike1 > NCL_PRICE_MAX) {
    throw new NclVerificationError('invalid_strike', `strike1 out of range: ${params.strike1}`)
  }
  if (
    params.strike2 < BigInt(0) ||
    params.strike2 > NCL_PRICE_MAX ||
    (params.strike2 > BigInt(0) && params.strike2 <= params.strike1)
  ) {
    throw new NclVerificationError('invalid_strike', `strike2 out of range: ${params.strike2}`)
  }
  if (params.expiry <= BigInt(1800) || params.expiry % BigInt(NCL_EXPIRY_GRID_S) !== BigInt(0)) {
    throw new NclVerificationError('invalid_expiry', `expiry not aligned to 5m grid: ${params.expiry}`)
  }
  if (new Set(params.oracles.map((k) => k.toLowerCase())).size !== 3) {
    throw new NclVerificationError('invalid_oracles', 'series must pin 3 distinct oracle pubkeys')
  }
  if (params.backupPkA.toLowerCase() === params.backupPkB.toLowerCase()) {
    throw new NclVerificationError('invalid_backup', 'backupPkA and backupPkB must be distinct')
  }

  const assetIds = deriveNclSeriesAssetIds(params.genesisTxid)
  const keys = { serverKey, emulatorKey: params.emulatorKey }
  const hrp = hrpForSovereignNetwork(params.network)

  const vaultArgs: Record<string, bigint | Uint8Array> = {
    strike1: params.strike1,
    strike2: params.strike2,
    expiry: params.expiry,
    ...assetIdArg('longAsset', assetIds.longAssetId),
    ...assetIdArg('shortAsset', assetIds.shortAssetId),
    oraclePk: hexToBytes(params.oracles[0]),
    oracleB: hexToBytes(params.oracles[1]),
    oracleC: hexToBytes(params.oracles[2]),
    backupPkA: hexToBytes(params.backupPkA),
    backupPkB: hexToBytes(params.backupPkB),
    emergencyDelay: exitSequence(params.emergencyDelay),
    server: serverKey,
  }
  const vaultScript = new arkade.ArkadeProgramScript(nclVaultProgram(), vaultArgs, keys)

  const mintArgs: Record<string, bigint | Uint8Array> = {
    ...assetIdArg('controlAsset', assetIds.controlAssetId),
    ...assetIdArg('longAsset', assetIds.longAssetId),
    ...assetIdArg('shortAsset', assetIds.shortAssetId),
    ...scriptArg('vaultScript', vaultScript.tweakedPublicKey),
    expiry: params.expiry,
    backupPkA: hexToBytes(params.backupPkA),
    backupPkB: hexToBytes(params.backupPkB),
    emergencyDelay: exitSequence(params.emergencyDelay),
    server: serverKey,
  }
  const mintScript = new arkade.ArkadeProgramScript(nclMintProgram(), mintArgs, keys)

  return {
    programVersion: NCL_V1_PROGRAM_VERSION,
    seriesId: computeNclSeriesId({
      network: params.network,
      strike1: params.strike1,
      strike2: params.strike2,
      expiry: params.expiry,
    }),
    symbol: formatNclSeriesSymbol({ strike1: params.strike1, strike2: params.strike2, expiry: params.expiry }),
    network: params.network,
    strike1: params.strike1,
    strike2: params.strike2,
    expiry: params.expiry,
    laneCount: params.laneCount,
    active: params.active,
    genesisTxid: params.genesisTxid.toLowerCase(),
    placeholderBurnTxid: params.placeholderBurnTxid.toLowerCase(),
    bindTxids: params.bindTxids.map((id) => id.toLowerCase()),
    genesisVaultPkScriptHex: params.genesisVaultPkScriptHex.toLowerCase(),
    oracles: [params.oracles[0].toLowerCase(), params.oracles[1].toLowerCase(), params.oracles[2].toLowerCase()],
    backupPkA: params.backupPkA.toLowerCase(),
    backupPkB: params.backupPkB.toLowerCase(),
    emergencyDelay: params.emergencyDelay,
    assetIds,
    vaultAddress: addressOfProgram(vaultScript, serverKey, hrp),
    mintAddress: addressOfProgram(mintScript, serverKey, hrp),
    vaultPkScript: vaultScript.pkScript,
    mintPkScript: mintScript.pkScript,
    vaultProgramKey: vaultScript.tweakedPublicKey,
    mintProgramKey: mintScript.tweakedPublicKey,
    vaultScript,
    mintScript,
  }
}

/**
 * Cryptographically verify a desk-advertised `NclWireSeriesDescriptor` against locally derived
 * addresses, asset IDs, and pinned wallet keys (fails closed on ANY mismatch).
 */
export const verifyNclSeriesDescriptor = (
  wire: NclWireSeriesDescriptor,
  pins: NclPinnedVerificationKeys,
): BoundNclSeriesClient => {
  assertV1ProgramVersion(wire.program_version, { requireExplicit: pins.requireExplicitProgramVersion })
  if (wire.network.trim().toLowerCase() !== pins.network) {
    throw new NclVerificationError('network_mismatch', `expected ${pins.network}, got ${wire.network}`)
  }
  if (
    !Array.isArray(wire.oracles) ||
    wire.oracles.length !== 3 ||
    wire.oracles.some((k) => !HEX64_RE.test(k.toLowerCase()))
  ) {
    throw new NclVerificationError('invalid_oracles', 'series descriptor missing 3 valid 64-hex oracle pubkeys')
  }
  if (pins.network === 'bitcoin') {
    if (!pins.pinnedOracles || pins.pinnedOracles.some((k) => isTestnetUnusedOracleKey(k))) {
      throw new NclVerificationError('missing_oracle_pins', 'mainnet NCL series require 3 pinned oracle pubkeys')
    }
    if (!pins.pinnedBackups) {
      throw new NclVerificationError(
        'missing_backup_pins',
        'mainnet NCL series require 2 pinned emergency backup pubkeys',
      )
    }
  }
  if (pins.pinnedOracles) {
    for (let i = 0; i < 3; i++) {
      if (wire.oracles[i]!.toLowerCase() !== pins.pinnedOracles[i]!.toLowerCase()) {
        throw new NclVerificationError('oracle_mismatch', `series oracle[${i}] does not match wallet pin`)
      }
    }
  }
  if (
    !HEX64_RE.test(wire.emergency.backup_pk_a.toLowerCase()) ||
    !HEX64_RE.test(wire.emergency.backup_pk_b.toLowerCase())
  ) {
    throw new NclVerificationError('invalid_backup', 'invalid emergency backup pubkeys')
  }
  if (pins.pinnedBackups) {
    if (
      wire.emergency.backup_pk_a.toLowerCase() !== pins.pinnedBackups[0]!.toLowerCase() ||
      wire.emergency.backup_pk_b.toLowerCase() !== pins.pinnedBackups[1]!.toLowerCase()
    ) {
      throw new NclVerificationError('backup_mismatch', 'series emergency backup keys do not match wallet pins')
    }
  }
  if (pins.network === 'bitcoin' && BigInt(wire.emergency.delay_s) < NCL_MIN_EMERGENCY_DELAY_S) {
    throw new NclVerificationError('short_emergency_delay', 'mainnet series emergency delay must be >= 30 days')
  }
  if (!P2TR_RE.test(wire.audit.genesis_vault_pk_script.toLowerCase())) {
    throw new NclVerificationError('invalid_genesis_vault', 'invalid genesis_vault_pk_script')
  }
  if (
    pins.expectedGenesisTxid &&
    wire.audit.genesis_txid.trim().toLowerCase() !== pins.expectedGenesisTxid.trim().toLowerCase()
  ) {
    throw new NclVerificationError(
      'genesis_mismatch',
      `series genesis_txid ${wire.audit.genesis_txid} != expected ${pins.expectedGenesisTxid}`,
    )
  }

  const bound = bindNclSeriesClient({
    network: pins.network,
    strike1: BigInt(wire.strike1),
    strike2: BigInt(wire.strike2),
    expiry: BigInt(wire.expiry),
    laneCount: wire.lane_count,
    active: wire.active,
    genesisTxid: wire.audit.genesis_txid,
    placeholderBurnTxid: wire.audit.placeholder_burn_txid,
    bindTxids: wire.audit.bind_txids,
    genesisVaultPkScriptHex: wire.audit.genesis_vault_pk_script,
    oracles: [wire.oracles[0].toLowerCase(), wire.oracles[1].toLowerCase(), wire.oracles[2].toLowerCase()],
    backupPkA: wire.emergency.backup_pk_a.toLowerCase(),
    backupPkB: wire.emergency.backup_pk_b.toLowerCase(),
    emergencyDelay: BigInt(wire.emergency.delay_s),
    serverKey: hexToBytes(pins.serverKeyHex),
    emulatorKey: hexToBytes(pins.pinnedEmulatorKeyHex),
  })

  if (wire.series_id.toLowerCase() !== bound.seriesId) {
    throw new NclVerificationError('series_id_mismatch', `series_id mismatch: ${wire.series_id} != ${bound.seriesId}`)
  }
  if (wire.assets.control.toLowerCase() !== bound.assetIds.controlAssetId.toLowerCase()) {
    throw new NclVerificationError('asset_mismatch', 'controlAssetId mismatch')
  }
  if (wire.assets.long.toLowerCase() !== bound.assetIds.longAssetId.toLowerCase()) {
    throw new NclVerificationError('asset_mismatch', 'longAssetId mismatch')
  }
  if (wire.assets.short.toLowerCase() !== bound.assetIds.shortAssetId.toLowerCase()) {
    throw new NclVerificationError('asset_mismatch', 'shortAssetId mismatch')
  }
  if (
    wire.addresses.vault !== bound.vaultAddress ||
    wire.pk_scripts.vault.toLowerCase() !== bytesToHex(bound.vaultPkScript)
  ) {
    throw new NclVerificationError('vault_mismatch', 'vault address/script mismatch against pinned keys')
  }
  if (
    wire.addresses.mint !== bound.mintAddress ||
    wire.pk_scripts.mint.toLowerCase() !== bytesToHex(bound.mintPkScript)
  ) {
    throw new NclVerificationError('mint_mismatch', 'mint address/script mismatch against pinned keys')
  }
  return bound
}

// -----------------------------------------------------------------------------
// Client-Side C1 Genesis Audit
// -----------------------------------------------------------------------------

export interface NclLiveControlHolder {
  txid: string
  vout: number
  pkScriptHex: string
  amount: bigint
}

export interface NclGenesisAuditOutcome {
  ok: boolean
  errors: string[]
  laneCount: number
}

const extractAssetPacket = (tx: Transaction): ReturnType<typeof asset.Packet.fromBytes> | null => {
  for (let i = 0; i < tx.outputsLength; i++) {
    const out = tx.getOutput(i)
    if (!out.script || out.script.length < 6 || out.script[0] !== 0x6a) continue
    try {
      const ext = Extension.fromBytes(out.script)
      const pkt = ext.getAssetPacket()
      if (pkt) return pkt
    } catch {
      continue
    }
  }
  return null
}

const inputOutpoint = (tx: Transaction, idx: number): { txid: string; vout: number } | null => {
  const inp = tx.getInput(idx)
  if (!inp.txid || inp.index === undefined) return null
  return { txid: bytesToHex(inp.txid).toLowerCase(), vout: inp.index }
}

/**
 * Full zero-trust client-side C1 genesis audit matching `lending/protocol/ncl-contracts.ts` 1-for-1:
 *  1. Group 0 (`controlAsset`) is a fresh issuance with `controlAsset == null` (permanently capped),
 *     paying 1 unit per distinct lane output strictly to `genesisVaultPkScript`.
 *  2. Groups 1 (`longAsset`) & 2 (`shortAsset`) are fresh issuances whose `controlAsset` references
 *     local Group 0 (`ByGroup(0)`) — defeating foreign-control-asset backdoors (Case E) — with 1-unit
 *     placeholder output(s) distinct from control lane vouts.
 *  3. `placeholderBurnTx` spends the exact genesis placeholder outpoint(s) and burns `1 -> 0` of both Long & Short.
 *  4. `bindTxs` are `laneCount` unique 1-input txs spending distinct genesis lanes and routing 1 controlAsset
 *     unit strictly to `outputs[0]` at `series.mintPkScript` with `groups.length === 1`.
 *  5. `liveControlHolders` confirms 100% of live unspent `controlAsset` VTXOs sit strictly at `series.mintPkScript`.
 */
export const verifyNclSeriesGenesisAudit = (input: {
  series: BoundNclSeriesClient
  genesisTx: Transaction
  placeholderBurnTx: Transaction
  bindTxs: readonly Transaction[]
  resolveSpentOutpoint: (txid: string, vout: number) => { txid: string; vout: number } | null
  liveControlHolders: readonly NclLiveControlHolder[]
}): NclGenesisAuditOutcome => {
  const errors: string[] = []
  const genTxid = input.genesisTx.id.toLowerCase()
  if (genTxid !== input.series.genesisTxid) {
    errors.push(`genesisTx.id (${genTxid}) != series.genesisTxid (${input.series.genesisTxid})`)
  }
  const genPkt = extractAssetPacket(input.genesisTx)
  if (!genPkt || genPkt.groups.length !== 3) {
    return { ok: false, errors: [...errors, 'genesisTx must contain exactly 3 asset groups'], laneCount: 0 }
  }

  const ctrlGroup = genPkt.groups[0]!
  const longGroup = genPkt.groups[1]!
  const shortGroup = genPkt.groups[2]!
  const expectedGenHex = input.series.genesisVaultPkScriptHex.toLowerCase()
  const expectedMintHex = bytesToHex(input.series.mintPkScript).toLowerCase()

  if (ctrlGroup.assetId !== null) errors.push('controlAsset group 0 must be a fresh issuance')
  if (ctrlGroup.controlAsset !== null) errors.push('controlAsset must have no controlAsset (permanently capped)')
  if (ctrlGroup.outputs.length === 0) errors.push('controlAsset must issue at least 1 mint lane')

  const laneVouts = new Set<number>()
  for (const out of ctrlGroup.outputs) {
    if (out.amount !== BigInt(1)) errors.push(`control lane vout ${out.vout} must carry amount=1`)
    if (laneVouts.has(out.vout)) errors.push(`duplicate controlAsset genesis lane vout ${out.vout}`)
    laneVouts.add(out.vout)
    const sc = input.genesisTx.getOutput(out.vout)?.script
    if (!sc || bytesToHex(sc).toLowerCase() !== expectedGenHex) {
      errors.push(`control lane vout ${out.vout} does not pay genesisVaultPkScript`)
    }
  }
  const laneCount = laneVouts.size
  if (laneCount < 1 || laneCount > 64) errors.push(`laneCount out of range 1..64: ${laneCount}`)

  const placeholderVouts = new Set<number>()
  for (const [label, grp] of [
    ['longAsset', longGroup],
    ['shortAsset', shortGroup],
  ] as const) {
    if (grp.assetId !== null) errors.push(`${label} must be a fresh issuance`)
    if (
      !grp.controlAsset ||
      grp.controlAsset.ref.type !== AssetRefType.ByGroup ||
      grp.controlAsset.ref.groupIndex !== 0
    ) {
      errors.push(`${label} must reference group 0 (controlAsset) as its ControlAsset`)
    }
    if (grp.outputs.length !== 1 || grp.outputs[0]!.amount !== BigInt(1)) {
      errors.push(`${label} genesis placeholder must be a single output of 1 unit`)
    } else {
      const pv = grp.outputs[0]!.vout
      placeholderVouts.add(pv)
      if (laneVouts.has(pv)) {
        errors.push(`${label} placeholder output must not share a genesis controlAsset lane vout`)
      }
    }
  }

  // Verify placeholder burn spends exact genesis placeholder outpoint(s) and burns 1 -> 0 of both Long & Short.
  const burnPkt = extractAssetPacket(input.placeholderBurnTx)
  if (!burnPkt) {
    errors.push('placeholderBurnTx missing asset packet')
  } else {
    const spentGenesisVouts = new Set<number>()
    for (let i = 0; i < input.placeholderBurnTx.inputsLength; i++) {
      const op = inputOutpoint(input.placeholderBurnTx, i)
      const resolved = op ? input.resolveSpentOutpoint(op.txid, op.vout) : null
      if (resolved && resolved.txid.toLowerCase() === genTxid) {
        spentGenesisVouts.add(resolved.vout)
      }
    }
    for (const pv of placeholderVouts) {
      if (!spentGenesisVouts.has(pv)) {
        errors.push(`placeholderBurnTx does not spend genesis placeholder outpoint ${genTxid}:${pv}`)
      }
    }
    for (const [label, targetId] of [
      ['longAsset', input.series.assetIds.longAssetId],
      ['shortAsset', input.series.assetIds.shortAssetId],
    ] as const) {
      const g = burnPkt.groups.find((grp) => grp.assetId?.toString().toLowerCase() === targetId.toLowerCase())
      if (!g) {
        errors.push(`placeholderBurnTx missing ${label} burn group`)
        continue
      }
      const inSum = g.inputs.reduce((s, x) => s + x.amount, BigInt(0))
      const outSum = g.outputs.reduce((s, x) => s + x.amount, BigInt(0))
      if (inSum !== BigInt(1) || outSum !== BigInt(0)) {
        errors.push(`placeholderBurnTx did not burn exact 1 ${label} placeholder`)
      }
    }
  }

  // Verify distinct 1-input bindTxs spending distinct genesis lanes with controlAsset-only packet into NclMintV1.
  if (input.bindTxs.length !== laneCount) {
    errors.push(`bindTxs count (${input.bindTxs.length}) != laneCount (${laneCount})`)
  }
  const seenBindIds = new Set<string>()
  const boundLanes = new Set<number>()
  for (const btx of input.bindTxs) {
    const id = btx.id.toLowerCase()
    if (seenBindIds.has(id)) {
      errors.push(`duplicate bindTx ${id}`)
      continue
    }
    seenBindIds.add(id)
    if (btx.inputsLength !== 1) {
      errors.push(`bindTx ${id} must have exact 1 input, got ${btx.inputsLength}`)
    } else {
      const op = inputOutpoint(btx, 0)
      const origin = op ? input.resolveSpentOutpoint(op.txid, op.vout) : null
      if (!origin || origin.txid.toLowerCase() !== genTxid || !laneVouts.has(origin.vout)) {
        errors.push(`bindTx ${id} does not spend a genesis control lane`)
      } else if (boundLanes.has(origin.vout)) {
        errors.push(`genesis lane ${origin.vout} bound more than once`)
      } else {
        boundLanes.add(origin.vout)
      }
    }
    const bpkt = extractAssetPacket(btx)
    if (!bpkt || bpkt.groups.length !== 1) {
      errors.push(`bindTx ${id} must contain exact 1 asset group (controlAsset only)`)
      continue
    }
    const g = bpkt.groups[0]!
    if (g.assetId?.toString().toLowerCase() !== input.series.assetIds.controlAssetId.toLowerCase()) {
      errors.push(`bindTx ${id} group 0 must be controlAsset`)
    }
    if (
      g.inputs.length !== 1 ||
      g.inputs[0]!.vin !== 0 ||
      g.inputs[0]!.amount !== BigInt(1) ||
      g.outputs.length !== 1 ||
      g.outputs[0]!.vout !== 0 ||
      g.outputs[0]!.amount !== BigInt(1)
    ) {
      errors.push(`bindTx ${id} must route 1 controlAsset unit from vin 0 to vout 0`)
    }
    const dest = btx.getOutput(0)?.script
    if (!dest || bytesToHex(dest).toLowerCase() !== expectedMintHex) {
      errors.push(`bindTx ${id} output 0 does not pay NclMintV1`)
    }
  }
  if (boundLanes.size !== laneCount) {
    errors.push(`only ${boundLanes.size} of ${laneCount} genesis lanes were bound to NclMintV1`)
  }

  // Live controlAsset holder check (closes C1 completely).
  if (input.liveControlHolders.length !== laneCount) {
    errors.push(`live controlAsset VTXO count (${input.liveControlHolders.length}) != laneCount (${laneCount})`)
  }
  const seenHolders = new Set<string>()
  let liveTotal = BigInt(0)
  for (const h of input.liveControlHolders) {
    const key = `${h.txid.toLowerCase()}:${h.vout}`
    if (seenHolders.has(key)) errors.push(`duplicate live controlAsset outpoint ${key}`)
    seenHolders.add(key)
    liveTotal += h.amount
    if (h.amount !== BigInt(1)) errors.push(`live controlAsset holder ${key} has amount ${h.amount} != 1`)
    if (h.pkScriptHex.toLowerCase() !== expectedMintHex) {
      errors.push(`leaked controlAsset at ${key} held outside NclMintV1`)
    }
  }
  if (liveTotal !== BigInt(laneCount)) {
    errors.push(`live controlAsset supply (${liveTotal}) != laneCount (${laneCount})`)
  }

  return { ok: errors.length === 0, errors, laneCount }
}

// -----------------------------------------------------------------------------
// Open & Exit Intent Binding + Verification
// -----------------------------------------------------------------------------

export interface NclWireOpenQuote {
  program_version?: string
  genesis_txid?: string
  quote_id: string | null
  mm_id: string
  series_id: string
  symbol?: string
  status?: string
  preview: boolean
  payout_rail: 'btc' | 'usd'
  loan_amount_cents: string
  btc_notional_sats: string
  payout_amount: string
  payout_sats_equivalent?: string
  payout_asset_id: string | null
  payout_pk_script?: string
  repayment_amount_cents: string
  cap_amount_cents: string | null
  opening_ltv: number
  simple_apr: number
  user_pk?: string
  user_payout_key?: string
  intent_address?: string
  intent_pk_script?: string
  deadline?: number
  valid_until: number
  exit_delay?: number
  min_coin_expiry?: number | null
  fill_txid?: string | null
}

export interface VerifiedNclOpenQuote {
  programVersion: typeof NCL_V1_PROGRAM_VERSION
  genesisTxid: string
  deskUrl: string
  quoteId: string
  mmId: string
  seriesId: string
  payoutRail: 'btc' | 'usd'
  loanAmountCents: bigint
  btcNotionalSats: bigint
  payoutAmount: bigint
  payoutAssetId: string | null
  payoutPkScriptHex: string
  repaymentAmountCents: bigint
  capAmountCents: bigint | null
  openingLtv: number
  simpleApr: number
  userPkHex: string
  userPayoutKeyHex: string
  intentAddress: string
  intentPkScriptHex: string
  deadline: number
  validUntil: number
  exitDelay: bigint
  minCoinExpiry?: number
  script: InstanceType<typeof arkade.ArkadeProgramScript>
}

export const bindNclOpenIntentClient = (params: {
  userPk: Uint8Array
  userPayoutKey?: Uint8Array
  series: BoundNclSeriesClient
  payoutPkScript?: Uint8Array
  collateral: bigint
  payoutAmount?: bigint
  payoutAssetId?: string
  payoutAssetAmount?: bigint
  deadline: bigint
  serverKey: Uint8Array
  emulatorKey: Uint8Array
  exit?: bigint
}): {
  rail: 'btc' | 'usd'
  intentAddress: string
  intentPkScript: Uint8Array
  userPkScript: Uint8Array
  payoutPkScript: Uint8Array
  script: InstanceType<typeof arkade.ArkadeProgramScript>
} => {
  const serverKey = xOnlyBytes(params.serverKey)
  const userPk = xOnlyBytes(params.userPk)
  const exit = params.exit ?? NCL_DEFAULT_EXIT_S
  const user = params.userPayoutKey ? directPayout(params.userPayoutKey) : payoutVtxo(userPk, serverKey, exit)

  let payoutPkScript = user.pkScript
  let payoutProgram = user.tweakedPublicKey
  if (params.payoutPkScript) {
    const key = p2trOutputKey(bytesToHex(params.payoutPkScript))
    if (!key) throw new NclVerificationError('invalid_payout_script', 'payoutPkScript must be 5120<32B>')
    payoutPkScript = Uint8Array.from(params.payoutPkScript)
    payoutProgram = key
  }

  const payoutAmount = params.payoutAmount ?? BigInt(0)
  const payoutAssetAmount = params.payoutAssetAmount ?? BigInt(0)
  const isRailA = payoutAmount > BigInt(0) && payoutAssetAmount === BigInt(0)
  const isRailB = payoutAmount === BigInt(0) && payoutAssetAmount > BigInt(0)
  if (!isRailA && !isRailB) {
    throw new NclVerificationError('invalid_rail', 'specify exactly one payout rail (BTC or USD asset)')
  }
  const payoutAssetId = isRailB ? (params.payoutAssetId ?? '') : NCL_DUMMY_PAYOUT_ASSET_ID
  if (
    isRailB &&
    (!payoutAssetId ||
      payoutAssetId.toLowerCase() === params.series.assetIds.longAssetId.toLowerCase() ||
      payoutAssetId.toLowerCase() === params.series.assetIds.shortAssetId.toLowerCase())
  ) {
    throw new NclVerificationError('invalid_payout_asset', 'Rail B payoutAssetId missing or aliases Long/Short')
  }

  const args: Record<string, bigint | Uint8Array> = {
    userPk,
    ...scriptArg('userScript', user.tweakedPublicKey),
    ...scriptArg('mintScript', params.series.mintProgramKey),
    ...scriptArg('vaultScript', params.series.vaultProgramKey),
    ...scriptArg('payoutScript', payoutProgram),
    ...assetIdArg('longAsset', params.series.assetIds.longAssetId),
    ...assetIdArg('shortAsset', params.series.assetIds.shortAssetId),
    collateral: params.collateral,
    payoutAmount,
    ...assetIdArg('payoutAsset', payoutAssetId),
    payoutAssetAmount,
    deadline: params.deadline,
    exit: exitSequence(exit),
    server: serverKey,
  }
  const script = new arkade.ArkadeProgramScript(nclOpenIntentProgram(), args, {
    serverKey,
    emulatorKey: params.emulatorKey,
  })
  const hrp = hrpForSovereignNetwork(params.series.network)
  return {
    rail: isRailA ? 'btc' : 'usd',
    intentAddress: addressOfProgram(script, serverKey, hrp),
    intentPkScript: script.pkScript,
    userPkScript: user.pkScript,
    payoutPkScript,
    script,
  }
}

export const NCL_DEFAULT_SPOT_TOLERANCE_BPS = 200 // ±2% between wallet-verified spot and Rail A BTC payout
export const NCL_MIN_OPENING_LTV = 0.05 // 5% sane floor against dishonest low-LTV preview+firm pairs

export const bindAndVerifyNclOpenQuote = (input: {
  deskUrl: string
  wire: NclWireOpenQuote
  series: BoundNclSeriesClient
  expectedLoanAmountCents: bigint
  expectedPayoutRail: 'btc' | 'usd'
  /** REQUIRED caller-chosen destination P2TR script (`5120<64-hex>`); NEVER taken from the desk (Case A). */
  expectedPayoutPkScriptHex: string
  /** REQUIRED upper bound on collateral sats (e.g. preview + 1% buffer) (Case C). */
  maxCollateralSats: bigint
  /** REQUIRED for Rail A (and recommended for Rail B): wallet-verified BTC/USD spot price in cents (Case B). */
  walletSpotCents?: number
  /** Max allowed Rail A payout deviation from `expectedLoanAmountCents / walletSpotCents` (default 200 bps). */
  maxSpotDeviationBps?: number
  /** Optional minimum wallet-computed opening LTV (e.g. `NCL_MIN_OPENING_LTV`) when `walletSpotCents` is supplied. */
  minOpeningLtv?: number
  /** Optional exact Rail A payout sats pinned by the caller (e.g. matching a created Satora VHTLC). */
  expectedPayoutAmount?: bigint
  /** Optional minimum coin expiry in Unix seconds required for chained Satora VHTLC funding (M-4). */
  expectedMinCoinExpiry?: number
  /** REQUIRED for Rail B: wallet-pinned USD AssetId (NEVER taken from desk) (Case D). */
  expectedUsdAssetId?: string
  /** REQUIRED for Rail B: decimal precision of `expectedUsdAssetId` (integer 2..18) (Case D). */
  expectedUsdDecimals?: number
  userPkHex: string
  userPayoutKeyHex?: string
  serverKeyHex: string
  pinnedEmulatorKeyHex: string
  nowSec: number
  requireExplicitProgramVersion?: boolean
}): VerifiedNclOpenQuote => {
  const { wire, series } = input
  assertV1ProgramVersion(series.programVersion, { requireExplicit: true })
  assertV1ProgramVersion(wire.program_version, { requireExplicit: input.requireExplicitProgramVersion })
  if (wire.genesis_txid !== undefined && wire.genesis_txid.trim().toLowerCase() !== series.genesisTxid) {
    throw new NclVerificationError('genesis_mismatch', 'quote genesis_txid mismatch against verified series')
  }
  if (wire.preview || !wire.quote_id || !HEX64_RE.test(wire.quote_id.toLowerCase())) {
    throw new NclVerificationError('invalid_quote_id', 'expected firm quote with 64-hex quote_id')
  }
  if (wire.series_id.toLowerCase() !== series.seriesId) {
    throw new NclVerificationError('series_mismatch', 'quote series_id mismatch')
  }
  if (wire.payout_rail !== input.expectedPayoutRail) {
    throw new NclVerificationError(
      'rail_mismatch',
      `expected rail ${input.expectedPayoutRail}, got ${wire.payout_rail}`,
    )
  }
  const loanAmountCents = BigInt(wire.loan_amount_cents)
  if (loanAmountCents !== input.expectedLoanAmountCents) {
    throw new NclVerificationError('amount_mismatch', 'quote loan_amount_cents mismatch')
  }
  if (input.maxCollateralSats < NCL_MIN_MINT_SATS || input.maxCollateralSats > NCL_Q_MAX) {
    throw new NclVerificationError('invalid_collateral_cap', 'maxCollateralSats out of valid bounds')
  }
  const btcNotionalSats = BigInt(wire.btc_notional_sats)
  if (btcNotionalSats < NCL_MIN_MINT_SATS || btcNotionalSats > NCL_Q_MAX) {
    throw new NclVerificationError('notional_out_of_range', `btcNotionalSats out of range: ${btcNotionalSats}`)
  }
  if (btcNotionalSats > input.maxCollateralSats) {
    throw new NclVerificationError(
      'collateral_exceeds_cap',
      `desk collateral ${btcNotionalSats} exceeds wallet cap ${input.maxCollateralSats}`,
    )
  }

  const payoutAmount = BigInt(wire.payout_amount)
  if (wire.payout_rail === 'btc') {
    if (payoutAmount <= NCL_DUST_SATS || payoutAmount >= btcNotionalSats) {
      throw new NclVerificationError('invalid_payout', 'Rail A payout out of bounds')
    }
    if (
      typeof input.walletSpotCents !== 'number' ||
      !Number.isFinite(input.walletSpotCents) ||
      input.walletSpotCents <= 0
    ) {
      throw new NclVerificationError('missing_wallet_spot', 'wallet-verified spot price is required for Rail A quotes')
    }
    const spotCentsBig = BigInt(Math.round(input.walletSpotCents))
    const expectedSats = (input.expectedLoanAmountCents * SATS + spotCentsBig - BigInt(1)) / spotCentsBig
    const tolBps = BigInt(
      Math.max(1, Math.min(1_000, Math.floor(input.maxSpotDeviationBps ?? NCL_DEFAULT_SPOT_TOLERANCE_BPS))),
    )
    const minPayoutSats = (expectedSats * (BigInt(10_000) - tolBps)) / BigInt(10_000)
    const maxPayoutSats = (expectedSats * (BigInt(10_000) + tolBps) + BigInt(9_999)) / BigInt(10_000)
    if (payoutAmount < minPayoutSats || payoutAmount > maxPayoutSats) {
      throw new NclVerificationError(
        'payout_below_loan_value',
        `Rail A payout ${payoutAmount} sats deviates from expected ~${expectedSats} sats at wallet spot`,
      )
    }
    if (input.expectedPayoutAmount !== undefined && payoutAmount !== input.expectedPayoutAmount) {
      throw new NclVerificationError(
        'payout_amount_mismatch',
        `Rail A payout ${payoutAmount} sats does not match pinned ${input.expectedPayoutAmount} sats`,
      )
    }
  } else {
    const pinnedAsset = input.expectedUsdAssetId?.trim().toLowerCase() ?? ''
    if (!pinnedAsset || !/^[0-9a-f]{68}$/.test(pinnedAsset)) {
      throw new NclVerificationError('missing_pinned_usd_asset', 'wallet-pinned USD asset ID is required for Rail B')
    }
    const decimals = input.expectedUsdDecimals
    if (decimals === undefined || !Number.isInteger(decimals) || decimals < 2 || decimals > 18) {
      throw new NclVerificationError('invalid_usd_decimals', 'expectedUsdDecimals must be an integer in [2, 18]')
    }
    if (!wire.payout_asset_id || wire.payout_asset_id.toLowerCase() !== pinnedAsset) {
      throw new NclVerificationError(
        'payout_asset_mismatch',
        `Rail B payout asset ${wire.payout_asset_id ?? 'none'} does not match wallet pin ${pinnedAsset}`,
      )
    }
    const exactUnits = input.expectedLoanAmountCents * BigInt(10) ** BigInt(decimals - 2)
    if (payoutAmount !== exactUnits) {
      throw new NclVerificationError(
        'payout_amount_mismatch',
        `Rail B payout ${payoutAmount} does not equal exact ${exactUnits} USD units`,
      )
    }
  }

  const deadline = wire.deadline ?? wire.valid_until
  if (
    !Number.isSafeInteger(deadline) ||
    deadline <= input.nowSec ||
    deadline > input.nowSec + NCL_MAX_INTENT_DEADLINE_S
  ) {
    throw new NclVerificationError('invalid_deadline', `intent deadline ${deadline} outside (now, now + 10m]`)
  }

  const exitDelay = BigInt(wire.exit_delay ?? Number(NCL_DEFAULT_EXIT_S))
  const minCoinExpiry =
    typeof wire.min_coin_expiry === 'number' && Number.isSafeInteger(wire.min_coin_expiry) && wire.min_coin_expiry > 0
      ? wire.min_coin_expiry
      : undefined
  if (input.expectedMinCoinExpiry !== undefined && (minCoinExpiry ?? 0) < input.expectedMinCoinExpiry) {
    throw new NclVerificationError(
      'min_coin_expiry_short',
      `quote min_coin_expiry (${minCoinExpiry ?? 0}) does not cover required ${input.expectedMinCoinExpiry}`,
    )
  }
  const expectedPayoutScript = input.expectedPayoutPkScriptHex.trim().toLowerCase()
  if (!P2TR_RE.test(expectedPayoutScript)) {
    throw new NclVerificationError(
      'invalid_payout_script',
      'expectedPayoutPkScriptHex must be canonical P2TR (5120<64-hex>)',
    )
  }
  const deskPayoutScript = (wire.payout_pk_script ?? '').trim().toLowerCase()
  if (deskPayoutScript !== expectedPayoutScript) {
    throw new NclVerificationError(
      'payout_script_mismatch',
      'desk payout_pk_script does not match caller-chosen destination',
    )
  }

  const bound = bindNclOpenIntentClient({
    userPk: hexToBytes(input.userPkHex),
    ...(input.userPayoutKeyHex ? { userPayoutKey: hexToBytes(input.userPayoutKeyHex) } : {}),
    series,
    payoutPkScript: hexToBytes(expectedPayoutScript),
    collateral: btcNotionalSats,
    ...(wire.payout_rail === 'btc'
      ? { payoutAmount }
      : { payoutAssetId: input.expectedUsdAssetId!.toLowerCase(), payoutAssetAmount: payoutAmount }),
    deadline: BigInt(deadline),
    serverKey: hexToBytes(input.serverKeyHex),
    emulatorKey: hexToBytes(input.pinnedEmulatorKeyHex),
    exit: exitDelay,
  })

  const derivedPkScriptHex = bytesToHex(bound.intentPkScript)
  if (!wire.intent_address || wire.intent_address !== bound.intentAddress) {
    throw new NclVerificationError('intent_address_mismatch', 'desk intent_address failed local Taproot verification')
  }
  if (!wire.intent_pk_script || wire.intent_pk_script.toLowerCase() !== derivedPkScriptHex) {
    throw new NclVerificationError('intent_script_mismatch', 'desk intent_pk_script failed local Taproot verification')
  }

  const walletOpeningLtv =
    typeof input.walletSpotCents === 'number'
      ? computeNclOpeningLtv(loanAmountCents, btcNotionalSats, input.walletSpotCents)
      : null
  if (
    walletOpeningLtv !== null &&
    typeof input.minOpeningLtv === 'number' &&
    Number.isFinite(input.minOpeningLtv) &&
    input.minOpeningLtv > 0 &&
    walletOpeningLtv < input.minOpeningLtv
  ) {
    throw new NclVerificationError(
      'opening_ltv_too_low',
      `wallet-computed opening LTV ${(walletOpeningLtv * 100).toFixed(1)}% is below floor ${(input.minOpeningLtv * 100).toFixed(1)}%`,
    )
  }

  const repaymentAmountCents = nclRepaymentCents(btcNotionalSats, series.strike1)
  const capAmountCents = nclCapCents(btcNotionalSats, series.strike2)
  const remainingDays = Math.max(1 / 24, (Number(series.expiry) - input.nowSec) / 86_400)
  // Compute Simple APR strictly from locally verified terms rather than trusting desk-reported `wire.simple_apr`.
  const verifiedSimpleApr =
    loanAmountCents > BigInt(0)
      ? Math.max(
          0,
          ((Number(repaymentAmountCents) - Number(loanAmountCents)) / Number(loanAmountCents)) * (365 / remainingDays),
        )
      : 0

  return {
    programVersion: NCL_V1_PROGRAM_VERSION,
    genesisTxid: series.genesisTxid,
    deskUrl: input.deskUrl,
    quoteId: wire.quote_id.toLowerCase(),
    mmId: wire.mm_id,
    seriesId: series.seriesId,
    payoutRail: wire.payout_rail,
    loanAmountCents,
    btcNotionalSats,
    payoutAmount,
    payoutAssetId: wire.payout_asset_id,
    payoutPkScriptHex: bytesToHex(bound.payoutPkScript),
    repaymentAmountCents,
    capAmountCents,
    openingLtv: walletOpeningLtv ?? wire.opening_ltv,
    simpleApr: verifiedSimpleApr,
    userPkHex: input.userPkHex.toLowerCase(),
    userPayoutKeyHex: bytesToHex(bound.userPkScript.subarray(2)),
    intentAddress: bound.intentAddress,
    intentPkScriptHex: derivedPkScriptHex,
    deadline,
    validUntil: wire.valid_until,
    exitDelay,
    ...(minCoinExpiry !== undefined ? { minCoinExpiry } : {}),
    script: bound.script,
  }
}

export const NCL_SATORA_MAX_FUNDING_WINDOW_S = 10 * 60
export const NCL_SATORA_MAX_VHTLC_REFUND_LOCKTIME_S = 7 * 86_400
export const NCL_SATORA_MIN_INTENT_TO_VHTLC_MARGIN_S = 5 * 60
export const NCL_SATORA_MIN_COIN_EXPIRY_MARGIN_S = 30 * 60

export interface NclFundingCoinSummary {
  valueSats: bigint
  expiresAtSec?: number
}

/**
 * Verify Satora VHTLC safety bounds before funding a Rail A NCL open intent whose `payout_pk_script`
 * routes BTC atomically into a Satora Arkade-to-USDC swap (parity with V4 M-3 / M-4 invariants).
 */
export const verifyNclSatoraSwapBinding = (input: {
  quote: VerifiedNclOpenQuote
  vhtlcAddress: string
  createdFundSats: bigint
  swapMinSats: bigint
  swapMaxSats: bigint
  vhtlcRefundLocktimeSec: number
  evmRefundLocktimeSec?: number
  swapCreatedAtSec: number
  fundingCoins: readonly NclFundingCoinSummary[]
  nowSec: number
}): { requiredCoinExpirySec: number } => {
  const { quote } = input
  if (quote.payoutRail !== 'btc') {
    throw new NclVerificationError('satora_requires_btc_rail', 'Satora VHTLC leg requires Rail A (btc) payout')
  }
  if (input.swapMaxSats > BigInt(0) && quote.payoutAmount > input.swapMaxSats) {
    throw new NclVerificationError('satora_above_max', 'loan payout exceeds Satora per-swap maximum')
  }
  if (input.swapMinSats > BigInt(0) && quote.payoutAmount < input.swapMinSats) {
    throw new NclVerificationError('satora_below_min', 'loan payout is below Satora per-swap minimum')
  }
  if (input.createdFundSats !== quote.payoutAmount) {
    throw new NclVerificationError(
      'satora_fund_mismatch',
      `Satora VHTLC fundSats (${input.createdFundSats}) != quote payoutAmount (${quote.payoutAmount})`,
    )
  }
  let vhtlcPkScriptHex: string
  try {
    vhtlcPkScriptHex = bytesToHex(ArkAddress.decode(input.vhtlcAddress).pkScript).toLowerCase()
  } catch {
    throw new NclVerificationError('satora_invalid_vhtlc', 'invalid Satora VHTLC Arkade address')
  }
  if (quote.payoutPkScriptHex.toLowerCase() !== vhtlcPkScriptHex) {
    throw new NclVerificationError(
      'payout_script_mismatch',
      'quote payout_pk_script does not match locally verified Satora VHTLC',
    )
  }
  if (!Number.isSafeInteger(input.swapCreatedAtSec) || input.swapCreatedAtSec <= 0) {
    throw new NclVerificationError('satora_invalid_created_at', 'invalid Satora swap creation timestamp')
  }
  if (quote.deadline > input.swapCreatedAtSec + NCL_SATORA_MAX_FUNDING_WINDOW_S) {
    throw new NclVerificationError(
      'satora_funding_window',
      'NclOpenIntentV1 deadline exceeds Satora funding acceptance window',
    )
  }
  if (
    !Number.isSafeInteger(input.vhtlcRefundLocktimeSec) ||
    input.vhtlcRefundLocktimeSec - input.nowSec > NCL_SATORA_MAX_VHTLC_REFUND_LOCKTIME_S
  ) {
    throw new NclVerificationError('satora_locktime_too_long', 'Satora VHTLC refund locktime exceeds 7-day maximum')
  }
  if (quote.deadline + NCL_SATORA_MIN_INTENT_TO_VHTLC_MARGIN_S >= input.vhtlcRefundLocktimeSec) {
    throw new NclVerificationError(
      'satora_locktime_short',
      'Satora VHTLC refund locktime does not safely outlast NclOpenIntentV1 deadline',
    )
  }
  if (input.evmRefundLocktimeSec !== undefined && input.vhtlcRefundLocktimeSec <= input.evmRefundLocktimeSec) {
    throw new NclVerificationError(
      'satora_evm_locktime',
      'Satora VHTLC refund locktime must exceed Arbitrum HTLC refund locktime',
    )
  }
  const requiredCoinExpirySec = input.vhtlcRefundLocktimeSec + NCL_SATORA_MIN_COIN_EXPIRY_MARGIN_S
  if ((quote.minCoinExpiry ?? 0) < requiredCoinExpirySec) {
    throw new NclVerificationError(
      'min_coin_expiry_short',
      'quote min_coin_expiry does not cover Satora VHTLC refund locktime + margin',
    )
  }
  if (!input.fundingCoins || input.fundingCoins.length === 0) {
    throw new NclVerificationError(
      'funding_coins_required',
      'Satora USD payout requires explicit funding coins with known expiry before funding',
    )
  }
  let fundingTotal = BigInt(0)
  for (const coin of input.fundingCoins) {
    if (coin.expiresAtSec === undefined || !Number.isFinite(coin.expiresAtSec)) {
      throw new NclVerificationError(
        'funding_coin_missing_expiry',
        'wallet coin is missing expiry; renew VTXOs before funding a chained Satora loan',
      )
    }
    if (coin.expiresAtSec < requiredCoinExpirySec) {
      throw new NclVerificationError(
        'funding_coin_expires_early',
        'wallet coin expires before Satora VHTLC refund locktime + margin; renew VTXOs first',
      )
    }
    fundingTotal += coin.valueSats
  }
  if (fundingTotal < quote.btcNotionalSats) {
    throw new NclVerificationError('funding_coins_short', 'eligible funding coins do not cover locked Bitcoin amount')
  }
  return { requiredCoinExpirySec }
}

export interface NclWireExitQuote {
  program_version?: string
  genesis_txid?: string
  quote_id: string | null
  mm_id: string
  series_id: string
  symbol?: string
  status?: string
  preview: boolean
  mode: 'cashless' | 'usd_repay'
  btc_notional_sats: string
  net_btc_out_sats: string
  repay_usd_cents: string | null
  repay_usd_units: string | null
  repay_asset_id: string | null
  user_pk?: string
  user_payout_key?: string
  intent_address?: string
  intent_pk_script?: string
  deadline?: number
  valid_until: number
  exit_delay?: number
  fill_txid?: string | null
}

export interface VerifiedNclExitQuote {
  programVersion: typeof NCL_V1_PROGRAM_VERSION
  genesisTxid: string
  deskUrl: string
  quoteId: string
  mmId: string
  seriesId: string
  mode: 'cashless' | 'usd_repay'
  btcNotionalSats: bigint
  netBtcOutSats: bigint
  repayUsdCents: bigint | null
  repayUsdUnits: bigint | null
  repayAssetId: string | null
  userPkHex: string
  userPayoutKeyHex: string
  intentAddress: string
  intentPkScriptHex: string
  deadline: number
  validUntil: number
  exitDelay: bigint
  script: InstanceType<typeof arkade.ArkadeProgramScript>
}

export const bindNclExitIntentClient = (params: {
  network: SovereignNetwork
  userPk: Uint8Array
  userPayoutKey?: Uint8Array
  minBtcOut: bigint
  deadline: bigint
  serverKey: Uint8Array
  emulatorKey: Uint8Array
  exit?: bigint
}): {
  intentAddress: string
  intentPkScript: Uint8Array
  userPkScript: Uint8Array
  script: InstanceType<typeof arkade.ArkadeProgramScript>
} => {
  const serverKey = xOnlyBytes(params.serverKey)
  const userPk = xOnlyBytes(params.userPk)
  const exit = params.exit ?? NCL_DEFAULT_EXIT_S
  const user = params.userPayoutKey ? directPayout(params.userPayoutKey) : payoutVtxo(userPk, serverKey, exit)
  const args: Record<string, bigint | Uint8Array> = {
    userPk,
    ...scriptArg('userScript', user.tweakedPublicKey),
    minBtcOut: params.minBtcOut,
    deadline: params.deadline,
    exit: exitSequence(exit),
    server: serverKey,
  }
  const script = new arkade.ArkadeProgramScript(nclExitIntentProgram(), args, {
    serverKey,
    emulatorKey: params.emulatorKey,
  })
  return {
    intentAddress: addressOfProgram(script, serverKey, hrpForSovereignNetwork(params.network)),
    intentPkScript: script.pkScript,
    userPkScript: user.pkScript,
    script,
  }
}

export const bindAndVerifyNclExitQuote = (input: {
  deskUrl: string
  wire: NclWireExitQuote
  series: BoundNclSeriesClient
  expectedMode: 'cashless' | 'usd_repay'
  expectedBtcNotionalSats: bigint
  userPkHex: string
  userPayoutKeyHex?: string
  serverKeyHex: string
  pinnedEmulatorKeyHex: string
  nowSec: number
  requireExplicitProgramVersion?: boolean
}): VerifiedNclExitQuote => {
  const { wire, series } = input
  assertV1ProgramVersion(series.programVersion, { requireExplicit: true })
  assertV1ProgramVersion(wire.program_version, { requireExplicit: input.requireExplicitProgramVersion })
  if (wire.genesis_txid !== undefined && wire.genesis_txid.trim().toLowerCase() !== series.genesisTxid) {
    throw new NclVerificationError('genesis_mismatch', 'exit quote genesis_txid mismatch against verified series')
  }
  if (wire.preview || !wire.quote_id || !HEX64_RE.test(wire.quote_id.toLowerCase())) {
    throw new NclVerificationError('invalid_quote_id', 'expected firm exit quote with 64-hex quote_id')
  }
  if (wire.series_id.toLowerCase() !== series.seriesId) {
    throw new NclVerificationError('series_mismatch', 'exit quote series_id mismatch')
  }
  if (wire.mode !== input.expectedMode) {
    throw new NclVerificationError('mode_mismatch', `expected mode ${input.expectedMode}, got ${wire.mode}`)
  }
  const btcNotionalSats = BigInt(wire.btc_notional_sats)
  if (btcNotionalSats !== input.expectedBtcNotionalSats) {
    throw new NclVerificationError('notional_mismatch', 'exit quote btc_notional_sats mismatch')
  }
  const netBtcOutSats = BigInt(wire.net_btc_out_sats)
  if (netBtcOutSats <= NCL_DUST_SATS || netBtcOutSats > NCL_Q_MAX) {
    throw new NclVerificationError('invalid_btc_out', `net_btc_out_sats out of range: ${netBtcOutSats}`)
  }
  if (wire.mode === 'usd_repay' && netBtcOutSats !== btcNotionalSats) {
    throw new NclVerificationError('invalid_repay_btc', 'usd_repay exit must return 100% of btc_notional_sats')
  }
  if (wire.mode === 'usd_repay' && (!wire.repay_usd_cents || !wire.repay_usd_units || !wire.repay_asset_id)) {
    throw new NclVerificationError('invalid_repay_usd', 'usd_repay exit quote missing repay USD terms')
  }
  const deadline = wire.deadline ?? wire.valid_until
  if (
    !Number.isSafeInteger(deadline) ||
    deadline <= input.nowSec ||
    deadline > input.nowSec + NCL_MAX_INTENT_DEADLINE_S
  ) {
    throw new NclVerificationError('invalid_deadline', `exit deadline ${deadline} outside (now, now + 10m]`)
  }
  const exitDelay = BigInt(wire.exit_delay ?? Number(NCL_DEFAULT_EXIT_S))

  const bound = bindNclExitIntentClient({
    network: series.network,
    userPk: hexToBytes(input.userPkHex),
    ...(input.userPayoutKeyHex ? { userPayoutKey: hexToBytes(input.userPayoutKeyHex) } : {}),
    minBtcOut: netBtcOutSats,
    deadline: BigInt(deadline),
    serverKey: hexToBytes(input.serverKeyHex),
    emulatorKey: hexToBytes(input.pinnedEmulatorKeyHex),
    exit: exitDelay,
  })
  const derivedPkScriptHex = bytesToHex(bound.intentPkScript)
  if (!wire.intent_address || wire.intent_address !== bound.intentAddress) {
    throw new NclVerificationError(
      'exit_address_mismatch',
      'desk exit intent_address failed local Taproot verification',
    )
  }
  if (!wire.intent_pk_script || wire.intent_pk_script.toLowerCase() !== derivedPkScriptHex) {
    throw new NclVerificationError(
      'exit_script_mismatch',
      'desk exit intent_pk_script failed local Taproot verification',
    )
  }

  return {
    programVersion: NCL_V1_PROGRAM_VERSION,
    genesisTxid: series.genesisTxid,
    deskUrl: input.deskUrl,
    quoteId: wire.quote_id.toLowerCase(),
    mmId: wire.mm_id,
    seriesId: series.seriesId,
    mode: wire.mode,
    btcNotionalSats,
    netBtcOutSats,
    repayUsdCents: wire.repay_usd_cents ? BigInt(wire.repay_usd_cents) : null,
    repayUsdUnits: wire.repay_usd_units ? BigInt(wire.repay_usd_units) : null,
    repayAssetId: wire.repay_asset_id,
    userPkHex: input.userPkHex.toLowerCase(),
    userPayoutKeyHex: bytesToHex(bound.userPkScript.subarray(2)),
    intentAddress: bound.intentAddress,
    intentPkScriptHex: derivedPkScriptHex,
    deadline,
    validUntil: wire.valid_until,
    exitDelay,
    script: bound.script,
  }
}

// -----------------------------------------------------------------------------
// Multi-MM Competitive Quote Ranking (strict exact-request filtering - M2)
// -----------------------------------------------------------------------------

export interface RankableOpenQuote {
  mmId: string
  seriesId: string
  loanAmountCents: bigint
  btcNotionalSats: bigint
  validUntil: number
}

export const rankNclOpenQuotes = <T extends RankableOpenQuote>(
  quotes: readonly T[],
  target: { seriesId: string; loanAmountCents: bigint; nowSec: number },
): T[] =>
  quotes
    .filter(
      (q) =>
        q.seriesId === target.seriesId &&
        q.loanAmountCents === target.loanAmountCents &&
        q.validUntil > target.nowSec &&
        q.btcNotionalSats >= NCL_MIN_MINT_SATS &&
        q.btcNotionalSats <= NCL_Q_MAX,
    )
    .sort((a, b) => {
      if (a.btcNotionalSats !== b.btcNotionalSats) return a.btcNotionalSats < b.btcNotionalSats ? -1 : 1
      if (a.validUntil !== b.validUntil) return b.validUntil - a.validUntil
      return a.mmId.localeCompare(b.mmId)
    })

export interface RankableCashlessExitQuote {
  mmId: string
  seriesId: string
  btcNotionalSats: bigint
  netBtcOutSats: bigint
  validUntil: number
}

export const rankNclCashlessExitQuotes = <T extends RankableCashlessExitQuote>(
  quotes: readonly T[],
  target: { seriesId: string; btcNotionalSats: bigint; nowSec: number },
): T[] =>
  quotes
    .filter(
      (q) =>
        q.seriesId === target.seriesId &&
        q.btcNotionalSats === target.btcNotionalSats &&
        q.validUntil > target.nowSec &&
        q.netBtcOutSats > NCL_DUST_SATS &&
        q.netBtcOutSats <= NCL_Q_MAX,
    )
    .sort((a, b) => {
      if (a.netBtcOutSats !== b.netBtcOutSats) return a.netBtcOutSats > b.netBtcOutSats ? -1 : 1
      if (a.validUntil !== b.validUntil) return b.validUntil - a.validUntil
      return a.mmId.localeCompare(b.mmId)
    })

export interface RankableUsdRepayQuote {
  mmId: string
  seriesId: string
  btcNotionalSats: bigint
  repayUsdCents: bigint
  validUntil: number
}

export const rankNclUsdRepayQuotes = <T extends RankableUsdRepayQuote>(
  quotes: readonly T[],
  target: { seriesId: string; btcNotionalSats: bigint; nowSec: number },
): T[] =>
  quotes
    .filter(
      (q) =>
        q.seriesId === target.seriesId &&
        q.btcNotionalSats === target.btcNotionalSats &&
        q.validUntil > target.nowSec &&
        q.repayUsdCents > BigInt(0),
    )
    .sort((a, b) => {
      if (a.repayUsdCents !== b.repayUsdCents) return a.repayUsdCents < b.repayUsdCents ? -1 : 1
      if (a.validUntil !== b.validUntil) return b.validUntil - a.validUntil
      return a.mmId.localeCompare(b.mmId)
    })

// -----------------------------------------------------------------------------
// Pinned DIA EIP-712 + 2-of-3 Oracle Quorum Verification
// -----------------------------------------------------------------------------

export interface VerifiedNclOracleFixing {
  expiry: number
  cents: bigint
  price: bigint
  time: number
  nonce: bigint
  intentExpiry: number
  sig: Uint8Array
  diaKey: number
  oracleSig: Uint8Array
  oraclePk: Uint8Array
  oraclePkHex: string
}

export interface NclQuorumFixing {
  fixing: VerifiedNclOracleFixing
  oracleIdx1: 0 | 1 | 2
  oracleSig1: Uint8Array
  oracleIdx2: 0 | 1 | 2
  oracleSig2: Uint8Array
}

export const diaCentsOf = (price18: bigint): bigint => {
  if (price18 <= BigInt(0)) throw new Error('nonpositive DIA price')
  const q = price18 / DIA_SCALE
  const r = price18 % DIA_SCALE
  const cents = r >= DIA_HALF ? q + BigInt(1) : q
  if (cents <= BigInt(0) || cents > NCL_PRICE_MAX) throw new Error('DIA price out of range')
  return cents
}

export const diaIntentDigest = (intent: {
  price: bigint
  time: number
  nonce: bigint
  intentExpiry: number
}): Uint8Array => {
  const body = concatBytes(
    DIA_TYPEHASH,
    DIA_INTENT_TYPE,
    DIA_VERSION,
    abiWord(BigInt(1050)),
    abiWord(intent.nonce),
    abiWord(BigInt(intent.intentExpiry)),
    DIA_SYMBOL,
    abiWord(intent.price),
    abiWord(BigInt(intent.time)),
    DIA_SOURCE,
  )
  return keccak_256(concatBytes(Uint8Array.of(0x19, 0x01), DIA_DOMAIN, keccak_256(body)))
}

export const btcUsdFixDigest = (input: { expiry: bigint; cents: bigint; time: bigint }): Uint8Array =>
  sha256(concatBytes(FIX_DOMAIN, le64(input.expiry), le64(input.cents), le64(input.time)))

export const resolvePinnedDiaKeyIndex = (intent: {
  price: bigint
  time: number
  nonce: bigint
  intentExpiry: number
  sig: Uint8Array
}): number => {
  if (intent.sig.length !== 64) return -1
  const digest = diaIntentDigest(intent)
  for (let i = 0; i < NCL_DIA_PUBKEYS.length; i++) {
    const pub = NCL_DIA_PUBKEYS[i]!.subarray(1)
    try {
      if (secp256k1.verify(intent.sig, digest, pub, { prehash: false, lowS: true }) === true) return i
    } catch {
      continue
    }
  }
  return -1
}

/** Parse and cryptographically verify a fixing payload from `GET /api/fixing?expiry=<E>` against a pinned oracle key. */
export const parseNclOracleFixing = (body: unknown, expectedOraclePkHex: string): VerifiedNclOracleFixing | null => {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null
  const root = body as Record<string, unknown>
  const expiry =
    typeof root.expiry === 'number' && Number.isSafeInteger(root.expiry) && root.expiry > 1800 ? root.expiry : null
  const time = typeof root.time === 'number' && Number.isSafeInteger(root.time) && root.time > 0 ? root.time : null
  const intentExpiry =
    typeof root.intentExpiry === 'number' && Number.isSafeInteger(root.intentExpiry) ? root.intentExpiry : null
  const rawStr = typeof root.raw === 'string' && /^[0-9]+$/.test(root.raw) ? root.raw : null
  const nonceStr = typeof root.nonce === 'string' && /^[0-9]+$/.test(root.nonce) ? root.nonce : null
  const sigHex = typeof root.sig === 'string' && /^[0-9a-fA-F]{128}$/.test(root.sig) ? root.sig.toLowerCase() : null
  const oracleSigHex =
    typeof root.oracleSig === 'string' && /^[0-9a-fA-F]{128}$/.test(root.oracleSig)
      ? root.oracleSig.toLowerCase()
      : null
  const oraclePkHex =
    typeof root.oraclePk === 'string' && HEX64_RE.test(root.oraclePk.toLowerCase()) ? root.oraclePk.toLowerCase() : null
  if (
    expiry === null ||
    time === null ||
    intentExpiry === null ||
    !rawStr ||
    !nonceStr ||
    !sigHex ||
    !oracleSigHex ||
    !oraclePkHex
  ) {
    return null
  }
  if (oraclePkHex !== expectedOraclePkHex.trim().toLowerCase()) return null
  if (time < expiry || time > expiry + NCL_FIX_EXPIRY_LAG_S) return null

  const price = BigInt(rawStr)
  const nonce = BigInt(nonceStr)
  let cents: bigint
  try {
    cents = diaCentsOf(price)
  } catch {
    return null
  }
  const sig = hexToBytes(sigHex)
  const diaKey = resolvePinnedDiaKeyIndex({ price, time, nonce, intentExpiry, sig })
  if (diaKey < 0) return null

  const oracleSig = hexToBytes(oracleSigHex)
  const oraclePk = hexToBytes(oraclePkHex)
  const fixDigest = btcUsdFixDigest({ expiry: BigInt(expiry), cents, time: BigInt(time) })
  if (!schnorr.verify(oracleSig, fixDigest, oraclePk)) return null

  return { expiry, cents, price, time, nonce, intentExpiry, sig, diaKey, oracleSig, oraclePk, oraclePkHex }
}

/** Select the first agreeing 2-of-3 ordered quorum pair (`idx1 < idx2`) over the exact same DIA print. */
export const selectNclQuorumFixing = (
  fixingsBySlot: readonly (VerifiedNclOracleFixing | null | undefined)[],
  expectedOraclePksHex: readonly [string, string, string],
): NclQuorumFixing | null => {
  const slots: (VerifiedNclOracleFixing | null)[] = [null, null, null]
  for (let i = 0; i < 3; i++) {
    const f = fixingsBySlot[i]
    if (f && f.oraclePkHex === expectedOraclePksHex[i]!.trim().toLowerCase()) slots[i] = f
  }
  const same = (a: VerifiedNclOracleFixing, b: VerifiedNclOracleFixing) =>
    a.expiry === b.expiry &&
    a.cents === b.cents &&
    a.time === b.time &&
    a.price === b.price &&
    a.nonce === b.nonce &&
    a.intentExpiry === b.intentExpiry &&
    bytesToHex(a.sig) === bytesToHex(b.sig)

  const pairs: readonly [0 | 1 | 2, 0 | 1 | 2][] = [
    [0, 1],
    [0, 2],
    [1, 2],
  ]
  for (const [i, j] of pairs) {
    const a = slots[i]
    const b = slots[j]
    if (a && b && same(a, b)) {
      return { fixing: a, oracleIdx1: i, oracleSig1: a.oracleSig, oracleIdx2: j, oracleSig2: b.oracleSig }
    }
  }
  return null
}

// -----------------------------------------------------------------------------
// Persisted Wallet NCL Position Record
// -----------------------------------------------------------------------------

export type NclPositionStatus =
  | 'funding_attempted'
  | 'open'
  | 'exiting'
  | 'exited'
  | 'redeemed'
  | 'cancelling'
  | 'cancelled'
  | 'recovery_needed'

export interface NclPositionRecord {
  /** Primary key (`quoteId` of the opening quote, or `discovered:<seriesId>` for wallet-scanned tokens). */
  id: string
  /** Explicit program version (`ncl_v1` or `series_native_v1`); missing only on legacy pre-versioning V1 rows. */
  programVersion?: NclProgramVersion
  seriesId: string
  symbol: string
  network: SovereignNetwork
  deskUrl: string
  mmId: string
  payoutRail: 'btc' | 'usd'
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
  status: NclPositionStatus
  /** Linked Satora Arbitrum USDC swap ID when Rail A BTC fills atomically into a Satora VHTLC. */
  swapId?: string
  /** Expected net USDC target amount in 6-decimal base units for a Satora-bridged loan. */
  satoraTargetUsdc?: string
  fundingTxid?: string
  fillTxid?: string
  exitQuoteId?: string
  exitIntentAddress?: string
  exitIntentPkScriptHex?: string
  exitDeadline?: number
  exitMode?: 'cashless' | 'usd_repay'
  exitMinBtcOutSats?: string
  exitTxid?: string
  redeemTxid?: string
  redeemPayoutSats?: string
  /** The 2-of-3 quorum closing price the redemption settled at (cents per Bitcoin). */
  redeemSettlementCents?: string
  cancelTxid?: string
  error?: string
  createdAt: number
  updatedAt: number
}

export const isNclTerminalStatus = (status: NclPositionStatus): boolean =>
  status === 'exited' || status === 'redeemed' || status === 'cancelled'
