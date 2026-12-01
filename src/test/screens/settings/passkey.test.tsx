import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import Password from '../../../screens/Settings/Password'
import Lock from '../../../screens/Settings/Lock'
import { NavigationContext } from '../../../providers/navigation'
import { OptionsContext } from '../../../providers/options'
import { WalletContext } from '../../../providers/wallet'
import { mockNavigationContextValue, mockOptionsContextValue, mockWalletContextValue } from '../mocks'

describe('Settings screens — passkey wallets', () => {
  it('explains on Password that a PRF wallet is protected by its passkey', () => {
    render(
      <NavigationContext.Provider value={mockNavigationContextValue as any}>
        <OptionsContext.Provider value={mockOptionsContextValue as any}>
          <WalletContext.Provider
            value={
              {
                ...mockWalletContextValue,
                wallet: { ...mockWalletContextValue.wallet, passkeyPrf: true, passkeyId: 'ab' },
              } as any
            }
          >
            <Password />
          </WalletContext.Provider>
        </OptionsContext.Provider>
      </NavigationContext.Provider>,
    )

    expect(screen.getByText(/This wallet has no password: your passkey unlocks it/)).toBeInTheDocument()
    expect(screen.queryByTestId('password')).toBeNull()
  })

  it('shows Lock Wallet with passkey copy immediately for a PRF passkey wallet', () => {
    render(
      <NavigationContext.Provider value={mockNavigationContextValue as any}>
        <OptionsContext.Provider value={mockOptionsContextValue as any}>
          <WalletContext.Provider
            value={
              {
                ...mockWalletContextValue,
                wallet: { ...mockWalletContextValue.wallet, passkeyPrf: true, passkeyId: 'ab' },
              } as any
            }
          >
            <Lock />
          </WalletContext.Provider>
        </OptionsContext.Provider>
      </NavigationContext.Provider>,
    )

    expect(screen.getByRole('button', { name: 'Lock Wallet' })).toBeInTheDocument()
    expect(screen.getByText(/use your passkey to unlock/)).toBeInTheDocument()
    expect(screen.queryByText('No password defined')).toBeNull()
  })
})
