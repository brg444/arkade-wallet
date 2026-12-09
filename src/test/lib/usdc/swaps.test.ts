import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  SatoraQuoteMoved,
  assertSwapMatchesQuote,
  fetchSatoraQuote,
  routeQuoteFromSatora,
  satoraGiveLimit,
  satoraSourceUnits,
} from '../../../lib/usdc/route'
import { advanceUsdcSwap, reconcileStoredSwaps } from '../../../lib/usdc/satora'
import {
  MAX_BLIND_REFUND_ATTEMPTS,
  UsdcStoreWiped,
  loadUsdcSwaps,
  mergeUsdcSwap,
  needsClaim,
  needsRefund,
  removeUnfundedUsdcSwap,
  satoraWipeCount,
  saveUsdcSwap,
  storedSatoraSwapIds,
  swapPhase,
  wipeSatoraData,
  type UsdcSwapRecord,
} from '../../../lib/usdc/swaps'

type Client = Parameters<typeof advanceUsdcSwap>[0]

const makeRecord = (overrides: Partial<UsdcSwapRecord> = {}): UsdcSwapRecord => ({
  id: 'swap-1',
  direction: 'toUsdc',
  createdAt: 1,
  updatedAt: 1,
  sourceAmount: '100000',
  targetAmount: '95000000',
  status: 'pending',
  arkAddress: 'ark1qq',
  funded: false,
  ...overrides,
})

const makeFundedArkadeRecord = (overrides: Partial<UsdcSwapRecord> = {}): UsdcSwapRecord =>
  makeRecord({
    direction: 'toArkade',
    sourceAmount: '100000000',
    targetAmount: '99000',
    status: 'clientfunded',
    arkAddress: 'ark1dest',
    funded: true,
    ...overrides,
  })

const swapResponse = (overrides: Record<string, unknown> = {}) => ({
  id: 'swap-1',
  direction: 'evm_to_arkade',
  status: 'clientfunded',
  created_at: '2026-11-26T00:00:00Z',
  source_amount: '100000000',
  target_amount: '99000',
  target_arkade_address: 'ark1dest',
  evm_coordinator_address: '0xC0',
  evm_htlc_address: '0xH1',
  ...overrides,
})

const advanceOptions = { persist: (next: UsdcSwapRecord) => void saveUsdcSwap(next), arkAddress: 'ark1fallback' }

describe('USD account swap records', () => {
  beforeEach(() => localStorage.clear())

  it('maps Satora statuses to phases', () => {
    expect(swapPhase(makeRecord())).toBe('pending')
    expect(swapPhase(makeRecord({ status: 'serverfunded', funded: true }))).toBe('pending')
    expect(swapPhase(makeRecord({ status: 'clientredeemed', funded: true }))).toBe('complete')
    expect(swapPhase(makeRecord({ status: 'clientrefunded', funded: true }))).toBe('refunded')
    expect(swapPhase(makeRecord({ status: 'expired' }))).toBe('failed')
    expect(swapPhase(makeRecord({ status: 'expired', funded: true }))).toBe('pending')
  })

  it('claims on serverfunded and refunds only what this wallet funded', () => {
    expect(needsClaim(makeRecord({ status: 'serverfunded' }))).toBe(true)
    expect(needsRefund(makeRecord({ status: 'serverwontfund', funded: true }))).toBe(true)
    expect(needsRefund(makeRecord({ status: 'serverwontfund', funded: false }))).toBe(false)
    expect(needsRefund(makeRecord({ status: 'clientredeemed', funded: true }))).toBe(false)
  })

  it('upserts records newest first', () => {
    saveUsdcSwap(makeRecord({ id: 'a', createdAt: 1 }))
    saveUsdcSwap(makeRecord({ id: 'b', createdAt: 2 }))
    saveUsdcSwap(makeRecord({ id: 'a', createdAt: 1, status: 'clientfunded' }))
    expect(loadUsdcSwaps().map((swap) => [swap.id, swap.status])).toEqual([
      ['b', 'pending'],
      ['a', 'clientfunded'],
    ])
  })

  it('survives corrupt storage', () => {
    localStorage.setItem('usdcSwaps', '{not json')
    expect(loadUsdcSwaps()).toEqual([])
  })

  it('never lets a stale snapshot undo a funding that was recorded', () => {
    saveUsdcSwap(makeRecord({ id: 'a', funded: true, fundingAttempted: true }))
    saveUsdcSwap(makeRecord({ id: 'a', funded: false, status: 'pending', error: 'timeout' }))
    expect(loadUsdcSwaps()[0]).toMatchObject({ funded: true, fundingAttempted: true, error: 'timeout' })
    expect(
      mergeUsdcSwap(makeRecord({ continuation: 'done', continuedTo: 'b' }), makeRecord({ continuation: 'needed' })),
    ).toMatchObject({ continuation: 'done', continuedTo: 'b' })
  })

  it('still refunds a swap that only attempted funding, a bounded number of times', () => {
    const attempted = makeRecord({ status: 'expired', fundingAttempted: true })
    expect(needsRefund(attempted)).toBe(true)
    expect(swapPhase(attempted)).toBe('pending')
    const exhausted = { ...attempted, refundAttempts: MAX_BLIND_REFUND_ATTEMPTS }
    expect(needsRefund(exhausted)).toBe(false)
    expect(swapPhase(exhausted)).toBe('failed')
  })

  it('keeps a refunded swap pending until its refund has been swapped on', () => {
    const refunded = makeRecord({ direction: 'toArkade', status: 'clientrefunded', funded: true })
    expect(swapPhase({ ...refunded, continuation: 'needed' })).toBe('pending')
    expect(swapPhase({ ...refunded, continuation: 'done' })).toBe('refunded')
    expect(swapPhase({ ...refunded, continuation: 'unavailable' })).toBe('refunded')
    expect(
      swapPhase(
        makeRecord({
          status: 'expired',
          fundingAttempted: true,
          refundAttempts: MAX_BLIND_REFUND_ATTEMPTS,
          continuation: 'needed',
        }),
      ),
    ).toBe('failed')
  })
})

describe("Satora's store around a reset", () => {
  afterEach(() => vi.unstubAllGlobals())

  it('counts every reset, so a pass that outlives one can tell', async () => {
    vi.stubGlobal('indexedDB', { deleteDatabase: vi.fn() })
    const before = satoraWipeCount()
    await wipeSatoraData()
    expect(satoraWipeCount()).toBe(before + 1)
  })

  it('reads no swaps, and creates nothing, when Satora never opened its store', async () => {
    const open = vi.fn()
    vi.stubGlobal('indexedDB', { databases: vi.fn(async () => [{ name: 'other' }]), open })
    expect(await storedSatoraSwapIds()).toEqual([])
    expect(open).not.toHaveBeenCalled()
  })

  it('defers to Satora itself where the browser cannot list its stores', async () => {
    vi.stubGlobal('indexedDB', { open: vi.fn() })
    expect(await storedSatoraSwapIds()).toBeUndefined()
  })

  it('probes without creating an empty database when indexedDB.databases is unavailable', async () => {
    const abort = vi.fn()
    const request: Record<string, unknown> = { transaction: { abort } }
    const open = vi.fn(() => {
      queueMicrotask(() => {
        ;(request.onupgradeneeded as ((e: { oldVersion: number }) => void) | undefined)?.({ oldVersion: 0 })
        ;(request.onerror as (() => void) | undefined)?.()
      })
      return request
    })
    vi.stubGlobal('indexedDB', { open })
    try {
      expect(await storedSatoraSwapIds()).toEqual([])
      expect(abort).toHaveBeenCalledTimes(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('fetches Satora quotes directly via HTTP without initializing the Satora SDK', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            net_target_amount: '95000000',
            min_amount: '10000',
            max_amount: '10000000',
            protocol_fee: 300,
            network_fee: 100,
            gasless_network_fee: 50,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    )
    vi.stubGlobal('fetch', fetchMock)
    try {
      const quote = await fetchSatoraQuote({} as never, 'https://ark.example', 'toUsdc', 100_000n)

      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining('/quote?source_chain=Arkade&source_token=btc&target_chain=42161&target_token='),
        expect.objectContaining({ headers: { Accept: 'application/json' } }),
      )
      expect(quote).toEqual({
        sourceAmount: 100_000n,
        targetAmount: 95_000_000n,
        minSats: 10_000n,
        maxSats: 10_000_000n,
        feeSats: 450,
        protocolFeeSats: 300,
      })
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('Satora swap rail', () => {
  it('turns the composer give amount into sats or USDC base units', () => {
    expect(satoraSourceUnits('toUsdc', '0.001')).toBe(BigInt(100_000))
    expect(satoraSourceUnits('toUsdc', '1')).toBe(BigInt(100_000_000))
    expect(satoraSourceUnits('toArkade', '12.5')).toBe(BigInt(12_500_000))
    expect(satoraSourceUnits('toArkade', '')).toBeUndefined()
    expect(satoraSourceUnits('toUsdc', '0.000000001')).toBeUndefined()
    expect(satoraSourceUnits('toArkade', '1,000')).toBeUndefined()
  })

  it('maps a Bitcoin to USD quote onto the shared route shape', () => {
    const route = routeQuoteFromSatora('toUsdc', {
      sourceAmount: BigInt(100_000),
      targetAmount: BigInt(99_000_000),
      minSats: BigInt(10_000),
      maxSats: BigInt(10_000_000),
      feeSats: 1_000,
    })
    expect(route.rail).toBe('satora')
    expect(route.deposit).toBe(0.001)
    expect(route.receive).toBe(99)
    expect(route.feeFraction).toBeCloseTo(0.01)
    expect(route.rate).toBeCloseTo(100_000)
    expect(satoraGiveLimit('toUsdc', BigInt(10_000), route)).toBe(0.0001)
  })

  it('maps a USD to Bitcoin quote and converts its sats bound to dollars', () => {
    const route = routeQuoteFromSatora('toArkade', {
      sourceAmount: BigInt(100_000_000),
      targetAmount: BigInt(99_000),
      minSats: BigInt(10_000),
      maxSats: BigInt(10_000_000),
      feeSats: 1_000,
    })
    expect(route.deposit).toBe(100)
    expect(route.receive).toBe(0.00099)
    expect(route.feeFraction).toBeCloseTo(0.01)
    expect(route.rate).toBeCloseTo(0.00001)
    const quote = { targetAmount: BigInt(99_000), feeSats: 1_000 }
    expect(satoraGiveLimit('toArkade', BigInt(10_000), route, quote)).toBeCloseTo(11)
    expect(satoraGiveLimit('toArkade', BigInt(10_000), route, { ...quote, protocolFeeSats: 1_000 })).toBeCloseTo(
      10_000 / 0.99 / 1_000,
    )
  })

  it('gives no bound when the fees take the whole amount', () => {
    const route = routeQuoteFromSatora('toArkade', {
      sourceAmount: BigInt(100_000),
      targetAmount: BigInt(0),
      minSats: BigInt(10_000),
      maxSats: BigInt(10_000_000),
      feeSats: 1_000,
    })
    expect(route.rate).toBe(0)
    expect(satoraGiveLimit('toArkade', BigInt(10_000), route, { targetAmount: BigInt(0), feeSats: 1_000 })).toBe(0)
  })

  it('refuses to fund a swap created on worse terms than the reviewed quote', () => {
    const quote = { sourceAmount: BigInt(100_000), targetAmount: BigInt(99_000_000) }
    expect(() =>
      assertSwapMatchesQuote(quote, { sourceAmount: BigInt(100_000), targetAmount: BigInt(99_000_000) }),
    ).not.toThrow()
    expect(() =>
      assertSwapMatchesQuote(quote, { sourceAmount: BigInt(100_000), targetAmount: BigInt(100_500_000) }),
    ).not.toThrow()
    expect(() =>
      assertSwapMatchesQuote(quote, { sourceAmount: BigInt(100_000), targetAmount: BigInt(98_500_000) }),
    ).not.toThrow()
    expect(() =>
      assertSwapMatchesQuote(quote, { sourceAmount: BigInt(100_000), targetAmount: BigInt(97_000_000) }),
    ).toThrow(SatoraQuoteMoved)
    expect(() =>
      assertSwapMatchesQuote(quote, { sourceAmount: BigInt(101_000), targetAmount: BigInt(99_000_000) }),
    ).toThrow(SatoraQuoteMoved)
  })
})

describe('advancing a USD swap', () => {
  beforeEach(() => localStorage.clear())

  it('retries the continuation of a refunded swap until it lands, instead of stranding the refund', async () => {
    const statuses = ['serverwontfund', 'clientrefunded']
    const client = {
      getSwap: vi.fn(async (id: string) =>
        id === 'swap-2'
          ? swapResponse({ id: 'swap-2', status: 'clientfundingseen', target_amount: '98000' })
          : swapResponse({ status: statuses.length > 1 ? statuses.shift() : statuses[0] }),
      ),
      collabRefundEvmSwap: vi.fn(async () => ({ txHash: '0xrefund' })),
      getRefundedEvmSwapContinuation: vi.fn(async () => ({ eligible: true })),
      continueRefundedEvmSwap: vi
        .fn()
        .mockRejectedValueOnce(new Error('network dropped'))
        .mockResolvedValueOnce({ newSwapId: 'swap-2' }),
    } as unknown as Client

    saveUsdcSwap(makeFundedArkadeRecord())
    await expect(advanceUsdcSwap(client, makeFundedArkadeRecord(), advanceOptions)).rejects.toThrow('network dropped')
    const afterFailure = loadUsdcSwaps()[0]
    expect(afterFailure).toMatchObject({ status: 'clientrefunded', continuation: 'needed' })
    expect(swapPhase(afterFailure)).toBe('pending')

    const { record: done, continued } = await advanceUsdcSwap(client, afterFailure, advanceOptions)
    expect(client.collabRefundEvmSwap).toHaveBeenCalledTimes(1)
    expect(done).toMatchObject({ continuation: 'done', continuedTo: 'swap-2' })
    expect(swapPhase(done)).toBe('refunded')
    expect(continued).toMatchObject({ id: 'swap-2', targetAmount: '98000', funded: true, direction: 'toArkade' })
  })

  it('treats an expired swap as funded when Satora recorded its funding transaction', async () => {
    const client = {
      getSwap: vi
        .fn()
        .mockResolvedValueOnce(
          swapResponse({ direction: 'arkade_to_evm', status: 'expired', btc_fund_txid: 'ab'.repeat(32) }),
        )
        .mockResolvedValue(swapResponse({ direction: 'arkade_to_evm', status: 'clientrefunded' })),
      refundSwap: vi.fn(async () => ({})),
    } as unknown as Client
    const unfunded = makeFundedArkadeRecord({ direction: 'toUsdc', status: 'pending', funded: false })

    const { record: next } = await advanceUsdcSwap(client, unfunded, advanceOptions)
    expect(client.refundSwap).toHaveBeenCalledWith('swap-1', { destinationAddress: 'ark1dest' })
    expect(next).toMatchObject({ status: 'clientrefunded', funded: true })
  })

  it('leaves an expired swap that was never funded alone', async () => {
    const client = {
      getSwap: vi.fn(async () => swapResponse({ direction: 'arkade_to_evm', status: 'expired' })),
      refundSwap: vi.fn(),
    } as unknown as Client
    const { record: next } = await advanceUsdcSwap(
      client,
      makeFundedArkadeRecord({ direction: 'toUsdc', funded: false }),
      advanceOptions,
    )
    expect(client.refundSwap).not.toHaveBeenCalled()
    expect(swapPhase(next)).toBe('failed')
  })

  it('adopts swaps Satora stored that the wallet index never recorded', async () => {
    const client = {
      listAllSwaps: vi.fn(async () => [
        { swapId: 'swap-1', response: swapResponse() },
        { swapId: 'swap-2', response: swapResponse({ id: 'swap-2', status: 'clientfundingseen' }) },
        { swapId: 'swap-3', response: swapResponse({ id: 'swap-3', direction: 'lightning_to_evm' }) },
        { swapId: 'swap-9', response: swapResponse({ id: 'swap-9' }) },
      ]),
    } as unknown as Client
    const adopted = await reconcileStoredSwaps(
      client,
      [makeFundedArkadeRecord(), makeFundedArkadeRecord({ id: 'old', continuedTo: 'swap-9' })],
      'ark1x',
    )
    expect(adopted.map((swap) => [swap.id, swap.direction, swap.funded, swap.arkAddress])).toEqual([
      ['swap-2', 'toArkade', true, 'ark1dest'],
      ['swap-9', 'toArkade', true, 'ark1dest'],
    ])
  })

  it('spaces out refund tries on a swap that only attempted funding', async () => {
    const client = {
      getSwap: vi.fn(async () => swapResponse({ direction: 'arkade_to_evm', status: 'expired' })),
      refundSwap: vi.fn(async () => {
        throw new Error('nothing to refund yet')
      }),
    } as unknown as Client
    const attempted = makeFundedArkadeRecord({ direction: 'toUsdc', funded: false, fundingAttempted: true })

    await expect(advanceUsdcSwap(client, attempted, advanceOptions)).rejects.toThrow('nothing to refund yet')
    const afterFirst = loadUsdcSwaps()[0]
    expect(afterFirst).toMatchObject({ refundAttempts: 1 })
    expect(swapPhase(afterFirst)).toBe('pending')

    await advanceUsdcSwap(client, afterFirst, advanceOptions)
    expect(client.refundSwap).toHaveBeenCalledTimes(1)

    await expect(
      advanceUsdcSwap(client, { ...afterFirst, refundAttemptAt: Date.now() - 61_000 }, advanceOptions),
    ).rejects.toThrow('nothing to refund yet')
    expect(client.refundSwap).toHaveBeenCalledTimes(2)
  })

  it('indexes a continuation before closing the refunded swap, so a failed read cannot strand it', async () => {
    const client = {
      getSwap: vi.fn(async (id: string) => {
        if (id === 'swap-2') throw new Error('502')
        return swapResponse({ status: 'clientrefunded' })
      }),
      getRefundedEvmSwapContinuation: vi.fn(async () => ({ eligible: true })),
      continueRefundedEvmSwap: vi.fn(async () => ({ newSwapId: 'swap-2' })),
    } as unknown as Client
    const refunded = makeFundedArkadeRecord({ status: 'clientrefunded', continuation: 'needed' })
    saveUsdcSwap(refunded)

    await expect(advanceUsdcSwap(client, refunded, advanceOptions)).rejects.toThrow('502')
    const stored = loadUsdcSwaps()
    expect(stored.find((swap) => swap.id === 'swap-1')).toMatchObject({ continuation: 'done', continuedTo: 'swap-2' })
    const stub = stored.find((swap) => swap.id === 'swap-2')
    expect(stub).toMatchObject({ provisional: true, funded: true, direction: 'toArkade', arkAddress: 'ark1dest' })
    expect(swapPhase(stub!)).toBe('pending')

    const live = {
      getSwap: vi.fn(async () =>
        swapResponse({ id: 'swap-2', status: 'clientfundingseen', source_amount: '99500', target_amount: '98000' }),
      ),
    } as unknown as Client
    const { record: read } = await advanceUsdcSwap(live, stub!, advanceOptions)
    expect(read).toMatchObject({ sourceAmount: '99500', targetAmount: '98000', funded: true })
    expect(read.provisional).toBeUndefined()
  })

  it('counts the continuation window from the refund landing, not from the first refund try', async () => {
    vi.useFakeTimers()
    try {
      const start = Date.parse('2026-11-26T00:00:00Z')
      vi.setSystemTime(start)
      let refunded = false
      const client = {
        getSwap: vi.fn(async () => swapResponse({ status: refunded ? 'clientrefunded' : 'serverwontfund' })),
        collabRefundEvmSwap: vi.fn(async () => {
          if (!refunded) throw new Error('server down')
          return { txHash: '0xrefund' }
        }),
        getRefundedEvmSwapContinuation: vi.fn(async () => ({ eligible: false, reason: 'indexing' })),
      } as unknown as Client
      saveUsdcSwap(makeFundedArkadeRecord())

      await expect(advanceUsdcSwap(client, makeFundedArkadeRecord(), advanceOptions)).rejects.toThrow('server down')
      const waiting = loadUsdcSwaps()[0]
      expect(waiting).toMatchObject({ continuation: 'needed' })
      expect(waiting.continuationSince).toBeUndefined()

      vi.setSystemTime(start + 25 * 60 * 60 * 1000)
      refunded = true
      const { record: after } = await advanceUsdcSwap(client, waiting, advanceOptions)
      expect(after).toMatchObject({ continuation: 'needed', continuationSince: start + 25 * 60 * 60 * 1000 })
      expect(swapPhase(after)).toBe('pending')
    } finally {
      vi.useRealTimers()
    }
  })

  it('refunds on its own authority once the timelock has passed and Satora will not co-sign', async () => {
    const past = Math.floor(Date.now() / 1000) - 60
    const future = Math.floor(Date.now() / 1000) + 3600
    const make = (locktime: number) =>
      ({
        getSwap: vi.fn(async () => swapResponse({ status: 'serverwontfund', evm_refund_locktime: locktime })),
        collabRefundEvmSwap: vi.fn(async () => {
          throw new Error('refused')
        }),
        refundEvmSponsored: vi.fn(async () => ({ txHash: '0xown', userOpHash: '0xop' })),
      }) as unknown as Client & { refundEvmSponsored: ReturnType<typeof vi.fn> }

    const early = make(future)
    await expect(advanceUsdcSwap(early, makeFundedArkadeRecord(), advanceOptions)).rejects.toThrow('refused')
    expect(early.refundEvmSponsored).not.toHaveBeenCalled()

    const late = make(past)
    await advanceUsdcSwap(late, makeFundedArkadeRecord(), advanceOptions)
    expect(late.refundEvmSponsored).toHaveBeenCalledWith('swap-1')
  })

  it('does not mark an unfunded toUsdc swap funded when refundSwap resolves with success: false', async () => {
    const client = {
      getSwap: vi.fn(async () => swapResponse({ direction: 'arkade_to_evm', status: 'expired' })),
      refundSwap: vi.fn(async () => ({ success: false, message: 'No VTXOs found at the VHTLC address.' })),
    } as unknown as Client
    const attempted = makeFundedArkadeRecord({ direction: 'toUsdc', funded: false, fundingAttempted: true })

    await expect(advanceUsdcSwap(client, attempted, advanceOptions)).rejects.toThrow(
      'No VTXOs found at the VHTLC address.',
    )
    const afterFirst = loadUsdcSwaps()[0]
    expect(afterFirst.funded).toBe(false)
    expect(afterFirst.refundAttempts).toBe(1)
    expect(swapPhase(afterFirst)).toBe('pending')

    const exhausted = { ...afterFirst, refundAttempts: MAX_BLIND_REFUND_ATTEMPTS }
    expect(swapPhase(exhausted)).toBe('failed')
  })

  it('surfaces claim and claimArkade failures cleanly', async () => {
    const toUsdcClient = {
      getSwap: vi.fn(async () => swapResponse({ direction: 'arkade_to_evm', status: 'serverfunded' })),
      getStoredSwap: vi.fn(async () => null),
    } as unknown as Client
    await expect(
      advanceUsdcSwap(toUsdcClient, makeFundedArkadeRecord({ direction: 'toUsdc', status: 'serverfunded' }), {
        ...advanceOptions,
        evmAddress: '0x9858EfFD232B4033E47d90003D41EC34EcaEda94',
      }),
    ).rejects.toThrow('Swap swap-1 not found in local storage.')

    const toArkadeClient = {
      getSwap: vi.fn(async () => swapResponse({ direction: 'evm_to_arkade', status: 'serverfunded' })),
      claimArkade: vi.fn(async () => ({ success: false, message: 'No VTXOs found at VHTLC.' })),
    } as unknown as Client
    await expect(
      advanceUsdcSwap(
        toArkadeClient,
        makeFundedArkadeRecord({ direction: 'toArkade', status: 'serverfunded' }),
        advanceOptions,
      ),
    ).rejects.toThrow('No VTXOs found at VHTLC.')
  })

  it('falls back to a read-only getSwap when a toArkade swap is absent from IndexedDB, and always polls toUsdc read-only', async () => {
    const arkadeClient = {
      getSwap: vi.fn(async (_id: string, opts?: { updateStorage?: boolean }) => {
        if (opts?.updateStorage) throw new Error('Swap not found: swap-1')
        return swapResponse({ direction: 'evm_to_arkade', status: 'expired' })
      }),
    } as unknown as Client

    const { record: nextArkade } = await advanceUsdcSwap(
      arkadeClient,
      makeFundedArkadeRecord({ direction: 'toArkade', status: 'pending', funded: false }),
      advanceOptions,
    )
    expect(arkadeClient.getSwap).toHaveBeenCalledWith('swap-1', { updateStorage: true })
    expect(arkadeClient.getSwap).toHaveBeenCalledWith('swap-1', { updateStorage: false })
    expect(nextArkade.status).toBe('expired')
    expect(swapPhase(nextArkade)).toBe('failed')

    const toUsdcClient = {
      getSwap: vi.fn(async () => swapResponse({ direction: 'arkade_to_evm', status: 'expired' })),
    } as unknown as Client
    const { record: nextUsdc } = await advanceUsdcSwap(
      toUsdcClient,
      makeFundedArkadeRecord({ direction: 'toUsdc', status: 'pending', funded: false }),
      advanceOptions,
    )
    expect(toUsdcClient.getSwap).toHaveBeenCalledTimes(1)
    expect(toUsdcClient.getSwap).toHaveBeenCalledWith('swap-1', { updateStorage: false })
    expect(nextUsdc.status).toBe('expired')
  })

  it('aborts continueRefund before submitting if a wallet reset landed during eligibility lookup', async () => {
    let wiped = false
    const client = {
      getSwap: vi.fn(async () => swapResponse({ status: 'clientrefunded' })),
      getRefundedEvmSwapContinuation: vi.fn(async () => {
        wiped = true
        return { eligible: true }
      }),
      continueRefundedEvmSwap: vi.fn(),
    } as unknown as Client
    const refunded = makeFundedArkadeRecord({
      status: 'clientrefunded',
      continuation: 'needed',
      continuationSince: Date.now() - 1_000,
    })

    await expect(
      advanceUsdcSwap(client, refunded, {
        ...advanceOptions,
        assertLive: () => {
          if (wiped) throw new UsdcStoreWiped()
        },
      }),
    ).rejects.toThrow(UsdcStoreWiped)
    expect(client.continueRefundedEvmSwap).not.toHaveBeenCalled()
  })

  it('removes unfunded swaps via removeUnfundedUsdcSwap while refusing to remove funded ones', () => {
    saveUsdcSwap(makeRecord({ id: 'unfunded-1', funded: false, fundingAttempted: true }))
    saveUsdcSwap(makeRecord({ id: 'funded-1', funded: true }))

    removeUnfundedUsdcSwap('unfunded-1')
    removeUnfundedUsdcSwap('funded-1')

    expect(loadUsdcSwaps().map((swap) => swap.id)).toEqual(['funded-1'])
  })

  it('does not stamp continuation: needed when an unfunded toArkade blind-refund probe fails', async () => {
    const recentCreatedAt = Date.now() - 10 * 60_000
    const client = {
      getSwap: vi.fn(async () =>
        swapResponse({
          direction: 'evm_to_arkade',
          status: 'expired',
          created_at: new Date(recentCreatedAt).toISOString(),
        }),
      ),
      collabRefundEvmSwap: vi.fn(async () => {
        throw new Error('Failed to fetch collab refund params: swap is expired')
      }),
    } as unknown as Client
    const attempted = makeFundedArkadeRecord({
      direction: 'toArkade',
      status: 'pending',
      funded: false,
      fundingAttempted: true,
      createdAt: recentCreatedAt,
    })

    await expect(advanceUsdcSwap(client, attempted, advanceOptions)).rejects.toThrow(/collab refund params/i)
    const saved = loadUsdcSwaps()[0]
    expect(saved.funded).toBe(false)
    expect(saved.continuation).toBeUndefined()
    expect(saved.refundAttempts).toBe(1)
  })

  it('immediately finalizes an expired unfunded toArkade swap past the Permit2 deadline when Satora confirms no EVM lock', async () => {
    const oldCreatedAt = Date.now() - 45 * 60_000
    const client = {
      getSwap: vi.fn(async () =>
        swapResponse({
          direction: 'evm_to_arkade',
          status: 'expired',
          created_at: new Date(oldCreatedAt).toISOString(),
        }),
      ),
      collabRefundEvmSwap: vi.fn(async () => {
        throw new Error('Failed to fetch collab refund params: Swap cannot be refunded in status expired')
      }),
    } as unknown as Client
    // Mirrors a pre-fix stranded record: backed off on attempt 1 with stale continuation: 'needed'.
    const stranded = makeFundedArkadeRecord({
      direction: 'toArkade',
      status: 'expired',
      funded: false,
      fundingAttempted: true,
      refundAttempts: 1,
      refundAttemptAt: Date.now() - 5_000,
      continuation: 'needed',
      createdAt: oldCreatedAt,
      error: 'Failed to fetch collab refund params: Swap cannot be refunded in status expired',
    })

    const { record: healed } = await advanceUsdcSwap(client, stranded, advanceOptions)
    expect(client.collabRefundEvmSwap).toHaveBeenCalledTimes(1)
    expect(healed.funded).toBe(false)
    expect(healed.refundAttempts).toBe(MAX_BLIND_REFUND_ATTEMPTS)
    expect(healed.error).toBeUndefined()
    expect(swapPhase(healed)).toBe('failed')
  })

  it('immediately finalizes an expired unfunded HTLC v7 toArkade swap when Satora reports No active lock on erc20', async () => {
    const oldCreatedAt = Date.now() - 45 * 60_000
    const client = {
      getSwap: vi.fn(async () =>
        swapResponse({
          direction: 'evm_to_arkade',
          status: 'expired',
          created_at: new Date(oldCreatedAt).toISOString(),
        }),
      ),
      collabRefundEvmSwap: vi.fn(async () => {
        throw new Error(
          'Failed to fetch the collab refund signature: No active lock on erc20 0x6c38bf44a327bf36bfbefcedc514c0fb3fec6748 with sender 0x1db7fcfb9dc59042295e39a55853e609054bf5c2',
        )
      }),
    } as unknown as Client
    const stranded = makeFundedArkadeRecord({
      direction: 'toArkade',
      status: 'expired',
      funded: false,
      fundingAttempted: true,
      refundAttempts: 1,
      refundAttemptAt: Date.now() - 5_000,
      createdAt: oldCreatedAt,
    })

    const { record: healed } = await advanceUsdcSwap(client, stranded, advanceOptions)
    expect(client.collabRefundEvmSwap).toHaveBeenCalledTimes(1)
    expect(healed.funded).toBe(false)
    expect(healed.refundAttempts).toBe(MAX_BLIND_REFUND_ATTEMPTS)
    expect(healed.error).toBeUndefined()
    expect(swapPhase(healed)).toBe('failed')
  })
})
