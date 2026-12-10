import { ArkAddress, DefaultVtxo } from '@arkade-os/sdk'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { describe, expect, it, vi } from 'vitest'
import {
  COLLATERAL_ADVANCE_MIN_VOID_AFTER_S,
  CollateralAdvanceFundingUncertain,
  CollateralAdvanceRejected,
  MAX_SATORA_FUNDING_WINDOW_S,
  MIN_VHTLC_COIN_EXPIRY_MARGIN_S,
  SOVEREIGN_OPTION_INTENT_V2_PROGRAM_ID,
  SOVEREIGN_OPTION_VAULT_V4_PROGRAM_ID,
  UNFUNDED_RECONCILE_GRACE_S,
  computeAllInCostDisclosure,
  deriveOptionIntentV2,
  deriveOptionVaultV4,
  executeCollateralAdvance,
  reconcileCollateralAdvance,
  verifyCollateralAdvanceQuote,
  type CollateralAdvancePositionRecord,
  type CollateralAdvanceRequestParams,
  type PinnedSovereignKeys,
  type SovereignCollateralQuote,
} from '../../../lib/usdc/collateralAdvance'
import type { ToUsdcSwap, UsdcSwapQuote } from '../../../lib/usdc/satora'
import { needsRefund, type UsdcSwapRecord } from '../../../lib/usdc/swaps'

const pubFromByte = (b: number): Uint8Array => {
  const priv = new Uint8Array(32)
  priv[31] = b
  return secp256k1.getPublicKey(priv, true)
}

const xOnlyFromByte = (b: number): Uint8Array => pubFromByte(b).subarray(1)
const xOnlyHex = (b: number): string => bytesToHex(xOnlyFromByte(b))

const buildFixture = () => {
  const serverKey = xOnlyFromByte(51)
  const emulatorKey = pubFromByte(52)
  const deskPk = xOnlyFromByte(53)
  const userPk = xOnlyFromByte(54)
  const oraclePk = xOnlyFromByte(55)
  const oracleBPk = xOnlyFromByte(56)
  const oracleCPk = xOnlyFromByte(57)
  const backupPk = xOnlyFromByte(58)
  const vhtlcKey = xOnlyFromByte(59)
  const exit = BigInt(2_048)
  const fallbackDelay = BigInt(22_016)
  const finalExitDelay = BigInt(108_032)
  const voidAfter = COLLATERAL_ADVANCE_MIN_VOID_AFTER_S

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
  const mockVhtlcVtxo = new DefaultVtxo.Script({
    pubKey: vhtlcKey,
    serverPubKey: serverKey,
    csvTimelock: { type: 'seconds', value: exit },
  })

  const vhtlcAddress = mockVhtlcVtxo.address('tark', serverKey).encode()
  const vhtlcPkScriptHex = bytesToHex(ArkAddress.decode(vhtlcAddress).pkScript).toLowerCase()
  const userPkScriptHex = bytesToHex(userVtxo.pkScript).toLowerCase()
  const deskPkScriptHex = bytesToHex(deskVtxo.pkScript).toLowerCase()

  const nowSec = 1_796_730_000
  const expirySec = nowSec + 108 * 86_400 - ((nowSec + 108 * 86_400) % 300)
  const deadlineSec = nowSec + 180
  const vhtlcRefundLocktimeSec = nowSec + 48 * 3600
  const evmRefundLocktimeSec = nowSec + 24 * 3600
  const minCoinExpirySec = vhtlcRefundLocktimeSec + MIN_VHTLC_COIN_EXPIRY_MARGIN_S

  const collateralSats = BigInt(40_000_000) // 0.40 BTC
  const payoutSats = BigInt(19_200_000) // 0.192 BTC (< 0.20 BTC Satora cap)
  const premiumSats = collateralSats - payoutSats // 0.208 BTC
  const spotCents = 4_800_000 // $48,000
  const strikeCents = 2_500_000 // $25,000
  const limitCents = 8_000_000 // $80,000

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

  const request: CollateralAdvanceRequestParams = {
    kind: 7,
    collateralSats,
    strikeCents,
    limitCents,
    expirySec,
    payoutMode: 'usdc',
    userPubkey: bytesToHex(userPk),
    userPkScript: userPkScriptHex,
  }

  const makeQuote = (
    payoutScriptHex: string,
    overrides?: Partial<SovereignCollateralQuote['profile']>,
    payoutOverride?: bigint,
  ): SovereignCollateralQuote => {
    const payoutProgram = hexToBytes(payoutScriptHex.slice(4))
    const qPayout = payoutOverride ?? payoutSats
    const qPremium = collateralSats - qPayout
    const vVoidAfter = BigInt(overrides?.void_after ?? Number(voidAfter))
    const vDeadline = BigInt(overrides?.deadline ?? deadlineSec)
    const vault = deriveOptionVaultV4({
      kind: 7,
      writerPk: deskPk,
      holderPk: userPk,
      writerProgram: deskVtxo.tweakedPublicKey,
      holderProgram: userVtxo.tweakedPublicKey,
      strike: BigInt(strikeCents),
      limit: BigInt(limitCents),
      collateral: collateralSats,
      premium: qPremium,
      expiry: BigInt(expirySec),
      oraclePk,
      oracleBPk,
      oracleCPk,
      backupPk,
      voidAfter: vVoidAfter,
      fallbackDelay,
      finalExitDelay,
      serverKey,
      emulatorKey,
      hrp: 'tark',
    })
    const intent = deriveOptionIntentV2({
      userPk,
      userProgram: userVtxo.tweakedPublicKey,
      solverProgram: deskVtxo.tweakedPublicKey,
      optionProgram: vault.tweakedPublicKey,
      payoutProgram,
      side: 1,
      fundingMode: 1,
      collateral: collateralSats,
      premium: qPremium,
      payoutAmount: qPayout,
      deadline: vDeadline,
      exit,
      serverKey,
      emulatorKey,
      hrp: 'tark',
    })
    return {
      rfq_id: 'ab'.repeat(32),
      from_amount: collateralSats.toString(),
      to_amount: qPayout.toString(),
      vault_premium: qPremium.toString(),
      solver_pubkey: bytesToHex(deskPk),
      valid_until: Number(vDeadline),
      vault_program_id: SOVEREIGN_OPTION_VAULT_V4_PROGRAM_ID,
      intent_program_id: SOVEREIGN_OPTION_INTENT_V2_PROGRAM_ID,
      profile: {
        side: 1,
        funding_mode: 1,
        kind: 7,
        strike: strikeCents,
        limit: limitCents,
        expiry: expirySec,
        payout_pk_script: payoutScriptHex,
        payout_amount: qPayout.toString(),
        min_coin_expiry: minCoinExpirySec,
        writer_pubkey: bytesToHex(deskPk),
        writer_pk_script: deskPkScriptHex,
        holder_pubkey: bytesToHex(userPk),
        holder_pk_script: userPkScriptHex,
        oracle_pubkey: bytesToHex(oraclePk),
        oracle_b_pubkey: bytesToHex(oracleBPk),
        oracle_c_pubkey: bytesToHex(oracleCPk),
        backup_pubkey: bytesToHex(backupPk),
        void_after: Number(vVoidAfter),
        fallback_delay: Number(fallbackDelay),
        final_exit_delay: Number(finalExitDelay),
        deadline: Number(vDeadline),
        exit: Number(exit),
        intent_address: intent.address,
        vault_address: vault.address,
        ...overrides,
      },
    }
  }

  const makeSwapQuote = (sats: bigint): UsdcSwapQuote => ({
    sourceAmount: sats,
    // ~69 bps drag vs $48,000 spot
    targetAmount: (sats * BigInt(47_666)) / BigInt(100),
    minSats: BigInt(335),
    maxSats: BigInt(20_000_000), // 0.20 BTC live Satora ceiling
    feeSats: Math.round(Number(sats) * 0.005) + 8,
    protocolFeeSats: Math.round(Number(sats) * 0.005),
  })

  const makeCreatedSwap = (sats: bigint, quoteForSats = makeSwapQuote(sats)): ToUsdcSwap => ({
    vhtlcAddress,
    fundSats: Number(sats),
    record: {
      id: 'swap-001',
      direction: 'toUsdc',
      createdAt: nowSec * 1000,
      updatedAt: nowSec * 1000,
      sourceAmount: sats.toString(),
      targetAmount: quoteForSats.targetAmount.toString(),
      status: 'pending',
      arkAddress: userVtxo.address('tark', serverKey).encode(),
      funded: false,
    },
  })

  const swapQuote = makeSwapQuote(payoutSats)
  const createdSwap = makeCreatedSwap(payoutSats, swapQuote)
  const validFundingCoins = [{ valueSats: collateralSats, expiresAtSec: minCoinExpirySec + 3600 }]

  return {
    pinned,
    request,
    makeQuote,
    makeSwapQuote,
    makeCreatedSwap,
    swapQuote,
    createdSwap,
    validFundingCoins,
    vhtlcAddress,
    vhtlcPkScriptHex,
    userPkScriptHex,
    deskPkScriptHex,
    nowSec,
    expirySec,
    deadlineSec,
    vhtlcRefundLocktimeSec,
    evmRefundLocktimeSec,
    minCoinExpirySec,
    collateralSats,
    payoutSats,
    premiumSats,
    spotCents,
    strikeCents,
    limitCents,
    exit,
    fallbackDelay,
    finalExitDelay,
  }
}

describe('collateralAdvance Taproot Go/TS parity', () => {
  it('rebuilds OptionIntentV2 and OptionVaultV4 pkScripts byte-for-byte identical to Go ark-lib', () => {
    const intentServer = xOnlyFromByte(75)
    const intentV2 = deriveOptionIntentV2({
      userPk: xOnlyFromByte(71),
      userProgram: xOnlyFromByte(71),
      solverProgram: xOnlyFromByte(72),
      optionProgram: xOnlyFromByte(73),
      payoutProgram: xOnlyFromByte(74),
      side: 1,
      fundingMode: 1,
      collateral: BigInt(40_000_000),
      premium: BigInt(20_800_000),
      payoutAmount: BigInt(19_200_000),
      deadline: BigInt(1_800_000_000),
      exit: BigInt(2_048),
      serverKey: intentServer,
      emulatorKey: pubFromByte(76),
      hrp: 'tark',
    })
    expect(bytesToHex(intentV2.pkScript)).toBe('5120004aadcb1840d8dc6b5d585c8c55573fba5d049d4f317b13f754e01b3f2c25f2')

    const vaultServer = xOnlyFromByte(88)
    const vaultV4 = deriveOptionVaultV4({
      kind: 7,
      writerPk: xOnlyFromByte(81),
      holderPk: xOnlyFromByte(82),
      writerProgram: xOnlyFromByte(81),
      holderProgram: xOnlyFromByte(82),
      strike: BigInt(2_500_000),
      limit: BigInt(5_000_000),
      collateral: BigInt(100_000_000),
      premium: BigInt(52_000_000),
      expiry: BigInt(1_795_593_000),
      oraclePk: xOnlyFromByte(83),
      oracleBPk: xOnlyFromByte(84),
      oracleCPk: xOnlyFromByte(85),
      backupPk: xOnlyFromByte(86),
      voidAfter: BigInt(7 * 86_400),
      fallbackDelay: BigInt(22_016),
      finalExitDelay: BigInt(108_032),
      serverKey: vaultServer,
      emulatorKey: pubFromByte(89),
      hrp: 'tark',
    })
    expect(bytesToHex(vaultV4.pkScript)).toBe('5120e803ee2822dcf491d0cea7d6257b769bb03b55ac7d20169eef80f4e64934a5a7')
  })
})

describe('computeAllInCostDisclosure', () => {
  it('computes all-in option + Satora drag, 5% claim abort floor, cap overflow flag, and non-loan copy', () => {
    const f = buildFixture()
    const d = computeAllInCostDisclosure({
      collateralSats: f.collateralSats,
      payoutSats: f.payoutSats,
      strikeCents: f.strikeCents,
      limitCents: f.limitCents,
      spotCents: f.spotCents,
      expirySec: f.expirySec,
      nowSec: f.nowSec,
      swapQuote: f.swapQuote,
    })
    expect(d.exceedsSwapCap).toBe(false)
    expect(d.expectedUsdc).toBeCloseTo(9151.87, 1)
    expect(d.minClaimFloorUsdc).toBeCloseTo((d.expectedUsdc ?? 0) * 0.95, 2)
    expect(d.claimAbortCeilingBps).toBe(500)
    expect(d.swapAllInDragBps).toBeGreaterThan(60)
    expect(d.swapAllInDragBps).toBeLessThan(80)
    expect(d.allInCostUsd).toBeGreaterThan(d.optionCostUsd)
    expect(d.disclosureText).not.toMatch(/\bloan\b|\bborrow/i)

    const overCap = computeAllInCostDisclosure({
      collateralSats: BigInt(50_000_000),
      payoutSats: BigInt(25_000_000),
      strikeCents: f.strikeCents,
      limitCents: f.limitCents,
      spotCents: f.spotCents,
      expirySec: f.expirySec,
      nowSec: f.nowSec,
      swapQuote: { ...f.swapQuote, sourceAmount: BigInt(25_000_000) },
    })
    expect(overCap.exceedsSwapCap).toBe(true)
  })

  it('measures cost and rate against expected received USD while exposing the enforced slippage floor', () => {
    const f = buildFixture()
    const base = {
      collateralSats: f.collateralSats,
      payoutSats: f.payoutSats,
      strikeCents: f.strikeCents,
      limitCents: f.limitCents,
      spotCents: f.spotCents,
      expirySec: f.expirySec,
      nowSec: f.nowSec,
      swapQuote: f.swapQuote,
    }
    const free = computeAllInCostDisclosure(base)
    const floorUsd = Math.floor((free.expectedUsdc ?? 0) - 100)
    const floored = computeAllInCostDisclosure({ ...base, minTargetUsdc: BigInt(floorUsd * 1e6) })
    expect(floored.allInCostUsd).toBeCloseTo(floored.strikeUsd - (free.expectedUsdc ?? 0), 6)
    expect(floored.allInCostUsd).toBeCloseTo(free.allInCostUsd, 6)
    expect(floored.impliedAnnualizedRatePct).toBeCloseTo(free.impliedAnnualizedRatePct, 6)
    expect(floored.minClaimFloorUsdc).toBe(floorUsd)
  })
})

describe('verifyCollateralAdvanceQuote', () => {
  it('accepts valid Arrangement B quote bound to locally reconstructed V4 vault, V2 intent, and Satora VHTLC', () => {
    const f = buildFixture()
    const quote = f.makeQuote(f.vhtlcPkScriptHex)
    const verified = verifyCollateralAdvanceQuote({
      quote,
      request: f.request,
      pinned: f.pinned,
      spotCents: f.spotCents,
      nowSec: f.nowSec,
      expectedExitSec: f.exit,
      expectedFallbackDelaySec: f.fallbackDelay,
      expectedFinalExitDelaySec: f.finalExitDelay,
      swap: {
        quote: f.swapQuote,
        created: f.createdSwap,
        vhtlcRefundLocktimeSec: f.vhtlcRefundLocktimeSec,
        evmRefundLocktimeSec: f.evmRefundLocktimeSec,
      },
      fundingCoins: f.validFundingCoins,
    })
    expect(verified.vaultAddress).toBe(quote.profile.vault_address)
    expect(verified.intentAddress).toBe(quote.profile.intent_address)
    expect(verified.payoutPkScriptHex).toBe(f.vhtlcPkScriptHex)
    expect(verified.requiredCoinExpirySec).toBe(f.minCoinExpirySec)
  })

  it('rejects tampered keys, 24h voidAfter, Satora cap/window breaches, VHTLC mismatch, missing/short coins, and bad rebuild', () => {
    const f = buildFixture()
    const baseQuote = f.makeQuote(f.vhtlcPkScriptHex)
    const baseInput = {
      quote: baseQuote,
      request: f.request,
      pinned: f.pinned,
      spotCents: f.spotCents,
      nowSec: f.nowSec,
      expectedExitSec: f.exit,
      expectedFallbackDelaySec: f.fallbackDelay,
      expectedFinalExitDelaySec: f.finalExitDelay,
      swap: {
        quote: f.swapQuote,
        created: f.createdSwap,
        vhtlcRefundLocktimeSec: f.vhtlcRefundLocktimeSec,
        evmRefundLocktimeSec: f.evmRefundLocktimeSec,
      },
      fundingCoins: f.validFundingCoins,
    }

    // Tampered backup relayer oracleB
    expect(() =>
      verifyCollateralAdvanceQuote({
        ...baseInput,
        quote: { ...baseQuote, profile: { ...baseQuote.profile, oracle_b_pubkey: xOnlyHex(99) } },
      }),
    ).toThrow(CollateralAdvanceRejected)

    // 24h voidAfter (< 7d minimum)
    expect(() =>
      verifyCollateralAdvanceQuote({
        ...baseInput,
        quote: f.makeQuote(f.vhtlcPkScriptHex, { void_after: 86_400 }),
      }),
    ).toThrow(/voidAfter/)

    // Holder script hijacked to Satora VHTLC instead of user wallet
    expect(() =>
      verifyCollateralAdvanceQuote({
        ...baseInput,
        quote: { ...baseQuote, profile: { ...baseQuote.profile, holder_pk_script: f.vhtlcPkScriptHex } },
      }),
    ).toThrow(/holder_pk_script/)

    // Quote payout_pk_script differs from locally verified Satora VHTLC
    expect(() =>
      verifyCollateralAdvanceQuote({
        ...baseInput,
        quote: f.makeQuote(f.userPkScriptHex),
      }),
    ).toThrow(/Satora VHTLC/)

    // Satora fundSats off by 1 sat
    expect(() =>
      verifyCollateralAdvanceQuote({
        ...baseInput,
        swap: {
          ...baseInput.swap,
          created: { ...f.createdSwap, fundSats: Number(f.payoutSats) + 1 },
        },
      }),
    ).toThrow(/fundSats/)

    // Advance exceeds Satora maxSats ceiling
    expect(() =>
      verifyCollateralAdvanceQuote({
        ...baseInput,
        swap: {
          ...baseInput.swap,
          quote: { ...f.swapQuote, maxSats: f.payoutSats - BigInt(1) },
        },
      }),
    ).toThrow(/per-swap cap/)

    // Pass 3: OptionIntentV2 deadline exceeding MAX_INTENT_DEADLINE_S (10 min) fails closed
    expect(() =>
      verifyCollateralAdvanceQuote({
        ...baseInput,
        quote: f.makeQuote(f.vhtlcPkScriptHex, { deadline: f.nowSec + MAX_SATORA_FUNDING_WINDOW_S + 60 }),
      }),
    ).toThrow(/unsafe/)

    // M-3: OptionIntentV2 deadline within MAX_INTENT_DEADLINE_S but past swapCreatedAtSec + maxFundingWindowSec
    expect(() =>
      verifyCollateralAdvanceQuote({
        ...baseInput,
        quote: f.makeQuote(f.vhtlcPkScriptHex, { deadline: f.nowSec + 200 }),
        swap: {
          ...baseInput.swap,
          swapCreatedAtSec: f.nowSec - 500,
        },
      }),
    ).toThrow(/funding acceptance window/)

    // M-4: Missing fundingCoins fails closed in USDC mode
    expect(() =>
      verifyCollateralAdvanceQuote({
        ...baseInput,
        fundingCoins: undefined,
      }),
    ).toThrow(/explicit fundingCoins/)

    // M-4: Coin missing expiresAtSec fails closed in USDC mode
    expect(() =>
      verifyCollateralAdvanceQuote({
        ...baseInput,
        fundingCoins: [{ valueSats: f.collateralSats }],
      }),
    ).toThrow(/missing expiresAtSec/)

    // M-4: User funding coin expires before Satora VHTLC refund locktime + margin
    expect(() =>
      verifyCollateralAdvanceQuote({
        ...baseInput,
        fundingCoins: [{ valueSats: f.collateralSats, expiresAtSec: f.vhtlcRefundLocktimeSec - 60 }],
      }),
    ).toThrow(/renew VTXOs/)

    // M-4: Eligible coins sum to less than collateral
    expect(() =>
      verifyCollateralAdvanceQuote({
        ...baseInput,
        fundingCoins: [{ valueSats: f.collateralSats - BigInt(1), expiresAtSec: f.minCoinExpirySec + 3600 }],
      }),
    ).toThrow(/cover full collateral/)

    // Quote min_coin_expiry too low for desk float inheritance
    expect(() =>
      verifyCollateralAdvanceQuote({
        ...baseInput,
        quote: f.makeQuote(f.vhtlcPkScriptHex, { min_coin_expiry: f.nowSec + 3600 }),
      }),
    ).toThrow(/min_coin_expiry/)

    // Tampered vault_address fails cryptographic rebuild check
    expect(() =>
      verifyCollateralAdvanceQuote({
        ...baseInput,
        quote: { ...baseQuote, profile: { ...baseQuote.profile, vault_address: 'tark1qqqqqqqqqq' } },
      }),
    ).toThrow(/vault_address/)
  })
})

describe('executeCollateralAdvance and reconcileCollateralAdvance scenarios', () => {
  it('happy path (H-2/H-3/M-4): sizes with tick buffer, pins bound payout_amount, persists position & swap BEFORE funding, and verifies funded VHTLC expiry', async () => {
    const f = buildFixture()
    const events: string[] = []
    const swapRecords: UsdcSwapRecord[] = []
    const positions: CollateralAdvancePositionRecord[] = []
    const forgetSwap = vi.fn(async () => {
      events.push('forgetSwap')
    })

    // Simulate a live desk whose fresh advance ticks down by 5,000 sats between indicative and bound quotes,
    // which is absorbed cleanly by the default 10 bps buffer (19,200 sats)!
    const freshBoundAdvance = f.payoutSats - BigInt(5_000)
    const expectedPinned = f.payoutSats - (f.payoutSats * BigInt(10)) / BigInt(10_000)

    const res = await executeCollateralAdvance({
      request: f.request,
      pinned: f.pinned,
      spotCents: f.spotCents,
      nowSec: () => f.nowSec,
      expectedExitSec: f.exit,
      expectedFallbackDelaySec: f.fallbackDelay,
      expectedFinalExitDelaySec: f.finalExitDelay,
      fundingCoins: f.validFundingCoins,
      requestQuote: async ({ payoutPkScript, payoutAmount, minCoinExpiry }) => {
        if (payoutPkScript !== f.vhtlcPkScriptHex) {
          events.push('quote:indicative')
          return f.makeQuote(payoutPkScript)
        }
        events.push(`quote:bound:pinned=${String(payoutAmount)}`)
        expect(payoutAmount).toBe(expectedPinned)
        expect(payoutAmount! <= freshBoundAdvance).toBe(true)
        return f.makeQuote(payoutPkScript, minCoinExpiry ? { min_coin_expiry: minCoinExpiry } : undefined, payoutAmount)
      },
      registerAutoCancel: async () => {
        events.push('registerAutoCancel')
      },
      recordPosition: (p) => {
        events.push(`recordPosition:${p.status}`)
        positions.push(p)
      },
      inspectFundedVhtlcCoin: async () => {
        events.push('inspectFundedVhtlcCoin')
        return { expiresAtSec: f.minCoinExpirySec + 3600 }
      },
      satora: {
        fetchQuote: async (sats) => f.makeSwapQuote(sats),
        createSwap: async (sats) => ({
          swap: f.makeCreatedSwap(sats),
          vhtlcRefundLocktimeSec: f.vhtlcRefundLocktimeSec,
          evmRefundLocktimeSec: f.evmRefundLocktimeSec,
        }),
        createdTerms: (r) => ({ sourceAmount: BigInt(r.sourceAmount), targetAmount: BigInt(r.targetAmount) }),
        forgetSwap,
        recordSwap: (r) => {
          events.push(`recordSwap:funded=${String(r.funded)}:attempted=${String(r.fundingAttempted)}`)
          swapRecords.push(r)
        },
      },
      fundIntent: async (_addr, amount) => {
        events.push(`fundIntent:${amount.toString()}`)
        return '11'.repeat(32)
      },
      waitForFill: async () => {
        events.push('deskFilled')
        return { status: 'filled', fillTxid: '22'.repeat(32) }
      },
      cancelIntent: async () => '99'.repeat(32),
    })

    expect(res.status).toBe('filled')
    expect(res.position.status).toBe('filled')
    expect(res.position.payoutSats).toBe(expectedPinned.toString())
    if (res.status === 'filled') {
      expect(res.vhtlcCoinExpiryWarning).toBeUndefined()
    }
    expect(forgetSwap).not.toHaveBeenCalled()
    expect(events).toEqual([
      'quote:indicative',
      `quote:bound:pinned=${expectedPinned.toString()}`,
      'registerAutoCancel',
      'recordPosition:funding_attempted',
      'recordSwap:funded=false:attempted=true',
      `fundIntent:${f.collateralSats.toString()}`,
      'recordPosition:funding_attempted',
      'deskFilled',
      'inspectFundedVhtlcCoin',
      'recordSwap:funded=true:attempted=true',
      'recordPosition:filled',
    ])
    expect(swapRecords.at(-1)?.arkadeTxid).toBe('22'.repeat(32))
    expect(positions[0]?.intentAddress).toBe(res.verified.intentAddress)
    expect(positions[0]?.vaultAddress).toBe(res.verified.vaultAddress)
    expect(positions[0]?.swapId).toBe('swap-001')
  })

  it('H-2 live tick exceeding buffer: desk refuses bound quote -> forgets unfunded Satora swap without persisting position or funding', async () => {
    const f = buildFixture()
    const forgetSwap = vi.fn(async () => {})
    const recordPosition = vi.fn()
    const fundIntent = vi.fn(async () => '11'.repeat(32))

    await expect(
      executeCollateralAdvance({
        request: f.request,
        pinned: f.pinned,
        spotCents: f.spotCents,
        nowSec: () => f.nowSec,
        expectedExitSec: f.exit,
        expectedFallbackDelaySec: f.fallbackDelay,
        expectedFinalExitDelaySec: f.finalExitDelay,
        fundingCoins: f.validFundingCoins,
        requestQuote: async ({ payoutPkScript }) => {
          if (payoutPkScript !== f.vhtlcPkScriptHex) return f.makeQuote(payoutPkScript)
          throw new Error('price moved')
        },
        recordPosition,
        satora: {
          fetchQuote: async (sats) => f.makeSwapQuote(sats),
          createSwap: async (sats) => ({
            swap: f.makeCreatedSwap(sats),
            vhtlcRefundLocktimeSec: f.vhtlcRefundLocktimeSec,
            evmRefundLocktimeSec: f.evmRefundLocktimeSec,
          }),
          createdTerms: (r) => ({ sourceAmount: BigInt(r.sourceAmount), targetAmount: BigInt(r.targetAmount) }),
          forgetSwap,
          recordSwap: () => {},
        },
        fundIntent,
        waitForFill: async () => ({ status: 'expired' }),
        cancelIntent: async () => '99'.repeat(32),
      }),
    ).rejects.toThrow(/price moved/)

    expect(fundIntent).not.toHaveBeenCalled()
    expect(recordPosition).not.toHaveBeenCalled()
    expect(forgetSwap).toHaveBeenCalledWith('swap-001')
  })

  it('desk no-fill: cancels OptionIntentV2 FIRST, marks position cancelled, and ONLY forgets Satora swap AFTER cancel finalizes', async () => {
    const f = buildFixture()
    const events: string[] = []
    const forgetSwap = vi.fn(async () => {
      events.push('forgetSwap')
    })

    const res = await executeCollateralAdvance({
      request: f.request,
      pinned: f.pinned,
      spotCents: f.spotCents,
      nowSec: () => f.nowSec,
      expectedExitSec: f.exit,
      expectedFallbackDelaySec: f.fallbackDelay,
      expectedFinalExitDelaySec: f.finalExitDelay,
      advanceBufferBps: 0,
      fundingCoins: f.validFundingCoins,
      requestQuote: async ({ payoutPkScript, payoutAmount, minCoinExpiry }) =>
        f.makeQuote(payoutPkScript, minCoinExpiry ? { min_coin_expiry: minCoinExpiry } : undefined, payoutAmount),
      recordPosition: (p) => {
        events.push(`pos:${p.status}`)
      },
      satora: {
        fetchQuote: async (sats) => f.makeSwapQuote(sats),
        createSwap: async (sats) => ({
          swap: f.makeCreatedSwap(sats),
          vhtlcRefundLocktimeSec: f.vhtlcRefundLocktimeSec,
          evmRefundLocktimeSec: f.evmRefundLocktimeSec,
        }),
        createdTerms: (r) => ({ sourceAmount: BigInt(r.sourceAmount), targetAmount: BigInt(r.targetAmount) }),
        forgetSwap,
        recordSwap: () => {},
      },
      fundIntent: async () => {
        events.push('fundIntent')
        return '11'.repeat(32)
      },
      waitForFill: async () => {
        events.push('deskExpired')
        return { status: 'expired' }
      },
      cancelIntent: async () => {
        events.push('cancelIntent')
        return '33'.repeat(32)
      },
    })

    expect(res.status).toBe('cancelled')
    if (res.status === 'cancelled') {
      expect(res.cancelTxid).toBe('33'.repeat(32))
      expect(res.swapForgotten).toBe(true)
    }
    expect(events).toEqual([
      'pos:funding_attempted',
      'fundIntent',
      'pos:funding_attempted',
      'deskExpired',
      'pos:cancelling',
      'cancelIntent',
      'pos:cancelled',
      'forgetSwap',
    ])
  })

  it('H-3 ambiguous funding timeout & crash recovery: throws CollateralAdvanceFundingUncertain and reconciles both filled and expired-open intents safely', async () => {
    const f = buildFixture()
    let latestPos: CollateralAdvancePositionRecord | undefined
    const forgetSwap = vi.fn(async () => {})

    let caught: unknown
    try {
      await executeCollateralAdvance({
        request: f.request,
        pinned: f.pinned,
        spotCents: f.spotCents,
        nowSec: () => f.nowSec,
        expectedExitSec: f.exit,
        expectedFallbackDelaySec: f.fallbackDelay,
        expectedFinalExitDelaySec: f.finalExitDelay,
        advanceBufferBps: 0,
        fundingCoins: f.validFundingCoins,
        requestQuote: async ({ payoutPkScript, payoutAmount, minCoinExpiry }) =>
          f.makeQuote(payoutPkScript, minCoinExpiry ? { min_coin_expiry: minCoinExpiry } : undefined, payoutAmount),
        recordPosition: (p) => {
          latestPos = p
        },
        satora: {
          fetchQuote: async (sats) => f.makeSwapQuote(sats),
          createSwap: async (sats) => ({
            swap: f.makeCreatedSwap(sats),
            vhtlcRefundLocktimeSec: f.vhtlcRefundLocktimeSec,
            evmRefundLocktimeSec: f.evmRefundLocktimeSec,
          }),
          createdTerms: (r) => ({ sourceAmount: BigInt(r.sourceAmount), targetAmount: BigInt(r.targetAmount) }),
          forgetSwap,
          recordSwap: () => {},
        },
        fundIntent: async () => {
          throw new Error('RPC timeout after broadcast')
        },
        waitForFill: async () => ({ status: 'expired' }),
        cancelIntent: async () => '99'.repeat(32),
      })
    } catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(CollateralAdvanceFundingUncertain)
    expect(forgetSwap).not.toHaveBeenCalled()
    expect(latestPos?.status).toBe('funding_attempted')
    expect(latestPos?.swapId).toBe('swap-001')
    expect(latestPos?.intentAddress).toBeTruthy()
    expect(latestPos?.vaultAddress).toBeTruthy()

    // Case A: Reconcile discovers the desk filled the vault -> marks swap funded and position filled
    const markSwapFunded = vi.fn()
    const filledReconcile = await reconcileCollateralAdvance({
      position: latestPos!,
      nowSec: f.nowSec + 30,
      inspectChainState: async () => ({ state: 'filled', fillTxid: '77'.repeat(32) }),
      cancelIntent: async () => '99'.repeat(32),
      recordPosition: (p) => {
        latestPos = p
      },
      satora: { markSwapFunded, forgetSwap },
    })
    expect(filledReconcile.status).toBe('filled')
    expect(markSwapFunded).toHaveBeenCalledWith('swap-001', '77'.repeat(32))
    expect(forgetSwap).not.toHaveBeenCalled()

    // Case B: Reconcile discovers intent is still open past deadline -> cancels FIRST, forgets swap AFTER
    const order: string[] = []
    const openPos: CollateralAdvancePositionRecord = {
      ...latestPos!,
      status: 'recovery_needed',
      fillTxid: undefined,
    }
    const cancelledReconcile = await reconcileCollateralAdvance({
      position: openPos,
      nowSec: openPos.deadline + 10,
      inspectChainState: async () => ({ state: 'intent_open' }),
      cancelIntent: async () => {
        order.push('cancelIntent')
        return '88'.repeat(32)
      },
      recordPosition: (p) => {
        order.push(`record:${p.status}`)
      },
      satora: {
        markSwapFunded: () => {},
        forgetSwap: async () => {
          order.push('forgetSwap')
        },
      },
    })
    expect(cancelledReconcile.status).toBe('cancelled')
    expect(order).toEqual(['record:cancelling', 'cancelIntent', 'record:cancelled', 'forgetSwap'])

    // Case C: Reconcile before deadline + 15m grace when unfunded stays pending and does NOT drop swap early (M-1)
    const earlyForget = vi.fn(async () => {})
    const pendingBeforeGrace = await reconcileCollateralAdvance({
      position: openPos,
      nowSec: openPos.deadline + 60, // past deadline, still inside 15m grace
      inspectChainState: async () => ({ state: 'unfunded' }),
      cancelIntent: async () => '99'.repeat(32),
      recordPosition: () => {},
      satora: { markSwapFunded: () => {}, forgetSwap: earlyForget },
    })
    expect(pendingBeforeGrace.status).toBe('pending')
    expect(earlyForget).not.toHaveBeenCalled()

    // Case D (M-1): When fundingTxid IS recorded, NEVER finalize as unfunded even past grace!
    const fundedUnknownPos: CollateralAdvancePositionRecord = {
      ...openPos,
      fundingTxid: '11'.repeat(32),
    }
    const neverDropped = await reconcileCollateralAdvance({
      position: fundedUnknownPos,
      nowSec: openPos.deadline + UNFUNDED_RECONCILE_GRACE_S + 3600,
      inspectChainState: async () => ({ state: 'unfunded' }),
      cancelIntent: async () => '99'.repeat(32),
      recordPosition: () => {},
      satora: { markSwapFunded: () => {}, forgetSwap: earlyForget },
    })
    expect(neverDropped.status).toBe('pending')
    expect(neverDropped.position.status).toBe('recovery_needed')
    expect(earlyForget).not.toHaveBeenCalled()

    // Case E (M-1): Unfunded without fundingTxid marks cancelled past 15m grace, YET re-check within 24h recovers a delayed fill!
    const afterGrace = await reconcileCollateralAdvance({
      position: { ...openPos, fundingTxid: undefined, cancelTxid: undefined },
      nowSec: openPos.deadline + UNFUNDED_RECONCILE_GRACE_S + 10,
      inspectChainState: async () => ({ state: 'unfunded' }),
      cancelIntent: async () => '99'.repeat(32),
      recordPosition: () => {},
      satora: { markSwapFunded: () => {}, forgetSwap: async () => {} },
    })
    expect(afterGrace.status).toBe('cancelled')
    expect(afterGrace.position.cancelTxid).toBeUndefined()
    const lateMarkFunded = vi.fn()
    const lateRecovered = await reconcileCollateralAdvance({
      position: afterGrace.position,
      nowSec: openPos.deadline + 7200, // 2h later (< 24h recheck window)
      inspectChainState: async () => ({ state: 'filled', fillTxid: 'aa'.repeat(32) }),
      cancelIntent: async () => '99'.repeat(32),
      recordPosition: () => {},
      satora: { markSwapFunded: lateMarkFunded, forgetSwap: async () => {} },
    })
    expect(lateRecovered.status).toBe('filled')
    expect(lateMarkFunded).toHaveBeenCalledWith('swap-001', 'aa'.repeat(32))

    // Case F (L-2): If forgetSwap throws after cancelIntent succeeds, swapForgetPending is set and retried next tick
    let forgetAttempt = 0
    const firstRetry = await reconcileCollateralAdvance({
      position: openPos,
      nowSec: openPos.deadline + 10,
      inspectChainState: async () => ({ state: 'intent_open' }),
      cancelIntent: async () => '88'.repeat(32),
      recordPosition: () => {},
      satora: {
        markSwapFunded: () => {},
        forgetSwap: async () => {
          forgetAttempt += 1
          if (forgetAttempt === 1) throw new Error('IndexedDB busy')
        },
      },
    })
    expect(firstRetry.status).toBe('cancelled')
    expect(firstRetry.position.swapForgetPending).toBe(true)
    const secondRetry = await reconcileCollateralAdvance({
      position: firstRetry.position,
      nowSec: openPos.deadline + 20,
      inspectChainState: async () => ({ state: 'intent_cancelled', cancelTxid: '88'.repeat(32) }),
      cancelIntent: async () => '99'.repeat(32),
      recordPosition: () => {},
      satora: {
        markSwapFunded: () => {},
        forgetSwap: async () => {
          forgetAttempt += 1
        },
      },
    })
    expect(secondRetry.status).toBe('cancelled')
    expect(secondRetry.position.swapForgetPending).toBe(false)
    expect(forgetAttempt).toBe(2)
  })

  it('M-4 post-fill check: warns when actual funded VHTLC coin expires before required floor while preserving active vault and swap', async () => {
    const f = buildFixture()
    const res = await executeCollateralAdvance({
      request: f.request,
      pinned: f.pinned,
      spotCents: f.spotCents,
      nowSec: () => f.nowSec,
      expectedExitSec: f.exit,
      expectedFallbackDelaySec: f.fallbackDelay,
      expectedFinalExitDelaySec: f.finalExitDelay,
      advanceBufferBps: 0,
      fundingCoins: f.validFundingCoins,
      requestQuote: async ({ payoutPkScript, payoutAmount, minCoinExpiry }) =>
        f.makeQuote(payoutPkScript, minCoinExpiry ? { min_coin_expiry: minCoinExpiry } : undefined, payoutAmount),
      recordPosition: () => {},
      inspectFundedVhtlcCoin: async () => ({ expiresAtSec: f.vhtlcRefundLocktimeSec - 120 }),
      satora: {
        fetchQuote: async (sats) => f.makeSwapQuote(sats),
        createSwap: async (sats) => ({
          swap: f.makeCreatedSwap(sats),
          vhtlcRefundLocktimeSec: f.vhtlcRefundLocktimeSec,
          evmRefundLocktimeSec: f.evmRefundLocktimeSec,
        }),
        createdTerms: (r) => ({ sourceAmount: BigInt(r.sourceAmount), targetAmount: BigInt(r.targetAmount) }),
        forgetSwap: async () => {},
        recordSwap: () => {},
      },
      fundIntent: async () => '11'.repeat(32),
      waitForFill: async () => ({ status: 'filled', fillTxid: '44'.repeat(32) }),
      cancelIntent: async () => '99'.repeat(32),
    })

    expect(res.status).toBe('filled')
    if (res.status === 'filled') {
      expect(res.vhtlcCoinExpiryWarning).toMatch(/before required/)
      expect(res.position.vhtlcCoinExpiryWarning).toMatch(/before required/)
    }
  })

  it('provider no-show after desk fill: funded swap record triggers UsdcProvider refund recovery while OptionVaultV4 stays active', async () => {
    const f = buildFixture()
    let persisted: UsdcSwapRecord | undefined
    const res = await executeCollateralAdvance({
      request: f.request,
      pinned: f.pinned,
      spotCents: f.spotCents,
      nowSec: () => f.nowSec,
      expectedExitSec: f.exit,
      expectedFallbackDelaySec: f.fallbackDelay,
      expectedFinalExitDelaySec: f.finalExitDelay,
      advanceBufferBps: 0,
      fundingCoins: f.validFundingCoins,
      requestQuote: async ({ payoutPkScript, payoutAmount, minCoinExpiry }) =>
        f.makeQuote(payoutPkScript, minCoinExpiry ? { min_coin_expiry: minCoinExpiry } : undefined, payoutAmount),
      recordPosition: () => {},
      satora: {
        fetchQuote: async (sats) => f.makeSwapQuote(sats),
        createSwap: async (sats) => ({
          swap: f.makeCreatedSwap(sats),
          vhtlcRefundLocktimeSec: f.vhtlcRefundLocktimeSec,
          evmRefundLocktimeSec: f.evmRefundLocktimeSec,
        }),
        createdTerms: (r) => ({ sourceAmount: BigInt(r.sourceAmount), targetAmount: BigInt(r.targetAmount) }),
        forgetSwap: async () => {},
        recordSwap: (r) => {
          persisted = r
        },
      },
      fundIntent: async () => '11'.repeat(32),
      waitForFill: async () => ({ status: 'filled', fillTxid: '44'.repeat(32) }),
      cancelIntent: async () => '99'.repeat(32),
    })

    expect(res.status).toBe('filled')
    expect(persisted?.funded).toBe(true)
    const failedSwap: UsdcSwapRecord = { ...persisted!, status: 'serverwontfund' }
    expect(needsRefund(failedSwap)).toBe(true)
  })

  it('supports no-swap BTC advance variant (payoutMode: btc) with position persistence BEFORE funding and payout_pk_script == userPkScript', async () => {
    const f = buildFixture()
    const events: string[] = []
    const res = await executeCollateralAdvance({
      request: { ...f.request, payoutMode: 'btc' },
      pinned: f.pinned,
      spotCents: f.spotCents,
      nowSec: () => f.nowSec,
      expectedExitSec: f.exit,
      expectedFallbackDelaySec: f.fallbackDelay,
      expectedFinalExitDelaySec: f.finalExitDelay,
      requestQuote: async ({ payoutPkScript }) => f.makeQuote(payoutPkScript),
      registerAutoCancel: async () => {
        events.push('registerAutoCancel')
      },
      recordPosition: (p) => {
        events.push(`recordPosition:${p.status}`)
      },
      fundIntent: async () => {
        events.push('fundIntent')
        return '55'.repeat(32)
      },
      waitForFill: async () => {
        events.push('waitForFill')
        return { status: 'filled', fillTxid: '66'.repeat(32) }
      },
      cancelIntent: async () => '99'.repeat(32),
    })

    expect(res.status).toBe('filled')
    expect(res.verified.payoutPkScriptHex).toBe(f.userPkScriptHex)
    expect(res.verified.disclosure.expectedUsdc).toBeNull()
    expect(res.verified.disclosure.disclosureText).not.toMatch(/\bloan\b|\bborrow/i)
    expect(events).toEqual([
      'registerAutoCancel',
      'recordPosition:funding_attempted',
      'fundIntent',
      'recordPosition:funding_attempted',
      'waitForFill',
      'recordPosition:filled',
    ])
  })

  it('pins explicit minTargetUsdc onto the persisted Satora swap record and rejects pre-funding if swap falls below target', async () => {
    const f = buildFixture()
    const recordedSwaps: UsdcSwapRecord[] = []
    const forgetSwap = vi.fn(async () => {})
    const fundIntent = vi.fn(async () => '11'.repeat(32))

    // 1. Happy path: user requests $9,000 minTargetUsdc (9_000_000_000) and swap delivers ~$9,100 -> persists minTargetAmount
    const promisedMin = BigInt(9_000_000_000)
    const bufferedTarget = BigInt(9_100_000_000)
    const res = await executeCollateralAdvance({
      request: f.request,
      pinned: f.pinned,
      spotCents: f.spotCents,
      nowSec: () => f.nowSec,
      expectedExitSec: f.exit,
      expectedFallbackDelaySec: f.fallbackDelay,
      expectedFinalExitDelaySec: f.finalExitDelay,
      advanceBufferBps: 0,
      minTargetUsdc: promisedMin,
      fundingCoins: f.validFundingCoins,
      requestQuote: async ({ payoutPkScript, payoutAmount, minCoinExpiry }) =>
        f.makeQuote(payoutPkScript, minCoinExpiry ? { min_coin_expiry: minCoinExpiry } : undefined, payoutAmount),
      recordPosition: () => {},
      satora: {
        fetchQuote: async (sats) => ({ ...f.makeSwapQuote(sats), targetAmount: bufferedTarget }),
        createSwap: async (sats) => {
          const created = f.makeCreatedSwap(sats)
          created.record.targetAmount = bufferedTarget.toString()
          return {
            swap: created,
            vhtlcRefundLocktimeSec: f.vhtlcRefundLocktimeSec,
            evmRefundLocktimeSec: f.evmRefundLocktimeSec,
          }
        },
        createdTerms: (r) => ({ sourceAmount: BigInt(r.sourceAmount), targetAmount: BigInt(r.targetAmount) }),
        forgetSwap,
        recordSwap: (r) => recordedSwaps.push(r),
      },
      fundIntent,
      waitForFill: async () => ({ status: 'filled', fillTxid: '22'.repeat(32) }),
      cancelIntent: async () => '99'.repeat(32),
    })
    expect(res.status).toBe('filled')
    expect(recordedSwaps[0]?.minTargetAmount).toBe(promisedMin.toString())

    // Disclosure reflects explicit minTargetUsdc floor instead of -2% below buffered estimate
    const disc = computeAllInCostDisclosure({
      collateralSats: f.collateralSats,
      payoutSats: f.payoutSats,
      strikeCents: f.request.strikeCents,
      limitCents: f.request.limitCents,
      spotCents: f.spotCents,
      expirySec: f.request.expirySec,
      nowSec: f.nowSec,
      swapQuote: { ...f.makeSwapQuote(f.payoutSats), targetAmount: bufferedTarget },
      minTargetUsdc: promisedMin,
    })
    expect(disc.minClaimFloorUsdc).toBe(9_000)

    // 2. If created Satora swap drops below minTargetUsdc before funding, abort & forget without funding
    fundIntent.mockClear()
    await expect(
      executeCollateralAdvance({
        request: f.request,
        pinned: f.pinned,
        spotCents: f.spotCents,
        nowSec: () => f.nowSec,
        expectedExitSec: f.exit,
        expectedFallbackDelaySec: f.fallbackDelay,
        expectedFinalExitDelaySec: f.finalExitDelay,
        advanceBufferBps: 0,
        minTargetUsdc: promisedMin,
        fundingCoins: f.validFundingCoins,
        requestQuote: async ({ payoutPkScript, payoutAmount, minCoinExpiry }) =>
          f.makeQuote(payoutPkScript, minCoinExpiry ? { min_coin_expiry: minCoinExpiry } : undefined, payoutAmount),
        recordPosition: () => {},
        satora: {
          fetchQuote: async (sats) => ({ ...f.makeSwapQuote(sats), targetAmount: BigInt(8_950_000_000) }),
          createSwap: async (sats) => {
            const created = f.makeCreatedSwap(sats)
            created.record.targetAmount = '8950000000'
            return {
              swap: created,
              vhtlcRefundLocktimeSec: f.vhtlcRefundLocktimeSec,
              evmRefundLocktimeSec: f.evmRefundLocktimeSec,
            }
          },
          createdTerms: (r) => ({ sourceAmount: BigInt(r.sourceAmount), targetAmount: BigInt(r.targetAmount) }),
          forgetSwap,
          recordSwap: () => {},
        },
        fundIntent,
        waitForFill: async () => ({ status: 'filled', fillTxid: '22'.repeat(32) }),
        cancelIntent: async () => '99'.repeat(32),
      }),
    ).rejects.toThrow(/requested minimum USD payout/i)
    expect(fundIntent).not.toHaveBeenCalled()
    expect(forgetSwap).toHaveBeenCalled()
  })

  it('Pass 3: enforces BTC-mode minPayoutSats, rejects NUMS backup oracles on mainnet, and keeps disclosure free of forbidden wording', async () => {
    const f = buildFixture()
    // 1. Forbidden-word check across both Satora and Arkade rails
    const discSatora = computeAllInCostDisclosure({
      collateralSats: f.collateralSats,
      payoutSats: f.payoutSats,
      strikeCents: f.request.strikeCents,
      limitCents: f.request.limitCents,
      spotCents: f.spotCents,
      expirySec: f.request.expirySec,
      nowSec: f.nowSec,
      swapQuote: f.makeSwapQuote(f.payoutSats),
      usdRail: 'satora',
    })
    const discArkade = computeAllInCostDisclosure({
      collateralSats: f.collateralSats,
      payoutSats: f.payoutSats,
      strikeCents: f.request.strikeCents,
      limitCents: f.request.limitCents,
      spotCents: f.spotCents,
      expirySec: f.request.expirySec,
      nowSec: f.nowSec,
      swapQuote: f.makeSwapQuote(f.payoutSats),
      usdRail: 'arkade',
    })
    expect(discSatora.disclosureText).not.toMatch(/\b(loan|borrow|borrowing|interest|repay|repayment)\b/i)
    expect(discArkade.disclosureText).not.toMatch(
      /\b(loan|borrow|borrowing|interest|repay|repayment|Satora|Arbitrum)\b/i,
    )

    // 2. BTC-mode minPayoutSats rejects an unexpectedly low desk advance before funding
    const fundIntent = vi.fn(async () => '11'.repeat(32))
    await expect(
      executeCollateralAdvance({
        request: { ...f.request, payoutMode: 'btc' },
        pinned: f.pinned,
        spotCents: f.spotCents,
        nowSec: () => f.nowSec,
        expectedExitSec: f.exit,
        expectedFallbackDelaySec: f.fallbackDelay,
        expectedFinalExitDelaySec: f.finalExitDelay,
        minPayoutSats: f.payoutSats + BigInt(10_000),
        requestQuote: async ({ payoutPkScript }) => f.makeQuote(payoutPkScript),
        recordPosition: () => {},
        fundIntent,
        waitForFill: async () => ({ status: 'filled', fillTxid: '22'.repeat(32) }),
        cancelIntent: async () => '99'.repeat(32),
      }),
    ).rejects.toThrow(/below reviewed minimum/i)
    expect(fundIntent).not.toHaveBeenCalled()
  })

  it('transitions mature filled positions into settled without downgrading or cancelling open vaults', async () => {
    const f = buildFixture()
    const baseFilled: CollateralAdvancePositionRecord = {
      rfqId: 'cc'.repeat(32),
      status: 'filled',
      payoutMode: 'usdc',
      kind: 0,
      strikeCents: f.request.strikeCents,
      limitCents: 0,
      userPubkey: f.request.userPubkey,
      userPkScriptHex: f.request.userPkScript,
      writerPkScriptHex: `5120${'33'.repeat(32)}`,
      exitSec: Number(f.exit),
      intentAddress: 'ark1intent',
      intentPkScriptHex: `5120${'11'.repeat(32)}`,
      vaultAddress: 'ark1vault',
      vaultPkScriptHex: `5120${'22'.repeat(32)}`,
      payoutPkScriptHex: f.request.userPkScript,
      collateralSats: f.collateralSats.toString(),
      premiumSats: '5000000',
      payoutSats: f.payoutSats.toString(),
      deadline: f.nowSec + 180,
      expiry: f.request.expirySec,
      voidAfter: Number(COLLATERAL_ADVANCE_MIN_VOID_AFTER_S),
      swapId: 'swap-mature-1',
      fillTxid: '77'.repeat(32),
      createdAt: f.nowSec * 1000,
      updatedAt: f.nowSec * 1000,
    }

    // 1. Before expiry: does not inspect chain and stays filled
    const inspectBeforeExpiry = vi.fn()
    const beforeExpiry = await reconcileCollateralAdvance({
      position: baseFilled,
      nowSec: baseFilled.expiry - 1,
      inspectChainState: inspectBeforeExpiry,
      cancelIntent: async () => '99'.repeat(32),
      recordPosition: () => {},
    })
    expect(beforeExpiry).toEqual({ status: 'filled', position: baseFilled })
    expect(inspectBeforeExpiry).not.toHaveBeenCalled()

    // 2. At/after expiry while vault is still live or transiently unfunded: stays filled, never cancels or forgets swap
    const cancelIntent = vi.fn(async () => '99'.repeat(32))
    const forgetSwap = vi.fn(async () => {})
    for (const chain of [{ state: 'filled' as const, fillTxid: '77'.repeat(32) }, { state: 'unfunded' as const }]) {
      const stillOpen = await reconcileCollateralAdvance({
        position: baseFilled,
        nowSec: baseFilled.expiry + 300,
        inspectChainState: async () => chain,
        cancelIntent,
        recordPosition: () => {},
        satora: { markSwapFunded: () => {}, forgetSwap },
      })
      expect(stillOpen.status).toBe('filled')
      expect(stillOpen.position.status).toBe('filled')
    }
    expect(cancelIntent).not.toHaveBeenCalled()
    expect(forgetSwap).not.toHaveBeenCalled()

    // 3. At/after expiry when vault settled with a positive BTC return
    const recorded: CollateralAdvancePositionRecord[] = []
    const settleTime = baseFilled.expiry + 600
    const settledPos = await reconcileCollateralAdvance({
      position: baseFilled,
      nowSec: settleTime,
      inspectChainState: async () => ({
        state: 'settled',
        fillTxid: '77'.repeat(32),
        settleTxid: 'ab'.repeat(32),
        settlePayoutSats: '40000000',
      }),
      cancelIntent,
      recordPosition: (p) => {
        recorded.push(p)
      },
    })
    expect(settledPos.status).toBe('settled')
    expect(settledPos.position).toMatchObject({
      status: 'settled',
      fillTxid: '77'.repeat(32),
      settleTxid: 'ab'.repeat(32),
      settlePayoutSats: '40000000',
      settledAt: settleTime * 1000,
      updatedAt: settleTime * 1000,
    })
    expect(recorded).toHaveLength(1)

    // 4. At/after expiry when BTC finished at/below strike (0 sats returned to holder)
    const zeroPayout = await reconcileCollateralAdvance({
      position: baseFilled,
      nowSec: settleTime,
      inspectChainState: async () => ({
        state: 'settled',
        fillTxid: '77'.repeat(32),
        settleTxid: 'cd'.repeat(32),
        settlePayoutSats: '0',
      }),
      cancelIntent,
      recordPosition: () => {},
    })
    expect(zeroPayout.status).toBe('settled')
    expect(zeroPayout.position.settlePayoutSats).toBe('0')

    // 5. Already settled or closed records are terminal and do not query indexer again
    const inspectTerminal = vi.fn()
    const alreadySettled = await reconcileCollateralAdvance({
      position: settledPos.position,
      nowSec: settleTime + 100,
      inspectChainState: inspectTerminal,
      cancelIntent,
      recordPosition: () => {},
    })
    expect(alreadySettled.status).toBe('settled')
    const closedRecord: CollateralAdvancePositionRecord = {
      ...baseFilled,
      status: 'closed',
      closeTxid: 'ef'.repeat(32),
      closePayoutSats: '35000000',
      closedAt: (baseFilled.expiry - 10_000) * 1000,
    }
    const alreadyClosed = await reconcileCollateralAdvance({
      position: closedRecord,
      nowSec: settleTime,
      inspectChainState: inspectTerminal,
      cancelIntent,
      recordPosition: () => {},
    })
    expect(alreadyClosed.status).toBe('closed')
    expect(inspectTerminal).not.toHaveBeenCalled()

    // 6. Crash-recovery path: interrupted funding_attempted discovered settled after maturity marks swap funded + settled
    const markSwapFunded = vi.fn()
    const recoveredSettled = await reconcileCollateralAdvance({
      position: { ...baseFilled, status: 'funding_attempted', fillTxid: undefined },
      nowSec: settleTime,
      inspectChainState: async () => ({
        state: 'settled',
        fillTxid: '77'.repeat(32),
        settleTxid: 'bc'.repeat(32),
        settlePayoutSats: '25000000',
      }),
      cancelIntent,
      recordPosition: () => {},
      satora: { markSwapFunded, forgetSwap },
    })
    expect(recoveredSettled.status).toBe('settled')
    expect(recoveredSettled.position.fillTxid).toBe('77'.repeat(32))
    expect(recoveredSettled.position.settleTxid).toBe('bc'.repeat(32))
    expect(recoveredSettled.position.settlePayoutSats).toBe('25000000')
    expect(markSwapFunded).toHaveBeenCalledWith('swap-mature-1', '77'.repeat(32))
    expect(forgetSwap).not.toHaveBeenCalled()
  })
})
