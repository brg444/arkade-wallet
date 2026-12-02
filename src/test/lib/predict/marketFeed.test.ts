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
})
