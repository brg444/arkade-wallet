import { DelegateVtxo, networks, type IWallet } from '@arkade-os/sdk'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  getPredictConfig,
  MAINNET_BACKUP_PUBKEY,
  MAINNET_DESK,
  MAINNET_EXIT,
  MAINNET_FALLBACK_DELAY,
  MAINNET_FINAL_EXIT_DELAY,
  MAINNET_ORACLE_PUBKEY,
  PAIR,
  PREDICT_DEADLINE_SKEW_S,
  PREDICT_LOCK_S,
  PREDICT_READ_FEE,
  PREDICT_VOID_AFTER,
} from '../../../lib/predict/constants'
import { bindPredictContracts, payoutVtxo } from '../../../lib/predict/contracts'
import {
  createDemoPredictEngine,
  createLivePredictEngine,
  PredictFundingUncertain,
  type PredictQuote,
} from '../../../lib/predict/engine'
import { bytesToHex, hexToBytes } from '../../../lib/contracts/bytes'
import type { PredictRfqQuote } from '../../../lib/predict/nostrRfq'
import type { PredictPosition, PredictPositionPhase } from '../../../lib/predict/storage'

const mocks = vi.hoisted(() => ({
  collectRfqReplies: vi.fn(),
  connectPredictClient: vi.fn(),
  registerPredictExecutorDelegations: vi.fn(),
  cancelLivePredictIntent: vi.fn(),
  settleLivePredictVault: vi.fn(),
  refundLivePredictVault: vi.fn(),
}))

vi.mock('../../../lib/predict/nostrRfq', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/predict/nostrRfq')>()
  return {
    ...actual,
    collectRfqReplies: (...args: unknown[]) => mocks.collectRfqReplies(...args),
  }
})

vi.mock('../../../lib/predict/lifecycle', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/predict/lifecycle')>()
  return {
    ...actual,
    connectPredictClient: (...args: unknown[]) => mocks.connectPredictClient(...args),
    cancelLivePredictIntent: (...args: unknown[]) => mocks.cancelLivePredictIntent(...args),
    settleLivePredictVault: (...args: unknown[]) => mocks.settleLivePredictVault(...args),
    refundLivePredictVault: (...args: unknown[]) => mocks.refundLivePredictVault(...args),
  }
})

vi.mock('../../../lib/predict/executor', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/predict/executor')>()
  return {
    ...actual,
    registerPredictExecutorDelegations: (...args: unknown[]) => mocks.registerPredictExecutorDelegations(...args),
  }
})

const SERVER_KEY = secp256k1.getPublicKey(hexToBytes('11'.repeat(32)), true).subarray(1)
const EMULATOR_KEY = secp256k1.getPublicKey(hexToBytes('22'.repeat(32)), true)
const HOLDER_KEY = secp256k1.getPublicKey(hexToBytes('33'.repeat(32)), true).subarray(1)
const HOLDER_ADDRESS = payoutVtxo(HOLDER_KEY, SERVER_KEY, MAINNET_EXIT)
  .address(networks.bitcoin.hrp, SERVER_KEY)
  .encode()
const HOLDER_PUBKEY_HEX = bytesToHex(HOLDER_KEY)

const NOW_SEC = 1_800_000_000
const EXPIRY = NOW_SEC + 900 // 15-minute window
const STRIKE_CENTS = 6_500_000
const STAKE_SATS = 25_000n
const PAYOUT_SATS = 47_500n

function buildValidReply(
  rfqId: string,
  overrides?: {
    from?: string
    from_amount?: string
    to_amount?: string
    valid_until?: number
    solver_pubkey?: string
    profile?: Partial<PredictRfqQuote['profile']>
  },
) {
  const deadline = overrides?.profile?.deadline ?? NOW_SEC + PREDICT_LOCK_S
  const payout = BigInt(overrides?.to_amount ?? PAYOUT_SATS.toString())
  const writerPkHex = overrides?.profile?.writer_pubkey ?? MAINNET_DESK.pubkey
  const oraclePkHex = overrides?.profile?.oracle_pubkey ?? MAINNET_ORACLE_PUBKEY
  const backupPkHex = overrides?.profile?.backup_pubkey ?? MAINNET_BACKUP_PUBKEY
  const exit = BigInt(overrides?.profile?.exit ?? Number(MAINNET_EXIT))
  const voidAfter = BigInt(overrides?.profile?.void_after ?? Number(PREDICT_VOID_AFTER))
  const fallbackDelay = BigInt(overrides?.profile?.fallback_delay ?? Number(MAINNET_FALLBACK_DELAY))
  const finalExitDelay = BigInt(overrides?.profile?.final_exit_delay ?? Number(MAINNET_FINAL_EXIT_DELAY))

  const bound = bindPredictContracts({
    kind: 2,
    strike: BigInt(STRIKE_CENTS),
    collateral: payout,
    stake: STAKE_SATS,
    expiry: BigInt(EXPIRY),
    deadline: BigInt(deadline),
    exit,
    writerPk: hexToBytes(writerPkHex),
    holderPk: HOLDER_KEY,
    oraclePk: hexToBytes(oraclePkHex),
    backupPk: hexToBytes(backupPkHex),
    voidAfter,
    fallbackDelay,
    finalExitDelay,
    readFee: PREDICT_READ_FEE,
    serverKey: SERVER_KEY,
    emulatorKey: EMULATOR_KEY,
    hrp: networks.bitcoin.hrp,
  })

  const message: PredictRfqQuote = {
    v: 1,
    type: 'rfq_quote',
    rfq_id: rfqId,
    pair: PAIR,
    from_amount: overrides?.from_amount ?? STAKE_SATS.toString(),
    to_amount: overrides?.to_amount ?? PAYOUT_SATS.toString(),
    valid_until: overrides?.valid_until ?? NOW_SEC + 25,
    solver_pubkey: overrides?.solver_pubkey ?? MAINNET_DESK.pubkey,
    profile: {
      deadline,
      exit: Number(exit),
      writer_pubkey: writerPkHex,
      writer_pk_script: bytesToHex(bound.writerPkScript),
      backup_pubkey: backupPkHex,
      void_after: Number(voidAfter),
      fallback_delay: Number(fallbackDelay),
      final_exit_delay: Number(finalExitDelay),
      oracle_pubkey: oraclePkHex,
      intent_address: bound.intentAddress,
      vault_address: bound.vaultAddress,
      ...overrides?.profile,
    },
  }

  return { from: overrides?.from ?? MAINNET_DESK.pubkey, message }
}

describe('createLivePredictEngine security & fail-closed validation (#5, #6, #7, #8, #10)', () => {
  const config = getPredictConfig('bitcoin')

  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW_SEC * 1000)
    mocks.connectPredictClient.mockResolvedValue({
      client: { serverKey: SERVER_KEY, emulatorKey: EMULATOR_KEY },
    })
    mocks.registerPredictExecutorDelegations.mockResolvedValue({ cancel: true, reboard: true })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('accepts a valid quote and rejects every negative condition in requestQuote', async () => {
    const engine = createLivePredictEngine(config, undefined)
    const baseInput = {
      kind: 2 as const,
      lineCents: STRIKE_CENTS,
      stakeSats: STAKE_SATS,
      expiry: EXPIRY,
      holderAddress: HOLDER_ADDRESS,
      holderPubkey: HOLDER_PUBKEY_HEX,
      spotCents: STRIKE_CENTS,
      referenceSpotCents: STRIKE_CENTS,
      vol: 0.55,
    }

    // Positive control: valid quote passes and higher payout sorts first
    mocks.collectRfqReplies.mockImplementationOnce(async ({ payload }: { payload: { rfq_id: string } }) => [
      buildValidReply(payload.rfq_id, { to_amount: '46000' }),
      buildValidReply(payload.rfq_id, { to_amount: '48000' }),
    ])
    const ok = await engine.requestQuote(baseInput)
    expect(ok.quotes).toHaveLength(2)
    expect(ok.quotes[0]!.payoutSats).toBe(48_000n)
    expect(ok.quotes[1]!.payoutSats).toBe(46_000n)

    // Skewed strike vs independent referenceSpotCents (> 15 bps) refuses before querying relays (#7)
    const skewed = await engine.requestQuote({ ...baseInput, lineCents: STRIKE_CENTS + 15_000 })
    expect(skewed).toEqual({ quotes: [], note: 'price_skew' })

    const rejectCases: [string, (rfqId: string) => unknown][] = [
      ['unknown desk pubkey', (id) => buildValidReply(id, { from: '99'.repeat(32) })],
      [
        'rfq_refusal',
        (id) => ({ from: MAINNET_DESK.pubkey, message: { v: 1, type: 'rfq_refusal', rfq_id: id, reason: 'paused' } }),
      ],
      ['from_amount mismatch', (id) => buildValidReply(id, { from_amount: '25001' })],
      ['solver_pubkey mismatch', (id) => buildValidReply(id, { solver_pubkey: '99'.repeat(32) })],
      ['expired valid_until', (id) => buildValidReply(id, { valid_until: NOW_SEC })],
      [
        'deadline below min (now + 14)',
        (id) => buildValidReply(id, { valid_until: NOW_SEC + 10, profile: { deadline: NOW_SEC + 14 } }),
      ],
      [
        'unbounded fill deadline = expiry - 30 (#6)',
        (id) => buildValidReply(id, { profile: { deadline: EXPIRY - 30 } }),
      ],
      [
        'fill deadline exceeds PREDICT_LOCK_S + skew (#6)',
        (id) => buildValidReply(id, { profile: { deadline: NOW_SEC + PREDICT_LOCK_S + PREDICT_DEADLINE_SKEW_S + 1 } }),
      ],
      [
        'valid_until exceeds deadline (#6)',
        (id) => buildValidReply(id, { valid_until: NOW_SEC + 31, profile: { deadline: NOW_SEC + 30 } }),
      ],
      ['exit mismatch', (id) => buildValidReply(id, { profile: { exit: 2048 } })],
      ['void_after mismatch', (id) => buildValidReply(id, { profile: { void_after: 3600 } })],
      [
        'fallback_delay mismatch',
        (id) => buildValidReply(id, { profile: { fallback_delay: Number(MAINNET_FALLBACK_DELAY) + 1024 } }),
      ],
      [
        'final_exit_delay mismatch',
        (id) => buildValidReply(id, { profile: { final_exit_delay: Number(MAINNET_FINAL_EXIT_DELAY) + 1024 } }),
      ],
      [
        'wrong oracle_pubkey',
        (id) =>
          buildValidReply(id, {
            profile: {
              oracle_pubkey: bytesToHex(secp256k1.getPublicKey(hexToBytes('77'.repeat(32)), true).subarray(1)),
            },
          }),
      ],
      [
        'wrong backup_pubkey',
        (id) =>
          buildValidReply(id, {
            profile: {
              backup_pubkey: bytesToHex(secp256k1.getPublicKey(hexToBytes('88'.repeat(32)), true).subarray(1)),
            },
          }),
      ],
      ['payout <= stake', (id) => buildValidReply(id, { to_amount: '25000' })],
      ['payout above qMax', (id) => buildValidReply(id, { to_amount: '999999999' })],
      ['severely underpriced payout vs fair multiplier (#7)', (id) => buildValidReply(id, { to_amount: '28000' })],
      ['tampered intent_address', (id) => buildValidReply(id, { profile: { intent_address: 'ark1evil' } })],
      ['tampered vault_address', (id) => buildValidReply(id, { profile: { vault_address: 'ark1evilvault' } })],
      [
        'tampered writer_pk_script',
        (id) => buildValidReply(id, { profile: { writer_pk_script: `5120${'ff'.repeat(32)}` } }),
      ],
    ]

    for (const [label, build] of rejectCases) {
      mocks.collectRfqReplies.mockImplementation(async ({ payload }: { payload: { rfq_id: string } }) => [
        build(payload.rfq_id),
      ])
      const res = await engine.requestQuote(baseInput)
      expect(res.quotes, label).toHaveLength(0)
    }
  })

  it('persists open position and registers cancel delegation BEFORE sending funds, and throws PredictFundingUncertain on ambiguous send error (#6, #8)', async () => {
    const events: string[] = []
    const send = vi.fn(async () => {
      events.push('send')
      throw new TypeError('Failed to fetch')
    })
    mocks.registerPredictExecutorDelegations.mockImplementation(async () => {
      events.push('delegate')
      return { cancel: true, reboard: true }
    })

    const wallet = { getSpendableVtxos: vi.fn(async () => []), send } as unknown as IWallet
    const engine = createLivePredictEngine(config, wallet)
    const reply = buildValidReply('cc'.repeat(32)).message
    const quote: PredictQuote = {
      rfqId: reply.rfq_id,
      deskName: 'COINFLIP',
      deskPkHex: reply.profile.writer_pubkey,
      backupPkHex: reply.profile.backup_pubkey,
      kind: 2,
      lineCents: STRIKE_CENTS,
      stakeSats: STAKE_SATS,
      payoutSats: PAYOUT_SATS,
      multiplier: 1.9,
      validUntil: reply.valid_until,
      deadline: reply.profile.deadline,
      expiry: EXPIRY,
      exit: reply.profile.exit,
      voidAfter: reply.profile.void_after,
      fallbackDelay: reply.profile.fallback_delay,
      finalExitDelay: reply.profile.final_exit_delay,
      oraclePkHex: reply.profile.oracle_pubkey,
      intentAddress: reply.profile.intent_address,
      vaultAddress: reply.profile.vault_address,
    }

    // Re-check rejects excessive deadline or expired quote right before funding (#6)
    await expect(
      engine.fundQuote({ ...quote, deadline: EXPIRY - 30 }, HOLDER_ADDRESS, HOLDER_PUBKEY_HEX),
    ).rejects.toThrow(/deadline/i)
    await expect(
      engine.fundQuote({ ...quote, validUntil: NOW_SEC - 1 }, HOLDER_ADDRESS, HOLDER_PUBKEY_HEX),
    ).rejects.toThrow(/expired/i)
    expect(send).not.toHaveBeenCalled()

    let persistedBeforeSend: PredictPosition | undefined
    const err = await engine
      .fundQuote(quote, HOLDER_ADDRESS, HOLDER_PUBKEY_HEX, {
        onBeforeSend: (openPos) => {
          events.push('persist')
          persistedBeforeSend = openPos
        },
      })
      .catch((caught) => caught)

    expect(events).toEqual(['persist', 'delegate', 'send'])
    expect(persistedBeforeSend?.phase).toBe('open')
    expect(persistedBeforeSend?.intentAddress).toBe(quote.intentAddress)
    expect(err).toBeInstanceOf(PredictFundingUncertain)
    expect((err as PredictFundingUncertain).position.id).toBe(quote.rfqId)
  })

  it('attempts settlement before voiding in refundVoidPosition and voids only on unfixed (#5)', async () => {
    const engine = createLivePredictEngine(config, undefined)
    const pos = { id: 'pos-1', expiry: NOW_SEC - 90_000 } as PredictPosition

    mocks.settleLivePredictVault.mockResolvedValueOnce({
      result: 'settled',
      txid: 'settle-tx-1',
      payoutSats: 47_500n,
      settleCents: 6_600_000n,
    })
    const settled = await engine.refundVoidPosition(pos)
    expect(settled.result).toBe('settled')
    expect(mocks.refundLivePredictVault).not.toHaveBeenCalled()

    mocks.settleLivePredictVault.mockResolvedValueOnce({ result: 'unfixed' })
    mocks.refundLivePredictVault.mockResolvedValueOnce({ result: 'refunded', txid: 'void-tx-1' })
    const refunded = await engine.refundVoidPosition(pos)
    expect(refunded).toEqual({ result: 'refunded', txid: 'void-tx-1' })
    expect(mocks.refundLivePredictVault).toHaveBeenCalledTimes(1)
  })

  it('refuses cancelPosition on any non-expired phase in both live and demo engines', async () => {
    const live = createLivePredictEngine(config, undefined)
    const demo = createDemoPredictEngine(config)
    const nonExpiredPhases: PredictPositionPhase[] = ['open', 'funded', 'filled', 'refunded', 'settled']

    for (const phase of nonExpiredPhases) {
      const pos = { id: `pos-${phase}`, phase, refundable: true } as PredictPosition
      await expect(live.cancelPosition(pos), `live:${phase}`).rejects.toThrow(/only expired/i)
      await expect(demo.cancelPosition(pos), `demo:${phase}`).rejects.toThrow(/only expired/i)
    }
    expect(mocks.cancelLivePredictIntent).not.toHaveBeenCalled()

    const expiredPos = { id: 'pos-expired', phase: 'expired', refundable: true } as PredictPosition
    mocks.cancelLivePredictIntent.mockResolvedValueOnce({ txid: 'cancel-live-tx' })
    await expect(live.cancelPosition(expiredPos)).resolves.toEqual({ txid: 'cancel-live-tx' })
    expect(mocks.cancelLivePredictIntent).toHaveBeenCalledTimes(1)
    await expect(demo.cancelPosition(expiredPos)).resolves.toEqual({ txid: 'cnclexpired' })
  })

  it('quotes, verifies, and registers executor delegations for DelegateVtxo wallets while failing closed on spoofed keys', async () => {
    const delegateKey = secp256k1.getPublicKey(hexToBytes('dd'.repeat(32)), true).subarray(1)
    const delegateScript = new DelegateVtxo.Script({
      pubKey: HOLDER_KEY,
      serverPubKey: SERVER_KEY,
      delegatePubKey: delegateKey,
      csvTimelock: { type: 'seconds', value: MAINNET_EXIT },
    })
    const delegateAddr = delegateScript.address(networks.bitcoin.hrp, SERVER_KEY).encode()
    const delegatePkScriptHex = bytesToHex(delegateScript.pkScript)

    const send = vi.fn(async () => 'tx-delegate-funded')
    const wallet = { getSpendableVtxos: vi.fn(async () => []), send } as unknown as IWallet
    const engine = createLivePredictEngine(config, wallet)

    const deadline = NOW_SEC + PREDICT_LOCK_S
    const expectedBound = bindPredictContracts({
      kind: 2,
      strike: BigInt(STRIKE_CENTS),
      collateral: PAYOUT_SATS,
      stake: STAKE_SATS,
      expiry: BigInt(EXPIRY),
      deadline: BigInt(deadline),
      exit: MAINNET_EXIT,
      writerPk: hexToBytes(MAINNET_DESK.pubkey),
      holderPk: HOLDER_KEY,
      holderPayoutKey: delegateScript.tweakedPublicKey,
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

    let sentProfile: Record<string, unknown> | undefined
    mocks.collectRfqReplies.mockImplementationOnce(
      async ({ payload }: { payload: { rfq_id: string; profile: Record<string, unknown> } }) => {
        sentProfile = payload.profile
        return [
          buildValidReply(payload.rfq_id, {
            profile: {
              deadline,
              intent_address: expectedBound.intentAddress,
              vault_address: expectedBound.vaultAddress,
              writer_pk_script: bytesToHex(expectedBound.writerPkScript),
            },
          }),
        ]
      },
    )

    const quoted = await engine.requestQuote({
      kind: 2,
      lineCents: STRIKE_CENTS,
      stakeSats: STAKE_SATS,
      expiry: EXPIRY,
      holderAddress: delegateAddr,
      holderPubkey: HOLDER_PUBKEY_HEX,
      spotCents: STRIKE_CENTS,
      referenceSpotCents: STRIKE_CENTS,
      vol: 0.55,
    })
    expect(sentProfile?.holder_pubkey).toBe(HOLDER_PUBKEY_HEX)
    expect(sentProfile?.holder_pk_script).toBe(delegatePkScriptHex)
    expect(quoted.quotes).toHaveLength(1)
    expect(quoted.quotes[0]!.intentAddress).toBe(expectedBound.intentAddress)
    expect(quoted.quotes[0]!.vaultAddress).toBe(expectedBound.vaultAddress)

    const funded = await engine.fundQuote(quoted.quotes[0]!, delegateAddr, HOLDER_PUBKEY_HEX)
    expect(funded.phase).toBe('funded')
    expect(funded.fundingTxid).toBe('tx-delegate-funded')
    expect(mocks.registerPredictExecutorDelegations).toHaveBeenCalledTimes(1)
    const regArg = mocks.registerPredictExecutorDelegations.mock.calls[0]?.[0] as {
      bound: { holderPkScript: Uint8Array; intentAddress: string; vaultAddress: string }
    }
    expect(bytesToHex(regArg.bound.holderPkScript)).toBe(delegatePkScriptHex)
    expect(regArg.bound.intentAddress).toBe(expectedBound.intentAddress)
    expect(regArg.bound.vaultAddress).toBe(expectedBound.vaultAddress)

    // Still fails closed if someone passes the tweaked key or server key as holderPubkey
    await expect(
      engine.requestQuote({
        kind: 2,
        lineCents: STRIKE_CENTS,
        stakeSats: STAKE_SATS,
        expiry: EXPIRY,
        holderAddress: delegateAddr,
        holderPubkey: bytesToHex(delegateScript.tweakedPublicKey),
        spotCents: STRIKE_CENTS,
        referenceSpotCents: STRIKE_CENTS,
        vol: 0.55,
      }),
    ).rejects.toThrow(/signer key/i)
  })
})
