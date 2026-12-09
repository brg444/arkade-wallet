import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import DesktopWalletShell from '../../../components/DesktopWalletShell'
import type { UseSovereignResult } from '../../../hooks/useSovereign'
import type { FirmQuote, OptionTerms, SurfacePoint } from '../../../lib/sovereign/adapter'
import { getSovereignConfig } from '../../../lib/sovereign/config'
import { getEarnProtectTab, setEarnProtectTab } from '../../../lib/sovereign/tab'
import type { WalletSovereignPosition } from '../../../lib/sovereign/storage'
import { AspContext } from '../../../providers/asp'
import { Language } from '../../../lib/types'
import { ConfigContext } from '../../../providers/config'
import { LanguageProvider } from '../../../providers/language'
import { NavigationContext, Pages } from '../../../providers/navigation'
import { OptionsContext } from '../../../providers/options'
import { WalletContext } from '../../../providers/wallet'
import Sovereign from '../../../screens/Wallet/Sovereign/Index'
import PositionDetail from '../../../screens/Wallet/Sovereign/PositionDetail'
import PositionsList from '../../../screens/Wallet/Sovereign/PositionsList'
import ReviewSheet from '../../../screens/Wallet/Sovereign/ReviewSheet'
import type { DealSnapshot } from '../../../screens/Wallet/Sovereign/model'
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
    setEarnProtectTab('earn')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    cleanup()
  })

  it('stays in English when the wallet is set to another language, while the wallet itself is translated', () => {
    render(
      <NavigationContext.Provider value={mockNavigationContextValue}>
        <AspContext.Provider
          value={{ ...mockAspContextValue, aspInfo: { ...mockAspContextValue.aspInfo, network: 'bitcoin' } }}
        >
          <ConfigContext.Provider
            value={
              {
                ...mockConfigContextValue,
                config: { ...mockConfigContextValue.config, language: Language.Spanish },
              } as any
            }
          >
            <LanguageProvider>
              <OptionsContext.Provider value={mockOptionsContextValue as any}>
                <WalletContext.Provider
                  value={{ ...mockWalletContextValue, balance: 20_000_000, availableBalance: 20_000_000 }}
                >
                  <Sovereign />
                </WalletContext.Provider>
              </OptionsContext.Provider>
            </LanguageProvider>
          </ConfigContext.Provider>
        </AspContext.Provider>
      </NavigationContext.Provider>,
    )
    expect(screen.getByText(/Lock Bitcoin until a date you choose and get paid today/)).toBeInTheDocument()
    expect(screen.getByTestId('sovereign-pick-carry')).toHaveTextContent('Sell downside protection')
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
    expect(screen.queryByTestId('desktop-nav-earn')).not.toBeInTheDocument()
    expect(screen.queryByTestId('desktop-nav-protect')).not.toBeInTheDocument()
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

    // Earn and Protect are entries of their own, never "Options"
    expect(screen.getByTestId('desktop-nav-earn')).toHaveTextContent('Earn')
    const protect = screen.getByTestId('desktop-nav-protect')
    expect(protect).toHaveTextContent('Protect')
    expect(screen.queryByText('Options')).not.toBeInTheDocument()
    fireEvent.click(protect)
    expect(navigate).toHaveBeenCalledWith(Pages.Sovereign)
    expect(getEarnProtectTab()).toBe('protect')
    setEarnProtectTab('earn')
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

  it('composes Sell your upside as one sentence: terms open their choices in place, the estimate follows, the deal opens with its tabs', () => {
    renderWithProviders(<Sovereign />)

    expect(screen.getByTestId('sovereign-preview-banner')).toBeInTheDocument()
    expect(screen.getByTestId('sovereign-pick-cap')).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByTestId('sovereign-pick-carry')).toHaveTextContent('Sell downside protection')
    expect(screen.queryByText(/APY|APR/)).not.toBeInTheDocument()

    const sentence = screen.getByTestId('sovereign-sentence')
    expect(sentence).toHaveTextContent(/^Lock .+ until .+ with a cap at \$[\d,]+/)
    expect(screen.getByTestId('sovereign-estimate')).toHaveTextContent(/paid today/)
    expect(screen.getByTestId('sovereign-readout')).toHaveTextContent(/[\d.]+% of your Bitcoin locked for \d+ days/)

    // the date opens its choices with what each would pay, and picking one closes them
    fireEvent.click(screen.getByTestId('sovereign-term-date'))
    expect(screen.getByText('How long can you leave it locked?')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('sovereign-tenor-90'))
    expect(screen.queryByText('How long can you leave it locked?')).not.toBeInTheDocument()
    // 90d tenor snaps to the nearest Friday 08:00 UTC (±3.5 days depending on day of week)
    expect(screen.getByTestId('sovereign-readout')).toHaveTextContent(/for (8[6-9]|9[0-4]) days/)

    // the cap shows every choice with its chance, which is not a forecast
    fireEvent.click(screen.getByTestId('sovereign-term-near'))
    expect(screen.getByText('Where should your gains stop?')).toBeInTheDocument()
    expect(screen.getAllByText(/% chance/).length).toBeGreaterThan(0)
    expect(screen.getByText(/not a forecast/)).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('sovereign-pop-close'))

    // the amount takes a typed value and offers Max for Earn
    fireEvent.click(screen.getByTestId('sovereign-term-amount'))
    expect(screen.getByTestId('sovereign-chip-max')).toBeInTheDocument()
    fireEvent.change(screen.getByTestId('sovereign-amount-input'), { target: { value: '0.05' } })
    fireEvent.click(screen.getByTestId('sovereign-amount-done'))
    expect(within(screen.getByTestId('sovereign-sentence')).getByTestId('sovereign-term-amount')).toHaveTextContent(
      '0.05 BTC',
    )

    fireEvent.click(screen.getByTestId('sovereign-see-deal'))
    expect(screen.getByTestId('sovereign-deal-view')).toHaveTextContent(
      /You’re locking 0.05 BTC until .+ with a cap at/,
    )
    expect(screen.getByTestId('sovereign-get-firm-price')).toBeDisabled()
    expect(screen.getByTestId('sovereign-indicative-disabled-note')).toBeInTheDocument()
    expect(within(screen.getByTestId('sovereign-outcomes')).getAllByText(/BTC/).length).toBeGreaterThanOrEqual(4)
    expect(screen.getByText('What you take on')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('sovereign-deal-tab-chart'))
    const slider = screen.getByRole('slider')
    const before = screen.getByTestId('sovereign-chart-price').textContent
    fireEvent.keyDown(slider, { key: 'ArrowRight' })
    expect(screen.getByTestId('sovereign-chart-price').textContent).not.toBe(before)

    fireEvent.click(screen.getByTestId('sovereign-deal-tab-terms'))
    expect(screen.getByText('Held in the contract')).toBeInTheDocument()
    expect(screen.getByText('Upfront return')).toBeInTheDocument()
    expect(screen.getAllByText(/08:00 UTC/).length).toBeGreaterThan(0)
    fireEvent.click(screen.getByTestId('sovereign-deal-tab-settle'))
    expect(screen.getByText(/Nostr relays/)).toBeInTheDocument()

    // Back returns to the sentence as it was left
    fireEvent.click(screen.getAllByRole('button', { name: /back/i })[0]!)
    expect(screen.getByTestId('sovereign-term-amount')).toHaveTextContent('0.05 BTC')
  })

  it('composes Sell downside protection with where losses start and where all is lost', () => {
    renderWithProviders(<Sovereign />)
    fireEvent.click(screen.getByTestId('sovereign-pick-carry'))
    expect(screen.getByTestId('sovereign-sentence')).toHaveTextContent(
      /^Lock .+ until .+ and carry any fall in price from \$[\d,]+.* down to \$[\d,]+/,
    )
    fireEvent.click(screen.getByTestId('sovereign-term-far'))
    expect(screen.getByText('At what price is all of it lost?')).toBeInTheDocument()
  })

  it('composes Protect without a Max chip and flags missing live prices on the deal', () => {
    mockHookState = buildHookState({ surface: null, surfaceUnavailable: true })
    renderWithProviders(<Sovereign />)

    expect(screen.getByRole('heading', { name: 'Earn', level: 1 })).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('sovereign-tab-protect'))
    expect(screen.getByRole('heading', { name: 'Protect', level: 1 })).toBeInTheDocument()
    expect(screen.queryByText(/\bOptions\b/)).not.toBeInTheDocument()
    expect(screen.getByTestId('sovereign-sentence')).toHaveTextContent(/^Protect .+ until .+, from .+ down to /)
    expect(screen.queryByTestId('sovereign-pick-cap')).not.toBeInTheDocument()
    expect(screen.getByTestId('sovereign-estimate')).toHaveTextContent(/unavailable/i)
    fireEvent.click(screen.getByTestId('sovereign-term-amount'))
    expect(screen.queryByTestId('sovereign-chip-max')).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId('sovereign-pop-close'))

    fireEvent.click(screen.getByTestId('sovereign-see-deal'))
    expect(screen.getByTestId('sovereign-surface-unavailable')).toBeInTheDocument()
  })

  it('shows an Earn deal the wallet cannot fund yet, and keeps the firm price closed until it can', () => {
    mockHookState = buildHookState({ config: { ...getSovereignConfig('bitcoin'), enabled: true, rfqReady: true } })
    renderWithProviders(<Sovereign />, { availableBalance: 500_000, balance: 500_000 })
    fireEvent.click(screen.getByTestId('sovereign-term-amount'))
    fireEvent.click(screen.getByTestId('sovereign-chip-10000000'))
    expect(screen.getAllByText(/Not enough to spend/).length).toBeGreaterThan(0)
    fireEvent.click(screen.getByTestId('sovereign-amount-done'))
    expect(screen.getByTestId('sovereign-see-deal')).toBeEnabled()
    fireEvent.click(screen.getByTestId('sovereign-see-deal'))
    expect(screen.getByTestId('sovereign-deal-short')).toHaveTextContent(/Not enough/)
    expect(screen.getByTestId('sovereign-get-firm-price')).toBeDisabled()
  })

  it('keeps an amount outside the desk’s range from reaching the deal', () => {
    renderWithProviders(<Sovereign />)
    fireEvent.click(screen.getByTestId('sovereign-term-amount'))
    fireEvent.change(screen.getByTestId('sovereign-amount-input'), { target: { value: '0.00001' } })
    expect(screen.getAllByText(/The least you can use is/).length).toBeGreaterThan(0)
    expect(screen.getByTestId('sovereign-see-deal')).toBeDisabled()
  })

  it('keeps the review sheet up while sending, warns on a >20% move from the estimate, and needs the acknowledgement', async () => {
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
      premium: '140000', // 30% below the 200_000 estimate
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

    renderWithProviders(
      <ReviewSheet
        isOpen
        snapshot={snapshot}
        nowSec={now}
        onClose={vi.fn()}
        onRequestQuotes={vi.fn(async () => ({ quotes: [quote], refusalCodes: [], note: '' }))}
        onFundQuote={onFundQuote}
        onFunded={onFunded}
      />,
    )

    await waitFor(() => expect(screen.getByTestId('sovereign-quote-rows')).toBeInTheDocument())
    expect(screen.getByTestId('sovereign-drift-warning')).toBeInTheDocument()

    const confirm = screen.getByTestId('sovereign-confirm-send')
    expect(confirm).toBeDisabled()
    fireEvent.click(screen.getByTestId('sovereign-risk-ack'))
    expect(confirm).toBeEnabled()

    fireEvent.click(confirm)
    expect(screen.getByTestId('sovereign-firm-quote-sheet')).toHaveAttribute('data-funding', 'true')
    expect(screen.getByTestId('sovereign-quote-cancel')).toBeDisabled()

    const funded = makePos({ rfqId: 'firm-1' })
    resolveFund(funded)
    await waitFor(() => expect(onFunded).toHaveBeenCalledWith(funded))
  })

  it('checks the spendable balance again against the firm amount', async () => {
    const now = Math.floor(Date.now() / 1000)
    const terms: OptionTerms = {
      side: 1,
      kind: 2,
      strike: 9_500_000,
      limit: 6_650_000,
      floor: 6_650_000,
      collateral: 3_000_000n,
      notional: 10_000_000n,
      expiry: SAMPLE_EXPIRY,
    }
    const snapshot: DealSnapshot = {
      flow: 'protect',
      picks: { amount: 10_000_000n, days: 30, near: 5, far: 30 },
      terms,
      indicative: { premium: 250_000n, vol: 0.55 },
      spotCents: 10_000_000,
      surfaceUnavailable: false,
      createdAt: now,
    }
    const quote = {
      ...makePos(),
      rfqId: 'firm-2',
      side: 1,
      kind: 2,
      premium: '250000',
      sendSats: '250000',
      validUntil: now + 55,
    } as unknown as FirmQuote

    renderWithProviders(
      <ReviewSheet
        isOpen
        snapshot={snapshot}
        nowSec={now}
        onClose={vi.fn()}
        onRequestQuotes={vi.fn(async () => ({ quotes: [quote], refusalCodes: [], note: '' }))}
        onFundQuote={vi.fn()}
        onFunded={vi.fn()}
      />,
      { availableBalance: 100_000, balance: 100_000 },
    )

    await waitFor(() => expect(screen.getByTestId('sovereign-firm-insufficient')).toBeInTheDocument())
    fireEvent.click(screen.getByTestId('sovereign-risk-ack'))
    expect(screen.getByTestId('sovereign-confirm-send')).toBeDisabled()
  })

  it('names recovered kinds, shows a Protect that paid nothing, and warns while a transfer is unconfirmed', () => {
    const now = Math.floor(Date.now() / 1000)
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

    const { unmount } = renderWithProviders(
      <PositionsList
        positions={[recoveredKind3, legacyKind2, otmProtect]}
        spotCents={10_000_000}
        nowSec={now}
        onBack={vi.fn()}
        onSelect={vi.fn()}
      />,
    )

    expect(screen.getByTestId('sovereign-pos-rec-3')).toHaveTextContent(/Upside/)
    expect(screen.getByTestId('sovereign-pos-rec-2')).toHaveTextContent(/Put spread \(Earn\)/)
    fireEvent.click(screen.getByTestId('sovereign-group-ended'))
    expect(screen.getByTestId('sovereign-pos-otm-1')).toHaveTextContent('Settled, no payout')
    unmount()

    const inFlight = makePos({
      rfqId: 'inflight-1',
      status: 'sending',
      sendAttemptedAt: now - 10,
      walletTxid: '',
      fundingTxid: '',
      fillTxid: '',
    })

    renderWithProviders(
      <PositionDetail
        position={inFlight}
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

    expect(screen.getByTestId('sovereign-in-flight-notice')).toHaveTextContent(/Checking whether your transfer arrived/)
  })

  it('offers Settle now once a position is past its fixing lag', async () => {
    const now = Math.floor(Date.now() / 1000)
    const due = makePos({ rfqId: 'due-1', status: 'fixing', expiry: now - 3_600 })
    const onSettle = vi.fn(async (p: WalletSovereignPosition) => ({
      outcome: { result: 'settled' } as never,
      position: p,
    }))
    renderWithProviders(
      <PositionDetail
        position={due}
        spotCents={10_000_000}
        nowSec={now}
        onBack={vi.fn()}
        onCancel={vi.fn()}
        onSettle={onSettle}
        onRefundVoid={vi.fn()}
        onReboard={vi.fn()}
        onForget={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByTestId('sovereign-action-settle'))
    await waitFor(() => expect(onSettle).toHaveBeenCalledWith(due))
    expect(await screen.findByText('Settled to your wallet.')).toBeInTheDocument()
  })
})
