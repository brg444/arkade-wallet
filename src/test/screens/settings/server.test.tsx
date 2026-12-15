import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Server from '../../../screens/Settings/Operator'
import { OperatorContext } from '../../../providers/operator'
import { BackupContext } from '../../../providers/backup'
import { ConfigContext } from '../../../providers/config'
import { WalletContext } from '../../../providers/wallet'
import { emptyOperatorInfo, type OperatorInfo } from '../../../lib/operator'
import type { Config } from '../../../lib/types'
import { mockOperatorContextValue, mockConfigContextValue, mockSvcWallet, mockWalletContextValue } from '../mocks'

const getOperatorInfoMock = vi.fn<(url: string) => Promise<OperatorInfo>>()

vi.mock('../../../lib/operator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/operator')>()),
  getOperatorInfo: (url: string) => getOperatorInfoMock(url),
}))

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

describe('Settings > Server probe race protection', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    getOperatorInfoMock.mockReset()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  const renderServer = (overrides?: {
    resetWallet?: () => Promise<void>
    updateConfig?: (c: Config, save?: boolean) => void
    backupConfig?: (c: Config, force?: boolean) => Promise<void>
  }) => {
    const resetWallet = overrides?.resetWallet ?? vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
    const updateConfig = overrides?.updateConfig ?? vi.fn<(c: Config, save?: boolean) => void>()
    const backupConfig =
      overrides?.backupConfig ?? vi.fn<(c: Config, force?: boolean) => Promise<void>>().mockResolvedValue(undefined)

    render(
      <OperatorContext.Provider
        value={{
          ...mockOperatorContextValue,
          operatorInfo: {
            ...emptyOperatorInfo,
            network: 'mutinynet',
            url: 'https://mutinynet.arkade.sh',
            unreachable: false,
          },
        }}
      >
        <ConfigContext.Provider
          value={{
            ...mockConfigContextValue,
            config: { ...mockConfigContextValue.config, operatorUrl: 'https://mutinynet.arkade.sh' },
            updateConfig,
          }}
        >
          <BackupContext.Provider
            value={
              {
                backupConfig,
                backupAndUpdateConfig: vi.fn(),
                backupSolverCards: vi.fn().mockResolvedValue(undefined),
                clearNostrBackup: vi.fn(),
                initialiseNostrBackup: vi.fn(),
                fullBackup: vi.fn().mockResolvedValue(undefined),
                restore: vi.fn().mockResolvedValue(undefined),
              } as never
            }
          >
            <WalletContext.Provider
              value={{
                ...mockWalletContextValue,
                svcWallet: mockSvcWallet as never,
                resetWallet,
              }}
            >
              <Server />
            </WalletContext.Provider>
          </BackupContext.Provider>
        </ConfigContext.Provider>
      </OperatorContext.Provider>,
    )

    return { resetWallet, updateConfig, backupConfig }
  }

  it('debounces keystrokes and ignores a late probe response from an earlier prefix domain', async () => {
    const prefixProbe = deferred<OperatorInfo>()
    const finalProbe = deferred<OperatorInfo>()
    getOperatorInfoMock.mockImplementation((url) => {
      if (url === 'arkade.co') return prefixProbe.promise
      if (url === 'arkade.computer') return finalProbe.promise
      return Promise.resolve({ ...emptyOperatorInfo, unreachable: true, url })
    })

    const { resetWallet, updateConfig } = renderServer()
    const input = screen.getByRole('textbox')

    // Typing fast does not probe intermediate prefixes.
    fireEvent.change(input, { target: { value: 'arkade.c' } })
    fireEvent.change(input, { target: { value: 'arkade.co' } })
    await act(async () => {
      vi.advanceTimersByTime(450)
    })
    expect(getOperatorInfoMock).toHaveBeenCalledTimes(1)
    expect(getOperatorInfoMock).toHaveBeenCalledWith('arkade.co')

    // User finishes typing the intended server before arkade.co answers.
    fireEvent.change(input, { target: { value: 'arkade.computer' } })
    await act(async () => {
      vi.advanceTimersByTime(450)
    })
    expect(getOperatorInfoMock).toHaveBeenCalledWith('arkade.computer')

    // Intended server resolves as unreachable first.
    await act(async () => {
      finalProbe.resolve({ ...emptyOperatorInfo, unreachable: true, url: 'arkade.computer' })
      await Promise.resolve()
    })
    expect(screen.getByRole('button', { name: 'Connect to operator' })).toBeDisabled()

    // Late hostile response from prefix domain must be ignored and never enable Connect.
    await act(async () => {
      prefixProbe.resolve({
        ...emptyOperatorInfo,
        unreachable: false,
        url: 'arkade.co',
        network: 'bitcoin',
        signerPubkey: '02' + 'aa'.repeat(32),
      })
      await Promise.resolve()
    })

    expect(screen.getByRole('button', { name: 'Connect to operator' })).toBeDisabled()
    expect(screen.queryByText(/arkade\.co/)).not.toBeInTheDocument()
    expect(resetWallet).not.toHaveBeenCalled()
    expect(updateConfig).not.toHaveBeenCalled()
  })

  it('shows resolved URL, network, and truncated signer key before enabling Connect', async () => {
    getOperatorInfoMock.mockResolvedValue({
      ...emptyOperatorInfo,
      unreachable: false,
      url: 'https://signet.arkade.sh',
      network: 'signet',
      signerPubkey: '02112233445566778899aabbccddeeff00112233445566778899aabbccddeeff00',
    })

    renderServer()
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'https://signet.arkade.sh' } })
    await act(async () => {
      vi.advanceTimersByTime(450)
      await Promise.resolve()
    })

    expect(screen.getByText(/Operator found · https:\/\/signet\.arkade\.sh · signet · 02112233/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Connect to operator' })).toBeEnabled()
  })
})
