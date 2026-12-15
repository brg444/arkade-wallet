import { useContext } from 'react'
import { render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readAssetRegistrySnapshot, saveAssetRegistrySnapshot } from '../../lib/bootCache'
import { OperatorContext } from '../../providers/operator'
import { AssetsContext, AssetsProvider } from '../../providers/assets'
import { LimitsContext, LimitsProvider } from '../../providers/limits'
import { WalletContext } from '../../providers/wallet'
import { emptyOperatorInfo } from '../../lib/operator'
import { mockOperatorContextValue, mockSvcWallet, mockWalletContextValue } from '../screens/mocks'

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
  it('treats operator limit 0n as disabled rather than unlimited and reacts to live operatorInfo updates', () => {
    const { rerender } = render(
      <OperatorContext.Provider
        value={{
          ...mockOperatorContextValue,
          operatorInfo: {
            ...emptyOperatorInfo,
            network: 'mutinynet',
            utxoMaxAmount: BigInt(0),
            vtxoMaxAmount: BigInt(1000),
          },
        }}
      >
        <WalletContext.Provider value={{ ...mockWalletContextValue, svcWallet: mockSvcWallet as never }}>
          <LimitsProvider>
            <LimitsProbe />
          </LimitsProvider>
        </WalletContext.Provider>
      </OperatorContext.Provider>,
    )

    expect(screen.getByTestId('utxo-allowed')).toHaveTextContent('false')
    expect(screen.getByTestId('vtxo-allowed')).toHaveTextContent('true')

    // Live getInfo updates limits on the same network (superseding cached boot snapshot).
    rerender(
      <OperatorContext.Provider
        value={{
          ...mockOperatorContextValue,
          operatorInfo: {
            ...emptyOperatorInfo,
            network: 'mutinynet',
            utxoMaxAmount: BigInt(1000),
            vtxoMaxAmount: BigInt(0),
          },
        }}
      >
        <WalletContext.Provider value={{ ...mockWalletContextValue, svcWallet: mockSvcWallet as never }}>
          <LimitsProvider>
            <LimitsProbe />
          </LimitsProvider>
        </WalletContext.Provider>
      </OperatorContext.Provider>,
    )

    expect(screen.getByTestId('utxo-allowed')).toHaveTextContent('true')
    expect(screen.getByTestId('vtxo-allowed')).toHaveTextContent('false')
  })

  it('applies operatorInfo limits even before svcWallet finishes booting', () => {
    render(
      <OperatorContext.Provider
        value={{
          ...mockOperatorContextValue,
          operatorInfo: {
            ...emptyOperatorInfo,
            network: 'mutinynet',
            utxoMaxAmount: BigInt(0),
            vtxoMaxAmount: BigInt(1000),
          },
        }}
      >
        <WalletContext.Provider value={{ ...mockWalletContextValue, svcWallet: undefined }}>
          <LimitsProvider>
            <LimitsProbe />
          </LimitsProvider>
        </WalletContext.Provider>
      </OperatorContext.Provider>,
    )

    expect(screen.getByTestId('utxo-allowed')).toHaveTextContent('false')
    expect(screen.getByTestId('vtxo-allowed')).toHaveTextContent('true')
  })
})

describe('AssetsProvider', () => {
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    localStorage.clear()
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it('rejects non-array JSON payloads without crashing isRegistered in render', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ unexpected: 'object' }),
    }) as unknown as typeof fetch

    render(
      <OperatorContext.Provider
        value={{
          ...mockOperatorContextValue,
          operatorInfo: { ...emptyOperatorInfo, network: 'mutinynet' },
        }}
      >
        <AssetsProvider>
          <AssetsProbe assetId={'a'.repeat(68)} />
        </AssetsProvider>
      </OperatorContext.Provider>,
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
      <OperatorContext.Provider
        value={{
          ...mockOperatorContextValue,
          operatorInfo: { ...emptyOperatorInfo, network: 'mutinynet' },
        }}
      >
        <AssetsProvider>
          <AssetsProbe assetId={validId} />
        </AssetsProvider>
      </OperatorContext.Provider>,
    )

    await waitFor(() => expect(screen.getByTestId('registered')).toHaveTextContent('true'))
    expect(readAssetRegistrySnapshot('mutinynet')).toEqual([validId])
  })

  it('starts a returning visit from the stored registry before the network answers and refreshes it', async () => {
    const cachedId = 'c'.repeat(68)
    const liveId = 'd'.repeat(68)
    saveAssetRegistrySnapshot('mutinynet', [cachedId])

    let resolveFetch!: (value: unknown) => void
    globalThis.fetch = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve
        }),
    ) as unknown as typeof fetch

    const { rerender } = render(
      <OperatorContext.Provider
        value={{
          ...mockOperatorContextValue,
          operatorInfo: { ...emptyOperatorInfo, network: 'mutinynet' },
        }}
      >
        <AssetsProvider>
          <AssetsProbe assetId={cachedId} />
        </AssetsProvider>
      </OperatorContext.Provider>,
    )

    // Registered immediately on frame 1 from the boot cache, before fetch resolves.
    expect(screen.getByTestId('registered')).toHaveTextContent('true')

    resolveFetch({ ok: true, json: async () => [liveId] })
    await waitFor(() => expect(screen.getByTestId('registered')).toHaveTextContent('false'))
    expect(readAssetRegistrySnapshot('mutinynet')).toEqual([liveId])

    rerender(
      <OperatorContext.Provider
        value={{
          ...mockOperatorContextValue,
          operatorInfo: { ...emptyOperatorInfo, network: 'mutinynet' },
        }}
      >
        <AssetsProvider>
          <AssetsProbe assetId={liveId} />
        </AssetsProvider>
      </OperatorContext.Provider>,
    )
    expect(screen.getByTestId('registered')).toHaveTextContent('true')
  })
})
