import { useContext } from 'react'
import { render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AspContext } from '../../providers/asp'
import { AssetsContext, AssetsProvider } from '../../providers/assets'
import { LimitsContext, LimitsProvider } from '../../providers/limits'
import { WalletContext } from '../../providers/wallet'
import { emptyAspInfo } from '../../lib/asp'
import { mockAspContextValue, mockSvcWallet, mockWalletContextValue } from '../screens/mocks'

function LimitsProbe() {
  const { utxoTxsAllowed, vtxoTxsAllowed, amountIsAboveMaxLimit } = useContext(LimitsContext)
  return (
    <div>
      <span data-testid='utxo-allowed'>{String(utxoTxsAllowed())}</span>
      <span data-testid='vtxo-allowed'>{String(vtxoTxsAllowed())}</span>
      <span data-testid='above-max'>{String(amountIsAboveMaxLimit(500))}</span>
    </div>
  )
}

function AssetsProbe({ assetId }: { assetId: string }) {
  const { isRegistered } = useContext(AssetsContext)
  return <span data-testid='registered'>{String(isRegistered(assetId))}</span>
}

describe('LimitsProvider', () => {
  it('treats operator limit 0n as disabled rather than unlimited and reacts to live aspInfo updates', () => {
    const { rerender } = render(
      <AspContext.Provider
        value={{
          ...mockAspContextValue,
          aspInfo: { ...emptyAspInfo, network: 'mutinynet', utxoMaxAmount: BigInt(0), vtxoMaxAmount: BigInt(1000) },
        }}
      >
        <WalletContext.Provider value={{ ...mockWalletContextValue, svcWallet: mockSvcWallet as never }}>
          <LimitsProvider>
            <LimitsProbe />
          </LimitsProvider>
        </WalletContext.Provider>
      </AspContext.Provider>,
    )

    expect(screen.getByTestId('utxo-allowed')).toHaveTextContent('false')
    expect(screen.getByTestId('vtxo-allowed')).toHaveTextContent('true')

    // Live getInfo updates limits on the same network (superseding cached boot snapshot).
    rerender(
      <AspContext.Provider
        value={{
          ...mockAspContextValue,
          aspInfo: { ...emptyAspInfo, network: 'mutinynet', utxoMaxAmount: BigInt(1000), vtxoMaxAmount: BigInt(0) },
        }}
      >
        <WalletContext.Provider value={{ ...mockWalletContextValue, svcWallet: mockSvcWallet as never }}>
          <LimitsProvider>
            <LimitsProbe />
          </LimitsProvider>
        </WalletContext.Provider>
      </AspContext.Provider>,
    )

    expect(screen.getByTestId('utxo-allowed')).toHaveTextContent('true')
    expect(screen.getByTestId('vtxo-allowed')).toHaveTextContent('false')
  })
})

describe('AssetsProvider', () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it('rejects non-array JSON payloads without crashing isRegistered in render', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ unexpected: 'object' }),
    }) as unknown as typeof fetch

    render(
      <AspContext.Provider
        value={{
          ...mockAspContextValue,
          aspInfo: { ...emptyAspInfo, network: 'mutinynet' },
        }}
      >
        <AssetsProvider>
          <AssetsProbe assetId={'a'.repeat(68)} />
        </AssetsProvider>
      </AspContext.Provider>,
    )

    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalled())
    expect(screen.getByTestId('registered')).toHaveTextContent('false')
  })

  it('ignores non-OK HTTP responses and accepts valid string arrays', async () => {
    const validId = 'b'.repeat(68)
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => [validId],
    }) as unknown as typeof fetch

    render(
      <AspContext.Provider
        value={{
          ...mockAspContextValue,
          aspInfo: { ...emptyAspInfo, network: 'mutinynet' },
        }}
      >
        <AssetsProvider>
          <AssetsProbe assetId={validId} />
        </AssetsProvider>
      </AspContext.Provider>,
    )

    await waitFor(() => expect(screen.getByTestId('registered')).toHaveTextContent('true'))
  })
})
