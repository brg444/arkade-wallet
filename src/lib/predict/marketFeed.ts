import { centsOf, intentSigned } from './contracts'
import { hexToBytes } from './hex'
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
const DERIBIT_VOL_URL = 'https://www.deribit.com/api/v2/public/get_historical_volatility?currency=BTC'
const DEFAULT_VOL = 0.55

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

export async function fetchOraclePriceSamples(
  oraclePricesUrl: string,
  signal?: AbortSignal,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<PriceSample[]> {
  const res = await fetch(oraclePricesUrl, { signal, cache: 'no-store' })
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
      const merged = mergeSamples(prevSamples, samples, nowSec)
      const latest = merged[merged.length - 1]
      const fresh = latest !== undefined && nowSec - latest.time <= MAX_SAMPLE_AGE_S
      if (fresh && latest) {
        // Cross-check the desk-hosted price feed against independent Deribit spot.
        // If they diverge beyond tolerance, refuse to quote on the skewed line.
        if (deribitSpot != null && !isPriceWithinTolerance(latest.priceCents, deribitSpot)) {
          return null
        }
        return {
          priceCents: latest.priceCents,
          samples: merged,
          vol: await volPromise,
          source: 'dia',
          referenceSpotCents: deribitSpot ?? undefined,
          updatedAt: latest.time * 1000,
        }
      }
    }
  } catch {
    // Fall back to Deribit spot index when oracle proxy is unavailable.
  }

  const spot = await deribitPromise
  if (spot == null) return null
  const merged = mergeSamples(prevSamples, [{ priceCents: spot, time: nowSec }], nowSec)
  return {
    priceCents: spot,
    samples: merged,
    vol: await volPromise,
    source: 'deribit',
    referenceSpotCents: spot,
    updatedAt: nowSec * 1000,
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
    .slice(-180)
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
