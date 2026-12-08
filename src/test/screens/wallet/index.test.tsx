import { getEarnProtectTab } from '../../../lib/sovereign/tab'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import Wallet from '../../../screens/Wallet/Index'
import { NavigationContext, Pages } from '../../../providers/navigation'
import {
  mockAspContextValue,
  mockConfigContextValue,
  mockNavigationContextValue,
  mockTxInfo,
  mockWalletContextValue,
} from '../mocks'
import { ConfigContext } from '../../../providers/config'
import { WalletContext } from '../../../providers/wallet'
import { SwapsContext } from '../../../providers/swaps'
import { AssetsContext } from '../../../providers/assets'
import { AspContext } from '../../../providers/asp'
import { MUTINYNET_USDT_ASSET_ID } from '../../../lib/accountAssets'

describe('Wallet screen', () => {
  it('renders the wallet screen with the correct elements', async () => {
    const user = userEvent.setup()
    const navigate = vi.fn()

    render(
      <NavigationContext.Provider value={{ ...mockNavigationContextValue, navigate }}>
        <SwapsContext.Provider value={{ swapAvailable: true, swaps: [] } as any}>
          <Wallet />
        </SwapsContext.Provider>
      </NavigationContext.Provider>,
    )
    expect(screen.getAllByText('$0.00').length).toBeGreaterThan(0)
    expect(screen.getByText('Send')).toBeInTheDocument()
    expect(screen.getByText('Receive')).toBeInTheDocument()
    expect(screen.getByTestId('home-action-swap')).toBeEnabled()
    await user.click(screen.getByTestId('home-action-swap'))
    expect(navigate).toHaveBeenCalledWith(Pages.WalletSwap)
    expect(screen.getByText('Accounts')).toBeInTheDocument()
    expect(screen.getByText('Bitcoin')).toBeInTheDocument()
    expect(screen.getByText('Recent activity')).toBeInTheDocument()
    expect(screen.queryByText('Buy or sell Bitcoin')).not.toBeInTheDocument()
    expect(screen.queryByText('Borrow against your bitcoin')).not.toBeInTheDocument()
    expect(screen.queryByTestId('top-right-activity')).not.toBeInTheDocument()
    await user.click(screen.getByTestId('activity-view-all'))
    expect(navigate).toHaveBeenCalledWith(Pages.Activity)
    expect(screen.getByTestId('home-action-scan')).toBeInTheDocument()

    await user.click(screen.getByTestId('top-right-settings'))
    expect(navigate).toHaveBeenCalledWith(Pages.Settings)
  })

  it('navigates to Receive and Send from the primary home actions', async () => {
    const user = userEvent.setup()
    const navigate = vi.fn()

    render(
      <NavigationContext.Provider value={{ ...mockNavigationContextValue, navigate }}>
        <SwapsContext.Provider value={{ swapAvailable: true, swaps: [] } as any}>
          <Wallet />
        </SwapsContext.Provider>
      </NavigationContext.Provider>,
    )

    const receive = screen.getByRole('button', { name: 'Receive' })
    const send = screen.getByRole('button', { name: 'Send' })

    await user.click(receive)
    expect(navigate).toHaveBeenCalledWith(Pages.ReceiveQRCode)
    await user.click(send)
    expect(navigate).toHaveBeenCalledWith(Pages.SendForm)
  })

  it('opens Activity from the section when there is history to show', async () => {
    const user = userEvent.setup()
    const navigate = vi.fn()

    render(
      <NavigationContext.Provider value={{ ...mockNavigationContextValue, navigate }}>
        <WalletContext.Provider value={{ ...mockWalletContextValue, txs: [mockTxInfo] as any }}>
          <SwapsContext.Provider value={{ swapAvailable: true, swaps: [] } as any}>
            <Wallet />
          </SwapsContext.Provider>
        </WalletContext.Provider>
      </NavigationContext.Provider>,
    )

    await user.click(screen.getByTestId('activity-view-all'))
    expect(navigate).toHaveBeenCalledWith(Pages.Activity)
  })

  it('does not use swap history to enter an unavailable swap composer', async () => {
    const navigate = vi.fn()

    render(
      <NavigationContext.Provider value={{ ...mockNavigationContextValue, navigate }}>
        <SwapsContext.Provider value={{ swapAvailable: false, swaps: [{ id: 'pending-swap' }] } as any}>
          <Wallet />
        </SwapsContext.Provider>
      </NavigationContext.Provider>,
    )

    await userEvent.click(screen.getByTestId('home-action-swap'))

    expect(navigate).not.toHaveBeenCalledWith(Pages.WalletSwap)
    expect(screen.getByText(/Swaps are coming soon/i)).toBeInTheDocument()
  })

  it('shows the verified Mutinynet USDT asset as the USD account', () => {
    render(
      <AspContext.Provider
        value={
          {
            ...mockAspContextValue,
            aspInfo: { ...mockAspContextValue.aspInfo, network: 'mutinynet' },
          } as any
        }
      >
        <AssetsContext.Provider value={{ isRegistered: (assetId) => assetId === MUTINYNET_USDT_ASSET_ID }}>
          <ConfigContext.Provider value={mockConfigContextValue as any}>
            <WalletContext.Provider
              value={
                {
                  ...mockWalletContextValue,
                  isVerifiedAsset: (assetId: string) => assetId === MUTINYNET_USDT_ASSET_ID,
                  assetBalances: [{ assetId: MUTINYNET_USDT_ASSET_ID, amount: BigInt(1_000) }],
                  assetMetadataCache: new Map([
                    [MUTINYNET_USDT_ASSET_ID, { metadata: { decimals: 2, name: 'Tether USD', ticker: 'USDT' } }],
                  ]),
                } as any
              }
            >
              <Wallet />
            </WalletContext.Provider>
          </ConfigContext.Provider>
        </AssetsContext.Provider>
      </AspContext.Provider>,
    )

    expect(screen.getByText('USD')).toBeInTheDocument()
    expect(screen.getByText('10.00 USD')).toBeInTheDocument()
    expect(screen.queryByText('USDT')).not.toBeInTheDocument()
  })

  it('keeps unverified assets off the home screen entirely', () => {
    const navigate = vi.fn()
    const assetId = 'custom-asset'

    render(
      <NavigationContext.Provider value={{ ...mockNavigationContextValue, navigate }}>
        <ConfigContext.Provider
          value={{
            ...mockConfigContextValue,
            config: { ...mockConfigContextValue.config, importedAssets: [assetId] },
          }}
        >
          <WalletContext.Provider
            value={
              {
                ...mockWalletContextValue,
                assetBalances: [{ assetId, amount: BigInt(1_000) }],
                assetMetadataCache: new Map([
                  [assetId, { metadata: { decimals: 2, name: 'Custom asset', ticker: 'TKN' } }],
                ]),
              } as any
            }
          >
            <Wallet />
          </WalletContext.Provider>
        </ConfigContext.Provider>
      </NavigationContext.Provider>,
    )

    expect(screen.queryByTestId(/^asset-row-TKN-/)).not.toBeInTheDocument()
    expect(screen.queryByTestId('asset-row-other-assets')).not.toBeInTheDocument()
    expect(navigate).not.toHaveBeenCalledWith(Pages.AppAssetDetail)
  })

  it('shows swaps and predict activity as such in Home recent activity', () => {
    const swapTx = {
      ...mockTxInfo,
      historyKey: 'usdc-swap:home-1',
      type: 'swap',
      assetSwap: {
        fromAssetId: 'btc',
        fromTicker: 'sats',
        fromDecimals: 0,
        fromAmount: 50_000n,
        toTicker: 'USD',
        toDecimals: 6,
        toAmount: 45_000_000n,
        fiatAmount: 45,
        fiatCurrency: 'USD',
        status: 'completed' as const,
      },
    }
    const predictTx = {
      ...mockTxInfo,
      historyKey: 'tx:predict-1',
      type: 'sent',
      amount: 25_000,
      predict: {
        positionId: 'pos-home-1',
        role: 'stake' as const,
        kind: 2 as const,
        strikeCents: '9500000',
        expiry: 1_700_000_300,
        phase: 'filled' as const,
      },
    }

    render(
      <NavigationContext.Provider value={mockNavigationContextValue}>
        <WalletContext.Provider value={{ ...mockWalletContextValue, txs: [swapTx, predictTx] } as any}>
          <SwapsContext.Provider value={{ swapAvailable: true, swaps: [] } as any}>
            <Wallet />
          </SwapsContext.Provider>
        </WalletContext.Provider>
      </NavigationContext.Provider>,
    )

    const recentHeading = screen.getByText('Recent activity')
    const recentSection = recentHeading.closest('section')!
    expect(within(recentSection).getByText('Swap')).toBeInTheDocument()
    expect(within(recentSection).getByText(/BTC to USD/)).toBeInTheDocument()
    expect(within(recentSection).getByText('Prediction')).toBeInTheDocument()
    expect(within(recentSection).getByText(/Higher than \$95,000\.00/)).toBeInTheDocument()
    expect(within(recentSection).queryByText('Sent')).not.toBeInTheDocument()
    expect(within(recentSection).queryByText('Received')).not.toBeInTheDocument()
  })

  it('hides the Sovereign Options card by default when unpinned and renders it below Predict when enabled', async () => {
    const user = userEvent.setup()
    const navigate = vi.fn()

    const { unmount } = render(
      <NavigationContext.Provider value={{ ...mockNavigationContextValue, navigate }}>
        <AspContext.Provider
          value={{ ...mockAspContextValue, aspInfo: { ...mockAspContextValue.aspInfo, network: 'bitcoin' } }}
        >
          <SwapsContext.Provider value={{ swapAvailable: true, swaps: [] } as any}>
            <Wallet />
          </SwapsContext.Provider>
        </AspContext.Provider>
      </NavigationContext.Provider>,
    )
    expect(screen.queryByTestId('home-action-earn')).not.toBeInTheDocument()
    expect(screen.queryByTestId('home-action-protect')).not.toBeInTheDocument()
    unmount()

    vi.stubEnv('VITE_SOVEREIGN_ENABLED', 'true')
    try {
      render(
        <NavigationContext.Provider value={{ ...mockNavigationContextValue, navigate }}>
          <AspContext.Provider
            value={{ ...mockAspContextValue, aspInfo: { ...mockAspContextValue.aspInfo, network: 'bitcoin' } }}
          >
            <SwapsContext.Provider value={{ swapAvailable: true, swaps: [] } as any}>
              <Wallet />
            </SwapsContext.Provider>
          </AspContext.Provider>
        </NavigationContext.Provider>,
      )

      const predictCard = screen.getByTestId('home-action-predict')
      const earnCard = screen.getByTestId('home-action-earn')
      const protectCard = screen.getByTestId('home-action-protect')
      expect(predictCard.compareDocumentPosition(earnCard) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect(earnCard.compareDocumentPosition(protectCard) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect(screen.queryByText(/Options/)).not.toBeInTheDocument()

      await user.click(protectCard)
      expect(navigate).toHaveBeenCalledWith(Pages.Sovereign)
      expect(getEarnProtectTab()).toBe('protect')
    } finally {
      vi.unstubAllEnvs()
    }
  })
})
