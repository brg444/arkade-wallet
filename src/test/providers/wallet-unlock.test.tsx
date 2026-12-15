import { act, render } from '@testing-library/react'
import { useContext } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { hex } from '@scure/base'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { WalletContext, WalletProvider } from '../../providers/wallet'
import { OperatorContext } from '../../providers/operator'
import { BackupContext } from '../../providers/backup'
import { ConfigContext } from '../../providers/config'
import { setPrivateKey } from '../../lib/privateKey'
import { setMnemonic } from '../../lib/mnemonic'
import { clearUsdcSession, getUsdcSession } from '../../lib/usdc/keys'
import { mockOperatorContextValue, mockConfigContextValue } from '../screens/mocks'

const KEY = new Uint8Array(32).fill(1)
const PUBKEY = hex.encode(secp256k1.getPublicKey(KEY))

const mocks = vi.hoisted(() => ({
  setup: vi.fn(),
  passkeyMnemonic: vi.fn(),
  service: {
    activity: { use: vi.fn() },
    getVtxoManager: vi.fn().mockResolvedValue({ renewVtxos: async () => {} }),
    getStatus: vi.fn().mockResolvedValue({ walletInitialized: true }),
    getVtxos: vi.fn().mockResolvedValue([]),
    getActivityHistory: vi.fn().mockResolvedValue([]),
    getBalance: vi.fn(),
    getContractManager: vi.fn(async () => ({ getSyncState: () => ({}) })),
    assetManager: { getAssetDetails: vi.fn() },
    clear: vi.fn().mockResolvedValue(undefined),
    walletRepository: { clear: vi.fn().mockResolvedValue(undefined) },
    contractRepository: { clear: vi.fn().mockResolvedValue(undefined) },
  },
}))

vi.mock('@arkade-os/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@arkade-os/sdk')>()),
  ServiceWorkerWallet: { setup: async () => mocks.setup() },
  IndexedDBWalletRepository: class {
    async getWalletState() {
      return null
    }
  },
  IndexedDBContractRepository: class {},
}))
vi.mock('../../lib/lnurlPaymentRepository', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/lnurlPaymentRepository')>()),
  clearLnurlPaymentsForReset: async () => {},
}))
vi.mock('../../lib/swapRepository', () => ({ assetSwapRepository: { clear: async () => {} } }))
vi.mock('../../lib/passkey', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/passkey')>()),
  passkeyMnemonic: (...args: unknown[]) => mocks.passkeyMnemonic(...args),
}))

let wallet: React.ContextType<typeof WalletContext>
function Capture() {
  wallet = useContext(WalletContext)
  return null
}

beforeEach(async () => {
  localStorage.clear()
  vi.clearAllMocks()
  mocks.setup.mockRejectedValue(new Error('server unreachable'))
  vi.stubGlobal('navigator', {
    serviceWorker: { getRegistration: async () => undefined, addEventListener: vi.fn(), removeEventListener: vi.fn() },
  })
  localStorage.setItem('wallet', JSON.stringify({ nextRollover: 0, pubkey: PUBKEY }))
  await setPrivateKey(KEY, 'right')
  render(
    <OperatorContext.Provider value={mockOperatorContextValue}>
      <ConfigContext.Provider value={mockConfigContextValue}>
        <WalletProvider>
          <Capture />
        </WalletProvider>
      </ConfigContext.Provider>
    </OperatorContext.Provider>,
  )
})
afterEach(() => vi.unstubAllGlobals())

describe('unlocking', () => {
  // App leaves Unlock for Home as soon as the password is accepted, so the screen that submitted it is
  // gone when the wallet fails to start. The one that comes back reads this to say why.
  it('remembers a wallet that failed to start after the password was accepted', async () => {
    await act(async () => {
      await expect(wallet.unlockWallet('right')).rejects.toThrow()
    })

    expect(wallet.authState).toBe('locked')
    expect(wallet.unlockFailure).toBe('connection')
  })

  it('remembers nothing for a wrong password, which Unlock reports itself', async () => {
    await act(async () => {
      await expect(wallet.unlockWallet('wrong')).rejects.toThrow()
    })

    expect(wallet.unlockFailure).toBeNull()
  })

  it('never leaves the USD session in memory when unlock fails after the password is accepted', async () => {
    const mnemonic = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
    clearUsdcSession()
    vi.stubEnv('VITE_USDC_ENABLED', 'true')
    await setMnemonic(mnemonic, 'right')
    render(
      <OperatorContext.Provider
        value={{
          ...mockOperatorContextValue,
          operatorInfo: { ...mockOperatorContextValue.operatorInfo, network: 'bitcoin' },
        }}
      >
        <ConfigContext.Provider value={mockConfigContextValue}>
          <WalletProvider>
            <Capture />
          </WalletProvider>
        </ConfigContext.Provider>
      </OperatorContext.Provider>,
    )

    try {
      await act(async () => {
        await expect(wallet.unlockWallet('right')).rejects.toThrow()
      })

      expect(wallet.authState).toBe('locked')
      expect(getUsdcSession()).toBeUndefined()
    } finally {
      clearUsdcSession()
      vi.unstubAllEnvs()
    }
  })

  it('clears svcWallet, Nostr backup key, and USDC session on lockWallet', async () => {
    const mnemonic = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
    const clearNostrBackup = vi.fn()
    mocks.setup.mockResolvedValueOnce(mocks.service)
    mocks.service.getBalance.mockResolvedValue({ total: 0, available: 0, assets: [], availableAssets: [] })
    clearUsdcSession()
    vi.stubEnv('VITE_USDC_ENABLED', 'true')
    await setMnemonic(mnemonic, 'right')

    render(
      <OperatorContext.Provider
        value={{
          ...mockOperatorContextValue,
          operatorInfo: { ...mockOperatorContextValue.operatorInfo, network: 'bitcoin' },
        }}
      >
        <ConfigContext.Provider value={mockConfigContextValue}>
          <BackupContext.Provider
            value={{
              backupConfig: async () => {},
              backupAndUpdateConfig: () => {},
              backupSolverCards: async () => {},
              clearNostrBackup,
              initialiseNostrBackup: vi.fn(),
              fullBackup: async () => {},
              restore: async () => {},
            }}
          >
            <WalletProvider>
              <Capture />
            </WalletProvider>
          </BackupContext.Provider>
        </ConfigContext.Provider>
      </OperatorContext.Provider>,
    )

    try {
      await act(async () => {
        await wallet.unlockWallet('right')
      })
      expect(wallet.svcWallet).toBeDefined()
      expect(getUsdcSession()).toBeDefined()

      await act(async () => {
        await wallet.lockWallet()
      })
      expect(wallet.authState).toBe('locked')
      expect(wallet.svcWallet).toBeUndefined()
      expect(wallet.vtxoManager).toBeUndefined()
      expect(getUsdcSession()).toBeUndefined()
      expect(clearNostrBackup).toHaveBeenCalledTimes(1)
    } finally {
      clearUsdcSession()
      vi.unstubAllEnvs()
    }
  })

  it('remembers connection failure and clears USD session when passkey unlock fails to start', async () => {
    const mnemonic = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
    clearUsdcSession()
    vi.stubEnv('VITE_USDC_ENABLED', 'true')
    mocks.passkeyMnemonic.mockResolvedValueOnce(mnemonic)
    localStorage.setItem(
      'wallet',
      JSON.stringify({ nextRollover: 0, pubkey: PUBKEY, passkeyPrf: true, passkeyId: 'ab' }),
    )

    render(
      <OperatorContext.Provider
        value={{
          ...mockOperatorContextValue,
          operatorInfo: { ...mockOperatorContextValue.operatorInfo, network: 'bitcoin' },
        }}
      >
        <ConfigContext.Provider value={mockConfigContextValue}>
          <WalletProvider>
            <Capture />
          </WalletProvider>
        </ConfigContext.Provider>
      </OperatorContext.Provider>,
    )

    try {
      await act(async () => {
        await expect(wallet.unlockWithPasskey()).rejects.toThrow()
      })

      expect(wallet.authState).toBe('locked')
      expect(wallet.unlockFailure).toBe('connection')
      expect(getUsdcSession()).toBeUndefined()
    } finally {
      clearUsdcSession()
      vi.unstubAllEnvs()
    }
  })

  it('ignores a stale passkey unlock whose prompt resolves after lockWallet', async () => {
    const mnemonic = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
    let resolvePasskey!: (words: string) => void
    mocks.setup.mockResolvedValueOnce(mocks.service)
    mocks.service.getBalance.mockResolvedValue({ total: 0, available: 0, assets: [], availableAssets: [] })
    mocks.passkeyMnemonic.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          resolvePasskey = resolve
        }),
    )
    localStorage.setItem(
      'wallet',
      JSON.stringify({ nextRollover: 0, pubkey: PUBKEY, passkeyPrf: true, passkeyId: 'ab' }),
    )

    render(
      <OperatorContext.Provider value={mockOperatorContextValue}>
        <ConfigContext.Provider value={mockConfigContextValue}>
          <WalletProvider>
            <Capture />
          </WalletProvider>
        </ConfigContext.Provider>
      </OperatorContext.Provider>,
    )

    await act(async () => {
      await wallet.initWallet({ mnemonic })
    })

    mocks.setup.mockClear()
    const unlockPromise = wallet.unlockWithPasskey()
    await act(async () => {
      await wallet.lockWallet()
    })
    await act(async () => {
      resolvePasskey(mnemonic)
      await unlockPromise
    })

    expect(wallet.authState).toBe('locked')
    expect(mocks.setup).not.toHaveBeenCalled()
  })
})
