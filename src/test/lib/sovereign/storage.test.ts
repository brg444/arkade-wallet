import { beforeEach, describe, expect, it, vi } from 'vitest'
import { FIX_EXPIRY_LAG, RANK } from '../../../lib/sovereign/adapter'
import {
  SOVEREIGN_FIX_EXPIRY_LAG_S,
  SOVEREIGN_STATUS_RANK,
  getDueSovereignPositions,
  hasDueSovereignPositions,
  readSovereignPositions,
  removeSovereignPosition,
  sovereignStorageKey,
  subscribeSovereignPositions,
  upsertSovereignPosition,
  writeSovereignPositions,
  type WalletSovereignPosition,
} from '../../../lib/sovereign/storage'

function makePos(overrides: Partial<WalletSovereignPosition> = {}): WalletSovereignPosition {
  return {
    network: 'mutinynet',
    rfqId: 'rfq-1',
    desk: 'MutinynetDesk',
    deskPubkey: '11'.repeat(32),
    validUntil: 1_700_000_060,
    side: 0,
    kind: 0,
    strike: '10000000',
    limit: '0',
    collateral: '1000000',
    premium: '25000',
    expiry: 1_700_100_000,
    deadline: 1_700_000_300,
    exit: 2048,
    voidAfter: 86_400,
    fallbackDelay: 22_016,
    finalExitDelay: 108_032,
    writerPubkey: 'aa'.repeat(32),
    writerPkScript: `5120${'aa'.repeat(32)}`,
    holderPubkey: '11'.repeat(32),
    holderPkScript: `5120${'11'.repeat(32)}`,
    oraclePubkey: '33'.repeat(32),
    backupPubkey: '44'.repeat(32),
    intentAddress: 'tark1intent',
    vaultAddress: 'tark1vault',
    userAddress: 'tark1user',
    userPubkey: 'aa'.repeat(32),
    userPkScript: `5120${'aa'.repeat(32)}`,
    sendSats: '1000000',
    status: 'sending',
    refundable: false,
    createdAt: 1_700_000_000,
    spotCents: '9000000',
    fundingTxid: '',
    fillTxid: '',
    refundTxid: '',
    vaultTxid: '',
    settleTxid: '',
    walletTxid: '',
    received: '',
    fixCents: '',
    unrolled: false,
    uri: '',
    notional: '1000000',
    ...overrides,
  }
}

describe('sovereign storage', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('stays strictly aligned with SDK RANK and FIX_EXPIRY_LAG constants', () => {
    expect(SOVEREIGN_STATUS_RANK).toEqual(RANK)
    expect(SOVEREIGN_FIX_EXPIRY_LAG_S).toBe(Number(FIX_EXPIRY_LAG))
  })

  it('keys storage strictly by network + lowercase x-only pubkey and notifies subscribers', () => {
    const pubkey = 'AB'.repeat(32)
    expect(sovereignStorageKey('bitcoin', pubkey)).toBe(`arkade-sovereign-positions-v1:bitcoin:${'ab'.repeat(32)}`)

    const listener = vi.fn()
    const unsub = subscribeSovereignPositions(listener)
    writeSovereignPositions('mutinynet', pubkey, [makePos()])
    expect(listener).toHaveBeenCalledTimes(1)
    expect(readSovereignPositions('mutinynet', pubkey.toLowerCase())).toHaveLength(1)
    expect(readSovereignPositions('bitcoin', pubkey.toLowerCase())).toHaveLength(0)
    unsub()
  })

  it('enforces monotonic RANK, lapsed-only-from-sending, vault conflict guard, and split txid fields', () => {
    const initial = [
      makePos({
        status: 'active',
        fillTxid: 'fill-tx-1',
        vaultTxid: 'fill-tx-1',
        delegations: { cancel: true, reboard: false },
      }),
    ]

    // Never rewinds active -> deposited or active -> lapsed.
    const downgraded = upsertSovereignPosition(initial, makePos({ status: 'deposited' }))
    expect(downgraded[0]?.status).toBe('active')
    const lapsed = upsertSovereignPosition(initial, makePos({ status: 'lapsed' }))
    expect(lapsed[0]?.status).toBe('active')

    // Rejects conflicting vault address on the same rfqId.
    const conflicting = upsertSovereignPosition(
      initial,
      makePos({ vaultAddress: 'tark1maliciousvault', status: 'settled' }),
    )
    expect(conflicting[0]?.vaultAddress).toBe('tark1vault')
    expect(conflicting[0]?.status).toBe('active')

    // Preserves immutable fillTxid while updating vaultTxid on renewal & merging delegations monotonically.
    const renewed = upsertSovereignPosition(
      initial,
      makePos({
        status: 'fixing',
        fillTxid: 'should-not-overwrite-fill',
        vaultTxid: 'renewed-vault-tx-2',
        delegations: { cancel: false, reboard: true },
      }),
    )
    expect(renewed[0]?.status).toBe('fixing')
    expect(renewed[0]?.fillTxid).toBe('fill-tx-1')
    expect(renewed[0]?.vaultTxid).toBe('renewed-vault-tx-2')
    expect(renewed[0]?.delegations).toEqual({ cancel: true, reboard: true })

    expect(removeSovereignPosition(renewed, 'rfq-1')).toEqual([])
  })

  it('detects due positions past expiry + FIX_EXPIRY_LAG synchronously without loading the client SDK', () => {
    const pk = 'aa'.repeat(32)
    const expiry = 1_700_100_000
    writeSovereignPositions('mutinynet', pk, [
      makePos({ rfqId: 'due-1', vaultAddress: 'tark1v1', status: 'active', expiry }),
      makePos({ rfqId: 'not-due', vaultAddress: 'tark1v2', status: 'active', expiry: expiry + 3600 }),
      makePos({ rfqId: 'already-settled', vaultAddress: 'tark1v3', status: 'settled', expiry }),
    ])

    expect(hasDueSovereignPositions('mutinynet', pk, expiry + 59)).toBe(false)
    expect(hasDueSovereignPositions('mutinynet', pk, expiry + 60)).toBe(true)
    expect(getDueSovereignPositions('mutinynet', pk, expiry + 60).map((p) => p.rfqId)).toEqual(['due-1'])
  })
})
