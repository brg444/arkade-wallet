import { act, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { usePredict } from '../../hooks/usePredict'
import {
  readPredictPositions,
  writePredictPositions,
  type PredictPosition,
  type PredictPositionPhase,
} from '../../lib/predict/storage'
import { OperatorContext } from '../../providers/operator'
import { WalletContext } from '../../providers/wallet'
import { mockOperatorContextValue, mockWalletContextValue } from '../screens/mocks'

const mocks = vi.hoisted(() => ({
  cancelPosition: vi.fn(),
  refreshPosition: vi.fn(),
}))

vi.mock('../../lib/predict/engine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/predict/engine')>()
  return {
    ...actual,
    createLivePredictEngine: (
      cfg: Parameters<typeof actual.createLivePredictEngine>[0],
      wallet: Parameters<typeof actual.createLivePredictEngine>[1],
    ) => {
      const real = actual.createLivePredictEngine(cfg, wallet)
      return {
        ...real,
        cancelPosition: (...args: Parameters<typeof real.cancelPosition>) => mocks.cancelPosition(...args),
        refreshPosition: (...args: Parameters<typeof real.refreshPosition>) => mocks.refreshPosition(...args),
      }
    },
    createDemoPredictEngine: (cfg: Parameters<typeof actual.createDemoPredictEngine>[0]) => {
      const real = actual.createDemoPredictEngine(cfg)
      return {
        ...real,
        cancelPosition: (...args: Parameters<typeof real.cancelPosition>) => mocks.cancelPosition(...args),
        refreshPosition: (...args: Parameters<typeof real.refreshPosition>) => mocks.refreshPosition(...args),
      }
    },
  }
})

vi.mock('../../lib/predict/marketFeed', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/predict/marketFeed')>()
  return {
    ...actual,
    fetchPredictMarket: vi.fn(async () => ({
      priceCents: 6_500_000,
      points: [],
      vol: 0.55,
      updatedAt: Math.floor(Date.now() / 1000),
    })),
  }
})

const HOLDER_ADDRESS = 'tark1holder'
const HOLDER_PUBKEY = 'a'.repeat(64)

function makePosition(overrides: Partial<PredictPosition> = {}): PredictPosition {
  const now = Math.floor(Date.now() / 1000)
  const id = overrides.id ?? 'pred-1'
  return {
    id,
    network: 'regtest',
    mode: 'demo',
    kind: 2,
    strikeCents: '6500000',
    stakeSats: '25000',
    payoutSats: '47500',
    multiplier: 1.9,
    expiry: now + 300,
    deadline: now + 60,
    exit: 605_184,
    voidAfter: 86_400,
    fallbackDelay: 605_184,
    finalExitDelay: 691_200,
    holderAddress: HOLDER_ADDRESS,
    holderPubkey: HOLDER_PUBKEY,
    deskName: 'COINFLIP (Demo)',
    deskPkHex: '0'.repeat(64),
    backupPkHex: '1'.repeat(64),
    oraclePkHex: '2'.repeat(64),
    intentAddress: `tark1intent-${id}`,
    vaultAddress: `tark1vault-${id}`,
    phase: 'filled',
    refundable: true,
    createdAt: now - 10,
    ...overrides,
  }
}

function createWrapper() {
  const svcWallet = { getAddress: vi.fn(async () => HOLDER_ADDRESS) }
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <OperatorContext.Provider
        value={{
          ...mockOperatorContextValue,
          operatorInfo: { ...mockOperatorContextValue.operatorInfo, network: 'regtest', url: '' },
        }}
      >
        <WalletContext.Provider
          value={{
            ...mockWalletContextValue,
            svcWallet: svcWallet as never,
            wallet: { ...mockWalletContextValue.wallet, pubkey: HOLDER_PUBKEY },
          }}
        >
          {children}
        </WalletContext.Provider>
      </OperatorContext.Provider>
    )
  }
}

describe('usePredict cancelPosition guard', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.clearAllMocks()
    mocks.refreshPosition.mockImplementation(async (pos: PredictPosition) => pos)
    mocks.cancelPosition.mockResolvedValue({ txid: 'cncl-tx-1' })
  })

  afterEach(() => {
    localStorage.clear()
  })

  it('refuses non-expired predictions without calling engine or overwriting stored state', async () => {
    const filledPos = makePosition({ id: 'live-filled', phase: 'filled', refundable: true })
    writePredictPositions('regtest', HOLDER_PUBKEY, [filledPos])

    const { result } = renderHook(() => usePredict(), { wrapper: createWrapper() })
    await waitFor(() => expect(result.current.positions).toHaveLength(1))

    const blockedPhases: PredictPositionPhase[] = ['open', 'funded', 'filled', 'refunded', 'settled']
    for (const phase of blockedPhases) {
      const target = makePosition({ id: `p-${phase}`, phase, refundable: true })
      await expect(result.current.cancelPosition(target), phase).rejects.toThrow(/only expired/i)
    }

    // Also refuses a stale 'expired' snapshot when the stored position is already 'filled'.
    await expect(result.current.cancelPosition({ ...filledPos, phase: 'expired' })).rejects.toThrow(/only expired/i)

    expect(mocks.cancelPosition).not.toHaveBeenCalled()
    expect(readPredictPositions('regtest', HOLDER_PUBKEY)[0]?.phase).toBe('filled')
  })

  it('cancels an expired prediction and persists it as refunded', async () => {
    const expiredPos = makePosition({ id: 'exp-1', phase: 'expired', refundable: true })
    writePredictPositions('regtest', HOLDER_PUBKEY, [expiredPos])

    const { result } = renderHook(() => usePredict(), { wrapper: createWrapper() })
    await waitFor(() => expect(result.current.positions).toHaveLength(1))

    let updated: PredictPosition | undefined
    await act(async () => {
      updated = await result.current.cancelPosition(expiredPos)
    })

    expect(mocks.cancelPosition).toHaveBeenCalledTimes(1)
    expect(updated?.phase).toBe('refunded')
    expect(updated?.refundable).toBe(false)
    expect(updated?.closeTxid).toBe('cncl-tx-1')
    expect(readPredictPositions('regtest', HOLDER_PUBKEY)[0]?.phase).toBe('refunded')
  })
})
