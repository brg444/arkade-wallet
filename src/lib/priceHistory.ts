import type { PricePoint } from './balanceHistory'

/** The spans Deribit's index chart serves; each balance chart range reads the smallest that covers it. */
export type PriceSpan = '1m' | '1y' | 'all'

const URL_BASE = 'https://www.deribit.com/api/v2/public/get_index_chart_data?index_name=btc_usd&range='
const FRESH_MS = 5 * 60_000

const cache = new Map<PriceSpan, { at: number; points: PricePoint[] }>()

/** Forgets what was fetched; tests start from an empty cache. */
export function clearPriceHistory(): void {
  cache.clear()
}

const isPoint = (value: unknown): value is PricePoint =>
  Array.isArray(value) && value.length >= 2 && Number.isFinite(value[0]) && Number.isFinite(value[1]) && value[1] > 0

/** Bitcoin's dollar price over a span, oldest first, from Deribit's BTC/USD index. Cached for five minutes. */
export async function fetchBtcUsdHistory(span: PriceSpan, signal?: AbortSignal): Promise<PricePoint[]> {
  const hit = cache.get(span)
  if (hit && Date.now() - hit.at < FRESH_MS) return hit.points
  const res = await fetch(URL_BASE + span, { signal })
  if (!res.ok) throw new Error(`Price history unavailable (${res.status})`)
  const body: unknown = await res.json()
  const result = (body as { result?: unknown })?.result
  const points = (Array.isArray(result) ? result : [])
    .filter(isPoint)
    .map(([at, usd]) => [Number(at), Number(usd)] as PricePoint)
    .sort((a, b) => a[0] - b[0])
  cache.set(span, { at: Date.now(), points })
  return points
}
