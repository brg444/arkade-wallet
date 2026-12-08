import { DefaultVtxo } from '@arkade-os/sdk'
import type { DiscoveredMarket } from '@arkade-os/solver-discovery'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { MUTINYNET_USDT_ASSET_ID } from '../../../lib/accountAssets'
import {
  COLLATERAL_ADVANCE_MIN_VOID_AFTER_S,
  CollateralAdvanceFundingUncertain,
  SOVEREIGN_OPTION_INTENT_V2_PROGRAM_ID,
  SOVEREIGN_OPTION_VAULT_V4_PROGRAM_ID,
  type CollateralAdvancePositionRecord,
  type SovereignCollateralQuote,
} from '../../../lib/usdc/collateralAdvance'
import type { SovereignDeskInfo } from '../../../lib/usdc/collateralAdvanceLive'
import { AspContext } from '../../../providers/asp'
import { ConfigContext } from '../../../providers/config'
import { FiatContext } from '../../../providers/fiat'
import { LanguageProvider } from '../../../providers/language'
import { NavigationContext } from '../../../providers/navigation'
import { SwapsContext } from '../../../providers/swaps'
import { UsdcContext } from '../../../providers/usdc'
import { WalletContext } from '../../../providers/wallet'
import UsdcAdvance, { type UsdcAdvanceOverrides } from '../../../screens/Wallet/Usdc/Advance'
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

const openReview = async () => {
  if (screen.queryByTestId('collateral-advance-confirm')) return
  const reviewBtn = await screen.findByTestId('collateral-advance-review')
  await waitFor(() => expect(reviewBtn).not.toBeDisabled())
  fireEvent.click(reviewBtn)
  const confirmBtn = await screen.findByTestId('collateral-advance-confirm')
  expect(confirmBtn).toBeDisabled()
  fireEvent.click(screen.getByTestId('collateral-advance-ack'))
}

describe('UsdcAdvance screen', () => {
  it('renders live all-in cost disclosure with non-loan copy and executes happy path', async () => {
    const position: CollateralAdvancePositionRecord = {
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
    }

    const executeAdvance = vi.fn(async () => ({
      status: 'filled' as const,
      fillTxid: 'ee'.repeat(32),
      verified: {} as never,
      position,
    }))

    const { container, reloadWallet, refresh, recordCollateralPosition } = renderAdvance({
      overrides: {
        config: sampleConfig,
        fetchDeskInfo: async () => sampleDeskInfo,
        fetchPreviewQuote: async ({ request }) =>
          sampleQuote(request.collateralSats, (request.collateralSats * BigInt(48)) / BigInt(100)),
        fetchSwapQuote: async (sats) => ({
          sourceAmount: sats,
          targetAmount: sats * BigInt(475), // $47,500 per Bitcoin after swap costs
          minSats: BigInt(335),
          maxSats: BigInt(20_000_000),
          feeSats: 60_008,
        }),
        executeAdvance,
      },
    })

    await openReview()
    const disclosure = await screen.findByTestId('collateral-advance-disclosure')
    expect(disclosure.textContent).toMatch(/Estimated USD payout includes option cost plus Satora fees/)
    expect(container.textContent).not.toMatch(/\bloan\b|\bborrow/i)

    await openReview()
    const confirmBtn = screen.getByTestId('collateral-advance-confirm')
    await waitFor(() => expect(confirmBtn).not.toBeDisabled())
    fireEvent.click(confirmBtn)

    await waitFor(() => expect(executeAdvance).toHaveBeenCalledTimes(1))
    expect(recordCollateralPosition).toHaveBeenCalledWith(position)
    expect(reloadWallet).toHaveBeenCalled()
    expect(refresh).toHaveBeenCalled()
  })

  it('blocks confirmation when advance exceeds Satora per-swap cap', async () => {
    renderAdvance({
      overrides: {
        config: sampleConfig,
        fetchDeskInfo: async () => sampleDeskInfo,
        fetchPreviewQuote: async ({ request }) =>
          sampleQuote(request.collateralSats, (request.collateralSats * BigInt(48)) / BigInt(100)),
        fetchSwapQuote: async (sats) => ({
          sourceAmount: sats,
          targetAmount: sats * BigInt(475),
          minSats: BigInt(335),
          maxSats: BigInt(1_000_000), // per-swap cap below the payout this amount needs
          feeSats: 105_008,
        }),
      },
    })

    await screen.findByText(/exceeds Satora’s per-swap cap/i)
    expect(screen.getByTestId('collateral-advance-review')).toBeDisabled()
  })

  it('locks out retry on CollateralAdvanceFundingUncertain and renders Reconcile for pending positions', async () => {
    const uncertainPos: CollateralAdvancePositionRecord = {
      rfqId: 'ff'.repeat(32),
      status: 'funding_attempted',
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
      swapId: 'swap-uncertain',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }

    const reconcilePosition = vi.fn(async () => {})
    renderAdvance({
      collateralPositions: [uncertainPos],
      overrides: {
        config: sampleConfig,
        fetchDeskInfo: async () => sampleDeskInfo,
        fetchPreviewQuote: async ({ request }) =>
          sampleQuote(request.collateralSats, (request.collateralSats * BigInt(48)) / BigInt(100)),
        fetchSwapQuote: async (sats) => ({
          sourceAmount: sats,
          targetAmount: sats * BigInt(475),
          minSats: BigInt(335),
          maxSats: BigInt(20_000_000),
          feeSats: 60_008,
        }),
        executeAdvance: async () => {
          throw new CollateralAdvanceFundingUncertain(uncertainPos, new Error('timeout'))
        },
        reconcilePosition,
      },
    })

    await openReview()
    const confirmBtn = screen.getByTestId('collateral-advance-confirm')
    await waitFor(() => expect(confirmBtn).not.toBeDisabled())
    fireEvent.click(confirmBtn)

    await screen.findByText(/Do not retry/i)
    expect(confirmBtn).toBeDisabled()
    const reconcileBtn = screen.getByRole('button', { name: /check status/i })
    fireEvent.click(reconcileBtn)
    await waitFor(() => expect(reconcilePosition).toHaveBeenCalledWith(uncertainPos))
  })

  it('blocks confirmation when desk returns a foreign emulator key or diverges >1% from wallet spot', async () => {
    const fetchPreviewQuote = vi.fn(async ({ request }) =>
      sampleQuote(request.collateralSats, (request.collateralSats * BigInt(48)) / BigInt(100)),
    )
    const { unmount } = renderAdvance({
      overrides: {
        config: sampleConfig,
        fetchDeskInfo: async () => ({ ...sampleDeskInfo, emulatorKey: bytesToHex(pubFromByte(99)) }),
        fetchPreviewQuote,
      },
    })

    await screen.findByText(/foreign emulator key/i)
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

    await screen.findByText(/differs from wallet market price/i)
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

    await screen.findByText(/independent wallet BTC\/USD market price/i)
    expect(screen.getByTestId('collateral-advance-review')).toBeDisabled()
    expect(fetchPreviewQuote).not.toHaveBeenCalled()
  })

  it('confirms using the locally pinned emulator key even when /api/v1/info omits emulatorKey', async () => {
    const executeAdvance = vi.fn<NonNullable<UsdcAdvanceOverrides['executeAdvance']>>(async () => ({
      status: 'filled' as const,
      fillTxid: 'ee'.repeat(32),
      verified: {} as never,
      position: {
        rfqId: 'cc'.repeat(32),
        status: 'filled' as const,
        payoutMode: 'usdc' as const,
        kind: 7 as const,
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
      },
    }))

    renderAdvance({
      overrides: {
        config: sampleConfig,
        fetchDeskInfo: async () => ({ ...sampleDeskInfo, emulatorKey: '' }),
        fetchPreviewQuote: async ({ request }) =>
          sampleQuote(request.collateralSats, (request.collateralSats * BigInt(48)) / BigInt(100)),
        fetchSwapQuote: async (sats) => ({
          sourceAmount: sats,
          targetAmount: sats * BigInt(475),
          minSats: BigInt(335),
          maxSats: BigInt(20_000_000),
          feeSats: 60_008,
        }),
        executeAdvance,
      },
    })

    await openReview()
    const confirmBtn = screen.getByTestId('collateral-advance-confirm')
    await waitFor(() => expect(confirmBtn).not.toBeDisabled())
    fireEvent.click(confirmBtn)

    await waitFor(() => expect(executeAdvance).toHaveBeenCalledTimes(1))
    const callArg = executeAdvance.mock.calls[0]?.[0]
    expect(callArg?.pinnedEmulatorKeyHex).toBe(sampleConfig.emulatorPubkey)
    expect(callArg?.reportedDeskEmulatorKeyHex).toBeUndefined()
  })
  it('solves collateral from the dollar target, shows both rates and promises at least the amount asked for', async () => {
    const fetchPreviewQuote = vi.fn<NonNullable<UsdcAdvanceOverrides['fetchPreviewQuote']>>(async ({ request }) =>
      sampleQuote(
        request.collateralSats,
        (request.collateralSats * BigInt(request.kind === 7 ? 50 : 48)) / BigInt(100),
      ),
    )
    const fetchSwapQuote = vi.fn(async (sats: bigint) => ({
      sourceAmount: sats,
      targetAmount: sats * BigInt(475),
      minSats: BigInt(335),
      maxSats: BigInt(20_000_000),
      feeSats: 60_008,
    }))
    renderAdvance({
      overrides: { config: sampleConfig, fetchDeskInfo: async () => sampleDeskInfo, fetchPreviewQuote, fetchSwapQuote },
    })

    const uncapped = await screen.findByTestId('collateral-advance-rate-uncapped')
    const capped = screen.getByTestId('collateral-advance-rate-capped')
    await waitFor(() => expect(uncapped.textContent).toMatch(/\d+\.\d%/))
    expect(capped.textContent).toMatch(/\d+\.\d%/)
    fireEvent.click(capped)
    await waitFor(() =>
      expect(screen.getByTestId('collateral-advance-rate-note').textContent).toMatch(/give up gains above .* less\./),
    )
    fireEvent.click(uncapped)
    expect(fetchPreviewQuote.mock.calls.map(([input]) => input.request.kind).sort()).toEqual([0, 7])

    // The swap is quoted a second time at the grossed-up payout, which must clear the target plus buffer.
    const finalSwapSats = fetchSwapQuote.mock.calls[fetchSwapQuote.mock.calls.length - 1]?.[0] ?? BigInt(0)
    expect(Number(finalSwapSats * BigInt(475)) / 1e6).toBeGreaterThanOrEqual(1_010)

    await openReview()
    expect(screen.getByTestId('collateral-advance-hero-label').textContent).toBe('You receive at least')
    expect(screen.getByTestId('collateral-advance-hero').textContent).toBe('$1,000.00')
    expect(document.body.textContent).toMatch(/at least \$1,000\.00, or your Bitcoin advance returns/i)
    expect(document.body.textContent).not.toMatch(/\b(loan|borrow|borrowing|interest|repay|repayment)\b/i)
  })

  it('refuses amounts above the per-position cap before any quote is requested', async () => {
    const fetchPreviewQuote = vi.fn<NonNullable<UsdcAdvanceOverrides['fetchPreviewQuote']>>(async ({ request }) =>
      sampleQuote(request.collateralSats, (request.collateralSats * BigInt(48)) / BigInt(100)),
    )
    renderAdvance({
      overrides: {
        config: sampleConfig,
        fetchDeskInfo: async () => sampleDeskInfo,
        fetchPreviewQuote,
        fetchSwapQuote: async (sats) => ({
          sourceAmount: sats,
          targetAmount: sats * BigInt(475),
          minSats: BigInt(335),
          maxSats: BigInt(20_000_000),
          feeSats: 60_008,
        }),
      },
    })

    const reviewBtn = await screen.findByTestId('collateral-advance-review')
    await waitFor(() => expect(reviewBtn).not.toBeDisabled())
    fetchPreviewQuote.mockClear()
    fireEvent.change(screen.getByTestId('collateral-advance-amount'), { target: { value: '6,000' } })

    await screen.findByText(/most you can request is \$5,000/i)
    await waitFor(() => expect(reviewBtn).toBeDisabled())
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(fetchPreviewQuote).not.toHaveBeenCalled()
  })
  it('changes LTV from a picker sheet and re-quotes at the new strike', async () => {
    const fetchPreviewQuote = vi.fn<NonNullable<UsdcAdvanceOverrides['fetchPreviewQuote']>>(async ({ request }) =>
      sampleQuote(request.collateralSats, (request.collateralSats * BigInt(48)) / BigInt(100)),
    )
    renderAdvance({
      overrides: {
        config: sampleConfig,
        fetchDeskInfo: async () => sampleDeskInfo,
        fetchPreviewQuote,
        fetchSwapQuote: async (sats) => ({
          sourceAmount: sats,
          targetAmount: sats * BigInt(475),
          minSats: BigInt(335),
          maxSats: BigInt(20_000_000),
          feeSats: 60_008,
        }),
      },
    })

    const ltvField = await screen.findByTestId('collateral-advance-ltv')
    expect(ltvField.textContent).toMatch(/50%/)
    fireEvent.click(ltvField)
    fireEvent.click(await screen.findByRole('radio', { name: /60%/ }))

    await waitFor(() => expect(screen.getByTestId('collateral-advance-ltv').textContent).toMatch(/60%/))
    await waitFor(() =>
      expect(fetchPreviewQuote.mock.calls.some(([input]) => input.request.strikeCents === 2_880_000)).toBe(true),
    )
  })
  it('explains the upside cap in a drawer with both options side by side', async () => {
    renderAdvance({
      overrides: {
        config: sampleConfig,
        fetchDeskInfo: async () => sampleDeskInfo,
        fetchPreviewQuote: async ({ request }) =>
          sampleQuote(
            request.collateralSats,
            (request.collateralSats * BigInt(request.kind === 7 ? 50 : 48)) / BigInt(100),
          ),
        fetchSwapQuote: async (sats) => ({
          sourceAmount: sats,
          targetAmount: sats * BigInt(475),
          minSats: BigInt(335),
          maxSats: BigInt(20_000_000),
          feeSats: 60_008,
        }),
      },
    })

    await waitFor(() => expect(screen.getByTestId('collateral-advance-rate-capped').textContent).toMatch(/\d+\.\d%/))
    fireEvent.click(screen.getByRole('button', { name: /what does capping your upside mean/i }))
    const sheet = await screen.findByTestId('collateral-advance-cap-help-sheet')
    expect(sheet.textContent).toMatch(/gains above the cap go to the desk/i)
    const rows = sheet.querySelectorAll('[role="row"]')
    expect(rows.length).toBe(5)
    expect(rows[4]?.textContent).toMatch(/Annual cost.*\d+\.\d%.*\d+\.\d%/)
  })

  it('wires Mutinynet USD payout through the live Arkade USDT asset swap rail without an Arbitrum session', async () => {
    const fetchPreviewQuote = vi.fn<NonNullable<UsdcAdvanceOverrides['fetchPreviewQuote']>>(async ({ request }) =>
      sampleQuote(request.collateralSats, (request.collateralSats * BigInt(48)) / BigInt(100)),
    )
    const executeAdvance = vi.fn<NonNullable<UsdcAdvanceOverrides['executeAdvance']>>(async ({ request }) => ({
      status: 'filled' as const,
      fillTxid: 'ee'.repeat(32),
      verified: { payoutSats: BigInt(106_000) } as never,
      position: {
        rfqId: 'ef'.repeat(32),
        status: 'filled' as const,
        payoutMode: request.payoutMode,
        kind: request.kind,
        strikeCents: request.strikeCents,
        limitCents: request.limitCents,
        userPubkey: bytesToHex(userPk),
        userPkScriptHex,
        writerPkScriptHex: `5120${sampleConfig.deskPubkey}`,
        exitSec: 2_048,
        intentAddress: 'tark1intent',
        intentPkScriptHex: `5120${xOnlyHex(81)}`,
        vaultAddress: 'tark1vault',
        vaultPkScriptHex: `5120${xOnlyHex(82)}`,
        payoutPkScriptHex: userPkScriptHex,
        collateralSats: request.collateralSats.toString(),
        premiumSats: (request.collateralSats - BigInt(106_000)).toString(),
        payoutSats: '106000',
        deadline: Math.floor(Date.now() / 1000) + 180,
        expiry: request.expirySec,
        voidAfter: Number(COLLATERAL_ADVANCE_MIN_VOID_AFTER_S),
        fillTxid: 'ee'.repeat(32),
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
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

    // Defaults to $50 on Mutinynet without Satora session, passes indicative: true, and says "You receive about"
    expect((screen.getByTestId('collateral-advance-amount') as HTMLInputElement).value).toBe('50')
    await openReview()
    expect(fetchPreviewQuote.mock.calls.every(([arg]) => arg.indicative === true)).toBe(true)
    // Pass 3: compressed 66-hex wallet.pubkey must be normalized to 64-hex x-only in RFQ requests
    expect(fetchPreviewQuote.mock.calls.every(([arg]) => arg.request.userPubkey === bytesToHex(userPk))).toBe(true)
    expect(screen.getByTestId('collateral-advance-hero-label').textContent).toBe('You receive about')
    expect(screen.getByTestId('collateral-advance-hero').textContent).toMatch(/^\$50\./)
    expect(document.body.textContent).not.toMatch(
      /\b(loan|borrow|borrowing|interest|repay|repayment|Satora|Arbitrum)\b/i,
    )

    const confirmBtn = screen.getByTestId('collateral-advance-confirm')
    await waitFor(() => expect(confirmBtn).not.toBeDisabled())
    fireEvent.click(confirmBtn)

    await waitFor(() => expect(executeAdvance).toHaveBeenCalledTimes(1))
    // Leg 1 settles BTC payout to wallet; Leg 2 converts payoutSats -> MUTINYNET_USDT_ASSET_ID via SwapsContext.exchange
    expect(executeAdvance.mock.calls[0]?.[0].request.payoutMode).toBe('btc')
    await waitFor(() => expect(exchange).toHaveBeenCalledTimes(1))
  })

  it('passes explicit minTargetUsdc on mainnet Satora confirmation and supports early settle from Positions', async () => {
    const nowSec = Math.floor(Date.now() / 1000)
    const filledPos: CollateralAdvancePositionRecord = {
      rfqId: '91'.repeat(32),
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
      payoutPkScriptHex: userPkScriptHex,
      collateralSats: '4000000',
      premiumSats: '2080000',
      payoutSats: '1920000',
      deadline: nowSec - 120,
      expiry: nowSec + 90 * 86_400,
      voidAfter: Number(COLLATERAL_ADVANCE_MIN_VOID_AFTER_S),
      fillTxid: '92'.repeat(32),
      createdAt: (nowSec - 600) * 1000,
      updatedAt: (nowSec - 120) * 1000,
    }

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
        fetchPreviewQuote: async ({ request }) =>
          sampleQuote(request.collateralSats, (request.collateralSats * BigInt(48)) / BigInt(100)),
        fetchSwapQuote: async (sats) => ({
          sourceAmount: sats,
          targetAmount: sats * BigInt(475),
          minSats: BigInt(335),
          maxSats: BigInt(20_000_000),
          feeSats: 60_008,
        }),
        executeAdvance,
        requestCloseQuote,
        executeClose,
      },
    })

    // 1. Verify mainnet Satora confirm passes minTargetUsdc = $1,000.00 (1_000_000_000)
    await openReview()
    fireEvent.click(screen.getByTestId('collateral-advance-confirm'))
    await waitFor(() => expect(executeAdvance).toHaveBeenCalledTimes(1))
    expect(executeAdvance.mock.calls[0]?.[0].minTargetUsdc).toBe(BigInt(1_000_000_000))

    // 2. Positions view opened automatically after fill -> trigger Early Settle flow
    const settleBtn = await screen.findByTestId(`collateral-early-settle-${filledPos.rfqId}`)
    fireEvent.click(settleBtn)
    await waitFor(() => expect(requestCloseQuote).toHaveBeenCalledWith(filledPos))

    const sheet = await screen.findByTestId('collateral-early-settle-sheet')
    expect(sheet.textContent).not.toMatch(/\b(loan|borrow|borrowing|interest|repay|repayment)\b/i)
    expect(screen.getByTestId('collateral-early-settle-payout').textContent).toMatch(/0\.0185/)

    fireEvent.click(screen.getByTestId('collateral-early-settle-confirm'))
    await waitFor(() => expect(executeClose).toHaveBeenCalledTimes(1))
    expect(recordCollateralPosition).toHaveBeenCalledWith(
      expect.objectContaining({ rfqId: filledPos.rfqId, status: 'closed', closeTxid: '94'.repeat(32) }),
    )
  })
})
