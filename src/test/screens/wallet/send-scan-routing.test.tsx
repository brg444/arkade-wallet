import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../../lib/appIntent', async () => {
  const actual = await vi.importActual<typeof import('../../../lib/appIntent')>('../../../lib/appIntent')
  return { ...actual, redirectToCallback: vi.fn() }
})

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

const scannerMocks = vi.hoisted(() => ({
  payload: '',
}))

vi.mock('../../../components/Scanner', () => ({
  default: ({ onData }: { onData: (data: string) => void }) => (
    <button type='button' data-testid='mock-send-scan-emit' onClick={() => onData(scannerMocks.payload)}>
      Emit Scan
    </button>
  ),
}))

import SendForm from '../../../screens/Wallet/Send/Form'
import { OperatorContext } from '../../../providers/operator'
import { ConfigContext } from '../../../providers/config'
import { FiatContext } from '../../../providers/fiat'
import { FlowContext } from '../../../providers/flow'
import { LanguageProvider } from '../../../providers/language'
import { LimitsContext } from '../../../providers/limits'
import { NavigationContext, Pages } from '../../../providers/navigation'
import { OptionsContext } from '../../../providers/options'
import { SwapsContext } from '../../../providers/swaps'
import { UsdcContext } from '../../../providers/usdc'
import { WalletContext } from '../../../providers/wallet'
import { usdcSendNetwork } from '../../../lib/usdc/cctp'
import type { AppIntentState } from '../../../lib/appIntent'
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

const payee = '0x9858EfFD232B4033E47d90003D41EC34EcaEda94'
const baseUsdc = usdcSendNetwork('base').usdcAddress

const renderSendForm = ({
  usdcAvailable = true,
  appIntent,
}: {
  usdcAvailable?: boolean
  appIntent?: AppIntentState
} = {}) => {
  const replace = vi.fn()
  const setUsdcEntry = vi.fn()
  const setUsdcSendPrefill = vi.fn()

  render(
    <LanguageProvider>
      <NavigationContext.Provider value={{ ...mockNavigationContextValue, replace }}>
        <OperatorContext.Provider value={mockOperatorContextValue}>
          <ConfigContext.Provider value={mockConfigContextValue as any}>
            <FiatContext.Provider value={mockFiatContextValue as any}>
              <OptionsContext.Provider value={mockOptionsContextValue as any}>
                <FlowContext.Provider
                  value={{
                    ...mockFlowContextValue,
                    appIntent,
                    setUsdcEntry,
                    setUsdcSendPrefill,
                  }}
                >
                  <WalletContext.Provider value={{ ...mockWalletContextValue, svcWallet: mockSvcWallet as any }}>
                    <SwapsContext.Provider value={{} as any}>
                      <LimitsContext.Provider value={mockLimitsContextValue}>
                        <UsdcContext.Provider
                          value={{
                            available: usdcAvailable,
                            session: undefined,
                            address: undefined,
                            balance: undefined,
                            transfers: [],
                            swaps: [],
                            refresh: vi.fn(async () => {}),
                            recordSwap: vi.fn(),
                          }}
                        >
                          <SendForm />
                        </UsdcContext.Provider>
                      </LimitsContext.Provider>
                    </SwapsContext.Provider>
                  </WalletContext.Provider>
                </FlowContext.Provider>
              </OptionsContext.Provider>
            </FiatContext.Provider>
          </ConfigContext.Provider>
        </OperatorContext.Provider>
      </NavigationContext.Provider>
    </LanguageProvider>,
  )

  return { replace, setUsdcEntry, setUsdcSendPrefill }
}

describe('SendForm inline scanner cross-routing', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    scannerMocks.payload = ''
  })

  it('cross-routes an EIP-681 USDC QR scanned in SendForm to Send USD with prefill', () => {
    const { replace, setUsdcEntry, setUsdcSendPrefill } = renderSendForm({ usdcAvailable: true })

    fireEvent.click(screen.getByRole('button', { name: /scan/i }))
    scannerMocks.payload = `ethereum:${baseUsdc}@8453/transfer?address=${payee}&uint256=5000000`
    fireEvent.click(screen.getByTestId('mock-send-scan-emit'))

    expect(setUsdcSendPrefill).toHaveBeenCalledWith({
      address: payee,
      network: 'base',
      amount: '5',
    })
    expect(setUsdcEntry).toHaveBeenCalledWith('send')
    expect(replace).toHaveBeenCalledWith(Pages.Usdc)
  })

  it('keeps EVM scans on SendForm when USD account is unavailable', () => {
    const { replace, setUsdcEntry, setUsdcSendPrefill } = renderSendForm({ usdcAvailable: false })

    fireEvent.click(screen.getByRole('button', { name: /scan/i }))
    scannerMocks.payload = payee
    fireEvent.click(screen.getByTestId('mock-send-scan-emit'))

    expect(replace).not.toHaveBeenCalledWith(Pages.Usdc)
    expect(setUsdcEntry).not.toHaveBeenCalled()
    expect(setUsdcSendPrefill).not.toHaveBeenCalled()
  })

  it('does not cross-route out of an active appIntent send', () => {
    const { replace, setUsdcEntry, setUsdcSendPrefill } = renderSendForm({
      usdcAvailable: true,
      appIntent: {
        status: 'send',
        request: 'bitcoin:bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4',
        callback: 'https://example.com/cb',
      },
    })

    fireEvent.click(screen.getByRole('button', { name: /scan/i }))
    scannerMocks.payload = payee
    fireEvent.click(screen.getByTestId('mock-send-scan-emit'))

    expect(replace).not.toHaveBeenCalledWith(Pages.Usdc)
    expect(setUsdcEntry).not.toHaveBeenCalled()
    expect(setUsdcSendPrefill).not.toHaveBeenCalled()
  })
})
