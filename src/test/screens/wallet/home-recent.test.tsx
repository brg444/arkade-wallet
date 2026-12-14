import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import HomeRecent from '../../../screens/Wallet/HomeRecent'
import { ConfigContext } from '../../../providers/config'
import { FiatContext } from '../../../providers/fiat'
import { FlowContext } from '../../../providers/flow'
import { NavigationContext, Pages } from '../../../providers/navigation'
import { WalletContext } from '../../../providers/wallet'
import type { Tx } from '../../../lib/types'
import {
  mockConfigContextValue,
  mockFiatContextValue,
  mockFlowContextValue,
  mockNavigationContextValue,
  mockWalletContextValue,
} from '../mocks'

const tx = (id: string, createdAt: number): Tx => ({
  amount: 600_000,
  boardingTxid: '',
  createdAt,
  explorable: undefined,
  preconfirmed: false,
  redeemTxid: id,
  roundTxid: '',
  settled: true,
  type: 'received',
})

const renderRecent = (txs: Tx[], navigate = vi.fn()) =>
  render(
    <NavigationContext.Provider value={{ ...mockNavigationContextValue, navigate }}>
      <ConfigContext.Provider value={mockConfigContextValue}>
        <FiatContext.Provider value={mockFiatContextValue}>
          <FlowContext.Provider value={mockFlowContextValue}>
            <WalletContext.Provider value={{ ...mockWalletContextValue, txs } as any}>
              <HomeRecent />
            </WalletContext.Provider>
          </FlowContext.Provider>
        </FiatContext.Provider>
      </ConfigContext.Provider>
    </NavigationContext.Provider>,
  )

describe('HomeRecent', () => {
  it('renders nothing before there is any activity', () => {
    const { container } = renderRecent([])
    expect(container).toBeEmptyDOMElement()
  })

  it('shows only the latest row and opens the full list', async () => {
    const user = userEvent.setup()
    const navigate = vi.fn()
    renderRecent([tx('newest', 1_700_000_200), tx('older', 1_700_000_100)], navigate)
    expect(screen.getByText('Recent activity')).toBeInTheDocument()
    expect(document.querySelectorAll('.activity-row')).toHaveLength(1)
    await user.click(screen.getByTestId('home-recent-view-all'))
    expect(navigate).toHaveBeenCalledWith(Pages.Activity)
  })
})
