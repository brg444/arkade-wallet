import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MUTINYNET_DEPIX_ASSET_ID, MUTINYNET_USDT_ASSET_ID, resolveAccountSendAssets } from '../../../lib/accountAssets'
import { FlowContext, type SendInfo } from '../../../providers/flow'
import { OperatorContext } from '../../../providers/operator'
import { ConfigContext } from '../../../providers/config'
import { FiatContext } from '../../../providers/fiat'
import { LimitsContext } from '../../../providers/limits'
import { NavigationContext } from '../../../providers/navigation'
import { OptionsContext } from '../../../providers/options'
import { SwapsContext } from '../../../providers/swaps'
import { WalletContext } from '../../../providers/wallet'
import SendForm from '../../../screens/Wallet/Send/Form'
import SendDetails from '../../../screens/Wallet/Send/Details'
import {
  mockOperatorContextValue,
  mockConfigContextValue,
  mockFiatContextValue,
  mockFlowContextValue,
  mockLimitsContextValue,
  mockNavigationContextValue,
  mockOptionsContextValue,
  mockSvcWallet,
  mockWalletContextValue,
} from '../mocks'
import fixtures from '../../fixtures.json'

vi.mock('@branta-ops/branta', async () => {
  const actual = await vi.importActual<typeof import('@branta-ops/branta')>('@branta-ops/branta')
  const unknown = { status: actual.VerifyStatus.Unknown, verifyUrl: 'https://guardrail.branta.pro/v2/verify/none' }
  return {
    ...actual,
    BrantaService: class {
      verify = () => Promise.resolve(unknown)
    },
  }
})

const ARK = fixtures.lib.address.ark[0].address
const OTHER_ARK = fixtures.lib.address.ark[1]?.address ?? ARK

const svcWallet = {
  ...mockSvcWallet,
  getAddress: () => OTHER_ARK,
  getBoardingAddress: () => Promise.resolve('bcrt1mockboarding'),
  assetManager: {
    getAssetDetails: vi.fn(async () => ({
      assetId: MUTINYNET_USDT_ASSET_ID,
      metadata: { decimals: 2, name: 'Tether USD', ticker: 'USDT' },
      supply: BigInt(1_000_000),
    })),
  },
} as any

const makeAccountSendInfo = (balanceMinor: bigint, initialAmountMinor: bigint): SendInfo => ({
  account: {
    amount: initialAmountMinor,
    assetId: MUTINYNET_USDT_ASSET_ID,
    balance: balanceMinor,
    decimals: 2,
    source: { assetId: MUTINYNET_USDT_ASSET_ID, balance: balanceMinor, decimals: 2 },
    ticker: 'USD',
  },
  assets: [{ assetId: MUTINYNET_USDT_ASSET_ID, amount: initialAmountMinor }],
  satoshis: 0,
})

afterEach(cleanup)

describe('Fiat-account BIP21 send consistency', () => {
  it('syncs both account.amount and assets to the BIP21 amount and enforces the balance gate', async () => {
    let latest: SendInfo = makeAccountSendInfo(BigInt(1_000), BigInt(200))

    function Harness() {
      const [sendInfo, setSendInfo] = useState<SendInfo>(latest)
      latest = sendInfo
      return (
        <NavigationContext.Provider value={mockNavigationContextValue}>
          <OperatorContext.Provider
            value={{
              ...mockOperatorContextValue,
              operatorInfo: { ...mockOperatorContextValue.operatorInfo, network: 'mutinynet' },
            }}
          >
            <ConfigContext.Provider value={mockConfigContextValue as any}>
              <FiatContext.Provider value={mockFiatContextValue as any}>
                <OptionsContext.Provider value={mockOptionsContextValue as any}>
                  <FlowContext.Provider value={{ ...mockFlowContextValue, sendInfo, setSendInfo } as any}>
                    <WalletContext.Provider
                      value={
                        {
                          ...mockWalletContextValue,
                          availableBalance: 100_000,
                          balance: 100_000,
                          isVerifiedAsset: (id: string) => id === MUTINYNET_USDT_ASSET_ID,
                          svcWallet,
                        } as any
                      }
                    >
                      <SwapsContext.Provider value={{} as any}>
                        <LimitsContext.Provider value={mockLimitsContextValue}>
                          <SendForm />
                        </LimitsContext.Provider>
                      </SwapsContext.Provider>
                    </WalletContext.Provider>
                  </FlowContext.Provider>
                </OptionsContext.Provider>
              </FiatContext.Provider>
            </ConfigContext.Provider>
          </OperatorContext.Provider>
        </NavigationContext.Provider>
      )
    }

    const { container } = render(<Harness />)
    const input = container.querySelector('input[name="send-address"]')!
    fireEvent.change(input, {
      target: { value: `bitcoin:?ark=${ARK}&assetid=${MUTINYNET_USDT_ASSET_ID}&amount=900` },
    })

    await waitFor(
      () => {
        expect(latest.account?.amount).toBe(BigInt(90_000))
        expect(latest.assets).toEqual([{ assetId: MUTINYNET_USDT_ASSET_ID, amount: BigInt(90_000) }])
      },
      { timeout: 2_500 },
    )

    // Balance is only 10.00 USD (1_000 minor), so 900.00 must disable Continue.
    const continueBtn = screen.getByRole('button', { name: /insufficient asset balance/i })
    expect(continueBtn).toBeDisabled()
  })

  it('rejects a BIP21 payment request naming a different asset than the open fiat account', async () => {
    let latest: SendInfo = makeAccountSendInfo(BigInt(100_000), BigInt(200))

    function Harness() {
      const [sendInfo, setSendInfo] = useState<SendInfo>(latest)
      latest = sendInfo
      return (
        <NavigationContext.Provider value={mockNavigationContextValue}>
          <OperatorContext.Provider
            value={{
              ...mockOperatorContextValue,
              operatorInfo: { ...mockOperatorContextValue.operatorInfo, network: 'mutinynet' },
            }}
          >
            <ConfigContext.Provider value={mockConfigContextValue as any}>
              <FiatContext.Provider value={mockFiatContextValue as any}>
                <OptionsContext.Provider value={mockOptionsContextValue as any}>
                  <FlowContext.Provider value={{ ...mockFlowContextValue, sendInfo, setSendInfo } as any}>
                    <WalletContext.Provider
                      value={
                        {
                          ...mockWalletContextValue,
                          availableBalance: 100_000,
                          balance: 100_000,
                          isVerifiedAsset: (id: string) => id === MUTINYNET_USDT_ASSET_ID,
                          svcWallet,
                        } as any
                      }
                    >
                      <SwapsContext.Provider value={{} as any}>
                        <LimitsContext.Provider value={mockLimitsContextValue}>
                          <SendForm />
                        </LimitsContext.Provider>
                      </SwapsContext.Provider>
                    </WalletContext.Provider>
                  </FlowContext.Provider>
                </OptionsContext.Provider>
              </FiatContext.Provider>
            </ConfigContext.Provider>
          </OperatorContext.Provider>
        </NavigationContext.Provider>
      )
    }

    const { container } = render(<Harness />)
    const input = container.querySelector('input[name="send-address"]')!
    fireEvent.change(input, {
      target: { value: `bitcoin:?ark=${ARK}&assetid=${MUTINYNET_DEPIX_ASSET_ID}&amount=50` },
    })

    await waitFor(
      () => {
        expect(screen.getByText('Payment request is for a different asset')).toBeInTheDocument()
      },
      { timeout: 2_500 },
    )
    expect(latest.arkAddress).toBeUndefined()
    expect(latest.assets).toEqual([{ assetId: MUTINYNET_USDT_ASSET_ID, amount: BigInt(200) }])
  })

  it('displays and signs the exact same BIP21 amount on SendDetails', async () => {
    const settled = vi.fn(async () => ({ txid: 'asset-txid' }))
    const sendRouter = vi.fn(async ({ assets }: { assets?: { assetId: string; amount: bigint }[] }) => ({
      options: async () => [
        {
          railId: 'ark-asset',
          quote: async () => ({
            send: async () => ({ settled }),
          }),
          assets,
        },
      ],
    }))

    const sendInfo: SendInfo = {
      ...makeAccountSendInfo(BigInt(100_000), BigInt(90_000)),
      arkAddress: ARK,
    }

    render(
      <NavigationContext.Provider value={mockNavigationContextValue}>
        <OperatorContext.Provider
          value={{
            ...mockOperatorContextValue,
            operatorInfo: { ...mockOperatorContextValue.operatorInfo, network: 'mutinynet' },
          }}
        >
          <ConfigContext.Provider value={mockConfigContextValue as any}>
            <FiatContext.Provider value={mockFiatContextValue as any}>
              <FlowContext.Provider value={{ ...mockFlowContextValue, sendInfo } as any}>
                <WalletContext.Provider
                  value={
                    {
                      ...mockWalletContextValue,
                      assetMetadataCache: new Map([
                        [
                          MUTINYNET_USDT_ASSET_ID,
                          {
                            assetId: MUTINYNET_USDT_ASSET_ID,
                            cachedAt: 0,
                            metadata: { decimals: 2, name: 'Tether USD', ticker: 'USDT' },
                            supply: BigInt(1_000_000),
                          },
                        ],
                      ]),
                      isVerifiedAsset: (id: string) => id === MUTINYNET_USDT_ASSET_ID,
                      svcWallet,
                    } as any
                  }
                >
                  <SwapsContext.Provider value={{ sendRouter } as any}>
                    <LimitsContext.Provider value={mockLimitsContextValue}>
                      <SendDetails />
                    </LimitsContext.Provider>
                  </SwapsContext.Provider>
                </WalletContext.Provider>
              </FlowContext.Provider>
            </FiatContext.Provider>
          </ConfigContext.Provider>
        </OperatorContext.Provider>
      </NavigationContext.Provider>,
    )

    expect(await screen.findByTestId('Asset amount')).toHaveTextContent('900.00 USD')
    fireEvent.click(await screen.findByText('Tap to Sign'))

    await waitFor(() =>
      expect(sendRouter).toHaveBeenCalledWith({
        assets: [{ assetId: MUTINYNET_USDT_ASSET_ID, amount: BigInt(90_000) }],
      }),
    )
  })

  it('overwrites a prior BIP21 recipient when switching to a plain Ark address (#33)', async () => {
    let latest: SendInfo = {}

    function Harness() {
      const [sendInfo, setSendInfo] = useState<SendInfo>(latest)
      latest = sendInfo
      return (
        <NavigationContext.Provider value={mockNavigationContextValue}>
          <OperatorContext.Provider
            value={{
              ...mockOperatorContextValue,
              operatorInfo: { ...mockOperatorContextValue.operatorInfo, network: 'mutinynet' },
            }}
          >
            <ConfigContext.Provider value={mockConfigContextValue as any}>
              <FiatContext.Provider value={mockFiatContextValue as any}>
                <OptionsContext.Provider value={mockOptionsContextValue as any}>
                  <FlowContext.Provider value={{ ...mockFlowContextValue, sendInfo, setSendInfo } as any}>
                    <WalletContext.Provider
                      value={
                        {
                          ...mockWalletContextValue,
                          availableBalance: 100_000,
                          balance: 100_000,
                          svcWallet,
                        } as any
                      }
                    >
                      <SwapsContext.Provider value={{} as any}>
                        <LimitsContext.Provider value={mockLimitsContextValue}>
                          <SendForm />
                        </LimitsContext.Provider>
                      </SwapsContext.Provider>
                    </WalletContext.Provider>
                  </FlowContext.Provider>
                </OptionsContext.Provider>
              </FiatContext.Provider>
            </ConfigContext.Provider>
          </OperatorContext.Provider>
        </NavigationContext.Provider>
      )
    }

    const { container } = render(<Harness />)
    const input = container.querySelector('input[name="send-address"]')!
    const bip21 = `bitcoin:?ark=${ARK}&amount=0.0001`
    fireEvent.change(input, { target: { value: bip21 } })
    await waitFor(() => expect(latest.recipient).toBe(bip21), { timeout: 2_500 })

    fireEvent.change(input, { target: { value: ARK } })
    await waitFor(() => expect(latest.recipient).toBe(ARK), { timeout: 2_500 })
  })
})

describe('resolveAccountSendAssets', () => {
  it('preserves full-balance sweep dust while rejecting mismatched amounts or assets', () => {
    const account = {
      assetId: MUTINYNET_USDT_ASSET_ID,
      ticker: 'USD' as const,
      balance: BigInt(123), // $1.23 in 2 decimals
      decimals: 2,
      amount: BigInt(123),
      source: { assetId: MUTINYNET_USDT_ASSET_ID, balance: BigInt(1_234_567), decimals: 6 },
    }
    expect(
      resolveAccountSendAssets(account, [{ assetId: MUTINYNET_USDT_ASSET_ID, amount: BigInt(1_234_567) }]),
    ).toEqual([{ assetId: MUTINYNET_USDT_ASSET_ID, amount: BigInt(1_234_567) }])
    expect(
      resolveAccountSendAssets(account, [{ assetId: MUTINYNET_USDT_ASSET_ID, amount: BigInt(9_999_999) }]),
    ).toBeNull()
    expect(
      resolveAccountSendAssets(account, [{ assetId: MUTINYNET_DEPIX_ASSET_ID, amount: BigInt(1_230_000) }]),
    ).toBeNull()
  })
})
