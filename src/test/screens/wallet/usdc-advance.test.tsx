import { DefaultVtxo } from '@arkade-os/sdk'
import type { DiscoveredMarket } from '@arkade-os/solver-discovery'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MUTINYNET_USDT_ASSET_ID } from '../../../lib/accountAssets'
import { openContractOnArrival } from '../../../components/Contract'
import {
  COLLATERAL_ADVANCE_MIN_VOID_AFTER_S,
  CollateralAdvanceFundingUncertain,
  SOVEREIGN_OPTION_INTENT_V2_PROGRAM_ID,
  SOVEREIGN_OPTION_VAULT_V4_PROGRAM_ID,
  type CollateralAdvancePositionRecord,
  type SovereignCollateralQuote,
} from '../../../lib/usdc/collateralAdvance'
import { CollateralAdvanceDeskRefusal, type SovereignDeskInfo } from '../../../lib/usdc/collateralAdvanceLive'
import { AspContext } from '../../../providers/asp'
import { ConfigContext } from '../../../providers/config'
import { FiatContext } from '../../../providers/fiat'
import { LanguageProvider } from '../../../providers/language'
import { NavigationContext } from '../../../providers/navigation'
import { SwapsContext } from '../../../providers/swaps'
import { UsdcContext } from '../../../providers/usdc'
import { WalletContext } from '../../../providers/wallet'
import UsdcAdvance, { type UsdcAdvanceOverrides } from '../../../screens/Wallet/Usdc/Advance'
import { advanceRow, advanceStatus, btc } from '../../../screens/Wallet/Usdc/Advance/rows'
import { classifyDeskRefusal } from '../../../screens/Wallet/Usdc/Advance/useAdvance'
import {
  mockAspContextValue,
  mockConfigContextValue,
  mockFiatContextValue,
  mockNavigationContextValue,
  mockWalletContextValue,
} from '../mocks'

const pubFromByte = (b: number): Uint8Array => {
  const priv = new Uint8Array(32)
  priv[31] = b
  return secp256k1.getPublicKey(priv, true)
}
const xOnlyHex = (b: number): string => bytesToHex(pubFromByte(b).subarray(1))

const serverKey = pubFromByte(71).subarray(1)
const userCompressedPk = pubFromByte(74)
const userPk = userCompressedPk.subarray(1)
const userVtxo = new DefaultVtxo.Script({
  pubKey: userPk,
  serverPubKey: serverKey,
  csvTimelock: { type: 'seconds', value: BigInt(2_048) },
})
const userAddress = userVtxo.address('tark', serverKey).encode()
const userPkScriptHex = bytesToHex(userVtxo.pkScript).toLowerCase()

const sampleConfig = {
  deskApiUrl: 'https://desk.sovereign.test',
  emulatorUrl: 'https://emulator.arkade.test',
  deskPubkey: xOnlyHex(73),
  oraclePubkey: xOnlyHex(75),
  oracleBPubkey: xOnlyHex(76),
  oracleCPubkey: xOnlyHex(77),
  backupPubkey: xOnlyHex(78),
  emulatorPubkey: bytesToHex(pubFromByte(72)),
}

const sampleDeskInfo: SovereignDeskInfo = {
  network: 'mutinynet',
  deskPubkey: sampleConfig.deskPubkey,
  oraclePubkey: sampleConfig.oraclePubkey,
  backupPubkey: sampleConfig.backupPubkey,
  serverKey: bytesToHex(serverKey),
  emulatorKey: bytesToHex(pubFromByte(72)),
  executorUrl: null,
  spotCents: 4_800_000,
  collateralMinSats: BigInt(10_000),
  collateralMaxSats: BigInt(50_000_000),
  draining: false,
  oracleStale: false,
  supportsV4: true,
  supportsIntentV2: true,
}

const sampleQuote = (collateralSats: bigint, advanceSats: bigint): SovereignCollateralQuote => ({
  rfq_id: 'aa'.repeat(32),
  from_amount: collateralSats.toString(),
  to_amount: advanceSats.toString(),
  vault_premium: (collateralSats - advanceSats).toString(),
  solver_pubkey: sampleConfig.deskPubkey,
  valid_until: Math.floor(Date.now() / 1000) + 180,
  vault_program_id: SOVEREIGN_OPTION_VAULT_V4_PROGRAM_ID,
  intent_program_id: SOVEREIGN_OPTION_INTENT_V2_PROGRAM_ID,
  profile: {
    side: 1,
    funding_mode: 1,
    kind: 7,
    strike: 2_400_000,
    limit: 7_680_000,
    expiry: Math.floor(Date.now() / 1000) + 108 * 86_400,
    payout_pk_script: userPkScriptHex,
    payout_amount: advanceSats.toString(),
    writer_pubkey: sampleConfig.deskPubkey,
    writer_pk_script: `5120${sampleConfig.deskPubkey}`,
    holder_pubkey: bytesToHex(userPk),
    holder_pk_script: userPkScriptHex,
    oracle_pubkey: sampleConfig.oraclePubkey,
    oracle_b_pubkey: sampleConfig.oracleBPubkey,
    oracle_c_pubkey: sampleConfig.oracleCPubkey,
    backup_pubkey: sampleConfig.backupPubkey,
    void_after: Number(COLLATERAL_ADVANCE_MIN_VOID_AFTER_S),
    fallback_delay: 22_016,
    final_exit_delay: 108_032,
    deadline: Math.floor(Date.now() / 1000) + 180,
    exit: 2_048,
    intent_address: 'tark1intent',
    vault_address: 'tark1vault',
  },
})

const sampleMutinynetUsdMarket: DiscoveredMarket = {
  pair: 'BTC/USDT',
  solver: 'ln-solver-mutinynet',
  base_asset: { id: 'btc', name: 'Bitcoin', ticker: 'BTC', decimals: 8 },
  quote_asset: { id: MUTINYNET_USDT_ASSET_ID, name: 'USDT', ticker: 'USDT', decimals: 2 },
  fee_bps: 10,
  price_feed: 'https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd',
  price_feed_schema: { type: 'json', price_path: '/bitcoin/usd' },
  price_decimals: 6,
  min_base_amount: '1000',
  max_base_amount: '100000000',
  min_quote_amount: '100',
  max_quote_amount: '63000',
} as DiscoveredMarket

const renderAdvance = ({
  overrides,
  collateralPositions = [],
  recordCollateralPosition = vi.fn(),
  btcBalance = 50_000_000,
  walletSpotUsd = 48_000,
  usdcSession = { address: '0x9858EfFD232B4033E47d90003D41EC34EcaEda94' },
  swapMarkets = [],
  quoteExchange = vi.fn(),
  acceptSwapQuote = vi.fn(),
  exchange = vi.fn(),
}: {
  overrides: UsdcAdvanceOverrides
  collateralPositions?: CollateralAdvancePositionRecord[]
  recordCollateralPosition?: (record: CollateralAdvancePositionRecord) => void
  btcBalance?: number
  walletSpotUsd?: number
  usdcSession?: null | { address: string }
  swapMarkets?: DiscoveredMarket[]
  quoteExchange?: (...args: unknown[]) => Promise<unknown>
  acceptSwapQuote?: (...args: unknown[]) => Promise<unknown>
  exchange?: (...args: unknown[]) => Promise<unknown>
}) => {
  const reloadWallet = vi.fn(async () => {})
  const refresh = vi.fn(async () => {})
  const mockSvcWallet = {
    getAddress: async () => userAddress,
    getBoardingAddress: async () => 'tb1qtest',
  }
  const view = render(
    <LanguageProvider>
      <NavigationContext.Provider value={mockNavigationContextValue}>
        <AspContext.Provider
          value={{ ...mockAspContextValue, aspInfo: { ...mockAspContextValue.aspInfo, network: 'mutinynet' } }}
        >
          <ConfigContext.Provider value={mockConfigContextValue as never}>
            <FiatContext.Provider
              value={{
                ...mockFiatContextValue,
                toFiatAmount: (sats) => (sats / 1e8) * walletSpotUsd,
              }}
            >
              <WalletContext.Provider
                value={{
                  ...mockWalletContextValue,
                  balance: btcBalance,
                  svcWallet: mockSvcWallet as never,
                  wallet: { ...mockWalletContextValue.wallet, pubkey: bytesToHex(userCompressedPk) },
                  reloadWallet,
                }}
              >
                <SwapsContext.Provider
                  value={{
                    markets: swapMarkets,
                    swapAvailable: swapMarkets.length > 0,
                    swaps: [],
                    runDiscovery: vi.fn(),
                    exchange: exchange as never,
                    quoteExchange: quoteExchange as never,
                    acceptSwapQuote: acceptSwapQuote as never,
                    cancelSwap: vi.fn(),
                    recoverSwap: vi.fn(),
                    quotePay: vi.fn(),
                    acceptPay: vi.fn(),
                    receiveLightning: vi.fn(),
                    sendRouter: vi.fn(),
                    outcomeOf: vi.fn(),
                    errorOf: vi.fn(),
                  }}
                >
                  <UsdcContext.Provider
                    value={{
                      available: Boolean(usdcSession),
                      session: (usdcSession ?? undefined) as never,
                      address: usdcSession?.address,
                      balance: BigInt(0),
                      transfers: [],
                      swaps: [],
                      collateralPositions,
                      refresh,
                      recordSwap: vi.fn(),
                      recordCollateralPosition,
                    }}
                  >
                    <UsdcAdvance back={vi.fn()} overrides={overrides} />
                  </UsdcContext.Provider>
                </SwapsContext.Provider>
              </WalletContext.Provider>
            </FiatContext.Provider>
          </ConfigContext.Provider>
        </AspContext.Provider>
      </NavigationContext.Provider>
    </LanguageProvider>,
  )
  return { ...view, reloadWallet, refresh, recordCollateralPosition, quoteExchange, acceptSwapQuote, exchange }
}

const swapQuote =
  (maxSats = BigInt(20_000_000), feeSats = 60_008) =>
  async (sats: bigint) => ({
    sourceAmount: sats,
    targetAmount: sats * BigInt(475), // $47,500 per Bitcoin after swap costs
    minSats: BigInt(335),
    maxSats,
    feeSats,
  })

const previewAt48: NonNullable<UsdcAdvanceOverrides['fetchPreviewQuote']> = async ({ request }) =>
  sampleQuote(request.collateralSats, (request.collateralSats * BigInt(48)) / BigInt(100))

const makePosition = (over: Partial<CollateralAdvancePositionRecord> = {}): CollateralAdvancePositionRecord => ({
  rfqId: 'dd'.repeat(32),
  status: 'filled',
  payoutMode: 'usdc',
  kind: 7,
  strikeCents: 2_400_000,
  limitCents: 7_680_000,
  userPubkey: bytesToHex(userPk),
  userPkScriptHex,
  writerPkScriptHex: `5120${sampleConfig.deskPubkey}`,
  exitSec: 2_048,
  intentAddress: 'tark1intent',
  intentPkScriptHex: `5120${xOnlyHex(81)}`,
  vaultAddress: 'tark1vault',
  vaultPkScriptHex: `5120${xOnlyHex(82)}`,
  payoutPkScriptHex: `5120${xOnlyHex(83)}`,
  collateralSats: '25000000',
  premiumSats: '13000000',
  payoutSats: '12000000',
  deadline: Math.floor(Date.now() / 1000) + 180,
  expiry: Math.floor(Date.now() / 1000) + 108 * 86_400,
  voidAfter: Number(COLLATERAL_ADVANCE_MIN_VOID_AFTER_S),
  fillTxid: 'ee'.repeat(32),
  createdAt: Date.now(),
  updatedAt: Date.now(),
  ...over,
})

const FORBIDDEN = /\b(loan|borrow|borrowing|interest|repay|repayment)\b/i

/** Choose → Get a firm price → the held price, acknowledged. */
const openFirmPrice = async () => {
  const firmBtn = await screen.findByTestId('collateral-advance-review')
  await waitFor(() => expect(firmBtn).not.toBeDisabled())
  fireEvent.click(firmBtn)
  const ack = await screen.findByTestId('contract-firm-ack')
  expect(screen.getByTestId('contract-firm-confirm')).toBeDisabled()
  fireEvent.click(ack)
  await waitFor(() => expect(screen.getByTestId('contract-firm-confirm')).not.toBeDisabled())
}

describe('UsdcAdvance screen', () => {
  beforeEach(() => localStorage.setItem('arkade-dollars-intro-v1', '1'))

  it('explains Get dollars on the first visit only', async () => {
    localStorage.removeItem('arkade-dollars-intro-v1')
    renderAdvance({
      overrides: {
        config: sampleConfig,
        fetchDeskInfo: async () => sampleDeskInfo,
        fetchPreviewQuote: previewAt48,
        fetchSwapQuote: swapQuote(),
      },
    })
    const intro = await screen.findByTestId('dollars-intro')
    expect(intro).toHaveTextContent('Get dollars against your Bitcoin')
    expect(intro.textContent).not.toMatch(FORBIDDEN)
    fireEvent.click(screen.getByTestId('dollars-intro-start'))
    expect(localStorage.getItem('arkade-dollars-intro-v1')).toBe('1')
  })

  it('shows Choose from the live estimate: the amount, the cap-your-upside choice, the terms and what to lock', async () => {
    const { container } = renderAdvance({
      overrides: {
        config: sampleConfig,
        fetchDeskInfo: async () => sampleDeskInfo,
        fetchPreviewQuote: previewAt48,
        fetchSwapQuote: swapQuote(),
      },
    })

    expect((screen.getByTestId('collateral-advance-amount') as HTMLInputElement).value).toBe('1,000')
    await waitFor(() =>
      expect(screen.getByTestId('collateral-advance-lock').textContent).toMatch(/^[\d.]+ BTC · \$[\d,]+\.\d{2}$/),
    )
    expect(screen.getByTestId('collateral-advance-ltv').textContent).toMatch(/LTV.*50%/)
    expect(screen.getByTestId('collateral-advance-rate-uncapped').getAttribute('aria-checked')).toBe('true')
    expect(screen.getByTestId('collateral-advance-rate-uncapped').textContent).toMatch(/All upside[\d.]+%$/)
    expect(screen.getByTestId('collateral-advance-term').textContent).toMatch(
      /108 days · [A-Z][a-z]{2} \d{1,2}, \d{4}$/,
    )
    expect(screen.getByTestId('collateral-advance-rate-note').textContent).toBe('Keep full Bitcoin exposure.')
    expect(screen.getByTestId('collateral-advance-settled').textContent).toMatch(/^\$[\d,]+\.\d{2}$/)
    expect(screen.getByTestId('collateral-advance-cap').textContent).toBe('No cap')
    expect(container.textContent).not.toMatch(FORBIDDEN)
  })

  it('takes the firm price through quote, verify and fund, then tracks the position', async () => {
    const position = makePosition()
    const executeAdvance = vi.fn(async () => ({
      status: 'filled' as const,
      fillTxid: 'ee'.repeat(32),
      verified: {} as never,
      position,
    }))

    const { reloadWallet, refresh, recordCollateralPosition } = renderAdvance({
      collateralPositions: [position],
      overrides: {
        config: sampleConfig,
        fetchDeskInfo: async () => sampleDeskInfo,
        fetchPreviewQuote: previewAt48,
        fetchSwapQuote: swapQuote(),
        executeAdvance,
      },
    })

    await openFirmPrice()
    const sheet = screen.getByTestId('contract-firm-sheet')
    expect(screen.getByTestId('contract-firm-disclosure').textContent).not.toMatch(/What can you lose/)
    expect(sheet.textContent).toMatch(
      /I get at least \$979\.68 or my Bitcoin back, and never send dollars back\. If Bitcoin ends at or below \$24,000 on [A-Z][a-z]{2} \d{1,2}, \d{4}, none of my locked Bitcoin comes back\./,
    )
    expect(screen.getByTestId('contract-firm-confirm').textContent).toMatch(/^Lock [\d.]+ BTC$/)
    expect(sheet.textContent).not.toMatch(FORBIDDEN)

    fireEvent.click(screen.getByTestId('contract-firm-confirm'))
    await waitFor(() => expect(executeAdvance).toHaveBeenCalledTimes(1))
    expect(executeAdvance).toHaveBeenCalledWith(
      expect.objectContaining({
        spotCents: 4_800_000,
        pinnedEmulatorKeyHex: sampleConfig.emulatorPubkey,
        minTargetUsdc: BigInt(979_680_000),
        request: expect.objectContaining({
          strikeCents: 2_400_000,
          payoutMode: 'usdc',
        }),
      }),
    )
    expect(recordCollateralPosition).toHaveBeenCalledWith(position)
    expect(reloadWallet).toHaveBeenCalled()
    expect(refresh).toHaveBeenCalled()
    expect((await screen.findByTestId('collateral-advance-status')).textContent).toMatch(/Open, 108 days left/)
    const terms = screen.getByTestId('collateral-position-terms').textContent
    expect(terms).toMatch(/Bitcoin locked[\d.]+ BTC · \$[\d,]+\.\d{2}/)
    expect(terms).toMatch(/Owed at maturity\$[\d,]+\.\d{2}/)
    expect(terms).toMatch(/Margin callsNone/)
    expect(screen.getByTestId('collateral-position-outcomes').textContent).toMatch(
      /If Bitcoin ends atYou get back\$[\d,]+Nothing/,
    )
    expect(screen.queryByText('What can you lose?')).not.toBeInTheDocument()
  })

  it('says plainly when the desk refuses the firm price, with nothing sent', async () => {
    renderAdvance({
      overrides: {
        config: sampleConfig,
        fetchDeskInfo: async () => sampleDeskInfo,
        fetchPreviewQuote: previewAt48,
        fetchSwapQuote: swapQuote(),
        executeAdvance: async () => {
          throw new CollateralAdvanceDeskRefusal('float short', 409)
        },
      },
    })

    await openFirmPrice()
    fireEvent.click(screen.getByTestId('contract-firm-confirm'))
    expect((await screen.findByTestId('contract-firm-refused')).textContent).toMatch(
      /The desk can’t fill \$1,000 right now\. Nothing was sent\./,
    )
    expect(document.body.textContent).not.toMatch(/float short/)
    expect(screen.getByTestId('contract-firm-refused-cta').textContent).toBe('Change the amount')
  })

  it('distinguishes transient 503/429 refusals from capacity refusals and offers retry', async () => {
    expect(classifyDeskRefusal(new CollateralAdvanceDeskRefusal('float short', 503))).toBe('capacity')
    expect(classifyDeskRefusal(new CollateralAdvanceDeskRefusal('exposure', 503))).toBe('capacity')
    expect(classifyDeskRefusal(new CollateralAdvanceDeskRefusal('advance cap', 400))).toBe('capacity')
    expect(classifyDeskRefusal(new CollateralAdvanceDeskRefusal('price basis', 503))).toBe('temporary')
    expect(classifyDeskRefusal(new CollateralAdvanceDeskRefusal('price moved', 409))).toBe('temporary')
    expect(classifyDeskRefusal(new CollateralAdvanceDeskRefusal('HTTP 502', 502))).toBe('temporary')
    expect(classifyDeskRefusal(new CollateralAdvanceDeskRefusal('rate limit', 429))).toBe('busy')

    let failPreview = true
    const fetchPreviewQuote = vi.fn<NonNullable<UsdcAdvanceOverrides['fetchPreviewQuote']>>(async (input) => {
      if (failPreview) throw new CollateralAdvanceDeskRefusal('price basis', 503)
      return previewAt48(input)
    })
    renderAdvance({
      overrides: {
        config: sampleConfig,
        fetchDeskInfo: async () => sampleDeskInfo,
        fetchPreviewQuote,
        fetchSwapQuote: swapQuote(),
        executeAdvance: async () => {
          throw new CollateralAdvanceDeskRefusal('rate limit', 429)
        },
      },
    })

    const previewErr = await screen.findByTestId('collateral-advance-error')
    expect(previewErr.textContent).toMatch(/The desk couldn’t price this just now\. Nothing was sent\./)
    expect(previewErr.textContent).not.toMatch(/can’t fill/)

    // Clicking Try again on Choose recovers once the transient basis spike clears.
    failPreview = false
    fireEvent.click(screen.getByTestId('collateral-advance-retry'))
    await openFirmPrice()

    // A 429 on confirm reports busy with a Try again CTA that refreshes the quote instead of closing.
    const callsBeforeConfirm = fetchPreviewQuote.mock.calls.length
    fireEvent.click(screen.getByTestId('contract-firm-confirm'))
    expect((await screen.findByTestId('contract-firm-refused')).textContent).toMatch(
      /The desk is busy right now\. Nothing was sent\. Wait a moment and try again\./,
    )
    expect(screen.getByTestId('contract-firm-refused-cta').textContent).toBe('Try again')
    fireEvent.click(screen.getByTestId('contract-firm-refused-cta'))
    await waitFor(() => expect(fetchPreviewQuote.mock.calls.length).toBeGreaterThan(callsBeforeConfirm))
  })

  it('lets a held price expire and asks the desk again', async () => {
    const fetchPreviewQuote = vi.fn<NonNullable<UsdcAdvanceOverrides['fetchPreviewQuote']>>(async ({ request }) => ({
      ...sampleQuote(request.collateralSats, (request.collateralSats * BigInt(48)) / BigInt(100)),
      valid_until: Math.floor(Date.now() / 1000) - 1,
    }))
    renderAdvance({
      overrides: {
        config: sampleConfig,
        fetchDeskInfo: async () => sampleDeskInfo,
        fetchPreviewQuote,
        fetchSwapQuote: swapQuote(),
      },
    })

    const firmBtn = await screen.findByTestId('collateral-advance-review')
    await waitFor(() => expect(firmBtn).not.toBeDisabled())
    const calls = fetchPreviewQuote.mock.calls.length
    fireEvent.click(firmBtn)
    expect(await screen.findByTestId('contract-firm-expired')).toBeInTheDocument()
    expect(fetchPreviewQuote.mock.calls.length).toBeGreaterThan(calls)
    fireEvent.click(screen.getByTestId('contract-firm-retry'))
    await waitFor(() => expect(fetchPreviewQuote.mock.calls.length).toBeGreaterThan(calls + 2))
  })

  it('starts from the configured minimum when VITE_ADVANCE_MIN_USD sets one', () => {
    renderAdvance({
      overrides: {
        config: { ...sampleConfig, minAdvanceUsd: 100 },
        fetchDeskInfo: async () => sampleDeskInfo,
        fetchPreviewQuote: previewAt48,
        fetchSwapQuote: swapQuote(),
      },
    })
    expect((screen.getByTestId('collateral-advance-amount') as HTMLInputElement).value).toBe('100')
  })

  it('says how much this wallet can get when its Bitcoin covers less than the cap', async () => {
    renderAdvance({
      btcBalance: 100_000,
      overrides: {
        config: sampleConfig,
        fetchDeskInfo: async () => sampleDeskInfo,
        fetchPreviewQuote: previewAt48,
        fetchSwapQuote: swapQuote(),
      },
    })
    await waitFor(() =>
      expect(screen.getByTestId('collateral-advance-hint').textContent).toMatch(
        /^Up to \$\d+ with your Bitcoin · max \$5,000 per position$/,
      ),
    )
  })

  it('offers to add Bitcoin when the wallet holds less than the amount needs', async () => {
    renderAdvance({
      btcBalance: 1_000,
      overrides: {
        config: sampleConfig,
        fetchDeskInfo: async () => sampleDeskInfo,
        fetchPreviewQuote: previewAt48,
        fetchSwapQuote: swapQuote(),
      },
    })

    expect(await screen.findByTestId('contract-add-bitcoin')).toBeInTheDocument()
    expect(screen.getByTestId('collateral-advance-error')).toHaveTextContent(/more than you have to spend/)
    expect(screen.queryByTestId('collateral-advance-review')).not.toBeInTheDocument()
  })

  it('blocks the firm price when the amount exceeds the per-swap cap', async () => {
    renderAdvance({
      overrides: {
        config: sampleConfig,
        fetchDeskInfo: async () => sampleDeskInfo,
        fetchPreviewQuote: previewAt48,
        fetchSwapQuote: swapQuote(BigInt(1_000_000), 105_008), // per-swap cap below the payout this amount needs
      },
    })

    await screen.findByText(/more than one switch to dollars can take/i)
    expect(screen.getByTestId('collateral-advance-review')).toBeDisabled()
  })

  it('locks out a retry when funding is uncertain and offers Check again on the position', async () => {
    const uncertainPos = makePosition({
      rfqId: 'ff'.repeat(32),
      status: 'funding_attempted',
      swapId: 'swap-uncertain',
      fillTxid: undefined,
    })
    const reconcilePosition = vi.fn(async () => {})
    renderAdvance({
      collateralPositions: [uncertainPos],
      overrides: {
        config: sampleConfig,
        fetchDeskInfo: async () => sampleDeskInfo,
        fetchPreviewQuote: previewAt48,
        fetchSwapQuote: swapQuote(),
        executeAdvance: async () => {
          throw new CollateralAdvanceFundingUncertain(uncertainPos, new Error('timeout'))
        },
        reconcilePosition,
      },
    })

    await openFirmPrice()
    fireEvent.click(screen.getByTestId('contract-firm-confirm'))

    await screen.findByText(/Don’t try again/i)
    expect(screen.getByTestId('collateral-advance-status').textContent).toMatch(/Waiting for the desk/)

    // Back on Choose, no second attempt is possible until the position is checked.
    fireEvent.click(screen.getByTestId('header-back-btn'))
    fireEvent.click(await screen.findByTestId('header-back-btn'))
    expect(await screen.findByTestId('collateral-advance-review')).toBeDisabled()

    fireEvent.click(screen.getByTestId('header-aux-btn'))
    fireEvent.click(await screen.findByTestId(`contract-row-${uncertainPos.rfqId}`))
    fireEvent.click(await screen.findByRole('button', { name: /check again/i }))
    await waitFor(() => expect(reconcilePosition).toHaveBeenCalledWith(uncertainPos))
  })

  it('blocks the firm price when the desk returns a foreign emulator key or diverges >1% from wallet spot', async () => {
    const fetchPreviewQuote = vi.fn(previewAt48)
    const { unmount } = renderAdvance({
      overrides: {
        config: sampleConfig,
        fetchDeskInfo: async () => ({ ...sampleDeskInfo, emulatorKey: bytesToHex(pubFromByte(99)) }),
        fetchPreviewQuote,
      },
    })

    await screen.findByText(/key this wallet doesn’t trust/i)
    expect(screen.getByTestId('collateral-advance-review')).toBeDisabled()
    expect(fetchPreviewQuote).not.toHaveBeenCalled()
    unmount()

    const { unmount: unmountSpot } = renderAdvance({
      walletSpotUsd: 48_000,
      overrides: {
        config: sampleConfig,
        fetchDeskInfo: async () => ({ ...sampleDeskInfo, spotCents: 4_200_000 }), // $42,000 vs $48,000 (12.5% drift)
        fetchPreviewQuote,
      },
    })

    await screen.findByText(/12\.50% away from the wallet’s/i)
    expect(screen.getByTestId('collateral-advance-review')).toBeDisabled()
    expect(fetchPreviewQuote).not.toHaveBeenCalled()
    unmountSpot()

    renderAdvance({
      walletSpotUsd: 0,
      overrides: {
        config: sampleConfig,
        fetchDeskInfo: async () => sampleDeskInfo,
        fetchPreviewQuote,
      },
    })

    await screen.findByText(/wallet’s own Bitcoin price/i)
    expect(screen.getByTestId('collateral-advance-review')).toBeDisabled()
    expect(fetchPreviewQuote).not.toHaveBeenCalled()
  })

  it('confirms using the locally pinned emulator key even when /api/v1/info omits emulatorKey', async () => {
    const executeAdvance = vi.fn<NonNullable<UsdcAdvanceOverrides['executeAdvance']>>(async () => ({
      status: 'filled' as const,
      fillTxid: 'ee'.repeat(32),
      verified: {} as never,
      position: makePosition({ rfqId: 'cc'.repeat(32) }),
    }))

    renderAdvance({
      overrides: {
        config: sampleConfig,
        fetchDeskInfo: async () => ({ ...sampleDeskInfo, emulatorKey: '' }),
        fetchPreviewQuote: previewAt48,
        fetchSwapQuote: swapQuote(),
        executeAdvance,
      },
    })

    await openFirmPrice()
    fireEvent.click(screen.getByTestId('contract-firm-confirm'))

    await waitFor(() => expect(executeAdvance).toHaveBeenCalledTimes(1))
    const callArg = executeAdvance.mock.calls[0]?.[0]
    expect(callArg?.pinnedEmulatorKeyHex).toBe(sampleConfig.emulatorPubkey)
    expect(callArg?.reportedDeskEmulatorKeyHex).toBeUndefined()
  })

  it('solves Bitcoin to lock for both gains options without grossing up past the requested dollar amount', async () => {
    const fetchPreviewQuote = vi.fn<NonNullable<UsdcAdvanceOverrides['fetchPreviewQuote']>>(async ({ request }) =>
      sampleQuote(
        request.collateralSats,
        (request.collateralSats * BigInt(request.kind === 7 ? 50 : 48)) / BigInt(100),
      ),
    )
    const fetchSwapQuote = vi.fn(swapQuote())
    renderAdvance({
      overrides: { config: sampleConfig, fetchDeskInfo: async () => sampleDeskInfo, fetchPreviewQuote, fetchSwapQuote },
    })

    await waitFor(() => expect(screen.getByTestId('collateral-advance-review')).not.toBeDisabled())
    const capped = screen.getByTestId('collateral-advance-rate-capped')
    expect(capped.textContent).toMatch(/Cap \+60%[\d.]+%/)
    fireEvent.click(capped)
    await waitFor(() => expect(capped.getAttribute('aria-checked')).toBe('true'))
    expect(screen.getByTestId('collateral-advance-rate-note').textContent).toMatch(
      /^You give up gains above \$76,800\.$/,
    )
    expect(screen.getByTestId('collateral-advance-cap').textContent).toMatch(/^\$[\d,]+\.\d{2}$/)
    fireEvent.click(screen.getByTestId('collateral-advance-cap-help'))
    expect((await screen.findByTestId('collateral-advance-cap-help-sheet')).textContent).toMatch(/Capping your upside/)
    fireEvent.click(screen.getByTestId('collateral-advance-cap-help-done'))
    expect(fetchPreviewQuote.mock.calls.map(([input]) => input.request.kind).sort()).toEqual([0, 7])

    // Only one swap quote is fetched at the exact BTC advance for $1,000 (no gross-up).
    expect(fetchSwapQuote).toHaveBeenCalledTimes(1)
    expect(fetchSwapQuote).toHaveBeenCalledWith(BigInt(2_083_333))

    await openFirmPrice()
    expect(screen.getByTestId('contract-firm-figure').textContent).toBe('$989.58')
    expect(screen.getByTestId('contract-firm-sheet').textContent).toMatch(/You receive about\$989\.58/)
    expect(document.body.textContent).not.toMatch(FORBIDDEN)
  })

  it('allows requesting right up to the desk advance cap in USD mode ($499 and $500)', async () => {
    const fetchPreviewQuote = vi.fn(previewAt48)
    renderAdvance({
      overrides: {
        config: { ...sampleConfig, minAdvanceUsd: 10 },
        fetchDeskInfo: async () => ({ ...sampleDeskInfo, maxAdvanceCents: 50_000 }),
        fetchPreviewQuote,
        fetchSwapQuote: swapQuote(),
      },
    })

    const input = screen.getByTestId('collateral-advance-amount')
    fireEvent.change(input, { target: { value: '500' } })
    const firmBtn = screen.getByTestId('collateral-advance-review')
    await waitFor(() => expect(firmBtn).not.toBeDisabled())
    expect(screen.queryByTestId('collateral-advance-error')).not.toBeInTheDocument()
    await openFirmPrice()
    expect(screen.getByTestId('contract-firm-figure').textContent).toBe('$494.79')
  })

  it('refuses amounts above the per-position cap before any quote is requested', async () => {
    const fetchPreviewQuote = vi.fn(previewAt48)
    renderAdvance({
      overrides: {
        config: sampleConfig,
        fetchDeskInfo: async () => sampleDeskInfo,
        fetchPreviewQuote,
        fetchSwapQuote: swapQuote(),
      },
    })

    const firmBtn = await screen.findByTestId('collateral-advance-review')
    await waitFor(() => expect(firmBtn).not.toBeDisabled())
    fetchPreviewQuote.mockClear()
    fireEvent.change(screen.getByTestId('collateral-advance-amount'), { target: { value: '6,000' } })

    await screen.findByText(/most you can get is \$5,000/i)
    await waitFor(() => expect(firmBtn).toBeDisabled())
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(fetchPreviewQuote).not.toHaveBeenCalled()
  })

  it('changes the share of value from a picker and re-quotes at the new price', async () => {
    const fetchPreviewQuote = vi.fn(previewAt48)
    renderAdvance({
      overrides: {
        config: sampleConfig,
        fetchDeskInfo: async () => sampleDeskInfo,
        fetchPreviewQuote,
        fetchSwapQuote: swapQuote(),
      },
    })

    const ltvField = await screen.findByTestId('collateral-advance-ltv')
    expect(ltvField.textContent).toMatch(/50%/)
    fireEvent.click(ltvField)
    const sixty = await screen.findByRole('radio', { name: /60%/ })
    expect(sixty.textContent).toMatch(/about [\d.]+ BTC · \$[\d,]+\.\d{2}/)
    fireEvent.click(sixty)

    await waitFor(() => expect(screen.getByTestId('collateral-advance-ltv').textContent).toMatch(/60%/))
    await waitFor(() =>
      expect(fetchPreviewQuote.mock.calls.some(([input]) => input.request.strikeCents === 2_880_000)).toBe(true),
    )
  })

  it('wires Mutinynet USD payout through the live Arkade USDT asset swap rail without an Arbitrum session', async () => {
    const fetchPreviewQuote = vi.fn(previewAt48)
    const executeAdvance = vi.fn<NonNullable<UsdcAdvanceOverrides['executeAdvance']>>(async ({ request }) => ({
      status: 'filled' as const,
      fillTxid: 'ee'.repeat(32),
      verified: { payoutSats: BigInt(106_000) } as never,
      position: makePosition({
        rfqId: 'ef'.repeat(32),
        payoutMode: request.payoutMode,
        kind: request.kind,
        strikeCents: request.strikeCents,
        limitCents: request.limitCents,
        payoutPkScriptHex: userPkScriptHex,
        collateralSats: request.collateralSats.toString(),
        premiumSats: (request.collateralSats - BigInt(106_000)).toString(),
        payoutSats: '106000',
        expiry: request.expirySec,
      }),
    }))
    const exchange = vi.fn(async () => ({ id: 'swap-ark-usd-1' }))

    renderAdvance({
      usdcSession: null,
      swapMarkets: [sampleMutinynetUsdMarket],
      exchange,
      overrides: {
        config: sampleConfig,
        fetchDeskInfo: async () => sampleDeskInfo,
        fetchPreviewQuote,
        executeAdvance,
      },
    })

    // Defaults to $50 on Mutinynet without a Satora session, asks for indicative quotes, and promises about $50
    expect((screen.getByTestId('collateral-advance-amount') as HTMLInputElement).value).toBe('50')
    await openFirmPrice()
    expect(fetchPreviewQuote.mock.calls.every(([arg]) => arg.indicative === true)).toBe(true)
    // Compressed 66-hex wallet.pubkey must be normalized to 64-hex x-only in RFQ requests
    expect(fetchPreviewQuote.mock.calls.every(([arg]) => arg.request.userPubkey === bytesToHex(userPk))).toBe(true)
    expect(screen.getByTestId('contract-firm-figure').textContent).toMatch(/^\$49\.9\d$/)
    expect(screen.getByTestId('contract-firm-sheet').textContent).toMatch(/You receive about\$49\.9\d/)
    expect(document.body.textContent).not.toMatch(
      /\b(loan|borrow|borrowing|interest|repay|repayment|Satora|Arbitrum)\b/i,
    )

    fireEvent.click(screen.getByTestId('contract-firm-confirm'))

    await waitFor(() => expect(executeAdvance).toHaveBeenCalledTimes(1))
    // Leg 1 settles BTC payout to wallet; Leg 2 converts payoutSats -> MUTINYNET_USDT_ASSET_ID via SwapsContext.exchange
    expect(executeAdvance.mock.calls[0]?.[0].request.payoutMode).toBe('btc')
    await waitFor(() => expect(exchange).toHaveBeenCalledTimes(1))
  })

  it('passes explicit minTargetUsdc on Satora confirmation and settles early from Track', async () => {
    const nowSec = Math.floor(Date.now() / 1000)
    const filledPos = makePosition({
      rfqId: '91'.repeat(32),
      payoutPkScriptHex: userPkScriptHex,
      collateralSats: '4000000',
      premiumSats: '2080000',
      payoutSats: '1920000',
      deadline: nowSec - 120,
      expiry: nowSec + 90 * 86_400,
      fillTxid: '92'.repeat(32),
      createdAt: (nowSec - 600) * 1000,
      updatedAt: (nowSec - 120) * 1000,
    })

    const executeAdvance = vi.fn<NonNullable<UsdcAdvanceOverrides['executeAdvance']>>(async () => ({
      status: 'filled' as const,
      fillTxid: '92'.repeat(32),
      verified: {} as never,
      position: filledPos,
    }))
    const requestCloseQuote = vi.fn<NonNullable<UsdcAdvanceOverrides['requestCloseQuote']>>(async () => ({
      closeId: '93'.repeat(32),
      rfqId: filledPos.rfqId,
      validUntil: nowSec + 30,
      closeDeadline: nowSec + 30,
      vaultTxid: '92'.repeat(32),
      vaultVout: 0,
      lockedSats: BigInt(4_000_000),
      holderAmountSats: BigInt(1_850_000),
      writerAmountSats: BigInt(2_150_000),
      userPayoutSats: BigInt(1_850_000),
      fairHolderAmountSats: BigInt(1_870_000),
      spotCents: 4_800_000,
      vol: 0.72,
      solverPubkey: sampleConfig.deskPubkey!,
    }))
    const executeClose = vi.fn<NonNullable<UsdcAdvanceOverrides['executeClose']>>(async (pos, quote) => ({
      closeId: quote.closeId,
      closeTxid: '94'.repeat(32),
      userPayoutSats: quote.userPayoutSats,
      position: {
        ...pos,
        status: 'closed' as const,
        closeTxid: '94'.repeat(32),
        closePayoutSats: quote.userPayoutSats.toString(),
        closedAt: Date.now(),
        updatedAt: Date.now(),
      },
    }))
    const recordCollateralPosition = vi.fn()

    renderAdvance({
      collateralPositions: [filledPos],
      recordCollateralPosition,
      overrides: {
        config: sampleConfig,
        fetchDeskInfo: async () => ({ ...sampleDeskInfo, maxAdvanceCents: 500_000 }),
        fetchPreviewQuote: previewAt48,
        fetchSwapQuote: swapQuote(),
        executeAdvance,
        requestCloseQuote,
        executeClose,
      },
    })

    // 1. Satora confirmation passes explicit 1%-slippage minTargetUsdc ($979.68 = 979_680_000)
    await openFirmPrice()
    fireEvent.click(screen.getByTestId('contract-firm-confirm'))
    await waitFor(() => expect(executeAdvance).toHaveBeenCalledTimes(1))
    expect(executeAdvance.mock.calls[0]?.[0].minTargetUsdc).toBe(BigInt(979_680_000))

    // 2. Track opens on the filled position; settle early takes its own firm price
    fireEvent.click(await screen.findByTestId(`collateral-early-settle-${filledPos.rfqId}`))
    await waitFor(() => expect(requestCloseQuote).toHaveBeenCalledWith(filledPos))
    expect((await screen.findByTestId('contract-firm-figure')).textContent).toBe('0.0185 BTC')
    expect(Number(screen.getByRole('progressbar').getAttribute('aria-valuemax'))).toBeLessThanOrEqual(31)
    expect(screen.getByTestId('contract-firm-sheet').textContent).not.toMatch(FORBIDDEN)
    fireEvent.click(screen.getByTestId('contract-firm-ack'))
    expect(screen.getByTestId('contract-firm-confirm').textContent).toBe('Take back 0.0185 BTC')
    fireEvent.click(screen.getByTestId('contract-firm-confirm'))
    await waitFor(() => expect(executeClose).toHaveBeenCalledTimes(1))
    expect(recordCollateralPosition).toHaveBeenCalledWith(
      expect.objectContaining({ rfqId: filledPos.rfqId, status: 'closed', closeTxid: '94'.repeat(32) }),
    )
  })

  it('opens the position Home asked for on arrival and lists every contract', async () => {
    const ended = makePosition({ rfqId: 'a1'.repeat(32), status: 'closed', closePayoutSats: '1850000' })
    const open = makePosition({ rfqId: 'a2'.repeat(32) })
    openContractOnArrival(ended.rfqId)
    renderAdvance({
      collateralPositions: [open, ended],
      overrides: { config: sampleConfig, fetchDeskInfo: async () => sampleDeskInfo, fetchPreviewQuote: previewAt48 },
    })

    expect((await screen.findByTestId('collateral-advance-status')).textContent).toMatch(
      /Settled early, 0\.0185 BTC came back/,
    )
    fireEvent.click(screen.getByTestId('header-back-btn'))
    expect(await screen.findByTestId(`contract-row-${open.rfqId}`)).toBeInTheDocument()
    expect(screen.queryByTestId(`contract-row-${ended.rfqId}`)).toBeNull()
  })

  it('keeps the firm drawer locked during quoting and verifying stages without unchecking the acknowledgement', async () => {
    const position = makePosition()
    let finishAdvance!: (out: {
      status: 'filled'
      fillTxid: string
      verified: never
      position: CollateralAdvancePositionRecord
    }) => void
    const executeAdvance = vi.fn<NonNullable<UsdcAdvanceOverrides['executeAdvance']>>(
      ({ onStage }) =>
        new Promise((resolve) => {
          onStage('quoting')
          onStage('verifying')
          finishAdvance = resolve
        }),
    )

    renderAdvance({
      collateralPositions: [position],
      overrides: {
        config: sampleConfig,
        fetchDeskInfo: async () => sampleDeskInfo,
        fetchPreviewQuote: previewAt48,
        fetchSwapQuote: swapQuote(),
        executeAdvance,
      },
    })

    await openFirmPrice()
    fireEvent.click(screen.getByTestId('contract-firm-confirm'))
    await waitFor(() => expect(executeAdvance).toHaveBeenCalledTimes(1))
    // Must stay on the held figure (busy) instead of flipping back to the fetching skeleton or unchecking ack
    expect(screen.getByTestId('contract-firm-figure')).toBeInTheDocument()
    expect(screen.getByTestId('contract-firm-ack')).toBeChecked()
    expect(screen.getByTestId('contract-firm-ack')).toBeDisabled()
    expect(screen.getByTestId('contract-firm-confirm')).toHaveAttribute('aria-busy', 'true')

    await act(async () =>
      finishAdvance({ status: 'filled', fillTxid: 'ee'.repeat(32), verified: {} as never, position }),
    )
    expect(await screen.findByTestId('collateral-advance-status')).toBeInTheDocument()
  })

  it('refreshes an estimate that expired while sitting on Choose instead of flashing expired', async () => {
    let fakeNow = Date.now()
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow)
    try {
      const fetchPreviewQuote = vi.fn<NonNullable<UsdcAdvanceOverrides['fetchPreviewQuote']>>(async ({ request }) => ({
        ...sampleQuote(request.collateralSats, (request.collateralSats * BigInt(48)) / BigInt(100)),
        valid_until: Math.floor(fakeNow / 1000) + 60,
      }))
      renderAdvance({
        overrides: {
          config: sampleConfig,
          fetchDeskInfo: async () => sampleDeskInfo,
          fetchPreviewQuote,
          fetchSwapQuote: swapQuote(),
        },
      })

      const firmBtn = await screen.findByTestId('collateral-advance-review')
      await waitFor(() => expect(firmBtn).not.toBeDisabled())
      const callsBefore = fetchPreviewQuote.mock.calls.length

      // Advance wall clock 90s past the 60s valid_until without ticking Choose
      fakeNow += 90_000
      fireEvent.click(firmBtn)
      await waitFor(() => expect(fetchPreviewQuote.mock.calls.length).toBeGreaterThan(callsBefore))
      expect(await screen.findByTestId('contract-firm-figure')).toBeInTheDocument()
      expect(screen.queryByTestId('contract-firm-expired')).not.toBeInTheDocument()
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('surfaces a close-quote retry failure on an expired sheet and scopes Track errors per position', async () => {
    const nowSec = Math.floor(Date.now() / 1000)
    const posA = makePosition({ rfqId: 'b1'.repeat(32), status: 'filled' })
    const posB = makePosition({ rfqId: 'b2'.repeat(32), status: 'recovery_needed' })
    let attempt = 0
    const requestCloseQuote = vi.fn<NonNullable<UsdcAdvanceOverrides['requestCloseQuote']>>(async () => {
      attempt += 1
      if (attempt === 1) {
        return {
          closeId: 'c1'.repeat(32),
          rfqId: posA.rfqId,
          validUntil: nowSec - 1,
          closeDeadline: nowSec - 1,
          vaultTxid: 'ee'.repeat(32),
          vaultVout: 0,
          lockedSats: BigInt(25_000_000),
          holderAmountSats: BigInt(12_000_000),
          writerAmountSats: BigInt(13_000_000),
          userPayoutSats: BigInt(12_000_000),
          fairHolderAmountSats: BigInt(12_000_000),
          spotCents: 4_800_000,
          vol: 0.72,
          solverPubkey: sampleConfig.deskPubkey!,
        }
      }
      throw new Error('Desk temporarily unavailable')
    })
    const reconcilePosition = vi.fn(async () => {
      throw new Error('Indexer offline')
    })

    openContractOnArrival(posA.rfqId, 'dollars')
    renderAdvance({
      collateralPositions: [posA, posB],
      overrides: {
        config: sampleConfig,
        fetchDeskInfo: async () => sampleDeskInfo,
        fetchPreviewQuote: previewAt48,
        requestCloseQuote,
        reconcilePosition,
      },
    })

    fireEvent.click(await screen.findByTestId(`collateral-early-settle-${posA.rfqId}`))
    expect(await screen.findByTestId('contract-firm-expired')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('contract-firm-retry'))
    expect(await screen.findByText('Desk temporarily unavailable')).toBeInTheDocument()

    // Back to list, open posB, trigger reconcile error, then back to posA — posB's error must not leak to posA
    fireEvent.click(screen.getByTestId('header-back-btn'))
    fireEvent.click(await screen.findByTestId(`contract-row-${posB.rfqId}`))
    fireEvent.click(await screen.findByRole('button', { name: /check again/i }))
    expect(await screen.findByText('Indexer offline')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('header-back-btn'))
    fireEvent.click(await screen.findByTestId(`contract-row-${posA.rfqId}`))
    expect(screen.queryByText('Indexer offline')).not.toBeInTheDocument()
  })

  it('displays maturity-settled positions with their settled payout instead of settled-early copy', async () => {
    const settledWithReturn = makePosition({
      rfqId: '55'.repeat(32),
      status: 'settled',
      settleTxid: '66'.repeat(32),
      settlePayoutSats: '4000000',
      settledAt: Date.now(),
    })
    openContractOnArrival(settledWithReturn.rfqId, 'dollars')
    renderAdvance({
      collateralPositions: [settledWithReturn],
      overrides: {
        config: sampleConfig,
        fetchDeskInfo: async () => sampleDeskInfo,
        fetchPreviewQuote: previewAt48,
      },
    })
    const status = await screen.findByTestId('collateral-advance-status')
    expect(status.textContent).toMatch(/Settled, 0\.04 BTC came back/)
    expect(status.textContent).not.toMatch(/Settled early/)
  })
})

describe('Get dollars status mapping', () => {
  const now = Math.floor(Date.now() / 1000)
  it.each([
    [{ status: 'funding_attempted' }, 'waiting'],
    [{ status: 'funding_attempted', error: 'timeout' }, 'action'],
    [{ status: 'funding_attempted', deadline: now - 1 }, 'action'],
    [{ status: 'cancelling' }, 'waiting'],
    [{ status: 'filled' }, 'open'],
    [{ status: 'filled', expiry: now - 1 }, 'settling'],
    [{ status: 'settled' }, 'settled'],
    [{ status: 'closed' }, 'settled'],
    [{ status: 'cancelled', cancelTxid: 'ab'.repeat(32) }, 'returned'],
    [{ status: 'cancelled', cancelTxid: 'ab'.repeat(32), swapForgetPending: true }, 'waiting'],
    [{ status: 'cancelled', deadline: now + 180 }, 'waiting'],
    [{ status: 'cancelled', deadline: now - 90_000 }, 'returned'],
    [{ status: 'recovery_needed' }, 'action'],
  ] as const)('%o is %s', (over, status) => {
    expect(advanceStatus(makePosition(over as Partial<CollateralAdvancePositionRecord>), now)).toBe(status)
  })

  it('builds a contract row from the stored record alone and formats sub-100-sat BTC without scientific notation', () => {
    const row = advanceRow(makePosition({ payoutMode: 'btc' }), now)
    expect(row).toMatchObject({ id: 'dd'.repeat(32), icon: 'dollar', title: '0.12 BTC for 0.25 BTC', status: 'open' })
    expect(row.sub).toMatch(/^Until [A-Z][a-z]{2} \d{1,2}, \d{4}$/)
    expect(row.endsAt).toBe(makePosition().expiry)
    expect(btc(50)).toBe('0.0000005 BTC')
    expect(btc(99)).toBe('0.00000099 BTC')
  })
})
