import userEvent from '@testing-library/user-event'
import { render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import BalanceChart from '../../../screens/Wallet/BalanceChart'
import { ConfigContext } from '../../../providers/config'
import { FiatContext } from '../../../providers/fiat'
import { WalletContext } from '../../../providers/wallet'
import { Currencies } from '../../../lib/types'
import { clearPriceHistory } from '../../../lib/priceHistory'
import { mockConfigContextValue, mockFiatContextValue, mockWalletContextValue } from '../mocks'

const DAY = 86_400_000
const now = Date.now()

function renderChart({
  showBalance = true,
  priced = true,
  currency = Currencies.USD,
  prices = Array.from({ length: 31 }, (_, i) => [now - (30 - i) * DAY + 3_600_000, 90_000 + i * 100]),
}: { showBalance?: boolean; priced?: boolean; currency?: Currencies; prices?: number[][] } = {}) {
  // by default daily, from just inside the month window up to now
  const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ result: prices }) }))
  vi.stubGlobal('fetch', fetchMock)
  render(
    <ConfigContext.Provider
      value={
        {
          ...mockConfigContextValue,
          config: { ...mockConfigContextValue.config, currency, showBalance },
        } as any
      }
    >
      <FiatContext.Provider
        value={
          {
            ...mockFiatContextValue,
            toFiat: (s = 0) => (s / 1e8) * 93_000,
            toFiatAmount: (s: number) => (s / 1e8) * 93_000,
          } as any
        }
      >
        <WalletContext.Provider
          value={
            {
              ...mockWalletContextValue,
              balance: 2_000_000,
              txs: [
                {
                  ...mockWalletContextValue.txs[0],
                  type: 'received',
                  amount: 1_000_000,
                  createdAt: Math.floor((now - 10 * DAY) / 1000),
                },
              ],
            } as any
          }
        >
          <BalanceChart priced={priced} />
        </WalletContext.Provider>
      </FiatContext.Provider>
    </ConfigContext.Provider>,
  )
  return fetchMock
}

describe('BalanceChart', () => {
  beforeEach(() => clearPriceHistory())
  afterEach(() => vi.unstubAllGlobals())

  it('draws the Bitcoin account over the month and says how much it changed', async () => {
    const fetchMock = renderChart()
    await waitFor(() => expect(screen.getByRole('img', { name: /Bitcoin account over time/ })).toBeInTheDocument())
    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('range=1m'), expect.anything())
    // 0.01 BTC a month ago at $90,000, 0.02 BTC now at $93,000
    expect(screen.getByText(/\+\$960\.00 over the past month/)).toBeInTheDocument()
  })

  it('reads a longer span for a longer range', async () => {
    const fetchMock = renderChart()
    await userEvent.click(screen.getByTestId('balance-chart-range-1y'))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('range=1y'), expect.anything()))
    expect(screen.getByTestId('balance-chart-range-1y')).toHaveAttribute('aria-checked', 'true')
  })

  it('keeps the change to itself while the balance is hidden', async () => {
    renderChart({ showBalance: false })
    await waitFor(() => expect(screen.getByRole('img', { name: /Bitcoin account over time/ })).toBeInTheDocument())
    expect(screen.queryByText(/over the past month/)).not.toBeInTheDocument()
  })

  it('asks no one for prices where the wallet does not use Deribit, and charts the Bitcoin held', async () => {
    const fetchMock = renderChart({ priced: false })
    await waitFor(() => expect(screen.getByRole('img', { name: /Bitcoin account over time/ })).toBeInTheDocument())
    expect(fetchMock).not.toHaveBeenCalled()
    expect(screen.queryByText(/\$/)).not.toBeInTheDocument()
  })

  it('asks no one for prices when the wallet counts in Bitcoin', async () => {
    const fetchMock = renderChart({ currency: Currencies.BTC })
    await waitFor(() => expect(screen.getByRole('img', { name: /Bitcoin account over time/ })).toBeInTheDocument())
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('says there is no history rather than loading forever when the prices hold one point', async () => {
    renderChart({ prices: [[now - DAY, 90_000]] })
    expect(await screen.findByText(/no history to chart yet/)).toBeInTheDocument()
  })

  it('reads a day from the keyboard', async () => {
    renderChart()
    await waitFor(() => expect(screen.getByRole('img', { name: /Bitcoin account over time/ })).toBeInTheDocument())
    const plot = screen.getByTestId('balance-chart-plot')
    plot.focus()
    // the last point first: 0.02 BTC at the last price
    expect(await screen.findByText('$1,860.00')).toBeInTheDocument()
    await userEvent.keyboard('{Home}')
    expect(await screen.findByText('$900.00')).toBeInTheDocument()
  })
})
