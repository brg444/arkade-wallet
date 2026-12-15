import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import Usdc from '../../../screens/Wallet/Usdc/Index'
import { OperatorContext } from '../../../providers/operator'
import { ConfigContext } from '../../../providers/config'
import { FiatContext } from '../../../providers/fiat'
import { FlowContext } from '../../../providers/flow'
import { LanguageProvider } from '../../../providers/language'
import { NavigationContext } from '../../../providers/navigation'
import { UsdcContext } from '../../../providers/usdc'
import { WalletContext, type WalletAuthState } from '../../../providers/wallet'
import {
  mockOperatorContextValue,
  mockConfigContextValue,
  mockFiatContextValue,
  mockFlowContextValue,
  mockNavigationContextValue,
  mockWalletContextValue,
} from '../mocks'

vi.mock('qr', () => ({
  default: () => Array.from({ length: 21 }, () => new Uint8Array(21).fill(1)),
}))

const cachedAddress = '0x9858EfFD232B4033E47d90003D41EC34EcaEda94'

const renderUsdc = ({
  usdcEntry,
  address,
  authState = 'passwordless',
  initialized = false,
}: {
  usdcEntry?: 'receive' | 'send'
  address?: string
  authState?: WalletAuthState
  initialized?: boolean
}) =>
  render(
    <LanguageProvider>
      <NavigationContext.Provider value={mockNavigationContextValue}>
        <OperatorContext.Provider value={mockOperatorContextValue}>
          <ConfigContext.Provider value={mockConfigContextValue as never}>
            <FiatContext.Provider value={mockFiatContextValue as never}>
              <FlowContext.Provider value={{ ...mockFlowContextValue, usdcEntry }}>
                <WalletContext.Provider value={{ ...mockWalletContextValue, authState, initialized }}>
                  <UsdcContext.Provider
                    value={{
                      available: true,
                      session: undefined,
                      address,
                      balance: BigInt(10_000_000),
                      syncing: true,
                      transfers: [],
                      swaps: [],
                      refresh: vi.fn(async () => {}),
                      recordSwap: vi.fn(),
                    }}
                  >
                    <Usdc />
                  </UsdcContext.Provider>
                </WalletContext.Provider>
              </FlowContext.Provider>
            </FiatContext.Provider>
          </ConfigContext.Provider>
        </OperatorContext.Provider>
      </NavigationContext.Provider>
    </LanguageProvider>,
  )

describe('Usdc receive during boot syncing', () => {
  it('renders UsdcReceive immediately from the cached deposit address before session unlocks', () => {
    renderUsdc({ usdcEntry: 'receive', address: cachedAddress, authState: 'passwordless', initialized: false })

    expect(screen.getByTestId('header-title-receive-usd')).toBeInTheDocument()
    expect(screen.getByTestId('usdc-address')).toHaveTextContent(cachedAddress)
  })

  it('shows a loading state instead of locked copy when USD Receive opens before unlock with no cached address yet', () => {
    renderUsdc({ usdcEntry: 'receive', address: undefined, authState: 'passwordless', initialized: false })

    expect(screen.getByTestId('header-title-receive-usd')).toBeInTheDocument()
    expect(screen.getByTestId('loading-logo')).toBeInTheDocument()
    expect(screen.queryByText(/unlock your wallet/i)).toBeNull()
  })

  it('keeps the locked state when the wallet is actually locked', () => {
    renderUsdc({ usdcEntry: 'receive', address: undefined, authState: 'locked', initialized: false })

    expect(screen.getByText(/unlock your wallet/i)).toBeInTheDocument()
  })
})
