import { toXOnlySignerHex } from '@arkade-os/sdk'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openContractOnArrival, takeRequestedContract } from '../../../components/Contract'
import DesktopWalletShell from '../../../components/DesktopWalletShell'
import { usePredict } from '../../../hooks/usePredict'
import { OperatorContext } from '../../../providers/operator'
import { ConfigContext } from '../../../providers/config'
import { NavigationContext, Pages } from '../../../providers/navigation'
import { OptionsContext } from '../../../providers/options'
import { WalletContext } from '../../../providers/wallet'
import FirmPrice from '../../../screens/Wallet/Predict/FirmPrice'
import Predict from '../../../screens/Wallet/Predict/Index'
import PredictChart from '../../../screens/Wallet/Predict/PredictChart'
import Track from '../../../screens/Wallet/Predict/Track'
import { predictRow, predictStatus } from '../../../screens/Wallet/Predict/rows'
import { PredictFundingUncertain, type PredictQuote } from '../../../lib/predict/engine'
import { writePredictPositions, type PredictPosition } from '../../../lib/predict/storage'
import {
  mockOperatorContextValue,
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

// Thirty seconds after a window opens, so it is open and its price to beat is set.
const openWindow = Math.ceil(Date.now() / 1000 / 300) * 300 + 30
const holderPubkey = () => toXOnlySignerHex('02'.repeat(33).slice(0, 66))

function position(overrides: Partial<PredictPosition> = {}): PredictPosition {
  return {
    id: 'pos-1',
    network: 'bitcoin',
    mode: 'live',
    kind: 2,
    strikeCents: '6500000',
    stakeSats: '25000',
    payoutSats: '47500',
    multiplier: 1.9,
    expiry: openWindow + 270,
    deadline: openWindow + 240,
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
    createdAt: openWindow - 10,
    ...overrides,
  }
}

function quote(overrides: Partial<PredictQuote> = {}): PredictQuote {
  return {
    rfqId: 'rfq-1',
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
    expiry: openWindow + 270,
    exit: 605_184,
    voidAfter: 86_400,
    fallbackDelay: 605_184,
    finalExitDelay: 691_200,
    oraclePkHex: '2'.repeat(64),
    intentAddress: 'ark1intent',
    vaultAddress: 'ark1vault',
    ...overrides,
  }
}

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
  },
) {
  const svcWallet = {
    ...mockSvcWallet,
    getAddress: () => Promise.resolve('ark1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq'),
  }
  return render(
    <NavigationContext.Provider value={mockNavigationContextValue}>
      <OperatorContext.Provider
        value={{
          ...mockOperatorContextValue,
          operatorInfo: { ...mockOperatorContextValue.operatorInfo, network: 'bitcoin' },
        }}
      >
        <ConfigContext.Provider value={mockConfigContextValue as any}>
          <OptionsContext.Provider value={mockOptionsContextValue as any}>
            <WalletContext.Provider
              value={{
                ...mockWalletContextValue,
                balance,
                availableBalance: overrides?.availableBalance ?? balance,
                balanceBreakdown: overrides?.balanceBreakdown,
                svcWallet: svcWallet as any,
                wallet: { ...mockWalletContextValue.wallet, pubkey: '02'.repeat(33).slice(0, 66) },
              }}
            >
              <Predict />
            </WalletContext.Provider>
          </OptionsContext.Provider>
        </ConfigContext.Provider>
      </OperatorContext.Provider>
    </NavigationContext.Provider>,
  )
}

const marketLoaded = () =>
  waitFor(() => expect(screen.getByTestId('predict-spot-price')).toHaveTextContent('$65,000.00'))
const firmButton = () => screen.getByTestId('predict-firm-btn')

describe('Predict', () => {
  beforeEach(() => {
    mockDemoMode = true
    localStorage.clear()
    localStorage.setItem('arkade-predict-intro-v1', '1')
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
        <OperatorContext.Provider
          value={{
            ...mockOperatorContextValue,
            operatorInfo: { ...mockOperatorContextValue.operatorInfo, network: 'bitcoin' },
          }}
        >
          <OptionsContext.Provider value={mockOptionsContextValue as any}>
            <DesktopWalletShell logoVisible page={Pages.Wallet} />
          </OptionsContext.Provider>
        </OperatorContext.Provider>
      </NavigationContext.Provider>,
    )
    fireEvent.click(screen.getByTestId('desktop-nav-predict'))
    expect(navigate).toHaveBeenCalledWith(Pages.Predict)
  })

  it('opens the intro on the first visit only', async () => {
    localStorage.removeItem('arkade-predict-intro-v1')
    const first = renderPredict()
    expect(await screen.findByTestId('predict-intro')).toHaveTextContent('Predict Bitcoin’s next move')
    fireEvent.click(screen.getByTestId('predict-intro-start'))
    expect(localStorage.getItem('arkade-predict-intro-v1')).toBe('1')
    first.unmount()
    renderPredict()
    expect(screen.queryByTestId('predict-intro')).not.toBeInTheDocument()
  })

  it('renders Choose, the close picker and the firm price with the same figures', async () => {
    renderPredict()
    await marketLoaded()

    const higher = screen.getByTestId('predict-call-higher')
    expect(higher).toHaveAttribute('aria-checked', 'true')
    expect(higher).toHaveTextContent(/Higher[\d.]+×/)
    expect(screen.getByTestId('predict-call-lower')).toHaveTextContent(/Lower[\d.]+×/)
    const payout = screen.getByTestId('predict-call-note').textContent!.match(/([\d,]+ sats) if right/)![1]!
    expect(screen.getByTestId('predict-stake-field')).toHaveTextContent('You stake25,000 sats')
    expect(screen.getByTestId('predict-close-field')).toHaveTextContent(/Closes at\d\d:\d\d( [AP]M)? in \d:\d\d/)
    expect(screen.getByTestId('predict-lose-line')).toHaveTextContent('The 25,000 sats you stake. Never more.')

    fireEvent.click(screen.getByTestId('predict-close-field'))
    const options = await screen.findAllByRole('radio', { name: /in \d:\d\d/ })
    expect(options.length).toBeGreaterThan(1)
    expect(options[0]).toHaveAttribute('aria-checked', 'true')
    expect(options[0]).toHaveTextContent(`${payout} if right`)
    fireEvent.click(options[0]!)

    await waitFor(() => expect(firmButton()).toBeEnabled())
    fireEvent.click(firmButton())
    const sheet = await screen.findByTestId('contract-firm-sheet')
    expect(await within(sheet).findByTestId('contract-firm-figure')).toHaveTextContent(payout)
    expect(sheet).toHaveTextContent('Higher than $65,000.00 at')
    expect(sheet).toHaveTextContent('staking 25,000 sats.')
    expect(within(sheet).getByTestId('contract-firm-ack').closest('label')).toHaveTextContent(
      /I understand I lose the 25,000 sats I stake if Bitcoin closes at or below \$65,000\.00 at/,
    )
    expect(within(sheet).getByTestId('contract-firm-confirm')).toHaveTextContent('Stake 25,000 sats in the demo')
  })

  it('places a demo prediction and tracks it', async () => {
    renderPredict()
    await marketLoaded()

    fireEvent.click(screen.getByTestId('predict-call-lower'))
    expect(screen.getByTestId('predict-call-lower')).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(screen.getByTestId('predict-stake-field'))
    fireEvent.click(await screen.findByTestId('predict-preset-50000'))
    expect(screen.getByTestId('predict-stake-field')).toHaveTextContent('50,000 sats')

    await waitFor(() => expect(firmButton()).toBeEnabled())
    fireEvent.click(firmButton())
    await screen.findByTestId('contract-firm-figure')
    const confirm = screen.getByTestId('contract-firm-confirm')
    expect(confirm).toBeDisabled()
    fireEvent.click(screen.getByTestId('contract-firm-ack'))
    expect(confirm).toBeEnabled()
    fireEvent.click(confirm)

    const status = await screen.findByTestId('predict-track-status')
    expect(status).toHaveTextContent('Waiting for the desk')
    expect(screen.getByTestId('predict-track')).toHaveTextContent('Lower than $65,000.00')
    expect(screen.getByTestId('predict-track')).toHaveTextContent('50,000 sats staked · Demo')
    expect(screen.getByText('Nothing to do. It settles on its own.')).toBeInTheDocument()
  })

  it('refuses a stake below the minimum', async () => {
    renderPredict()
    await marketLoaded()

    fireEvent.click(screen.getByTestId('predict-stake-field'))
    for (const key of ['5', '0', '0', '0']) fireEvent.click(await screen.findByTestId(`keyboard-${key}`))
    fireEvent.click(screen.getByTestId('save-amount'))

    expect(screen.getByRole('alert')).toHaveTextContent('The least you can stake is 25,000 sats.')
    expect(firmButton()).toBeDisabled()
  })

  it('refuses a stake above the maximum', async () => {
    renderPredict()
    await marketLoaded()

    fireEvent.click(screen.getByTestId('predict-stake-field'))
    for (const key of ['2', '0', '0', '0', '0', '0']) fireEvent.click(await screen.findByTestId(`keyboard-${key}`))
    fireEvent.click(screen.getByTestId('save-amount'))

    expect(screen.getByRole('alert')).toHaveTextContent('The most you can stake is 100,000 sats.')
    expect(firmButton()).toBeDisabled()
  })

  it('offers to add Bitcoin when the wallet holds less than the stake', async () => {
    mockDemoMode = false
    const navigate = vi.spyOn(mockNavigationContextValue, 'navigate')
    renderPredict(10_000)
    await marketLoaded()

    expect(screen.getByTestId('predict-stake-error')).toHaveTextContent(/.+/)
    expect(screen.queryByTestId('predict-firm-btn')).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId('contract-add-bitcoin'))
    expect(navigate).toHaveBeenCalledWith(Pages.ReceiveQRCode)
    navigate.mockRestore()
  })

  it('explains when balance is temporarily settling instead of showing bare Insufficient funds', async () => {
    mockDemoMode = false
    renderPredict(70_000, {
      availableBalance: 20_000,
      balanceBreakdown: { pendingSettlement: 50_000, contractLocked: 0, reserved: 0, recoverable: 0, boarding: 0 },
    })
    await marketLoaded()

    expect(screen.getByRole('alert')).toHaveTextContent('Only 20,000 sats available right now (50,000 sats settling).')
    expect(firmButton()).toBeDisabled()
  })

  it('settles a past-expiry filled position on mount and lists it as ended', async () => {
    writePredictPositions('bitcoin', holderPubkey(), [
      position({
        id: 'past-filled-1',
        mode: 'demo',
        strikeCents: '6400000',
        expiry: openWindow - 600,
        createdAt: openWindow - 900,
      }),
    ])
    renderPredict()
    await marketLoaded()

    fireEvent.click(screen.getByRole('button', { name: 'Your contracts' }))
    fireEvent.click(await screen.findByRole('radio', { name: 'Ended 1' }))
    const row = await screen.findByTestId('contract-row-past-filled-1')
    expect(row).toHaveTextContent('Higher than $64,000.00')
    expect(row).toHaveTextContent('Settled')

    fireEvent.click(row)
    expect(await screen.findByTestId('predict-track-status')).toHaveTextContent('Settled, you got 47,500 sats')
    expect(screen.getByTestId('predict-track-results')).toHaveTextContent('Closed at$65,000.00')
  })

  it('opens the contract Home asked for', async () => {
    writePredictPositions('bitcoin', holderPubkey(), [position({ mode: 'demo' })])
    openContractOnArrival('pos-1')
    renderPredict()

    expect(await screen.findByTestId('predict-track-status')).toHaveTextContent(/Open, closes in 4:\d\d/)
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
      <OperatorContext.Provider
        value={{
          ...mockOperatorContextValue,
          operatorInfo: { ...mockOperatorContextValue.operatorInfo, network: 'bitcoin' },
        }}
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
      </OperatorContext.Provider>,
    )

    await waitFor(() => expect(captured?.holderAddress).toBeTruthy())
    await act(async () => {
      await captured!.fundQuote(quote({ validUntil: openWindow + 30, expiry: openWindow + 300 }))
    })

    expect(send).toHaveBeenCalledWith({ address: 'ark1intent', amount: 25_000 })
    expect(reloadWallet).toHaveBeenCalledTimes(1)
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
      expect(container.querySelector('svg path.predict-chart__price')?.getAttribute('d')?.split(' ')).toHaveLength(3)
    } finally {
      widthSpy.mockRestore()
      heightSpy.mockRestore()
    }
  })
})

describe('Predict firm price', () => {
  afterEach(cleanup)

  const renderFirm = (props: Partial<Parameters<typeof FirmPrice>[0]> = {}) => {
    const all = {
      isOpen: true,
      onClose: vi.fn(),
      kind: 2 as const,
      lineCents: 6_500_000,
      expiry: openWindow + 270,
      stakeSats: 25_000n,
      demoMode: false,
      nowSec: openWindow,
      requestQuote: vi.fn(async () => ({ quotes: [quote()], note: '' })),
      fundQuote: vi.fn(),
      onPlaced: vi.fn(),
      ...props,
    }
    const view = render(<FirmPrice {...all} />)
    return { ...all, rerender: (next: Partial<typeof all>) => view.rerender(<FirmPrice {...all} {...next} />) }
  }

  it('holds the desk’s price, then offers a new one once it expires', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(openWindow * 1000)
    try {
      const firm = renderFirm()
      expect(await screen.findByTestId('contract-firm-figure')).toHaveTextContent('47,500 sats')
      expect(screen.getByText('0:25')).toBeInTheDocument()
      expect(screen.getByTestId('contract-firm-confirm')).toHaveTextContent('Stake 25,000 sats')

      firm.rerender({ nowSec: openWindow + 26 })
      expect(await screen.findByTestId('contract-firm-expired')).toHaveTextContent(
        'That price expired. Nothing was sent.',
      )
      fireEvent.click(screen.getByTestId('contract-firm-retry'))
      await waitFor(() => expect(firm.requestQuote).toHaveBeenCalledTimes(2))
    } finally {
      vi.useRealTimers()
    }
  })

  it('says plainly why the desk refused, and the CTA changes the close', async () => {
    const firm = renderFirm({ requestQuote: vi.fn(async () => ({ quotes: [], note: 'no_answer' })) })
    expect(await screen.findByTestId('contract-firm-refused')).toHaveTextContent(
      'The desk didn’t answer. Nothing was sent. Pick a later close.',
    )
    fireEvent.click(screen.getByTestId('contract-firm-refused-cta'))
    expect(firm.onClose).toHaveBeenCalled()
  })

  it('shows a funding error under the held price and keeps it', async () => {
    renderFirm({ fundQuote: vi.fn(async () => Promise.reject(new Error('Wallet is not ready'))) })
    await screen.findByTestId('contract-firm-figure')
    fireEvent.click(screen.getByTestId('contract-firm-ack'))
    fireEvent.click(screen.getByTestId('contract-firm-confirm'))
    expect(await screen.findByText('Wallet is not ready')).toBeInTheDocument()
    expect(screen.getByTestId('contract-firm-figure')).toHaveTextContent('47,500 sats')
  })

  it('navigates to the open position on PredictFundingUncertain instead of re-arming Confirm', async () => {
    const openPos = position({ id: 'rfq-1', phase: 'open' })
    const fundQuote = vi.fn(async () => {
      throw new PredictFundingUncertain(openPos, new Error('network timeout'))
    })
    const firm = renderFirm({ fundQuote })
    await screen.findByTestId('contract-firm-figure')
    fireEvent.click(screen.getByTestId('contract-firm-ack'))
    fireEvent.click(screen.getByTestId('contract-firm-confirm'))

    await waitFor(() => expect(firm.onPlaced).toHaveBeenCalledWith(openPos))
    expect(fundQuote).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('network timeout')).not.toBeInTheDocument()
  })

  it('stays locked through expiry and window rollover while funding, and prevents same-tick double confirm', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(openWindow * 1000)
    try {
      let rejectFund!: (err: Error) => void
      const fundQuote = vi.fn(
        () =>
          new Promise<PredictPosition>((_, reject) => {
            rejectFund = reject
          }),
      )
      const firm = renderFirm({ fundQuote })
      expect(await screen.findByTestId('contract-firm-figure')).toHaveTextContent('47,500 sats')
      // Clamped progressbar when nowSec trails fetch time by 1s
      firm.rerender({ nowSec: openWindow - 1 })
      const bar = screen.getByRole('progressbar')
      expect(Number(bar.getAttribute('aria-valuenow'))).toBeLessThanOrEqual(Number(bar.getAttribute('aria-valuemax')))

      fireEvent.click(screen.getByTestId('contract-firm-ack'))
      const confirm = screen.getByTestId('contract-firm-confirm')
      act(() => {
        confirm.click()
        confirm.click()
      })
      expect(fundQuote).toHaveBeenCalledTimes(1)

      // Both countdown expiry and a 5-minute window rollover while funding must keep the sheet busy (not expired/refetching)
      firm.rerender({ nowSec: openWindow + 30, expiry: openWindow + 570 })
      expect(screen.queryByTestId('contract-firm-expired')).not.toBeInTheDocument()
      expect(firm.requestQuote).toHaveBeenCalledTimes(1)

      // A failure after validUntil has passed still surfaces its error on the expired state
      await act(async () => rejectFund(new Error('Transfer rejected')))
      expect(await screen.findByTestId('contract-firm-expired')).toBeInTheDocument()
      expect(screen.getByText('Transfer rejected')).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('Predict tracking', () => {
  afterEach(cleanup)

  it('maps every stored phase onto one status', () => {
    const now = openWindow
    expect(predictStatus(position({ phase: 'open' }), now)).toBe('waiting')
    expect(predictStatus(position({ phase: 'funded' }), now)).toBe('waiting')
    expect(predictStatus(position(), now)).toBe('open')
    expect(predictStatus(position({ expiry: now - 10 }), now)).toBe('settling')
    expect(predictStatus(position({ expiry: now - 90_000 }), now)).toBe('action')
    expect(predictStatus(position({ phase: 'expired', refundable: true }), now)).toBe('action')
    expect(predictStatus(position({ phase: 'expired' }), now)).toBe('returned')
    expect(predictStatus(position({ phase: 'refunded' }), now)).toBe('returned')
    expect(predictStatus(position({ phase: 'refunded', refundable: true }), now)).toBe('returned')
    expect(predictStatus(position({ phase: 'settled', userPayoutSats: '0' }), now)).toBe('settled')
    expect(predictRow(position(), now)).toMatchObject({ id: 'pos-1', status: 'open', endsAt: openWindow + 270 })
  })

  const renderTrack = (pos: PredictPosition, priceCents: number | null = null) => {
    const handlers = {
      onCancel: vi.fn(async (p: PredictPosition) => ({ ...p, phase: 'refunded' as const })),
      onSettle: vi.fn(async (p: PredictPosition) => ({ position: p, result: 'unfixed' })),
      onRefundVoid: vi.fn(async (p: PredictPosition) => ({ position: p, result: 'refunded' })),
    }
    render(<Track position={pos} priceCents={priceCents} nowSec={openWindow} {...handlers} />)
    return handlers
  }

  it('says where an open prediction stands at today’s price', () => {
    renderTrack(position(), 6_480_000)
    expect(screen.getByTestId('predict-track-status')).toHaveTextContent(
      'Open, closes in 4:30Bitcoin is $64,800.00, $200 below your price. A close here loses 25,000 sats.',
    )
  })

  it('takes back an expired stake with cancel', async () => {
    const pos = position({ phase: 'expired', refundable: true })
    const { onCancel } = renderTrack(pos)
    expect(screen.getByTestId('predict-track-status')).toHaveTextContent('Action needed')
    fireEvent.click(screen.getByRole('button', { name: 'Take back 25,000 sats' }))
    await waitFor(() => expect(onCancel).toHaveBeenCalledWith(pos))
  })

  it('takes back a vault past its void window with the void refund', async () => {
    const pos = position({ expiry: openWindow - 90_000 })
    const { onRefundVoid } = renderTrack(pos)
    fireEvent.click(screen.getByRole('button', { name: 'Take back 25,000 sats' }))
    await waitFor(() => expect(onRefundVoid).toHaveBeenCalledWith(pos))
  })

  it('offers Settle now once the close is past and reports an unpublished price', async () => {
    const pos = position({ expiry: openWindow - 120 })
    const { onSettle } = renderTrack(pos)
    expect(screen.getByTestId('predict-track-status')).toHaveTextContent('Settling')
    fireEvent.click(screen.getByTestId('predict-settle'))
    await waitFor(() => expect(onSettle).toHaveBeenCalledWith(pos))
    expect(await screen.findByText('No closing price was published for this close.')).toBeInTheDocument()
  })

  it('shows a loss as settled, with the result in place of the disclosure', () => {
    renderTrack(position({ phase: 'settled', userPayoutSats: '0', settleCents: '6400000' }))
    expect(screen.getByTestId('predict-track-status')).toHaveTextContent('Settled, you lost 25,000 sats')
    expect(screen.getByTestId('predict-track-status')).not.toHaveAttribute('aria-live')
    expect(screen.getByTestId('predict-track-results')).toHaveTextContent('You gotNothing')
  })

  it('shows a settled position without settleCents as settled, and a refunded one as returned', async () => {
    const { unmount } = render(
      <Track
        position={position({ phase: 'settled', userPayoutSats: '47500', settleCents: undefined })}
        priceCents={null}
        nowSec={openWindow}
        onCancel={vi.fn()}
        onSettle={vi.fn()}
        onRefundVoid={vi.fn()}
      />,
    )
    expect(screen.getByTestId('predict-track-status')).toHaveTextContent('Settled, you got 47,500 sats')
    expect(screen.getByTestId('predict-track-status')).not.toHaveTextContent(/not filled/i)
    unmount()

    // as in the base build, a refunded prediction offers no take back, even with a second deposit waiting
    renderTrack(position({ phase: 'refunded', refundable: true }))
    expect(screen.getByTestId('predict-track-status')).not.toHaveTextContent('Action needed')
    expect(screen.queryByTestId('predict-take-back')).not.toBeInTheDocument()
  })

  it('supports keyboard arrow navigation on Choice radio groups and scopes arrival handoff by feature', async () => {
    openContractOnArrival('sov-1', 'sovereign')
    renderPredict()
    await marketLoaded()
    // Predict must not consume a Sovereign arrival request
    expect(takeRequestedContract('sovereign')).toBe('sov-1')

    const higher = screen.getByTestId('predict-call-higher')
    const lower = screen.getByTestId('predict-call-lower')
    expect(higher).toHaveAttribute('tabindex', '0')
    expect(lower).toHaveAttribute('tabindex', '-1')
    higher.focus()
    fireEvent.keyDown(higher, { key: 'ArrowRight' })
    expect(lower).toHaveAttribute('aria-checked', 'true')
    expect(lower).toHaveAttribute('tabindex', '0')
    expect(higher).toHaveAttribute('tabindex', '-1')
  })
})

describe('Predict on a desktop window', () => {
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

  it('types the stake in place, beside the contracts pane', async () => {
    renderPredict()
    await marketLoaded()

    expect(screen.getByTestId('contract-pane')).toHaveTextContent('No contracts yet')
    fireEvent.click(screen.getByTestId('predict-stake-field'))
    fireEvent.click(await screen.findByTestId('predict-preset-50000'))
    expect(screen.getByTestId('predict-stake-field')).toHaveTextContent('50,000 sats')

    fireEvent.click(screen.getByTestId('predict-stake-field'))
    fireEvent.change(await screen.findByTestId('predict-stake-input'), { target: { value: '30000' } })
    expect(screen.getByTestId('predict-stake-input')).toHaveValue('30,000')
    await waitFor(() => expect(firmButton()).toBeEnabled())
  })

  it('opens a position in the main column and moves the pane button to the header when hidden', async () => {
    writePredictPositions('bitcoin', holderPubkey(), [position({ mode: 'demo' })])
    renderPredict()
    await marketLoaded()

    fireEvent.click(await screen.findByTestId('contract-row-pos-1'))
    expect(await screen.findByTestId('predict-track')).toBeInTheDocument()
    expect(screen.getByTestId('contract-pane')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('contract-pane-toggle'))
    expect(screen.queryByTestId('contract-pane')).not.toBeInTheDocument()
    const showBtn = screen.getByRole('button', { name: 'Show your contracts, 1 open' })
    expect(showBtn).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(showBtn)
    expect(screen.getByTestId('contract-pane')).toBeInTheDocument()
  })

  it('still toggles the desktop contracts pane when localStorage throws (private mode)', async () => {
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError')
    })
    try {
      renderPredict()
      await marketLoaded()
      expect(screen.getByTestId('contract-pane')).toBeInTheDocument()
      fireEvent.click(screen.getByTestId('contract-pane-toggle'))
      expect(screen.queryByTestId('contract-pane')).not.toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Show your contracts, 0 open' }))
      expect(screen.getByTestId('contract-pane')).toBeInTheDocument()
    } finally {
      setItemSpy.mockRestore()
    }
  })
})
