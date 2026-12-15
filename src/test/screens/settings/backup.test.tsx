import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import Backup from '../../../screens/Settings/Backup'
import { OperatorContext } from '../../../providers/operator'
import { BackupContext } from '../../../providers/backup'
import { ConfigContext } from '../../../providers/config'
import { WalletContext } from '../../../providers/wallet'
import { ToastProvider } from '../../../components/Toast'
import { getMnemonic } from '../../../lib/mnemonic'
import { MNEMONIC_STORAGE_KEY } from '../../../lib/storageKeys'
import { defaultPassword } from '../../../lib/constants'
import { mockOperatorContextValue, mockConfigContextValue, mockWalletContextValue } from '../mocks'

if (!window.PointerEvent) {
  Object.defineProperty(window, 'PointerEvent', {
    value: MouseEvent,
    configurable: true,
    writable: true,
  })
}

const staleWords = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'

// Decrypting is not what is under test, and PBKDF2 is slow enough in jsdom to race the assertions.
vi.mock('../../../lib/mnemonic', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/mnemonic')>()),
  getMnemonic: vi.fn(() => Promise.resolve(staleWords)),
}))

const renderBackup = (
  wallet: Record<string, unknown>,
  overrides?: {
    config?: Record<string, unknown>
    backup?: Record<string, unknown>
  },
) =>
  render(
    <ToastProvider>
      <OperatorContext.Provider value={mockOperatorContextValue as any}>
        <ConfigContext.Provider value={{ ...mockConfigContextValue, ...overrides?.config } as any}>
          <BackupContext.Provider
            value={
              {
                backupConfig: vi.fn().mockResolvedValue(undefined),
                backupAndUpdateConfig: vi.fn(),
                backupSolverCards: vi.fn().mockResolvedValue(undefined),
                clearNostrBackup: vi.fn(),
                initialiseNostrBackup: vi.fn(),
                fullBackup: vi.fn().mockResolvedValue(undefined),
                restore: vi.fn().mockResolvedValue(undefined),
                ...overrides?.backup,
              } as any
            }
          >
            <WalletContext.Provider
              value={{ ...mockWalletContextValue, wallet: { ...mockWalletContextValue.wallet, ...wallet } } as any}
            >
              <Backup />
            </WalletContext.Provider>
          </BackupContext.Provider>
        </ConfigContext.Provider>
      </OperatorContext.Provider>
    </ToastProvider>,
  )

describe('Backup screen — passkey wallets', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.clearAllMocks()
    localStorage.setItem(MNEMONIC_STORAGE_KEY, 'stale-encrypted-words')
  })

  it('never reads stored words as a PRF wallet’s recovery phrase', async () => {
    renderBackup({ passkeyPrf: true, passkeyId: 'ab' })
    fireEvent.click(screen.getByRole('button', { name: 'View recovery phrase' }))

    expect(await screen.findByText('Unlock with your passkey')).toBeInTheDocument()
    expect(getMnemonic).not.toHaveBeenCalled()
    expect(screen.queryByText(staleWords)).toBeNull()
  })

  it('still reads them for an ordinary mnemonic wallet', async () => {
    renderBackup({})

    await waitFor(() => expect(getMnemonic).toHaveBeenCalledWith(defaultPassword))
  })

  it('does not persist nostrBackup=true or report success when fullBackup rejects', async () => {
    const updateConfig = vi.fn()
    const fullBackup = vi.fn().mockRejectedValue(new Error('All relays failed'))

    renderBackup(
      {},
      {
        config: {
          config: { ...mockConfigContextValue.config, nostrBackup: false },
          updateConfig,
        },
        backup: { fullBackup },
      },
    )

    fireEvent.click(screen.getByTestId('toggle-backup'))

    expect(await screen.findByText('Backup to Nostr failed')).toBeInTheDocument()
    expect(fullBackup).toHaveBeenCalledWith(expect.objectContaining({ nostrBackup: true }))
    expect(updateConfig).not.toHaveBeenCalled()
    expect(screen.queryByText('Nostr backup updated')).not.toBeInTheDocument()
  })
})
