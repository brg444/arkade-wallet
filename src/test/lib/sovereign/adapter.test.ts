import { DelegateVtxo, type IWallet } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  QUOTE_SEND_MARGIN_S,
  SovereignFundingUncertain,
  baselineDefaultAddress,
  createWalletSovereignService,
  resolveSovereignAddress,
  settleDueSovereignPositions,
  verifiedSignerKey,
  type FirmQuote,
  type SovereignClient,
} from '../../../lib/sovereign/adapter'
import { getSovereignConfig } from '../../../lib/sovereign/config'
import {
  readSovereignPositions,
  writeSovereignPositions,
  type WalletSovereignPosition,
} from '../../../lib/sovereign/storage'

// Valid BIP-340 secp256k1 x-only public keys (1*G .. 7*G); dcc33c8 enforces on-curve validation in parseXOnlyPubkey.
const SIGNER_PK = '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'
const SERVER_PK = 'c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5'
const DELEGATE_PK = 'f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9'
const EMULATOR_PK = 'e493dbf1c10d80f3581e4904930b1404cc6c13900ee0758474fa94abe8c4cd13'
const ORACLE_PK = '2f8bde4d1a07209355b4a7250a5c5128e88b84bddc619ab7cba8d569b240efe4'
const BACKUP_PK = 'fff97bd5755eeea420453a14355235d382f6472f8568a18b2f057a1460297556'
const DESK_PK = '5cbdf0646e5db4eaa398f365f2ea7a0e3d419b7e0330e39ce92bddedcac4f9bc'
const OFF_CURVE_PK = '1111111111111111111111111111111111111111111111111111111111111111'

function makeDelegateAddress(hrp: string, exit: bigint): string {
  const script = new DelegateVtxo.Script({
    pubKey: hex.decode(SIGNER_PK),
    serverPubKey: hex.decode(SERVER_PK),
    delegatePubKey: hex.decode(DELEGATE_PK),
    csvTimelock: { value: exit, type: 'seconds' },
  })
  return script.address(hrp, hex.decode(SERVER_PK)).encode()
}

function makeMockClient(overrides: Partial<SovereignClient> = {}): SovereignClient {
  return {
    config: getSovereignConfig('bitcoin').resolved,
    rfqReady: () => true,
    parseAddress: (a) => a,
    sessionKeys: vi.fn(async () => ({
      serverKey: hex.decode(SERVER_PK),
      emulatorKey: hex.decode(EMULATOR_PK),
    })),
    userBinding: vi.fn(),
    addressBalance: vi.fn(async () => 0n),
    requestQuotes: vi.fn(async () => ({ quotes: [], refusalCodes: [], note: '' })),
    watchMyPositions: vi.fn(() => ({ close: vi.fn() })),
    readPosition: vi.fn(),
    readVault: vi.fn(),
    readSettlement: vi.fn(),
    watchRows: vi.fn(async () => undefined),
    refreshRows: vi.fn(async () => undefined),
    registerIntent: vi.fn(async () => '5120'),
    registerExecutorDelegations: vi.fn(async () => ({ cancel: true, reboard: true })),
    cancelIntent: vi.fn(async () => 'cancel-tx-1'),
    settleVault: vi.fn(async () => ({ result: 'unfixed' as const })),
    refundVault: vi.fn(async () => ({
      result: 'refunded' as const,
      txid: 'void-refund-tx',
      holder: 100_000n,
      writer: 900_000n,
    })),
    reboardVault: vi.fn(async () => ({ result: 'missing' as const })),
    dispose: vi.fn(),
    ...overrides,
  }
}

function makeQuote(userAddress: string, userPkScript: string, exit: number, nowSec: number): FirmQuote {
  return {
    rfqId: 'rfq-test-1',
    desk: 'MainDesk',
    deskPubkey: DESK_PK,
    validUntil: nowSec + 60,
    side: 0,
    kind: 0,
    strike: '10000000',
    limit: '0',
    collateral: '1000000',
    premium: '25000',
    expiry: nowSec + 30 * 86_400,
    deadline: nowSec + 300,
    exit,
    voidAfter: 86_400,
    fallbackDelay: 605_184,
    finalExitDelay: 691_200,
    writerPubkey: SIGNER_PK,
    writerPkScript: userPkScript,
    holderPubkey: DESK_PK,
    holderPkScript: `5120${DESK_PK}`,
    oraclePubkey: ORACLE_PK,
    backupPubkey: BACKUP_PK,
    intentAddress: 'ark1intentaddr',
    vaultAddress: 'ark1vaultaddr',
    userAddress,
    userPubkey: SIGNER_PK,
    userPkScript,
    sendSats: '1000000',
  }
}

describe('sovereign wallet adapter', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.useRealTimers()
  })

  it('binds canonical baseline DefaultVtxo even when svcWallet.getAddress() returns a DelegateVtxo address (mainnet default)', async () => {
    const baseCfg = getSovereignConfig('bitcoin')
    const cfg = { ...baseCfg, rfqReady: true }
    const delegateAddr = makeDelegateAddress(cfg.profile.hrp, cfg.profile.exit)

    // Sanity check: passing the delegate address directly MUST fail verifiedSignerKey!
    expect(verifiedSignerKey(delegateAddr, SIGNER_PK, hex.decode(SERVER_PK), cfg.profile.exit)).toBeUndefined()
    // Off-curve x-only keys fail closed via parseXOnlyPubkey (sovereign-client >= 0.1.1).
    const offCurveAddr = baselineDefaultAddress(OFF_CURVE_PK, hex.decode(SERVER_PK), cfg.profile).address
    expect(verifiedSignerKey(offCurveAddr, OFF_CURVE_PK, hex.decode(SERVER_PK), cfg.profile.exit)).toBeUndefined()

    const svcWallet = {
      getAddress: vi.fn(async () => delegateAddr),
    } as unknown as IWallet

    const resolved = await resolveSovereignAddress(svcWallet, SIGNER_PK, hex.decode(SERVER_PK), cfg.profile)
    const expected = baselineDefaultAddress(SIGNER_PK, hex.decode(SERVER_PK), cfg.profile)

    expect(resolved.address).toBe(expected.address)
    expect(resolved.address).not.toBe(delegateAddr)
    expect(resolved.displayedAddress).toBe(delegateAddr)
    expect(resolved.displayedPkScript).not.toBe(resolved.pkScript)
    expect(verifiedSignerKey(resolved.address, SIGNER_PK, hex.decode(SERVER_PK), cfg.profile.exit)).toBeDefined()

    // Requesting a quote using the resolved baseline address succeeds cleanly.
    const mockClient = makeMockClient()
    const service = createWalletSovereignService(cfg, svcWallet, mockClient)
    await service.requestQuotes(
      {
        side: 0,
        kind: 0,
        strike: 10_000_000,
        limit: 0,
        floor: 0,
        collateral: 1_000_000n,
        notional: 1_000_000n,
        expiry: 1_800_000_000,
      },
      resolved.address,
      resolved.signerPubkey,
    )
    expect(mockClient.requestQuotes).toHaveBeenCalledWith(
      expect.objectContaining({
        userAddress: expected.address,
        userPubkey: SIGNER_PK,
      }),
    )
  })

  it('produces identical canonical baseline address across rotating HD receive addresses and fails closed on server mismatch', async () => {
    const cfg = getSovereignConfig('mutinynet')
    const addrA = makeDelegateAddress(cfg.profile.hrp, cfg.profile.exit)
    const addrB = baselineDefaultAddress('88'.repeat(32), hex.decode(SERVER_PK), cfg.profile).address

    const resA = await resolveSovereignAddress(
      { getAddress: async () => addrA } as unknown as IWallet,
      SIGNER_PK,
      hex.decode(SERVER_PK),
      cfg.profile,
    )
    const resB = await resolveSovereignAddress(
      { getAddress: async () => addrB } as unknown as IWallet,
      SIGNER_PK,
      hex.decode(SERVER_PK),
      cfg.profile,
    )
    expect(resA.address).toBe(resB.address)

    // Different Arkade server pubkey fails closed.
    const wrongServerAddr = baselineDefaultAddress(SIGNER_PK, hex.decode('99'.repeat(32)), cfg.profile).address
    await expect(
      resolveSovereignAddress(
        { getAddress: async () => wrongServerAddr } as unknown as IWallet,
        SIGNER_PK,
        hex.decode(SERVER_PK),
        cfg.profile,
      ),
    ).rejects.toThrow(/different Arkade server/i)
  })

  it('enforces the 10-second validUntil margin, sets sendAttemptedAt before broadcast, and distinguishes uncertain vs pre-submit errors', async () => {
    const cfg = { ...getSovereignConfig('bitcoin'), rfqReady: true }
    const baseline = baselineDefaultAddress(SIGNER_PK, hex.decode(SERVER_PK), cfg.profile)
    const nowSec = 1_700_000_000
    const quote = makeQuote(baseline.address, baseline.pkScript, Number(cfg.profile.exit), nowSec)
    const mockClient = makeMockClient()

    const sendMock = vi.fn(async () => {
      throw new Error('network timeout after submit')
    })
    const svcWallet = {
      getAddress: vi.fn(async () => baseline.address),
      send: sendMock,
    } as unknown as IWallet

    const service = createWalletSovereignService(cfg, svcWallet, mockClient)

    // Rejects when < 10s left on validUntil.
    await expect(
      service.fundQuote({ ...quote, validUntil: nowSec + QUOTE_SEND_MARGIN_S - 1 }, 9_000_000, 1_000_000n, {
        nowSec,
      }),
    ).rejects.toThrow(/about to expire/i)

    // Ambiguous send failure persists sendAttemptedAt and throws SovereignFundingUncertain.
    const persisted: WalletSovereignPosition[] = []
    const onPreSubmitFailed = vi.fn()
    await expect(
      service.fundQuote(quote, 9_000_000, 1_000_000n, {
        nowSec,
        onBeforeSend: (p) => persisted.push(p),
        onPreSubmitFailed,
      }),
    ).rejects.toBeInstanceOf(SovereignFundingUncertain)
    expect(persisted[0]?.sendAttemptedAt).toBe(nowSec)
    expect(onPreSubmitFailed).not.toHaveBeenCalled()

    // Definite pre-submit error triggers onPreSubmitFailed and rethrows raw error.
    sendMock.mockRejectedValueOnce(new Error('Insufficient funds'))
    await expect(
      service.fundQuote(quote, 9_000_000, 1_000_000n, {
        nowSec,
        onPreSubmitFailed,
      }),
    ).rejects.toThrow(/Insufficient funds/i)
    expect(onPreSubmitFailed).toHaveBeenCalledTimes(1)
  })

  it('retries executord delegations with exponential backoff and throttles auto-reboard on refresh', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_700_000_000_000)

    const base = getSovereignConfig('bitcoin')
    const cfg = { ...base, resolved: { ...base.resolved, executorUrl: 'https://executor.arkade.sh' } }
    const baseline = baselineDefaultAddress(SIGNER_PK, hex.decode(SERVER_PK), cfg.profile)
    const nowSec = 1_700_000_000

    const mockClient = makeMockClient({
      readPosition: vi.fn(async () => ({
        phase: 'filled' as const,
        refundable: false,
        fundingTxid: 'fund-tx',
        closeTxid: 'fill-tx',
        fillTxid: 'fill-tx',
        refundTxid: '',
        vaultTxid: 'fill-tx',
        vault: 'live' as const,
        unrolled: true,
        settleTxid: '',
        received: '',
        fixCents: '',
      })),
      registerExecutorDelegations: vi
        .fn()
        .mockResolvedValueOnce({ cancel: true, reboard: false })
        .mockResolvedValueOnce({ cancel: true, reboard: true }),
    })

    const service = createWalletSovereignService(cfg, undefined, mockClient)
    const pos: WalletSovereignPosition = {
      ...makeQuote(baseline.address, baseline.pkScript, Number(cfg.profile.exit), nowSec),
      network: 'bitcoin',
      status: 'deposited',
      refundable: false,
      createdAt: nowSec,
      spotCents: '9000000',
      fundingTxid: 'fund-tx',
      fillTxid: '',
      refundTxid: '',
      vaultTxid: '',
      settleTxid: '',
      walletTxid: 'fund-tx',
      received: '',
      fixCents: '',
      unrolled: false,
      delegations: { cancel: false, reboard: false },
      uri: '',
      notional: '1000000',
    }

    const r1 = await service.refreshPosition(pos, { nowSec })
    expect(r1.position.status).toBe('active')
    expect(r1.position.delegations).toEqual({ cancel: true, reboard: false })
    expect(mockClient.registerExecutorDelegations).toHaveBeenCalledTimes(1)
    expect(mockClient.reboardVault).toHaveBeenCalledTimes(1)

    // 15 seconds later: still inside 60s backoff / cooldown -> neither delegation nor reboard fires again!
    vi.advanceTimersByTime(15_000)
    await service.refreshPosition(r1.position, { nowSec: nowSec + 15 })
    expect(mockClient.registerExecutorDelegations).toHaveBeenCalledTimes(1)
    expect(mockClient.reboardVault).toHaveBeenCalledTimes(1)

    // After 60 seconds total: backoff & cooldown elapsed -> both retry, delegation completes!
    vi.advanceTimersByTime(45_000)
    const r2 = await service.refreshPosition(r1.position, { nowSec: nowSec + 60 })
    expect(r2.position.delegations).toEqual({ cancel: true, reboard: true })
    expect(mockClient.registerExecutorDelegations).toHaveBeenCalledTimes(2)
    expect(mockClient.reboardVault).toHaveBeenCalledTimes(2)

    // Once both delegations are true, no further executord calls occur even after backoff.
    vi.advanceTimersByTime(120_000)
    await service.refreshPosition(r2.position, { nowSec: nowSec + 180 })
    expect(mockClient.registerExecutorDelegations).toHaveBeenCalledTimes(2)
  })

  it('rejects settlement when position oracle key disagrees with configured network oracle pin', async () => {
    const base = getSovereignConfig('mutinynet')
    const cfg = { ...base, resolved: { ...base.resolved, oraclePubkey: 'aa'.repeat(32) } }
    const baseline = baselineDefaultAddress(SIGNER_PK, hex.decode(SERVER_PK), cfg.profile)
    const nowSec = 1_700_200_000
    const mockClient = makeMockClient()
    const service = createWalletSovereignService(cfg, undefined, mockClient)

    const pos: WalletSovereignPosition = {
      ...makeQuote(baseline.address, baseline.pkScript, Number(cfg.profile.exit), nowSec - 200_000),
      network: 'mutinynet',
      oraclePubkey: ORACLE_PK, // differs from configured 'aa'... pin!
      status: 'fixing',
      refundable: false,
      createdAt: nowSec - 200_000,
      spotCents: '9000000',
      fundingTxid: 'fund-tx',
      fillTxid: 'fill-tx',
      refundTxid: '',
      vaultTxid: 'fill-tx',
      settleTxid: '',
      walletTxid: 'fund-tx',
      received: '',
      fixCents: '',
      unrolled: false,
      uri: '',
      notional: '1000000',
    }

    const res = await service.settlePosition(pos, nowSec)
    expect(res.outcome.result).toBe('mismatch')
    expect(mockClient.settleVault).not.toHaveBeenCalled()
  })

  it('preserves concurrent writes from Options screen during settleDueSovereignPositions (no stale-read race)', async () => {
    const cfg = getSovereignConfig('mutinynet')
    const baseline = baselineDefaultAddress(SIGNER_PK, hex.decode(SERVER_PK), cfg.profile)
    const nowSec = 1_700_200_000
    const duePos: WalletSovereignPosition = {
      ...makeQuote(baseline.address, baseline.pkScript, Number(cfg.profile.exit), nowSec - 200_000),
      network: 'mutinynet',
      rfqId: 'due-vault-1',
      vaultAddress: 'tark1duevault',
      expiry: nowSec - 120,
      status: 'active',
      refundable: false,
      createdAt: nowSec - 200_000,
      spotCents: '9000000',
      fundingTxid: 'fund-1',
      fillTxid: 'fill-1',
      refundTxid: '',
      vaultTxid: 'fill-1',
      settleTxid: '',
      walletTxid: 'fund-1',
      received: '',
      fixCents: '',
      unrolled: false,
      uri: '',
      notional: '1000000',
    }
    const concurrentPos: WalletSovereignPosition = {
      ...duePos,
      rfqId: 'concurrent-new-pos',
      vaultAddress: 'tark1newvault',
      status: 'sending',
      createdAt: nowSec,
    }

    writeSovereignPositions('mutinynet', SIGNER_PK, [duePos])

    const mockClient = makeMockClient({
      settleVault: vi.fn(async () => {
        // Simulate user creating a brand-new position in the Options screen while sweep awaits settlement!
        writeSovereignPositions('mutinynet', SIGNER_PK, [duePos, concurrentPos])
        return {
          result: 'settled' as const,
          txid: 'settle-tx-due',
          price: 9_500_000n,
          writer: 1_000_000n,
          holder: 0n,
        }
      }),
    })

    const count = await settleDueSovereignPositions(
      cfg,
      { getAddress: async () => baseline.address } as unknown as IWallet,
      SIGNER_PK,
      [duePos],
      nowSec,
      mockClient,
    )
    expect(count).toBe(1)

    const saved = readSovereignPositions('mutinynet', SIGNER_PK)
    expect(saved.map((p) => p.rfqId).sort()).toEqual(['concurrent-new-pos', 'due-vault-1'])
    expect(saved.find((p) => p.rfqId === 'due-vault-1')?.status).toBe('settled')
    expect(mockClient.dispose).toHaveBeenCalledTimes(1)
  })

  it('strictly blocks void-refund on oracle unavailable (425/502/400) or signature/network mismatch, falling through ONLY on 404 unfixed', async () => {
    const cfg = getSovereignConfig('mutinynet')
    const baseline = baselineDefaultAddress(SIGNER_PK, hex.decode(SERVER_PK), cfg.profile)
    const nowSec = 1_700_200_000
    const pos: WalletSovereignPosition = {
      ...makeQuote(baseline.address, baseline.pkScript, Number(cfg.profile.exit), nowSec - 200_000),
      network: 'mutinynet',
      side: 1,
      kind: 1,
      expiry: nowSec - 100_000,
      status: 'fixing',
      refundable: false,
      createdAt: nowSec - 200_000,
      spotCents: '9000000',
      fundingTxid: 'fund-tx',
      fillTxid: 'fill-tx',
      refundTxid: '',
      vaultTxid: 'fill-tx',
      settleTxid: '',
      walletTxid: 'fund-tx',
      received: '',
      fixCents: '',
      unrolled: false,
      uri: '',
      notional: '1000000',
    }

    // 1. Wrong-network / bad-signature oracle response -> mismatch -> MUST NOT call refundVault!
    const mismatchClient = makeMockClient({
      settleVault: vi.fn(async () => ({ result: 'mismatch' as const, error: 'wrong oracle pubkey' })),
    })
    const mismatchRes = await createWalletSovereignService(cfg, undefined, mismatchClient).refundVoidPosition(
      pos,
      nowSec,
    )
    expect(mismatchRes.result).toBe('mismatch')
    expect(mismatchClient.refundVault).not.toHaveBeenCalled()

    // 2. Transient 425 / 502 / 400 -> unavailable -> MUST NOT call refundVault!
    const unavailClient = makeMockClient({
      settleVault: vi.fn(async () => ({ result: 'unavailable' as const, status: 425 })),
    })
    const unavailRes = await createWalletSovereignService(cfg, undefined, unavailClient).refundVoidPosition(pos, nowSec)
    expect(unavailRes.result).toBe('unavailable')
    expect(unavailClient.refundVault).not.toHaveBeenCalled()

    // 3. Valid fixing exists -> settles instead of void-refunding!
    const settledClient = makeMockClient({
      settleVault: vi.fn(async () => ({
        result: 'settled' as const,
        txid: 'settle-tx-1',
        price: 8_000_000n,
        holder: 250_000n,
        writer: 750_000n,
      })),
    })
    const settledRes = await createWalletSovereignService(cfg, undefined, settledClient).refundVoidPosition(pos, nowSec)
    expect(settledRes.result).toBe('settled')
    expect(settledRes.position.status).toBe('settled')
    expect(settledRes.position.received).toBe('250000')
    expect(settledClient.refundVault).not.toHaveBeenCalled()

    // 4. Strictly HTTP 404 (`unfixed`) -> falls through to refundVault!
    const unfixedClient = makeMockClient({
      settleVault: vi.fn(async () => ({ result: 'unfixed' as const })),
    })
    const service = createWalletSovereignService(cfg, undefined, unfixedClient)
    const refundRes = await service.refundVoidPosition(pos, nowSec)
    expect(refundRes.result).toBe('refunded')
    expect(refundRes.position.status).toBe('refunded')
    expect(refundRes.position.settleTxid).toBe('void-refund-tx')
    expect(refundRes.position.received).toBe('100000')
    expect(unfixedClient.refundVault).toHaveBeenCalledTimes(1)

    service.dispose()
    expect(unfixedClient.dispose).toHaveBeenCalledTimes(1)
  })

  it('forwards optional userPubkey from watchAnnouncements to watchMyPositions', () => {
    const cfg = getSovereignConfig('mutinynet')
    const mockClient = makeMockClient()
    const service = createWalletSovereignService(cfg, undefined, mockClient)
    const onPosition = vi.fn()
    const pkScript = `5120${SERVER_PK}`

    service.watchAnnouncements(pkScript, onPosition, SIGNER_PK)
    expect(mockClient.watchMyPositions).toHaveBeenCalledWith(pkScript, onPosition, SIGNER_PK)

    service.watchAnnouncements(pkScript, onPosition)
    expect(mockClient.watchMyPositions).toHaveBeenCalledWith(pkScript, onPosition, undefined)
  })
})
