import { centsOf, intentSigned } from './contracts'
import { hexToBytes } from '../contracts/bytes'
import { openingSample, windowOpen } from './pricing'

/** Maximum age (seconds) for a spot price sample to be accepted as live. */
export const MAX_SAMPLE_AGE_S = 30
/** Maximum future clock skew (seconds) allowed on a price sample timestamp. */
export const MAX_FUTURE_SKEW_S = 10
/** Maximum divergence (basis points) allowed between the oracle feed and independent Deribit spot. */
export const MAX_SPOT_DEVIATION_BPS = 15

export interface PriceSample {
  priceCents: number
  time: number
  /** True when the sample carried a valid pinned DIA EIP-712 signature. */
  verified?: boolean
}

export interface PredictMarketSnapshot {
  priceCents: number
  samples: PriceSample[]
  vol: number
  source: 'dia' | 'deribit'
  /** Independent Deribit BTC/USD spot index in cents, when reachable. */
  referenceSpotCents?: number
  /** Timestamp (ms) of the underlying latest sample — never masked with fetch wall-clock time. */
  updatedAt: number
}

const DERIBIT_INDEX_URL = 'https://www.deribit.com/api/v2/public/get_index_price?index_name=btc_usd'
const DERIBIT_INDEX_CHART_URL = 'https://www.deribit.com/api/v2/public/get_index_chart_data?index_name=btc_usd&range=1h'
const DERIBIT_VOL_URL = 'https://www.deribit.com/api/v2/public/get_historical_volatility?currency=BTC'
const DEFAULT_VOL = 0.55
const ORACLE_HISTORY_LOOKBACK_S = 1_800
const ORACLE_HISTORY_LIMIT = 200
const MAX_STORED_SAMPLES = 360
const MIN_CHART_SAMPLES = 10
const MIN_CHART_SPAN_S = 120
const MAX_CHART_GAP_S = 60

let cachedVol: { value: number; at: number } | null = null

export async function fetchBtcVol(signal?: AbortSignal): Promise<number> {
  if (cachedVol && Date.now() - cachedVol.at < 5 * 60_000) return cachedVol.value
  try {
    const res = await fetch(DERIBIT_VOL_URL, { signal })
    if (!res.ok) return cachedVol?.value ?? DEFAULT_VOL
    const body = (await res.json()) as { result?: [number, number][] }
    const rows = body.result
    if (!Array.isArray(rows) || rows.length === 0) return cachedVol?.value ?? DEFAULT_VOL
    const latest = rows[rows.length - 1]?.[1]
    if (typeof latest !== 'number' || !Number.isFinite(latest) || latest <= 0) return cachedVol?.value ?? DEFAULT_VOL
    const vol = Math.max(0.15, Math.min(2.5, latest / 100))
    cachedVol = { value: vol, at: Date.now() }
    return vol
  } catch {
    return cachedVol?.value ?? DEFAULT_VOL
  }
}

interface RawOracleSample {
  price?: unknown
  time?: unknown
  raw?: unknown
  nonce?: unknown
  intentExpiry?: unknown
  sig?: unknown
}

function parseUnsignedBigInt(value: unknown): bigint | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value)
  if (typeof value === 'string' && /^[0-9]+$/.test(value)) return BigInt(value)
  return null
}

/**
 * If a sample includes DIA EIP-712 signature fields, verify them against the
 * pinned DIA signer key and confirm `centsOf(raw)` matches `priceCents`.
 * Returns `'valid'` on verified signature, `'unsigned'` when no signature
 * fields are present, or `'invalid'` when partial/bad signature data is sent.
 */
function verifySampleDiaSignature(
  row: RawOracleSample,
  priceCents: number,
  time: number,
): 'valid' | 'unsigned' | 'invalid' {
  const hasAnySigField =
    row.sig !== undefined || row.raw !== undefined || row.nonce !== undefined || row.intentExpiry !== undefined
  if (!hasAnySigField) return 'unsigned'
  if (typeof row.sig !== 'string' || !/^[0-9a-fA-F]{128}$/.test(row.sig)) return 'invalid'
  const rawPrice = parseUnsignedBigInt(row.raw)
  const nonce = parseUnsignedBigInt(row.nonce)
  const intentExpiry =
    typeof row.intentExpiry === 'number' && Number.isSafeInteger(row.intentExpiry) ? row.intentExpiry : null
  if (rawPrice == null || rawPrice <= 0n || nonce == null || intentExpiry == null) return 'invalid'
  try {
    if (centsOf(rawPrice) !== BigInt(priceCents)) return 'invalid'
  } catch {
    return 'invalid'
  }
  const ok = intentSigned({ price: rawPrice, time, nonce, intentExpiry, sig: hexToBytes(row.sig) })
  return ok ? 'valid' : 'invalid'
}

export function isPriceWithinTolerance(
  priceCents: number,
  referenceCents: number,
  maxDeviationBps: number = MAX_SPOT_DEVIATION_BPS,
): boolean {
  if (!(priceCents > 0) || !(referenceCents > 0)) return false
  return Math.abs(priceCents - referenceCents) * 10_000 <= referenceCents * maxDeviationBps
}

function buildOraclePricesUrl(oraclePricesUrl: string, nowSec: number): string {
  if (oraclePricesUrl.includes('?')) return oraclePricesUrl
  const from = Math.max(0, nowSec - ORACLE_HISTORY_LOOKBACK_S)
  const to = nowSec + 60
  return `${oraclePricesUrl}?from=${from}&to=${to}&limit=${ORACLE_HISTORY_LIMIT}`
}

function needsChartHistory(samples: readonly PriceSample[], nowSec: number): boolean {
  if (samples.length < MIN_CHART_SAMPLES) return true
  const first = samples[0]!
  const last = samples[samples.length - 1]!
  return nowSec - last.time > MAX_CHART_GAP_S || last.time - first.time < MIN_CHART_SPAN_S
}

export async function fetchOraclePriceSamples(
  oraclePricesUrl: string,
  signal?: AbortSignal,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<PriceSample[]> {
  const res = await fetch(buildOraclePricesUrl(oraclePricesUrl, nowSec), { signal, cache: 'no-store' })
  if (!res.ok) throw new Error(`Oracle prices returned ${res.status}`)
  const body = (await res.json()) as { samples?: RawOracleSample[] }
  if (!body || !Array.isArray(body.samples)) throw new Error('Invalid oracle prices payload')
  const maxAllowedTime = nowSec + MAX_FUTURE_SKEW_S
  const out: PriceSample[] = []
  for (const row of body.samples) {
    if (!row || typeof row !== 'object') continue
    const price = typeof row.price === 'string' ? Number(row.price) : Number(row.price)
    const time = typeof row.time === 'number' ? row.time : Number(row.time)
    if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(time) || time <= 0) continue
    const sampleTime = Math.floor(time)
    if (sampleTime > maxAllowedTime) continue
    const priceCents = Math.round(price)
    const sigCheck = verifySampleDiaSignature(row, priceCents, sampleTime)
    if (sigCheck === 'invalid') continue
    out.push({ priceCents, time: sampleTime, verified: sigCheck === 'valid' })
  }
  out.sort((a, b) => a.time - b.time)
  return out
}

export async function fetchDeribitSpotCents(signal?: AbortSignal): Promise<number | null> {
  try {
    const res = await fetch(DERIBIT_INDEX_URL, { signal })
    if (!res.ok) return null
    const body = (await res.json()) as { result?: { index_price?: unknown } }
    const usd = Number(body.result?.index_price)
    if (!Number.isFinite(usd) || usd <= 0) return null
    return Math.round(usd * 100)
  } catch {
    return null
  }
}

export async function fetchDeribitIndexChartSamples(
  signal?: AbortSignal,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<PriceSample[]> {
  try {
    const res = await fetch(DERIBIT_INDEX_CHART_URL, { signal })
    if (!res.ok) return []
    const body = (await res.json()) as { result?: unknown } | null
    if (!body || !Array.isArray(body.result)) return []
    const cutoff = nowSec - 3_600
    const maxAllowedTime = nowSec + MAX_FUTURE_SKEW_S
    const out: PriceSample[] = []
    for (const row of body.result) {
      if (!Array.isArray(row) || row.length < 2) continue
      const tsMs = Number(row[0])
      const usd = Number(row[1])
      if (!Number.isFinite(tsMs) || tsMs <= 0 || !Number.isFinite(usd) || usd <= 0) continue
      const time = Math.floor(tsMs / 1000)
      if (time < cutoff || time > maxAllowedTime) continue
      out.push({ priceCents: Math.round(usd * 100), time })
    }
    out.sort((a, b) => a.time - b.time)
    return out
  } catch {
    return []
  }
}

export async function fetchPredictMarket(
  oraclePricesUrl: string,
  prevSamples: PriceSample[] = [],
  signal?: AbortSignal,
): Promise<PredictMarketSnapshot | null> {
  const nowSec = Math.floor(Date.now() / 1000)
  const volPromise = fetchBtcVol(signal)
  const deribitPromise = fetchDeribitSpotCents(signal)
  try {
    const [samples, deribitSpot] = await Promise.all([
      fetchOraclePriceSamples(oraclePricesUrl, signal, nowSec),
      deribitPromise,
    ])
    if (samples.length > 0) {
      // Evaluate freshness strictly against the oracle response before merging prevSamples
      // so stale DIA ticks cannot masquerade as fresh behind earlier Deribit points.
      const oracleLatest = samples[samples.length - 1]!
      const fresh = nowSec - oracleLatest.time <= MAX_SAMPLE_AGE_S
      if (fresh) {
        // Cross-check the desk-hosted price feed against independent Deribit spot.
        // If they diverge beyond tolerance, refuse to quote on the skewed line.
        if (deribitSpot != null && !isPriceWithinTolerance(oracleLatest.priceCents, deribitSpot)) {
          return null
        }
        const prior = prevSamples.filter((s) => s.time <= oracleLatest.time)
        const merged = mergeSamples(prior, samples, nowSec)
        const oldestOracleTime = samples[0]!.time
        const hasPrevGap = prior.length > 0 && oldestOracleTime - prior[prior.length - 1]!.time > MAX_CHART_GAP_S
        let finalSamples = merged
        if (needsChartHistory(samples, nowSec) && (needsChartHistory(merged, nowSec) || hasPrevGap)) {
          const chartSamples = await fetchDeribitIndexChartSamples(signal, nowSec)
          const older = chartSamples.filter((s) => s.time < oldestOracleTime)
          if (older.length > 0) {
            finalSamples = mergeSamples(older, merged, nowSec)
          }
        }
        return {
          priceCents: oracleLatest.priceCents,
          samples: finalSamples,
          vol: await volPromise,
          source: 'dia',
          referenceSpotCents: deribitSpot ?? undefined,
          updatedAt: oracleLatest.time * 1000,
        }
      }
    }
  } catch {
    // Fall back to Deribit spot index when oracle proxy is unavailable.
  }

  const spot = await deribitPromise
  const shouldFetchChart = spot == null || needsChartHistory(prevSamples, nowSec)
  const chartSamples = shouldFetchChart ? await fetchDeribitIndexChartSamples(signal, nowSec) : []
  let resolvedSpot = spot
  let resolvedTime = nowSec
  if (resolvedSpot == null) {
    const latestChart = chartSamples[chartSamples.length - 1]
    if (!latestChart || nowSec - latestChart.time > MAX_SAMPLE_AGE_S) return null
    resolvedSpot = latestChart.priceCents
    resolvedTime = latestChart.time
  }
  const latestPoints = spot != null ? [...prevSamples, { priceCents: spot, time: nowSec }] : prevSamples
  const merged = mergeSamples(chartSamples, latestPoints, nowSec)
  return {
    priceCents: resolvedSpot,
    samples: merged,
    vol: await volPromise,
    source: 'deribit',
    referenceSpotCents: resolvedSpot,
    updatedAt: resolvedTime * 1000,
  }
}

function mergeSamples(prev: PriceSample[], next: PriceSample[], nowSec = Math.floor(Date.now() / 1000)): PriceSample[] {
  const byTime = new Map<number, PriceSample>()
  for (const s of prev) byTime.set(s.time, s)
  for (const s of next) byTime.set(s.time, s)
  const cutoff = nowSec - 3_600
  const maxTime = nowSec + MAX_FUTURE_SKEW_S
  return [...byTime.entries()]
    .filter(([time]) => time >= cutoff && time <= maxTime)
    .sort((a, b) => a[0] - b[0])
    .slice(-MAX_STORED_SAMPLES)
    .map(([, sample]) => sample)
}

/** Opening line for a 5-minute window: first DIA sample at/after window open, or latest spot fallback. */
export function resolveWindowLineCents(
  samples: readonly PriceSample[],
  expiry: number,
  fallbackPriceCents: number | null,
): { lineCents: number | null; official: boolean } {
  const open = windowOpen(expiry)
  const sample = openingSample(samples, open)
  if (sample) return { lineCents: sample.priceCents, official: true }
  return { lineCents: fallbackPriceCents, official: false }
}
