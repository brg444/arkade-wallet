import { DefaultVtxo, Transaction, type ServiceWorkerWallet } from '@arkade-os/sdk'
import type { DiscoveredMarket } from '@arkade-os/solver-discovery'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { base64 } from '@scure/base'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MUTINYNET_USDT_ASSET_ID } from '../../../lib/accountAssets'
import {
  COLLATERAL_ADVANCE_MIN_VOID_AFTER_S,
  SOVEREIGN_OPTION_INTENT_V2_PROGRAM_ID,
  SOVEREIGN_OPTION_VAULT_V4_PROGRAM_ID,
  deriveOptionIntentV2,
  deriveOptionVaultV4,
  type CollateralAdvancePositionRecord,
  type CollateralAdvanceRequestParams,
  type SovereignCollateralQuote,
} from '../../../lib/usdc/collateralAdvance'
import {
  CollateralAdvanceDeskRefusal,
  DEFAULT_FALLBACK_DELAY_S,
  DEFAULT_FINAL_EXIT_DELAY_S,
  MAINNET_FALLBACK_DELAY_S,
  MAINNET_FINAL_EXIT_DELAY_S,
  SOVEREIGN_OPTION_PAIR,
  cancelCollateralAdvanceIntentLive,
  expectedFallbackDelayForNetwork,
  expectedFinalExitDelayForNetwork,
  fetchDeskCollateralQuote,
  fetchSovereignDeskInfo,
  getAllScriptVtxos,
  inspectCollateralAdvanceChainState,
  inspectFundedVhtlcCoinLive,
  nextFridayExpirySec,
  quoteArkadeUsdAssetSwap,
  reconcileLiveCollateralAdvance,
  registerIntentV2AutoCancel,
  resolvePinnedSovereignKeys,
  runLiveCollateralAdvance,
  selectWalletFundingCoins,
  type CancelIntentClientLike,
  type CollateralIndexerLike,
} from '../../../lib/usdc/collateralAdvanceLive'
import {
  MAX_STORED_POSITIONS,
  clearCollateralAdvancePositions,
  loadCollateralAdvancePositions,
  needsCollateralAdvanceReconcile,
  saveCollateralAdvancePosition,
} from '../../../lib/usdc/collateralAdvanceStorage'
import {
  TESTNET_UNUSED_ORACLE_B_PUBKEY,
  TESTNET_UNUSED_ORACLE_C_PUBKEY,
  collateralAdvanceAvailable,
  collateralAdvanceConfig,
  normalizeSovereignNetwork,
} from '../../../lib/usdc/config'
import { loadUsdcSwaps, saveUsdcSwap, wipeSatoraData } from '../../../lib/usdc/swaps'

const pubFromByte = (b: number): Uint8Array => {
  const priv = new Uint8Array(32)
  priv[31] = b
  return secp256k1.getPublicKey(priv, true)
}

const xOnlyFromByte = (b: number): Uint8Array => pubFromByte(b).subarray(1)

const buildLiveFixture = () => {
  const serverKey = xOnlyFromByte(61)
  const emulatorKey = pubFromByte(62)
  const deskPk = xOnlyFromByte(63)
  const userPk = xOnlyFromByte(64)
  const oraclePk = xOnlyFromByte(65)
  const oracleBPk = xOnlyFromByte(66)
  const oracleCPk = xOnlyFromByte(67)
  const backupPk = xOnlyFromByte(68)
  const exit = BigInt(2_048)

  const deskVtxo = new DefaultVtxo.Script({
    pubKey: deskPk,
    serverPubKey: serverKey,
    csvTimelock: { type: 'seconds', value: exit },
  })
  const userVtxo = new DefaultVtxo.Script({
    pubKey: userPk,
    serverPubKey: serverKey,
    csvTimelock: { type: 'seconds', value: exit },
  })

  const userPkScriptHex = bytesToHex(userVtxo.pkScript).toLowerCase()
  const deskPkScriptHex = bytesToHex(deskVtxo.pkScript).toLowerCase()

  const nowSec = 1_796_730_000
  const expirySec = nextFridayExpirySec(108, nowSec)
  const deadlineSec = nowSec + 180
  const collateralSats = BigInt(40_000_000)
  const payoutSats = BigInt(19_000_000)
  const premiumSats = collateralSats - payoutSats
  const spotCents = 4_800_000
  const strikeCents = 2_500_000
  const limitCents = 7_680_000

  const vault = deriveOptionVaultV4({
    kind: 7,
    writerPk: deskPk,
    holderPk: userPk,
    writerProgram: deskVtxo.tweakedPublicKey,
    holderProgram: userVtxo.tweakedPublicKey,
    strike: BigInt(strikeCents),
    limit: BigInt(limitCents),
    collateral: collateralSats,
    premium: premiumSats,
    expiry: BigInt(expirySec),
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

  const intent = deriveOptionIntentV2({
    userPk,
    userProgram: userVtxo.tweakedPublicKey,
    solverProgram: deskVtxo.tweakedPublicKey,
    optionProgram: vault.tweakedPublicKey,
    payoutProgram: userVtxo.tweakedPublicKey,
    side: 1,
    fundingMode: 1,
    collateral: collateralSats,
    premium: premiumSats,
    payoutAmount: payoutSats,
    deadline: BigInt(deadlineSec),
    exit,
    serverKey,
    emulatorKey,
    hrp: 'tark',
  })

  const request: CollateralAdvanceRequestParams = {
    kind: 7,
    collateralSats,
    strikeCents,
    limitCents,
    expirySec,
    payoutMode: 'btc',
    userPubkey: bytesToHex(userPk),
    userPkScript: userPkScriptHex,
  }

  const makeQuote = (rfqId: string): SovereignCollateralQuote => ({
    rfq_id: rfqId,
    from_amount: collateralSats.toString(),
    to_amount: payoutSats.toString(),
    vault_premium: premiumSats.toString(),
    solver_pubkey: bytesToHex(deskPk),
    valid_until: deadlineSec,
    vault_program_id: SOVEREIGN_OPTION_VAULT_V4_PROGRAM_ID,
    intent_program_id: SOVEREIGN_OPTION_INTENT_V2_PROGRAM_ID,
    profile: {
      side: 1,
      funding_mode: 1,
      kind: 7,
      strike: strikeCents,
      limit: limitCents,
      expiry: expirySec,
      payout_pk_script: userPkScriptHex,
      payout_amount: payoutSats.toString(),
      writer_pubkey: bytesToHex(deskPk),
      writer_pk_script: deskPkScriptHex,
      holder_pubkey: bytesToHex(userPk),
      holder_pk_script: userPkScriptHex,
      oracle_pubkey: bytesToHex(oraclePk),
      oracle_b_pubkey: bytesToHex(oracleBPk),
      oracle_c_pubkey: bytesToHex(oracleCPk),
      backup_pubkey: bytesToHex(backupPk),
      void_after: Number(COLLATERAL_ADVANCE_MIN_VOID_AFTER_S),
      fallback_delay: Number(DEFAULT_FALLBACK_DELAY_S),
      final_exit_delay: Number(DEFAULT_FINAL_EXIT_DELAY_S),
      deadline: deadlineSec,
      exit: Number(exit),
      intent_address: intent.address,
      vault_address: vault.address,
    },
  })

  const config = {
    deskApiUrl: 'https://desk.sovereign.test',
    emulatorUrl: 'https://emulator.arkade.test',
    deskPubkey: bytesToHex(deskPk),
    oraclePubkey: bytesToHex(oraclePk),
    oracleBPubkey: bytesToHex(oracleBPk),
    oracleCPubkey: bytesToHex(oracleCPk),
    backupPubkey: bytesToHex(backupPk),
    emulatorPubkey: bytesToHex(emulatorKey),
  }

  const position: CollateralAdvancePositionRecord = {
    rfqId: 'cc'.repeat(32),
    status: 'funding_attempted',
    payoutMode: 'usdc',
    kind: 7,
    strikeCents,
    limitCents,
    userPubkey: bytesToHex(userPk),
    userPkScriptHex,
    writerPkScriptHex: deskPkScriptHex,
    exitSec: Number(exit),
    intentAddress: intent.address,
    intentPkScriptHex: bytesToHex(intent.pkScript).toLowerCase(),
    vaultAddress: vault.address,
    vaultPkScriptHex: bytesToHex(vault.pkScript).toLowerCase(),
    payoutPkScriptHex: userPkScriptHex,
    collateralSats: collateralSats.toString(),
    premiumSats: premiumSats.toString(),
    payoutSats: payoutSats.toString(),
    deadline: deadlineSec,
    expiry: expirySec,
    voidAfter: Number(COLLATERAL_ADVANCE_MIN_VOID_AFTER_S),
    swapId: 'swap-live-1',
    createdAt: nowSec * 1000,
    updatedAt: nowSec * 1000,
  }

  return {
    serverKey,
    emulatorKey,
    request,
    makeQuote,
    config,
    position,
    nowSec,
    deadlineSec,
    expirySec,
    collateralSats,
    payoutSats,
    spotCents,
    exit,
    userPkScriptHex,
    vaultPkScriptHex: bytesToHex(vault.pkScript).toLowerCase(),
    intentPkScriptHex: bytesToHex(intent.pkScript).toLowerCase(),
  }
}

beforeEach(() => {
  localStorage.clear()
  clearCollateralAdvancePositions()
})

describe('collateralAdvanceLive adapters', () => {
  it('snaps expiries to Friday 08:00 UTC aligned to 300s grid', () => {
    const now = Date.UTC(2026, 11, 8, 12, 0, 0) / 1000
    for (const days of [90, 108, 180]) {
      const exp = nextFridayExpirySec(days, now)
      const d = new Date(exp * 1000)
      expect(d.getUTCDay()).toBe(5)
      expect(d.getUTCHours()).toBe(8)
      expect(exp % 300).toBe(0)
      expect(exp).toBeGreaterThanOrEqual(now + 2 * 86_400)
      expect(exp).toBeLessThanOrEqual(now + 205 * 86_400)
    }
  })

  it('parses desk /api/v1/info and handles POST /api/v1/rfq quotes and refusals', async () => {
    const f = buildLiveFixture()
    const info = await fetchSovereignDeskInfo('https://desk.sovereign.test', async () => {
      return new Response(
        JSON.stringify({
          network: 'mutinynet',
          deskPubkey: f.config.deskPubkey,
          oraclePubkey: f.config.oraclePubkey,
          backupPubkey: f.config.backupPubkey,
          serverKey: bytesToHex(f.serverKey),
          emulatorKey: bytesToHex(f.emulatorKey),
          spotCents: '4800000',
          limits: { collateralMin: '10000', collateralMax: '50000000' },
          supportedPrograms: {
            vault: [SOVEREIGN_OPTION_VAULT_V4_PROGRAM_ID],
            intent: [SOVEREIGN_OPTION_INTENT_V2_PROGRAM_ID],
          },
          draining: false,
          oracleStale: false,
        }),
        { status: 200 },
      )
    })
    expect(info.supportsV4).toBe(true)
    expect(info.supportsIntentV2).toBe(true)
    expect(info.spotCents).toBe(4_800_000)

    let postedBody: Record<string, unknown> = {}
    const quoted = await fetchDeskCollateralQuote({
      deskApiUrl: f.config.deskApiUrl,
      request: f.request,
      payoutPkScript: f.userPkScriptHex,
      payoutAmount: f.payoutSats,
      minCoinExpiry: f.nowSec + 86_400,
      rfqId: 'aa'.repeat(32),
      fetchFn: async (_url, init) => {
        postedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        return new Response(JSON.stringify({ v: 1, type: 'rfq_quote', ...f.makeQuote('aa'.repeat(32)) }), {
          status: 200,
        })
      },
    })
    expect(quoted.rfq_id).toBe('aa'.repeat(32))
    expect((postedBody.profile as Record<string, unknown>).funding_mode).toBe(1)
    expect((postedBody.profile as Record<string, unknown>).payout_amount).toBe(f.payoutSats.toString())

    await expect(
      fetchDeskCollateralQuote({
        deskApiUrl: f.config.deskApiUrl,
        request: f.request,
        payoutPkScript: f.userPkScriptHex,
        rfqId: 'bb'.repeat(32),
        fetchFn: async () =>
          new Response(JSON.stringify({ v: 1, type: 'rfq_refusal', rfq_id: 'bb'.repeat(32), reason: 'price moved' }), {
            status: 409,
          }),
      }),
    ).rejects.toThrow(CollateralAdvanceDeskRefusal)
  })

  it('selects only spendable plain BTC VTXOs with expiry metadata', async () => {
    const exp1 = new Date((1_796_730_000 + 86_400 * 5) * 1000)
    const mockWallet = {
      getVtxos: async () => [
        { txid: '11'.repeat(32), vout: 0, value: 30_000_000, expiresAt: exp1 },
        { txid: '22'.repeat(32), vout: 0, value: 15_000_000, isSpent: true, expiresAt: exp1 },
        { txid: '33'.repeat(32), vout: 0, value: 10_000_000, assets: [{ assetId: 'tok', amount: 1 }], expiresAt: exp1 },
        { txid: '44'.repeat(32), vout: 0, value: 12_000_000, isSwept: true, expiresAt: exp1 },
      ],
    } as unknown as ServiceWorkerWallet

    const coins = await selectWalletFundingCoins(mockWallet)
    expect(coins).toEqual([{ valueSats: BigInt(30_000_000), expiresAtSec: Math.floor(exp1.getTime() / 1000) }])
  })

  it('inspects filled, open, cancelled, and unfunded chain states plus post-fill VHTLC coin expiry', async () => {
    const f = buildLiveFixture()

    // Filled via vault VTXO
    const filledIndexer: CollateralIndexerLike = {
      getVtxos: async ({ scripts }) =>
        scripts[0] === f.vaultPkScriptHex
          ? { vtxos: [{ txid: '77'.repeat(32), vout: 0, value: Number(f.collateralSats) }] }
          : { vtxos: [] },
      getVirtualTxs: async () => ({ txs: [] }),
    }
    expect(await inspectCollateralAdvanceChainState(f.position, filledIndexer)).toEqual({
      state: 'filled',
      fillTxid: '77'.repeat(32),
    })

    // Cancelled via spent intent PSBT paying userPkScript
    const cancelTx = new Transaction({ version: 3 })
    cancelTx.addOutput({ script: hexToBytes(f.userPkScriptHex), amount: f.collateralSats })
    const cancelPsbtB64 = base64.encode(cancelTx.toPSBT())
    const cancelledIndexer: CollateralIndexerLike = {
      getVtxos: async ({ scripts }) =>
        scripts[0] === f.intentPkScriptHex
          ? {
              vtxos: [
                {
                  txid: '11'.repeat(32),
                  vout: 0,
                  value: Number(f.collateralSats),
                  isSpent: true,
                  spentBy: cancelTx.id,
                },
              ],
            }
          : { vtxos: [] },
      getVirtualTxs: async () => ({ txs: [cancelPsbtB64] }),
    }
    expect(await inspectCollateralAdvanceChainState(f.position, cancelledIndexer)).toEqual({
      state: 'intent_cancelled',
      cancelTxid: cancelTx.id.toLowerCase(),
    })

    // Post-fill VHTLC coin expiry check
    const vhtlcExpiry = new Date((f.nowSec + 60 * 3600) * 1000)
    const vhtlcIndexer: CollateralIndexerLike = {
      getVtxos: async () => ({
        vtxos: [{ txid: '77'.repeat(32), vout: 0, value: Number(f.payoutSats), expiresAt: vhtlcExpiry }],
      }),
      getVirtualTxs: async () => ({ txs: [] }),
    }
    expect(await inspectFundedVhtlcCoinLive('77'.repeat(32), f.userPkScriptHex, vhtlcIndexer)).toEqual({
      expiresAtSec: Math.floor(vhtlcExpiry.getTime() / 1000),
    })
  })

  it('executes permissionless OptionIntentV2.cancel returning full collateral to userPkScript', async () => {
    const f = buildLiveFixture()
    let sentScriptHex = ''
    let sentAmount = BigInt(0)
    const mockClient: CancelIntentClientLike = {
      serverKey: f.serverKey,
      emulatorKey: f.emulatorKey,
      contract: () => ({
        functions: {
          cancel: () => ({
            from: () => ({
              to: (script, amount) => {
                sentScriptHex = bytesToHex(script).toLowerCase()
                sentAmount = amount
                return { send: async () => ({ txid: '99'.repeat(32) }) }
              },
            }),
          }),
        },
      }),
    }
    const mockIndexer: CollateralIndexerLike = {
      getVtxos: async ({ scripts }) =>
        scripts[0] === f.intentPkScriptHex
          ? { vtxos: [{ txid: '11'.repeat(32), vout: 0, value: Number(f.collateralSats) }] }
          : { vtxos: [] },
      getVirtualTxs: async () => ({ txs: [] }),
    }

    const cancelTxid = await cancelCollateralAdvanceIntentLive(f.position, {
      arkServerUrl: 'https://ark.test',
      emulatorUrl: 'https://emulator.test',
      network: 'mutinynet',
      nowSec: () => f.deadlineSec + 10,
      connectClient: async () => ({ client: mockClient, indexer: mockIndexer }),
    })
    expect(cancelTxid).toBe('99'.repeat(32))
    expect(sentScriptHex).toBe(f.userPkScriptHex)
    expect(sentAmount).toBe(f.collateralSats)
  })

  it('persists collateral positions monotonically and wipes them on wallet reset (wipeSatoraData)', async () => {
    const f = buildLiveFixture()
    saveCollateralAdvancePosition(f.position)
    expect(loadCollateralAdvancePositions()).toHaveLength(1)

    // Once filled, a stale funding_attempted write cannot regress terminal status
    saveCollateralAdvancePosition({ ...f.position, status: 'filled', fillTxid: '77'.repeat(32) })
    saveCollateralAdvancePosition({ ...f.position, status: 'funding_attempted' })
    expect(loadCollateralAdvancePositions()[0]?.status).toBe('filled')
    expect(loadCollateralAdvancePositions()[0]?.fillTxid).toBe('77'.repeat(32))

    await wipeSatoraData()
    expect(loadCollateralAdvancePositions()).toEqual([])
  })

  it('runs end-to-end live BTC collateral advance and live crash reconciliation with cancel-before-forget cleanup', async () => {
    const f = buildLiveFixture()
    const stages: string[] = []
    let funded = false

    const indexer: CollateralIndexerLike = {
      getVtxos: async ({ scripts }) => {
        if (funded && scripts[0] === f.vaultPkScriptHex) {
          return { vtxos: [{ txid: '55'.repeat(32), vout: 0, value: Number(f.collateralSats) }] }
        }
        return { vtxos: [] }
      },
      getVirtualTxs: async () => ({ txs: [] }),
    }

    const res = await runLiveCollateralAdvance({
      request: f.request,
      wallet: { getVtxos: async () => [] } as unknown as ServiceWorkerWallet,
      arkServerUrl: 'https://ark.test',
      arkServerPubkey: bytesToHex(f.serverKey),
      network: 'mutinynet',
      expectedExitSec: f.exit,
      spotCents: f.spotCents,
      reportedDeskEmulatorKeyHex: bytesToHex(f.emulatorKey),
      config: f.config,
      recordSwap: () => {},
      onStage: (s) => stages.push(s),
      deps: {
        nowSec: () => f.nowSec,
        indexer,
        fundingCoins: [{ valueSats: f.collateralSats, expiresAtSec: f.nowSec + 86_400 * 5 }],
        fetchFn: async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? '{}')) as { rfq_id: string }
          return new Response(JSON.stringify({ v: 1, type: 'rfq_quote', ...f.makeQuote(body.rfq_id) }), {
            status: 200,
          })
        },
        fundIntent: async () => {
          funded = true
          return '44'.repeat(32)
        },
        sleep: async () => {},
      },
    })

    expect(res.status).toBe('filled')
    expect(loadCollateralAdvancePositions()[0]?.status).toBe('filled')
    expect(stages).toContain('funding')
    expect(stages).toContain('waiting_fill')

    // Reconcile an interrupted USDC position past deadline: cancels FIRST, then forgets swap and clears local unfunded swap row
    saveUsdcSwap({
      id: 'swap-live-1',
      direction: 'toUsdc',
      createdAt: f.nowSec * 1000,
      updatedAt: f.nowSec * 1000,
      sourceAmount: f.payoutSats.toString(),
      targetAmount: '9000000000',
      status: 'pending',
      arkAddress: 'tark1test',
      funded: false,
      fundingAttempted: true,
    })
    saveCollateralAdvancePosition(f.position)
    const order: string[] = []
    const openIndexer: CollateralIndexerLike = {
      getVtxos: async ({ scripts }) =>
        scripts[0] === f.intentPkScriptHex
          ? { vtxos: [{ txid: '11'.repeat(32), vout: 0, value: Number(f.collateralSats) }] }
          : { vtxos: [] },
      getVirtualTxs: async () => ({ txs: [] }),
    }
    const rec = await reconcileLiveCollateralAdvance({
      position: f.position,
      arkServerUrl: 'https://ark.test',
      emulatorUrl: 'https://emulator.test',
      network: 'mutinynet',
      nowSec: f.deadlineSec + 30,
      deps: {
        indexer: openIndexer,
        cancelIntent: async () => {
          order.push('cancel')
          return '88'.repeat(32)
        },
        forgetSwap: async () => {
          order.push('forget')
        },
      },
    })
    expect(rec.status).toBe('cancelled')
    expect(order).toEqual(['cancel', 'forget'])
    expect(loadCollateralAdvancePositions().find((p) => p.rfqId === f.position.rfqId)?.status).toBe('cancelled')
    expect(loadUsdcSwaps()).toHaveLength(1) // custom deps.forgetSwap was used in this unit test
  })

  it('H-1: pins emulator key from wallet config/network table, fails closed when absent, and rejects a foreign desk key', () => {
    const f = buildLiveFixture()
    // Without explicit cfg.emulatorPubkey, uses wallet per-network pin for mutinynet (never desk key)
    const noOverrideCfg = { ...f.config, emulatorPubkey: undefined }
    const mutinyPinned = resolvePinnedSovereignKeys({
      cfg: noOverrideCfg,
      arkServerPubkey: bytesToHex(f.serverKey),
      network: 'mutinynet',
    })
    expect(mutinyPinned.emulatorKey).toHaveLength(33)

    // Network with no pin (signet) fails closed instead of accepting an untrusted key
    expect(() =>
      resolvePinnedSovereignKeys({
        cfg: noOverrideCfg,
        arkServerPubkey: bytesToHex(f.serverKey),
        network: 'signet',
      }),
    ).toThrow(/no pinned/)

    // Desk advertising a foreign emulator pubkey is rejected immediately
    const foreignKeyHex = bytesToHex(pubFromByte(99))
    expect(() =>
      resolvePinnedSovereignKeys({
        cfg: f.config,
        arkServerPubkey: bytesToHex(f.serverKey),
        network: 'mutinynet',
        reportedDeskEmulatorKeyHex: foreignKeyHex,
      }),
    ).toThrow(/foreign emulator pubkey/)
  })

  it('L-1 & L-3: storage eviction preserves old unresolved positions and indexer paginates past page 1', async () => {
    const f = buildLiveFixture()
    // L-1: oldest position is unresolved; 105 newer filled positions must evict oldest filled ones, never the unresolved one
    const oldUnresolved: CollateralAdvancePositionRecord = {
      ...f.position,
      rfqId: '00'.repeat(32),
      status: 'recovery_needed',
      createdAt: 1_000,
    }
    saveCollateralAdvancePosition(oldUnresolved, f.nowSec)
    for (let i = 1; i <= MAX_STORED_POSITIONS + 5; i++) {
      saveCollateralAdvancePosition(
        {
          ...f.position,
          rfqId: i.toString(16).padStart(64, '0'),
          status: 'filled',
          fillTxid: i.toString(16).padStart(64, 'a'),
          createdAt: 2_000 + i * 1000,
        },
        f.nowSec,
      )
    }
    const stored = loadCollateralAdvancePositions()
    expect(stored).toHaveLength(MAX_STORED_POSITIONS)
    expect(stored.some((p) => p.rfqId === oldUnresolved.rfqId)).toBe(true)

    // L-3: multi-page indexer response finds vault coin on page 2
    const pagedIndexer: CollateralIndexerLike = {
      getVtxos: async ({ scripts, pageIndex }) => {
        if (scripts[0] !== f.vaultPkScriptHex) return { vtxos: [] }
        if (!pageIndex) {
          return {
            vtxos: [{ txid: '11'.repeat(32), vout: 0, value: 1000 }],
            page: { current: 0, next: 1, total: 2 },
          }
        }
        return {
          vtxos: [{ txid: '88'.repeat(32), vout: 0, value: Number(f.collateralSats) }],
          page: { current: 1, next: 2, total: 2 },
        }
      },
      getVirtualTxs: async () => ({ txs: [] }),
    }
    const allCoins = await getAllScriptVtxos(pagedIndexer, f.vaultPkScriptHex)
    expect(allCoins).toHaveLength(2)
    expect(await inspectCollateralAdvanceChainState(f.position, pagedIndexer)).toEqual({
      state: 'filled',
      fillTxid: '88'.repeat(32),
    })
  })

  it('sends canonical Sovereign pair, uses mainnet delays, and registers OptionIntentV2 via executord v1 endpoints', async () => {
    const f = buildLiveFixture()
    expect(expectedFallbackDelayForNetwork('bitcoin')).toBe(MAINNET_FALLBACK_DELAY_S)
    expect(expectedFinalExitDelayForNetwork('bitcoin')).toBe(MAINNET_FINAL_EXIT_DELAY_S)
    expect(expectedFallbackDelayForNetwork('mutinynet')).toBe(DEFAULT_FALLBACK_DELAY_S)

    // Verify RFQ wire pair matches Sovereign PAIR constant
    let sentPair = ''
    await fetchDeskCollateralQuote({
      deskApiUrl: f.config.deskApiUrl,
      request: f.request,
      payoutPkScript: f.userPkScriptHex,
      rfqId: 'ab'.repeat(32),
      fetchFn: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { pair?: string }
        sentPair = body.pair ?? ''
        return new Response(JSON.stringify({ v: 1, type: 'rfq_quote', ...f.makeQuote('ab'.repeat(32)) }), {
          status: 200,
        })
      },
    })
    expect(sentPair).toBe(SOVEREIGN_OPTION_PAIR)

    // Verify executord 4-step registration (GET /v1/info -> POST /v1/artifact -> /v1/template -> /v1/delegation)
    const calls: string[] = []
    const verifiedStub = {
      quote: { rfqId: 'ab'.repeat(32), deadline: f.deadlineSec },
      userPubkey: f.position.userPubkey,
      userPkScriptHex: f.position.userPkScriptHex,
      writerPkScriptHex: f.position.writerPkScriptHex,
      vaultPkScriptHex: f.position.vaultPkScriptHex,
      payoutPkScriptHex: f.position.payoutPkScriptHex,
      collateralSats: f.collateralSats,
      premiumSats: f.collateralSats - f.payoutSats,
      payoutSats: f.payoutSats,
      exitSec: Number(f.exit),
    } as never

    const ok = await registerIntentV2AutoCancel(
      verifiedStub,
      'https://executor.test',
      { serverKey: f.serverKey, emulatorKey: f.emulatorKey },
      async (url, init) => {
        const path = new URL(String(url)).pathname
        calls.push(`${init?.method ?? 'GET'} ${path}`)
        if (path === '/v1/info') {
          return new Response(
            JSON.stringify({
              operatorPubkey: `02${bytesToHex(f.serverKey)}`,
              emulatorPubkey: bytesToHex(f.emulatorKey),
            }),
            { status: 200 },
          )
        }
        if (path === '/v1/artifact') return new Response(JSON.stringify({ artifact: { id: 'art-1' } }), { status: 200 })
        if (path === '/v1/template') return new Response(JSON.stringify({ template: { id: 'tpl-1' } }), { status: 200 })
        if (path === '/v1/delegation') return new Response(JSON.stringify({ id: 'del-1' }), { status: 200 })
        return new Response('not found', { status: 404 })
      },
    )
    expect(ok).toBe(true)
    expect(calls).toEqual(['GET /v1/info', 'POST /v1/artifact', 'POST /v1/template', 'POST /v1/delegation'])

    // Rejects mismatched emulator key reported by executord /v1/info
    const badOk = await registerIntentV2AutoCancel(
      verifiedStub,
      'https://executor.test',
      { serverKey: f.serverKey, emulatorKey: f.emulatorKey },
      async (url) => {
        const path = new URL(String(url)).pathname
        if (path === '/v1/info') {
          return new Response(
            JSON.stringify({
              operatorPubkey: `02${bytesToHex(f.serverKey)}`,
              emulatorPubkey: bytesToHex(pubFromByte(99)),
            }),
            { status: 200 },
          )
        }
        throw new Error('must not post artifact when executord key mismatches')
      },
    )
    expect(badOk).toBe(false)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('defaults emulatorUrl, executorUrl, and NUMS backup oracles on Mutinynet while keeping mainnet backup oracles fail-closed', () => {
    vi.stubEnv('VITE_SOVEREIGN_EMULATOR_URL', '')
    vi.stubEnv('VITE_SOVEREIGN_EXECUTOR_URL', '')
    vi.stubEnv('VITE_SOVEREIGN_DESK_PUBKEY', '')
    vi.stubEnv('VITE_SOVEREIGN_ORACLE_B_PUBKEY', '')
    vi.stubEnv('VITE_SOVEREIGN_ORACLE_C_PUBKEY', '')
    const deskHex = 'ab'.repeat(32)
    vi.stubEnv('VITE_SOVEREIGN_DESKS', `sovereign:${deskHex}`)

    const mutiny = collateralAdvanceConfig('mutinynet')
    expect(mutiny.emulatorUrl).toBe('https://emulator.mutinynet.arkade.sh')
    expect(mutiny.executorUrl).toBe('https://executor.mutinynet.arkade.sh')
    expect(mutiny.deskPubkey).toBe(deskHex)
    expect(mutiny.oracleBPubkey).toBe(TESTNET_UNUSED_ORACLE_B_PUBKEY)
    expect(mutiny.oracleCPubkey).toBe(TESTNET_UNUSED_ORACLE_C_PUBKEY)

    const mainnet = collateralAdvanceConfig('bitcoin')
    expect(mainnet.emulatorUrl).toBe('https://emulator.arkade.computer')
    expect(mainnet.executorUrl).toBe('https://executor.arkade.sh')
    expect(mainnet.oracleBPubkey).toBeUndefined()
    expect(mainnet.oracleCPubkey).toBeUndefined()

    vi.stubEnv('VITE_SOVEREIGN_EXECUTOR_URL', 'none')
    expect(collateralAdvanceConfig('mutinynet').executorUrl).toBeUndefined()
  })

  it('prefers standalone VITE_ADVANCE_* config and isolates service keys from VITE_SOVEREIGN_*', () => {
    const sovDesk = '11'.repeat(32)
    const sovOracle = '22'.repeat(32)
    const sovBackup = '33'.repeat(32)
    const advDesk = 'aa'.repeat(32)
    const advOracle = 'bb'.repeat(32)
    const advOracleB = 'cc'.repeat(32)
    const advOracleC = 'dd'.repeat(32)
    const advBackup = 'ee'.repeat(32)

    vi.stubEnv('VITE_SOVEREIGN_DESK_URL', 'https://sovereign.example.com')
    vi.stubEnv('VITE_SOVEREIGN_DESK_PUBKEY', sovDesk)
    vi.stubEnv('VITE_SOVEREIGN_ORACLE_PUBKEY', sovOracle)
    vi.stubEnv('VITE_SOVEREIGN_BACKUP_PUBKEY', sovBackup)
    vi.stubEnv('VITE_ADVANCE_DESK_URL', 'https://lending.example.com/')
    vi.stubEnv('VITE_ADVANCE_DESK_PUBKEY', advDesk)
    vi.stubEnv('VITE_ADVANCE_ORACLE_PUBKEY', advOracle)
    vi.stubEnv('VITE_ADVANCE_ORACLE_B_PUBKEY', '')
    vi.stubEnv('VITE_ADVANCE_ORACLE_C_PUBKEY', '')
    vi.stubEnv('VITE_ADVANCE_BACKUP_PUBKEY', '')

    // When VITE_ADVANCE_DESK_URL is set, Sovereign keys must NOT bleed into Advance config.
    const partial = collateralAdvanceConfig('bitcoin')
    expect(partial.deskApiUrl).toBe('https://lending.example.com')
    expect(partial.deskPubkey).toBe(advDesk)
    expect(partial.oraclePubkey).toBe(advOracle)
    expect(partial.backupPubkey).toBeUndefined()
    expect(collateralAdvanceAvailable(partial, 'bitcoin')).toBe(false)

    vi.stubEnv('VITE_ADVANCE_ORACLE_B_PUBKEY', advOracleB)
    vi.stubEnv('VITE_ADVANCE_ORACLE_C_PUBKEY', advOracleC)
    vi.stubEnv('VITE_ADVANCE_BACKUP_PUBKEY', advBackup)
    vi.stubEnv('VITE_ADVANCE_MIN_USD', '10')
    const full = collateralAdvanceConfig('bitcoin')
    expect(full.oracleBPubkey).toBe(advOracleB)
    expect(full.oracleCPubkey).toBe(advOracleC)
    expect(full.backupPubkey).toBe(advBackup)
    expect(full.minAdvanceUsd).toBe(10)
    expect(collateralAdvanceAvailable(full, 'bitcoin')).toBe(true)

    vi.stubEnv('VITE_ADVANCE_MIN_USD', '0')
    expect(collateralAdvanceConfig('bitcoin').minAdvanceUsd).toBeUndefined()
  })

  it('quotes Mutinynet BTC -> Arkade USDT asset swap and sends indicative preview flag', async () => {
    const f = buildLiveFixture()
    const btcUsdtMarket = {
      pair: 'BTC/USDT',
      solver: 'ln-solver-mutinynet',
      base_asset: { id: 'btc', name: 'Bitcoin', ticker: 'BTC', decimals: 8 },
      quote_asset: { id: MUTINYNET_USDT_ASSET_ID, name: 'USDT', ticker: 'USDT', decimals: 2 },
      fee_bps: 10,
      price_feed: 'https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd',
      price_feed_schema: { type: 'json', price_path: '/bitcoin/usd' },
      price_decimals: 6,
      min_base_amount: '1000',
      max_base_amount: '100000000',
      min_quote_amount: '100',
      max_quote_amount: '63000',
    } as DiscoveredMarket

    const planned = quoteArkadeUsdAssetSwap({
      markets: [btcUsdtMarket],
      usdAssetId: MUTINYNET_USDT_ASSET_ID,
      sats: BigInt(100_000), // 0.001 BTC at $48,000 = $48 gross -> ~$47.95 net of 10 bps
      spotUsd: 48_000,
    })
    expect(planned).not.toBeNull()
    expect(planned!.quote.sourceAmount).toBe(BigInt(100_000))
    expect(Number(planned!.quote.targetAmount) / 1e6).toBeCloseTo(47.95, 1)
    // Receive-side limits ($1 min, $630 max at $48,000/BTC) tighten BTC bounds
    expect(planned!.quote.minSats).toBe(BigInt(2_084))
    expect(planned!.quote.maxSats).toBe(BigInt(1_312_500))

    // Pass 3: normalizeSovereignNetwork fails closed on empty/unknown network and mainnet rejects NUMS oracle keys
    expect(normalizeSovereignNetwork('')).toBeUndefined()
    expect(normalizeSovereignNetwork('unknown-net')).toBeUndefined()
    expect(
      collateralAdvanceAvailable(
        {
          ...f.config,
          oracleBPubkey: TESTNET_UNUSED_ORACLE_B_PUBKEY,
          oracleCPubkey: TESTNET_UNUSED_ORACLE_C_PUBKEY,
        },
        'bitcoin',
      ),
    ).toBe(false)

    let sentIndicative: boolean | undefined
    await fetchDeskCollateralQuote({
      deskApiUrl: f.config.deskApiUrl,
      request: f.request,
      payoutPkScript: f.userPkScriptHex,
      indicative: true,
      rfqId: 'ef'.repeat(32),
      fetchFn: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { indicative?: boolean }
        sentIndicative = body.indicative
        return new Response(JSON.stringify({ v: 1, type: 'rfq_quote', ...f.makeQuote('ef'.repeat(32)) }), {
          status: 200,
        })
      },
    })
    expect(sentIndicative).toBe(true)
  })

  it('inspects maturity-settled vaults (split payout, zero user payout, reboards, and batch settledBy)', async () => {
    const f = buildLiveFixture()
    const vaultTxid1 = '77'.repeat(32)

    // 1. Maturity settlement paying user 40% and writer 60%
    const splitTx = new Transaction({ version: 3 })
    splitTx.addOutput({ script: hexToBytes(f.userPkScriptHex), amount: BigInt(40_000_000) })
    splitTx.addOutput({ script: hexToBytes(f.position.writerPkScriptHex), amount: BigInt(60_000_000) })
    const splitPsbtB64 = base64.encode(splitTx.toPSBT())
    const splitIndexer: CollateralIndexerLike = {
      getVtxos: async ({ scripts }) =>
        scripts[0] === f.vaultPkScriptHex
          ? {
              vtxos: [
                {
                  txid: vaultTxid1,
                  vout: 0,
                  value: Number(f.collateralSats),
                  isSpent: true,
                  arkTxId: splitTx.id,
                },
              ],
            }
          : { vtxos: [] },
      getVirtualTxs: async () => ({ txs: [splitPsbtB64] }),
    }
    expect(await inspectCollateralAdvanceChainState(f.position, splitIndexer)).toEqual({
      state: 'settled',
      fillTxid: vaultTxid1,
      settleTxid: splitTx.id.toLowerCase(),
      settlePayoutSats: '40000000',
    })

    // 2. Maturity settlement at/below strike: 100% to writer, 0 sats to user
    const writerOnlyTx = new Transaction({ version: 3 })
    writerOnlyTx.addOutput({ script: hexToBytes(f.position.writerPkScriptHex), amount: f.collateralSats })
    const writerOnlyIndexer: CollateralIndexerLike = {
      getVtxos: async ({ scripts }) =>
        scripts[0] === f.vaultPkScriptHex
          ? {
              vtxos: [
                {
                  txid: vaultTxid1,
                  vout: 0,
                  value: Number(f.collateralSats),
                  isSpent: true,
                  spentBy: writerOnlyTx.id,
                },
              ],
            }
          : { vtxos: [] },
      getVirtualTxs: async () => ({ txs: [base64.encode(writerOnlyTx.toPSBT())] }),
    }
    expect(await inspectCollateralAdvanceChainState(f.position, writerOnlyIndexer)).toEqual({
      state: 'settled',
      fillTxid: vaultTxid1,
      settleTxid: writerOnlyTx.id.toLowerCase(),
      settlePayoutSats: '0',
    })

    // 3. Reboarded vault: live renewed coin stays filled even though original vault coin is spent
    const reboardTx = new Transaction({ version: 3 })
    reboardTx.addOutput({ script: hexToBytes(f.vaultPkScriptHex), amount: f.collateralSats })
    const reboardTxid = reboardTx.id.toLowerCase()
    const liveReboardIndexer: CollateralIndexerLike = {
      getVtxos: async ({ scripts }) =>
        scripts[0] === f.vaultPkScriptHex
          ? {
              vtxos: [
                { txid: vaultTxid1, vout: 0, value: Number(f.collateralSats), isSpent: true, spentBy: reboardTxid },
                { txid: reboardTxid, vout: 0, value: Number(f.collateralSats), isSpent: false },
              ],
            }
          : { vtxos: [] },
      getVirtualTxs: async () => ({ txs: [] }),
    }
    expect(await inspectCollateralAdvanceChainState(f.position, liveReboardIndexer)).toEqual({
      state: 'filled',
      fillTxid: reboardTxid,
    })

    // 4. Reboard in flight (new coin not yet listed in getVtxos, but spending PSBT pays vaultPkScriptHex)
    const lagReboardIndexer: CollateralIndexerLike = {
      getVtxos: async ({ scripts }) =>
        scripts[0] === f.vaultPkScriptHex
          ? {
              vtxos: [
                { txid: vaultTxid1, vout: 0, value: Number(f.collateralSats), isSpent: true, spentBy: reboardTxid },
              ],
            }
          : { vtxos: [] },
      getVirtualTxs: async () => ({ txs: [base64.encode(reboardTx.toPSBT())] }),
    }
    expect(await inspectCollateralAdvanceChainState(f.position, lagReboardIndexer)).toEqual({
      state: 'filled',
      fillTxid: reboardTxid,
    })

    // 5. Reboarded-then-settled vault chain (tx1 -> reboardTx -> splitTx) resolves settled
    const reboardThenSettledIndexer: CollateralIndexerLike = {
      getVtxos: async ({ scripts }) =>
        scripts[0] === f.vaultPkScriptHex
          ? {
              vtxos: [
                { txid: vaultTxid1, vout: 0, value: Number(f.collateralSats), isSpent: true, spentBy: reboardTxid },
                { txid: reboardTxid, vout: 0, value: Number(f.collateralSats), isSpent: true, arkTxId: splitTx.id },
              ],
            }
          : { vtxos: [] },
      getVirtualTxs: async () => ({ txs: [base64.encode(reboardTx.toPSBT()), splitPsbtB64] }),
    }
    expect(await inspectCollateralAdvanceChainState(f.position, reboardThenSettledIndexer)).toEqual({
      state: 'settled',
      fillTxid: vaultTxid1,
      settleTxid: splitTx.id.toLowerCase(),
      settlePayoutSats: '40000000',
    })

    // 6. Batch commitment settledBy fallback without virtual tx details omits settlePayoutSats instead of faking 0
    const batchCommitTxid = '88'.repeat(32)
    const batchSettledIndexer: CollateralIndexerLike = {
      getVtxos: async ({ scripts }) =>
        scripts[0] === f.vaultPkScriptHex
          ? {
              vtxos: [
                {
                  txid: vaultTxid1,
                  vout: 0,
                  value: Number(f.collateralSats),
                  isSpent: true,
                  settledBy: batchCommitTxid,
                },
              ],
            }
          : { vtxos: [] },
      getVirtualTxs: async () => ({ txs: [] }),
    }
    expect(await inspectCollateralAdvanceChainState(f.position, batchSettledIndexer)).toEqual({
      state: 'settled',
      fillTxid: vaultTxid1,
      settleTxid: batchCommitTxid,
    })
  })

  it('reconciles mature filled positions live and enforces terminal storage rules for settled records', async () => {
    const f = buildLiveFixture()
    const fillTxid = '77'.repeat(32)
    const filledPos: CollateralAdvancePositionRecord = {
      ...f.position,
      status: 'filled',
      fillTxid,
    }
    saveCollateralAdvancePosition(filledPos, f.nowSec)

    // Before expiry: does not need reconcile; at/after expiry: needs reconcile
    expect(needsCollateralAdvanceReconcile(filledPos, filledPos.expiry - 1)).toBe(false)
    expect(needsCollateralAdvanceReconcile(filledPos, filledPos.expiry)).toBe(true)

    const settleTx = new Transaction({ version: 3 })
    settleTx.addOutput({ script: hexToBytes(f.userPkScriptHex), amount: BigInt(35_000_000) })
    settleTx.addOutput({ script: hexToBytes(f.position.writerPkScriptHex), amount: BigInt(65_000_000) })
    const indexer: CollateralIndexerLike = {
      getVtxos: async ({ scripts }) =>
        scripts[0] === f.vaultPkScriptHex
          ? {
              vtxos: [
                { txid: fillTxid, vout: 0, value: Number(f.collateralSats), isSpent: true, arkTxId: settleTx.id },
              ],
            }
          : { vtxos: [] },
      getVirtualTxs: async () => ({ txs: [base64.encode(settleTx.toPSBT())] }),
    }

    const settleNow = filledPos.expiry + 300
    const recorded: CollateralAdvancePositionRecord[] = []
    const res = await reconcileLiveCollateralAdvance({
      position: filledPos,
      arkServerUrl: 'https://ark.example',
      emulatorUrl: f.config.emulatorUrl,
      network: 'mutinynet',
      nowSec: settleNow,
      recordPosition: (p) => recorded.push(p),
      deps: { indexer },
    })
    expect(res.status).toBe('settled')
    expect(recorded).toHaveLength(1)

    const stored = loadCollateralAdvancePositions().find((p) => p.rfqId === filledPos.rfqId)
    expect(stored).toMatchObject({
      status: 'settled',
      fillTxid,
      settleTxid: settleTx.id.toLowerCase(),
      settlePayoutSats: '35000000',
      settledAt: settleNow * 1000,
    })
    expect(needsCollateralAdvanceReconcile(stored!, settleNow)).toBe(false)

    // Terminal protection: settled never regresses to filled, cancelled, or closed
    saveCollateralAdvancePosition({ ...stored!, status: 'filled', settleTxid: undefined }, settleNow + 10)
    saveCollateralAdvancePosition({ ...stored!, status: 'closed', closeTxid: 'aa'.repeat(32) }, settleNow + 20)
    const afterAttempts = loadCollateralAdvancePositions().find((p) => p.rfqId === filledPos.rfqId)
    expect(afterAttempts?.status).toBe('settled')
    expect(afterAttempts?.settleTxid).toBe(settleTx.id.toLowerCase())
    expect(afterAttempts?.settlePayoutSats).toBe('35000000')

    // Closed never gets overwritten to settled
    const closedPos: CollateralAdvancePositionRecord = {
      ...f.position,
      rfqId: 'dd'.repeat(32),
      status: 'closed',
      closeTxid: 'ee'.repeat(32),
      closePayoutSats: '30000000',
      closedAt: f.nowSec * 1000,
    }
    saveCollateralAdvancePosition(closedPos, f.nowSec)
    saveCollateralAdvancePosition({ ...closedPos, status: 'settled', settleTxid: 'ff'.repeat(32) }, settleNow)
    expect(loadCollateralAdvancePositions().find((p) => p.rfqId === closedPos.rfqId)?.status).toBe('closed')
  })
})
