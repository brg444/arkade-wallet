import {
  arkade,
  CSVMultisigTapscript,
  DelegateVtxo,
  ExecutorContractHandler,
  networks,
  Transaction,
} from '@arkade-os/sdk'
import { schnorr, secp256k1 } from '@noble/curves/secp256k1.js'
import { base64 } from '@scure/base'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DUST_SATS,
  MAINNET_BACKUP_PUBKEY,
  MAINNET_DESK,
  MAINNET_EXIT,
  MAINNET_FALLBACK_DELAY,
  MAINNET_FINAL_EXIT_DELAY,
  MAINNET_ORACLE_PUBKEY,
  MUTINYNET_ORACLE_PUBKEY,
  PREDICT_READ_FEE,
  PREDICT_VOID_AFTER,
} from '../../../lib/predict/constants'
import {
  backupKeyMatches,
  bindPredictContracts,
  buildPredictSettleTx,
  buildRefundTx,
  DIA_SCALE,
  diaIntentDigest,
  exitSequence,
  fetchOracleFixing,
  intentSigned,
  oracleKeyMatches,
  parseOracleFixing,
  payoutVtxo,
  predictFixDigest,
  predictSettlePriceCents,
  predictVaultProgram,
  refundOutputs,
  resolvePredictSignerBinding,
  settlePayouts,
  submitCospend,
  verifiedSignerKey,
} from '../../../lib/predict/contracts'
import { bytesToHex, hexToBytes } from '../../../lib/contracts/bytes'

const SERVER_KEY = secp256k1.getPublicKey(hexToBytes('11'.repeat(32)), true).subarray(1)
const EMULATOR_KEY = secp256k1.getPublicKey(hexToBytes('22'.repeat(32)), true)
const HOLDER_KEY = secp256k1.getPublicKey(hexToBytes('33'.repeat(32)), true).subarray(1)
const CHECKPOINT_HEX = '03080040b27520dfcaec558c7e78cf3e38b898ba8a43cfb5727266bae32c5c5b3aeb32c558aa0bac'

describe('predict PredictVaultV3 contracts & standalone settlement', () => {
  it('derives deterministic mainnet ark1 OptionIntent and PredictVaultV3 addresses', () => {
    const bound = bindPredictContracts({
      kind: 2,
      strike: 6_500_000n,
      collateral: 19_000n,
      stake: 10_000n,
      expiry: 1_800_000_000n,
      deadline: 1_799_999_700n,
      exit: MAINNET_EXIT,
      writerPk: hexToBytes(MAINNET_DESK.pubkey),
      holderPk: HOLDER_KEY,
      oraclePk: hexToBytes(MAINNET_ORACLE_PUBKEY),
      backupPk: hexToBytes(MAINNET_BACKUP_PUBKEY),
      voidAfter: PREDICT_VOID_AFTER,
      fallbackDelay: MAINNET_FALLBACK_DELAY,
      finalExitDelay: MAINNET_FINAL_EXIT_DELAY,
      readFee: PREDICT_READ_FEE,
      serverKey: SERVER_KEY,
      emulatorKey: EMULATOR_KEY,
      hrp: networks.bitcoin.hrp,
    })

    expect(bound.intentAddress.startsWith('ark1')).toBe(true)
    expect(bound.vaultAddress.startsWith('ark1')).toBe(true)
    expect(bound.intentAddress).not.toBe(bound.vaultAddress)
    expect(bound.intentPkScript).toHaveLength(34)
    expect(bound.vaultPkScript).toHaveLength(34)
  })

  it('builds a 1-input standalone settle tx and decodes the settlement price from its witness', () => {
    const oracleSecret = hexToBytes('44'.repeat(32))
    const oraclePk = schnorr.getPublicKey(oracleSecret)
    const expiry = 1_800_000_000n
    const bound = bindPredictContracts({
      kind: 2,
      strike: 6_500_000n,
      collateral: 19_000n,
      stake: 10_000n,
      expiry,
      deadline: expiry - 300n,
      exit: MAINNET_EXIT,
      writerPk: hexToBytes(MAINNET_DESK.pubkey),
      holderPk: HOLDER_KEY,
      oraclePk,
      backupPk: hexToBytes(MAINNET_BACKUP_PUBKEY),
      voidAfter: PREDICT_VOID_AFTER,
      fallbackDelay: MAINNET_FALLBACK_DELAY,
      finalExitDelay: MAINNET_FINAL_EXIT_DELAY,
      serverKey: SERVER_KEY,
      emulatorKey: EMULATOR_KEY,
      hrp: networks.bitcoin.hrp,
    })

    const prev = new Transaction({ version: 3, allowUnknownOutputs: true })
    prev.addInput({ txid: new Uint8Array(32).fill(7), index: 0 })
    prev.addOutput({ script: bound.vaultPkScript, amount: 19_000n })

    const cents = 6_543_210n
    const time = Number(expiry + 12n)
    const oracleSig = schnorr.sign(predictFixDigest({ expiry, cents, time: BigInt(time) }), oracleSecret)
    const vaultScript = new arkade.ArkadeProgramScript(predictVaultProgram(), bound.vault, {
      serverKey: SERVER_KEY,
      emulatorKey: EMULATOR_KEY,
    })
    const built = buildPredictSettleTx({
      vault: {
        script: vaultScript,
        coin: { txid: prev.id, vout: 0, value: 19_000, prevTx: prev.toBytes(true, true) },
      },
      fixing: {
        price: cents * DIA_SCALE,
        time,
        nonce: 1n,
        intentExpiry: time + 3600,
        sig: new Uint8Array(64).fill(9),
        oracleSig,
      },
      payouts: [{ script: bound.holderPkScript, amount: 19_000n }],
      checkpoint: CSVMultisigTapscript.decode(hexToBytes(CHECKPOINT_HEX)),
    })

    expect(built.arkTx.inputsLength).toBe(1)
    expect(built.checkpoints).toHaveLength(1)
    expect(predictSettlePriceCents(built.arkTx)).toBe(cents)
  })

  it('matches only the pinned oracle x-only pubkey', () => {
    expect(oracleKeyMatches(MAINNET_ORACLE_PUBKEY, MAINNET_ORACLE_PUBKEY)).toBe(true)
    expect(oracleKeyMatches(MAINNET_ORACLE_PUBKEY.toUpperCase(), MAINNET_ORACLE_PUBKEY)).toBe(true)
    expect(oracleKeyMatches(MUTINYNET_ORACLE_PUBKEY, MAINNET_ORACLE_PUBKEY)).toBe(false)
    expect(oracleKeyMatches('not-hex', MAINNET_ORACLE_PUBKEY)).toBe(false)
  })

  it('enforces fail-closed backup key matching on mainnet', () => {
    expect(
      backupKeyMatches(MAINNET_BACKUP_PUBKEY, MAINNET_DESK.pubkey, EMULATOR_KEY, MAINNET_BACKUP_PUBKEY, 'bitcoin'),
    ).toBe(true)
    // Mainnet must reject when no backup key is pinned
    expect(backupKeyMatches(MAINNET_BACKUP_PUBKEY, MAINNET_DESK.pubkey, EMULATOR_KEY, null, 'bitcoin')).toBe(false)
    // Backup key cannot equal desk key
    expect(
      backupKeyMatches(MAINNET_DESK.pubkey, MAINNET_DESK.pubkey, EMULATOR_KEY, MAINNET_DESK.pubkey, 'bitcoin'),
    ).toBe(false)
    // Mutinynet allows emulator x-only key when no backup pin is provided
    expect(
      backupKeyMatches(bytesToHex(EMULATOR_KEY.subarray(1)), MAINNET_DESK.pubkey, EMULATOR_KEY, null, 'mutinynet'),
    ).toBe(true)
  })

  it('returns null from predictSettlePriceCents when a tx has no emulator witness', () => {
    const plain = new Transaction({ version: 3, allowUnknownOutputs: true })
    plain.addInput({ txid: new Uint8Array(32).fill(5), index: 0 })
    plain.addOutput({ script: new Uint8Array(34).fill(1), amount: 1_000n })
    expect(predictSettlePriceCents(plain)).toBeNull()
  })

  it('encodes BIP68 time-based exit sequence', () => {
    expect(exitSequence(2048n)).toBe((1n << 22n) | 4n)
    expect(() => exitSequence(100n)).toThrow()
  })
})

describe('predict oracle fixing, signer verification, payouts, and cospend builders (#10)', () => {
  const DIA_SECRET = hexToBytes('55'.repeat(32))
  const DIA_COMPRESSED = secp256k1.getPublicKey(DIA_SECRET, true)
  const TEST_DIA_PUBKEY = new Uint8Array([0x10, ...DIA_COMPRESSED])
  const ORACLE_SECRET = hexToBytes('66'.repeat(32))
  const ORACLE_PK = schnorr.getPublicKey(ORACLE_SECRET)
  const ORACLE_PK_HEX = bytesToHex(ORACLE_PK)

  const makeSignedFixingBody = (overrides: Record<string, unknown> = {}) => {
    const expiry = 1_800_000_000
    const time = expiry + 15
    const cents = 6_543_210n
    const raw = cents * DIA_SCALE
    const nonce = 42n
    const intentExpiry = time + 3600
    const sig = secp256k1.sign(diaIntentDigest({ price: raw, time, nonce, intentExpiry }), DIA_SECRET, {
      prehash: false,
    })
    const oracleSig = schnorr.sign(
      predictFixDigest({ expiry: BigInt(expiry), cents, time: BigInt(time) }),
      ORACLE_SECRET,
    )
    return {
      expiry,
      time,
      intentExpiry,
      raw: raw.toString(),
      nonce: nonce.toString(),
      sig: bytesToHex(sig),
      oracleSig: bytesToHex(oracleSig),
      oraclePk: ORACLE_PK_HEX,
      ...overrides,
    }
  }

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('verifies valid DIA EIP-712 signatures in intentSigned and rejects wrong key, bad prefix, or tampered fields', () => {
    const body = makeSignedFixingBody()
    const intent = {
      price: BigInt(body.raw),
      time: body.time,
      nonce: BigInt(body.nonce),
      intentExpiry: body.intentExpiry,
      sig: hexToBytes(body.sig),
    }

    expect(intentSigned(intent, TEST_DIA_PUBKEY)).toBe(true)
    expect(intentSigned({ ...intent, price: intent.price + 1n }, TEST_DIA_PUBKEY)).toBe(false)
    expect(intentSigned({ ...intent, time: intent.time + 1 }, TEST_DIA_PUBKEY)).toBe(false)
    expect(intentSigned({ ...intent, nonce: intent.nonce + 1n }, TEST_DIA_PUBKEY)).toBe(false)
    expect(intentSigned({ ...intent, sig: intent.sig.subarray(0, 63) }, TEST_DIA_PUBKEY)).toBe(false)
    // Wrong key prefix (must be 0x10)
    const badPrefix = new Uint8Array([0x11, ...DIA_COMPRESSED])
    expect(intentSigned(intent, badPrefix)).toBe(false)
    // Wrong key (pinned production DIA key does not sign with test key)
    expect(intentSigned(intent)).toBe(false)
  })

  it('accepts a validly signed fixing and rejects every negative condition in parseOracleFixing', () => {
    const valid = makeSignedFixingBody()
    const parsed = parseOracleFixing(valid, ORACLE_PK_HEX, TEST_DIA_PUBKEY)
    expect(parsed).not.toBeNull()
    expect(parsed?.cents).toBe(6_543_210n)
    expect(parsed?.oraclePkHex).toBe(ORACLE_PK_HEX)

    const badSig = `${valid.sig.slice(0, -2)}${valid.sig.endsWith('00') ? 'ff' : '00'}`
    const badOracleSig = `${valid.oracleSig.slice(0, -2)}${valid.oracleSig.endsWith('00') ? 'ff' : '00'}`

    const negativeCases: [string, unknown, string?][] = [
      ['non-object body', null, ORACLE_PK_HEX],
      ['array body', [], ORACLE_PK_HEX],
      ['wrong expected oracle key', valid, 'aa'.repeat(32)],
      ['tampered Schnorr oracle signature', { ...valid, oracleSig: badOracleSig }, ORACLE_PK_HEX],
      ['tampered DIA secp256k1 signature', { ...valid, sig: badSig }, ORACLE_PK_HEX],
      ['time before expiry', { ...valid, time: valid.expiry - 1 }, ORACLE_PK_HEX],
      ['time past expiry + 60 window', { ...valid, time: valid.expiry + 61 }, ORACLE_PK_HEX],
      ['expiry too small', { ...valid, expiry: 1800 }, ORACLE_PK_HEX],
      ['non-positive raw price', { ...valid, raw: '0' }, ORACLE_PK_HEX],
      ['malformed hex oraclePk', { ...valid, oraclePk: 'zz'.repeat(32) }, ORACLE_PK_HEX],
      ['missing nonce', { ...valid, nonce: undefined }, ORACLE_PK_HEX],
    ]

    for (const [label, body, expectedPk] of negativeCases) {
      expect(parseOracleFixing(body, expectedPk, TEST_DIA_PUBKEY), label).toBeNull()
    }
  })

  it('fetches and validates oracle fixings across 200, 404, 500, and invalid-signature responses', async () => {
    const valid = makeSignedFixingBody()
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(valid), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'not fixed' }), { status: 404 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ...valid, oracleSig: '00'.repeat(64) }), { status: 200 }))
      .mockResolvedValueOnce(new Response('boom', { status: 500 }))
    vi.stubGlobal('fetch', fetchMock)

    const ok = await fetchOracleFixing('/oracle/fixing', valid.expiry, ORACLE_PK_HEX, undefined, TEST_DIA_PUBKEY)
    expect(ok.status).toBe(200)
    expect(ok.fixing?.cents).toBe(6_543_210n)

    const unfixed = await fetchOracleFixing('/oracle/fixing', valid.expiry, ORACLE_PK_HEX, undefined, TEST_DIA_PUBKEY)
    expect(unfixed).toEqual({ status: 404, fixing: null, error: 'not fixed' })

    const forged = await fetchOracleFixing('/oracle/fixing', valid.expiry, ORACLE_PK_HEX, undefined, TEST_DIA_PUBKEY)
    expect(forged).toEqual({ status: 502, fixing: null, error: 'invalid fixing signature' })

    const err = await fetchOracleFixing('/oracle/fixing', valid.expiry, ORACLE_PK_HEX, undefined, TEST_DIA_PUBKEY)
    expect(err.status).toBe(500)
    expect(err.fixing).toBeNull()
  })

  it('verifies signer pubkeys against an ArkAddress and rejects mismatches or zero keys', () => {
    const holderAddr = payoutVtxo(HOLDER_KEY, SERVER_KEY, MAINNET_EXIT)
      .address(networks.bitcoin.hrp, SERVER_KEY)
      .encode()
    const matched = verifiedSignerKey(holderAddr, bytesToHex(HOLDER_KEY), SERVER_KEY, MAINNET_EXIT)
    expect(matched).toBeDefined()
    expect(bytesToHex(matched!)).toBe(bytesToHex(HOLDER_KEY))

    expect(verifiedSignerKey(holderAddr, MAINNET_DESK.pubkey, SERVER_KEY, MAINNET_EXIT)).toBeUndefined()
    expect(verifiedSignerKey(holderAddr, '00'.repeat(32), SERVER_KEY, MAINNET_EXIT)).toBeUndefined()
    expect(verifiedSignerKey(holderAddr, 'short', SERVER_KEY, MAINNET_EXIT)).toBeUndefined()
  })

  it('verifies DelegateVtxo and Executor renewal addresses and fails closed on spoofed signer keys', () => {
    const delegateKey = secp256k1.getPublicKey(hexToBytes('aa'.repeat(32)), true).subarray(1)
    const wrongDelegateKey = secp256k1.getPublicKey(hexToBytes('bb'.repeat(32)), true).subarray(1)
    const delegateScript = new DelegateVtxo.Script({
      pubKey: HOLDER_KEY,
      serverPubKey: SERVER_KEY,
      delegatePubKey: delegateKey,
      csvTimelock: { type: 'seconds', value: MAINNET_EXIT },
    })
    const delegateAddr = delegateScript.address(networks.bitcoin.hrp, SERVER_KEY).encode()
    const holderHex = bytesToHex(HOLDER_KEY)

    // Without delegateKeys, strict DefaultVtxo check returns undefined; with delegateKeys it matches.
    expect(verifiedSignerKey(delegateAddr, holderHex, SERVER_KEY, MAINNET_EXIT)).toBeUndefined()
    expect(
      verifiedSignerKey(delegateAddr, holderHex, SERVER_KEY, MAINNET_EXIT, { delegateKeys: [wrongDelegateKey] }),
    ).toBeUndefined()
    const matchedDelegate = verifiedSignerKey(delegateAddr, holderHex, SERVER_KEY, MAINNET_EXIT, {
      delegateKeys: [delegateKey],
    })
    expect(matchedDelegate).toBeDefined()
    expect(bytesToHex(matchedDelegate!)).toBe(holderHex)

    // Executor renewal contract verification (SDK 0.5.21 ExecutorContractParams)
    const batchCosignerPubKey = secp256k1.getPublicKey(hexToBytes('cc'.repeat(32)), true)
    const operatorPubKey = secp256k1.getPublicKey(hexToBytes('11'.repeat(32)), true)
    const ownerCompressed = new Uint8Array([2, ...HOLDER_KEY])
    const renewalTemplate = {
      exitDelay: Number(exitSequence(MAINNET_EXIT)),
      renewalWindow: 86_400,
      maxFee: 1_000,
      batchCosignerPubKey,
      operatorPubKey,
      emulatorPubKey: EMULATOR_KEY,
    }
    const executorScript = ExecutorContractHandler.createScript(
      ExecutorContractHandler.serializeParams({
        template: 'renewal',
        owner: ownerCompressed,
        ...renewalTemplate,
      }),
    )
    const executorAddr = executorScript.address(networks.bitcoin.hrp, SERVER_KEY).encode()
    const matchedExec = verifiedSignerKey(executorAddr, holderHex, SERVER_KEY, MAINNET_EXIT, {
      executorTemplates: [renewalTemplate],
    })
    expect(matchedExec).toBeDefined()
    expect(bytesToHex(matchedExec!)).toBe(holderHex)

    // resolvePredictSignerBinding resolves DelegateVtxo/Executor payoutKey while rejecting spoofed keys
    const delegateBinding = resolvePredictSignerBinding({
      address: delegateAddr,
      pubkey: holderHex,
      serverKey: SERVER_KEY,
      exit: MAINNET_EXIT,
      emulatorKey: EMULATOR_KEY,
      delegateKeys: [delegateKey],
    })
    expect(delegateBinding.kind).toBe('delegate')
    expect(bytesToHex(delegateBinding.signerKey!)).toBe(holderHex)
    expect(bytesToHex(delegateBinding.payoutKey)).toBe(bytesToHex(delegateScript.tweakedPublicKey))

    // Even when delegateKeys aren't passed (e.g., runtime wallet address), kind resolves as 'wallet' with real payoutKey
    const walletBinding = resolvePredictSignerBinding({
      address: delegateAddr,
      pubkey: holderHex,
      serverKey: SERVER_KEY,
      exit: MAINNET_EXIT,
      emulatorKey: EMULATOR_KEY,
    })
    expect(walletBinding.kind).toBe('wallet')
    expect(bytesToHex(walletBinding.signerKey!)).toBe(holderHex)
    expect(bytesToHex(walletBinding.payoutKey)).toBe(bytesToHex(delegateScript.tweakedPublicKey))

    // Fail-closed negative cases: tweaked key passed as signer, server key, emulator key, disallowed key, zero key
    expect(
      resolvePredictSignerBinding({
        address: delegateAddr,
        pubkey: bytesToHex(delegateScript.tweakedPublicKey),
        serverKey: SERVER_KEY,
        exit: MAINNET_EXIT,
      }).kind,
    ).toBe('invalid')
    expect(
      resolvePredictSignerBinding({
        address: delegateAddr,
        pubkey: bytesToHex(SERVER_KEY),
        serverKey: SERVER_KEY,
        exit: MAINNET_EXIT,
      }).kind,
    ).toBe('invalid')
    expect(
      resolvePredictSignerBinding({
        address: delegateAddr,
        pubkey: bytesToHex(EMULATOR_KEY.subarray(1)),
        serverKey: SERVER_KEY,
        exit: MAINNET_EXIT,
        emulatorKey: EMULATOR_KEY,
      }).kind,
    ).toBe('invalid')
    expect(
      resolvePredictSignerBinding({
        address: delegateAddr,
        pubkey: MAINNET_ORACLE_PUBKEY,
        serverKey: SERVER_KEY,
        exit: MAINNET_EXIT,
        disallowedKeys: [MAINNET_ORACLE_PUBKEY],
      }).kind,
    ).toBe('invalid')
    expect(
      resolvePredictSignerBinding({
        address: delegateAddr,
        pubkey: '00'.repeat(32),
        serverKey: SERVER_KEY,
        exit: MAINNET_EXIT,
      }).kind,
    ).toBe('invalid')
  })

  it('computes settlePayouts and refundOutputs across winner, loser, tie, split, and error boundaries', () => {
    const holderScript = new Uint8Array(34).fill(1)
    const writerScript = new Uint8Array(34).fill(2)

    expect(
      settlePayouts({
        kind: 2,
        price: 6_500_001n,
        strike: 6_500_000n,
        collateral: 19_000n,
        locked: 19_000n,
        holderScript,
        writerScript,
      }),
    ).toEqual({ payouts: [{ script: holderScript, amount: 19_000n }] })

    // Exact tie goes to desk (writer)
    expect(
      settlePayouts({
        kind: 2,
        price: 6_500_000n,
        strike: 6_500_000n,
        collateral: 19_000n,
        locked: 19_000n,
        holderScript,
        writerScript,
      }),
    ).toEqual({ payouts: [{ script: writerScript, amount: 19_000n }] })

    // Overfunded vault splits holder collateral and writer excess above dust
    expect(
      settlePayouts({
        kind: 3,
        price: 6_400_000n,
        strike: 6_500_000n,
        collateral: 19_000n,
        locked: 21_000n,
        holderScript,
        writerScript,
      }),
    ).toEqual({
      payouts: [
        { script: holderScript, amount: 19_000n },
        { script: writerScript, amount: 2_000n },
      ],
    })

    expect(
      settlePayouts({
        kind: 2,
        price: 6_600_000n,
        strike: 6_500_000n,
        collateral: 19_000n,
        locked: 18_999n,
        holderScript,
        writerScript,
      }),
    ).toEqual({ error: 'underfunded' })

    expect(
      settlePayouts({
        kind: 2,
        price: 6_600_000n,
        strike: 6_500_000n,
        collateral: 19_000n,
        locked: 19_000n,
        readFee: 20_000n,
        holderScript,
        writerScript,
      }),
    ).toEqual({ error: 'fee' })

    expect(refundOutputs(19_000n, 10_000n, holderScript, writerScript)).toEqual([
      { script: holderScript, amount: 10_000n },
      { script: writerScript, amount: 9_000n },
    ])
    // Remainder <= dust goes wholly to holder
    expect(refundOutputs(10_000n + DUST_SATS, 10_000n, holderScript, writerScript)).toEqual([
      { script: holderScript, amount: 10_000n + DUST_SATS },
    ])
    expect(() => refundOutputs(10_000n, DUST_SATS, holderScript, writerScript)).toThrow(/dust/i)
    expect(() => refundOutputs(9_999n, 10_000n, holderScript, writerScript)).toThrow(/underfunded/i)
  })

  it('builds a valid refund cospend transaction and submits it through submitCospend', async () => {
    const expiry = 1_800_000_000n
    const bound = bindPredictContracts({
      kind: 2,
      strike: 6_500_000n,
      collateral: 19_000n,
      stake: 10_000n,
      expiry,
      deadline: expiry - 300n,
      exit: MAINNET_EXIT,
      writerPk: hexToBytes(MAINNET_DESK.pubkey),
      holderPk: HOLDER_KEY,
      oraclePk: ORACLE_PK,
      backupPk: hexToBytes(MAINNET_BACKUP_PUBKEY),
      voidAfter: PREDICT_VOID_AFTER,
      fallbackDelay: MAINNET_FALLBACK_DELAY,
      finalExitDelay: MAINNET_FINAL_EXIT_DELAY,
      serverKey: SERVER_KEY,
      emulatorKey: EMULATOR_KEY,
      hrp: networks.bitcoin.hrp,
    })

    const prev = new Transaction({ version: 3, allowUnknownOutputs: true })
    prev.addInput({ txid: new Uint8Array(32).fill(8), index: 0 })
    prev.addOutput({ script: bound.vaultPkScript, amount: 19_000n })

    const vaultScript = new arkade.ArkadeProgramScript(predictVaultProgram(), bound.vault, {
      serverKey: SERVER_KEY,
      emulatorKey: EMULATOR_KEY,
    })
    const built = buildRefundTx({
      vault: {
        script: vaultScript,
        coin: { txid: prev.id, vout: 0, value: 19_000, prevTx: prev.toBytes(true, true) },
      },
      stake: 10_000n,
      holderScript: bound.holderPkScript,
      writerScript: bound.writerPkScript,
      checkpoint: CSVMultisigTapscript.decode(hexToBytes(CHECKPOINT_HEX)),
    })
    expect(built.arkTx.inputsLength).toBe(1)
    expect(built.checkpoints).toHaveLength(1)

    const signedB64 = base64.encode(built.arkTx.toPSBT())
    const submitTx = vi.fn(async () => ({ signedArkTx: signedB64, signedCheckpointTxs: [] }))
    const res = await submitCospend(built, { submitTx })
    expect(submitTx).toHaveBeenCalledTimes(1)
    expect(res.txid).toBe(built.arkTx.id)
    expect(res.signedArkTx).toBe(signedB64)
  })
})
