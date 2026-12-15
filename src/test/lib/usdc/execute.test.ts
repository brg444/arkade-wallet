import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { IWallet } from '@arkade-os/sdk'
import { SatoraQuoteMoved, executeSatoraSwap } from '../../../lib/usdc/route'
import { isCreatingSwap } from '../../../lib/usdc/swaps'
import type { UsdcSession } from '../../../lib/usdc/keys'

const satora = vi.hoisted(() => ({
  satoraClient: vi.fn(async () => ({})),
  createToUsdcSwap: vi.fn(),
  createToArkadeSwap: vi.fn(),
  createdTerms: vi.fn(),
  forgetUnfundedSwap: vi.fn(async () => {}),
  fundToArkadeSwap: vi.fn(),
}))
const asp = vi.hoisted(() => ({
  getReceivingAddresses: vi.fn(async () => ({ offchainAddr: 'ark1me' })),
  sendOffChain: vi.fn(),
}))

vi.mock('../../../lib/usdc/satora', () => satora)
vi.mock('../../../lib/operator', () => asp)

describe('starting a Satora swap', () => {
  beforeEach(() => vi.clearAllMocks())

  it('drops a swap created on moved terms from Satora’s store, so it never shows up later', async () => {
    satora.createToArkadeSwap.mockResolvedValue({ id: 'swap-1', sourceAmount: '100000000', targetAmount: '90000' })
    satora.createdTerms.mockReturnValue({ sourceAmount: BigInt(100_000_000), targetAmount: BigInt(90_000) })
    const recordSwap = vi.fn()

    await expect(
      executeSatoraSwap({
        session: { address: '0xme' } as UsdcSession,
        arkServerUrl: 'https://arkade.example',
        wallet: {} as IWallet,
        direction: 'toArkade',
        quote: {
          sourceAmount: BigInt(100_000_000),
          targetAmount: BigInt(99_000),
          minSats: BigInt(0),
          maxSats: BigInt(0),
          feeSats: 0,
        },
        recordSwap,
      }),
    ).rejects.toThrow(SatoraQuoteMoved)
    expect(satora.forgetUnfundedSwap).toHaveBeenCalledWith(expect.anything(), 'swap-1')
    expect(satora.fundToArkadeSwap).not.toHaveBeenCalled()
    expect(recordSwap).not.toHaveBeenCalled()
    expect(isCreatingSwap()).toBe(false)
  })

  it('marks swap creation in flight through quote check and deletion, then clears it before funding', async () => {
    const states: boolean[] = []
    satora.createToArkadeSwap.mockImplementation(async () => {
      states.push(isCreatingSwap())
      return { id: 'swap-2', sourceAmount: '100000000', targetAmount: '99000' }
    })
    satora.createdTerms.mockReturnValue({ sourceAmount: BigInt(100_000_000), targetAmount: BigInt(99_000) })
    satora.fundToArkadeSwap.mockImplementation(async () => {
      states.push(isCreatingSwap())
    })
    const recordSwap = vi.fn()

    await executeSatoraSwap({
      session: { address: '0xme' } as UsdcSession,
      arkServerUrl: 'https://arkade.example',
      wallet: {} as IWallet,
      direction: 'toArkade',
      quote: {
        sourceAmount: BigInt(100_000_000),
        targetAmount: BigInt(99_000),
        minSats: BigInt(0),
        maxSats: BigInt(0),
        feeSats: 0,
      },
      recordSwap,
    })

    // true while creating, false once indexed and funding begins
    expect(states).toEqual([true, false])
    expect(isCreatingSwap()).toBe(false)
  })

  it('records the Arkade funding txid on BTC -> USD swaps so Home activity collapses them as swaps', async () => {
    satora.createToUsdcSwap.mockResolvedValue({
      vhtlcAddress: 'ark1qvhtlc',
      fundSats: 50_000,
      record: { id: 'swap-3', direction: 'toUsdc', sourceAmount: '50000', targetAmount: '45000000', funded: false },
    })
    satora.createdTerms.mockReturnValue({ sourceAmount: BigInt(50_000), targetAmount: BigInt(45_000_000) })
    asp.sendOffChain.mockResolvedValue('ark-fund-txid-123')
    const recordSwap = vi.fn()

    const result = await executeSatoraSwap({
      session: { address: '0xme' } as UsdcSession,
      arkServerUrl: 'https://arkade.example',
      wallet: {} as IWallet,
      direction: 'toUsdc',
      quote: {
        sourceAmount: BigInt(50_000),
        targetAmount: BigInt(45_000_000),
        minSats: BigInt(0),
        maxSats: BigInt(0),
        feeSats: 0,
      },
      recordSwap,
    })

    expect(result.arkadeTxid).toBe('ark-fund-txid-123')
    expect(recordSwap).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'swap-3', funded: true, arkadeTxid: 'ark-fund-txid-123' }),
    )
  })
})
