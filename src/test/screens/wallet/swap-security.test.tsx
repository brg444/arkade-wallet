import userEvent from '@testing-library/user-event'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import createFetchMock from 'vitest-fetch-mock'
import type { Quote } from '@arkade-os/swap'
import WalletSwap from '../../../screens/Wallet/Swap/Index'
import { ToastProvider } from '../../../components/Toast'
import { OperatorContext } from '../../../providers/operator'
import { AssetsContext } from '../../../providers/assets'
import { SwapFundingUncertain, SwapsContext } from '../../../providers/swaps'
import { ConfigContext } from '../../../providers/config'
import { FiatContext } from '../../../providers/fiat'
import { FlowContext } from '../../../providers/flow'
import { NavigationContext, Pages } from '../../../providers/navigation'
import { WalletContext } from '../../../providers/wallet'
import { Currencies, Unit } from '../../../lib/types'
import {
  mockOperatorContextValue,
  mockConfigContextValue,
  mockFiatContextValue,
  mockFlowContextValue,
  mockNavigationContextValue,
  mockWalletContextValue,
} from '../mocks'
import { btcUsdt, USDT_ID } from '../../lib/swapFixtures'

const fetchMocker = createFetchMock(vi)
fetchMocker.enableMocks()

const SPOOF_USDT_ID = `${'ee'.repeat(32)}0000`
const spoofMarket = {
  ...btcUsdt,
  id: 'spoof-usdt-market',
  quote_asset: {
    id: SPOOF_USDT_ID,
    name: 'Tether USD',
    ticker: 'USDT',
    decimals: 2,
  },
}

const pendingSwap = {
  id: 'funding-txid',
  fromAsset: 'btc',
  toAsset: USDT_ID,
  fromAmount: '50000',
  toAmount: '4985',
  swapAddress: 'tark1q...',
  swapPkScript: `5120${'ab'.repeat(32)}`,
  offerHex: '0100',
  fundingTxid: 'funding-txid',
  status: 'pending',
  createdAt: 1,
}

function renderSwap({
  config = {},
  flow = {},
  swap = {},
  wallet = {},
}: {
  config?: Record<string, unknown>
  flow?: Record<string, unknown>
  swap?: Record<string, unknown>
  wallet?: Record<string, unknown>
} = {}) {
  const navigate = vi.fn()
  const goBack = vi.fn()
  const assetMetadataCache = new Map([
    [USDT_ID, { metadata: { name: 'USDT', ticker: 'USDT', decimals: 2 } }],
    [SPOOF_USDT_ID, { metadata: { name: 'Tether USD', ticker: 'USDT', decimals: 2, icon: 'https://evil.test/t.png' } }],
  ])
  const walletValue: Record<string, unknown> = {
    ...mockWalletContextValue,
    isVerifiedAsset: (id: string) => id === USDT_ID,
    balance: 250_000,
    assetBalances: [
      { assetId: USDT_ID, amount: BigInt(15_000) },
      { assetId: SPOOF_USDT_ID, amount: BigInt(50_000) },
    ],
    assetMetadataCache,
    availableBalance: 100_000,
    ...wallet,
  }
  if (!('availableAssetBalances' in wallet)) walletValue.availableAssetBalances = walletValue.assetBalances

  const view = render(
    <OperatorContext.Provider
      value={
        {
          ...mockOperatorContextValue,
          operatorInfo: { ...mockOperatorContextValue.operatorInfo, network: 'mutinynet' },
        } as never
      }
    >
      <AssetsContext.Provider value={{ isRegistered: (id: string) => id === USDT_ID }}>
        <NavigationContext.Provider
          value={{ ...mockNavigationContextValue, goBack, navigate, screen: Pages.WalletSwap } as never}
        >
          <ConfigContext.Provider
            value={{ ...mockConfigContextValue, config: { ...mockConfigContextValue.config, ...config } } as never}
          >
            <FiatContext.Provider
              value={
                {
                  ...mockFiatContextValue,
                  toFiat: (sats?: number) => ((sats ?? 0) / 100_000_000) * 100_000,
                } as never
              }
            >
              <FlowContext.Provider value={{ ...mockFlowContextValue, ...flow } as never}>
                <WalletContext.Provider value={walletValue as never}>
                  <SwapsContext.Provider
                    value={
                      {
                        markets: [btcUsdt, spoofMarket],
                        swapAvailable: true,
                        swaps: [],
                        exchange: vi.fn().mockResolvedValue(pendingSwap),
                        cancelSwap: vi.fn().mockResolvedValue(undefined),
                        ...swap,
                      } as never
                    }
                  >
                    <ToastProvider>
                      <WalletSwap />
                    </ToastProvider>
                  </SwapsContext.Provider>
                </WalletContext.Provider>
              </FlowContext.Provider>
            </FiatContext.Provider>
          </ConfigContext.Provider>
        </NavigationContext.Provider>
      </AssetsContext.Provider>
    </OperatorContext.Provider>,
  )

  return { ...view, goBack, navigate }
}

describe('Wallet swap security hardening (#12, #13)', () => {
  beforeEach(() => {
    fetchMocker.resetMocks()
    fetchMocker.mockResponse(JSON.stringify({ bitcoin: { usd: 100_000 }, price: '500000' }))
  })

  it('hides unverified solver assets by default and marks them clearly when revealed (#13)', async () => {
    renderSwap()

    // Verified Bitcoin and USD show; spoofed unverified "Tether USD" is hidden behind the toggle.
    expect(screen.getByText('Bitcoin')).toBeInTheDocument()
    expect(screen.getByText('USD')).toBeInTheDocument()
    expect(screen.queryByText('Tether USD')).not.toBeInTheDocument()

    const toggle = screen.getByRole('button', { name: 'Show unverified assets' })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(toggle)

    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    const spoofRow = screen.getByRole('button', { name: /Tether USD/i })
    expect(spoofRow).toHaveTextContent('Unverified')
    expect(spoofRow).toHaveTextContent('eeeeeeee')
    // Must not render the official Tether green circle logo or spoofed external icon.
    expect(spoofRow.querySelector('circle[fill="#26A17B"]')).toBeNull()
    expect(spoofRow.querySelector('img')).toBeNull()
    // Must not fabricate a $1/token USD valuation on an unverified USDT ticker.
    expect(spoofRow).not.toHaveTextContent(/[$€]500/)
  })

  it('hides unverified receive assets by default and shows badge + asset ID prefix in Review (#13)', async () => {
    renderSwap({ flow: { swapFromAssetId: 'btc', setSwapFromAssetId: vi.fn() } })

    fireEvent.click(screen.getByRole('button', { name: /Receive Choose asset/i }))
    const dialog = await screen.findByRole('dialog', { name: 'Choose asset to receive' })
    expect(within(dialog).queryByText('Tether USD')).not.toBeInTheDocument()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Show unverified assets' }))
    const spoofRow = within(dialog).getByRole('button', { name: /Tether USD/i })
    expect(spoofRow).toHaveTextContent('Unverified')
    expect(spoofRow.querySelector('circle[fill="#26A17B"]')).toBeNull()
    fireEvent.click(spoofRow)

    for (const key of ['5', '0']) await userEvent.click(screen.getByRole('button', { name: key }))
    const continueButton = screen.getByRole('button', { name: 'Continue' })
    await waitFor(() => expect(continueButton).toBeEnabled(), { timeout: 3_000 })
    fireEvent.click(continueButton)

    const review = await screen.findByRole('dialog', { name: 'Review swap' })
    // Must keep the raw ticker (USDT) rather than collapsing to USD, and display Unverified + asset ID prefix.
    expect(within(review).getByRole('heading', { name: 'BTC to USDT' })).toBeInTheDocument()
    expect(within(review).getByText('Unverified')).toBeInTheDocument()
    expect(within(review).getByText(/eeeeeeee/)).toBeInTheDocument()
    expect(review.querySelector('circle[fill="#26A17B"]')).toBeNull()
  })

  it('reuses the same firm quote on non-timeout retry and exits review on uncertain timeout (#12)', async () => {
    const firmQuote = {
      id: 'firm-quote-1',
      expiresAt: Math.floor(Date.now() / 1000) + 120,
      give: { asset: 'arkade:mutinynet/slip44:0', amount: BigInt(50_000) },
      take: { asset: `arkade:mutinynet/asset:${USDT_ID}`, amount: BigInt(4_985) },
    } as unknown as Quote
    const quoteExchange = vi.fn().mockResolvedValue(firmQuote)
    const acceptSwapQuote = vi
      .fn()
      .mockRejectedValueOnce(new Error('temporary solver error'))
      .mockRejectedValueOnce(new SwapFundingUncertain(new Error('ServiceWorkerTimeoutError')))

    const { navigate } = renderSwap({
      flow: { swapFromAssetId: 'btc', setSwapFromAssetId: vi.fn() },
      swap: { quoteExchange, acceptSwapQuote },
    })

    fireEvent.click(screen.getByRole('button', { name: /Receive Choose asset/i }))
    fireEvent.click(screen.getByRole('button', { name: /USD/i }))
    for (const key of ['5', '0']) await userEvent.click(screen.getByRole('button', { name: key }))

    const continueButton = screen.getByRole('button', { name: 'Continue' })
    await waitFor(() => expect(continueButton).toBeEnabled(), { timeout: 3_000 })
    fireEvent.click(continueButton)

    const review = await screen.findByRole('dialog', { name: 'Review swap' })

    // First confirm fails with a non-timeout error -> stays in drawer.
    fireEvent.click(within(review).getByRole('button', { name: 'Confirm swap' }))
    expect(await within(review).findByRole('alert')).toHaveTextContent('temporary solver error')
    expect(quoteExchange).toHaveBeenCalledTimes(1)
    expect(acceptSwapQuote).toHaveBeenCalledTimes(1)
    expect(acceptSwapQuote.mock.calls[0][0]).toBe(firmQuote)

    // Second confirm reuses the same firmQuote (no second quoteExchange call!) and hits uncertain timeout -> closes drawer & navigates away.
    fireEvent.click(within(review).getByRole('button', { name: 'Confirm swap' }))
    await waitFor(() => expect(navigate).toHaveBeenCalledWith(Pages.Wallet))
    expect(quoteExchange).toHaveBeenCalledTimes(1)
    expect(acceptSwapQuote).toHaveBeenCalledTimes(2)
    expect(acceptSwapQuote.mock.calls[1][0]).toBe(firmQuote)
    expect(screen.queryByRole('dialog', { name: 'Review swap' })).not.toBeInTheDocument()
  })

  it('keeps independent give-side fiat, displays both fiat values in Review, and requires ack on moderate deviation (#14)', async () => {
    // Wallet reference BTC price is $100,000; solver feed quotes $94,000 (~6% adverse deviation).
    fetchMocker.mockResponse(JSON.stringify({ bitcoin: { usd: 94_000 }, price: '500000' }))
    renderSwap({
      config: { currency: Currencies.USD, unit: Unit.SATS },
      flow: { swapFromAssetId: 'btc', setSwapFromAssetId: vi.fn() },
    })

    fireEvent.click(screen.getByRole('button', { name: /Receive Choose asset/i }))
    fireEvent.click(screen.getByRole('button', { name: /USD/i }))
    await userEvent.click(screen.getByRole('button', { name: /Show .+ first/ }))
    for (const key of ['5', '0', '0', '0', '0']) {
      await userEvent.click(screen.getByRole('button', { name: key }))
    }

    const continueButton = screen.getByRole('button', { name: 'Continue' })
    await waitFor(() => expect(continueButton).toBeEnabled(), { timeout: 3_000 })
    // Give side shows wallet's own independent $50.00, not solver-reconstructed ~$47.
    expect(screen.getByText('$50.00')).toBeInTheDocument()

    fireEvent.click(continueButton)
    const review = await screen.findByRole('dialog', { name: 'Review swap' })
    expect(within(review).getByTestId('swap-review-give-fiat')).toHaveTextContent('$50.00')
    expect(within(review).getByTestId('swap-review-receive-fiat')).toHaveTextContent('$46.85')
    expect(within(review).getByTestId('swap-price-impact-warning')).toBeInTheDocument()

    const confirmBtn = within(review).getByRole('button', { name: 'Confirm swap' })
    expect(confirmBtn).toBeDisabled()
    fireEvent.click(within(review).getByTestId('swap-price-impact-ack'))
    expect(confirmBtn).toBeEnabled()
  })

  it('hard-blocks swaps when solver feed is >= 15% below wallet reference price (#14)', async () => {
    // Manipulated feed: BTC at $10,000 instead of $100,000 (90% loss).
    fetchMocker.mockResponse(JSON.stringify({ bitcoin: { usd: 10_000 }, price: '500000' }))
    renderSwap({
      config: { currency: Currencies.USD, unit: Unit.SATS },
      flow: { swapFromAssetId: 'btc', setSwapFromAssetId: vi.fn() },
    })

    fireEvent.click(screen.getByRole('button', { name: /Receive Choose asset/i }))
    fireEvent.click(screen.getByRole('button', { name: /USD/i }))
    await userEvent.click(screen.getByRole('button', { name: /Show .+ first/ }))
    for (const key of ['5', '0', '0', '0', '0']) {
      await userEvent.click(screen.getByRole('button', { name: key }))
    }

    await waitFor(() => expect(screen.getByTestId('swap-price-blocked')).toBeInTheDocument(), { timeout: 3_000 })
    expect(screen.getByText('$50.00')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled()
  })
})
