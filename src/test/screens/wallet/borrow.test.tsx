import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { NclCatalogEntry, NclPreviewQuoteSummary } from '../../../lib/borrow/live'
import type { VerifiedNclExitQuote, VerifiedNclOpenQuote } from '../../../lib/borrow/ncl'
import type { NclPositionRecord } from '../../../lib/borrow/types'
import { OperatorContext } from '../../../providers/operator'
import { ConfigContext } from '../../../providers/config'
import { FiatContext } from '../../../providers/fiat'
import { LanguageProvider } from '../../../providers/language'
import { NavigationContext } from '../../../providers/navigation'
import { UsdcContext } from '../../../providers/usdc'
import { WalletContext } from '../../../providers/wallet'
import UsdcAdvance from '../../../screens/Wallet/Usdc/Advance'
import { openContractOnArrival } from '../../../components/Contract'
import {
  mockOperatorContextValue,
  mockConfigContextValue,
  mockFiatContextValue,
  mockNavigationContextValue,
  mockWalletContextValue,
} from '../mocks'
import { sampleCatalog, samplePosition } from './borrowFixtures'

// The NCL hook talks to desks, the indexer and the wallet; these screens only read what it holds,
// so a stand-in with the same shape drives them from a fixed catalog.
const hook = vi.hoisted(() => ({ impl: null as unknown as (onOpened?: (id: string) => void) => unknown }))
vi.mock('../../../screens/Wallet/Usdc/Borrow/useNcl', () => ({
  useNcl: (onOpened?: (id: string) => void) => hook.impl(onOpened),
}))

const NOW = Math.floor(Date.now() / 1000)
const SATS = BigInt(100_000_000)

interface FakeOptions {
  entries?: NclCatalogEntry[]
  positions?: NclPositionRecord[]
  availableAssetBalances?: { assetId: string; amount: bigint }[]
  exitQuoteExtras?: Partial<VerifiedNclExitQuote>
  previewError?: string
  prepareError?: string
  pinnedUsdAssetId?: string | null
  /** Mainnet Satora leg: the net USDC that arrives, in cents. */
  satoraTargetCents?: bigint
  calls?: Record<string, (...args: unknown[]) => void>
}

const makeFake = ({
  entries = sampleCatalog(NOW),
  positions = [],
  exitQuoteExtras,
  previewError = '',
  prepareError,
  pinnedUsdAssetId = null,
  satoraTargetCents,
  calls = {},
}: FakeOptions) =>
  function useFakeNcl(onOpened?: (id: string) => void) {
    const [selectedSeriesId, setSelectedSeriesId] = useState('')
    const [amountInput, setAmountInput] = useState('1000')
    const [payoutRail, setPayoutRail] = useState<'btc' | 'usd'>('btc')
    const [firmOpen, setFirmOpen] = useState<{
      series: unknown
      quote: VerifiedNclOpenQuote
      quotedAt: number
      satoraSwap?: { record: unknown; targetUsdcCents: bigint }
    } | null>(null)
    const [actionError, setActionError] = useState('')
    const [exitQuote, setExitQuote] = useState<VerifiedNclExitQuote | null>(null)
    const selectedEntry = entries.find((e) => e.series.seriesId === selectedSeriesId) ?? null
    const loanCents = BigInt(Math.round(Number(amountInput.replace(/[$,]/g, '')) * 100) || 0)
    const per = selectedEntry?.bestIndicative?.advanceCentsPerBtc ?? BigInt(0)
    const lock = per > BigInt(0) ? (loanCents * SATS + per - BigInt(1)) / per : BigInt(0)
    const preview: NclPreviewQuoteSummary | null =
      selectedEntry && lock > BigInt(0)
        ? ({
            deskUrl: 'https://desk.ncl.test',
            mmId: 'mm-a',
            seriesId: selectedEntry.series.seriesId,
            payoutRail,
            loanAmountCents: loanCents,
            btcNotionalSats: lock,
            payoutAmount: loanCents,
            payoutAssetId: null,
            repaymentAmountCents: (selectedEntry.series.strike1 * lock) / SATS,
            capAmountCents:
              selectedEntry.series.strike2 > BigInt(0) ? (selectedEntry.series.strike2 * lock) / SATS : null,
            openingLtv: 0.5,
            simpleApr: selectedEntry.bestIndicative!.simpleApr,
            validUntil: NOW + 60,
          } as NclPreviewQuoteSummary)
        : null
    return {
      enabled: true,
      satoraActive: satoraTargetCents !== undefined,
      pinnedUsdAssetId,
      walletSpotCents: 4_645_800,
      entries,
      selectedEntry,
      selectedSeriesId,
      setSelectedSeriesId: (id: string) => {
        calls.select?.(id)
        setSelectedSeriesId(id)
      },
      amountInput,
      setAmountInput,
      payoutRail,
      setPayoutRail,
      preview: previewError ? null : preview,
      previewCount: previewError ? 0 : 1,
      previewLoading: false,
      previewError,
      firmOpen,
      clearFirmOpen: () => setFirmOpen(null),
      firmLoading: false,
      busy: false,
      actionError,
      clearError: () => setActionError(''),
      positions,
      longBalances: new Map<string, bigint>(),
      exitQuote,
      clearExitQuote: () => setExitQuote(null),
      exitQuotingId: null,
      refreshCatalog: vi.fn(async () => {}),
      prepareFirmOpen: async () => {
        calls.prepare?.(selectedSeriesId, payoutRail)
        if (prepareError) {
          setActionError(prepareError)
          return
        }
        setFirmOpen({
          series: selectedEntry!.series,
          quotedAt: NOW,
          quote: {
            ...preview!,
            quoteId: 'firm-1',
            deadline: NOW + 120,
            validUntil: NOW + 60,
          } as unknown as VerifiedNclOpenQuote,
          ...(satoraTargetCents !== undefined
            ? { satoraSwap: { record: {}, targetUsdcCents: satoraTargetCents } }
            : {}),
        })
      },
      confirmFirmOpen: async () => {
        calls.confirm?.()
        onOpened?.('firm-1')
        return true
      },
      requestEarlyExit: async (pos: NclPositionRecord, mode: 'cashless' | 'usd_repay') => {
        calls.exit?.(pos.id, mode)
        setExitQuote({
          seriesId: pos.seriesId,
          mode,
          btcNotionalSats: BigInt(pos.btcNotionalSats),
          netBtcOutSats: BigInt(2_100_000),
          repayUsdCents: mode === 'usd_repay' ? BigInt(100_940) : null,
          deadline: NOW + 120,
          validUntil: NOW + 60,
          ...(mode === 'usd_repay' ? exitQuoteExtras : {}),
        } as unknown as VerifiedNclExitQuote)
      },
      confirmEarlyExit: async () => {
        calls.confirmExit?.()
        return true
      },
      redeemAtMaturity: async () => {
        calls.redeem?.()
      },
      cancelExpiredIntent: async () => {
        calls.cancel?.()
      },
      checkLoanStatus: async (pos: NclPositionRecord) => {
        calls.checkStatus?.(pos.id)
      },
    }
  }

const renderBorrow = (options: FakeOptions = {}) => {
  hook.impl = makeFake(options)
  return render(
    <LanguageProvider>
      <NavigationContext.Provider value={mockNavigationContextValue}>
        <OperatorContext.Provider
          value={{
            ...mockOperatorContextValue,
            operatorInfo: { ...mockOperatorContextValue.operatorInfo, network: 'mutinynet' },
          }}
        >
          <ConfigContext.Provider value={mockConfigContextValue as never}>
            <FiatContext.Provider value={{ ...mockFiatContextValue, toFiatAmount: (sats) => (sats / 1e8) * 46_458 }}>
              <WalletContext.Provider
                value={{
                  ...mockWalletContextValue,
                  balance: 12_000_000,
                  ...(options.availableAssetBalances ? { availableAssetBalances: options.availableAssetBalances } : {}),
                }}
              >
                <UsdcContext.Provider
                  value={{
                    available: false,
                    session: undefined as never,
                    address: undefined,
                    balance: BigInt(0),
                    transfers: [],
                    swaps: [],
                    nclPositions: options.positions ?? [],
                    refresh: vi.fn(async () => {}),
                    recordSwap: vi.fn(),
                  }}
                >
                  <UsdcAdvance back={vi.fn()} />
                </UsdcContext.Provider>
              </WalletContext.Provider>
            </FiatContext.Provider>
          </ConfigContext.Provider>
        </OperatorContext.Provider>
      </NavigationContext.Provider>
    </LanguageProvider>,
  )
}

/** Choose keeps the terms in one card: the cap and the collateral are picked in a sheet each. */
const pickCap = async () => {
  fireEvent.click(await screen.findByTestId('borrow-terms-upside'))
  fireEvent.click(await screen.findByTestId('borrow-gains-cap'))
  fireEvent.click(screen.getByTestId('borrow-upside-done'))
}

describe('Borrow dollars', () => {
  beforeEach(() => localStorage.setItem('arkade-borrow-intro-v1', '1'))

  it('explains borrowing on the first visit only', async () => {
    localStorage.removeItem('arkade-borrow-intro-v1')
    renderBorrow()
    const intro = await screen.findByTestId('borrow-intro')
    expect(intro).toHaveTextContent('Borrow dollars against your Bitcoin')
    fireEvent.click(screen.getByTestId('borrow-intro-start'))
    expect(localStorage.getItem('arkade-borrow-intro-v1')).toBe('1')
  })

  it('keeps amount and duration on the screen and the terms in one card, each choice in its sheet', async () => {
    const select = vi.fn()
    renderBorrow({ calls: { select } })
    expect(await screen.findByTestId('borrow-duration-' + String(NOW + 30 * 86_400))).toHaveTextContent('1 month')
    expect(screen.getByText('3 months')).toBeInTheDocument()
    expect(screen.getByText('6 months')).toBeInTheDocument()
    await waitFor(() => expect(select).toHaveBeenLastCalledWith('u0-30'))
    // Defaults: the least collateral and all upside, summed up in the card
    const card = screen.getByTestId('borrow-summary')
    expect(screen.getByTestId('borrow-terms-collateral')).toHaveTextContent('Collateral0.044 BTC · $2,044')
    expect(screen.getByTestId('borrow-terms-upside')).toHaveTextContent('UpsideAll upside')
    expect(screen.getByTestId('borrow-apr')).toHaveTextContent('10.3%')
    expect(screen.getByTestId('borrow-repay')).toHaveTextContent(/^\$1,029\.60 by /)
    expect(card).not.toHaveTextContent('Liquidation')
    expect(screen.queryByTestId('borrow-gains-cap')).toBeNull()
    expect(screen.queryByTestId('borrow-lock-0')).toBeNull()
    expect(screen.queryByTestId('borrow-promise')).toBeNull()

    fireEvent.click(screen.getByTestId('borrow-terms-upside'))
    expect(await screen.findByTestId('borrow-gains-all')).toHaveTextContent('All upside10.3%')
    expect(screen.getByTestId('borrow-gains-cap')).toHaveTextContent('Cap +72%8.1%')
    expect(screen.getByTestId('borrow-upside-explain')).toHaveTextContent('Your rate drops from 10.3% to 8.1%')
    fireEvent.click(screen.getByTestId('borrow-upside-done'))

    fireEvent.click(screen.getByTestId('borrow-terms-collateral'))
    const lockLess = await screen.findByTestId('borrow-lock-0')
    expect(screen.getByTestId('borrow-collateral-explain')).toHaveTextContent(
      'Nothing happens to your collateral while the loan runs, however far Bitcoin falls.',
    )
    expect(lockLess).toHaveAttribute('aria-checked', 'true')
    expect(lockLess).toHaveTextContent('0.044 BTC · $2,044')
    expect(lockLess).toHaveTextContent('Covers a fall to $23,400 (−50%)')
    expect(lockLess).toHaveTextContent('10.3%APR')
    const lockMore = screen.getByTestId('borrow-lock-1')
    expect(lockMore).toHaveTextContent('0.055 BTC · $2,555')
    expect(lockMore).toHaveTextContent('Covers a fall to $18,500 (−60%)')
    expect(lockMore).toHaveTextContent('7.9%APR')
    fireEvent.click(screen.getByTestId('borrow-collateral-done'))

    fireEvent.click(screen.getByTestId('borrow-duration-' + String(NOW + 105 * 86_400)))
    await pickCap()
    await waitFor(() => expect(select).toHaveBeenLastCalledWith('c0-105'))
    expect(screen.getByTestId('borrow-terms-upside')).toHaveTextContent('Capped at $80,000')
    expect(screen.getByTestId('borrow-repay')).toHaveTextContent(/^\$1,023\.28 by /)
    fireEvent.click(screen.getByTestId('borrow-terms-upside'))
    const upside = await screen.findByTestId('borrow-upside-explain')
    expect(upside).toHaveTextContent('if Bitcoin ends above $80,000 on the due date, the gains above it go to the desk')
    expect(upside).toHaveTextContent('Your rate drops from 10.3% to 8.1%')
    // At $100,000 the 0.044 BTC keeps $3,370 of gains; capped, the 0.04373 BTC stops at $2,475
    expect(upside).toHaveTextContent('If Bitcoin ends atAll upsideCapped$100,000$3,370$2,475')
    expect(upside).toHaveTextContent('Repay early with dollars and you get all your Bitcoin back, cap or no cap.')
    fireEvent.click(screen.getByTestId('borrow-upside-done'))
    fireEvent.click(screen.getByTestId('borrow-terms-collateral'))
    fireEvent.click(await screen.findByTestId('borrow-lock-1'))
    await waitFor(() => expect(select).toHaveBeenLastCalledWith('c1-105'))
  })

  it('reviews the firm rate to the USD account and borrows only once it is acknowledged', async () => {
    const prepare = vi.fn()
    const confirm = vi.fn()
    renderBorrow({ calls: { prepare, confirm } })
    await pickCap()
    const review = screen.getByTestId('borrow-review')
    await waitFor(() => expect(review).not.toBeDisabled())
    fireEvent.click(review)
    await waitFor(() => expect(prepare).toHaveBeenCalledWith('c0-30', 'usd'))

    const sheet = await screen.findByTestId('borrow-review-sheet')
    expect(within(sheet).getByTestId('borrow-firm-figure')).toHaveTextContent('$1,000.00')
    expect(sheet).toHaveTextContent('to your USD account, right away')
    expect(sheet).toHaveTextContent('No liquidations')
    expect(sheet).toHaveTextContent('Capped at $80,000')
    expect(sheet).toHaveTextContent(
      /If Bitcoin is below \$23,400 on .+, my locked Bitcoin repays the loan and I keep the \$1,000\. Above \$80,000, gains go to the desk\. I never owe more than my Bitcoin\./,
    )
    const borrow = screen.getByTestId('borrow-confirm')
    expect(borrow).toHaveTextContent('Borrow $1,000')
    expect(borrow).toBeDisabled()
    fireEvent.click(screen.getByTestId('borrow-ack'))
    await waitFor(() => expect(borrow).not.toBeDisabled())
    fireEvent.click(borrow)
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1))
  })

  it('says plainly why there is no firm rate, and that nothing was sent', async () => {
    renderBorrow({ prepareError: 'No verified market maker quote available' })
    const review = await screen.findByTestId('borrow-review')
    await waitFor(() => expect(review).not.toBeDisabled())
    fireEvent.click(review)
    expect(await screen.findByTestId('borrow-refused')).toHaveTextContent(
      'No desk can lend this amount right now. Nothing was sent.',
    )
  })

  it('answers how the loan is safe from the review drawer', async () => {
    renderBorrow()
    const review = await screen.findByTestId('borrow-review')
    await waitFor(() => expect(review).not.toBeDisabled())
    fireEvent.click(review)
    fireEvent.click(await screen.findByTestId('borrow-safe'))
    const safe = await screen.findByTestId('borrow-safe-sheet')
    expect(safe).toHaveTextContent('Can my Bitcoin be liquidated?')
    expect(safe).toHaveTextContent('After 30 days, two recovery keys')
  })

  it('tracks an active loan and repays it early with dollars for all the Bitcoin back', async () => {
    const pos = samplePosition({ seriesId: 'c0-105', expiry: NOW + 102 * 86_400, createdAt: NOW - 3 * 86_400 + 3_600 })
    const exit = vi.fn()
    openContractOnArrival(`ncl:${pos.id}`, 'dollars')
    renderBorrow({ positions: [pos], calls: { exit } })
    expect(await screen.findByTestId('borrow-loan-repay')).toHaveTextContent('$1,023.28')
    expect(screen.getByText('Active')).toBeInTheDocument()
    expect(screen.getByText('Day 3 of 105')).toBeInTheDocument()
    expect(screen.getByTestId('borrow-loan-terms')).toHaveTextContent('Capped at $80,000')
    expect(screen.getByTestId('borrow-loan-terms')).toHaveTextContent('LiquidationNever')

    fireEvent.click(screen.getByTestId('borrow-repay-now'))
    await waitFor(() => expect(exit).toHaveBeenCalledWith(pos.id, 'usd_repay'))
    const sheet = await screen.findByTestId('borrow-repay-sheet')
    expect(within(sheet).getByTestId('borrow-repay-figure')).toHaveTextContent('0.04373 BTC')
    expect(sheet).toHaveTextContent('all of your Bitcoin back. The cap doesn’t apply.')
    expect(sheet).toHaveTextContent('Repaying early saves$13.88')
    expect(screen.getByTestId('borrow-repay-confirm')).toHaveTextContent('Repay $1,009.40')

    fireEvent.click(screen.getByTestId('borrow-repay-cashless'))
    await waitFor(() => expect(exit).toHaveBeenLastCalledWith(pos.id, 'cashless'))
    expect(await screen.findByTestId('borrow-repay-figure')).toHaveTextContent('0.021 BTC')
  })

  it('shows a loan repaid above the cap from the quorum price it settled at', async () => {
    const pos = samplePosition({
      expiry: NOW - 86_400,
      status: 'redeemed',
      redeemPayoutSats: String(Math.floor((4_373_000 * (8_000_000 - 2_340_000)) / 9_500_000)),
      redeemSettlementCents: '9500000',
    })
    openContractOnArrival(`ncl:${pos.id}`, 'dollars')
    renderBorrow({ positions: [pos] })
    const status = await screen.findByTestId('borrow-loan-status')
    expect(status).toHaveTextContent('Repaid, 0.0261 BTC came back')
    expect(status).toHaveTextContent('above your $80,000 cap')
    expect(screen.getByTestId('borrow-loan-result')).toHaveTextContent('Above the cap, to the desk$655.95')
  })

  it('asks the borrower to collect once the due date has passed', async () => {
    const redeem = vi.fn()
    const pos = samplePosition({ expiry: NOW - 60 })
    openContractOnArrival(`ncl:${pos.id}`, 'dollars')
    renderBorrow({ positions: [pos], calls: { redeem } })
    expect(await screen.findByTestId('borrow-loan-status')).toHaveTextContent('Due date reached')
    fireEvent.click(screen.getByTestId('borrow-collect'))
    await waitFor(() => expect(redeem).toHaveBeenCalledTimes(1))
  })

  it('shows the exact Bitcoin payout on pure Rail A, without lending jargon', async () => {
    const noUsdCatalog = sampleCatalog(NOW).map((e) => ({ ...e, usdAssetId: null }))
    renderBorrow({ entries: noUsdCatalog })
    const review = await screen.findByTestId('borrow-review')
    await waitFor(() => expect(review).not.toBeDisabled())
    fireEvent.click(review)
    const sheet = await screen.findByTestId('borrow-review-sheet')
    expect(sheet).toHaveTextContent('in Bitcoin to this wallet, right away')
    expect(within(sheet).getByTestId('borrow-firm-terms')).not.toHaveTextContent(/LTV/)
  })

  it('shows the USDC conversion fee and works the cost out on what actually arrives', async () => {
    renderBorrow({ satoraTargetCents: BigInt(98_420) })
    await pickCap()
    const review = screen.getByTestId('borrow-review')
    await waitFor(() => expect(review).not.toBeDisabled())
    fireEvent.click(review)
    const terms = await screen.findByTestId('borrow-firm-terms')
    expect(terms).toHaveTextContent('Conversion to USDC$15.80')
    // repay $1,023.28 on $984.20 received: $39.08 over the term
    expect(terms).toHaveTextContent('$39.08 in total')
    expect(terms).not.toHaveTextContent('LTV')
    expect(screen.getByTestId('borrow-review-sheet')).toHaveTextContent('I keep the $984.20.')
    // CTA button matches the net received USD figure shown in the hero and acknowledgement.
    expect(screen.getByTestId('borrow-confirm')).toHaveTextContent('Borrow $984.20')
  })

  it('never promises more than the desks can lend, and stops the review above it', async () => {
    renderBorrow({ entries: sampleCatalog(NOW).map((e) => ({ ...e, maxLoanCents: BigInt(50_000) })) })
    expect(await screen.findByTestId('borrow-hint')).toHaveTextContent('to borrow · up to $500 per loan for now')
    expect(screen.getByTestId('borrow-over-desk')).toHaveTextContent('The most you can borrow right now is $500.')
    expect(screen.getByTestId('borrow-review')).toBeDisabled()
    fireEvent.change(screen.getByTestId('borrow-amount'), { target: { value: '400' } })
    await waitFor(() => expect(screen.queryByTestId('borrow-over-desk')).toBeNull())
    await waitFor(() => expect(screen.getByTestId('borrow-review')).not.toBeDisabled())
  })

  it('explains USD shortfall in Repay and switches to locked Bitcoin in one tap', async () => {
    const pos = samplePosition({ seriesId: 'c0-105', expiry: NOW + 102 * 86_400, createdAt: NOW - 3 * 86_400 + 3_600 })
    const exit = vi.fn()
    const usdAssetId = 'f1'.repeat(32) + '0000'
    openContractOnArrival(`ncl:${pos.id}`, 'dollars')
    renderBorrow({
      positions: [pos],
      availableAssetBalances: [{ assetId: usdAssetId, amount: BigInt(1_000_000_000) }],
      exitQuoteExtras: { repayAssetId: usdAssetId, repayUsdUnits: BigInt(1_009_400_000) },
      calls: { exit },
    })
    fireEvent.click(await screen.findByTestId('borrow-repay-now'))
    expect(await screen.findByTestId('borrow-repay-short-usd')).toHaveTextContent(
      'You have $1,000.00 in your USD account ($9.40 short).',
    )
    expect(screen.queryByTestId('borrow-repay-confirm')).toBeNull()
    fireEvent.click(screen.getByTestId('borrow-repay-switch-btc'))
    await waitFor(() => expect(exit).toHaveBeenLastCalledWith(pos.id, 'cashless'))
    expect(await screen.findByTestId('borrow-repay-confirm')).toHaveTextContent('Repay with Bitcoin')
    expect(screen.getByTestId('borrow-repay-terms')).toHaveTextContent('Taken from locked Bitcoin')
  })

  it('keeps Repay now available when the open catalog is empty or new opens are paused', async () => {
    const pos = samplePosition({
      seriesId: 'c0-105',
      payoutRail: 'usd',
      expiry: NOW + 102 * 86_400,
      createdAt: NOW - 3 * 86_400,
    })
    openContractOnArrival(`ncl:${pos.id}`, 'dollars')
    renderBorrow({ entries: [], positions: [pos] })
    expect(await screen.findByTestId('borrow-repay-now')).toBeInTheDocument()
    expect(screen.getByTestId('borrow-repay-bitcoin')).toBeInTheDocument()
  })

  it('never leaves Action needed as a dead end before the cancel deadline passes', async () => {
    const checkStatus = vi.fn()
    const pos = samplePosition({
      status: 'funding_attempted',
      deadline: Math.floor(Date.now() / 1000) + 95,
      error: 'Funding uncertain',
    })
    openContractOnArrival(`ncl:${pos.id}`, 'dollars')
    renderBorrow({ positions: [pos], calls: { checkStatus } })
    const status = await screen.findByTestId('borrow-loan-status')
    expect(status).toHaveTextContent('Action needed')
    expect(status).toHaveTextContent(/you can get your Bitcoin back in 1:3[45]/)
    fireEvent.click(screen.getByTestId('borrow-check-status'))
    await waitFor(() => expect(checkStatus).toHaveBeenCalledWith(pos.id))
  })

  it('explains paused opens (HTTP 409) and offline errors instead of hiding them behind generic desk copy', async () => {
    renderBorrow({
      entries: sampleCatalog(NOW).map((e) => ({ ...e, acceptingOpens: false })),
    })
    expect(await screen.findByTestId('borrow-paused')).toHaveTextContent(
      'New loans are temporarily paused. Your existing loans and repayments keep working normally.',
    )
    expect(screen.getByTestId('borrow-review')).toBeDisabled()
  })

  it('renders HTTP 409 and network preview errors plainly', async () => {
    renderBorrow({ previewError: 'HTTP 409: opens paused' })
    expect(await screen.findByTestId('borrow-error')).toHaveTextContent('New loans are temporarily paused')
  })

  it('shows Repaid, none came back when a loan settles at or below Strike 1 with zero BTC returned', async () => {
    const pos = samplePosition({
      expiry: NOW - 86_400,
      status: 'redeemed',
      redeemTxid: '',
      redeemPayoutSats: '0',
      redeemSettlementCents: '2100000',
    })
    openContractOnArrival(`ncl:${pos.id}`, 'dollars')
    renderBorrow({ positions: [pos] })
    const status = await screen.findByTestId('borrow-loan-status')
    expect(status).toHaveTextContent('Repaid, none came back')
    expect(status).toHaveTextContent('You kept the $1,000.')
  })
})
