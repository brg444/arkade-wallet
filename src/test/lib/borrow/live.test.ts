import {
  ArkAddress,
  asset,
  CSVMultisigTapscript,
  DefaultVtxo,
  DelegateVtxo,
  Extension,
  SingleKey,
  Transaction,
  VtxoScript,
} from '@arkade-os/sdk'
import { schnorr, secp256k1 } from '@noble/curves/secp256k1.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { base64 } from '@scure/base'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  bindAndVerifyNclExitQuote,
  bindAndVerifyNclOpenQuote,
  bindNclExitIntentClient,
  bindNclOpenIntentClient,
  bindNclSeriesClient,
  btcUsdFixDigest,
  computeNclOpeningLtv,
  computeNclSeriesId,
  deriveNclSeriesAssetIds,
  diaCentsOf,
  formatNclSeriesSymbol,
  NCL_MIN_EMERGENCY_DELAY_S,
  NCL_MIN_OPENING_LTV,
  NCL_SATORA_MIN_COIN_EXPIRY_MARGIN_S,
  nclLongPayoff,
  nclShortPayoff,
  parseNclOracleFixing,
  rankNclCashlessExitQuotes,
  rankNclOpenQuotes,
  rankNclUsdRepayQuotes,
  selectNclQuorumFixing,
  verifyNclSatoraSwapBinding,
  verifyNclSeriesDescriptor,
  verifyNclSeriesGenesisAudit,
  type NclPositionRecord,
  type NclWireExitQuote,
  type NclWireOpenQuote,
  type NclWireSeriesDescriptor,
} from '../../../lib/borrow/ncl'
import {
  buildDiscoveredNclPosition,
  executeNclExit,
  fetchNclSeriesCatalog,
  isDefiniteNclPreSendError,
  reconcileLiveNclPosition,
  redeemNclLongAtMaturity,
  requestBestNclExitQuote,
  requestBestNclOpenQuote,
  scanUserNclLongBalances,
} from '../../../lib/borrow/live'
import { clearNclPositions, loadNclPositions, NCL_POSITIONS_KEY, saveNclPosition } from '../../../lib/borrow/storage'
import { NATIVE_SERIES_PROGRAM_VERSION, NCL_V1_PROGRAM_VERSION, type NclPositionBase } from '../../../lib/borrow/types'

const { AssetGroup, AssetId, AssetInput, AssetOutput, AssetRef, Packet } = asset

const privKey = (seed: number): Uint8Array => {
  const b = new Uint8Array(32)
  b[0] = 0x4e
  b[31] = seed
  return b
}
const xOnlyPub = (seed: number): Uint8Array => schnorr.getPublicKey(privKey(seed))
const compressedPub = (seed: number): Uint8Array => secp256k1.getPublicKey(privKey(seed), true)

const SERVER_KEY = xOnlyPub(1)
const SERVER_KEY_HEX = bytesToHex(SERVER_KEY)
const EMULATOR_KEY = compressedPub(2)
const EMULATOR_KEY_HEX = bytesToHex(EMULATOR_KEY)
const FAKE_EMULATOR_HEX = bytesToHex(compressedPub(99))
const ORACLE_A_KEY = privKey(4)
const ORACLE_B_KEY = privKey(5)
const ORACLE_C_KEY = privKey(6)
const ORACLE_A_HEX = bytesToHex(schnorr.getPublicKey(ORACLE_A_KEY))
const ORACLE_B_HEX = bytesToHex(schnorr.getPublicKey(ORACLE_B_KEY))
const ORACLE_C_HEX = bytesToHex(schnorr.getPublicKey(ORACLE_C_KEY))
const BACKUP_A_HEX = bytesToHex(xOnlyPub(7))
const BACKUP_B_HEX = bytesToHex(xOnlyPub(8))
const ATTACKER_KEY_HEX = bytesToHex(xOnlyPub(9))
const USER_PK = xOnlyPub(10)
const USER_PK_HEX = bytesToHex(USER_PK)
const USER_PAYOUT_SCRIPT = `5120${bytesToHex(xOnlyPub(11))}`
const ATTACKER_PAYOUT_SCRIPT = `5120${ATTACKER_KEY_HEX}`
const PINNED_USD_ASSET_ID = AssetId.create('cd'.repeat(32), 0).toString()
const JUNK_ASSET_ID = AssetId.create('ef'.repeat(32), 0).toString()
const GENESIS_TXID = 'aa'.repeat(32)
const BURN_TXID = 'bb'.repeat(32)
const BIND_TXID_0 = '11'.repeat(32)
const BIND_TXID_1 = '22'.repeat(32)
const GENESIS_VAULT_SCRIPT = `5120${bytesToHex(xOnlyPub(12))}`
const NOW_SEC = 1_800_000_000
const EXPIRY_SEC = NOW_SEC + 90 * 86_400
const WALLET_SPOT_CENTS = 5_000_000 // $50,000 BTC/USD -> $12.50 (1,250 cents) = 25,000 sats

/** Real DIA Lasernet BTC/USD print for expiry = 1795593000. */
const RECORDED_DIA = {
  expiry: 1_795_593_000,
  price: BigInt('58728258984125017358336'),
  time: 1_795_593_002,
  nonce: BigInt('1793790301274586439'),
  intentExpiry: 1_795_596_602,
  sig: '7980c73f7210211fd2887cc55bd0df6e049ccb57771131a81ed1bb655a6b52887fa15bb26be0e35f0de52badce56190ec3df541814e8652d0f9314a088c26280',
}

const makeWireSeries = (
  overrides?: Partial<NclWireSeriesDescriptor>,
  network: 'mutinynet' | 'bitcoin' = 'mutinynet',
): NclWireSeriesDescriptor => {
  const strike1 = BigInt(2_500_000)
  const strike2 = BigInt(8_000_000)
  const expiry = BigInt(EXPIRY_SEC)
  const bound = bindNclSeriesClient({
    network,
    strike1,
    strike2,
    expiry,
    laneCount: 2,
    active: true,
    genesisTxid: GENESIS_TXID,
    placeholderBurnTxid: BURN_TXID,
    bindTxids: [BIND_TXID_0, BIND_TXID_1],
    genesisVaultPkScriptHex: GENESIS_VAULT_SCRIPT,
    oracles: [ORACLE_A_HEX, ORACLE_B_HEX, ORACLE_C_HEX],
    backupPkA: BACKUP_A_HEX,
    backupPkB: BACKUP_B_HEX,
    emergencyDelay: NCL_MIN_EMERGENCY_DELAY_S,
    serverKey: SERVER_KEY,
    emulatorKey: EMULATOR_KEY,
  })
  return {
    series_id: bound.seriesId,
    symbol: bound.symbol,
    network,
    strike1: strike1.toString(),
    strike2: strike2.toString(),
    expiry: EXPIRY_SEC,
    lane_count: 2,
    active: true,
    assets: {
      control: bound.assetIds.controlAssetId,
      long: bound.assetIds.longAssetId,
      short: bound.assetIds.shortAssetId,
    },
    addresses: { vault: bound.vaultAddress, mint: bound.mintAddress },
    pk_scripts: { vault: bytesToHex(bound.vaultPkScript), mint: bytesToHex(bound.mintPkScript) },
    oracles: [ORACLE_A_HEX, ORACLE_B_HEX, ORACLE_C_HEX],
    emergency: {
      backup_pk_a: BACKUP_A_HEX,
      backup_pk_b: BACKUP_B_HEX,
      delay_s: Number(NCL_MIN_EMERGENCY_DELAY_S),
    },
    audit: {
      genesis_txid: GENESIS_TXID,
      placeholder_burn_txid: BURN_TXID,
      bind_txids: [BIND_TXID_0, BIND_TXID_1],
      genesis_vault_pk_script: GENESIS_VAULT_SCRIPT,
    },
    indicative: {
      opening_ltv: 0.51,
      simple_apr: 0.085,
      advance_cents_per_btc: '2550000',
      repayment_cents_per_btc: '2500000',
      cap_cents_per_btc: '8000000',
      days_to_maturity: 90,
    },
    ...overrides,
  }
}

describe('NCL V1 wallet verifier, multi-MM ranking, 2-of-3 quorum & storage', () => {
  beforeEach(() => {
    clearNclPositions()
  })

  it('matches exact payoff regions and floor-both-sides pool solvency', () => {
    const q = BigInt(100_000_000)
    const k1 = BigInt(2_500_000)
    const k2 = BigInt(8_000_000)

    expect(nclLongPayoff(q, k1, k2, k1)).toBe(BigInt(0))
    expect(nclShortPayoff(q, k1, k2, k1)).toBe(q)

    const stMid = BigInt(5_000_000)
    expect(nclLongPayoff(q, k1, k2, stMid)).toBe(BigInt(50_000_000))
    expect(nclShortPayoff(q, k1, k2, stMid)).toBe(BigInt(50_000_000))

    const stHigh = BigInt(10_000_000)
    const l = nclLongPayoff(q, k1, k2, stHigh)
    const s = nclShortPayoff(q, k1, k2, stHigh)
    expect(l).toBe(BigInt(55_000_000))
    expect(s).toBe(BigInt(45_000_000))
    expect(l + s).toBeLessThanOrEqual(q)
  })

  it('verifies series descriptors, enforces pinned backup & oracle keys, and fails closed on mainnet missing pins', () => {
    const wire = makeWireSeries()
    const pins = {
      network: 'mutinynet' as const,
      serverKeyHex: SERVER_KEY_HEX,
      pinnedEmulatorKeyHex: EMULATOR_KEY_HEX,
      pinnedOracles: [ORACLE_A_HEX, ORACLE_B_HEX, ORACLE_C_HEX] as const,
      pinnedBackups: [BACKUP_A_HEX, BACKUP_B_HEX] as const,
    }
    const verified = verifyNclSeriesDescriptor(wire, pins)
    expect(verified.seriesId).toBe(
      computeNclSeriesId({
        network: 'mutinynet',
        strike1: BigInt(2_500_000),
        strike2: BigInt(8_000_000),
        expiry: BigInt(EXPIRY_SEC),
      }),
    )
    expect(verified.symbol).toBe(
      formatNclSeriesSymbol({ strike1: BigInt(2_500_000), strike2: BigInt(8_000_000), expiry: BigInt(EXPIRY_SEC) }),
    )
    expect(verified.assetIds).toEqual(deriveNclSeriesAssetIds(GENESIS_TXID))

    // Foreign emulator key MUST fail closed (H-1 invariant)!
    expect(() => verifyNclSeriesDescriptor(wire, { ...pins, pinnedEmulatorKeyHex: FAKE_EMULATOR_HEX })).toThrow(
      /vault address\/script mismatch/,
    )
    // Spoofed oracle key MUST fail closed!
    expect(() =>
      verifyNclSeriesDescriptor(wire, { ...pins, pinnedOracles: [ORACLE_A_HEX, ORACLE_B_HEX, ATTACKER_KEY_HEX] }),
    ).toThrow(/oracle\[2\]/)
    // Spoofed emergency backup key MUST fail closed (Medium #4)!
    expect(() => verifyNclSeriesDescriptor(wire, { ...pins, pinnedBackups: [BACKUP_A_HEX, ATTACKER_KEY_HEX] })).toThrow(
      /emergency backup keys/,
    )
    // Spoofed vault address MUST fail closed!
    expect(() =>
      verifyNclSeriesDescriptor({ ...wire, addresses: { ...wire.addresses, vault: 'tark1spoofed' } }, pins),
    ).toThrow(/vault address\/script mismatch/)

    // Mainnet MUST require BOTH pinned oracles AND pinned backups (Medium #4)!
    const mainnetWire = makeWireSeries(undefined, 'bitcoin')
    expect(() =>
      verifyNclSeriesDescriptor(mainnetWire, {
        network: 'bitcoin',
        serverKeyHex: SERVER_KEY_HEX,
        pinnedEmulatorKeyHex: EMULATOR_KEY_HEX,
        pinnedBackups: [BACKUP_A_HEX, BACKUP_B_HEX],
      }),
    ).toThrow(/3 pinned oracle pubkeys/)
    expect(() =>
      verifyNclSeriesDescriptor(mainnetWire, {
        network: 'bitcoin',
        serverKeyHex: SERVER_KEY_HEX,
        pinnedEmulatorKeyHex: EMULATOR_KEY_HEX,
        pinnedOracles: [ORACLE_A_HEX, ORACLE_B_HEX, ORACLE_C_HEX],
      }),
    ).toThrow(/2 pinned emergency backup pubkeys/)
    expect(
      verifyNclSeriesDescriptor(mainnetWire, {
        network: 'bitcoin',
        serverKeyHex: SERVER_KEY_HEX,
        pinnedEmulatorKeyHex: EMULATOR_KEY_HEX,
        pinnedOracles: [ORACLE_A_HEX, ORACLE_B_HEX, ORACLE_C_HEX],
        pinnedBackups: [BACKUP_A_HEX, BACKUP_B_HEX],
      }).network,
    ).toBe('bitcoin')
  })

  it('blocks Cases A, B, C, and D (attacker payout script, 331-sat payout, 10 BTC collateral, arbitrary Rail B asset/units)', () => {
    const wireSeries = makeWireSeries()
    const series = verifyNclSeriesDescriptor(wireSeries, {
      network: 'mutinynet',
      serverKeyHex: SERVER_KEY_HEX,
      pinnedEmulatorKeyHex: EMULATOR_KEY_HEX,
    })

    const loanCents = BigInt(1_250) // $12.50 -> 25,000 sats at $50,000/BTC
    const collateral = BigInt(50_000)
    const payout = BigInt(25_000)
    const deadline = NOW_SEC + 180
    const boundOpen = bindNclOpenIntentClient({
      userPk: USER_PK,
      series,
      payoutPkScript: hexToBytes(USER_PAYOUT_SCRIPT),
      collateral,
      payoutAmount: payout,
      deadline: BigInt(deadline),
      serverKey: SERVER_KEY,
      emulatorKey: EMULATOR_KEY,
    })
    const openWire: NclWireOpenQuote = {
      quote_id: '33'.repeat(32),
      mm_id: 'mm-1',
      series_id: series.seriesId,
      preview: false,
      payout_rail: 'btc',
      loan_amount_cents: loanCents.toString(),
      btc_notional_sats: collateral.toString(),
      payout_amount: payout.toString(),
      payout_asset_id: null,
      payout_pk_script: USER_PAYOUT_SCRIPT,
      repayment_amount_cents: '1250',
      cap_amount_cents: '4000',
      opening_ltv: 0.5,
      simple_apr: 0.08,
      intent_address: boundOpen.intentAddress,
      intent_pk_script: bytesToHex(boundOpen.intentPkScript),
      deadline,
      valid_until: deadline,
    }
    const baseVerify = {
      deskUrl: 'https://mm1.test',
      wire: openWire,
      series,
      expectedLoanAmountCents: loanCents,
      expectedPayoutRail: 'btc' as const,
      expectedPayoutPkScriptHex: USER_PAYOUT_SCRIPT,
      maxCollateralSats: BigInt(50_500),
      walletSpotCents: WALLET_SPOT_CENTS,
      userPkHex: USER_PK_HEX,
      serverKeyHex: SERVER_KEY_HEX,
      pinnedEmulatorKeyHex: EMULATOR_KEY_HEX,
      nowSec: NOW_SEC,
    }
    expect(bindAndVerifyNclOpenQuote(baseVerify).intentAddress).toBe(boundOpen.intentAddress)

    // Case A: malicious desk redirects payout_pk_script to its own script AND builds matching intent!
    const attackerBound = bindNclOpenIntentClient({
      userPk: USER_PK,
      series,
      payoutPkScript: hexToBytes(ATTACKER_PAYOUT_SCRIPT),
      collateral,
      payoutAmount: payout,
      deadline: BigInt(deadline),
      serverKey: SERVER_KEY,
      emulatorKey: EMULATOR_KEY,
    })
    expect(() =>
      bindAndVerifyNclOpenQuote({
        ...baseVerify,
        wire: {
          ...openWire,
          payout_pk_script: ATTACKER_PAYOUT_SCRIPT,
          intent_address: attackerBound.intentAddress,
          intent_pk_script: bytesToHex(attackerBound.intentPkScript),
        },
      }),
    ).toThrow(/does not match caller-chosen destination/)

    // Case B: malicious desk quotes $12.50 loan with a 331-sat payout!
    const tinyPayoutBound = bindNclOpenIntentClient({
      userPk: USER_PK,
      series,
      payoutPkScript: hexToBytes(USER_PAYOUT_SCRIPT),
      collateral,
      payoutAmount: BigInt(331),
      deadline: BigInt(deadline),
      serverKey: SERVER_KEY,
      emulatorKey: EMULATOR_KEY,
    })
    expect(() =>
      bindAndVerifyNclOpenQuote({
        ...baseVerify,
        wire: {
          ...openWire,
          payout_amount: '331',
          intent_address: tinyPayoutBound.intentAddress,
          intent_pk_script: bytesToHex(tinyPayoutBound.intentPkScript),
        },
      }),
    ).toThrow(/deviates from expected/)

    // Case C: malicious desk quotes 10 BTC (1_000_000_000 sats) collateral against 50,500-sat cap!
    const hugeCol = BigInt(1_000_000_000)
    const hugeColBound = bindNclOpenIntentClient({
      userPk: USER_PK,
      series,
      payoutPkScript: hexToBytes(USER_PAYOUT_SCRIPT),
      collateral: hugeCol,
      payoutAmount: payout,
      deadline: BigInt(deadline),
      serverKey: SERVER_KEY,
      emulatorKey: EMULATOR_KEY,
    })
    expect(() =>
      bindAndVerifyNclOpenQuote({
        ...baseVerify,
        wire: {
          ...openWire,
          btc_notional_sats: hugeCol.toString(),
          intent_address: hugeColBound.intentAddress,
          intent_pk_script: bytesToHex(hugeColBound.intentPkScript),
        },
      }),
    ).toThrow(/exceeds wallet cap/)

    // Case D: Rail B rejects arbitrary junk asset OR 1-unit payout; accepts exact pinned USD asset & units!
    const railBExactUnits = loanCents * BigInt(10_000) // 6 decimals -> 12_500_000 micro-USD
    const junkRailB = bindNclOpenIntentClient({
      userPk: USER_PK,
      series,
      payoutPkScript: hexToBytes(USER_PAYOUT_SCRIPT),
      collateral,
      payoutAssetId: JUNK_ASSET_ID,
      payoutAssetAmount: BigInt(1),
      deadline: BigInt(deadline),
      serverKey: SERVER_KEY,
      emulatorKey: EMULATOR_KEY,
    })
    expect(() =>
      bindAndVerifyNclOpenQuote({
        ...baseVerify,
        expectedPayoutRail: 'usd',
        expectedUsdAssetId: PINNED_USD_ASSET_ID,
        expectedUsdDecimals: 6,
        wire: {
          ...openWire,
          payout_rail: 'usd',
          payout_asset_id: JUNK_ASSET_ID,
          payout_amount: '1',
          intent_address: junkRailB.intentAddress,
          intent_pk_script: bytesToHex(junkRailB.intentPkScript),
        },
      }),
    ).toThrow(/does not match wallet pin/)

    const underpaidRailB = bindNclOpenIntentClient({
      userPk: USER_PK,
      series,
      payoutPkScript: hexToBytes(USER_PAYOUT_SCRIPT),
      collateral,
      payoutAssetId: PINNED_USD_ASSET_ID,
      payoutAssetAmount: BigInt(1),
      deadline: BigInt(deadline),
      serverKey: SERVER_KEY,
      emulatorKey: EMULATOR_KEY,
    })
    expect(() =>
      bindAndVerifyNclOpenQuote({
        ...baseVerify,
        expectedPayoutRail: 'usd',
        expectedUsdAssetId: PINNED_USD_ASSET_ID,
        expectedUsdDecimals: 6,
        wire: {
          ...openWire,
          payout_rail: 'usd',
          payout_asset_id: PINNED_USD_ASSET_ID,
          payout_amount: '1',
          intent_address: underpaidRailB.intentAddress,
          intent_pk_script: bytesToHex(underpaidRailB.intentPkScript),
        },
      }),
    ).toThrow(/does not equal exact/)

    const honestRailB = bindNclOpenIntentClient({
      userPk: USER_PK,
      series,
      payoutPkScript: hexToBytes(USER_PAYOUT_SCRIPT),
      collateral,
      payoutAssetId: PINNED_USD_ASSET_ID,
      payoutAssetAmount: railBExactUnits,
      deadline: BigInt(deadline),
      serverKey: SERVER_KEY,
      emulatorKey: EMULATOR_KEY,
    })
    const verifiedHonestRailB = bindAndVerifyNclOpenQuote({
      ...baseVerify,
      expectedPayoutRail: 'usd',
      expectedUsdAssetId: PINNED_USD_ASSET_ID,
      expectedUsdDecimals: 6,
      minOpeningLtv: NCL_MIN_OPENING_LTV,
      wire: {
        ...openWire,
        opening_ltv: 0.99, // spoofed desk LTV must be overridden by wallet-computed loan / (collateral * spot)
        payout_rail: 'usd',
        payout_asset_id: PINNED_USD_ASSET_ID,
        payout_amount: railBExactUnits.toString(),
        intent_address: honestRailB.intentAddress,
        intent_pk_script: bytesToHex(honestRailB.intentPkScript),
      },
    })
    expect(verifiedHonestRailB.payoutAmount).toBe(railBExactUnits)
    expect(verifiedHonestRailB.openingLtv).toBeCloseTo(
      computeNclOpeningLtv(loanCents, collateral, WALLET_SPOT_CENTS)!,
      6,
    )

    // Dishonest low-LTV preview+firm pair (e.g. 2.5% LTV) rejected by wallet sanity floor!
    const lowLtvCollateral = BigInt(1_000_000) // $500 collateral for $12.50 loan => 2.5% LTV
    const lowLtvBound = bindNclOpenIntentClient({
      userPk: USER_PK,
      series,
      payoutPkScript: hexToBytes(USER_PAYOUT_SCRIPT),
      collateral: lowLtvCollateral,
      payoutAmount: payout,
      deadline: BigInt(deadline),
      serverKey: SERVER_KEY,
      emulatorKey: EMULATOR_KEY,
    })
    expect(() =>
      bindAndVerifyNclOpenQuote({
        ...baseVerify,
        maxCollateralSats: lowLtvCollateral,
        minOpeningLtv: NCL_MIN_OPENING_LTV,
        wire: {
          ...openWire,
          btc_notional_sats: lowLtvCollateral.toString(),
          opening_ltv: 0.5, // desk lies about LTV
          intent_address: lowLtvBound.intentAddress,
          intent_pk_script: bytesToHex(lowLtvBound.intentPkScript),
        },
      }),
    ).toThrow(/below floor/)

    // Deadline > 10m rejected (M-3)!
    expect(() =>
      bindAndVerifyNclOpenQuote({
        ...baseVerify,
        wire: { ...openWire, deadline: NOW_SEC + 900, valid_until: NOW_SEC + 900 },
      }),
    ).toThrow(/outside \(now, now \+ 10m\]/)

    // Early exit intent verification
    const boundExit = bindNclExitIntentClient({
      network: 'mutinynet',
      userPk: USER_PK,
      minBtcOut: BigInt(22_000),
      deadline: BigInt(deadline),
      serverKey: SERVER_KEY,
      emulatorKey: EMULATOR_KEY,
    })
    const exitWire: NclWireExitQuote = {
      quote_id: '44'.repeat(32),
      mm_id: 'mm-1',
      series_id: series.seriesId,
      preview: false,
      mode: 'cashless',
      btc_notional_sats: collateral.toString(),
      net_btc_out_sats: '22000',
      repay_usd_cents: null,
      repay_usd_units: null,
      repay_asset_id: null,
      intent_address: boundExit.intentAddress,
      intent_pk_script: bytesToHex(boundExit.intentPkScript),
      deadline,
      valid_until: deadline,
    }
    expect(
      bindAndVerifyNclExitQuote({
        deskUrl: 'https://mm1.test',
        wire: exitWire,
        series,
        expectedMode: 'cashless',
        expectedBtcNotionalSats: collateral,
        userPkHex: USER_PK_HEX,
        serverKeyHex: SERVER_KEY_HEX,
        pinnedEmulatorKeyHex: EMULATOR_KEY_HEX,
        nowSec: NOW_SEC,
      }).intentAddress,
    ).toBe(boundExit.intentAddress)
  })

  it('blocks Case E (foreign controlAsset backdoor on Long/Short) and verifies full C1 genesis audit', () => {
    const genVaultScript = hexToBytes(GENESIS_VAULT_SCRIPT)
    const publisherScript = hexToBytes(USER_PAYOUT_SCRIPT)
    const buildGenesis = (opts: { foreignLongShortCtrl?: boolean; ctrlHasController?: boolean }) => {
      const tx = new Transaction({ version: 3, allowUnknownOutputs: true })
      tx.addInput({ txid: '01'.repeat(32), index: 0 })
      tx.addOutput({ script: genVaultScript, amount: BigInt(330) }) // vout 0: lane 0
      tx.addOutput({ script: publisherScript, amount: BigInt(330) }) // vout 1: placeholder Long+Short
      const foreignRef = AssetRef.fromId(AssetId.fromString(JUNK_ASSET_ID))
      const group0Ref = AssetRef.fromGroupIndex(0)
      const pkt = Packet.create([
        AssetGroup.create(null, opts.ctrlHasController ? foreignRef : null, [], [AssetOutput.create(0, BigInt(1))], []),
        AssetGroup.create(
          null,
          opts.foreignLongShortCtrl ? foreignRef : group0Ref,
          [],
          [AssetOutput.create(1, BigInt(1))],
          [],
        ),
        AssetGroup.create(
          null,
          opts.foreignLongShortCtrl ? foreignRef : group0Ref,
          [],
          [AssetOutput.create(1, BigInt(1))],
          [],
        ),
      ])
      tx.addOutput(Extension.create([pkt]).txOut())
      return tx
    }

    const runAudit = (genesisTx: Transaction, burnSpendsWrongOutpoint = false) => {
      const series = bindNclSeriesClient({
        network: 'mutinynet',
        strike1: BigInt(2_500_000),
        strike2: BigInt(0),
        expiry: BigInt(EXPIRY_SEC),
        laneCount: 1,
        active: true,
        genesisTxid: genesisTx.id,
        placeholderBurnTxid: BURN_TXID,
        bindTxids: [BIND_TXID_0],
        genesisVaultPkScriptHex: GENESIS_VAULT_SCRIPT,
        oracles: [ORACLE_A_HEX, ORACLE_B_HEX, ORACLE_C_HEX],
        backupPkA: BACKUP_A_HEX,
        backupPkB: BACKUP_B_HEX,
        emergencyDelay: NCL_MIN_EMERGENCY_DELAY_S,
        serverKey: SERVER_KEY,
        emulatorKey: EMULATOR_KEY,
      })

      const burnTx = new Transaction({ version: 3, allowUnknownOutputs: true })
      burnTx.addInput({ txid: burnSpendsWrongOutpoint ? '99'.repeat(32) : genesisTx.id, index: 1 })
      burnTx.addOutput({ script: publisherScript, amount: BigInt(330) })
      burnTx.addOutput(
        Extension.create([
          Packet.create([
            AssetGroup.create(
              AssetId.fromString(series.assetIds.longAssetId),
              null,
              [AssetInput.create(0, BigInt(1))],
              [],
              [],
            ),
            AssetGroup.create(
              AssetId.fromString(series.assetIds.shortAssetId),
              null,
              [AssetInput.create(0, BigInt(1))],
              [],
              [],
            ),
          ]),
        ]).txOut(),
      )

      const bindTx = new Transaction({ version: 3, allowUnknownOutputs: true })
      bindTx.addInput({ txid: genesisTx.id, index: 0 })
      bindTx.addOutput({ script: series.mintPkScript, amount: BigInt(330) })
      bindTx.addOutput(
        Extension.create([
          Packet.create([
            AssetGroup.create(
              AssetId.fromString(series.assetIds.controlAssetId),
              null,
              [AssetInput.create(0, BigInt(1))],
              [AssetOutput.create(0, BigInt(1))],
              [],
            ),
          ]),
        ]).txOut(),
      )

      return verifyNclSeriesGenesisAudit({
        series,
        genesisTx,
        placeholderBurnTx: burnTx,
        bindTxs: [bindTx],
        resolveSpentOutpoint: (txid, vout) => ({ txid, vout }),
        liveControlHolders: [
          { txid: bindTx.id, vout: 0, pkScriptHex: bytesToHex(series.mintPkScript), amount: BigInt(1) },
        ],
      })
    }

    // 1. Honest genesis passes completely.
    const honest = runAudit(buildGenesis({}))
    expect(honest.ok).toBe(true)
    expect(honest.laneCount).toBe(1)

    // 2. Case E: Long & Short controlled by foreign publisher asset MUST FAIL!
    const caseE = runAudit(buildGenesis({ foreignLongShortCtrl: true }))
    expect(caseE.ok).toBe(false)
    expect(caseE.errors.some((e) => e.includes('must reference group 0'))).toBe(true)

    // 3. Uncapped controlAsset (Group 0 has its own controller) MUST FAIL!
    const uncappedCtrl = runAudit(buildGenesis({ ctrlHasController: true }))
    expect(uncappedCtrl.ok).toBe(false)
    expect(uncappedCtrl.errors.some((e) => e.includes('permanently capped'))).toBe(true)

    // 4. Decoy placeholder burn not spending genesis placeholder outpoint MUST FAIL!
    const decoyBurn = runAudit(buildGenesis({}), true)
    expect(decoyBurn.ok).toBe(false)
    expect(decoyBurn.errors.some((e) => e.includes('does not spend genesis placeholder outpoint'))).toBe(true)
  })

  it('aggregates multi-MM catalogs (ignoring unpinned USD assets) and ranks competing open & exit quotes', async () => {
    const wireSeries = makeWireSeries()
    const series = verifyNclSeriesDescriptor(wireSeries, {
      network: 'mutinynet',
      serverKeyHex: SERVER_KEY_HEX,
      pinnedEmulatorKeyHex: EMULATOR_KEY_HEX,
    })
    const deadline = NOW_SEC + 180
    const loanCents = BigInt(1_250) // $12.50 -> 25,000 sats at $50,000 spot

    const openMm1 = bindNclOpenIntentClient({
      userPk: USER_PK,
      series,
      payoutPkScript: hexToBytes(USER_PAYOUT_SCRIPT),
      collateral: BigInt(52_000),
      payoutAmount: BigInt(25_000),
      deadline: BigInt(deadline),
      serverKey: SERVER_KEY,
      emulatorKey: EMULATOR_KEY,
    })
    const openMm2 = bindNclOpenIntentClient({
      userPk: USER_PK,
      series,
      payoutPkScript: hexToBytes(USER_PAYOUT_SCRIPT),
      collateral: BigInt(49_500), // Better price for user (less BTC locked!)
      payoutAmount: BigInt(25_000),
      deadline: BigInt(deadline),
      serverKey: SERVER_KEY,
      emulatorKey: EMULATOR_KEY,
    })
    const exitMm1 = bindNclExitIntentClient({
      network: 'mutinynet',
      userPk: USER_PK,
      minBtcOut: BigInt(21_000),
      deadline: BigInt(deadline),
      serverKey: SERVER_KEY,
      emulatorKey: EMULATOR_KEY,
    })
    const exitMm2 = bindNclExitIntentClient({
      network: 'mutinynet',
      userPk: USER_PK,
      minBtcOut: BigInt(23_500), // Higher BTC payout for user!
      deadline: BigInt(deadline),
      serverKey: SERVER_KEY,
      emulatorKey: EMULATOR_KEY,
    })

    const mockFetch = async (input: string | URL) => {
      const url = String(input)
      if (url.endsWith('/api/v1/ncl/series')) {
        const isMm2 = url.startsWith('https://mm2.test')
        const body = {
          mm_id: isMm2 ? 'mm-2' : 'mm-1',
          network: 'mutinynet',
          usd_asset_id: isMm2 ? JUNK_ASSET_ID : PINNED_USD_ASSET_ID, // mm2 advertises unpinned junk asset!
          usd_decimals: 6,
          series: [
            {
              ...wireSeries,
              indicative: {
                ...wireSeries.indicative!,
                opening_ltv: isMm2 ? 0.53 : 0.5,
                simple_apr: isMm2 ? 0.07 : 0.09,
              },
            },
          ],
        }
        return new Response(JSON.stringify(body), { status: 200 })
      }
      if (url.endsWith('/api/v1/ncl/quote')) {
        const isMm2 = url.startsWith('https://mm2.test')
        const b = isMm2 ? openMm2 : openMm1
        const col = isMm2 ? '49500' : '52000'
        const body: NclWireOpenQuote = {
          quote_id: (isMm2 ? '22' : '11').repeat(32),
          mm_id: isMm2 ? 'mm-2' : 'mm-1',
          series_id: series.seriesId,
          preview: false,
          payout_rail: 'btc',
          loan_amount_cents: loanCents.toString(),
          btc_notional_sats: col,
          payout_amount: '25000',
          payout_asset_id: null,
          payout_pk_script: USER_PAYOUT_SCRIPT,
          repayment_amount_cents: '1250',
          cap_amount_cents: '4000',
          opening_ltv: isMm2 ? 0.53 : 0.5,
          simple_apr: isMm2 ? 0.07 : 0.09,
          intent_address: b.intentAddress,
          intent_pk_script: bytesToHex(b.intentPkScript),
          deadline,
          valid_until: deadline,
        }
        return new Response(JSON.stringify(body), { status: 200 })
      }
      if (url.endsWith('/api/v1/ncl/exit/quote')) {
        const isMm2 = url.startsWith('https://mm2.test')
        const b = isMm2 ? exitMm2 : exitMm1
        const body: NclWireExitQuote = {
          quote_id: (isMm2 ? '66' : '55').repeat(32),
          mm_id: isMm2 ? 'mm-2' : 'mm-1',
          series_id: series.seriesId,
          preview: false,
          mode: 'cashless',
          btc_notional_sats: '49500',
          net_btc_out_sats: isMm2 ? '23500' : '21000',
          repay_usd_cents: null,
          repay_usd_units: null,
          repay_asset_id: null,
          intent_address: b.intentAddress,
          intent_pk_script: bytesToHex(b.intentPkScript),
          deadline,
          valid_until: deadline,
        }
        return new Response(JSON.stringify(body), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    }

    // Without pinnedUsdAssetId, catalog ignores desk-advertised USD assets!
    const catUnpinned = await fetchNclSeriesCatalog({
      deskUrls: ['https://mm1.test', 'https://mm2.test'],
      pins: { network: 'mutinynet', serverKeyHex: SERVER_KEY_HEX, pinnedEmulatorKeyHex: EMULATOR_KEY_HEX },
      fetchFn: mockFetch,
    })
    expect(catUnpinned.entries[0]!.usdAssetId).toBeNull()

    // With pinnedUsdAssetId, ONLY the pinned asset is accepted (junk asset ignored)!
    const cat = await fetchNclSeriesCatalog({
      deskUrls: ['https://mm1.test', 'https://mm2.test'],
      pins: { network: 'mutinynet', serverKeyHex: SERVER_KEY_HEX, pinnedEmulatorKeyHex: EMULATOR_KEY_HEX },
      pinnedUsdAssetId: PINNED_USD_ASSET_ID,
      pinnedUsdDecimals: 6,
      fetchFn: mockFetch,
    })
    expect(cat.entries).toHaveLength(1)
    expect(cat.entries[0]!.usdAssetId).toBe(PINNED_USD_ASSET_ID)
    expect(cat.entries[0]!.deskUrls).toEqual(['https://mm1.test', 'https://mm2.test'])
    expect(cat.entries[0]!.bestIndicative?.bestDeskUrl).toBe('https://mm2.test')

    const openRes = await requestBestNclOpenQuote({
      deskUrls: ['https://mm1.test', 'https://mm2.test'],
      series,
      loanAmountCents: loanCents,
      payoutRail: 'btc',
      userPkHex: USER_PK_HEX,
      payoutPkScriptHex: USER_PAYOUT_SCRIPT,
      maxCollateralSats: BigInt(55_000),
      walletSpotCents: WALLET_SPOT_CENTS,
      serverKeyHex: SERVER_KEY_HEX,
      pinnedEmulatorKeyHex: EMULATOR_KEY_HEX,
      nowSec: NOW_SEC,
      fetchFn: mockFetch,
    })
    expect(openRes.best?.mmId).toBe('mm-2')
    expect(openRes.best?.btcNotionalSats).toBe(BigInt(49_500))

    const exitRes = await requestBestNclExitQuote({
      deskUrls: ['https://mm1.test', 'https://mm2.test'],
      series,
      mode: 'cashless',
      btcNotionalSats: BigInt(49_500),
      userPkHex: USER_PK_HEX,
      serverKeyHex: SERVER_KEY_HEX,
      pinnedEmulatorKeyHex: EMULATOR_KEY_HEX,
      nowSec: NOW_SEC,
      fetchFn: mockFetch,
    })
    expect(exitRes.best?.mmId).toBe('mm-2')
    expect(exitRes.best?.netBtcOutSats).toBe(BigInt(23_500))

    expect(
      rankNclOpenQuotes(
        [
          {
            mmId: 'bad',
            seriesId: 'other',
            loanAmountCents: loanCents,
            btcNotionalSats: BigInt(10_000),
            validUntil: deadline,
          },
        ],
        { seriesId: series.seriesId, loanAmountCents: loanCents, nowSec: NOW_SEC },
      ),
    ).toHaveLength(0)
    expect(
      rankNclCashlessExitQuotes(
        [
          {
            mmId: 'bad',
            seriesId: series.seriesId,
            btcNotionalSats: BigInt(10_000),
            netBtcOutSats: BigInt(9_000),
            validUntil: deadline,
          },
        ],
        { seriesId: series.seriesId, btcNotionalSats: BigInt(49_500), nowSec: NOW_SEC },
      ),
    ).toHaveLength(0)
    expect(
      rankNclUsdRepayQuotes(
        [
          {
            mmId: 'exp',
            seriesId: series.seriesId,
            btcNotionalSats: BigInt(49_500),
            repayUsdCents: BigInt(2_600),
            validUntil: deadline,
          },
          {
            mmId: 'cheap',
            seriesId: series.seriesId,
            btcNotionalSats: BigInt(49_500),
            repayUsdCents: BigInt(2_400),
            validUntil: deadline,
          },
        ],
        { seriesId: series.seriesId, btcNotionalSats: BigInt(49_500), nowSec: NOW_SEC },
      )[0]?.mmId,
    ).toBe('cheap')
  })

  it('verifies pinned DIA EIP-712 + 2-of-3 BIP-340 oracle quorum fixings', () => {
    const cents = diaCentsOf(RECORDED_DIA.price)
    const digest = btcUsdFixDigest({
      expiry: BigInt(RECORDED_DIA.expiry),
      cents,
      time: BigInt(RECORDED_DIA.time),
    })
    const makePayload = (key: Uint8Array, pkHex: string) => ({
      expiry: RECORDED_DIA.expiry,
      price: cents.toString(),
      time: RECORDED_DIA.time,
      raw: RECORDED_DIA.price.toString(),
      nonce: RECORDED_DIA.nonce.toString(),
      intentExpiry: RECORDED_DIA.intentExpiry,
      sig: RECORDED_DIA.sig,
      oracleSig: bytesToHex(schnorr.sign(digest, key)),
      oraclePk: pkHex,
    })

    const fixB = parseNclOracleFixing(makePayload(ORACLE_B_KEY, ORACLE_B_HEX), ORACLE_B_HEX)
    const fixC = parseNclOracleFixing(makePayload(ORACLE_C_KEY, ORACLE_C_HEX), ORACLE_C_HEX)
    expect(fixB).not.toBeNull()
    expect(fixC).not.toBeNull()
    expect(parseNclOracleFixing(makePayload(ORACLE_B_KEY, ORACLE_B_HEX), ORACLE_A_HEX)).toBeNull()
    expect(
      parseNclOracleFixing({ ...makePayload(ORACLE_B_KEY, ORACLE_B_HEX), sig: 'ab'.repeat(64) }, ORACLE_B_HEX),
    ).toBeNull()

    const quorum = selectNclQuorumFixing([null, fixB, fixC], [ORACLE_A_HEX, ORACLE_B_HEX, ORACLE_C_HEX])
    expect(quorum).not.toBeNull()
    expect(quorum?.oracleIdx1).toBe(1)
    expect(quorum?.oracleIdx2).toBe(2)
    expect(quorum?.fixing.cents).toBe(cents)
  })

  it('prevents terminal status regression, preserves active NCL positions on eviction, scopes by (network, walletPubkey), and migrates legacy rows', () => {
    const baseOf = (id: string, createdAt: number, over?: Partial<NclPositionBase>): NclPositionBase => ({
      id,
      programVersion: NCL_V1_PROGRAM_VERSION,
      seriesId: '0123456789abcdef',
      symbol: 'NCL-20270326-K25000',
      network: 'mutinynet',
      walletPubkey: USER_PK_HEX,
      deskUrl: 'https://mm1.test',
      mmId: 'mm-1',
      payoutRail: 'btc',
      strike1Cents: '2500000',
      strike2Cents: '0',
      expiry: EXPIRY_SEC,
      longAssetId: `${GENESIS_TXID}0001`,
      shortAssetId: `${GENESIS_TXID}0002`,
      controlAssetId: `${GENESIS_TXID}0000`,
      vaultAddress: 'tark1vault',
      mintAddress: 'tark1mint',
      genesisTxid: GENESIS_TXID,
      placeholderBurnTxid: BURN_TXID,
      bindTxids: [BIND_TXID_0],
      genesisVaultPkScriptHex: GENESIS_VAULT_SCRIPT,
      oracles: [ORACLE_A_HEX, ORACLE_B_HEX, ORACLE_C_HEX],
      backupPkA: BACKUP_A_HEX,
      backupPkB: BACKUP_B_HEX,
      emergencyDelay: Number(NCL_MIN_EMERGENCY_DELAY_S),
      loanAmountCents: '10000',
      btcNotionalSats: '50000',
      payoutAmount: '25000',
      payoutAssetId: null,
      payoutPkScriptHex: USER_PAYOUT_SCRIPT,
      userPkHex: USER_PK_HEX,
      userPayoutKeyHex: USER_PK_HEX,
      intentAddress: 'tark1intent',
      intentPkScriptHex: USER_PAYOUT_SCRIPT,
      deadline: NOW_SEC + 180,
      exitDelay: 12_800,
      createdAt,
      updatedAt: createdAt,
      ...over,
    })

    saveNclPosition({
      ...baseOf('term-1', 100),
      status: 'redeemed',
      redeemTxid: 'aa'.repeat(32),
      redeemPayoutSats: '1000',
    })
    saveNclPosition({ ...baseOf('term-1', 101), status: 'open' })
    expect(loadNclPositions().find((p) => p.id === 'term-1')?.status).toBe('redeemed')

    // Scoping isolates positions by network and walletPubkey (accepting compressed 33-byte pubkey input too).
    const otherPkHex = bytesToHex(xOnlyPub(42))
    saveNclPosition({
      ...baseOf('other-wallet', 102, { walletPubkey: otherPkHex, userPkHex: otherPkHex }),
      status: 'open',
    })
    saveNclPosition({ ...baseOf('mainnet-pos', 103, { network: 'bitcoin' }), status: 'open' })
    expect(loadNclPositions({ network: 'mutinynet', walletPubkey: USER_PK_HEX }).map((p) => p.id)).toEqual(['term-1'])
    expect(loadNclPositions({ network: 'mutinynet', walletPubkey: `02${USER_PK_HEX}` }).map((p) => p.id)).toEqual([
      'term-1',
    ])
    expect(loadNclPositions({ network: 'mutinynet', walletPubkey: otherPkHex }).map((p) => p.id)).toEqual([
      'other-wallet',
    ])
    expect(loadNclPositions({ network: 'bitcoin', walletPubkey: USER_PK_HEX }).map((p) => p.id)).toEqual([
      'mainnet-pos',
    ])

    // Legacy pre-versioning / pre-scoping / cancelling rows migrate losslessly while preserving explicit native version.
    localStorage.setItem(
      NCL_POSITIONS_KEY,
      JSON.stringify([
        {
          ...baseOf('legacy-open', 200),
          programVersion: undefined,
          walletPubkey: undefined,
          status: 'cancelling',
          exitIntentPkScriptHex: `5120${'88'.repeat(32)}`,
        },
        {
          ...baseOf('native-row', 201),
          programVersion: NATIVE_SERIES_PROGRAM_VERSION,
          status: 'open',
        },
      ]),
    )
    const migrated = loadNclPositions({ network: 'mutinynet', walletPubkey: USER_PK_HEX })
    const legacy = migrated.find((p) => p.id === 'legacy-open')!
    expect(legacy.programVersion).toBe(NCL_V1_PROGRAM_VERSION)
    expect(legacy.walletPubkey).toBe(USER_PK_HEX)
    expect(legacy.status).toBe('recovery_needed')
    if (legacy.status === 'recovery_needed') expect(legacy.recoveryKind).toBe('exit')
    expect(migrated.find((p) => p.id === 'native-row')?.programVersion).toBe(NATIVE_SERIES_PROGRAM_VERSION)

    clearNclPositions()
    saveNclPosition({ ...baseOf('active-old', 1), status: 'open' })
    for (let i = 0; i < 105; i++) {
      saveNclPosition({
        ...baseOf(`done-${i}`, 1000 + i),
        status: 'exited',
        exitTxid: `${i.toString(16).padStart(64, '0')}`,
        exitMode: 'cashless',
        exitMinBtcOutSats: '20000',
      })
    }
    const stored = loadNclPositions()
    expect(stored).toHaveLength(100)
    expect(stored.some((p) => p.id === 'active-old')).toBe(true)
  })

  it('verifies Satora VHTLC binding bounds, computes local simpleApr, and reconciles Satora-linked fills', async () => {
    const series = bindNclSeriesClient({
      network: 'mutinynet',
      strike1: BigInt(2_500_000),
      strike2: BigInt(8_000_000),
      expiry: BigInt(EXPIRY_SEC),
      laneCount: 2,
      active: true,
      genesisTxid: GENESIS_TXID,
      placeholderBurnTxid: BURN_TXID,
      bindTxids: [BIND_TXID_0, BIND_TXID_1],
      genesisVaultPkScriptHex: GENESIS_VAULT_SCRIPT,
      oracles: [ORACLE_A_HEX, ORACLE_B_HEX, ORACLE_C_HEX],
      backupPkA: BACKUP_A_HEX,
      backupPkB: BACKUP_B_HEX,
      emergencyDelay: NCL_MIN_EMERGENCY_DELAY_S,
      serverKey: SERVER_KEY,
      emulatorKey: EMULATOR_KEY,
    })
    const vhtlcKey = xOnlyPub(77)
    const vhtlcAddr = new ArkAddress(SERVER_KEY, vhtlcKey, 'tark').encode()
    const vhtlcPkScript = ArkAddress.decode(vhtlcAddr).pkScript
    const vhtlcPkScriptHex = bytesToHex(vhtlcPkScript)

    const loanCents = BigInt(1_250) // $12.50 -> 25,000 sats at $50,000 spot
    const payout = BigInt(25_000)
    const collateral = BigInt(52_000) // repayment = $13.00 -> positive local APR
    const deadline = NOW_SEC + 180
    const vhtlcRefundLocktimeSec = NOW_SEC + 24 * 3_600
    const requiredCoinExpiry = vhtlcRefundLocktimeSec + NCL_SATORA_MIN_COIN_EXPIRY_MARGIN_S

    const bound = bindNclOpenIntentClient({
      userPk: USER_PK,
      series,
      payoutPkScript: vhtlcPkScript,
      collateral,
      payoutAmount: payout,
      deadline: BigInt(deadline),
      serverKey: SERVER_KEY,
      emulatorKey: EMULATOR_KEY,
    })

    const wire: NclWireOpenQuote = {
      quote_id: '77'.repeat(32),
      mm_id: 'mm-satora',
      series_id: series.seriesId,
      preview: false,
      payout_rail: 'btc',
      loan_amount_cents: loanCents.toString(),
      btc_notional_sats: collateral.toString(),
      payout_amount: payout.toString(),
      payout_asset_id: null,
      payout_pk_script: vhtlcPkScriptHex,
      repayment_amount_cents: '1300',
      cap_amount_cents: '4160',
      opening_ltv: 0.99, // spoofed
      simple_apr: 0.001, // spoofed low APR must be overridden by local verified calculation
      intent_address: bound.intentAddress,
      intent_pk_script: bytesToHex(bound.intentPkScript),
      deadline,
      valid_until: deadline,
      min_coin_expiry: requiredCoinExpiry,
    }

    const verified = bindAndVerifyNclOpenQuote({
      deskUrl: 'https://mm1.test',
      wire,
      series,
      expectedLoanAmountCents: loanCents,
      expectedPayoutRail: 'btc',
      expectedPayoutPkScriptHex: vhtlcPkScriptHex,
      maxCollateralSats: collateral,
      walletSpotCents: WALLET_SPOT_CENTS,
      minOpeningLtv: NCL_MIN_OPENING_LTV,
      expectedPayoutAmount: payout,
      expectedMinCoinExpiry: requiredCoinExpiry,
      userPkHex: USER_PK_HEX,
      serverKeyHex: SERVER_KEY_HEX,
      pinnedEmulatorKeyHex: EMULATOR_KEY_HEX,
      nowSec: NOW_SEC,
    })
    // Local APR for $12.50 -> $13.00 over 90 days is ~16.2%, NOT desk's spoofed 0.1%!
    expect(verified.simpleApr).toBeGreaterThan(0.15)

    // Valid Satora VHTLC binding passes
    expect(
      verifyNclSatoraSwapBinding({
        quote: verified,
        vhtlcAddress: vhtlcAddr,
        createdFundSats: payout,
        swapMinSats: BigInt(10_000),
        swapMaxSats: BigInt(1_000_000),
        vhtlcRefundLocktimeSec,
        evmRefundLocktimeSec: vhtlcRefundLocktimeSec - 3_600,
        swapCreatedAtSec: NOW_SEC,
        fundingCoins: [{ valueSats: collateral, expiresAtSec: requiredCoinExpiry + 600 }],
        nowSec: NOW_SEC,
      }).requiredCoinExpirySec,
    ).toBe(requiredCoinExpiry)

    // Missing coin expiry fails closed (M-4)
    expect(() =>
      verifyNclSatoraSwapBinding({
        quote: verified,
        vhtlcAddress: vhtlcAddr,
        createdFundSats: payout,
        swapMinSats: BigInt(10_000),
        swapMaxSats: BigInt(1_000_000),
        vhtlcRefundLocktimeSec,
        swapCreatedAtSec: NOW_SEC,
        fundingCoins: [{ valueSats: collateral }],
        nowSec: NOW_SEC,
      }),
    ).toThrow(/missing expiry/)

    // Short coin expiry fails closed (M-4)
    expect(() =>
      verifyNclSatoraSwapBinding({
        quote: verified,
        vhtlcAddress: vhtlcAddr,
        createdFundSats: payout,
        swapMinSats: BigInt(10_000),
        swapMaxSats: BigInt(1_000_000),
        vhtlcRefundLocktimeSec,
        swapCreatedAtSec: NOW_SEC,
        fundingCoins: [{ valueSats: collateral, expiresAtSec: requiredCoinExpiry - 60 }],
        nowSec: NOW_SEC,
      }),
    ).toThrow(/expires before Satora VHTLC/)

    // Reconciler promotes filled position and marks Satora swap funded
    const marked: [string, string][] = []
    const pendingPos: NclPositionRecord = {
      id: verified.quoteId,
      programVersion: NCL_V1_PROGRAM_VERSION,
      seriesId: series.seriesId,
      symbol: series.symbol,
      network: 'mutinynet',
      walletPubkey: USER_PK_HEX,
      deskUrl: 'https://mm1.test',
      mmId: 'mm-satora',
      payoutRail: 'btc',
      strike1Cents: series.strike1.toString(),
      strike2Cents: series.strike2.toString(),
      expiry: EXPIRY_SEC,
      longAssetId: series.assetIds.longAssetId,
      shortAssetId: series.assetIds.shortAssetId,
      controlAssetId: series.assetIds.controlAssetId,
      vaultAddress: series.vaultAddress,
      mintAddress: series.mintAddress,
      genesisTxid: GENESIS_TXID,
      placeholderBurnTxid: BURN_TXID,
      bindTxids: [BIND_TXID_0, BIND_TXID_1],
      genesisVaultPkScriptHex: GENESIS_VAULT_SCRIPT,
      oracles: [ORACLE_A_HEX, ORACLE_B_HEX, ORACLE_C_HEX],
      backupPkA: BACKUP_A_HEX,
      backupPkB: BACKUP_B_HEX,
      emergencyDelay: Number(NCL_MIN_EMERGENCY_DELAY_S),
      loanAmountCents: loanCents.toString(),
      btcNotionalSats: collateral.toString(),
      payoutAmount: payout.toString(),
      payoutAssetId: null,
      payoutPkScriptHex: vhtlcPkScriptHex,
      userPkHex: USER_PK_HEX,
      userPayoutKeyHex: USER_PK_HEX,
      intentAddress: verified.intentAddress,
      intentPkScriptHex: verified.intentPkScriptHex,
      deadline,
      exitDelay: 12_800,
      status: 'funding_attempted',
      swapId: 'swap-satora-1',
      satoraTargetUsdc: '12450000',
      createdAt: NOW_SEC,
      updatedAt: NOW_SEC,
    }
    const reconciled = await reconcileLiveNclPosition({
      position: pendingPos,
      markSwapFunded: (sid, txid) => marked.push([sid, txid]),
      fetchFn: async () =>
        new Response(JSON.stringify({ status: 'filled', fill_txid: '88'.repeat(32) }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    })
    expect(reconciled.status).toBe('open')
    expect(reconciled.fillTxid).toBe('88'.repeat(32))
    expect(marked).toEqual([['swap-satora-1', '88'.repeat(32)]])
  })

  it('reverts executeNclExit on definite pre-send errors (Insufficient balance) and heals unfunded exiting records on reconcile', async () => {
    expect(isDefiniteNclPreSendError(new Error('Insufficient balance'))).toBe(true)
    expect(isDefiniteNclPreSendError(new Error('network timeout'))).toBe(false)

    const baseOpenPos: NclPositionRecord = {
      id: '99'.repeat(32),
      programVersion: NCL_V1_PROGRAM_VERSION,
      seriesId: 'ab'.repeat(8),
      symbol: 'NCL-20270115-K24000',
      network: 'mutinynet',
      walletPubkey: USER_PK_HEX,
      deskUrl: 'https://desk.example',
      mmId: 'desk:test',
      payoutRail: 'usd',
      strike1Cents: '2400000',
      strike2Cents: '0',
      expiry: NOW_SEC + 90 * 86_400,
      longAssetId: `${'11'.repeat(32)}0100`,
      shortAssetId: `${'11'.repeat(32)}0200`,
      controlAssetId: `${'11'.repeat(32)}0000`,
      vaultAddress: 'tark1vault',
      mintAddress: 'tark1mint',
      genesisTxid: '11'.repeat(32),
      placeholderBurnTxid: '22'.repeat(32),
      bindTxids: ['33'.repeat(32)],
      genesisVaultPkScriptHex: `5120${'44'.repeat(32)}`,
      oracles: [ORACLE_A_HEX, ORACLE_B_HEX, ORACLE_C_HEX],
      backupPkA: BACKUP_A_HEX,
      backupPkB: BACKUP_B_HEX,
      emergencyDelay: Number(NCL_MIN_EMERGENCY_DELAY_S),
      loanAmountCents: '20000',
      btcNotionalSats: '839710',
      payoutAmount: '20000',
      payoutAssetId: `${'55'.repeat(32)}0000`,
      payoutPkScriptHex: `5120${USER_PK_HEX}`,
      userPkHex: USER_PK_HEX,
      userPayoutKeyHex: USER_PK_HEX,
      intentAddress: 'tark1open',
      intentPkScriptHex: `5120${'66'.repeat(32)}`,
      deadline: NOW_SEC + 300,
      exitDelay: 12_800,
      status: 'open',
      fillTxid: '77'.repeat(32),
      createdAt: NOW_SEC,
      updatedAt: NOW_SEC,
    }
    saveNclPosition(baseOpenPos)

    const mockExitQuote = {
      programVersion: 'ncl_v1' as const,
      genesisTxid: baseOpenPos.genesisTxid,
      deskUrl: 'https://desk.example',
      mmId: 'desk:test',
      quoteId: 'aa'.repeat(32),
      seriesId: baseOpenPos.seriesId,
      mode: 'usd_repay' as const,
      btcNotionalSats: BigInt(839_710),
      netBtcOutSats: BigInt(839_710),
      repayUsdCents: BigInt(20_050),
      repayUsdUnits: BigInt(20_050),
      repayAssetId: baseOpenPos.payoutAssetId,
      intentAddress: 'tark1exit',
      intentPkScriptHex: `5120${'88'.repeat(32)}`,
      deadline: NOW_SEC + 300,
      validUntil: NOW_SEC + 300,
      exitDelay: BigInt(12_800),
      userPkHex: USER_PK_HEX,
      userPayoutKeyHex: USER_PK_HEX,
      script: {} as never,
    }

    // 1. Definite local pre-send rejection ("Insufficient balance") must restore status back to 'open' & clear exit fields
    const fakeWalletFail = {
      send: async () => {
        throw new Error('Insufficient balance')
      },
    }
    await expect(
      executeNclExit({
        wallet: fakeWalletFail as never,
        position: baseOpenPos,
        quote: mockExitQuote,
      }),
    ).rejects.toThrow('Insufficient balance')
    const afterPreSendFail = loadNclPositions().find((p) => p.id === baseOpenPos.id)!
    expect(afterPreSendFail.status).toBe('open')
    expect('exitQuoteId' in afterPreSendFail).toBe(false)
    expect('exitIntentPkScriptHex' in afterPreSendFail).toBe(false)

    // 2. Uncertain network error keeps status 'exiting' (H-3 safety), and reconcile restores it once past deadline + 60s with 0 VTXOs
    const fakeWalletTimeout = {
      send: async () => {
        throw new Error('network timeout')
      },
    }
    await expect(
      executeNclExit({
        wallet: fakeWalletTimeout as never,
        position: baseOpenPos,
        quote: mockExitQuote,
      }),
    ).rejects.toThrow('network timeout')
    const stuckExiting = loadNclPositions().find((p) => p.id === baseOpenPos.id)!
    expect(stuckExiting.status).toBe('exiting')
    if (stuckExiting.status === 'exiting') {
      expect(stuckExiting.exitIntentPkScriptHex).toBe(mockExitQuote.intentPkScriptHex)
    }

    const healed = await reconcileLiveNclPosition({
      position: stuckExiting,
      nowSec: mockExitQuote.deadline + 120,
      fetchFn: async () =>
        new Response(JSON.stringify({ status: 'expired', fill_txid: null }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      checkScriptFunded: async () => false,
    })
    expect(healed.status).toBe('open')
    expect('exitQuoteId' in healed).toBe(false)
  })

  it('redeems matured Long tokens with exact Taproot scripts & witnesses for both DelegateVtxo and DefaultVtxo, fails closed on mismatch, and handles 0-payout maturity cleanly', async () => {
    const userPriv = privKey(10)
    const userIdentity = SingleKey.fromHex(bytesToHex(userPriv))
    const userXOnly = await userIdentity.xOnlyPublicKey()
    const userXOnlyHex = bytesToHex(userXOnly).toLowerCase()
    const delegatePubKey = xOnlyPub(55)
    const serverXOnly = SERVER_KEY

    // Build a real 2-of-3 quorum fixing from the recorded DIA print (~$58,728.26 BTC/USD).
    const settlementCents = diaCentsOf(RECORDED_DIA.price)
    const fixDigest = btcUsdFixDigest({
      expiry: BigInt(RECORDED_DIA.expiry),
      cents: settlementCents,
      time: BigInt(RECORDED_DIA.time),
    })
    const makeOraclePayload = (key: Uint8Array, pkHex: string) => ({
      expiry: RECORDED_DIA.expiry,
      price: settlementCents.toString(),
      time: RECORDED_DIA.time,
      raw: RECORDED_DIA.price.toString(),
      nonce: RECORDED_DIA.nonce.toString(),
      intentExpiry: RECORDED_DIA.intentExpiry,
      sig: RECORDED_DIA.sig,
      oracleSig: bytesToHex(schnorr.sign(fixDigest, key)),
      oraclePk: pkHex,
    })
    const oracleFetch = async (input: string | URL) => {
      const url = String(input)
      if (url.startsWith('https://oracle-a.test')) {
        return new Response(JSON.stringify(makeOraclePayload(ORACLE_A_KEY, ORACLE_A_HEX)), { status: 200 })
      }
      if (url.startsWith('https://oracle-b.test')) {
        return new Response(JSON.stringify(makeOraclePayload(ORACLE_B_KEY, ORACLE_B_HEX)), { status: 200 })
      }
      return new Response('{}', { status: 503 })
    }

    const checkpointTapscript = CSVMultisigTapscript.encode({
      pubkeys: [serverXOnly],
      timelock: { value: BigInt(12_800), type: 'seconds' },
    }).script

    const buildSeriesAndPos = (
      strike1: bigint,
      userScript: VtxoScript,
    ): { series: ReturnType<typeof bindNclSeriesClient>; pos: NclPositionRecord } => {
      const series = bindNclSeriesClient({
        network: 'mutinynet',
        strike1,
        strike2: BigInt(8_000_000),
        expiry: BigInt(RECORDED_DIA.expiry),
        laneCount: 1,
        active: true,
        genesisTxid: GENESIS_TXID,
        placeholderBurnTxid: BURN_TXID,
        bindTxids: [BIND_TXID_0],
        genesisVaultPkScriptHex: GENESIS_VAULT_SCRIPT,
        oracles: [ORACLE_A_HEX, ORACLE_B_HEX, ORACLE_C_HEX],
        backupPkA: BACKUP_A_HEX,
        backupPkB: BACKUP_B_HEX,
        emergencyDelay: NCL_MIN_EMERGENCY_DELAY_S,
        serverKey: serverXOnly,
        emulatorKey: EMULATOR_KEY,
      })
      const pos: NclPositionRecord = {
        id: 'ee'.repeat(32),
        programVersion: NCL_V1_PROGRAM_VERSION,
        seriesId: series.seriesId,
        symbol: series.symbol,
        network: 'mutinynet',
        walletPubkey: userXOnlyHex,
        deskUrl: 'https://desk.example',
        mmId: 'mm-1',
        payoutRail: 'btc',
        strike1Cents: strike1.toString(),
        strike2Cents: '8000000',
        expiry: RECORDED_DIA.expiry,
        longAssetId: series.assetIds.longAssetId,
        shortAssetId: series.assetIds.shortAssetId,
        controlAssetId: series.assetIds.controlAssetId,
        vaultAddress: series.vaultAddress,
        mintAddress: series.mintAddress,
        genesisTxid: GENESIS_TXID,
        placeholderBurnTxid: BURN_TXID,
        bindTxids: [BIND_TXID_0],
        genesisVaultPkScriptHex: GENESIS_VAULT_SCRIPT,
        oracles: [ORACLE_A_HEX, ORACLE_B_HEX, ORACLE_C_HEX],
        backupPkA: BACKUP_A_HEX,
        backupPkB: BACKUP_B_HEX,
        emergencyDelay: Number(NCL_MIN_EMERGENCY_DELAY_S),
        loanAmountCents: '25000',
        btcNotionalSats: '100000',
        payoutAmount: '50000',
        payoutAssetId: null,
        payoutPkScriptHex: bytesToHex(userScript.pkScript),
        userPkHex: userXOnlyHex,
        userPayoutKeyHex: bytesToHex(userScript.tweakedPublicKey),
        intentAddress: 'tark1open',
        intentPkScriptHex: `5120${'66'.repeat(32)}`,
        deadline: RECORDED_DIA.expiry - 86_400,
        exitDelay: 12_800, // Deliberately different from operator's live unilateralExitDelay!
        status: 'open',
        createdAt: RECORDED_DIA.expiry - 86_400,
        updatedAt: RECORDED_DIA.expiry - 86_400,
      }
      return { series, pos }
    }

    const makePrevPsbt = (pkScript: Uint8Array, amount: bigint, seedByte: number) => {
      const tx = new Transaction({ version: 3, allowUnknownOutputs: true })
      tx.addInput({ txid: seedByte.toString(16).padStart(2, '0').repeat(32), index: 0 })
      tx.addOutput({ script: pkScript, amount })
      return { tx, psbtB64: base64.encode(tx.toPSBT()) }
    }

    // --- Case 1: 3-leaf DelegateVtxo.Script with 7-day unilateralExitDelay (wallet default!) ---
    const delegateDelay = BigInt(605_184)
    const delegateScript = new DelegateVtxo.Script({
      pubKey: userXOnly,
      serverPubKey: serverXOnly,
      delegatePubKey,
      csvTimelock: { value: delegateDelay, type: 'seconds' },
    })
    const delegateAddr = new ArkAddress(serverXOnly, delegateScript.tweakedPublicKey, 'tark').encode()
    const { series: delSeries, pos: delPos } = buildSeriesAndPos(BigInt(2_500_000), delegateScript)
    const vaultPrev = makePrevPsbt(delSeries.vaultPkScript, BigInt(100_000), 0x1a)
    const longPrev = makePrevPsbt(delegateScript.pkScript, BigInt(330), 0x2b)
    const expectedPayout = nclLongPayoff(BigInt(100_000), BigInt(2_500_000), BigInt(8_000_000), settlementCents)

    let submittedDelegateArkTx: Transaction | null = null
    let submittedDelegateCheckpoint1: Transaction | null = null
    let finalizeCalled = 0
    const delegateRes = await redeemNclLongAtMaturity({
      arkServerUrl: 'http://127.0.0.1:1',
      emulatorUrl: 'http://127.0.0.1:2',
      position: delPos,
      oracleUrls: ['https://oracle-a.test', 'https://oracle-b.test', undefined],
      fetchFn: oracleFetch,
      emulatorPubkeyOverride: EMULATOR_KEY_HEX,
      svcWallet: {
        identity: userIdentity,
        getAddress: async () => delegateAddr,
        getVtxos: async () => [
          {
            txid: longPrev.tx.id,
            vout: 0,
            value: 330,
            isSpent: false,
            isUnrolled: false,
            isSwept: false,
            status: { confirmed: true, isLeaf: false },
            virtualStatus: { state: 'settled' },
            createdAt: new Date(),
            assets: [{ assetId: delSeries.assetIds.longAssetId, amount: 100_000 }],
            forfeitTapLeafScript: delegateScript.forfeit(),
            intentTapLeafScript: delegateScript.forfeit(),
            tapTree: delegateScript.encode(),
          } as never,
        ],
      },
      arkProvider: {
        getInfo: async () =>
          ({
            signerPubkey: SERVER_KEY_HEX,
            checkpointTapscript: bytesToHex(checkpointTapscript),
            unilateralExitDelay: delegateDelay,
          }) as never,
        finalizeTx: async () => {
          finalizeCalled += 1
        },
      },
      indexerProvider: {
        getVtxos: async (query) => {
          const scripts = (query as { scripts?: string[] } | undefined)?.scripts
          if (scripts?.[0] === bytesToHex(delSeries.vaultPkScript)) {
            return {
              vtxos: [{ txid: vaultPrev.tx.id, vout: 0, value: 100_000, isSpent: false, isUnrolled: false }],
            } as never
          }
          return { vtxos: [] } as never
        },
        getVirtualTxs: async () => ({ txs: [vaultPrev.psbtB64, longPrev.psbtB64] }) as never,
      },
      emulatorProvider: {
        getInfo: async () => ({ signerPubkey: EMULATOR_KEY_HEX }) as never,
        submitTx: async (arkTxB64, cpB64s) => {
          submittedDelegateArkTx = Transaction.fromPSBT(base64.decode(arkTxB64))
          submittedDelegateCheckpoint1 = Transaction.fromPSBT(base64.decode(cpB64s[1]!))
          return { signedArkTx: arkTxB64, signedCheckpointTxs: cpB64s } as never
        },
      },
    })

    expect(delegateRes.payoutSats).toBe(expectedPayout)
    expect(delegateRes.settlementCents).toBe(settlementCents)
    expect(finalizeCalled).toBe(1)
    expect(submittedDelegateArkTx).not.toBeNull()
    expect(submittedDelegateCheckpoint1).not.toBeNull()
    // Checkpoint[1] spends the user's 3-leaf DelegateVtxo directly: prove exact 3-leaf control block (depth 2) + Schnorr sig!
    const delCpInput = submittedDelegateCheckpoint1!.getInput(0)
    expect(delCpInput.tapLeafScript).toHaveLength(1)
    const [delCpCb, delCpLeaf] = delCpInput.tapLeafScript![0]!
    const [expectedDelCb, expectedDelLeaf] = delegateScript.forfeit()
    expect(bytesToHex(delCpLeaf)).toBe(bytesToHex(expectedDelLeaf))
    expect(delCpCb.merklePath.length).toBe(2)
    expect(delCpCb.merklePath.map(bytesToHex)).toEqual(expectedDelCb.merklePath.map(bytesToHex))
    expect(delCpInput.tapScriptSig).toHaveLength(1)
    // ArkTx input[1] spends checkpoint[1] and carries the forfeit leaf + Schnorr sig.
    const delLongInput = submittedDelegateArkTx!.getInput(1)
    expect(delLongInput.tapLeafScript).toHaveLength(1)
    expect(bytesToHex(delLongInput.tapLeafScript![0]![1])).toBe(bytesToHex(expectedDelLeaf))
    expect(delLongInput.tapScriptSig).toHaveLength(1)
    // Exact maturity economics: Long gets longPayoff + 330 carrier sats; vault keeps exact remainder.
    expect(submittedDelegateArkTx!.getOutput(0).amount).toBe(BigInt(100_000) - expectedPayout)
    expect(submittedDelegateArkTx!.getOutput(1).amount).toBe(expectedPayout + BigInt(330))
    expect(bytesToHex(submittedDelegateArkTx!.getOutput(1).script!)).toBe(bytesToHex(delegateScript.pkScript))

    // --- Case 2: 2-leaf DefaultVtxo.Script resolved via operator unilateralExitDelay (86,016s != pos.exitDelay 12,800s) ---
    const defaultDelay = BigInt(86_016)
    const defaultScript = new DefaultVtxo.Script({
      pubKey: userXOnly,
      serverPubKey: serverXOnly,
      csvTimelock: { value: defaultDelay, type: 'seconds' },
    })
    const defaultAddr = new ArkAddress(serverXOnly, defaultScript.tweakedPublicKey, 'tark').encode()
    const { series: defSeries, pos: defPos } = buildSeriesAndPos(BigInt(2_500_000), defaultScript)
    const defLongPrev = makePrevPsbt(defaultScript.pkScript, BigInt(330), 0x3c)
    let submittedDefaultArkTx: Transaction | null = null
    let finalizedDefaultCheckpoints: string[] = []
    await redeemNclLongAtMaturity({
      arkServerUrl: 'http://127.0.0.1:1',
      emulatorUrl: 'http://127.0.0.1:2',
      position: defPos,
      oracleUrls: ['https://oracle-a.test', 'https://oracle-b.test', undefined],
      fetchFn: oracleFetch,
      emulatorPubkeyOverride: EMULATOR_KEY_HEX,
      svcWallet: {
        identity: userIdentity,
        getAddress: async () => defaultAddr,
        getVtxos: async () => [], // Forces fallback to DefaultVtxo with live arkInfo.unilateralExitDelay!
      },
      arkProvider: {
        getInfo: async () =>
          ({
            signerPubkey: SERVER_KEY_HEX,
            checkpointTapscript: bytesToHex(checkpointTapscript),
            unilateralExitDelay: defaultDelay,
          }) as never,
        finalizeTx: async (_txid, cps) => {
          finalizedDefaultCheckpoints = cps
        },
      },
      indexerProvider: {
        getVtxos: async (query) => {
          const scripts = (query as { scripts?: string[] } | undefined)?.scripts
          if (scripts?.[0] === bytesToHex(defSeries.vaultPkScript)) {
            return {
              vtxos: [{ txid: vaultPrev.tx.id, vout: 0, value: 100_000, isSpent: false, isUnrolled: false }],
            } as never
          }
          return {
            vtxos: [
              {
                txid: defLongPrev.tx.id,
                vout: 0,
                value: 330,
                isSpent: false,
                isUnrolled: false,
                assets: [{ assetId: defSeries.assetIds.longAssetId, amount: 100_000 }],
              },
            ],
          } as never
        },
        getVirtualTxs: async () => ({ txs: [vaultPrev.psbtB64, defLongPrev.psbtB64] }) as never,
      },
      emulatorProvider: {
        getInfo: async () => ({ signerPubkey: EMULATOR_KEY_HEX }) as never,
        submitTx: async (arkTxB64, cpB64s) => {
          submittedDefaultArkTx = Transaction.fromPSBT(base64.decode(arkTxB64))
          // Simulate arkd returning server-only checkpoint without user's tapScriptSig so finalize signs once.
          const strippedCps = cpB64s.map((raw, idx) => {
            if (idx !== 1) return raw
            const cp = Transaction.fromPSBT(base64.decode(raw))
            cp.updateInput(0, { tapScriptSig: [] })
            return base64.encode(cp.toPSBT())
          })
          return { signedArkTx: arkTxB64, signedCheckpointTxs: strippedCps } as never
        },
      },
    })
    const defLongInput = submittedDefaultArkTx!.getInput(1)
    const [expectedDefCb, expectedDefLeaf] = defaultScript.forfeit()
    expect(bytesToHex(defLongInput.tapLeafScript![0]![1])).toBe(bytesToHex(expectedDefLeaf))
    expect(defLongInput.tapScriptSig).toHaveLength(1)
    const finalizedCp1 = Transaction.fromPSBT(base64.decode(finalizedDefaultCheckpoints[1]!))
    const [defCpCb, defCpLeaf] = finalizedCp1.getInput(0).tapLeafScript![0]!
    expect(bytesToHex(defCpLeaf)).toBe(bytesToHex(expectedDefLeaf))
    expect(defCpCb.merklePath.length).toBe(1)
    expect(defCpCb.merklePath.map(bytesToHex)).toEqual(expectedDefCb.merklePath.map(bytesToHex))
    expect(finalizedCp1.getInput(0).tapScriptSig).toHaveLength(1)

    // --- Case 3: Fail-closed when Long coin sits on a DelegateVtxo script without wallet tapTree metadata ---
    let signCallsOnMismatch = 0
    let submitCallsOnMismatch = 0
    await expect(
      redeemNclLongAtMaturity({
        arkServerUrl: 'http://127.0.0.1:1',
        emulatorUrl: 'http://127.0.0.1:2',
        position: delPos,
        oracleUrls: ['https://oracle-a.test', 'https://oracle-b.test', undefined],
        fetchFn: oracleFetch,
        emulatorPubkeyOverride: EMULATOR_KEY_HEX,
        svcWallet: {
          identity: {
            ...userIdentity,
            sign: async (tx: Transaction, idx?: number[]) => {
              signCallsOnMismatch += 1
              return userIdentity.sign(tx, idx)
            },
          } as never,
          getVtxos: async () => [], // Missing DelegateVtxo metadata -> MUST fail closed!
        },
        arkProvider: {
          getInfo: async () =>
            ({
              signerPubkey: SERVER_KEY_HEX,
              checkpointTapscript: bytesToHex(checkpointTapscript),
              unilateralExitDelay: delegateDelay,
            }) as never,
          finalizeTx: async () => {},
        },
        indexerProvider: {
          getVtxos: async (query) => {
            const scripts = (query as { scripts?: string[] } | undefined)?.scripts
            if (scripts?.[0] === bytesToHex(delSeries.vaultPkScript)) {
              return {
                vtxos: [{ txid: vaultPrev.tx.id, vout: 0, value: 100_000, isSpent: false, isUnrolled: false }],
              } as never
            }
            return {
              vtxos: [
                {
                  txid: longPrev.tx.id,
                  vout: 0,
                  value: 330,
                  isSpent: false,
                  isUnrolled: false,
                  assets: [{ assetId: delSeries.assetIds.longAssetId, amount: 100_000 }],
                },
              ],
            } as never
          },
          getVirtualTxs: async () => ({ txs: [vaultPrev.psbtB64, longPrev.psbtB64] }) as never,
        },
        emulatorProvider: {
          getInfo: async () => ({ signerPubkey: EMULATOR_KEY_HEX }) as never,
          submitTx: async () => {
            submitCallsOnMismatch += 1
            throw new Error('should not submit')
          },
        },
      }),
    ).rejects.toThrow(/Cannot verify Taproot spending script/)
    expect(signCallsOnMismatch).toBe(0)
    expect(submitCallsOnMismatch).toBe(0)

    // --- Case 4: Verified 2-of-3 quorum at/below Strike 1 cleanly returns 0 payout without throwing ---
    const { pos: underwaterPos } = buildSeriesAndPos(settlementCents + BigInt(100_000), delegateScript)
    let submitCallsOnZero = 0
    const zeroRes = await redeemNclLongAtMaturity({
      arkServerUrl: 'http://127.0.0.1:1',
      emulatorUrl: 'http://127.0.0.1:2',
      position: underwaterPos,
      oracleUrls: ['https://oracle-a.test', 'https://oracle-b.test', undefined],
      fetchFn: oracleFetch,
      svcWallet: { identity: userIdentity },
      emulatorProvider: {
        getInfo: async () => ({ signerPubkey: EMULATOR_KEY_HEX }) as never,
        submitTx: async () => {
          submitCallsOnZero += 1
          throw new Error('should not submit')
        },
      },
    })
    expect(zeroRes).toEqual({ txid: '', payoutSats: BigInt(0), settlementCents })
    expect(submitCallsOnZero).toBe(0)

    // --- Case 5: Seed-only recovery discovers Long tokens on DelegateVtxo VTXOs ---
    const discoveredCatalogEntry = {
      series: delSeries,
      deskUrls: ['https://desk.example'],
      bestIndicative: {
        openingLtv: 0.5,
        simpleApr: 0.08,
        advanceCentsPerBtc: BigInt(2_400_000),
        repaymentCentsPerBtc: BigInt(2_500_000),
        capCentsPerBtc: BigInt(8_000_000),
        daysToMaturity: 90,
        bestDeskUrl: 'https://desk.example',
      },
      usdAssetId: PINNED_USD_ASSET_ID,
      usdDecimals: 6,
      spotCents: 5_000_000,
    }
    const scanned = await scanUserNclLongBalances({
      arkServerUrl: 'http://127.0.0.1:1',
      userPkScriptHex: bytesToHex(delegateScript.pkScript),
      catalog: [discoveredCatalogEntry],
      wallet: {
        getVtxos: async () => [
          {
            txid: longPrev.tx.id,
            vout: 0,
            value: 330,
            isSpent: false,
            isUnrolled: false,
            isSwept: false,
            assets: [{ assetId: delSeries.assetIds.longAssetId, amount: 100_000 }],
          } as never,
        ],
      },
      indexerProvider: { getVtxos: async () => ({ vtxos: [] }) as never },
    })
    expect(scanned.get(delSeries.seriesId)).toBe(BigInt(100_000))
    const recovered = buildDiscoveredNclPosition({
      entry: discoveredCatalogEntry,
      longBalanceSats: scanned.get(delSeries.seriesId)!,
      userPkHex: userXOnlyHex,
      userPayoutKeyHex: bytesToHex(delegateScript.tweakedPublicKey),
      nowSec: NOW_SEC,
    })
    expect(recovered.id).toBe(`discovered:${delSeries.seriesId}`)
    expect(recovered.programVersion).toBe(NCL_V1_PROGRAM_VERSION)
    expect(recovered.walletPubkey).toBe(userXOnlyHex)
    expect(recovered.network).toBe('mutinynet')
    expect(recovered.discovered).toBe(true)
    expect(recovered.status).toBe('open')
    expect(recovered.btcNotionalSats).toBe('100000')
  })
})
