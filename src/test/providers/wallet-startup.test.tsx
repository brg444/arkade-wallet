import { act, render, waitFor } from '@testing-library/react'
import { useContext } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { WalletContext, WalletProvider } from '../../providers/wallet'
import { OperatorContext } from '../../providers/operator'
import { ConfigContext } from '../../providers/config'
import { mockOperatorContextValue, mockConfigContextValue } from '../screens/mocks'

// A fresh service per test: a provider outlives its test (its status ping keeps running), and must
// not count toward the next test's reloads.
const makeService = () => {
  const sync: { state: { lastSyncedAt?: number } } = { state: {} }
  return {
    sync,
    activity: { use: vi.fn() },
    getVtxoManager: vi.fn().mockResolvedValue({ renewVtxos: async () => {} }),
    getStatus: vi.fn().mockResolvedValue({ walletInitialized: true }),
    getVtxos: vi.fn().mockResolvedValue([]),
    getContractManager: vi.fn(async () => ({ getSyncState: () => sync.state })),
  }
}

const mocks = vi.hoisted(() => {
  const current = { service: undefined as unknown as ReturnType<typeof makeService> }
  return { current, setup: vi.fn(async () => current.service) }
})

vi.mock('@arkade-os/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@arkade-os/sdk')>()),
  ServiceWorkerWallet: { setup: mocks.setup },
  IndexedDBWalletRepository: class {
    async getWalletState() {
      return null
    }
  },
  IndexedDBContractRepository: class {},
}))

let wallet: React.ContextType<typeof WalletContext>
function Capture() {
  wallet = useContext(WalletContext)
  return null
}

const renderWallet = (config = mockConfigContextValue.config) =>
  render(
    <OperatorContext.Provider value={mockOperatorContextValue}>
      <ConfigContext.Provider value={{ ...mockConfigContextValue, config }}>
        <WalletProvider>
          <Capture />
        </WalletProvider>
      </ConfigContext.Provider>
    </OperatorContext.Provider>,
  )

const startWallet = async (
  config = mockConfigContextValue.config,
  credentials: Parameters<typeof wallet.initWallet>[0] = { privateKey: new Uint8Array(32).fill(1) },
) => {
  renderWallet(config)
  await act(() => wallet.initWallet(credentials))
}

// reloadWallet is the only caller of an unfiltered getVtxos()
const reloads = () => mocks.current.service.getVtxos.mock.calls.filter((args) => args.length === 0).length

beforeEach(() => {
  vi.clearAllMocks()
  mocks.current.service = makeService()
  vi.stubGlobal('navigator', {
    serviceWorker: { getRegistration: async () => undefined, addEventListener: vi.fn(), removeEventListener: vi.fn() },
  })
})
afterEach(() => vi.unstubAllGlobals())

it('starts the worker without holding the boot on contract sync', async () => {
  await startWallet()

  expect(mocks.setup).toHaveBeenCalledWith(
    expect.objectContaining({ lazyInitialization: true, concurrentSpending: true }),
  )
})

it('reports syncing until the worker finishes its first sync, then reloads', async () => {
  await startWallet()
  expect(wallet.syncing).toBe(true)
  const before = reloads()

  mocks.current.service.sync.state = { lastSyncedAt: Date.now() }

  await vi.waitFor(() => expect(wallet.syncing).toBe(false), { timeout: 3000 })
  await vi.waitFor(() => expect(reloads()).toBe(before + 1), { timeout: 3000 })
})

const words = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const passkeyUnlock = { passkeyPrf: true, passkeyId: 'ab', passkeyRpId: 'localhost', lockedByBiometrics: false }

it('saves how a passkey wallet unlocks in the same write as its pubkey', async () => {
  localStorage.clear()
  await startWallet(mockConfigContextValue.config, { mnemonic: words, passkeyUnlock })

  expect(wallet.wallet).toMatchObject({ pubkey: expect.any(String), ...passkeyUnlock })
})

it('saves nothing about the passkey when the init fails', async () => {
  localStorage.clear()
  mocks.setup.mockRejectedValueOnce(new Error('worker is gone'))
  renderWallet()

  await expect(act(() => wallet.initWallet({ mnemonic: words, passkeyUnlock }))).rejects.toThrow()
  expect(wallet.wallet.passkeyPrf).toBeUndefined()
  expect(wallet.wallet.pubkey).toBeUndefined()
})

it.each(['vtxo_received', 'vtxo_spent'])('reloads when a contract event reports %s', async (eventType) => {
  await startWallet()
  const before = reloads()
  const onMessage = vi
    .mocked(navigator.serviceWorker.addEventListener)
    .mock.calls.filter(([type]) => type === 'message')
    .at(-1)![1] as (event: MessageEvent) => void

  onMessage({ data: { type: 'CONTRACT_EVENT', payload: { event: { type: eventType } } } } as MessageEvent)

  await vi.waitFor(() => expect(reloads()).toBe(before + 1), { timeout: 3000 })
})

it('prefetches newly referenced assets after overlapping wallet reloads', async () => {
  localStorage.clear()
  await startWallet()

  const first = 'a'.repeat(68)
  const second = 'b'.repeat(68)
  const third = 'c'.repeat(68)
  let releaseFirst: () => void = () => {}
  const firstRequest = new Promise<void>((resolve) => (releaseFirst = resolve))
  const getAssetDetails = vi.fn(async (assetId: string) => {
    if (assetId === first) await firstRequest
    return { assetId, metadata: { name: `Asset ${assetId[0]}`, ticker: assetId[0].toUpperCase(), decimals: 0 } }
  })
  let assets = [{ assetId: first, amount: 1n }]
  const service = {
    ...mocks.current.service,
    getActivityHistory: vi.fn().mockResolvedValue([]),
    getBalance: vi.fn(async () => ({ total: 0, available: 0, unrolled: 0, assets, availableAssets: assets })),
    assetManager: { getAssetDetails },
  }

  await act(() => wallet.reloadWallet(service as never))
  await waitFor(() => expect(getAssetDetails).toHaveBeenCalledWith(first))

  assets = [{ assetId: second, amount: 1n }]
  await act(() => wallet.reloadWallet(service as never))
  assets = [
    { assetId: second, amount: 1n },
    { assetId: third, amount: 1n },
  ]
  await act(() => wallet.reloadWallet(service as never))
  expect(getAssetDetails).toHaveBeenCalledTimes(1)

  await act(async () => releaseFirst())
  await waitFor(() => expect(wallet.assetMetadataCache.get(second)?.metadata?.name).toBe('Asset b'))
  await waitFor(() => expect(wallet.assetMetadataCache.get(third)?.metadata?.name).toBe('Asset c'))
  expect(getAssetDetails).toHaveBeenCalledTimes(3)
})

it('exposes the unavailable balance breakdown from getBalance', async () => {
  localStorage.clear()
  await startWallet()

  const service = {
    ...mocks.current.service,
    getActivityHistory: vi.fn().mockResolvedValue([]),
    getBalance: vi.fn(async () => ({
      total: 100_000,
      available: 20_000,
      unrolled: 0,
      pendingSettlement: 50_000,
      contractLocked: 15_000,
      reserved: 5_000,
      recoverable: 4_000,
      boarding: { confirmed: 6_000, unconfirmed: 0, total: 6_000 },
      assets: [],
      availableAssets: [],
    })),
  }

  await act(() => wallet.reloadWallet(service as never))

  expect(wallet.balance).toBe(100_000)
  expect(wallet.availableBalance).toBe(20_000)
  expect(wallet.balanceBreakdown).toEqual({
    pendingSettlement: 50_000,
    contractLocked: 15_000,
    reserved: 5_000,
    recoverable: 4_000,
    boarding: 6_000,
  })
})

it('coalesces overlapping reloadWallet calls into a single follow-up pass', async () => {
  localStorage.clear()
  await startWallet()

  let releaseFirst!: () => void
  let passCount = 0
  const getVtxos = vi.fn(async (opts?: unknown) => {
    if (opts === undefined) {
      passCount++
      if (passCount === 1) {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve
        })
      }
    }
    return []
  })
  const getBalance = vi.fn(async () => ({
    total: passCount * 1000,
    available: passCount * 1000,
    unrolled: 0,
    assets: [],
    availableAssets: [],
  }))
  const service = {
    ...mocks.current.service,
    getVtxos,
    getActivityHistory: vi.fn().mockResolvedValue([]),
    getBalance,
  }

  const p1 = wallet.reloadWallet(service as never)
  const p2 = wallet.reloadWallet(service as never)
  const p3 = wallet.reloadWallet(service as never)

  expect(passCount).toBe(1)
  await act(async () => {
    releaseFirst()
    await Promise.all([p1, p2, p3])
  })

  // One in-flight pass + one coalesced follow-up (not 3 passes).
  expect(passCount).toBe(2)
  expect(getBalance).toHaveBeenCalledTimes(2)
  expect(wallet.balance).toBe(2000)
})

it('skips localStorage writes when updateWallet returns the previous reference', async () => {
  localStorage.clear()
  await startWallet()
  const setItem = vi.spyOn(Storage.prototype, 'setItem')

  await act(async () => {
    wallet.updateWallet((prev) => prev)
  })

  expect(setItem).not.toHaveBeenCalled()
  setItem.mockRestore()
})

it('pauses status pings while the document is hidden and checks on return to visible', async () => {
  vi.useFakeTimers()
  const originalVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState')
  let visibility: DocumentVisibilityState = 'hidden'
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => visibility,
  })
  try {
    await startWallet()
    mocks.current.service.getStatus.mockClear()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000)
    })
    expect(mocks.current.service.getStatus).not.toHaveBeenCalled()

    visibility = 'visible'
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
      await Promise.resolve()
    })
    expect(mocks.current.service.getStatus).toHaveBeenCalledTimes(1)
  } finally {
    if (originalVisibility) Object.defineProperty(document, 'visibilityState', originalVisibility)
    else delete (document as { visibilityState?: DocumentVisibilityState }).visibilityState
    vi.useRealTimers()
  }
})
