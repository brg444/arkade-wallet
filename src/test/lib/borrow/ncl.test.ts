import { schnorr, secp256k1 } from '@noble/curves/secp256k1.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { describe, expect, it } from 'vitest'
import {
  bindAndVerifyNclOpenQuote,
  bindNclOpenIntentClient,
  bindNclSeriesClient,
  NATIVE_SERIES_PROGRAM_VERSION,
  NCL_MIN_EMERGENCY_DELAY_S,
  NCL_V1_PROGRAM_VERSION,
  nclCapCents,
  nclLongPayoff,
  nclRepaymentCents,
  nclShortPayoff,
  NclVerificationError,
  resolvePinnedDiaKeyIndex,
  verifyNclSeriesDescriptor,
  type NclPositionRecord,
  type NclWireOpenQuote,
  type NclWireSeriesDescriptor,
} from '../../../lib/borrow/ncl'
import {
  cancelNclIntentAfterDeadline,
  reconcileLiveNclPosition,
  redeemNclLongAtMaturity,
} from '../../../lib/borrow/live'

// Recorded DIA BTC/USD registry samples, in contract key order.
const samples = [
  {
    price: 52950249541040475209728n,
    time: 1796310958,
    nonce: 1795165907483585562n,
    intentExpiry: 1796314558,
    sig: hexToBytes(
      'ba3cd638cde7b9f311a5e002a8a83919b5be13a86658572bdde23eb095c1568f65387e4f5995e8d589aacd2892a6ad162ebcb39d129ac03a756545908ea2e020',
    ),
  },
  {
    price: 63907720609324293160960n,
    time: 1794696202,
    nonce: 1793790301274550603n,
    intentExpiry: 1794699802,
    sig: hexToBytes(
      'c7036e95adf3073c3cd65e440505f447ff9397685952de165a2871f28fc24b5b2764dfd31c3a6e1cb2d8378175227fa523616c7fe9ca4cd6c752494a5598209e',
    ),
  },
]

describe('NCL V1 fixing verification', () => {
  it('accepts each pinned signer and rejects high-S and tampered samples', () => {
    samples.forEach((sample, i) => {
      const { r, s } = secp256k1.Signature.fromBytes(sample.sig)
      const sig = new secp256k1.Signature(r, secp256k1.Point.Fn.ORDER - s).toBytes()
      expect(resolvePinnedDiaKeyIndex(sample)).toBe(i)
      expect(resolvePinnedDiaKeyIndex({ ...sample, sig })).toBe(-1)
      expect(resolvePinnedDiaKeyIndex({ ...sample, price: sample.price + 1n })).toBe(-1)
    })
  })
})

describe('V1 loan amounts and token payoffs', () => {
  it('keeps truncating repayment and cap for the same fractional cent as the desk', () => {
    expect(nclRepaymentCents(100_099n, 2_500_000n)).toBe(2502n)
    expect(nclCapCents(100_099n, 8_000_000n)).toBe(8007n)
    expect(nclCapCents(100_099n, 0n)).toBeNull()
  })

  it('floors the two payoffs separately at and around the strikes', () => {
    for (const qty of [0n, 1n, 100_003n, 1_000_000_000n]) {
      for (const cap of [0n, 80n]) {
        for (const price of [0n, 24n, 25n, 26n, 79n, 80n, 81n, 1_000_000_000n]) {
          const effective = cap && price > cap ? cap : price
          const numerator = effective > 25n ? effective - 25n : 0n
          expect(nclLongPayoff(qty, 25n, cap, price)).toBe(price ? (qty * numerator) / price : 0n)
          expect(nclShortPayoff(qty, 25n, cap, price)).toBe(price ? (qty * (price - numerator)) / price : qty)
        }
      }
    }
  })
})

describe('V1 vs native program distinction and explicit programVersion checks', () => {
  const keyOf = (n: number) => schnorr.getPublicKey(new Uint8Array(32).fill(n))
  const serverKey = keyOf(1)
  const emulatorKey = secp256k1.getPublicKey(new Uint8Array(32).fill(7), true)
  const oracles: [string, string, string] = [bytesToHex(keyOf(2)), bytesToHex(keyOf(3)), bytesToHex(keyOf(4))]
  const backups: [string, string] = [bytesToHex(keyOf(5)), bytesToHex(keyOf(6))]
  const userPk = keyOf(10)
  const genesisTxid = '11'.repeat(32)
  const nowSec = 1_796_000_000
  const deadline = nowSec + 300

  // Frozen native addresses/scripts for the exact same economic terms and synthetic genesis.
  const NATIVE_FROZEN = {
    vaultAddress:
      'tark1qqdcf32k0vfxgsyet5ldt246q4jaw8scx3sysx0lnstlt6w4m5rc7w3k2tkkcktkxzhk5r2863hqnqttfuuxm7ynmjg8lxryap2znxmqfjwsdc',
    mintAddress:
      'tark1qqdcf32k0vfxgsyet5ldt246q4jaw8scx3sysx0lnstlt6w4m5rc7a8ya0nqp9sduwxm3ap2slvvjmlfg2wqaru39npcv4agg25k3vhq3fuuma',
    vaultPkScript: '51203a3652ed6c597630af6a0d47d46e09816b4f386df893dc907f9864e854299b60',
    mintPkScript: '512074e4ebe600960de38db8f42a87d8c96fe9429c0e8f912cc38657a842a968b2e0',
    openIntentAddress:
      'tark1qqdcf32k0vfxgsyet5ldt246q4jaw8scx3sysx0lnstlt6w4m5rcldyhfzcu3vp9890k4v4xne3sat92xpndx48t0hh7s8dmm24ckqnlmktcwz',
    openIntentPkScript: '5120b49748b1c8b025395f6ab2a69e630eacaa3066d354eb7defe81dbbdaab8b027f',
  }

  const buildV1Fixture = () => {
    const bound = bindNclSeriesClient({
      network: 'regtest',
      strike1: 4_000_001n,
      strike2: 8_000_000n,
      expiry: 1_796_310_900n,
      laneCount: 1,
      active: true,
      genesisTxid,
      placeholderBurnTxid: '22'.repeat(32),
      bindTxids: ['33'.repeat(32)],
      genesisVaultPkScriptHex: `5120${'44'.repeat(32)}`,
      oracles,
      backupPkA: backups[0],
      backupPkB: backups[1],
      emergencyDelay: NCL_MIN_EMERGENCY_DELAY_S,
      serverKey,
      emulatorKey,
    })
    const open = bindNclOpenIntentClient({
      userPk,
      series: bound,
      collateral: 100_000n,
      payoutAmount: 10_000n,
      deadline: BigInt(deadline),
      serverKey,
      emulatorKey,
    })
    const descriptor: NclWireSeriesDescriptor = {
      program_version: NCL_V1_PROGRAM_VERSION,
      series_id: bound.seriesId,
      symbol: bound.symbol,
      network: 'regtest',
      strike1: bound.strike1.toString(),
      strike2: bound.strike2.toString(),
      expiry: Number(bound.expiry),
      lane_count: 1,
      active: true,
      assets: {
        control: bound.assetIds.controlAssetId,
        long: bound.assetIds.longAssetId,
        short: bound.assetIds.shortAssetId,
      },
      addresses: { vault: bound.vaultAddress, mint: bound.mintAddress },
      pk_scripts: { vault: bytesToHex(bound.vaultPkScript), mint: bytesToHex(bound.mintPkScript) },
      oracles,
      emergency: { backup_pk_a: backups[0], backup_pk_b: backups[1], delay_s: Number(NCL_MIN_EMERGENCY_DELAY_S) },
      audit: {
        genesis_txid: genesisTxid,
        placeholder_burn_txid: '22'.repeat(32),
        bind_txids: ['33'.repeat(32)],
        genesis_vault_pk_script: `5120${'44'.repeat(32)}`,
      },
      indicative: null,
    }
    const quote: NclWireOpenQuote = {
      program_version: NCL_V1_PROGRAM_VERSION,
      genesis_txid: genesisTxid,
      quote_id: 'aa'.repeat(32),
      mm_id: 'desk:v1',
      series_id: bound.seriesId,
      preview: false,
      payout_rail: 'btc',
      loan_amount_cents: '500',
      btc_notional_sats: '100000',
      payout_amount: '10000',
      payout_asset_id: null,
      payout_pk_script: bytesToHex(open.payoutPkScript),
      repayment_amount_cents: '4000',
      cap_amount_cents: '8000',
      opening_ltv: 0.1,
      simple_apr: 0.1,
      intent_address: open.intentAddress,
      intent_pk_script: bytesToHex(open.intentPkScript),
      deadline,
      valid_until: deadline,
    }
    return { bound, open, descriptor, quote }
  }

  it('freezes V1 addresses and blocks native scripts, unknown versions, and wrong issuances before signing', () => {
    const { bound, open, descriptor, quote } = buildV1Fixture()

    // V1 frozen regression baseline (matches lending/protocol/ncl-compat.test.ts).
    expect(bound.seriesId).toBe('9fe6954e926524be')
    expect(bound.symbol).toBe('NCL-20261203-K40000.01-C80000')
    expect(bound.vaultAddress).toBe(
      'tark1qqdcf32k0vfxgsyet5ldt246q4jaw8scx3sysx0lnstlt6w4m5rcldarh440am40wk0n7e3ea4ncguf86djc8ff23q6dm5cvnsucdnac684s7n',
    )
    expect(bound.mintAddress).toBe(
      'tark1qqdcf32k0vfxgsyet5ldt246q4jaw8scx3sysx0lnstlt6w4m5rclxn5yt4tmx63gw9jqzrhlxa6g9zzhvck70d3xqtytmxff63kjmutt2qehu',
    )
    expect(bound.vaultAddress).not.toBe(NATIVE_FROZEN.vaultAddress)
    expect(bound.mintAddress).not.toBe(NATIVE_FROZEN.mintAddress)

    const approveV1 = (desc: NclWireSeriesDescriptor, q: NclWireOpenQuote, onSign: () => void) => {
      const verifiedSeries = verifyNclSeriesDescriptor(desc, {
        network: 'regtest',
        serverKeyHex: bytesToHex(serverKey),
        pinnedEmulatorKeyHex: bytesToHex(emulatorKey),
        pinnedOracles: oracles,
        pinnedBackups: backups,
        expectedGenesisTxid: genesisTxid,
        requireExplicitProgramVersion: true,
      })
      const verifiedQuote = bindAndVerifyNclOpenQuote({
        deskUrl: 'https://desk.example',
        wire: q,
        series: verifiedSeries,
        expectedLoanAmountCents: 500n,
        expectedPayoutRail: 'btc',
        expectedPayoutPkScriptHex: bytesToHex(open.payoutPkScript),
        maxCollateralSats: 100_000n,
        walletSpotCents: 5_000_000,
        userPkHex: bytesToHex(userPk),
        serverKeyHex: bytesToHex(serverKey),
        pinnedEmulatorKeyHex: bytesToHex(emulatorKey),
        nowSec,
        requireExplicitProgramVersion: true,
      })
      onSign()
      return { verifiedSeries, verifiedQuote }
    }

    let okSignCalls = 0
    const ok = approveV1(descriptor, quote, () => {
      okSignCalls += 1
    })
    expect(okSignCalls).toBe(1)
    expect(ok.verifiedSeries.programVersion).toBe(NCL_V1_PROGRAM_VERSION)
    expect(ok.verifiedQuote.programVersion).toBe(NCL_V1_PROGRAM_VERSION)

    const cases: { name: string; desc: NclWireSeriesDescriptor; q: NclWireOpenQuote; code: string }[] = [
      {
        name: 'native program_version rejected by V1 verifier',
        desc: { ...descriptor, program_version: NATIVE_SERIES_PROGRAM_VERSION },
        q: quote,
        code: 'program_version_mismatch',
      },
      {
        name: 'unknown program_version rejected',
        desc: { ...descriptor, program_version: 'v99' },
        q: quote,
        code: 'program_version_mismatch',
      },
      {
        name: 'missing explicit program_version rejected when required',
        desc: { ...descriptor, program_version: undefined },
        q: quote,
        code: 'program_version_missing',
      },
      {
        name: 'native vault script masquerading as V1 rejected',
        desc: {
          ...descriptor,
          addresses: { ...descriptor.addresses, vault: NATIVE_FROZEN.vaultAddress },
          pk_scripts: { ...descriptor.pk_scripts, vault: NATIVE_FROZEN.vaultPkScript },
        },
        q: quote,
        code: 'vault_mismatch',
      },
      {
        name: 'native mint script masquerading as V1 rejected',
        desc: {
          ...descriptor,
          addresses: { ...descriptor.addresses, mint: NATIVE_FROZEN.mintAddress },
          pk_scripts: { ...descriptor.pk_scripts, mint: NATIVE_FROZEN.mintPkScript },
        },
        q: quote,
        code: 'mint_mismatch',
      },
      {
        name: 'wrong genesis issuance rejected despite identical series_id and symbol',
        desc: { ...descriptor, audit: { ...descriptor.audit, genesis_txid: '99'.repeat(32) } },
        q: quote,
        code: 'genesis_mismatch',
      },
      {
        name: 'quote with native program_version rejected',
        desc: descriptor,
        q: { ...quote, program_version: NATIVE_SERIES_PROGRAM_VERSION },
        code: 'program_version_mismatch',
      },
      {
        name: 'quote with native open intent script rejected',
        desc: descriptor,
        q: {
          ...quote,
          intent_address: NATIVE_FROZEN.openIntentAddress,
          intent_pk_script: NATIVE_FROZEN.openIntentPkScript,
        },
        code: 'intent_address_mismatch',
      },
    ]

    for (const tc of cases) {
      let signCalls = 0
      try {
        approveV1(tc.desc, tc.q, () => {
          signCalls += 1
        })
        expect.unreachable(`expected ${tc.code} for ${tc.name}`)
      } catch (err) {
        expect(err).toBeInstanceOf(NclVerificationError)
        expect((err as NclVerificationError).code).toBe(tc.code)
      }
      expect(signCalls).toBe(0)
    }
  })

  it('rejects native or unknown programVersion on V1 recovery and maturity redemption before provider calls', async () => {
    const { bound, open } = buildV1Fixture()
    const nativeRecord: NclPositionRecord = {
      id: 'bb'.repeat(32),
      programVersion: NATIVE_SERIES_PROGRAM_VERSION,
      seriesId: bound.seriesId,
      symbol: bound.symbol,
      network: 'regtest',
      walletPubkey: bytesToHex(userPk),
      deskUrl: 'https://desk.example',
      mmId: 'desk:native',
      payoutRail: 'btc',
      strike1Cents: bound.strike1.toString(),
      strike2Cents: bound.strike2.toString(),
      expiry: Number(bound.expiry),
      longAssetId: bound.assetIds.longAssetId,
      shortAssetId: bound.assetIds.shortAssetId,
      controlAssetId: bound.assetIds.controlAssetId,
      vaultAddress: NATIVE_FROZEN.vaultAddress,
      mintAddress: NATIVE_FROZEN.mintAddress,
      genesisTxid,
      placeholderBurnTxid: '22'.repeat(32),
      bindTxids: ['33'.repeat(32)],
      genesisVaultPkScriptHex: `5120${'44'.repeat(32)}`,
      oracles,
      backupPkA: backups[0],
      backupPkB: backups[1],
      emergencyDelay: Number(NCL_MIN_EMERGENCY_DELAY_S),
      loanAmountCents: '500',
      btcNotionalSats: '100000',
      payoutAmount: '10000',
      payoutAssetId: null,
      payoutPkScriptHex: bytesToHex(open.payoutPkScript),
      userPkHex: bytesToHex(userPk),
      userPayoutKeyHex: bytesToHex(open.userPkScript.subarray(2)),
      intentAddress: NATIVE_FROZEN.openIntentAddress,
      intentPkScriptHex: NATIVE_FROZEN.openIntentPkScript,
      deadline,
      exitDelay: 12_800,
      status: 'open',
      createdAt: nowSec,
      updatedAt: nowSec,
    }

    await expect(
      cancelNclIntentAfterDeadline({
        arkServerUrl: 'http://127.0.0.1:1',
        emulatorUrl: 'http://127.0.0.1:2',
        position: nativeRecord,
        target: 'open',
      }),
    ).rejects.toMatchObject({ code: 'program_version_mismatch' })

    await expect(
      redeemNclLongAtMaturity({
        arkServerUrl: 'http://127.0.0.1:1',
        emulatorUrl: 'http://127.0.0.1:2',
        svcWallet: {} as never,
        position: nativeRecord,
        oracleUrls: [undefined, undefined, undefined],
      }),
    ).rejects.toMatchObject({ code: 'program_version_mismatch' })

    await expect(
      reconcileLiveNclPosition({
        position: { ...nativeRecord, status: 'funding_attempted' },
        arkServerUrl: 'http://127.0.0.1:1',
      }),
    ).rejects.toMatchObject({ code: 'program_version_mismatch' })
  })
})
