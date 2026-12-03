import { DelegateVtxo, type IWallet } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { describe, expect, it, vi } from 'vitest'
import {
  QUOTE_SEND_MARGIN_S,
  SovereignFundingUncertain,
  baselineDefaultAddress,
  createWalletSovereignService,
  resolveSovereignAddress,
  verifiedSignerKey,
  type FirmQuote,
  type SovereignClient,
} from '../../../lib/sovereign/adapter'
import { getSovereignConfig } from '../../../lib/sovereign/config'
import type { WalletSovereignPosition } from '../../../lib/sovereign/storage'

const SIGNER_PK = '1111111111111111111111111111111111111111111111111111111111111111'
const SERVER_PK = '2222222222222222222222222222222222222222222222222222222222222222'
const DELEGATE_PK = '3333333333333333333333333333333333333333333333333333333333333333'
const EMULATOR_PK = '4444444444444444444444444444444444444444444444444444444444444444'
const ORACLE_PK = '5555555555555555555555555555555555555555555555555555555555555555'
const BACKUP_PK = '6666666666666666666666666666666666666666666666666666666666666666'
const DESK_PK = '7777777777777777777777777777777777777777777777777777777777777777'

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
  it('binds canonical baseline DefaultVtxo even when svcWallet.getAddress() returns a DelegateVtxo address (mainnet default)', async () => {
    const baseCfg = getSovereignConfig('bitcoin')
    const cfg = { ...baseCfg, rfqReady: true }
    const delegateAddr = makeDelegateAddress(cfg.profile.hrp, cfg.profile.exit)

    // Sanity check: passing the delegate address directly MUST fail verifiedSignerKey!
    expect(verifiedSignerKey(delegateAddr, SIGNER_PK, hex.decode(SERVER_PK), cfg.profile.exit)).toBeUndefined()

    const svcWallet = {
      getAddress: vi.fn(async () => delegateAddr),
    } as unknown as IWallet

    const resolved = await resolveSovereignAddress(svcWallet, SIGNER_PK, hex.decode(SERVER_PK), cfg.profile)
    const expected = baselineDefaultAddress(SIGNER_PK, hex.decode(SERVER_PK), cfg.profile)

    expect(resolved.address).toBe(expected.address)
    expect(resolved.address).not.toBe(delegateAddr)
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

  it('retries executord delegations on refresh until both cancel and reboard succeed', async () => {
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
        unrolled: false,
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

    const r2 = await service.refreshPosition(r1.position, { nowSec: nowSec + 15 })
    expect(r2.position.delegations).toEqual({ cancel: true, reboard: true })

    // Once both are true, no redundant executord registration calls occur.
    await service.refreshPosition(r2.position, { nowSec: nowSec + 30 })
    expect(mockClient.registerExecutorDelegations).toHaveBeenCalledTimes(2)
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
})
