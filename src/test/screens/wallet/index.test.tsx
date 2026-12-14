import { toXOnlySignerHex } from '@arkade-os/sdk'
import { getEarnProtectTab } from '../../../lib/sovereign/tab'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { takeRequestedContract } from '../../../components/Contract'
import Wallet from '../../../screens/Wallet/Index'
import { NavigationContext, Pages } from '../../../providers/navigation'
import {
  mockOperatorContextValue,
  mockConfigContextValue,
  mockNavigationContextValue,
  mockWalletContextValue,
} from '../mocks'
import { ConfigContext } from '../../../providers/config'
import { WalletContext } from '../../../providers/wallet'
import { SwapsContext } from '../../../providers/swaps'
import { AssetsContext } from '../../../providers/assets'
import { OperatorContext } from '../../../providers/operator'
import { MUTINYNET_USDT_ASSET_ID } from '../../../lib/accountAssets'
import { writePredictPositions, type PredictPosition } from '../../../lib/predict/storage'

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
    expect(screen.getByTestId('home-deposit-note')).toHaveTextContent('Deposit to get started')
    expect(screen.queryByText('Recent activity')).not.toBeInTheDocument()
    expect(screen.queryByText('Buy or sell Bitcoin')).not.toBeInTheDocument()
    expect(screen.queryByText('Borrow against your bitcoin')).not.toBeInTheDocument()
    // Activity is an icon at the top right, beside scan and Settings
    await user.click(screen.getByRole('button', { name: 'Activity' }))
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
      <OperatorContext.Provider
        value={
          {
            ...mockOperatorContextValue,
            operatorInfo: { ...mockOperatorContextValue.operatorInfo, network: 'mutinynet' },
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
      </OperatorContext.Provider>,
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

  it('shows Earn and Protect only when enabled, after Predict, each tile opening its own screen', async () => {
    const user = userEvent.setup()
    const navigate = vi.fn()
    const home = () => (
      <NavigationContext.Provider value={{ ...mockNavigationContextValue, navigate }}>
        <OperatorContext.Provider
          value={{
            ...mockOperatorContextValue,
            operatorInfo: { ...mockOperatorContextValue.operatorInfo, network: 'bitcoin' },
          }}
        >
          <SwapsContext.Provider value={{ swapAvailable: true, swaps: [] } as any}>
            <Wallet />
          </SwapsContext.Provider>
        </OperatorContext.Provider>
      </NavigationContext.Provider>
    )

    const { unmount } = render(home())
    expect(screen.queryByTestId('home-action-earn')).not.toBeInTheDocument()
    expect(screen.queryByTestId('home-action-protect')).not.toBeInTheDocument()
    // Predict alone, or Predict with Borrow, shares the one section
    expect(screen.getByText('Do more with Bitcoin')).toBeInTheDocument()
    unmount()

    vi.stubEnv('VITE_SOVEREIGN_ENABLED', 'true')
    try {
      render(home())
      const predictRow = screen.getByTestId('home-action-predict')
      const earnRow = screen.getByTestId('home-action-earn')
      const protectRow = screen.getByTestId('home-action-protect')
      expect(predictRow.compareDocumentPosition(earnRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect(earnRow.compareDocumentPosition(protectRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect(screen.getAllByText('Do more with Bitcoin')).toHaveLength(1)
      expect(within(protectRow).getByText('Cover a fall in price')).toBeInTheDocument()
      // Three tiles put the first full width over a pair; two or four share rows
      const tiles = document.querySelectorAll('.feature-tile')
      const wide = document.querySelectorAll('.feature-tile--wide')
      expect(wide.length).toBe(tiles.length === 3 ? 1 : 0)
      if (tiles.length === 3) expect(predictRow).toHaveClass('feature-tile--wide')

      await user.click(protectRow)
      expect(navigate).toHaveBeenCalledWith(Pages.Sovereign)
      expect(getEarnProtectTab()).toBe('protect')
    } finally {
      vi.unstubAllEnvs()
    }
  })

  describe('Home contracts integration', () => {
    const pubkey = '02'.repeat(33).slice(0, 66)
    const signer = toXOnlySignerHex(pubkey).toLowerCase()
    const now = Math.floor(Date.now() / 1000)

    const samplePredict = (overrides: Partial<PredictPosition> = {}): PredictPosition => ({
      id: 'home-pred-1',
      network: 'bitcoin',
      mode: 'demo',
      kind: 2,
      strikeCents: '6500000',
      stakeSats: '25000',
      payoutSats: '47500',
      multiplier: 1.9,
      expiry: now + 270,
      deadline: now + 240,
      exit: 605_184,
      voidAfter: 86_400,
      fallbackDelay: 605_184,
      finalExitDelay: 691_200,
      holderAddress: 'ark1holder',
      holderPubkey: signer,
      deskName: 'COINFLIP',
      deskPkHex: '0'.repeat(64),
      backupPkHex: '1'.repeat(64),
      oraclePkHex: '2'.repeat(64),
      intentAddress: `ark1intent-${overrides.id ?? 'home-pred-1'}`,
      vaultAddress: `ark1vault-${overrides.id ?? 'home-pred-1'}`,
      phase: 'filled',
      refundable: false,
      createdAt: now - 10,
      ...overrides,
    })

    beforeEach(() => {
      localStorage.clear()
    })

    afterEach(() => {
      localStorage.clear()
      takeRequestedContract()
    })

    it('shows open contracts as a tag on their feature, reacts to live storage writes and opens the feature', async () => {
      const user = userEvent.setup()
      const navigate = vi.fn()
      writePredictPositions('bitcoin', signer, [samplePredict({ id: 'p-action', phase: 'expired', refundable: true })])

      render(
        <NavigationContext.Provider value={{ ...mockNavigationContextValue, navigate }}>
          <OperatorContext.Provider
            value={{
              ...mockOperatorContextValue,
              operatorInfo: { ...mockOperatorContextValue.operatorInfo, network: 'bitcoin' },
            }}
          >
            <WalletContext.Provider
              value={{
                ...mockWalletContextValue,
                wallet: { ...mockWalletContextValue.wallet, pubkey },
              }}
            >
              <SwapsContext.Provider value={{ swapAvailable: true, swaps: [] } as any}>
                <Wallet />
              </SwapsContext.Provider>
            </WalletContext.Provider>
          </OperatorContext.Provider>
        </NavigationContext.Provider>,
      )

      expect(screen.queryByTestId('home-contracts-row')).not.toBeInTheDocument()
      expect(screen.getByTestId('home-predict-active')).toHaveTextContent('1 open')

      // Writing another contract updates Home live via storage subscription
      act(() => {
        writePredictPositions('bitcoin', signer, [
          samplePredict({ id: 'p-action', phase: 'expired', refundable: true }),
          samplePredict({ id: 'p-open' }),
        ])
      })
      expect(screen.getByTestId('home-predict-active')).toHaveTextContent('2 open')

      await user.click(screen.getByTestId('home-action-predict'))
      expect(navigate).toHaveBeenCalledWith(Pages.Predict)
    })

    it('shows and toggles the contracts pane on desktop Home with aria-expanded', async () => {
      const user = userEvent.setup()
      const realMatchMedia = window.matchMedia
      window.matchMedia = vi.fn().mockImplementation((query: string) => ({
        matches: query === '(min-width: 64rem)',
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })) as unknown as typeof window.matchMedia
      try {
        writePredictPositions('bitcoin', signer, [samplePredict({ id: 'desk-1' })])
        render(
          <NavigationContext.Provider value={mockNavigationContextValue}>
            <OperatorContext.Provider
              value={{
                ...mockOperatorContextValue,
                operatorInfo: { ...mockOperatorContextValue.operatorInfo, network: 'bitcoin' },
              }}
            >
              <WalletContext.Provider
                value={{
                  ...mockWalletContextValue,
                  wallet: { ...mockWalletContextValue.wallet, pubkey },
                }}
              >
                <SwapsContext.Provider value={{ swapAvailable: true, swaps: [] } as any}>
                  <Wallet />
                </SwapsContext.Provider>
              </WalletContext.Provider>
            </OperatorContext.Provider>
          </NavigationContext.Provider>,
        )

        expect(
          within(screen.getByTestId('contract-pane')).getByTestId('contract-row-predict:desk-1'),
        ).toBeInTheDocument()
        await user.click(screen.getByTestId('contract-pane-toggle'))
        expect(screen.queryByTestId('contract-pane')).not.toBeInTheDocument()

        const toggle = screen.getByTestId('contract-pane-toggle')
        expect(toggle).toHaveAttribute('aria-expanded', 'false')
        expect(toggle).toHaveAccessibleName('Show your contracts, 1 open')
        await user.click(toggle)
        expect(screen.getByTestId('contract-pane')).toBeInTheDocument()
      } finally {
        window.matchMedia = realMatchMedia
      }
    })
  })
})
