import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ArkNote } from '@arkade-os/sdk'
import WalletScan from '../../../screens/Wallet/Scan'
import { emptySendInfo, FlowContext } from '../../../providers/flow'
import { LanguageProvider } from '../../../providers/language'
import { NavigationContext, Pages } from '../../../providers/navigation'
import { UsdcContext } from '../../../providers/usdc'
import { usdcSendNetwork } from '../../../lib/usdc/cctp'
import fixtures from '../../fixtures.json'
import { mockFlowContextValue, mockNavigationContextValue } from '../mocks'

const scannerMocks = vi.hoisted(() => ({
  payload: '',
}))

vi.mock('../../../components/Scanner', () => ({
  default: ({ onData }: { onData: (data: string) => void }) => (
    <button type='button' data-testid='mock-scan-emit' onClick={() => onData(scannerMocks.payload)}>
      Emit Scan
    </button>
  ),
}))

const payee = '0x9858EfFD232B4033E47d90003D41EC34EcaEda94'
const baseUsdc = usdcSendNetwork('base').usdcAddress

const renderScan = ({ usdcAvailable = true } = {}) => {
  const replace = vi.fn()
  const setNoteInfo = vi.fn()
  const setSendInfo = vi.fn()
  const setUsdcEntry = vi.fn()
  const setUsdcSendPrefill = vi.fn()

  render(
    <LanguageProvider>
      <NavigationContext.Provider value={{ ...mockNavigationContextValue, replace }}>
        <FlowContext.Provider
          value={{
            ...mockFlowContextValue,
            setNoteInfo,
            setSendInfo,
            setUsdcEntry,
            setUsdcSendPrefill,
          }}
        >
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
            <WalletScan />
          </UsdcContext.Provider>
        </FlowContext.Provider>
      </NavigationContext.Provider>
    </LanguageProvider>,
  )

  const emit = (payload: string) => {
    scannerMocks.payload = payload
    fireEvent.click(screen.getByTestId('mock-scan-emit'))
  }

  return { emit, replace, setNoteInfo, setSendInfo, setUsdcEntry, setUsdcSendPrefill }
}

describe('WalletScan smart QR routing', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    scannerMocks.payload = ''
  })

  it('routes an EIP-681 Base USDC request to Send USD with recipient, network, and amount prefilled', () => {
    const { emit, replace, setUsdcEntry, setUsdcSendPrefill, setSendInfo } = renderScan()
    emit(`ethereum:${baseUsdc}@8453/transfer?address=${payee}&uint256=5000000`)

    expect(setUsdcSendPrefill).toHaveBeenCalledWith({
      address: payee,
      network: 'base',
      amount: '5',
    })
    expect(setUsdcEntry).toHaveBeenCalledWith('send')
    expect(replace).toHaveBeenCalledWith(Pages.Usdc)
    expect(setSendInfo).not.toHaveBeenCalled()
  })

  it('routes a bare 0x EVM address to Send USD when USD is available', () => {
    const { emit, replace, setUsdcEntry, setUsdcSendPrefill } = renderScan()
    emit(`  ${payee}  `)
    expect(setUsdcSendPrefill).toHaveBeenCalledWith({
      address: payee,
      network: undefined,
      amount: undefined,
    })
    expect(setUsdcEntry).toHaveBeenCalledWith('send')
    expect(replace).toHaveBeenCalledWith(Pages.Usdc)
  })

  it('routes a chain-prefixed EVM address to Send USD with that network', () => {
    const { emit, replace, setUsdcEntry, setUsdcSendPrefill } = renderScan()
    emit(`polygon:${payee}`)
    expect(setUsdcSendPrefill).toHaveBeenCalledWith({
      address: payee,
      network: 'polygon',
      amount: undefined,
    })
    expect(setUsdcEntry).toHaveBeenCalledWith('send')
    expect(replace).toHaveBeenCalledWith(Pages.Usdc)
  })

  it('routes an unsupported EVM chain or token QR to Send USD with an unsupported-code banner', () => {
    const { emit, replace, setUsdcEntry, setUsdcSendPrefill } = renderScan()
    emit(`ethereum:${payee}@56`)

    expect(setUsdcSendPrefill).toHaveBeenCalledWith({
      error: expect.stringContaining('different network or token'),
    })
    expect(setUsdcEntry).toHaveBeenCalledWith('send')
    expect(replace).toHaveBeenCalledWith(Pages.Usdc)
  })

  it('falls back to SendForm for EVM scans when USD account is unavailable', () => {
    const { emit, replace, setSendInfo, setUsdcEntry, setUsdcSendPrefill } = renderScan({ usdcAvailable: false })
    emit(payee)

    expect(setSendInfo).toHaveBeenCalledWith({ ...emptySendInfo, recipient: payee })
    expect(replace).toHaveBeenCalledWith(Pages.SendForm)
    expect(setUsdcEntry).not.toHaveBeenCalled()
    expect(setUsdcSendPrefill).not.toHaveBeenCalled()
  })

  it('routes a Bitcoin address QR to SendForm', () => {
    const btc = fixtures.lib.address.btc[4]
    const { emit, replace, setSendInfo, setUsdcSendPrefill } = renderScan()
    emit(btc)
    expect(setSendInfo).toHaveBeenCalledWith({ ...emptySendInfo, recipient: btc })
    expect(replace).toHaveBeenCalledWith(Pages.SendForm)
    expect(setUsdcSendPrefill).not.toHaveBeenCalled()
  })

  it('routes a BIP-21 Arkade asset QR to SendForm', () => {
    const bip21Asset = `bitcoin:?ark=${fixtures.lib.address.ark[0].address}&assetid=${fixtures.lib.asset.id}&amount=10`
    const { emit, replace, setSendInfo, setUsdcSendPrefill } = renderScan()
    emit(bip21Asset)
    expect(setSendInfo).toHaveBeenCalledWith({ ...emptySendInfo, recipient: bip21Asset })
    expect(replace).toHaveBeenCalledWith(Pages.SendForm)
    expect(setUsdcSendPrefill).not.toHaveBeenCalled()
  })

  it('routes ArkNote QRs to NotesRedeem', () => {
    const fromStringSpy = vi
      .spyOn(ArkNote, 'fromString')
      .mockReturnValue({ value: 21000 } as ReturnType<typeof ArkNote.fromString>)
    const { emit, replace, setNoteInfo, setSendInfo, setUsdcSendPrefill } = renderScan()
    emit(fixtures.lib.arknote)

    expect(setNoteInfo).toHaveBeenCalledWith({ note: fixtures.lib.arknote, satoshis: 21000 })
    expect(replace).toHaveBeenCalledWith(Pages.NotesRedeem)
    expect(setSendInfo).not.toHaveBeenCalled()
    expect(setUsdcSendPrefill).not.toHaveBeenCalled()
    fromStringSpy.mockRestore()
  })
})
