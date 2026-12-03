import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import DesktopWalletShell from '../../../components/DesktopWalletShell'
import type { UseSovereignResult } from '../../../hooks/useSovereign'
import type { FirmQuote, OptionTerms, SurfacePoint } from '../../../lib/sovereign/adapter'
import { getSovereignConfig } from '../../../lib/sovereign/config'
import type { WalletSovereignPosition } from '../../../lib/sovereign/storage'
import { AspContext } from '../../../providers/asp'
import { ConfigContext } from '../../../providers/config'
import { NavigationContext, Pages } from '../../../providers/navigation'
import { OptionsContext } from '../../../providers/options'
import { WalletContext } from '../../../providers/wallet'
import FirmQuoteSheet from '../../../screens/Wallet/Sovereign/FirmQuoteSheet'
import Sovereign from '../../../screens/Wallet/Sovereign/Index'
import PositionDetail from '../../../screens/Wallet/Sovereign/PositionDetail'
import PositionsList from '../../../screens/Wallet/Sovereign/PositionsList'
import type { DealSnapshot } from '../../../screens/Wallet/Sovereign/StagedFlow'
import {
  mockAspContextValue,
  mockConfigContextValue,
  mockNavigationContextValue,
  mockOptionsContextValue,
  mockWalletContextValue,
} from '../mocks'

const SAMPLE_EXPIRY = Math.floor(Date.now() / 1000) + 30 * 86_400

const SAMPLE_SURFACE: SurfacePoint[] = [
  { expiry: SAMPLE_EXPIRY, strike: 80_000, call: false, mark: 0.02, iv: 0.6 },
  { expiry: SAMPLE_EXPIRY, strike: 90_000, call: false, mark: 0.04, iv: 0.58 },
  { expiry: SAMPLE_EXPIRY, strike: 95_000, call: false, mark: 0.06, iv: 0.56 },
  { expiry: SAMPLE_EXPIRY, strike: 100_000, call: true, mark: 0.05, iv: 0.55 },
  { expiry: SAMPLE_EXPIRY, strike: 112_000, call: true, mark: 0.025, iv: 0.56 },
  { expiry: SAMPLE_EXPIRY, strike: 115_000, call: true, mark: 0.02, iv: 0.57 },
  { expiry: SAMPLE_EXPIRY, strike: 120_000, call: true, mark: 0.015, iv: 0.58 },
]

let mockHookState: UseSovereignResult

vi.mock('../../../hooks/useSovereign', () => ({
  useSovereign: () => mockHookState,
}))

function buildHookState(overrides: Partial<UseSovereignResult> = {}): UseSovereignResult {
  const baseConfig = getSovereignConfig('bitcoin')
  return {
    config: baseConfig,
    ready: true,
    sovereignAddress: 'ark1baselineaddress',
    sovereignPkScript: `5120${'aa'.repeat(32)}`,
    signerPubkey: 'aa'.repeat(32),
    addressError: null,
    spotCents: 10_000_000,
    surface: SAMPLE_SURFACE,
    surfaceLoading: false,
    surfaceUnavailable: false,
    positions: [],
    activeCount: 0,
    refreshPositions: vi.fn(async () => undefined),
    requestQuotes: vi.fn(async () => ({ quotes: [], refusalCodes: ['no_answer' as const], note: '' })),
    fundQuote: vi.fn(),
    cancelPosition: vi.fn(),
    settlePosition: vi.fn(),
    refundVoidPosition: vi.fn(),
    reboardPosition: vi.fn(),
    forgetPosition: vi.fn(async () => ({ removed: true })),
    ...overrides,
  }
}

function makePos(overrides: Partial<WalletSovereignPosition> = {}): WalletSovereignPosition {
  const now = Math.floor(Date.now() / 1000)
  return {
    network: 'bitcoin',
    rfqId: 'pos-1',
    desk: 'MainDesk',
    deskPubkey: '11'.repeat(32),
    validUntil: now + 60,
    side: 0,
    kind: 0,
    strike: '11500000',
    limit: '0',
    collateral: '10000000',
    premium: '250000',
    expiry: SAMPLE_EXPIRY,
    deadline: now + 300,
    exit: 605_184,
    voidAfter: 86_400,
    fallbackDelay: 605_184,
    finalExitDelay: 691_200,
    writerPubkey: 'aa'.repeat(32),
    writerPkScript: `5120${'aa'.repeat(32)}`,
    holderPubkey: '11'.repeat(32),
    holderPkScript: `5120${'11'.repeat(32)}`,
    oraclePubkey: '33'.repeat(32),
    backupPubkey: '44'.repeat(32),
    intentAddress: 'ark1intent',
    vaultAddress: 'ark1vault',
    userAddress: 'ark1user',
    userPubkey: 'aa'.repeat(32),
    userPkScript: `5120${'aa'.repeat(32)}`,
    sendSats: '10000000',
    status: 'active',
    refundable: false,
    createdAt: now - 3600,
    spotCents: '10000000',
    fundingTxid: 'fund-tx-1',
    fillTxid: 'fill-tx-1',
    refundTxid: '',
    vaultTxid: 'fill-tx-1',
    settleTxid: '',
    walletTxid: 'fund-tx-1',
    received: '',
    fixCents: '',
    unrolled: false,
    uri: '',
    notional: '10000000',
    ...overrides,
  }
}

function renderWithProviders(ui: JSX.Element, walletOverrides: Record<string, unknown> = {}) {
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
                balance: 20_000_000,
                availableBalance: 20_000_000,
                ...walletOverrides,
              }}
            >
              {ui}
            </WalletContext.Provider>
          </OptionsContext.Provider>
        </ConfigContext.Provider>
      </AspContext.Provider>
    </NavigationContext.Provider>,
  )
}

describe('Sovereign Options screens & navigation', () => {
  beforeEach(() => {
    mockHookState = buildHookState()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    cleanup()
  })

  it('hides Options in DesktopWalletShell by default without pins and shows it when enabled', () => {
    const navigate = vi.fn()
    const { unmount } = render(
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
    expect(screen.queryByTestId('desktop-nav-sovereign')).not.toBeInTheDocument()
    unmount()

    vi.stubEnv('VITE_SOVEREIGN_ENABLED', 'true')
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

    const navBtn = screen.getByTestId('desktop-nav-sovereign')
    expect(navBtn).toHaveTextContent('Options')
    fireEvent.click(navBtn)
    expect(navigate).toHaveBeenCalledWith(Pages.Sovereign)
  })

  it('displays an explicit warning banner when backupPubkey conflicts with desk or oracle key', () => {
    mockHookState = buildHookState({
      config: {
        ...getSovereignConfig('bitcoin'),
        enabled: true,
        rfqReady: false,
        configWarning: 'backup_key_conflict',
      },
    })
    renderWithProviders(<Sovereign />)
    expect(screen.getByTestId('sovereign-config-warning')).toBeInTheDocument()
  })

  it('shows preview banner in indicative-only mode, walks Earn Capped upside to DealView, scrubs PayoffChart, and opens sectioned TermSheetModal', () => {
    renderWithProviders(<Sovereign />)

    expect(screen.getByTestId('sovereign-preview-banner')).toBeInTheDocument()

    // Enter Capped upside flow (Earn -> shows Max chip).
    fireEvent.click(screen.getByTestId('sovereign-pick-cap'))
    expect(screen.getByTestId('sovereign-flow-cap')).toBeInTheDocument()
    expect(screen.getByTestId('sovereign-chip-max')).toBeInTheDocument()

    // Step 1 (amount) -> Step 2 (date) -> Step 3 (cap) -> DealView.
    fireEvent.click(screen.getByTestId('sovereign-flow-continue'))
    fireEvent.click(screen.getByTestId('sovereign-flow-continue'))
    fireEvent.click(screen.getByTestId('sovereign-flow-continue'))

    expect(screen.getByTestId('sovereign-deal-view')).toBeInTheDocument()
    // Preview mode keeps "Get a firm price" disabled even after checking acknowledgment.
    fireEvent.click(screen.getByTestId('sovereign-risk-ack'))
    expect(screen.getByTestId('sovereign-get-firm-price')).toBeDisabled()
    expect(screen.getByTestId('sovereign-indicative-disabled-note')).toBeInTheDocument()

    // Scrub PayoffChart with ArrowRight keyboard key.
    const slider = screen.getByRole('slider')
    const beforePrice = screen.getByTestId('sovereign-chart-price').textContent
    fireEvent.keyDown(slider, { key: 'ArrowRight' })
    expect(screen.getByTestId('sovereign-chart-price').textContent).not.toBe(beforePrice)

    // Open sectioned TermSheetModal and switch tabs.
    fireEvent.click(screen.getByTestId('sovereign-open-terms'))
    expect(screen.getByTestId('sovereign-term-sheet')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('sovereign-terms-tab-terms'))
    expect(screen.getByText('Vault collateral')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('sovereign-terms-tab-settle'))
    expect(screen.getByText(/08:00 UTC/i)).toBeInTheDocument()
  })

  it('omits the Max chip on Protect and displays Deribit-unavailable notice on DealView when surface is absent', () => {
    mockHookState = buildHookState({
      surface: null,
      surfaceUnavailable: true,
    })

    renderWithProviders(<Sovereign />)

    fireEvent.click(screen.getByTestId('sovereign-tab-protect'))
    expect(screen.getByTestId('sovereign-flow-protect')).toBeInTheDocument()
    expect(screen.queryByTestId('sovereign-chip-max')).not.toBeInTheDocument()

    // Advance Protect's 4 steps into DealView.
    fireEvent.click(screen.getByTestId('sovereign-flow-continue'))
    fireEvent.click(screen.getByTestId('sovereign-flow-continue'))
    fireEvent.click(screen.getByTestId('sovereign-flow-continue'))
    fireEvent.click(screen.getByTestId('sovereign-flow-continue'))

    expect(screen.getByTestId('sovereign-surface-unavailable')).toBeInTheDocument()
  })

  it('renders FirmQuoteSheet non-dismissable during send, warns on >20% drift, and checks firm balance', async () => {
    const now = Math.floor(Date.now() / 1000)
    const terms: OptionTerms = {
      side: 0,
      kind: 0,
      strike: 11_500_000,
      limit: 0,
      floor: 0,
      collateral: 10_000_000n,
      notional: 10_000_000n,
      expiry: SAMPLE_EXPIRY,
    }
    const snapshot: DealSnapshot = {
      flow: 'cap',
      picks: { amount: 10_000_000n, days: 30, near: 15, far: 30 },
      terms,
      indicative: { premium: 200_000n, vol: 0.55 },
      spotCents: 10_000_000,
      surfaceUnavailable: false,
      createdAt: now,
    }
    const quote: FirmQuote = {
      rfqId: 'firm-1',
      desk: 'AlphaDesk',
      deskPubkey: '11'.repeat(32),
      validUntil: now + 55,
      side: 0,
      kind: 0,
      strike: '11500000',
      limit: '0',
      collateral: '10000000',
      premium: '140000', // 30% below 200_000 estimate -> triggers >20% drift warning!
      expiry: SAMPLE_EXPIRY,
      deadline: now + 300,
      exit: 605_184,
      voidAfter: 86_400,
      fallbackDelay: 605_184,
      finalExitDelay: 691_200,
      writerPubkey: 'aa'.repeat(32),
      writerPkScript: `5120${'aa'.repeat(32)}`,
      holderPubkey: '11'.repeat(32),
      holderPkScript: `5120${'11'.repeat(32)}`,
      oraclePubkey: '33'.repeat(32),
      backupPubkey: '44'.repeat(32),
      intentAddress: 'ark1intent',
      vaultAddress: 'ark1vault',
      userAddress: 'ark1user',
      userPubkey: 'aa'.repeat(32),
      userPkScript: `5120${'aa'.repeat(32)}`,
      sendSats: '10000000',
    }

    let resolveFund!: (p: WalletSovereignPosition) => void
    const onFundQuote = vi.fn(
      () =>
        new Promise<WalletSovereignPosition>((resolve) => {
          resolveFund = resolve
        }),
    )
    const onFunded = vi.fn()
    const onClose = vi.fn()

    renderWithProviders(
      <FirmQuoteSheet
        isOpen
        snapshot={snapshot}
        onClose={onClose}
        onRequestQuotes={vi.fn(async () => ({ quotes: [quote], refusalCodes: [], note: '' }))}
        onFundQuote={onFundQuote}
        onFunded={onFunded}
      />,
      { availableBalance: 20_000_000, balance: 20_000_000 },
    )

    await waitFor(() => {
      expect(screen.getByTestId('sovereign-firm-figure')).toBeInTheDocument()
    })
    expect(screen.getByTestId('sovereign-drift-warning')).toBeInTheDocument()

    // Click Confirm -> funding becomes true -> Cancel disabled and sheet marked non-dismissable!
    fireEvent.click(screen.getByTestId('sovereign-confirm-send'))
    expect(screen.getByTestId('sovereign-firm-quote-sheet')).toHaveAttribute('data-funding', 'true')
    expect(screen.getByTestId('sovereign-quote-cancel')).toBeDisabled()

    const settledPos = makePos({ rfqId: 'firm-1' })
    resolveFund(settledPos)
    await waitFor(() => {
      expect(onFunded).toHaveBeenCalledWith(settledPos)
    })
  })

  it('renders recovered kind 3 Upside, legacy V1 kind 2 Put Spread, OTM Protect ($0 payout), and in-flight PositionDetail', () => {
    const recoveredKind3 = makePos({ rfqId: 'rec-3', side: 1, kind: 3, status: 'active', desk: '' })
    const legacyKind2 = makePos({ rfqId: 'rec-2', side: 0, kind: 2, status: 'active', desk: '' })
    const otmProtect = makePos({
      rfqId: 'otm-1',
      side: 1,
      kind: 1,
      status: 'settled',
      received: '0',
      fixCents: '10500000',
    })

    const onSelect = vi.fn()
    const { unmount } = renderWithProviders(
      <PositionsList positions={[recoveredKind3, legacyKind2, otmProtect]} onBack={vi.fn()} onSelect={onSelect} />,
    )

    expect(screen.getByTestId('sovereign-pos-rec-3')).toHaveTextContent(/Upside/)
    expect(screen.getByTestId('sovereign-pos-rec-2')).toHaveTextContent(/Put spread \(Earn\)/)
    expect(screen.getByTestId('sovereign-pos-otm-1')).toHaveTextContent('Settled ($0 payout)')
    unmount()

    const now = Math.floor(Date.now() / 1000)
    const inFlightPos = makePos({
      rfqId: 'inflight-1',
      status: 'sending',
      sendAttemptedAt: now - 10,
      walletTxid: '',
      fundingTxid: '',
      fillTxid: '',
    })

    renderWithProviders(
      <PositionDetail
        position={inFlightPos}
        spotCents={10_000_000}
        nowSec={now}
        onBack={vi.fn()}
        onCancel={vi.fn()}
        onSettle={vi.fn()}
        onRefundVoid={vi.fn()}
        onReboard={vi.fn()}
        onForget={vi.fn()}
      />,
    )

    expect(screen.getByTestId('sovereign-in-flight-notice')).toHaveTextContent(/Checking whether your transfer landed/i)
  })
})
