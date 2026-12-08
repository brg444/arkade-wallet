import { toXOnlySignerHex } from '@arkade-os/sdk'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import DesktopWalletShell from '../../../components/DesktopWalletShell'
import { usePredict } from '../../../hooks/usePredict'
import { AspContext } from '../../../providers/asp'
import { ConfigContext } from '../../../providers/config'
import { NavigationContext, Pages } from '../../../providers/navigation'
import { OptionsContext } from '../../../providers/options'
import { WalletContext } from '../../../providers/wallet'
import Predict from '../../../screens/Wallet/Predict/Index'
import PositionDetail from '../../../screens/Wallet/Predict/PositionDetail'
import PositionsList from '../../../screens/Wallet/Predict/PositionsList'
import PredictChart from '../../../screens/Wallet/Predict/PredictChart'
import ReviewSheet from '../../../screens/Wallet/Predict/ReviewSheet'
import PredictSection from '../../../screens/Wallet/PredictSection'
import { PredictFundingUncertain, type PredictQuote } from '../../../lib/predict/engine'
import { writePredictPositions, type PredictPosition } from '../../../lib/predict/storage'
import {
  mockAspContextValue,
  mockConfigContextValue,
  mockNavigationContextValue,
  mockOptionsContextValue,
  mockSvcWallet,
  mockWalletContextValue,
} from '../mocks'

vi.mock('../../../lib/predict/marketFeed', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/predict/marketFeed')>()
  return {
    ...actual,
    fetchPredictMarket: vi.fn(async () => ({
      priceCents: 6_500_000,
      samples: [
        { priceCents: 6_495_000, time: Math.floor(Date.now() / 1000) - 60 },
        { priceCents: 6_500_000, time: Math.floor(Date.now() / 1000) },
      ],
      vol: 0.55,
      source: 'dia' as const,
      updatedAt: Date.now(),
    })),
  }
})

vi.mock('../../../lib/predict/nostrRfq', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/predict/nostrRfq')>()
  return {
    ...actual,
    watchNostrPredictPositions: vi.fn(() => ({ close: () => {} })),
  }
})

let mockDemoMode = true

vi.mock('../../../lib/predict/constants', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/predict/constants')>()
  return {
    ...actual,
    getPredictConfig: (network?: string | null, arkServerUrl?: string) => ({
      ...actual.getPredictConfig(network, arkServerUrl),
      demoMode: mockDemoMode,
    }),
  }
})

function renderPredict(
  balance = 500_000,
  overrides?: {
    availableBalance?: number
    balanceBreakdown?: {
      pendingSettlement: number
      contractLocked: number
      reserved: number
      recoverable: number
      boarding: number
    }
    reloadWallet?: () => Promise<void>
  },
) {
  const svcWallet = {
    ...mockSvcWallet,
    getAddress: () => Promise.resolve('ark1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq'),
  }
  return render(
    <NavigationContext.Provider value={mockNavigationContextValue}>
      <AspContext.Provider
        value={{ ...mockAspContextValue, aspInfo: { ...mockAspContextValue.aspInfo, network: 'bitcoin' } }}
      >
        <ConfigContext.Provider value={mockConfigContextValue as any}>
          <OptionsContext.Provider value={mockOptionsContextValue as any}>
            <WalletContext.Provider
              value={{
                ...mockWalletContextValue,
                balance,
                availableBalance: overrides?.availableBalance ?? balance,
                balanceBreakdown: overrides?.balanceBreakdown,
                reloadWallet: overrides?.reloadWallet ?? mockWalletContextValue.reloadWallet,
                svcWallet: svcWallet as any,
                wallet: { ...mockWalletContextValue.wallet, pubkey: '02'.repeat(33).slice(0, 66) },
              }}
            >
              <Predict />
            </WalletContext.Provider>
          </OptionsContext.Provider>
        </ConfigContext.Provider>
      </AspContext.Provider>
    </NavigationContext.Provider>,
  )
}

describe('Predict screen & desktop navigation', () => {
  // Thirty seconds after a window opens, so it is open and its price to beat is set.
  const openWindow = Math.ceil(Date.now() / 1000 / 300) * 300 + 30

  beforeEach(() => {
    mockDemoMode = true
    localStorage.clear()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(openWindow * 1000)
  })

  afterEach(() => {
    vi.useRealTimers()
    cleanup()
  })

  it('shows Predict in DesktopWalletShell on bitcoin mainnet and navigates to Pages.Predict', () => {
    const navigate = vi.fn()
    render(
      <NavigationContext.Provider value={{ ...mockNavigationContextValue, navigate }}>
        <AspContext.Provider
          value={{ ...mockAspContextValue, aspInfo: { ...mockAspContextValue.aspInfo, network: 'bitcoin' } }}
        >
          <OptionsContext.Provider value={mockOptionsContextValue as any}>
            <DesktopWalletShell logoVisible page={Pages.Wallet} />
          </OptionsContext.Provider>
        </AspContext.Provider>
      </NavigationContext.Provider>,
    )

    const navBtn = screen.getByTestId('desktop-nav-predict')
    expect(navBtn).toBeInTheDocument()
    fireEvent.click(navBtn)
    expect(navigate).toHaveBeenCalledWith(Pages.Predict)
  })

  it('opens with the first-visit explainer, then places a demo prediction', async () => {
    renderPredict()

    const start = await screen.findByTestId('predict-intro-start')
    expect(screen.getByText('Predict Bitcoin’s next move')).toBeInTheDocument()
    fireEvent.click(start)
    expect(localStorage.getItem('arkade-predict-intro-v1')).toBe('1')

    await waitFor(() => expect(screen.getByTestId('predict-spot-price')).toHaveTextContent('$65,000.00'))
    expect(screen.getByText('Make a prediction')).toBeInTheDocument()
    expect(screen.getByTestId('predict-window-state')).toHaveTextContent('Open')
    expect(screen.getByTestId('predict-call-higher')).toHaveAttribute('aria-checked', 'true')

    fireEvent.click(screen.getByTestId('predict-call-lower'))
    expect(screen.getByTestId('predict-call-lower')).toHaveAttribute('aria-checked', 'true')

    fireEvent.click(screen.getByTestId('predict-stake-field'))
    fireEvent.click(await screen.findByTestId('predict-preset-25000'))
    expect(screen.getByTestId('predict-stake-value')).toHaveTextContent('25,000 sats')

    const reviewBtn = screen.getByRole('button', { name: 'Review prediction' })
    await waitFor(() => expect(reviewBtn).toBeEnabled())
    fireEvent.click(reviewBtn)

    const confirmBtn = await screen.findByRole('button', { name: 'Place demo prediction' })
    expect(screen.getByTestId('predict-quote-rows')).toHaveTextContent('25,000 sats')
    expect(confirmBtn).toBeDisabled()
    fireEvent.click(screen.getByTestId('predict-ack'))
    expect(confirmBtn).toBeEnabled()
    fireEvent.click(confirmBtn)

    await waitFor(() => expect(screen.getByTestId('predict-detail-hero')).toBeInTheDocument())
  })

  it('rolls straight to the next 5-minute close and stays open for review at any time', async () => {
    // 50 seconds before a close: inside the 60s cutoff, so it rolls to the next close and stays immediately open.
    vi.setSystemTime((openWindow - 30 + 250) * 1000)
    localStorage.setItem('arkade-predict-intro-v1', '1')
    renderPredict()
    await waitFor(() => expect(screen.getByTestId('predict-spot-price')).toHaveTextContent('$65,000.00'))

    expect(screen.getByTestId('predict-window-state')).toHaveTextContent('Open')
    expect(screen.getByTestId('predict-line-price')).toHaveTextContent('$65,000.00')
    expect(screen.getByRole('button', { name: 'Review prediction' })).toBeEnabled()
  })

  it('refuses a stake below the minimum', async () => {
    localStorage.setItem('arkade-predict-intro-v1', '1')
    renderPredict()
    await waitFor(() => expect(screen.getByTestId('predict-spot-price')).toHaveTextContent('$65,000.00'))

    fireEvent.click(screen.getByTestId('predict-stake-field'))
    for (const key of ['5', '0', '0', '0']) fireEvent.click(await screen.findByTestId(`keyboard-${key}`))
    fireEvent.click(screen.getByTestId('save-amount'))

    expect(screen.getByRole('alert')).toHaveTextContent('25,000')
    expect(screen.getByRole('button', { name: 'Review prediction' })).toBeDisabled()
  })

  it('refuses a stake above the maximum', async () => {
    localStorage.setItem('arkade-predict-intro-v1', '1')
    renderPredict()
    await waitFor(() => expect(screen.getByTestId('predict-spot-price')).toHaveTextContent('$65,000.00'))

    fireEvent.click(screen.getByTestId('predict-stake-field'))
    for (const key of ['2', '0', '0', '0', '0', '0']) fireEvent.click(await screen.findByTestId(`keyboard-${key}`))
    fireEvent.click(screen.getByTestId('save-amount'))

    expect(screen.getByRole('alert')).toHaveTextContent('100,000')
    expect(screen.getByRole('button', { name: 'Review prediction' })).toBeDisabled()
  })

  it('rotates what a sample stake pays on each side on Home', async () => {
    render(
      <NavigationContext.Provider value={mockNavigationContextValue}>
        <AspContext.Provider
          value={{ ...mockAspContextValue, aspInfo: { ...mockAspContextValue.aspInfo, network: 'bitcoin' } }}
        >
          <ConfigContext.Provider value={mockConfigContextValue as any}>
            <PredictSection />
          </ConfigContext.Provider>
        </AspContext.Provider>
      </NavigationContext.Provider>,
    )
    await waitFor(() =>
      expect(screen.getByTestId('home-predict-line')).toHaveTextContent(/If (Higher|Lower) wins: 100,000 sats →/),
    )
    const first = screen.getByTestId('home-predict-line').textContent
    await waitFor(() => expect(screen.getByTestId('home-predict-line').textContent).not.toBe(first), { timeout: 5_000 })
  })

  it('immediately refreshes a past-expiry filled position on mount instead of staying on Settling', async () => {
    localStorage.setItem('arkade-predict-intro-v1', '1')
    const pubkey = toXOnlySignerHex('02'.repeat(33).slice(0, 66))
    const expiredPos: PredictPosition = {
      id: 'past-filled-1',
      network: 'bitcoin',
      mode: 'demo',
      kind: 2,
      strikeCents: '6400000',
      stakeSats: '25000',
      payoutSats: '47500',
      multiplier: 1.9,
      expiry: openWindow - 600,
      deadline: openWindow - 630,
      exit: 605184,
      voidAfter: 86400,
      fallbackDelay: 605184,
      finalExitDelay: 691200,
      holderAddress: 'ark1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq',
      holderPubkey: pubkey,
      deskName: 'COINFLIP (Demo)',
      deskPkHex: '0'.repeat(64),
      backupPkHex: '1'.repeat(64),
      oraclePkHex: '2'.repeat(64),
      intentAddress: '',
      vaultAddress: 'ark1vlt1234',
      phase: 'filled',
      refundable: false,
      createdAt: openWindow - 900,
    }
    writePredictPositions('bitcoin', pubkey, [expiredPos])

    renderPredict()
    await waitFor(() => expect(screen.getByTestId('predict-spot-price')).toHaveTextContent('$65,000.00'))

    fireEvent.click(screen.getByRole('button', { name: /Positions/ }))
    await waitFor(() => expect(screen.getByTestId('predict-pos-past-filled-1')).toHaveTextContent('Won'))
    expect(screen.queryByText('Settling')).not.toBeInTheDocument()
  })

  it('does not label a settled position without settleCents as not filled', () => {
    const settledPos: PredictPosition = {
      id: 'settled-no-price',
      network: 'bitcoin',
      mode: 'live',
      kind: 2,
      strikeCents: '6500000',
      stakeSats: '25000',
      payoutSats: '47500',
      multiplier: 1.9,
      expiry: openWindow - 600,
      deadline: openWindow - 630,
      exit: 605184,
      voidAfter: 86400,
      fallbackDelay: 605184,
      finalExitDelay: 691200,
      holderAddress: 'ark1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq',
      holderPubkey: '02'.repeat(32),
      deskName: 'COINFLIP',
      deskPkHex: '0'.repeat(64),
      backupPkHex: '1'.repeat(64),
      oraclePkHex: '2'.repeat(64),
      intentAddress: '',
      vaultAddress: 'ark1vlt1234',
      phase: 'settled',
      refundable: false,
      userPayoutSats: '47500',
      deskPayoutSats: '0',
      createdAt: openWindow - 900,
    }

    render(
      <NavigationContext.Provider value={mockNavigationContextValue}>
        <PositionsList
          positions={[settledPos]}
          priceCents={6_500_000}
          nowSec={openWindow}
          onBack={vi.fn()}
          onSelect={vi.fn()}
        />
      </NavigationContext.Provider>,
    )

    const row = screen.getByTestId('predict-pos-settled-no-price')
    expect(row).toHaveTextContent('Won')
    expect(row).toHaveTextContent('25,000 in')
    expect(row).not.toHaveTextContent('The desk didn’t fill it')
  })

  it('explains when balance is temporarily settling instead of showing bare Insufficient funds', async () => {
    mockDemoMode = false
    localStorage.setItem('arkade-predict-intro-v1', '1')
    renderPredict(70_000, {
      availableBalance: 20_000,
      balanceBreakdown: {
        pendingSettlement: 50_000,
        contractLocked: 0,
        reserved: 0,
        recoverable: 0,
        boarding: 0,
      },
    })
    await waitFor(() => expect(screen.getByTestId('predict-spot-price')).toHaveTextContent('$65,000.00'))

    expect(screen.getByRole('alert')).toHaveTextContent('Only 20,000 sats available right now (50,000 sats settling).')
    expect(screen.getByRole('button', { name: 'Review prediction' })).toBeDisabled()
  })

  it('triggers reloadWallet immediately after funding a live prediction', async () => {
    mockDemoMode = false
    const reloadWallet = vi.fn().mockResolvedValue(undefined)
    const send = vi.fn().mockResolvedValue('fund-tx-1')
    const svcWallet = {
      ...mockSvcWallet,
      getAddress: () => Promise.resolve('ark1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq'),
      getSpendableVtxos: vi.fn().mockResolvedValue([]),
      send,
    }
    let captured: ReturnType<typeof usePredict> | undefined
    function Capture() {
      captured = usePredict()
      return null
    }
    render(
      <AspContext.Provider
        value={{ ...mockAspContextValue, aspInfo: { ...mockAspContextValue.aspInfo, network: 'bitcoin' } }}
      >
        <WalletContext.Provider
          value={{
            ...mockWalletContextValue,
            balance: 100_000,
            availableBalance: 100_000,
            reloadWallet,
            svcWallet: svcWallet as any,
            wallet: { ...mockWalletContextValue.wallet, pubkey: '02'.repeat(33).slice(0, 66) },
          }}
        >
          <Capture />
        </WalletContext.Provider>
      </AspContext.Provider>,
    )

    await waitFor(() => expect(captured?.holderAddress).toBeTruthy())

    await act(async () => {
      await captured!.fundQuote({
        rfqId: 'rfq-1',
        deskName: 'COINFLIP',
        deskPkHex: '0'.repeat(64),
        backupPkHex: '1'.repeat(64),
        kind: 2,
        lineCents: 6_500_000,
        stakeSats: 25_000n,
        payoutSats: 47_500n,
        multiplier: 1.9,
        validUntil: openWindow + 30,
        deadline: openWindow + 30,
        expiry: openWindow + 300,
        exit: 605_184,
        voidAfter: 86_400,
        fallbackDelay: 605_184,
        finalExitDelay: 691_200,
        oraclePkHex: '2'.repeat(64),
        intentAddress: 'ark1intent',
        vaultAddress: 'ark1vault',
      })
    })

    expect(send).toHaveBeenCalledWith({ address: 'ark1intent', amount: 25_000 })
    expect(reloadWallet).toHaveBeenCalledTimes(1)
  })

  it('PositionDetail offers Settle now alongside Claim refund once past expiry + voidAfter', async () => {
    const expiry = openWindow - 90_000
    const filledPastVoid: PredictPosition = {
      id: 'void-window-1',
      network: 'bitcoin',
      mode: 'live',
      kind: 2,
      strikeCents: '6500000',
      stakeSats: '25000',
      payoutSats: '47500',
      multiplier: 1.9,
      expiry,
      deadline: expiry - 30,
      exit: 605_184,
      voidAfter: 86_400,
      fallbackDelay: 605_184,
      finalExitDelay: 691_200,
      holderAddress: 'ark1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq',
      holderPubkey: '02'.repeat(32),
      deskName: 'COINFLIP',
      deskPkHex: '0'.repeat(64),
      backupPkHex: '1'.repeat(64),
      oraclePkHex: '2'.repeat(64),
      intentAddress: 'ark1intent',
      vaultAddress: 'ark1vault',
      phase: 'filled',
      refundable: false,
      createdAt: expiry - 300,
    }
    const onSettle = vi.fn(async () => ({
      position: { ...filledPastVoid, phase: 'settled' as const },
      result: 'settled',
    }))
    const onRefundVoid = vi.fn(async () => ({ position: filledPastVoid, result: 'refunded' }))

    render(
      <NavigationContext.Provider value={mockNavigationContextValue}>
        <PositionDetail
          position={filledPastVoid}
          market={null}
          nowSec={openWindow}
          onBack={vi.fn()}
          onCancel={vi.fn()}
          onSettle={onSettle}
          onRefundVoid={onRefundVoid}
        />
      </NavigationContext.Provider>,
    )

    const settleBtn = screen.getByTestId('predict-settle-btn')
    const refundBtn = screen.getByTestId('predict-void-refund-btn')
    expect(settleBtn).toBeInTheDocument()
    expect(refundBtn).toBeInTheDocument()
    expect(screen.queryByText(/No closing price was recorded/i)).not.toBeInTheDocument()

    fireEvent.click(settleBtn)
    await waitFor(() => expect(onSettle).toHaveBeenCalledWith(filledPastVoid))
  })

  it('ReviewSheet shows fill deadline and navigates to the open position on PredictFundingUncertain instead of re-arming Confirm', async () => {
    const quote: PredictQuote = {
      rfqId: 'rfq-uncertain',
      deskName: 'COINFLIP',
      deskPkHex: '0'.repeat(64),
      backupPkHex: '1'.repeat(64),
      kind: 2,
      lineCents: 6_500_000,
      stakeSats: 25_000n,
      payoutSats: 47_500n,
      multiplier: 1.9,
      validUntil: openWindow + 25,
      deadline: openWindow + 30,
      expiry: openWindow + 300,
      exit: 605_184,
      voidAfter: 86_400,
      fallbackDelay: 605_184,
      finalExitDelay: 691_200,
      oraclePkHex: '2'.repeat(64),
      intentAddress: 'ark1intent',
      vaultAddress: 'ark1vault',
    }
    const openPos: PredictPosition = {
      id: quote.rfqId,
      rfqId: quote.rfqId,
      network: 'bitcoin',
      mode: 'live',
      kind: 2,
      strikeCents: '6500000',
      stakeSats: '25000',
      payoutSats: '47500',
      multiplier: 1.9,
      expiry: quote.expiry,
      deadline: quote.deadline,
      exit: quote.exit,
      voidAfter: quote.voidAfter,
      fallbackDelay: quote.fallbackDelay,
      finalExitDelay: quote.finalExitDelay,
      holderAddress: 'ark1holder',
      holderPubkey: '02'.repeat(32),
      deskName: quote.deskName,
      deskPkHex: quote.deskPkHex,
      backupPkHex: quote.backupPkHex,
      oraclePkHex: quote.oraclePkHex,
      intentAddress: quote.intentAddress,
      vaultAddress: quote.vaultAddress,
      phase: 'open',
      refundable: false,
      createdAt: openWindow,
    }
    const onPlaced = vi.fn()
    const requestQuote = vi.fn(async () => ({ quotes: [quote], note: '' }))
    const fundQuote = vi.fn(async () => {
      throw new PredictFundingUncertain(openPos, new Error('network timeout'))
    })

    render(
      <ConfigContext.Provider value={mockConfigContextValue as any}>
        <ReviewSheet
          isOpen
          onClose={vi.fn()}
          kind={2}
          lineCents={6_500_000}
          expiry={quote.expiry}
          stakeSats={25_000n}
          demoMode={false}
          nowSec={openWindow}
          requestQuote={requestQuote}
          fundQuote={fundQuote}
          onPlaced={onPlaced}
        />
      </ConfigContext.Provider>,
    )

    const deadlineEl = await screen.findByTestId('predict-quote-deadline')
    expect(deadlineEl).toHaveTextContent('0:30')

    fireEvent.click(screen.getByTestId('predict-ack'))
    const confirmBtn = screen.getByTestId('predict-confirm-btn')
    expect(confirmBtn).toBeEnabled()
    fireEvent.click(confirmBtn)

    await waitFor(() => expect(onPlaced).toHaveBeenCalledWith(openPos))
  })

  it('PredictChart renders an SVG for both multi-point history and single-point fallback', () => {
    const widthSpy = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(360)
    const heightSpy = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(200)
    try {
      const expiry = openWindow + 270
      const { rerender } = render(
        <PredictChart
          samples={[{ priceCents: 6_500_000, time: openWindow }]}
          lineCents={6_500_000}
          expiry={expiry}
          kind={2}
          nowSec={openWindow}
        />,
      )

      const container = screen.getByTestId('predict-chart')
      const singlePath = container.querySelector('svg path.predict-chart__price')
      expect(singlePath).not.toBeNull()
      expect(singlePath?.getAttribute('d')).toMatch(/^M0\.0,\d+\.\d L\d+\.\d,\d+\.\d$/)
      expect(container.querySelector('svg circle.predict-chart__dot')).not.toBeNull()

      rerender(
        <PredictChart
          samples={[
            { priceCents: 6_492_000, time: openWindow - 120 },
            { priceCents: 6_498_000, time: openWindow - 60 },
            { priceCents: 6_505_000, time: openWindow },
          ]}
          lineCents={6_500_000}
          expiry={expiry}
          kind={2}
          nowSec={openWindow}
        />,
      )

      const multiPath = container.querySelector('svg path.predict-chart__price')
      expect(multiPath).not.toBeNull()
      expect(multiPath?.getAttribute('d')?.split(' ')).toHaveLength(3)
    } finally {
      widthSpy.mockRestore()
      heightSpy.mockRestore()
    }
  })
})

describe('Predict on a desktop window', () => {
  const openWindow = Math.ceil(Date.now() / 1000 / 300) * 300 + 30
  const realMatchMedia = window.matchMedia

  beforeEach(() => {
    mockDemoMode = true
    localStorage.clear()
    localStorage.setItem('arkade-predict-intro-v1', '1')
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(openWindow * 1000)
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === '(min-width: 64rem)',
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })) as unknown as typeof window.matchMedia
  })

  afterEach(() => {
    window.matchMedia = realMatchMedia
    vi.useRealTimers()
    cleanup()
  })

  it('puts the ticket and your predictions beside the market, with the stake typed in place', async () => {
    renderPredict()
    await waitFor(() => expect(screen.getByTestId('predict-spot-price')).toHaveTextContent('$65,000.00'))

    expect(screen.getByTestId('predict-desk')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Positions' })).toBeInTheDocument()
    expect(screen.queryByTestId('predict-stake-field')).not.toBeInTheDocument()

    fireEvent.click(screen.getByTestId('predict-preset-50000'))
    expect(screen.getByTestId('predict-stake-input')).toHaveValue('50,000')
    fireEvent.change(screen.getByTestId('predict-stake-input'), { target: { value: '30000' } })
    expect(screen.getByTestId('predict-stake-input')).toHaveValue('30,000')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Review prediction' })).toBeEnabled())
  })

  it('opens a prediction as a panel over the market and closes it with Escape', async () => {
    const pubkey = toXOnlySignerHex('02'.repeat(33).slice(0, 66))
    writePredictPositions('bitcoin', pubkey, [
      {
        id: 'pos-1',
        network: 'bitcoin',
        mode: 'demo',
        kind: 2,
        strikeCents: '6500000',
        stakeSats: '25000',
        payoutSats: '47500',
        multiplier: 1.9,
        expiry: openWindow + 270,
        deadline: openWindow + 240,
        exit: 605184,
        voidAfter: 86400,
        fallbackDelay: 605184,
        finalExitDelay: 691200,
        holderAddress: 'ark1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq',
        holderPubkey: pubkey,
        deskName: 'COINFLIP (Demo)',
        deskPkHex: '0'.repeat(64),
        backupPkHex: '1'.repeat(64),
        oraclePkHex: '2'.repeat(64),
        intentAddress: '',
        vaultAddress: 'ark1vlt1234',
        phase: 'filled',
        refundable: false,
        createdAt: openWindow - 10,
      },
    ])
    renderPredict()
    await waitFor(() => expect(screen.getByTestId('predict-spot-price')).toHaveTextContent('$65,000.00'))

    fireEvent.click(await screen.findByTestId('predict-pos-pos-1'))
    expect(await screen.findByTestId('predict-position-panel')).toBeInTheDocument()
    expect(screen.getByTestId('predict-desk')).toBeInTheDocument()

    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByTestId('predict-position-panel')).not.toBeInTheDocument())
  })
})
