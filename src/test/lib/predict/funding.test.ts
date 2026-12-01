import { VtxoReservedError, type ExtendedVirtualCoin, type IWallet } from '@arkade-os/sdk'
import { describe, expect, it, vi } from 'vitest'
import { fundPredictOffChain, pickSmallestFitVtxo } from '../../../lib/predict/engine'

const makeVtxo = (
  txid: string,
  value: number,
  opts?: { expiresAt?: Date; assets?: { assetId: string; amount: bigint }[] },
): ExtendedVirtualCoin =>
  ({
    txid,
    vout: 0,
    value,
    expiresAt: opts?.expiresAt,
    assets: opts?.assets,
  }) as unknown as ExtendedVirtualCoin

describe('pickSmallestFitVtxo', () => {
  it('prefers an exact-match plain VTXO, breaking ties by soonest expiry', () => {
    const laterExact = makeVtxo('later-exact', 25_000, { expiresAt: new Date(2_000_000) })
    const soonerExact = makeVtxo('sooner-exact', 25_000, { expiresAt: new Date(1_000_000) })
    const larger = makeVtxo('larger', 47_250, { expiresAt: new Date(500_000) })

    expect(pickSmallestFitVtxo([larger, laterExact, soonerExact], 25_000)?.txid).toBe('sooner-exact')
  })

  it('picks the smallest plain VTXO with valid change instead of the largest one', () => {
    const huge = makeVtxo('huge', 350_000, { expiresAt: new Date(1_000_000) })
    const medium = makeVtxo('medium', 47_250, { expiresAt: new Date(1_000_000) })
    const small = makeVtxo('small', 26_000, { expiresAt: new Date(2_000_000) })
    const tooSmall = makeVtxo('too-small', 24_000, { expiresAt: new Date(500_000) })
    const subdustChange = makeVtxo('subdust-change', 25_200, { expiresAt: new Date(500_000) })

    expect(pickSmallestFitVtxo([huge, medium, small, tooSmall, subdustChange], 25_000)?.txid).toBe('small')
  })

  it('skips asset-bearing VTXOs and returns undefined when no plain single coin fits', () => {
    const assetCoin = makeVtxo('asset-coin', 25_000, {
      assets: [{ assetId: 'aa'.repeat(34), amount: 100n }],
    })
    const plainSmall1 = makeVtxo('plain-1', 16_000)
    const plainSmall2 = makeVtxo('plain-2', 16_000)

    expect(pickSmallestFitVtxo([assetCoin, plainSmall1, plainSmall2], 25_000)).toBeUndefined()
  })
})

describe('fundPredictOffChain', () => {
  it('funds using selectedVtxos with maxChangeFee 0 when a single plain coin fits', async () => {
    const huge = makeVtxo('huge', 300_000)
    const exact = makeVtxo('exact', 25_000)
    const send = vi.fn().mockResolvedValue('tx-exact')
    const wallet = {
      getSpendableVtxos: vi.fn().mockResolvedValue([huge, exact]),
      send,
    } as unknown as IWallet

    const txid = await fundPredictOffChain(wallet, 25_000, 'ark1intent')

    expect(txid).toBe('tx-exact')
    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith({
      recipients: [{ address: 'ark1intent', amount: 25_000 }],
      selectedVtxos: [exact],
      maxChangeFee: 0,
    })
  })

  it('falls back to default send when no single plain coin fits', async () => {
    const send = vi.fn().mockResolvedValue('tx-multi')
    const wallet = {
      getSpendableVtxos: vi.fn().mockResolvedValue([makeVtxo('a', 15_000), makeVtxo('b', 15_000)]),
      send,
    } as unknown as IWallet

    const txid = await fundPredictOffChain(wallet, 25_000, 'ark1intent')

    expect(txid).toBe('tx-multi')
    expect(send).toHaveBeenCalledWith({ address: 'ark1intent', amount: 25_000 })
  })

  it('falls back to default send on pre-submit VtxoReservedError', async () => {
    const picked = makeVtxo('raced', 25_000)
    const send = vi
      .fn()
      .mockRejectedValueOnce(new VtxoReservedError(['raced:0'], 'in-flight'))
      .mockResolvedValueOnce('tx-fallback')
    const wallet = {
      getSpendableVtxos: vi.fn().mockResolvedValue([picked]),
      send,
    } as unknown as IWallet

    const txid = await fundPredictOffChain(wallet, 25_000, 'ark1intent')

    expect(txid).toBe('tx-fallback')
    expect(send).toHaveBeenNthCalledWith(1, {
      recipients: [{ address: 'ark1intent', amount: 25_000 }],
      selectedVtxos: [picked],
      maxChangeFee: 0,
    })
    expect(send).toHaveBeenNthCalledWith(2, { address: 'ark1intent', amount: 25_000 })
  })

  it('falls back to default send on pre-submit selectedVtxos validation errors', async () => {
    const picked = makeVtxo('min-change', 25_350)
    const send = vi
      .fn()
      .mockRejectedValueOnce(
        new Error(
          'Send failed: Error: send({ selectedVtxos }): 350 sats of change is below the operator minimum of 500 sats',
        ),
      )
      .mockResolvedValueOnce('tx-fallback')
    const wallet = {
      getSpendableVtxos: vi.fn().mockResolvedValue([picked]),
      send,
    } as unknown as IWallet

    const txid = await fundPredictOffChain(wallet, 25_000, 'ark1intent')

    expect(txid).toBe('tx-fallback')
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('rethrows non-selection errors without retrying', async () => {
    const picked = makeVtxo('good', 25_000)
    const send = vi.fn().mockRejectedValueOnce(new Error('network timeout'))
    const wallet = {
      getSpendableVtxos: vi.fn().mockResolvedValue([picked]),
      send,
    } as unknown as IWallet

    await expect(fundPredictOffChain(wallet, 25_000, 'ark1intent')).rejects.toThrow('network timeout')
    expect(send).toHaveBeenCalledTimes(1)
  })
})
