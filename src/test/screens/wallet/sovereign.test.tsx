import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openContractOnArrival } from '../../../components/Contract'
import DesktopWalletShell from '../../../components/DesktopWalletShell'
import type { UseSovereignResult } from '../../../hooks/useSovereign'
import { SovereignFundingUncertain, expiryFor, type FirmQuote, type SurfacePoint } from '../../../lib/sovereign/adapter'
import { getSovereignConfig } from '../../../lib/sovereign/config'
import { getEarnProtectTab, setEarnProtectTab } from '../../../lib/sovereign/tab'
import type { WalletSovereignPosition } from '../../../lib/sovereign/storage'
import { OperatorContext } from '../../../providers/operator'
import { Language } from '../../../lib/types'
import { ConfigContext } from '../../../providers/config'
import { LanguageProvider } from '../../../providers/language'
import { NavigationContext, Pages } from '../../../providers/navigation'
import { OptionsContext } from '../../../providers/options'
import { WalletContext } from '../../../providers/wallet'
import Sovereign from '../../../screens/Wallet/Sovereign/Index'
import { contractStatus, isEarnPosition, positionTitle, sovereignRow } from '../../../screens/Wallet/Sovereign/rows'
import {
  mockOperatorContextValue,
  mockConfigContextValue,
  mockNavigationContextValue,
  mockOptionsContextValue,
  mockWalletContextValue,
} from '../mocks'

// Pin wall clock to a fixed Wednesday UTC timestamp so weekly Deribit Friday-grid
// tests never flake on Sunday evening / Monday when the 7-day tenor is < 4.6 days away.
const FIXED_NOW_MS = Date.UTC(2026, 11, 16, 12, 0, 0)
const NOW = Math.floor(FIXED_NOW_MS / 1000)
const SAMPLE_EXPIRY = NOW + 30 * 86_400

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

const live = () => ({ ...getSovereignConfig('bitcoin'), enabled: true, rfqReady: true })

function buildHookState(overrides: Partial<UseSovereignResult> = {}): UseSovereignResult {
  return {
    config: getSovereignConfig('bitcoin'),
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
  return {
    network: 'bitcoin',
    rfqId: 'pos-1',
    desk: 'MainDesk',
    deskPubkey: '11'.repeat(32),
    validUntil: NOW + 60,
    side: 0,
    kind: 0,
    strike: '11500000',
    limit: '0',
    collateral: '10000000',
    premium: '250000',
    expiry: SAMPLE_EXPIRY,
    deadline: NOW + 300,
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
    createdAt: NOW - 3600,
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

/** A firm quote for whatever terms the screen asks about. */
function quoteFor(overrides: Partial<FirmQuote> = {}) {
  return vi.fn(
    async (terms: {
      side: 0 | 1
      kind: number
      strike: number
      limit: number
      collateral: bigint
      expiry: number
    }) => ({
      quotes: [
        {
          ...makePos(),
          side: terms.side,
          kind: terms.kind,
          strike: String(terms.strike),
          limit: String(terms.limit),
          collateral: terms.collateral.toString(),
          expiry: terms.expiry,
          rfqId: 'firm-1',
          validUntil: Math.floor(Date.now() / 1000) + 55,
          premium: '1000',
          sendSats: terms.side === 0 ? terms.collateral.toString() : '1000',
          ...overrides,
        } as FirmQuote,
      ],
      refusalCodes: [],
      note: '',
    }),
  )
}

function renderWithProviders(ui: JSX.Element, walletOverrides: Record<string, unknown> = {}) {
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
                balance: 20_000_000,
                availableBalance: 20_000_000,
                ...walletOverrides,
              }}
            >
              {ui}
            </WalletContext.Provider>
          </OptionsContext.Provider>
        </ConfigContext.Provider>
      </OperatorContext.Provider>
    </NavigationContext.Provider>,
  )
}

/** Opens a position's Track view the way Home does. */
function renderTrack(pos: WalletSovereignPosition, overrides: Partial<UseSovereignResult> = {}) {
  mockHookState = buildHookState({ positions: [pos], ...overrides })
  openContractOnArrival(pos.rfqId)
  return renderWithProviders(<Sovereign />)
}

describe('Earn and Protect', () => {
  beforeEach(() => {
    vi.spyOn(Date, 'now').mockReturnValue(FIXED_NOW_MS)
    mockHookState = buildHookState()
    setEarnProtectTab('earn')
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    cleanup()
  })

  it('stays in English when the wallet is set to another language', () => {
    render(
      <NavigationContext.Provider value={mockNavigationContextValue}>
        <OperatorContext.Provider
          value={{
            ...mockOperatorContextValue,
            operatorInfo: { ...mockOperatorContextValue.operatorInfo, network: 'bitcoin' },
          }}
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
        </OperatorContext.Provider>
      </NavigationContext.Provider>,
    )
    expect(screen.getByTestId('sovereign-estimate')).toHaveTextContent(/BTC/)
    expect(screen.getByText('paid to you today')).toBeInTheDocument()
    expect(screen.getByTestId('sovereign-pick-carry')).toHaveTextContent('Sell cover for a fall')
  })

  it('hides Earn and Protect in DesktopWalletShell without pins and shows them when enabled', () => {
    const navigate = vi.fn()
    const shell = () => (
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
      </NavigationContext.Provider>
    )
    const { unmount } = render(shell())
    expect(screen.queryByTestId('desktop-nav-earn')).not.toBeInTheDocument()
    unmount()

    vi.stubEnv('VITE_SOVEREIGN_ENABLED', 'true')
    render(shell())
    expect(screen.getByTestId('desktop-nav-earn')).toHaveTextContent('Earn')
    const protect = screen.getByTestId('desktop-nav-protect')
    expect(protect).toHaveTextContent('Protect')
    fireEvent.click(protect)
    expect(navigate).toHaveBeenCalledWith(Pages.Sovereign)
    expect(getEarnProtectTab()).toBe('protect')
  })

  it('stops at a backup key that conflicts with the desk or oracle key', () => {
    mockHookState = buildHookState({
      config: {
        ...getSovereignConfig('bitcoin'),
        enabled: true,
        rfqReady: false,
        configWarning: 'backup_key_conflict',
      },
    })
    renderWithProviders(<Sovereign />)
    expect(screen.getByTestId('sovereign-stop')).toHaveTextContent(/backup key/)
    expect(screen.getByTestId('sovereign-get-firm-price')).toBeDisabled()
  })

  it('chooses Sell your upside from term rows, with its estimate, its ends and what can be lost', () => {
    renderWithProviders(<Sovereign />)

    expect(screen.getByRole('heading', { name: 'Earn', level: 1 })).toBeInTheDocument()
    expect(screen.getByTestId('sovereign-pick-cap')).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByText('paid to you today')).toBeInTheDocument()
    expect(screen.getByText(/^Estimate, [\d.]+% of the Bitcoin you lock\.$/)).toBeInTheDocument()
    expect(screen.getByTestId('sovereign-term-near')).toHaveTextContent(/Gains stop at\$[\d,]+ 15% above today/)
    expect(screen.getByTestId('sovereign-ends')).toHaveTextContent(/Ends at or below \$[\d,]+All [\d.]+ BTC back/)
    expect(screen.getByTestId('sovereign-ends')).toHaveTextContent(/Ends above \$[\d,]+Worth \$[\d,]+ at most/)
    expect(screen.getByTestId('sovereign-preview-notice')).toBeInTheDocument()
    expect(screen.getByTestId('sovereign-get-firm-price')).toBeDisabled()

    // the date opens its choices, each with its estimate, and the row shows the real days to the date
    fireEvent.click(screen.getByTestId('sovereign-term-date'))
    expect(screen.getAllByText(/^about /).length).toBe(3)
    fireEvent.click(screen.getByTestId('sovereign-option-90'))
    const minute = Math.floor(Date.now() / 1000) - (Math.floor(Date.now() / 1000) % 60)
    const days = Math.round((expiryFor(90, minute) - minute) / 86_400)
    expect(screen.getByTestId('sovereign-term-date')).toHaveTextContent(`${days} days`)

    // the amount takes a typed value
    fireEvent.click(screen.getByTestId('sovereign-term-amount'))
    expect(screen.getByTestId('sovereign-option-max')).toBeInTheDocument()
    fireEvent.change(screen.getByTestId('sovereign-amount-input'), { target: { value: '0.05' } })
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    expect(screen.getByTestId('sovereign-term-amount')).toHaveTextContent('0.05 BTC')

    // the line opens all three answers
    fireEvent.click(screen.getByTestId('sovereign-lose'))
    expect(screen.getByText('When?')).toBeInTheDocument()
    expect(screen.getAllByText(/Lock 0.05 BTC until .+\. Gains stop at \$[\d,]+\./).length).toBeGreaterThan(0)
  })

  it('chooses Sell cover for a fall with where losses start and stop', () => {
    renderWithProviders(<Sovereign />)
    fireEvent.click(screen.getByTestId('sovereign-pick-carry'))
    expect(screen.getByTestId('sovereign-term-near')).toHaveTextContent(/Losses start below/)
    expect(screen.getByTestId('sovereign-ends')).toHaveTextContent(/Ends at or above/)
    fireEvent.click(screen.getByTestId('sovereign-term-far'))
    expect(screen.getByRole('heading', { name: 'Losses stop at' })).toBeInTheDocument()
  })

  it('chooses Protect without a Max amount and says when live prices are unavailable', () => {
    setEarnProtectTab('protect')
    mockHookState = buildHookState({ surface: null, surfaceUnavailable: true })
    renderWithProviders(<Sovereign />)

    expect(screen.getByRole('heading', { name: 'Protect', level: 1 })).toBeInTheDocument()
    expect(screen.queryByTestId('sovereign-pick-cap')).not.toBeInTheDocument()
    expect(screen.getByTestId('sovereign-estimate-unavailable')).toHaveTextContent(/unavailable/)
    expect(screen.getByTestId('sovereign-term-far')).toHaveTextContent(/Pays down to/)
    expect(screen.getByTestId('sovereign-ends')).toHaveTextContent(/Ends above \$[\d,]+Nothing paid/)
    fireEvent.click(screen.getByTestId('sovereign-term-amount'))
    expect(screen.queryByTestId('sovereign-option-max')).not.toBeInTheDocument()
  })

  it('shows a skeleton while live prices load', () => {
    mockHookState = buildHookState({ spotCents: null, surface: null, surfaceLoading: true })
    renderWithProviders(<Sovereign />)
    expect(screen.getByText('Reading live prices.')).toBeInTheDocument()
    expect(screen.getByTestId('sovereign-get-firm-price')).toBeDisabled()
  })

  it('keeps the firm price closed while the wallet cannot fund the amount, or it is out of range', () => {
    mockHookState = buildHookState({ config: live() })
    const navigate = vi.spyOn(mockNavigationContextValue, 'navigate')
    renderWithProviders(<Sovereign />, { availableBalance: 500_000, balance: 500_000 })
    fireEvent.click(screen.getByTestId('sovereign-term-amount'))
    fireEvent.click(screen.getByTestId('sovereign-option-10000000'))
    // too little in the wallet: the reason, and a way to add Bitcoin instead of a firm price
    expect(screen.getByTestId('sovereign-stop')).toHaveTextContent(/Not enough to spend/)
    expect(screen.queryByTestId('sovereign-get-firm-price')).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId('contract-add-bitcoin'))
    expect(navigate).toHaveBeenCalledWith(Pages.ReceiveQRCode)
    navigate.mockRestore()

    fireEvent.click(screen.getByTestId('sovereign-term-amount'))
    fireEvent.change(screen.getByTestId('sovereign-amount-input'), { target: { value: '0.00001' } })
    expect(screen.getAllByText(/The least you can use is/).length).toBeGreaterThan(0)
  })

  it('keeps the stop and a disabled firm price when Bitcoin is only settling', () => {
    mockHookState = buildHookState({ config: live() })
    renderWithProviders(<Sovereign />, {
      availableBalance: 500_000,
      balance: 20_000_000,
      balanceBreakdown: { pendingSettlement: 19_500_000 },
    })
    fireEvent.click(screen.getByTestId('sovereign-term-amount'))
    fireEvent.click(screen.getByTestId('sovereign-option-10000000'))
    expect(screen.getByTestId('sovereign-stop')).toHaveTextContent(/still settling/)
    expect(screen.getByTestId('sovereign-get-firm-price')).toBeDisabled()
    expect(screen.queryByTestId('contract-add-bitcoin')).not.toBeInTheDocument()
  })

  it('holds a firm price, flags a move from the estimate, needs the acknowledgement and cannot be dismissed while sending', async () => {
    let resolveFund!: (p: WalletSovereignPosition) => void
    const fundQuote = vi.fn(
      () =>
        new Promise<WalletSovereignPosition>((resolve) => {
          resolveFund = resolve
        }),
    )
    mockHookState = buildHookState({ config: live(), requestQuotes: quoteFor() as never, fundQuote })
    renderWithProviders(<Sovereign />)

    fireEvent.click(screen.getByTestId('sovereign-get-firm-price'))
    await waitFor(() => expect(screen.getByTestId('contract-firm-figure')).toBeInTheDocument())
    expect(screen.getByTestId('contract-firm-sheet')).toHaveTextContent(/off the live estimate/)
    expect(screen.getByTestId('contract-firm-disclosure')).not.toHaveTextContent(/What can you lose/)
    expect(screen.getByText(/^I understand my [\d.]+ BTC is locked until/)).toBeInTheDocument()

    const confirm = screen.getByTestId('contract-firm-confirm')
    expect(confirm).toHaveTextContent(/^Lock [\d.]+ BTC$/)
    expect(confirm).toBeDisabled()
    fireEvent.click(screen.getByTestId('contract-firm-ack'))
    expect(confirm).toBeEnabled()
    act(() => {
      confirm.click()
      confirm.click()
    })
    expect(fundQuote).toHaveBeenCalledTimes(1)
    expect(fundQuote.mock.calls[0]).toEqual([
      expect.objectContaining({ rfqId: 'firm-1' }),
      10_000_000,
      expect.any(BigInt),
    ])
    expect(screen.getByTestId('contract-firm-ack')).toBeDisabled()

    await act(async () => resolveFund(makePos({ rfqId: 'firm-1' })))
    await waitFor(() => expect(screen.queryByTestId('contract-firm-sheet')).not.toBeInTheDocument())
  })

  it('opens the saved contract when the wallet cannot tell whether the transfer landed', async () => {
    const uncertain = makePos({
      rfqId: 'firm-1',
      status: 'sending',
      sendAttemptedAt: NOW,
      walletTxid: '',
      fundingTxid: '',
    })
    mockHookState = buildHookState({
      config: live(),
      positions: [uncertain],
      requestQuotes: quoteFor() as never,
      fundQuote: vi.fn(async () => {
        throw new SovereignFundingUncertain(uncertain, new Error('timeout'))
      }),
    })
    renderWithProviders(<Sovereign />)
    fireEvent.click(screen.getByTestId('sovereign-get-firm-price'))
    await waitFor(() => expect(screen.getByTestId('contract-firm-ack')).toBeInTheDocument())
    fireEvent.click(screen.getByTestId('contract-firm-ack'))
    fireEvent.click(screen.getByTestId('contract-firm-confirm'))
    await waitFor(() =>
      expect(screen.getByTestId('sovereign-status')).toHaveTextContent(/Checking whether your transfer arrived/),
    )
  })

  it('lets a firm price expire and asks again', async () => {
    const requestQuotes = quoteFor({ validUntil: Math.floor(Date.now() / 1000) + 5 })
    mockHookState = buildHookState({ config: live(), requestQuotes: requestQuotes as never })
    renderWithProviders(<Sovereign />)
    fireEvent.click(screen.getByTestId('sovereign-get-firm-price'))
    await waitFor(() => expect(screen.getByTestId('contract-firm-expired')).toBeInTheDocument())
    fireEvent.click(screen.getByTestId('contract-firm-retry'))
    await waitFor(() => expect(requestQuotes).toHaveBeenCalledTimes(2))
  })

  it('says plainly when the desk refuses, and the change closes the drawer', async () => {
    mockHookState = buildHookState({
      config: live(),
      requestQuotes: vi.fn(async () => ({ quotes: [], refusalCodes: ['float_short' as const], note: '' })),
    })
    renderWithProviders(<Sovereign />)
    fireEvent.click(screen.getByTestId('sovereign-get-firm-price'))
    await waitFor(() =>
      expect(screen.getByTestId('contract-firm-refused')).toHaveTextContent(
        'The desk is full for this size. Try a smaller amount. Nothing was sent.',
      ),
    )
    fireEvent.click(screen.getByTestId('contract-firm-refused-cta'))
    await waitFor(() => expect(screen.queryByTestId('contract-firm-sheet')).not.toBeInTheDocument())
  })

  it('checks the spendable balance again against the firm amount', async () => {
    setEarnProtectTab('protect')
    mockHookState = buildHookState({ config: live(), requestQuotes: quoteFor({ sendSats: '50000000' }) as never })
    renderWithProviders(<Sovereign />)
    fireEvent.click(screen.getByTestId('sovereign-get-firm-price'))
    const refused = await screen.findByTestId('contract-firm-refused')
    expect(refused).toHaveTextContent(/The desk asked for/)
    expect(refused).toHaveTextContent(/Not enough to spend/)
  })

  it('keeps the drift warning visible alongside a send failure and warns when spot is missing', async () => {
    const fundQuote = vi.fn(async () => {
      throw new Error('Wallet is busy')
    })
    mockHookState = buildHookState({ config: live(), requestQuotes: quoteFor() as never, fundQuote })
    const { unmount } = renderWithProviders(<Sovereign />)
    fireEvent.click(screen.getByTestId('sovereign-get-firm-price'))
    await waitFor(() => expect(screen.getByTestId('contract-firm-ack')).toBeInTheDocument())
    expect(screen.getByRole('status')).toHaveTextContent(/off the live estimate/)
    fireEvent.click(screen.getByTestId('contract-firm-ack'))
    fireEvent.click(screen.getByTestId('contract-firm-confirm'))
    expect(await screen.findByRole('alert')).toHaveTextContent('Wallet is busy')
    expect(screen.getByRole('status')).toHaveTextContent(/off the live estimate/)
    unmount()

    mockHookState = buildHookState({ config: live(), spotCents: null, surface: null, surfaceUnavailable: true })
    renderWithProviders(<Sovereign />)
    expect(screen.getByTestId('sovereign-estimate-unavailable')).toHaveTextContent(/Live Bitcoin price is unavailable/)
    expect(screen.getByTestId('sovereign-get-firm-price')).toBeDisabled()
  })

  it('maps every position state onto one contract status', () => {
    const after = SAMPLE_EXPIRY + 120
    const cases: [Partial<WalletSovereignPosition>, number, string][] = [
      [{ status: 'checking' }, NOW, 'waiting'],
      [{ status: 'sending' }, NOW, 'waiting'],
      [{ status: 'deposited' }, NOW, 'waiting'],
      [{ status: 'missed', refundable: true }, NOW, 'action'],
      [{ status: 'missed', refundable: false }, NOW, 'waiting'],
      [{ status: 'missed', refundable: true, intentAddress: '' }, NOW, 'waiting'],
      [{ status: 'active' }, NOW, 'open'],
      [{ status: 'active', unrolled: true }, NOW, 'action'],
      [{ status: 'active' }, after, 'settling'],
      [{ status: 'active' }, SAMPLE_EXPIRY + 90_000, 'settling'],
      [{ status: 'fixing' }, after, 'settling'],
      [{ status: 'fixing' }, SAMPLE_EXPIRY + 90_000, 'action'],
      [{ status: 'settled' }, after, 'settled'],
      [{ status: 'settled', refundable: true }, after, 'action'],
      [{ status: 'returned' }, NOW, 'returned'],
      [{ status: 'returned', refundable: true }, NOW, 'action'],
      [{ status: 'refunded' }, after, 'returned'],
      [{ status: 'lapsed' }, NOW, 'returned'],
    ]
    for (const [over, now, status] of cases) expect(contractStatus(makePos(over), now)).toBe(status)
    const row = sovereignRow(makePos({ side: 1, kind: 4, strike: '9500000' }), NOW)
    expect(row).toMatchObject({ id: 'pos-1', icon: 'shield', title: 'Pays below $95,000', status: 'open' })
    expect(positionTitle(makePos({ side: 1, kind: 3, strike: '11500000' }))).toBe('Pays above $115,000')
    expect(row.sub).toMatch(/^0.1 BTC until /)
    expect(row.endsAt).toBe(SAMPLE_EXPIRY)
    expect(isEarnPosition(makePos())).toBe(true)
  })

  it('lists contracts on a phone and opens one', () => {
    mockHookState = buildHookState({ positions: [makePos()] })
    renderWithProviders(<Sovereign />)
    fireEvent.click(screen.getByTestId('header-aux-btn'))
    expect(screen.getByRole('heading', { name: 'Your contracts', level: 1 })).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('contract-row-pos-1'))
    expect(screen.getByTestId('sovereign-status')).toHaveTextContent(/^Open, 30 days left/)
  })

  it('keeps the contracts beside Choose on a desktop window', () => {
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: true,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }))
    mockHookState = buildHookState({ positions: [makePos()] })
    renderWithProviders(<Sovereign />)
    expect(within(screen.getByTestId('contract-pane')).getByTestId('contract-row-pos-1')).toBeInTheDocument()
    expect(screen.getByTestId('sovereign-screen')).toBeInTheDocument()
  })

  it('tracks an open contract with what it would do today, and nothing to do', () => {
    renderTrack(makePos())
    expect(screen.getByTestId('sovereign-status')).toHaveTextContent(/At today’s \$100,000 you would end with/)
    expect(screen.getByTestId('sovereign-lose')).toHaveTextContent(/Any rise above \$115,000/)
    expect(screen.getByText('Nothing to do. It settles on its own.')).toBeInTheDocument()
  })

  it('opens a Protect contract from Home on the Protect screen', () => {
    renderTrack(makePos({ side: 1, kind: 4, strike: '9500000', limit: '7000000' }))
    expect(getEarnProtectTab()).toBe('protect')
    expect(screen.getByRole('heading', { name: 'Protect', level: 1 })).toBeInTheDocument()
    expect(screen.getByTestId('sovereign-status')).toHaveTextContent(/it would pay nothing/)
  })

  it('takes back Bitcoin the desk did not accept', async () => {
    const pos = makePos({ status: 'missed', refundable: true })
    const cancelPosition = vi.fn(async () => pos)
    renderTrack(pos, { cancelPosition })
    expect(screen.getByTestId('sovereign-status')).toHaveTextContent('Action needed')
    fireEvent.click(screen.getByTestId('sovereign-action-cancel'))
    await waitFor(() => expect(cancelPosition).toHaveBeenCalledWith(pos))
    expect(await screen.findByText('Your Bitcoin is back in your wallet.')).toBeInTheDocument()
  })

  it('offers Settle now once a contract is past its fixing lag', async () => {
    const due = makePos({ status: 'fixing', expiry: NOW - 3_600 })
    const settlePosition = vi.fn(async (p: WalletSovereignPosition) => ({
      outcome: { result: 'settled' } as never,
      position: p,
    }))
    renderTrack(due, { settlePosition })
    expect(screen.getByTestId('sovereign-status')).toHaveTextContent(/^Settling/)
    fireEvent.click(screen.getByTestId('sovereign-action-settle'))
    await waitFor(() => expect(settlePosition).toHaveBeenCalledWith(due))
    expect(await screen.findByText('Settled to your wallet.')).toBeInTheDocument()
  })

  it('refunds both sides when no price was published', async () => {
    const pos = makePos({ status: 'fixing', expiry: NOW - 90_000 })
    const refundVoidPosition = vi.fn(async () => ({ result: 'refunded' }) as never)
    renderTrack(pos, { refundVoidPosition })
    expect(screen.queryByTestId('sovereign-action-settle')).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId('sovereign-action-refund-void'))
    await waitFor(() => expect(refundVoidPosition).toHaveBeenCalledWith(pos))
    expect(await screen.findByText('Both sides were refunded.')).toBeInTheDocument()
  })

  it('brings an onchain contract back offchain', async () => {
    const pos = makePos({ unrolled: true })
    const reboardPosition = vi.fn(async () => ({ result: 'reboarded', commitmentTxid: 'c', intentId: 'i' }) as const)
    renderTrack(pos, { reboardPosition })
    fireEvent.click(screen.getByTestId('sovereign-action-reboard'))
    await waitFor(() => expect(reboardPosition).toHaveBeenCalledWith(pos))
    expect(await screen.findByText('The contract is back offchain.')).toBeInTheDocument()
  })

  it('shows a Protect that paid nothing with its results, and removes it from the list', async () => {
    const pos = makePos({ side: 1, kind: 1, status: 'settled', received: '0', fixCents: '10500000' })
    const forgetPosition = vi.fn(async () => ({ removed: true }))
    renderTrack(pos, { forgetPosition })
    expect(screen.getByTestId('sovereign-status')).toHaveTextContent(
      'Settled, nothing was dueBitcoin ended at $105,000.',
    )
    expect(screen.getByTestId('sovereign-results')).toHaveTextContent('Paid to youNothing')
    fireEvent.click(screen.getByTestId('sovereign-action-forget'))
    await waitFor(() => expect(forgetPosition).toHaveBeenCalledWith(pos))
    expect(await screen.findByRole('heading', { name: 'Your contracts', level: 1 })).toBeInTheDocument()
  })

  it('surfaces oracle mismatch on settle/void-refund and keeps the selected contract if Remove finishes late on desktop', async () => {
    const posA = makePos({ rfqId: 'ended-a', status: 'settled', received: '10000000', fixCents: '10500000' })
    const posB = makePos({ rfqId: 'open-b', status: 'active' })
    let resolveForget!: (res: { removed: boolean }) => void
    const forgetPosition = vi.fn(
      () =>
        new Promise<{ removed: boolean }>((resolve) => {
          resolveForget = resolve
        }),
    )
    const realMatchMedia = window.matchMedia
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: true,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }))
    try {
      mockHookState = buildHookState({ positions: [posA, posB], forgetPosition })
      openContractOnArrival('ended-a', 'sovereign')
      renderWithProviders(<Sovereign />)
      fireEvent.click(screen.getByTestId('sovereign-action-forget'))
      fireEvent.click(within(screen.getByTestId('contract-pane')).getByTestId('contract-row-open-b'))
      await act(async () => resolveForget({ removed: true }))
      // Must remain on posB instead of snapping back to Choose
      expect(screen.getByTestId('sovereign-status')).toHaveTextContent(/^Open, 30 days left/)
    } finally {
      window.matchMedia = realMatchMedia
    }
    cleanup()

    const voidPos = makePos({ status: 'fixing', expiry: NOW - 90_000 })
    const refundVoidPosition = vi.fn(async () => ({ result: 'settled' }) as never)
    renderTrack(voidPos, { refundVoidPosition })
    fireEvent.click(screen.getByTestId('sovereign-action-refund-void'))
    expect(
      await screen.findByText(/A signed fixing turned up, so it settled at that price instead\./),
    ).toBeInTheDocument()
  })
})
