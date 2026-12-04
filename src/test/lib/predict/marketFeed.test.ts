import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  fetchOraclePriceSamples,
  fetchPredictMarket,
  isPriceWithinTolerance,
  MAX_FUTURE_SKEW_S,
  MAX_SAMPLE_AGE_S,
} from '../../../lib/predict/marketFeed'

const NOW_SEC = 1_800_000_000

describe('predict market feed freshness, signature & cross-check hardening (#7)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW_SEC * 1000)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('rejects future-timestamped samples and samples with invalid DIA signature fields', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              samples: [
                { price: 6_500_000, time: NOW_SEC - 5 },
                // Future timestamp past MAX_FUTURE_SKEW_S must be dropped so it cannot pin "latest"
                { price: 9_999_999, time: NOW_SEC + MAX_FUTURE_SKEW_S + 10 },
                // Invalid signature attached to a sample must be dropped
                {
                  price: 6_510_000,
                  time: NOW_SEC - 2,
                  raw: '65100000000000000000000',
                  nonce: '1',
                  intentExpiry: NOW_SEC + 3600,
                  sig: '00'.repeat(64),
                },
              ],
            }),
            { status: 200 },
          ),
      ),
    )

    const samples = await fetchOraclePriceSamples('/predict-api/oracle/prices', undefined, NOW_SEC)
    expect(samples).toEqual([{ priceCents: 6_500_000, time: NOW_SEC - 5, verified: false }])
  })

  it('rejects a stale DIA price sample and falls back to independent Deribit spot instead of masking age', async () => {
    const staleTime = NOW_SEC - MAX_SAMPLE_AGE_S - 600
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input)
        if (url.includes('/oracle/prices')) {
          return new Response(JSON.stringify({ samples: [{ price: 6_515_000, time: staleTime }] }), { status: 200 })
        }
        if (url.includes('get_index_price')) {
          return new Response(JSON.stringify({ result: { index_price: 65_000 } }), { status: 200 })
        }
        if (url.includes('get_index_chart_data')) {
          return new Response(JSON.stringify({ result: [] }), { status: 200 })
        }
        return new Response(JSON.stringify({ result: [[NOW_SEC * 1000, 55]] }), { status: 200 })
      }),
    )

    const snap = await fetchPredictMarket('/predict-api/oracle/prices')
    expect(snap).not.toBeNull()
    expect(snap?.source).toBe('deribit')
    expect(snap?.priceCents).toBe(6_500_000)
    expect(snap?.referenceSpotCents).toBe(6_500_000)
  })

  it('refuses a desk-hosted DIA sample skewed $150 above independent Deribit spot', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input)
        if (url.includes('/oracle/prices')) {
          return new Response(JSON.stringify({ samples: [{ price: 6_515_000, time: NOW_SEC - 3 }] }), { status: 200 })
        }
        if (url.includes('get_index_price')) {
          return new Response(JSON.stringify({ result: { index_price: 65_000 } }), { status: 200 })
        }
        if (url.includes('get_index_chart_data')) {
          return new Response(JSON.stringify({ result: [] }), { status: 200 })
        }
        return new Response(JSON.stringify({ result: [[NOW_SEC * 1000, 55]] }), { status: 200 })
      }),
    )

    expect(isPriceWithinTolerance(6_515_000, 6_500_000)).toBe(false)
    const snap = await fetchPredictMarket('/predict-api/oracle/prices')
    expect(snap).toBeNull()
  })

  it('accepts a fresh DIA sample aligned with Deribit and preserves true sample timestamp in updatedAt', async () => {
    const sampleTime = NOW_SEC - 8
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input)
        if (url.includes('/oracle/prices')) {
          return new Response(JSON.stringify({ samples: [{ price: 6_502_000, time: sampleTime }] }), { status: 200 })
        }
        if (url.includes('get_index_price')) {
          return new Response(JSON.stringify({ result: { index_price: 65_000 } }), { status: 200 })
        }
        if (url.includes('get_index_chart_data')) {
          return new Response(JSON.stringify({ result: [] }), { status: 200 })
        }
        return new Response(JSON.stringify({ result: [[NOW_SEC * 1000, 55]] }), { status: 200 })
      }),
    )

    const snap = await fetchPredictMarket('/predict-api/oracle/prices')
    expect(snap).not.toBeNull()
    expect(snap?.source).toBe('dia')
    expect(snap?.priceCents).toBe(6_502_000)
    expect(snap?.referenceSpotCents).toBe(6_500_000)
    expect(snap?.updatedAt).toBe(sampleTime * 1000)
  })

  it('appends from, to, and limit query parameters to bare oracle prices URLs', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ samples: [] }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    await fetchOraclePriceSamples('/predict-api/oracle/prices', undefined, NOW_SEC)
    expect(fetchMock).toHaveBeenCalledWith(
      `/predict-api/oracle/prices?from=${NOW_SEC - 1_800}&to=${NOW_SEC + 60}&limit=200`,
      { signal: undefined, cache: 'no-store' },
    )

    await fetchOraclePriceSamples('/predict-api/oracle/prices?limit=50', undefined, NOW_SEC)
    expect(fetchMock).toHaveBeenLastCalledWith('/predict-api/oracle/prices?limit=50', {
      signal: undefined,
      cache: 'no-store',
    })
  })

  it('backfills chart history from Deribit index chart data when oracle returns empty samples and skips refetch once populated', async () => {
    const chartRows = Array.from({ length: 30 }, (_, i) => [(NOW_SEC - (30 - i) * 6) * 1000, 64_900 + i * 3])
    let chartCalls = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input)
        if (url.includes('/oracle/prices')) {
          return new Response(JSON.stringify({ samples: [] }), { status: 200 })
        }
        if (url.includes('get_index_price')) {
          return new Response(JSON.stringify({ result: { index_price: 65_000 } }), { status: 200 })
        }
        if (url.includes('get_index_chart_data')) {
          chartCalls += 1
          return new Response(
            JSON.stringify({
              result: [...chartRows, [(NOW_SEC + MAX_FUTURE_SKEW_S + 30) * 1000, 99_999], ['bad', 65_000]],
            }),
            { status: 200 },
          )
        }
        return new Response(JSON.stringify({ result: [[NOW_SEC * 1000, 55]] }), { status: 200 })
      }),
    )

    const first = await fetchPredictMarket('/predict-api/oracle/prices')
    expect(first).not.toBeNull()
    expect(first?.source).toBe('deribit')
    expect(first?.priceCents).toBe(6_500_000)
    expect(first?.samples).toHaveLength(31)
    expect(first?.samples[0]).toEqual({ priceCents: 6_490_000, time: NOW_SEC - 180 })
    expect(first?.samples[30]).toEqual({ priceCents: 6_500_000, time: NOW_SEC })
    expect(chartCalls).toBe(1)

    vi.setSystemTime((NOW_SEC + 5) * 1000)
    const second = await fetchPredictMarket('/predict-api/oracle/prices', first!.samples)
    expect(second?.samples).toHaveLength(32)
    expect(chartCalls).toBe(1)
  })

  it('backfills older Deribit chart points on a sparse fresh DIA snapshot without changing DIA price or timestamp', async () => {
    const sampleTime = NOW_SEC - 6
    const chartRows = [
      [(NOW_SEC - 180) * 1000, 64_950],
      [(NOW_SEC - 120) * 1000, 64_980],
      [(NOW_SEC - 2) * 1000, 65_050],
    ]
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input)
        if (url.includes('/oracle/prices')) {
          return new Response(JSON.stringify({ samples: [{ price: 6_502_000, time: sampleTime }] }), { status: 200 })
        }
        if (url.includes('get_index_price')) {
          return new Response(JSON.stringify({ result: { index_price: 65_000 } }), { status: 200 })
        }
        if (url.includes('get_index_chart_data')) {
          return new Response(JSON.stringify({ result: chartRows }), { status: 200 })
        }
        return new Response(JSON.stringify({ result: [[NOW_SEC * 1000, 55]] }), { status: 200 })
      }),
    )

    const snap = await fetchPredictMarket('/predict-api/oracle/prices')
    expect(snap?.source).toBe('dia')
    expect(snap?.priceCents).toBe(6_502_000)
    expect(snap?.updatedAt).toBe(sampleTime * 1000)
    expect(snap?.samples.map((s) => s.time)).toEqual([NOW_SEC - 180, NOW_SEC - 120, sampleTime])
  })

  it('does not let a stale DIA oracle response pose as fresh behind recent prevSamples', async () => {
    const staleTime = NOW_SEC - MAX_SAMPLE_AGE_S - 120
    const prevSamples = [{ priceCents: 6_499_000, time: NOW_SEC - 5 }]
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input)
        if (url.includes('/oracle/prices')) {
          return new Response(JSON.stringify({ samples: [{ price: 6_500_500, time: staleTime }] }), { status: 200 })
        }
        if (url.includes('get_index_price')) {
          return new Response(JSON.stringify({ result: { index_price: 65_000 } }), { status: 200 })
        }
        if (url.includes('get_index_chart_data')) {
          return new Response(JSON.stringify({ result: [] }), { status: 200 })
        }
        return new Response(JSON.stringify({ result: [[NOW_SEC * 1000, 55]] }), { status: 200 })
      }),
    )

    const snap = await fetchPredictMarket('/predict-api/oracle/prices', prevSamples)
    expect(snap?.source).toBe('deribit')
    expect(snap?.priceCents).toBe(6_500_000)
  })

  it('uses latest fresh Deribit chart sample when get_index_price fails and rejects stale-only chart data', async () => {
    const chartTime = NOW_SEC - 6
    let rows: [number, number][] = [
      [(NOW_SEC - 120) * 1000, 64_950],
      [chartTime * 1000, 65_010],
    ]
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input)
        if (url.includes('/oracle/prices')) return new Response(JSON.stringify({ samples: [] }), { status: 200 })
        if (url.includes('get_index_price')) return new Response('err', { status: 503 })
        if (url.includes('get_index_chart_data')) {
          return new Response(JSON.stringify({ result: rows }), { status: 200 })
        }
        return new Response(JSON.stringify({ result: [[NOW_SEC * 1000, 55]] }), { status: 200 })
      }),
    )

    const fresh = await fetchPredictMarket('/predict-api/oracle/prices')
    expect(fresh?.source).toBe('deribit')
    expect(fresh?.priceCents).toBe(6_501_000)
    expect(fresh?.updatedAt).toBe(chartTime * 1000)

    rows = [[(NOW_SEC - MAX_SAMPLE_AGE_S - 60) * 1000, 64_900]]
    const stale = await fetchPredictMarket('/predict-api/oracle/prices')
    expect(stale).toBeNull()
  })
})
