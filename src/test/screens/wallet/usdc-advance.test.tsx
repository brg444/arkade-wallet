import { DefaultVtxo } from '@arkade-os/sdk'
import type { DiscoveredMarket } from '@arkade-os/solver-discovery'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { openContractOnArrival } from '../../../components/Contract'
import {
  COLLATERAL_ADVANCE_MIN_VOID_AFTER_S,
  SOVEREIGN_OPTION_INTENT_V2_PROGRAM_ID,
  SOVEREIGN_OPTION_VAULT_V4_PROGRAM_ID,
  type CollateralAdvancePositionRecord,
  type SovereignCollateralQuote,
} from '../../../lib/usdc/collateralAdvance'
import { type SovereignDeskInfo } from '../../../lib/usdc/collateralAdvanceLive'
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

describe('UsdcAdvance screen', () => {
  beforeEach(() => localStorage.setItem('arkade-borrow-intro-v1', '1'))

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
