import { act, render } from '@testing-library/react'
import { useContext } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { OperatorContext } from '../../providers/operator'
import { UsdcContext, UsdcProvider } from '../../providers/usdc'
import { WalletContext } from '../../providers/wallet'
import {
  readUsdcAddressSnapshot,
  readUsdcBalanceSnapshot,
  saveUsdcAddressSnapshot,
  saveUsdcBalanceSnapshot,
} from '../../lib/bootCache'
import { clearUsdcSession, setUsdcSessionFromMnemonic } from '../../lib/usdc/keys'
import {
  SatoraFundingNotSubmitted,
  SatoraSwapRejected,
  beginCreatingSwap,
  endCreatingSwap,
  loadUsdcSwaps,
  saveUsdcSwap,
  type UsdcSwapRecord,
} from '../../lib/usdc/swaps'
import { executeSatoraSwap } from '../../lib/usdc/route'
import { mockOperatorContextValue, mockWalletContextValue } from '../screens/mocks'

const testMnemonic = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'

const mocks = vi.hoisted(() => ({
  hasMnemonic: vi.fn(() => true),
  readUsdcBalance: vi.fn(),
  fetchUsdcTransfers: vi.fn(),
  satoraClient: vi.fn(),
  advanceUsdcSwap: vi.fn(),
  reconcileStoredSwaps: vi.fn(),
  createToArkadeSwap: vi.fn(),
  createdTerms: vi.fn(),
  fundToArkadeSwap: vi.fn(),
  forgetUnfundedSwap: vi.fn(),
  getReceivingAddresses: vi.fn(async () => ({ offchainAddr: 'ark1me', boardingAddr: '' })),
}))

vi.mock('../../lib/mnemonic', () => ({ hasMnemonic: () => mocks.hasMnemonic() }))
vi.mock('../../lib/operator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/operator')>()),
  getReceivingAddresses: () => mocks.getReceivingAddresses(),
}))
vi.mock('../../lib/usdc/chain', () => ({
  readUsdcBalance: (...args: unknown[]) => mocks.readUsdcBalance(...args),
  fetchUsdcTransfers: (...args: unknown[]) => mocks.fetchUsdcTransfers(...args),
}))
vi.mock('../../lib/usdc/satora', () => ({
  satoraClient: (...args: unknown[]) => mocks.satoraClient(...args),
  advanceUsdcSwap: (...args: unknown[]) => mocks.advanceUsdcSwap(...args),
  reconcileStoredSwaps: (...args: unknown[]) => mocks.reconcileStoredSwaps(...args),
  createToArkadeSwap: (...args: unknown[]) => mocks.createToArkadeSwap(...args),
  createdTerms: (...args: unknown[]) => mocks.createdTerms(...args),
  fundToArkadeSwap: (...args: unknown[]) => mocks.fundToArkadeSwap(...args),
  forgetUnfundedSwap: (...args: unknown[]) => mocks.forgetUnfundedSwap(...args),
}))

let usdc: React.ContextType<typeof UsdcContext>
function Capture() {
  usdc = useContext(UsdcContext)
  return null
}

const renderProvider = (
  walletOverrides: Record<string, unknown> = {},
  contextOverrides: Partial<React.ContextType<typeof WalletContext>> = {},
) =>
  render(
    <OperatorContext.Provider
      value={{
        ...mockOperatorContextValue,
        operatorInfo: { ...mockOperatorContextValue.operatorInfo, network: 'bitcoin', url: 'https://ark.example' },
      }}
    >
      <WalletContext.Provider
        value={{
          ...mockWalletContextValue,
          ...contextOverrides,
          wallet: { ...mockWalletContextValue.wallet, ...walletOverrides },
          svcWallet: {} as any,
        }}
      >
        <UsdcProvider>
          <Capture />
        </UsdcProvider>
      </WalletContext.Provider>
    </OperatorContext.Provider>,
  )

const record = (overrides: Partial<UsdcSwapRecord> = {}): UsdcSwapRecord => ({
  id: 'swap-1',
  direction: 'toArkade',
  createdAt: 1,
  updatedAt: 1,
  sourceAmount: '10000000',
  targetAmount: '10000',
  status: 'pending',
  arkAddress: 'ark1me',
  funded: true,
  ...overrides,
})

describe('UsdcProvider lifecycle and concurrency', () => {
  beforeEach(() => {
    localStorage.clear()
    clearUsdcSession()
    vi.clearAllMocks()
    mocks.hasMnemonic.mockReturnValue(true)
    vi.stubEnv('VITE_USDC_ENABLED', 'true')
    mocks.readUsdcBalance.mockResolvedValue(BigInt(0))
    mocks.fetchUsdcTransfers.mockResolvedValue([])
    mocks.satoraClient.mockResolvedValue({})
    mocks.advanceUsdcSwap.mockResolvedValue({ record: record({ status: 'clientredeemed' }) })
    mocks.reconcileStoredSwaps.mockResolvedValue([])
    vi.stubGlobal('indexedDB', { databases: vi.fn(async () => []) })
  })

  afterEach(() => {
    clearUsdcSession()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it('drops stale balance and transfer reads that resolve after lock', async () => {
    let resolveBalance!: (v: bigint) => void
    let resolveTransfers!: (v: unknown[]) => void
    mocks.readUsdcBalance.mockImplementation(
      () =>
        new Promise<bigint>((resolve) => {
          resolveBalance = resolve
        }),
    )
    mocks.fetchUsdcTransfers.mockImplementation(
      () =>
        new Promise<unknown[]>((resolve) => {
          resolveTransfers = resolve
        }),
    )

    setUsdcSessionFromMnemonic(testMnemonic)
    renderProvider()

    await act(async () => {
      clearUsdcSession()
    })

    await act(async () => {
      resolveBalance(BigInt(99_000_000))
      resolveTransfers([{ hash: '0x1', from: '0xa', to: '0xb', amount: BigInt(1), timestamp: 1, direction: 'in' }])
      await Promise.resolve()
    })

    expect(usdc.balance).toBeUndefined()
    expect(usdc.transfers).toEqual([])
  })

  it('defers unlock reconcile while a swap is being created so a moved-quote swap cannot be adopted', async () => {
    // Force reconcile to fall back to Satora (as when a gap exists or databases() is absent)
    vi.stubGlobal('indexedDB', {})
    mocks.reconcileStoredSwaps.mockResolvedValue([record({ id: 'swap-transient', funded: false })])

    beginCreatingSwap()
    try {
      setUsdcSessionFromMnemonic(testMnemonic)
      renderProvider()

      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })

      expect(mocks.reconcileStoredSwaps).not.toHaveBeenCalled()
      expect(loadUsdcSwaps()).toEqual([])
    } finally {
      endCreatingSwap()
    }
  })

  it('never lets unlock reconcile overwrite a swap already present in the index', async () => {
    vi.stubGlobal('indexedDB', {})
    saveUsdcSwap(record({ id: 'swap-existing', status: 'clientredeemed', funded: true }))
    mocks.reconcileStoredSwaps.mockResolvedValue([
      record({ id: 'swap-existing', status: 'pending', funded: false }),
      record({ id: 'swap-new', status: 'clientfunded', funded: true }),
    ])

    setUsdcSessionFromMnemonic(testMnemonic)
    renderProvider()

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })

    const stored = loadUsdcSwaps()
    expect(stored.find((swap) => swap.id === 'swap-existing')?.status).toBe('clientredeemed')
    expect(stored.find((swap) => swap.id === 'swap-new')?.status).toBe('clientfunded')
  })

  it('does not build a Satora client when locked before drive finishes loading the chunk', async () => {
    saveUsdcSwap(record({ id: 'swap-pending', status: 'clientfunded', funded: true }))
    setUsdcSessionFromMnemonic(testMnemonic)
    renderProvider()

    // Lock synchronously on the same tick while drive()'s dynamic import is still pending
    await act(async () => {
      clearUsdcSession()
      await new Promise((resolve) => setTimeout(resolve, 20))
    })

    expect(mocks.satoraClient).not.toHaveBeenCalled()
  })

  it('stays available for a PRF passkey wallet that stores no mnemonic in localStorage', async () => {
    mocks.hasMnemonic.mockReturnValue(false)
    setUsdcSessionFromMnemonic(testMnemonic)
    renderProvider({ passkeyPrf: true, passkeyId: 'ab' })

    expect(usdc.available).toBe(true)
    expect(usdc.address).toMatch(/^0x[0-9a-fA-F]{40}$/)
  })

  it('pauses USDC balance polling while hidden and refreshes when visible again', async () => {
    vi.useFakeTimers()
    const originalVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState')
    let visibility: DocumentVisibilityState = 'hidden'
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visibility,
    })
    try {
      setUsdcSessionFromMnemonic(testMnemonic)
      renderProvider()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(65_000)
      })
      expect(mocks.readUsdcBalance).not.toHaveBeenCalled()

      visibility = 'visible'
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'))
        await Promise.resolve()
      })
      expect(mocks.readUsdcBalance).toHaveBeenCalledTimes(1)
    } finally {
      if (originalVisibility) Object.defineProperty(document, 'visibilityState', originalVisibility)
      else delete (document as { visibilityState?: DocumentVisibilityState }).visibilityState
      vi.useRealTimers()
    }
  })

  it('shows the stored USDC balance while booting on stored Home, then takes the live balance and persists it', async () => {
    const pubkey = '02'.repeat(33)
    saveUsdcBalanceSnapshot({ pubkey, network: 'bitcoin', balance: 42_500_000n, savedAt: 1 })
    let resolveBalance!: (v: bigint) => void
    mocks.readUsdcBalance.mockImplementation(
      () =>
        new Promise<bigint>((resolve) => {
          resolveBalance = resolve
        }),
    )

    // Returning passwordless visit: Home is drawing stored figures before unlock completes.
    renderProvider({ pubkey }, { authState: 'passwordless', storedHome: true })
    expect(usdc.balance).toBe(42_500_000n)
    expect(usdc.syncing).toBe(true)

    // Unlock finishes; Arbitrum RPC is still in flight, so the cached balance stays on screen.
    await act(async () => {
      setUsdcSessionFromMnemonic(testMnemonic)
      await Promise.resolve()
    })
    expect(usdc.balance).toBe(42_500_000n)
    expect(usdc.syncing).toBe(true)

    // Live Arbitrum read arrives (including zero), replaces the cached figure, and saves it.
    await act(async () => {
      resolveBalance(18_000_000n)
      await Promise.resolve()
    })
    expect(usdc.balance).toBe(18_000_000n)
    expect(usdc.syncing).toBe(false)
    expect(readUsdcBalanceSnapshot(pubkey, 'bitcoin')?.balance).toBe(18_000_000n)
  })

  it('never exposes a stored USDC balance while locked or right after locking', async () => {
    const pubkey = '02'.repeat(33)
    saveUsdcBalanceSnapshot({ pubkey, network: 'bitcoin', balance: 42_500_000n, savedAt: 1 })
    mocks.readUsdcBalance.mockReturnValue(new Promise(() => {}))

    // Locked boot: nothing of the account leaks before unlock.
    const { unmount } = renderProvider({ pubkey }, { authState: 'locked', storedHome: true })
    expect(usdc.balance).toBeUndefined()
    expect(usdc.syncing).toBe(false)
    unmount()

    // Explicit lock from an unlocked session hides the balance immediately, and re-unlocking restores the snapshot.
    setUsdcSessionFromMnemonic(testMnemonic)
    renderProvider({ pubkey }, { authState: 'authenticated', storedHome: true })
    expect(usdc.balance).toBe(42_500_000n)

    await act(async () => {
      clearUsdcSession()
    })
    expect(usdc.balance).toBeUndefined()
    expect(usdc.syncing).toBe(false)

    await act(async () => {
      setUsdcSessionFromMnemonic(testMnemonic)
    })
    expect(usdc.balance).toBe(42_500_000n)
    expect(usdc.syncing).toBe(true)
  })

  it('exposes the cached USD deposit address during stored Home without firing RPC reads before unlock', async () => {
    const pubkey = '02'.repeat(33)
    const cachedAddr = '0x9858EfFD232B4033E47d90003D41EC34EcaEda94'
    saveUsdcAddressSnapshot({ pubkey, network: 'bitcoin', address: cachedAddr, savedAt: 1 })
    mocks.readUsdcBalance.mockReturnValue(new Promise(() => {}))

    // Passwordless boot on stored Home: address is available immediately for Receive, no RPC yet.
    const { unmount } = renderProvider({ pubkey }, { authState: 'passwordless', storedHome: true })
    expect(usdc.address).toBe(cachedAddr)
    expect(mocks.readUsdcBalance).not.toHaveBeenCalled()
    unmount()

    // Locked boot: cached address never leaks.
    const locked = renderProvider({ pubkey }, { authState: 'locked', storedHome: true })
    expect(usdc.address).toBeUndefined()
    locked.unmount()

    // Once unlocked, live address is persisted for future visits and RPC starts.
    renderProvider({ pubkey }, { authState: 'authenticated', storedHome: false })
    await act(async () => {
      setUsdcSessionFromMnemonic(testMnemonic)
      await Promise.resolve()
    })
    expect(usdc.address).toBe(usdc.session?.address)
    expect(readUsdcAddressSnapshot(pubkey, 'bitcoin')?.address).toBe(usdc.session?.address)
    expect(mocks.readUsdcBalance).toHaveBeenCalledTimes(1)
  })

  it('cleans up unfunded Satora swaps in storage and same-tab provider state when fundToArkadeSwap rejects pre-submit', async () => {
    const created = record({ id: 'swap-rejected-1', funded: false, status: 'pending' })
    mocks.createToArkadeSwap.mockResolvedValue(created)
    mocks.createdTerms.mockReturnValue({ sourceAmount: 10_000_000n, targetAmount: 10_000n })
    mocks.fundToArkadeSwap.mockRejectedValue(new SatoraSwapRejected('call 0 approves unpinned router'))
    mocks.forgetUnfundedSwap.mockResolvedValue(undefined)

    setUsdcSessionFromMnemonic(testMnemonic)
    renderProvider()
    await act(async () => {
      await Promise.resolve()
    })

    await act(async () => {
      await expect(
        executeSatoraSwap({
          session: usdc.session!,
          arkServerUrl: 'https://ark.example',
          wallet: {} as never,
          direction: 'toArkade',
          quote: {
            sourceAmount: 10_000_000n,
            targetAmount: 10_000n,
            minSats: 1_000n,
            maxSats: 1_000_000n,
            feeSats: 100,
          },
          recordSwap: usdc.recordSwap,
        }),
      ).rejects.toThrow(SatoraSwapRejected)
    })

    expect(mocks.forgetUnfundedSwap).toHaveBeenCalledWith({}, 'swap-rejected-1')
    expect(loadUsdcSwaps()).toEqual([])
    expect(usdc.swaps).toEqual([])
  })

  it('cleans up unfunded Satora swaps when fundToArkadeSwap fails before relay submission (SatoraFundingNotSubmitted)', async () => {
    const created = record({ id: 'swap-pre-submit-1', funded: false, status: 'pending' })
    mocks.createToArkadeSwap.mockResolvedValue(created)
    mocks.createdTerms.mockReturnValue({ sourceAmount: 10_000_000n, targetAmount: 10_000n })
    mocks.fundToArkadeSwap.mockRejectedValue(new SatoraFundingNotSubmitted('Failed to get Permit2 funding data: 400'))
    mocks.forgetUnfundedSwap.mockResolvedValue(undefined)

    setUsdcSessionFromMnemonic(testMnemonic)
    renderProvider()
    await act(async () => {
      await Promise.resolve()
    })

    await act(async () => {
      await expect(
        executeSatoraSwap({
          session: usdc.session!,
          arkServerUrl: 'https://ark.example',
          wallet: {} as never,
          direction: 'toArkade',
          quote: {
            sourceAmount: 10_000_000n,
            targetAmount: 10_000n,
            minSats: 1_000n,
            maxSats: 1_000_000n,
            feeSats: 100,
          },
          recordSwap: usdc.recordSwap,
        }),
      ).rejects.toThrow(SatoraFundingNotSubmitted)
    })

    expect(mocks.forgetUnfundedSwap).toHaveBeenCalledWith({}, 'swap-pre-submit-1')
    expect(loadUsdcSwaps()).toEqual([])
    expect(usdc.swaps).toEqual([])
  })
})
