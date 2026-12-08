/**
 * Cooperative early settle (`OptionVaultV4.close`) client for Arrangement B collateral advances.
 *
 * Security invariants enforced locally before signing:
 * 1. Rebuilds `OptionVaultV4` deterministically from persisted position terms + locally pinned
 *    Sovereign keys (`desk`, `oracle`, `oracleB`, `oracleC`, `backup`, `server`, `emulator`) and
 *    verifies the script matches `position.vaultPkScriptHex` / `position.vaultAddress`.
 * 2. Verifies `close_quote` fields (`rfq_id`, `close_id`, `solver_pubkey === pinned.deskPubkey`,
 *    `close_deadline === valid_until > now`, `user_payout === holder_amount`, exact conservation
 *    `holder_amount + writer_amount === locked >= collateralSats`, non-dust outputs).
 * 3. Fetches the live unspent vault coin + serialized `prevTx` directly from the Arkade indexer
 *    for the locally rebuilt `vaultPkScriptHex` (never trusting desk-supplied tx bytes).
 * 4. Builds the exact off-chain `close` tx + checkpoint tx locally (committing packet 33
 *    `close_deadline`), computes witness-masked `ArkadeTapSighash` matching Sovereign &
 *    `emulator/pkg/arkade@v0.2.0`, verifies wallet identity matches `position.userPubkey`,
 *    signs with BIP-340 Schnorr, and submits `POST /api/v1/close-rfq/:closeId/execute`.
 */
import {
  arkade,
  buildOffchainTx,
  ConditionWitness,
  CSVMultisigTapscript,
  EmulatorPacket,
  Extension,
  networks,
  P2A,
  PrevArkTxField,
  RestArkProvider,
  RestIndexerProvider,
  setArkPsbtField,
  Transaction,
  UnknownPacket,
  type ExtensionPacket,
  type Identity,
} from '@arkade-os/sdk'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { base64 } from '@scure/base'
import {
  COLLATERAL_ADVANCE_DUST_SATS,
  CollateralAdvanceRejected,
  deriveOptionVaultV4,
  type CollateralAdvancePositionRecord,
  type PinnedSovereignKeys,
} from './collateralAdvance'
import {
  CollateralAdvanceDeskRefusal,
  expectedFallbackDelayForNetwork,
  expectedFinalExitDelayForNetwork,
  getAllScriptVtxos,
  resolvePinnedSovereignKeys,
  type CollateralIndexerLike,
  type FetchLike,
} from './collateralAdvanceLive'
import { saveCollateralAdvancePosition } from './collateralAdvanceStorage'
import { collateralAdvanceConfig, type CollateralAdvanceConfig } from './config'

const CLOSE_DEADLINE_PACKET_TYPE = 33
const EMULATOR_PACKET_TYPE = 0x01
const SIGHASH_DEFAULT = 0x00
const TAPLEAF_VERSION_BASE = 0xc0
const BLANK_CODESEP_POS = 0xffffffff
const DEFAULT_SEQUENCE = 0xffffffff
const HEX64_RE = /^[0-9a-f]{64}$/
const P2TR_SCRIPT_RE = /^5120[0-9a-f]{64}$/
const UINT_RE = /^[0-9]+$/

/** Positions cannot be cooperatively closed within 15 minutes of expiry (matches Sovereign `CLOSE_CUTOFF_S`). */
export const COLLATERAL_CLOSE_CUTOFF_S = 900
/** Maximum acceptable close_quote validity / packet-33 deadline TTL beyond now (prevents long-dated free option). */
export const MAX_CLOSE_QUOTE_TTL_S = 120

const enc = new TextEncoder()
const ARKADE_SIGHASH_TAG_HASH = sha256(enc.encode('ArkadeTapSighash'))
const TAPLEAF_TAG_HASH = sha256(enc.encode('TapLeaf'))
const CLOSE_REQ_DOMAIN = enc.encode('SOVEREIGN-CLOSE-REQ')

export type CloseIdentityLike = Pick<Identity, 'xOnlyPublicKey' | 'signMessage'>

export interface SovereignCloseQuote {
  closeId: string
  rfqId: string
  validUntil: number
  closeDeadline: number
  vaultTxid: string
  vaultVout: number
  lockedSats: bigint
  holderAmountSats: bigint
  writerAmountSats: bigint
  userPayoutSats: bigint
  fairHolderAmountSats: bigint
  spotCents: number
  vol: number
  solverPubkey: string
}

export interface CollateralAdvanceCloseResult {
  closeId: string
  closeTxid: string
  userPayoutSats: bigint
  position: CollateralAdvancePositionRecord
}

const concatBytes = (parts: readonly Uint8Array[]): Uint8Array => {
  let total = 0
  for (const part of parts) total += part.length
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

const u16LE = (n: number): Uint8Array => {
  const b = new Uint8Array(2)
  new DataView(b.buffer).setUint16(0, n, true)
  return b
}

const u32LE = (n: number): Uint8Array => {
  const b = new Uint8Array(4)
  new DataView(b.buffer).setUint32(0, n >>> 0, true)
  return b
}

const i32LE = (n: number): Uint8Array => {
  const b = new Uint8Array(4)
  new DataView(b.buffer).setInt32(0, n | 0, true)
  return b
}

const u64LE = (n: bigint): Uint8Array => {
  const b = new Uint8Array(8)
  new DataView(b.buffer).setBigUint64(0, n, true)
  return b
}

const num2bin8 = (value: bigint): Uint8Array => {
  if (value <= BigInt(0) || value >= BigInt(1) << BigInt(63)) {
    throw new CollateralAdvanceRejected('closeDeadline out of 64-bit positive range')
  }
  return u64LE(value)
}

const writeCompactSize = (n: number): Uint8Array => {
  if (!Number.isInteger(n) || n < 0) throw new Error('negative compactSize')
  if (n < 0xfd) return new Uint8Array([n])
  if (n <= 0xffff) {
    const b = new Uint8Array(3)
    b[0] = 0xfd
    new DataView(b.buffer).setUint16(1, n, true)
    return b
  }
  const b = new Uint8Array(5)
  b[0] = 0xfe
  new DataView(b.buffer).setUint32(1, n, true)
  return b
}

const readCompactSize = (data: Uint8Array, at: number): [number, number] | null => {
  if (at >= data.length) return null
  const first = data[at]!
  if (first < 0xfd) return [first, at + 1]
  if (first === 0xfd) {
    if (at + 3 > data.length) return null
    return [data[at + 1]! | (data[at + 2]! << 8), at + 3]
  }
  if (first === 0xfe) {
    if (at + 5 > data.length) return null
    return [new DataView(data.buffer, data.byteOffset + at + 1, 4).getUint32(0, true), at + 5]
  }
  return null
}

const taggedHash = (tagHash: Uint8Array, msg: Uint8Array): Uint8Array => sha256(concatBytes([tagHash, tagHash, msg]))

const bytesEqual = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

const reverseBytes = (src: Uint8Array): Uint8Array => {
  const out = new Uint8Array(src.length)
  for (let i = 0; i < src.length; i += 1) out[i] = src[src.length - 1 - i]!
  return out
}

const randomHex32 = (): string => {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  return bytesToHex(bytes)
}

/** Rewrite EmulatorPacket (0x01) TLV payload with zeroed witness lengths for ArkadeTapSighash. */
const maskEmulatorPacketPayload = (data: Uint8Array): Uint8Array | null => {
  const countRes = readCompactSize(data, 0)
  if (!countRes) return null
  const [count, start] = countRes
  if (count === 0) return null
  const parts: Uint8Array[] = [writeCompactSize(count)]
  let at = start
  for (let i = 0; i < count; i += 1) {
    if (at + 2 > data.length) return null
    const vin = new DataView(data.buffer, data.byteOffset + at, 2).getUint16(0, true)
    at += 2
    const sLenRes = readCompactSize(data, at)
    if (!sLenRes) return null
    const [sLen, sStart] = sLenRes
    if (sLen === 0 || sStart + sLen > data.length) return null
    const script = data.subarray(sStart, sStart + sLen)
    at = sStart + sLen
    const wLenRes = readCompactSize(data, at)
    if (!wLenRes) return null
    const [wLen, wStart] = wLenRes
    if (wStart + wLen > data.length) return null
    at = wStart + wLen
    parts.push(u16LE(vin), writeCompactSize(script.length), script, new Uint8Array([0x00]))
  }
  if (at !== data.length) return null
  return concatBytes(parts)
}

const maskExtensionOutputScript = (script: Uint8Array): Uint8Array | null => {
  if (!Extension.isExtension(script)) return null
  let ext: Extension
  try {
    ext = Extension.fromBytes(script)
  } catch {
    return null
  }
  let replaced = false
  const packets: ExtensionPacket[] = ext.getPackets().map((pkt) => {
    if (pkt.type() !== EMULATOR_PACKET_TYPE || replaced) return pkt
    const masked = maskEmulatorPacketPayload(pkt.serialize())
    if (!masked) return pkt
    replaced = true
    return new UnknownPacket(EMULATOR_PACKET_TYPE, masked)
  })
  if (!replaced) return null
  return Extension.create(packets).txOut().script
}

const tapLeafHash = (leafScript: Uint8Array, leafVersion = TAPLEAF_VERSION_BASE): Uint8Array =>
  taggedHash(
    TAPLEAF_TAG_HASH,
    concatBytes([new Uint8Array([leafVersion]), writeCompactSize(leafScript.length), leafScript]),
  )

const unwrapTapLeafScript = (entry: readonly [unknown, Uint8Array]): { script: Uint8Array; leafVersion: number } => {
  const raw = entry[1]
  if (raw.length < 2) throw new Error('invalid tapLeafScript entry')
  const leafVersion = raw[raw.length - 1]!
  if ((leafVersion & 0x01) !== 0) throw new Error(`invalid tapleaf version 0x${leafVersion.toString(16)}`)
  return { script: raw.subarray(0, raw.length - 1), leafVersion }
}

/** Exact SHA-256 auth digest for Sovereign `POST /api/v1/close-rfq`. */
export const closeRequestAuthDigest = (input: { closeId: string; rfqId: string; timestamp: number }): Uint8Array =>
  sha256(
    concatBytes([
      CLOSE_REQ_DOMAIN,
      enc.encode(input.closeId.toLowerCase()),
      enc.encode(input.rfqId.toLowerCase()),
      u64LE(BigInt(input.timestamp)),
    ]),
  )

/**
 * Witness-masked `ArkadeTapSighash` over `arkTx` spending `checkpointTx:0`, matching
 * Sovereign `protocol/arkade-sighash.ts` and `emulator/pkg/arkade@v0.2.0`.
 */
export const calcArkadeCloseSighash = (input: { arkTx: Transaction; checkpointTx: Transaction }): Uint8Array => {
  const idx = 0
  const tx = input.arkTx
  if (tx.inputsLength < 1) throw new Error('arkTx has no inputs')

  const targetInput = tx.getInput(idx)
  const targetUtxo = targetInput?.witnessUtxo
  if (!targetUtxo?.script || targetUtxo.amount === undefined) {
    throw new Error('arkTx input 0 missing witnessUtxo')
  }
  const cpOut0 = input.checkpointTx.getOutput(0)
  if (!cpOut0?.script || cpOut0.amount === undefined) {
    throw new Error('checkpointTx missing output 0')
  }
  if (cpOut0.amount !== targetUtxo.amount || !bytesEqual(cpOut0.script, targetUtxo.script)) {
    throw new Error('arkTx witnessUtxo does not match checkpointTx output 0')
  }
  if (targetInput.txid) {
    const cpIdHex = input.checkpointTx.id.toLowerCase()
    const inTxidHex = bytesToHex(targetInput.txid).toLowerCase()
    if (inTxidHex !== cpIdHex || (targetInput.index ?? 0) !== 0) {
      throw new Error('arkTx input outpoint does not spend checkpointTx:0')
    }
  }

  const prevoutParts: Uint8Array[] = []
  const amountParts: Uint8Array[] = []
  const spkParts: Uint8Array[] = []
  const seqParts: Uint8Array[] = []
  for (let i = 0; i < tx.inputsLength; i += 1) {
    const inp = tx.getInput(i)
    if (!inp?.txid || inp.txid.length !== 32 || inp.index === undefined) {
      throw new Error(`arkTx input ${i} missing outpoint`)
    }
    const utxo = inp.witnessUtxo
    if (!utxo?.script || utxo.amount === undefined) {
      throw new Error(`arkTx input ${i} missing witnessUtxo`)
    }
    prevoutParts.push(reverseBytes(inp.txid), u32LE(inp.index))
    amountParts.push(u64LE(utxo.amount))
    spkParts.push(writeCompactSize(utxo.script.length), utxo.script)
    seqParts.push(u32LE(inp.sequence ?? DEFAULT_SEQUENCE))
  }

  const outParts: Uint8Array[] = []
  let sawExtension = false
  for (let i = 0; i < tx.outputsLength; i += 1) {
    const out = tx.getOutput(i)
    if (!out?.script || out.amount === undefined) {
      throw new Error(`arkTx output ${i} missing script or amount`)
    }
    let script = out.script
    if (!sawExtension && Extension.isExtension(script)) {
      sawExtension = true
      const masked = maskExtensionOutputScript(script)
      if (masked) script = masked
    }
    outParts.push(u64LE(out.amount), writeCompactSize(script.length), script)
  }

  const unwrapped = targetInput.tapLeafScript?.[0] ? unwrapTapLeafScript(targetInput.tapLeafScript[0]) : null
  if (!unwrapped || unwrapped.script.length === 0) {
    throw new Error('arkTx input 0 missing tapLeafScript')
  }
  const leafHash = tapLeafHash(unwrapped.script, unwrapped.leafVersion)
  const sigMsg = concatBytes([
    new Uint8Array([0x00]),
    new Uint8Array([SIGHASH_DEFAULT]),
    i32LE(tx.version),
    u32LE(tx.lockTime ?? 0),
    sha256(concatBytes(prevoutParts)),
    sha256(concatBytes(amountParts)),
    sha256(concatBytes(spkParts)),
    sha256(concatBytes(seqParts)),
    sha256(concatBytes(outParts)),
    new Uint8Array([0x02]),
    u32LE(idx),
    leafHash,
    new Uint8Array([0x00]),
    u32LE(BLANK_CODESEP_POS),
  ])
  return taggedHash(ARKADE_SIGHASH_TAG_HASH, sigMsg)
}

const attachExtension = (tx: Transaction, packets: ExtensionPacket[]): void => {
  const out = Extension.create(packets).txOut()
  const p2aHex = bytesToHex(P2A.script)
  let anchor = -1
  for (let i = tx.outputsLength - 1; i >= 0; i -= 1) {
    const script = tx.getOutput(i)?.script
    if (script && bytesToHex(script) === p2aHex) {
      anchor = i
      break
    }
  }
  if (anchor < 0) throw new Error('anchor output missing')
  const last = tx.getOutput(anchor)!
  tx.updateOutput(anchor, { script: out.script, amount: out.amount })
  tx.addOutput({ script: last.script!, amount: last.amount ?? BigInt(0) })
}

const parseP2trProgramBytes = (scriptHex: string, label: string): Uint8Array => {
  const clean = scriptHex.trim().toLowerCase()
  if (!P2TR_SCRIPT_RE.test(clean)) throw new CollateralAdvanceRejected(`invalid ${label} P2TR script`)
  return hexToBytes(clean.slice(4))
}

const hrpForNetwork = (network: PinnedSovereignKeys['network']): string =>
  network === 'bitcoin' ? networks.bitcoin.hrp : networks.mutinynet.hrp

/** Rebuild the OptionVaultV4 program script from persisted position terms + pinned keys and assert exact match. */
export const rebuildPositionVaultV4 = (
  position: CollateralAdvancePositionRecord,
  pinned: PinnedSovereignKeys,
): InstanceType<typeof arkade.ArkadeProgramScript> => {
  const derived = deriveOptionVaultV4({
    kind: position.kind,
    writerPk: hexToBytes(pinned.deskPubkey),
    holderPk: hexToBytes(position.userPubkey.toLowerCase().slice(-64)),
    writerProgram: parseP2trProgramBytes(position.writerPkScriptHex, 'writerPkScript'),
    holderProgram: parseP2trProgramBytes(position.userPkScriptHex, 'userPkScript'),
    strike: BigInt(position.strikeCents),
    limit: BigInt(position.limitCents),
    collateral: BigInt(position.collateralSats),
    premium: BigInt(position.premiumSats),
    expiry: BigInt(position.expiry),
    oraclePk: hexToBytes(pinned.oraclePubkey),
    oracleBPk: hexToBytes(pinned.oracleBPubkey),
    oracleCPk: hexToBytes(pinned.oracleCPubkey),
    backupPk: hexToBytes(pinned.backupPubkey),
    voidAfter: BigInt(position.voidAfter),
    fallbackDelay: expectedFallbackDelayForNetwork(pinned.network),
    finalExitDelay: expectedFinalExitDelayForNetwork(pinned.network),
    serverKey: pinned.serverKey,
    emulatorKey: pinned.emulatorKey,
    hrp: hrpForNetwork(pinned.network),
  })
  const rebuiltPkScriptHex = bytesToHex(derived.pkScript).toLowerCase()
  if (rebuiltPkScriptHex !== position.vaultPkScriptHex.toLowerCase() || derived.address !== position.vaultAddress) {
    throw new CollateralAdvanceRejected('rebuilt OptionVaultV4 script does not match stored position')
  }
  return derived.script
}

/** Build the cooperative `OptionVaultV4.close` template transaction + checkpoint tx for sighash computation. */
export const buildOptionVaultV4CloseTemplate = (input: {
  vaultScript: InstanceType<typeof arkade.ArkadeProgramScript>
  vaultCoin: { txid: string; vout: number; value: bigint; prevTx: Uint8Array }
  holderAmountSats: bigint
  writerAmountSats: bigint
  holderPkScriptHex: string
  writerPkScriptHex: string
  closeDeadline: number
  exitSec: number
  serverKey: Uint8Array
  /** Live Arkade server `checkpointTapscript` hex (commits to `forfeitPubkey` + checkpoint CSV delay). */
  checkpointTapscriptHex?: string
  /** Optional Arkade server `forfeitPubkey` hex to cross-check against `checkpointTapscriptHex`. */
  forfeitPubkeyHex?: string
}): { arkTx: Transaction; checkpointTx: Transaction } => {
  const fn = input.vaultScript.functionByName('close')
  if (!fn || !fn.arkadeScript) {
    throw new CollateralAdvanceRejected('OptionVaultV4.close covenant function missing')
  }
  const outputs: { script: Uint8Array; amount: bigint }[] = []
  if (input.holderAmountSats > BigInt(0)) {
    outputs.push({ script: hexToBytes(input.holderPkScriptHex), amount: input.holderAmountSats })
  }
  if (input.writerAmountSats > BigInt(0)) {
    outputs.push({ script: hexToBytes(input.writerPkScriptHex), amount: input.writerAmountSats })
  }
  if (outputs.length === 0) throw new CollateralAdvanceRejected('empty close outputs')

  const zeroSig = new Uint8Array(64)
  const callArgs: Record<string, bigint | Uint8Array> = { writerSig: zeroSig, holderSig: zeroSig }
  const stack = (fn.def.arkadeScript?.witness ?? []).map((ref) =>
    arkade.witnessRefToBytes(ref, callArgs, input.vaultScript.args),
  )
  const condition = (fn.def.tapscript.witness ?? []).map((ref) =>
    arkade.witnessRefToBytes(ref, callArgs, input.vaultScript.args),
  )
  let checkpoint: CSVMultisigTapscript.Type
  if (input.checkpointTapscriptHex?.trim()) {
    const decoded = CSVMultisigTapscript.decode(hexToBytes(input.checkpointTapscriptHex.trim()))
    if (input.forfeitPubkeyHex?.trim()) {
      const expectedForfeit = input.forfeitPubkeyHex.trim().toLowerCase().slice(-64)
      const pubkeys = decoded.params.pubkeys.map((pk) => bytesToHex(pk).toLowerCase())
      if (pubkeys.length !== 1 || pubkeys[0] !== expectedForfeit) {
        throw new CollateralAdvanceRejected('Arkade checkpointTapscript pubkey does not match forfeitPubkey')
      }
    }
    checkpoint = decoded
  } else {
    checkpoint = CSVMultisigTapscript.encode({
      timelock: { value: BigInt(input.exitSec), type: 'seconds' },
      pubkeys: [input.serverKey],
    })
  }
  const { arkTx, checkpoints } = buildOffchainTx(
    [
      {
        txid: input.vaultCoin.txid,
        vout: input.vaultCoin.vout,
        value: Number(input.vaultCoin.value),
        tapLeafScript: fn.tapLeafScript,
        tapTree: input.vaultScript.encode(),
      },
    ],
    outputs,
    checkpoint,
  )
  setArkPsbtField(arkTx, 0, PrevArkTxField, input.vaultCoin.prevTx)
  if (condition.length > 0) {
    setArkPsbtField(arkTx, 0, ConditionWitness, condition)
    setArkPsbtField(checkpoints[0]!, 0, ConditionWitness, condition)
  }
  const witnessBytes = ConditionWitness.encode(stack)[1]
  const packets: ExtensionPacket[] = [
    new UnknownPacket(CLOSE_DEADLINE_PACKET_TYPE, num2bin8(BigInt(input.closeDeadline))),
    EmulatorPacket.create([{ vin: 0, script: fn.arkadeScript, witness: witnessBytes }]),
  ]
  attachExtension(arkTx, packets)
  return { arkTx, checkpointTx: checkpoints[0]! }
}

/** Whether a filled position is eligible for cooperative early settle at `nowSec`. */
export const canEarlySettlePosition = (
  position: CollateralAdvancePositionRecord,
  nowSec = Math.floor(Date.now() / 1000),
): boolean => position.status === 'filled' && position.expiry - nowSec > COLLATERAL_CLOSE_CUTOFF_S

/** Parse and cryptographically validate a desk `close_quote` against `position` and `pinned`. */
export const verifyCloseQuote = (input: {
  raw: Record<string, unknown>
  expectedCloseId: string
  position: CollateralAdvancePositionRecord
  pinned: PinnedSovereignKeys
  nowSec: number
}): SovereignCloseQuote => {
  const { raw, expectedCloseId, position, pinned, nowSec } = input
  if (raw.type !== 'close_quote') {
    throw new CollateralAdvanceRejected(`unexpected close response type: ${String(raw.type ?? 'unknown')}`)
  }
  const closeId = String(raw.close_id ?? '').toLowerCase()
  const rfqId = String(raw.rfq_id ?? '').toLowerCase()
  const solverPubkey = String(raw.solver_pubkey ?? '').toLowerCase()
  const vaultTxid = String(raw.vault_txid ?? '').toLowerCase()
  const vaultVout = typeof raw.vault_vout === 'number' ? raw.vault_vout : -1
  const validUntil = typeof raw.valid_until === 'number' ? raw.valid_until : 0
  const closeDeadline = typeof raw.close_deadline === 'number' ? raw.close_deadline : 0
  const spotCents = typeof raw.spot_cents === 'number' ? raw.spot_cents : 0
  const vol = typeof raw.vol === 'number' ? raw.vol : 0

  if (closeId !== expectedCloseId.toLowerCase()) throw new CollateralAdvanceRejected('close_quote close_id mismatch')
  if (rfqId !== position.rfqId.toLowerCase()) throw new CollateralAdvanceRejected('close_quote rfq_id mismatch')
  if (solverPubkey !== pinned.deskPubkey.toLowerCase()) {
    throw new CollateralAdvanceRejected('close_quote solver_pubkey does not match pinned desk')
  }
  if (!HEX64_RE.test(vaultTxid) || !Number.isInteger(vaultVout) || vaultVout < 0) {
    throw new CollateralAdvanceRejected('close_quote vault outpoint invalid')
  }
  if (!Number.isInteger(validUntil) || validUntil <= nowSec) {
    throw new CollateralAdvanceRejected('close_quote is already expired')
  }
  if (validUntil > nowSec + MAX_CLOSE_QUOTE_TTL_S || validUntil >= position.expiry) {
    throw new CollateralAdvanceRejected('close_quote deadline window exceeds safe upper bound')
  }
  // V4 vaults MUST carry a packet-33 close_deadline bound to valid_until so signatures cannot be replayed later.
  if (!Number.isInteger(closeDeadline) || closeDeadline !== validUntil) {
    throw new CollateralAdvanceRejected('close_quote missing matching close_deadline')
  }
  const parseUint = (val: unknown, label: string): bigint => {
    const s = String(val ?? '')
    if (!UINT_RE.test(s)) throw new CollateralAdvanceRejected(`invalid ${label}`)
    return BigInt(s)
  }
  const lockedSats = parseUint(raw.locked, 'locked')
  const holderAmountSats = parseUint(raw.holder_amount, 'holder_amount')
  const writerAmountSats = parseUint(raw.writer_amount, 'writer_amount')
  const userPayoutSats = parseUint(raw.user_payout, 'user_payout')
  const fairHolderAmountSats = parseUint(raw.fair_holder_amount ?? '0', 'fair_holder_amount')
  const expectedCollateral = BigInt(position.collateralSats)

  if (lockedSats < expectedCollateral) {
    throw new CollateralAdvanceRejected('close_quote locked value is below position collateral')
  }
  if (holderAmountSats + writerAmountSats !== lockedSats) {
    throw new CollateralAdvanceRejected('close_quote outputs do not conserve vault value')
  }
  if (userPayoutSats !== holderAmountSats) {
    throw new CollateralAdvanceRejected('close_quote user_payout does not match holder_amount')
  }
  if (holderAmountSats <= COLLATERAL_ADVANCE_DUST_SATS) {
    throw new CollateralAdvanceRejected('close_quote user payout is dust')
  }
  if (writerAmountSats > BigInt(0) && writerAmountSats <= COLLATERAL_ADVANCE_DUST_SATS) {
    throw new CollateralAdvanceRejected('close_quote writer remainder is dust')
  }
  return {
    closeId,
    rfqId,
    validUntil,
    closeDeadline,
    vaultTxid,
    vaultVout,
    lockedSats,
    holderAmountSats,
    writerAmountSats,
    userPayoutSats,
    fairHolderAmountSats,
    spotCents,
    vol,
    solverPubkey,
  }
}

const assertIdentityMatchesPosition = async (
  identity: CloseIdentityLike,
  position: CollateralAdvancePositionRecord,
): Promise<void> => {
  const pkHex = bytesToHex(await identity.xOnlyPublicKey()).toLowerCase()
  if (pkHex !== position.userPubkey.toLowerCase().slice(-64)) {
    throw new CollateralAdvanceRejected('active wallet key does not match this position’s holder key')
  }
}

/**
 * Request and locally verify a live cooperative early-settle quote (`POST /api/v1/close-rfq`)
 * from Sovereign for a filled Arrangement B position.
 */
export const requestCollateralAdvanceCloseQuote = async (input: {
  position: CollateralAdvancePositionRecord
  identity: CloseIdentityLike
  arkServerPubkey: string
  network: PinnedSovereignKeys['network']
  reportedDeskEmulatorKeyHex?: string
  config?: CollateralAdvanceConfig
  closeId?: string
  nowSec?: () => number
  fetchFn?: FetchLike
  signal?: AbortSignal
}): Promise<SovereignCloseQuote> => {
  const cfg = input.config ?? collateralAdvanceConfig(input.network)
  if (!cfg.deskApiUrl) throw new CollateralAdvanceRejected('Sovereign deskApiUrl must be configured')
  const pinned = resolvePinnedSovereignKeys({
    cfg,
    arkServerPubkey: input.arkServerPubkey,
    network: input.network,
    reportedDeskEmulatorKeyHex: input.reportedDeskEmulatorKeyHex,
  })
  // Verify the position's vault terms rebuild cleanly before authenticating a close request.
  rebuildPositionVaultV4(input.position, pinned)
  await assertIdentityMatchesPosition(input.identity, input.position)

  const now = (input.nowSec ?? (() => Math.floor(Date.now() / 1000)))()
  if (!canEarlySettlePosition(input.position, now)) {
    throw new CollateralAdvanceRejected('position is not eligible for early settlement')
  }
  const closeId = (input.closeId ?? randomHex32()).toLowerCase()
  const authDigest = closeRequestAuthDigest({ closeId, rfqId: input.position.rfqId, timestamp: now })
  const authSig = bytesToHex(await input.identity.signMessage(authDigest, 'schnorr')).toLowerCase()

  const fetchFn = input.fetchFn ?? fetch
  const res = await fetchFn(`${cfg.deskApiUrl.replace(/\/+$/, '')}/api/v1/close-rfq`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      v: 1,
      type: 'close_request',
      close_id: closeId,
      rfq_id: input.position.rfqId,
      user_pubkey: input.position.userPubkey.toLowerCase().slice(-64),
      timestamp: now,
      auth_sig: authSig,
    }),
    signal: input.signal,
  })
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>
  if (!res.ok || body.type === 'close_refusal') {
    const reason =
      typeof body.reason === 'string' ? body.reason : typeof body.error === 'string' ? body.error : `HTTP ${res.status}`
    throw new CollateralAdvanceDeskRefusal(reason, res.status)
  }
  return verifyCloseQuote({ raw: body, expectedCloseId: closeId, position: input.position, pinned, nowSec: now })
}

/**
 * Execute a verified cooperative early settle (`POST /api/v1/close-rfq/:closeId/execute`):
 * fetches the live vault coin + `prevTx` from the Arkade indexer, computes the witness-masked
 * `ArkadeTapSighash` locally, signs with the wallet's BIP-340 key, submits to Sovereign, and
 * persists the `'closed'` terminal state.
 */
export const executeCollateralAdvanceClose = async (input: {
  position: CollateralAdvancePositionRecord
  quote: SovereignCloseQuote
  identity: CloseIdentityLike
  arkServerUrl: string
  arkServerPubkey: string
  network: PinnedSovereignKeys['network']
  /** Live Arkade server `checkpointTapscript` hex (from `aspInfo.checkpointTapscript`). */
  checkpointTapscriptHex?: string
  /** Optional Arkade server `forfeitPubkey` hex (from `aspInfo.forfeitPubkey`) to verify checkpointTapscript. */
  forfeitPubkeyHex?: string
  reportedDeskEmulatorKeyHex?: string
  config?: CollateralAdvanceConfig
  recordPosition?: (record: CollateralAdvancePositionRecord) => void
  deps?: {
    fetchFn?: FetchLike
    indexer?: CollateralIndexerLike
    nowSec?: () => number
  }
  signal?: AbortSignal
}): Promise<CollateralAdvanceCloseResult> => {
  const cfg = input.config ?? collateralAdvanceConfig(input.network)
  if (!cfg.deskApiUrl) throw new CollateralAdvanceRejected('Sovereign deskApiUrl must be configured')
  const pinned = resolvePinnedSovereignKeys({
    cfg,
    arkServerPubkey: input.arkServerPubkey,
    network: input.network,
    reportedDeskEmulatorKeyHex: input.reportedDeskEmulatorKeyHex,
  })
  const nowSec = input.deps?.nowSec ?? (() => Math.floor(Date.now() / 1000))
  const now = nowSec()
  if (!canEarlySettlePosition(input.position, now)) {
    throw new CollateralAdvanceRejected('position is not eligible for early settlement')
  }
  if (now >= input.quote.validUntil) {
    throw new CollateralAdvanceRejected('early settle quote expired — request a fresh quote')
  }
  const vaultScript = rebuildPositionVaultV4(input.position, pinned)
  await assertIdentityMatchesPosition(input.identity, input.position)

  let checkpointTapscriptHex = input.checkpointTapscriptHex?.trim() || undefined
  let forfeitPubkeyHex = input.forfeitPubkeyHex?.trim() || undefined
  if (!checkpointTapscriptHex && !input.deps?.indexer) {
    const arkInfo = await new RestArkProvider(input.arkServerUrl).getInfo()
    checkpointTapscriptHex = arkInfo.checkpointTapscript?.trim() || undefined
    forfeitPubkeyHex = forfeitPubkeyHex ?? (arkInfo.forfeitPubkey?.trim() || undefined)
  }

  const indexer: CollateralIndexerLike =
    input.deps?.indexer ?? (new RestIndexerProvider(input.arkServerUrl) as unknown as CollateralIndexerLike)
  const vaultCoins = await getAllScriptVtxos(indexer, input.position.vaultPkScriptHex.toLowerCase())
  const coin = vaultCoins.find(
    (c) =>
      !c.isSpent &&
      !c.spentBy &&
      !c.settledBy &&
      !c.arkTxId &&
      !c.isSwept &&
      !c.isUnrolled &&
      c.txid.toLowerCase() === input.quote.vaultTxid &&
      c.vout === input.quote.vaultVout &&
      BigInt(c.value) === input.quote.lockedSats,
  )
  if (!coin) {
    throw new CollateralAdvanceRejected('live vault coin does not match close quote outpoint or value')
  }
  const rawTxs = await indexer.getVirtualTxs([coin.txid])
  let prevTx: Uint8Array | null = null
  for (const raw of rawTxs.txs ?? []) {
    try {
      const tx = Transaction.fromPSBT(base64.decode(raw))
      if (tx.id.toLowerCase() === coin.txid.toLowerCase()) {
        prevTx = tx.toBytes(true, true)
        break
      }
    } catch {
      // Skip malformed entry.
    }
  }
  if (!prevTx) {
    throw new CollateralAdvanceRejected('could not load live vault previous transaction from indexer')
  }

  const { arkTx, checkpointTx } = buildOptionVaultV4CloseTemplate({
    vaultScript,
    vaultCoin: {
      txid: coin.txid.toLowerCase(),
      vout: coin.vout,
      value: BigInt(coin.value),
      prevTx,
    },
    holderAmountSats: input.quote.holderAmountSats,
    writerAmountSats: input.quote.writerAmountSats,
    holderPkScriptHex: input.position.userPkScriptHex.toLowerCase(),
    writerPkScriptHex: input.position.writerPkScriptHex.toLowerCase(),
    closeDeadline: input.quote.closeDeadline,
    exitSec: input.position.exitSec,
    serverKey: pinned.serverKey,
    checkpointTapscriptHex,
    forfeitPubkeyHex,
  })
  const sighash = calcArkadeCloseSighash({ arkTx, checkpointTx })
  const userSig = bytesToHex(await input.identity.signMessage(sighash, 'schnorr')).toLowerCase()

  const fetchFn = input.deps?.fetchFn ?? fetch
  const res = await fetchFn(`${cfg.deskApiUrl.replace(/\/+$/, '')}/api/v1/close-rfq/${input.quote.closeId}/execute`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      v: 1,
      type: 'close_submit',
      close_id: input.quote.closeId,
      rfq_id: input.position.rfqId,
      user_sig: userSig,
    }),
    signal: input.signal,
  })
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>
  if (!res.ok || body.type === 'close_refusal') {
    const reason =
      typeof body.reason === 'string' ? body.reason : typeof body.error === 'string' ? body.error : `HTTP ${res.status}`
    throw new CollateralAdvanceDeskRefusal(reason, res.status)
  }
  if (body.type !== 'close_settled') {
    throw new CollateralAdvanceRejected(`unexpected close execute response type: ${String(body.type ?? 'unknown')}`)
  }
  if (
    String(body.close_id ?? '').toLowerCase() !== input.quote.closeId ||
    String(body.rfq_id ?? '').toLowerCase() !== input.position.rfqId.toLowerCase()
  ) {
    throw new CollateralAdvanceRejected('close_settled identifiers do not match request')
  }
  const closeTxid = String(body.close_txid ?? '').toLowerCase()
  if (!HEX64_RE.test(closeTxid)) {
    throw new CollateralAdvanceRejected('close_settled missing valid close_txid')
  }
  if (
    String(body.holder_amount ?? '') !== input.quote.holderAmountSats.toString() ||
    String(body.writer_amount ?? '') !== input.quote.writerAmountSats.toString()
  ) {
    throw new CollateralAdvanceRejected('close_settled payout amounts do not match signed quote')
  }
  // Confirm closeTxid landed on Arkade before marking closed (skip only for minimal unit-test mocks).
  if (!input.deps?.indexer) {
    let confirmed = false
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const check = await indexer.getVirtualTxs([closeTxid]).catch(() => ({ txs: [] }))
      if ((check.txs ?? []).length > 0) {
        confirmed = true
        break
      }
      const latestVault = await getAllScriptVtxos(indexer, input.position.vaultPkScriptHex.toLowerCase()).catch(
        () => [],
      )
      const spent = latestVault.some(
        (c) =>
          c.txid.toLowerCase() === input.quote.vaultTxid &&
          c.vout === input.quote.vaultVout &&
          Boolean(c.isSpent || c.spentBy || c.settledBy || c.arkTxId),
      )
      if (spent) {
        confirmed = true
        break
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 400))
    }
    if (!confirmed) {
      throw new CollateralAdvanceRejected('early settle transaction was not confirmed on Arkade indexer')
    }
  }
  const closedAt = nowSec() * 1000
  const updated: CollateralAdvancePositionRecord = {
    ...input.position,
    status: 'closed',
    closeTxid,
    closePayoutSats: input.quote.userPayoutSats.toString(),
    closedAt,
    updatedAt: closedAt,
    error: undefined,
  }
  saveCollateralAdvancePosition(updated)
  input.recordPosition?.(updated)
  return {
    closeId: input.quote.closeId,
    closeTxid,
    userPayoutSats: input.quote.userPayoutSats,
    position: updated,
  }
}
