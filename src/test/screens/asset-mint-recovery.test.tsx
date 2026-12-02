import { ServiceWorkerTimeoutError } from '@arkade-os/sdk'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useEffect, useRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  readPendingAssetMint,
  readPendingAssetOp,
  savePendingAssetMint,
  type PendingAssetMint,
} from '../../lib/assetMintRecovery'
import { FlowContext } from '../../providers/flow'
import { NavigationContext, Pages } from '../../providers/navigation'
import { WalletContext } from '../../providers/wallet'
import AppAssetBurn from '../../screens/Apps/Assets/Burn'
import AppAssetMint from '../../screens/Apps/Assets/Mint'
import AppAssetReissue from '../../screens/Apps/Assets/Reissue'
import { mockFlowContextValue, mockNavigationContextValue, mockSvcWallet, mockWalletContextValue } from './mocks'

vi.mock('../../components/Modal', () => ({
  default: function MockModal({
    open,
    children,
    onExitComplete,
  }: {
    open?: boolean
    children: React.ReactNode
    onExitComplete?: () => void
  }) {
    const prevOpen = useRef(open)
    useEffect(() => {
      if (prevOpen.current && !open) onExitComplete?.()
      prevOpen.current = open
    }, [open, onExitComplete])
    return open ? <div role='dialog'>{children}</div> : null
  },
}))

const pending: PendingAssetMint = {
  walletAddress: 'wallet',
  server: 'server',
  amount: '10',
  metadata: { name: 'Token' },
  controlAmount: '1',
  controlMetadata: { name: 'ctrl-Token' },
  stage: 'control-ready',
  control: { assetId: 'control-id', arkTxId: 'control-tx' },
}

beforeEach(() => {
  localStorage.clear()
  vi.stubGlobal('navigator', {
    language: 'en',
    locks: {
      request: async (_name: string, _options: object, callback: (lock: object) => Promise<unknown>) => callback({}),
    },
  })
})

afterEach(() => vi.unstubAllGlobals())

describe('asset mint recovery screen', () => {
  it('shows the saved control asset and a resume action after reload', () => {
    savePendingAssetMint(pending)
    render(<AppAssetMint />)
    expect(screen.getByText('control-id')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Resume mint' })).toBeInTheDocument()
    expect(screen.queryByTestId('asset-name')).not.toBeInTheDocument()
  })

  it('does not offer retry for an uncertain issuance and requires confirmation to discard', async () => {
    savePendingAssetMint({ ...pending, stage: 'issuing-asset' })
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true)
    render(<AppAssetMint />)
    expect(screen.queryByRole('button', { name: 'Resume mint' })).not.toBeInTheDocument()
    const discard = screen.getByRole('button', { name: 'Discard recovery record' })
    fireEvent.click(discard)
    expect(readPendingAssetMint()).not.toBeNull()
    fireEvent.click(discard)
    expect(await screen.findByTestId('asset-name')).toBeInTheDocument()
    expect(readPendingAssetMint()).toBeNull()
    expect(confirm).toHaveBeenCalledTimes(2)
    confirm.mockRestore()
  })

  it('fails closed when the recovery record is corrupt', () => {
    localStorage.setItem('pendingAssetMint', '{')
    render(<AppAssetMint />)
    expect(screen.queryByRole('button', { name: 'Resume mint' })).not.toBeInTheDocument()
    expect(screen.queryByTestId('asset-name')).not.toBeInTheDocument()
    expect(screen.getByText(/result of an issuance is unknown/i)).toBeInTheDocument()
  })

  it('Reissue disarms form, reloads wallet, and persists pending record on ServiceWorkerTimeoutError (#11)', async () => {
    const reissue = vi
      .fn()
      .mockRejectedValue(new ServiceWorkerTimeoutError('Service worker message timed out (REISSUE)'))
    const reloadWallet = vi.fn().mockResolvedValue(undefined)
    const navigate = vi.fn()

    render(
      <NavigationContext.Provider value={{ ...mockNavigationContextValue, navigate }}>
        <FlowContext.Provider
          value={{
            ...mockFlowContextValue,
            assetInfo: {
              assetId: 'asset-reissue-1',
              supply: 1_000n,
              metadata: { name: 'Demo Token', ticker: 'DMO', decimals: 0 },
            },
          }}
        >
          <WalletContext.Provider
            value={{
              ...mockWalletContextValue,
              reloadWallet,
              assetBalances: [{ assetId: 'asset-reissue-1', amount: 1_000n }],
              svcWallet: { ...mockSvcWallet, assetManager: { reissue } } as any,
            }}
          >
            <AppAssetReissue />
          </WalletContext.Provider>
        </FlowContext.Provider>
      </NavigationContext.Provider>,
    )

    fireEvent.change(screen.getByTestId('asset-amount'), { target: { value: '500' } })
    fireEvent.click(screen.getByRole('button', { name: 'Reissue' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(dialog.querySelectorAll('button')[1]!)

    await waitFor(() => expect(reissue).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByText(/result of this asset operation is unknown/i)).toBeInTheDocument())
    expect(reloadWallet).toHaveBeenCalledTimes(1)
    expect(readPendingAssetOp('reissue', 'asset-reissue-1')).not.toBeNull()
    expect(screen.queryByRole('button', { name: 'Reissue' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Check activity' }))
    expect(navigate).toHaveBeenCalledWith(Pages.Activity)
  })

  it('Burn disarms form, reloads wallet, and requires confirmation to dismiss after timeout (#11)', async () => {
    const burn = vi.fn().mockRejectedValue(new Error('Message handler timed out after 60000ms (BURN)'))
    const reloadWallet = vi.fn().mockResolvedValue(undefined)
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true)

    render(
      <NavigationContext.Provider value={mockNavigationContextValue}>
        <FlowContext.Provider
          value={{
            ...mockFlowContextValue,
            assetInfo: {
              assetId: 'asset-burn-1',
              supply: 1_000n,
              metadata: { name: 'Demo Token', ticker: 'DMO', decimals: 0 },
            },
          }}
        >
          <WalletContext.Provider
            value={{
              ...mockWalletContextValue,
              reloadWallet,
              assetBalances: [{ assetId: 'asset-burn-1', amount: 1_000n }],
              svcWallet: { ...mockSvcWallet, assetManager: { burn } } as any,
            }}
          >
            <AppAssetBurn />
          </WalletContext.Provider>
        </FlowContext.Provider>
      </NavigationContext.Provider>,
    )

    fireEvent.click(screen.getByTestId('burn-max-button'))
    fireEvent.click(screen.getByRole('button', { name: 'Burn' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(dialog.querySelectorAll('button')[1]!)

    await waitFor(() => expect(burn).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByText(/result of this asset operation is unknown/i)).toBeInTheDocument())
    expect(reloadWallet).toHaveBeenCalledTimes(1)
    expect(readPendingAssetOp('burn', 'asset-burn-1')).not.toBeNull()
    expect(screen.queryByRole('button', { name: 'Burn' })).not.toBeInTheDocument()

    // Dismissing requires confirmation.
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss warning' }))
    expect(readPendingAssetOp('burn', 'asset-burn-1')).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss warning' }))
    expect(readPendingAssetOp('burn', 'asset-burn-1')).toBeNull()
    expect(await screen.findByRole('button', { name: 'Burn' })).toBeDisabled()
    confirm.mockRestore()
  })

  it('single-step Mint disarms form on ServiceWorkerTimeoutError (#11)', async () => {
    const issue = vi.fn().mockRejectedValue(new ServiceWorkerTimeoutError('Service worker message timed out (ISSUE)'))
    const reloadWallet = vi.fn().mockResolvedValue(undefined)

    render(
      <NavigationContext.Provider value={mockNavigationContextValue}>
        <WalletContext.Provider
          value={{
            ...mockWalletContextValue,
            reloadWallet,
            svcWallet: { ...mockSvcWallet, assetManager: { issue } } as any,
          }}
        >
          <AppAssetMint />
        </WalletContext.Provider>
      </NavigationContext.Provider>,
    )

    fireEvent.change(screen.getByTestId('asset-name'), { target: { value: 'Single Token' } })
    fireEvent.change(screen.getByTestId('asset-ticker'), { target: { value: 'SGL' } })
    fireEvent.change(screen.getByTestId('asset-amount'), { target: { value: '100' } })
    fireEvent.click(screen.getByRole('button', { name: 'Mint' }))

    await waitFor(() => expect(issue).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByText(/result of this asset operation is unknown/i)).toBeInTheDocument())
    expect(reloadWallet).toHaveBeenCalledTimes(1)
    expect(readPendingAssetOp('mint')).not.toBeNull()
    expect(screen.queryByRole('button', { name: 'Mint' })).not.toBeInTheDocument()
  })
})
