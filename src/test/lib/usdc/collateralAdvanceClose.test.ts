import { CSVMultisigTapscript, SingleKey, Transaction } from '@arkade-os/sdk'
import { schnorr, secp256k1 } from '@noble/curves/secp256k1.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { base64 } from '@scure/base'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  COLLATERAL_ADVANCE_MIN_VOID_AFTER_S,
  deriveOptionVaultV4,
  type CollateralAdvancePositionRecord,
  type PinnedSovereignKeys,
} from '../../../lib/usdc/collateralAdvance'
import {
  buildOptionVaultV4CloseTemplate,
  calcArkadeCloseSighash,
  canEarlySettlePosition,
  closeRequestAuthDigest,
  executeCollateralAdvanceClose,
  rebuildPositionVaultV4,
  requestCollateralAdvanceCloseQuote,
  verifyCloseQuote,
} from '../../../lib/usdc/collateralAdvanceClose'
import {
  DEFAULT_FALLBACK_DELAY_S,
  DEFAULT_FINAL_EXIT_DELAY_S,
  type CollateralIndexerLike,
  type FetchLike,
} from '../../../lib/usdc/collateralAdvanceLive'
import {
  clearCollateralAdvancePositions,
  loadCollateralAdvancePositions,
  saveCollateralAdvancePosition,
} from '../../../lib/usdc/collateralAdvanceStorage'
import type { CollateralAdvanceConfig } from '../../../lib/usdc/config'

const privFromByte = (b: number): Uint8Array => {
  const priv = new Uint8Array(32)
  priv[31] = b
  return priv
}

const pubFromByte = (b: number): Uint8Array => secp256k1.getPublicKey(privFromByte(b), true)
const xOnlyFromByte = (b: number): Uint8Array => pubFromByte(b).subarray(1)

const buildCloseFixture = () => {
  const userIdentity = SingleKey.fromPrivateKey(privFromByte(71))
  const userPk = xOnlyFromByte(71)
  const deskPk = xOnlyFromByte(72)
  const oraclePk = xOnlyFromByte(73)
  const oracleBPk = xOnlyFromByte(74)
  const oracleCPk = xOnlyFromByte(75)
  const backupPk = xOnlyFromByte(76)
  const serverKey = xOnlyFromByte(77)
  const emulatorKey = pubFromByte(78)

  const userPkScriptHex = `5120${bytesToHex(userPk)}`
  const writerPkScriptHex = `5120${bytesToHex(deskPk)}`
  const nowSec = 1_800_000_000
  const expiry = nowSec + 108 * 86_400
  const collateralSats = BigInt(40_000_000)
  const premiumSats = BigInt(20_800_000)
  const payoutSats = collateralSats - premiumSats
  const exitSec = 2_048

  const pinned: PinnedSovereignKeys = {
    deskPubkey: bytesToHex(deskPk),
    oraclePubkey: bytesToHex(oraclePk),
    oracleBPubkey: bytesToHex(oracleBPk),
    oracleCPubkey: bytesToHex(oracleCPk),
    backupPubkey: bytesToHex(backupPk),
    serverKey,
    emulatorKey,
    network: 'mutinynet',
  }

  const vault = deriveOptionVaultV4({
    kind: 7,
    writerPk: deskPk,
    holderPk: userPk,
    writerProgram: userPk.length === 32 ? deskPk : deskPk,
    holderProgram: userPk,
    strike: BigInt(2_400_000),
    limit: BigInt(7_680_000),
    collateral: collateralSats,
    premium: premiumSats,
    expiry: BigInt(expiry),
    oraclePk,
    oracleBPk,
    oracleCPk,
    backupPk,
    voidAfter: COLLATERAL_ADVANCE_MIN_VOID_AFTER_S,
    fallbackDelay: DEFAULT_FALLBACK_DELAY_S,
    finalExitDelay: DEFAULT_FINAL_EXIT_DELAY_S,
    serverKey,
    emulatorKey,
    hrp: 'tark',
  })

  const vaultTx = new Transaction({ version: 3 })
  vaultTx.addOutput({ script: vault.pkScript, amount: collateralSats })
  const vaultTxid = vaultTx.id.toLowerCase()
  const vaultPsbtB64 = base64.encode(vaultTx.toPSBT())

  const position: CollateralAdvancePositionRecord = {
    rfqId: 'aa'.repeat(32),
    status: 'filled',
    payoutMode: 'btc',
    kind: 7,
    strikeCents: 2_400_000,
    limitCents: 7_680_000,
    userPubkey: bytesToHex(userPk),
    userPkScriptHex,
    writerPkScriptHex,
    exitSec,
    intentAddress: 'tark1intent',
    intentPkScriptHex: `5120${bytesToHex(xOnlyFromByte(79))}`,
    vaultAddress: vault.address,
    vaultPkScriptHex: bytesToHex(vault.pkScript).toLowerCase(),
    payoutPkScriptHex: userPkScriptHex,
    collateralSats: collateralSats.toString(),
    premiumSats: premiumSats.toString(),
    payoutSats: payoutSats.toString(),
    deadline: nowSec - 120,
    expiry,
    voidAfter: Number(COLLATERAL_ADVANCE_MIN_VOID_AFTER_S),
    fillTxid: vaultTxid,
    createdAt: (nowSec - 600) * 1000,
    updatedAt: (nowSec - 120) * 1000,
  }

  const config: CollateralAdvanceConfig = {
    deskApiUrl: 'https://desk.test',
    emulatorUrl: 'https://emulator.test',
    deskPubkey: bytesToHex(deskPk),
    oraclePubkey: bytesToHex(oraclePk),
    oracleBPubkey: bytesToHex(oracleBPk),
    oracleCPubkey: bytesToHex(oracleCPk),
    backupPubkey: bytesToHex(backupPk),
    emulatorPubkey: bytesToHex(emulatorKey),
  }

  return {
    userIdentity,
    userPk,
    serverKey,
    pinned,
    config,
    position,
    vaultTx,
    vaultTxid,
    vaultPsbtB64,
    nowSec,
    collateralSats,
  }
}

describe('collateralAdvanceClose (OptionVaultV4 cooperative early settle)', () => {
  beforeEach(() => {
    localStorage.clear()
    clearCollateralAdvancePositions()
  })

  it('rejects tampered close quotes (wrong solver, missing close_deadline, non-conserving outputs, dust)', () => {
    const f = buildCloseFixture()
    const closeId = 'bb'.repeat(32)
    const validRaw = {
      v: 1,
      type: 'close_quote',
      close_id: closeId,
      rfq_id: f.position.rfqId,
      valid_until: f.nowSec + 30,
      close_deadline: f.nowSec + 30,
      vault_txid: f.vaultTxid,
      vault_vout: 0,
      locked: f.collateralSats.toString(),
      holder_amount: '18500000',
      writer_amount: '21500000',
      user_payout: '18500000',
      fair_holder_amount: '18700000',
      spot_cents: 4_800_000,
      vol: 0.72,
      solver_pubkey: f.pinned.deskPubkey,
    }

    const ok = verifyCloseQuote({
      raw: validRaw,
      expectedCloseId: closeId,
      position: f.position,
      pinned: f.pinned,
      nowSec: f.nowSec,
    })
    expect(ok.userPayoutSats).toBe(BigInt(18_500_000))

    expect(() =>
      verifyCloseQuote({
        raw: { ...validRaw, solver_pubkey: bytesToHex(xOnlyFromByte(99)) },
        expectedCloseId: closeId,
        position: f.position,
        pinned: f.pinned,
        nowSec: f.nowSec,
      }),
    ).toThrow(/pinned desk/i)

    expect(() =>
      verifyCloseQuote({
        raw: { ...validRaw, close_deadline: undefined },
        expectedCloseId: closeId,
        position: f.position,
        pinned: f.pinned,
        nowSec: f.nowSec,
      }),
    ).toThrow(/close_deadline/i)

    expect(() =>
      verifyCloseQuote({
        raw: { ...validRaw, writer_amount: '21500001' },
        expectedCloseId: closeId,
        position: f.position,
        pinned: f.pinned,
        nowSec: f.nowSec,
      }),
    ).toThrow(/conserve/i)

    expect(() =>
      verifyCloseQuote({
        raw: { ...validRaw, holder_amount: '300', user_payout: '300', writer_amount: '39999700' },
        expectedCloseId: closeId,
        position: f.position,
        pinned: f.pinned,
        nowSec: f.nowSec,
      }),
    ).toThrow(/dust/i)

    expect(canEarlySettlePosition(f.position, f.nowSec)).toBe(true)
    expect(canEarlySettlePosition(f.position, f.position.expiry - 600)).toBe(false)
    expect(canEarlySettlePosition({ ...f.position, status: 'closed' }, f.nowSec)).toBe(false)
  })

  it('signs valid BIP-340 auth_sig and witness-masked ArkadeTapSighash user_sig, then persists monotonic closed state', async () => {
    const f = buildCloseFixture()
    saveCollateralAdvancePosition(f.position)
    const closeId = 'cc'.repeat(32)
    const closeTxid = 'dd'.repeat(32)

    let capturedAuthSig = ''
    let capturedUserSig = ''
    const fetchFn: FetchLike = async (url, init) => {
      const path = new URL(String(url)).pathname
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      if (path === '/api/v1/close-rfq') {
        capturedAuthSig = String(body.auth_sig ?? '')
        return new Response(
          JSON.stringify({
            v: 1,
            type: 'close_quote',
            close_id: closeId,
            rfq_id: f.position.rfqId,
            valid_until: f.nowSec + 30,
            close_deadline: f.nowSec + 30,
            vault_txid: f.vaultTxid,
            vault_vout: 0,
            locked: f.collateralSats.toString(),
            holder_amount: '18500000',
            writer_amount: '21500000',
            user_payout: '18500000',
            fair_holder_amount: '18700000',
            spot_cents: 4_800_000,
            vol: 0.72,
            solver_pubkey: f.pinned.deskPubkey,
          }),
          { status: 200 },
        )
      }
      if (path === `/api/v1/close-rfq/${closeId}/execute`) {
        capturedUserSig = String(body.user_sig ?? '')
        return new Response(
          JSON.stringify({
            v: 1,
            type: 'close_settled',
            close_id: closeId,
            rfq_id: f.position.rfqId,
            close_txid: closeTxid,
            holder_amount: '18500000',
            writer_amount: '21500000',
          }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({ error: 'unexpected path' }), { status: 404 })
    }

    const quote = await requestCollateralAdvanceCloseQuote({
      position: f.position,
      identity: f.userIdentity,
      arkServerPubkey: bytesToHex(f.serverKey),
      network: 'mutinynet',
      config: f.config,
      closeId,
      nowSec: () => f.nowSec,
      fetchFn,
    })

    // Verify auth_sig against closeRequestAuthDigest
    const expectedAuthDigest = closeRequestAuthDigest({ closeId, rfqId: f.position.rfqId, timestamp: f.nowSec })
    expect(schnorr.verify(hexToBytes(capturedAuthSig), expectedAuthDigest, f.userPk)).toBe(true)

    const indexer: CollateralIndexerLike = {
      getVtxos: async ({ scripts }) =>
        scripts[0] === f.position.vaultPkScriptHex
          ? { vtxos: [{ txid: f.vaultTxid, vout: 0, value: Number(f.collateralSats) }] }
          : { vtxos: [] },
      getVirtualTxs: async () => ({ txs: [f.vaultPsbtB64] }),
    }

    const result = await executeCollateralAdvanceClose({
      position: f.position,
      quote,
      identity: f.userIdentity,
      arkServerUrl: 'https://ark.test',
      arkServerPubkey: bytesToHex(f.serverKey),
      network: 'mutinynet',
      config: f.config,
      deps: { fetchFn, indexer, nowSec: () => f.nowSec + 2 },
    })

    // Independently rebuild close template and verify user_sig against ArkadeTapSighash
    const vaultScript = rebuildPositionVaultV4(f.position, f.pinned)
    const tpl = buildOptionVaultV4CloseTemplate({
      vaultScript,
      vaultCoin: {
        txid: f.vaultTxid,
        vout: 0,
        value: f.collateralSats,
        prevTx: f.vaultTx.toBytes(true, true),
      },
      holderAmountSats: BigInt(18_500_000),
      writerAmountSats: BigInt(21_500_000),
      holderPkScriptHex: f.position.userPkScriptHex,
      writerPkScriptHex: f.position.writerPkScriptHex,
      closeDeadline: quote.closeDeadline,
      exitSec: f.position.exitSec,
      serverKey: f.serverKey,
    })
    const expectedSighash = calcArkadeCloseSighash(tpl)
    expect(schnorr.verify(hexToBytes(capturedUserSig), expectedSighash, f.userPk)).toBe(true)

    expect(result.closeTxid).toBe(closeTxid)
    expect(result.position.status).toBe('closed')
    expect(result.position.closePayoutSats).toBe('18500000')

    // Monotonic storage: a stale 'filled' write cannot regress a 'closed' position
    saveCollateralAdvancePosition({ ...f.position, status: 'filled' })
    const persisted = loadCollateralAdvancePositions()
    expect(persisted[0]?.status).toBe('closed')
    expect(persisted[0]?.closeTxid).toBe(closeTxid)
  })

  it('Pass 3: uses live checkpointTapscriptHex with forfeitPubkeyHex verification and enforces close quote TTL', () => {
    const f = buildCloseFixture()
    const vaultScript = rebuildPositionVaultV4(f.position, f.pinned)
    const forfeitKey = xOnlyFromByte(88)
    const liveCheckpoint = CSVMultisigTapscript.encode({
      pubkeys: [forfeitKey],
      timelock: { value: BigInt(1024), type: 'seconds' },
    })
    const liveCheckpointHex = bytesToHex(liveCheckpoint.script)

    // Sighash with live checkpointTapscript differs from fallback signerKey checkpoint
    const tplFallback = buildOptionVaultV4CloseTemplate({
      vaultScript,
      vaultCoin: { txid: f.vaultTxid, vout: 0, value: f.collateralSats, prevTx: f.vaultTx.toBytes(true, true) },
      holderAmountSats: BigInt(18_500_000),
      writerAmountSats: BigInt(21_500_000),
      holderPkScriptHex: f.position.userPkScriptHex,
      writerPkScriptHex: f.position.writerPkScriptHex,
      closeDeadline: f.nowSec + 30,
      exitSec: f.position.exitSec,
      serverKey: f.serverKey,
    })
    const tplLive = buildOptionVaultV4CloseTemplate({
      vaultScript,
      vaultCoin: { txid: f.vaultTxid, vout: 0, value: f.collateralSats, prevTx: f.vaultTx.toBytes(true, true) },
      holderAmountSats: BigInt(18_500_000),
      writerAmountSats: BigInt(21_500_000),
      holderPkScriptHex: f.position.userPkScriptHex,
      writerPkScriptHex: f.position.writerPkScriptHex,
      closeDeadline: f.nowSec + 30,
      exitSec: f.position.exitSec,
      serverKey: f.serverKey,
      checkpointTapscriptHex: liveCheckpointHex,
      forfeitPubkeyHex: bytesToHex(forfeitKey),
    })
    expect(bytesToHex(calcArkadeCloseSighash(tplLive))).not.toBe(bytesToHex(calcArkadeCloseSighash(tplFallback)))

    // Mismatched forfeitPubkeyHex fails closed
    expect(() =>
      buildOptionVaultV4CloseTemplate({
        vaultScript,
        vaultCoin: { txid: f.vaultTxid, vout: 0, value: f.collateralSats, prevTx: f.vaultTx.toBytes(true, true) },
        holderAmountSats: BigInt(18_500_000),
        writerAmountSats: BigInt(21_500_000),
        holderPkScriptHex: f.position.userPkScriptHex,
        writerPkScriptHex: f.position.writerPkScriptHex,
        closeDeadline: f.nowSec + 30,
        exitSec: f.position.exitSec,
        serverKey: f.serverKey,
        checkpointTapscriptHex: liveCheckpointHex,
        forfeitPubkeyHex: bytesToHex(xOnlyFromByte(99)),
      }),
    ).toThrow(/forfeitPubkey/)

    // Close quote TTL > 120s is rejected
    expect(() =>
      verifyCloseQuote({
        raw: {
          v: 1,
          type: 'close_quote',
          close_id: 'ee'.repeat(32),
          rfq_id: f.position.rfqId,
          valid_until: f.nowSec + 300,
          close_deadline: f.nowSec + 300,
          vault_txid: f.vaultTxid,
          vault_vout: 0,
          locked: f.collateralSats.toString(),
          holder_amount: '18500000',
          writer_amount: '21500000',
          user_payout: '18500000',
          solver_pubkey: f.pinned.deskPubkey,
        },
        expectedCloseId: 'ee'.repeat(32),
        position: f.position,
        pinned: f.pinned,
        nowSec: f.nowSec,
      }),
    ).toThrow(/safe upper bound/i)
  })
})
