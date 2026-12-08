import type { Tx } from './types'

/** A Bitcoin price at a moment: ms since epoch and dollars per Bitcoin. */
export type PricePoint = [atMs: number, usdPerBtc: number]

export interface BalancePoint {
  /** ms since epoch */
  at: number
  /** what the Bitcoin account held then */
  sats: number
  /** that holding valued at the price then, in dollars */
  usd: number
}

/** Lightning and corridor outcomes after which the sats are back where they started, or never came. */
const NO_NET_SEND = new Set(['refunded'])
const NO_NET_RECEIVE = new Set(['pending', 'failed', 'lost', 'refunded'])

/**
 * The change one history row made to the Bitcoin balance, in sats.
 *
 * A swap's Bitcoin leg is the side whose asset id is `btc` (the ticker reads
 * `sats`). Sats a swap sends leave the balance as soon as it is pending and stay
 * gone once it completes; a swap that failed, was cancelled or refunded
 * returned them. Sats a swap receives count only once it completes.
 */
export function satsDelta(tx: Tx): number {
  if (tx.type === 'swap') {
    const swap = tx.assetSwap
    if (!swap) return 0
    if (swap.fromAssetId === 'btc')
      return swap.status === 'completed' || swap.status === 'pending' ? -Number(swap.fromAmount ?? 0) : 0
    if (swap.toAssetId === 'btc') return swap.status === 'completed' ? Number(swap.toAmount ?? 0) : 0
    return 0
  }
  if (tx.assets?.length && !tx.amount) return 0
  const outcome = tx.lnSwap?.outcome
  if (tx.type === 'received') return outcome && NO_NET_RECEIVE.has(outcome) ? 0 : tx.amount
  // an exit leaves the Arkade balance like a send does
  if (tx.type === 'sent' || tx.type === 'exit') return outcome && NO_NET_SEND.has(outcome) ? 0 : -tx.amount
  return 0
}

/** Where a row stands, in the words an export uses. */
export function activityStatus(tx: Tx): string {
  const swap = tx.assetSwap?.status
  if (swap) return swap === 'completed' ? 'Settled' : swap[0].toUpperCase() + swap.slice(1)
  const outcome = tx.lnSwap?.outcome
  if (outcome === 'pending' || outcome === 'refunded' || outcome === 'failed' || outcome === 'lost')
    return outcome[0].toUpperCase() + outcome.slice(1)
  return tx.settled ? 'Settled' : 'Pending'
}

/**
 * The Bitcoin account's value at each price point: walking back from today's
 * balance, every row after a point is undone before that point is priced.
 * Rows are taken in any order; a point before the first row holds nothing.
 */
export function balanceHistory(txs: Tx[], currentSats: number, prices: PricePoint[]): BalancePoint[] {
  if (!prices.length) return []
  const rows = txs
    .map((tx) => ({ at: tx.createdAt * 1000, delta: satsDelta(tx) }))
    .filter((row) => row.delta !== 0 && Number.isFinite(row.at))
    .sort((a, b) => b.at - a.at)
  const points = [...prices].filter(([at, usd]) => Number.isFinite(at) && usd > 0).sort((a, b) => b[0] - a[0])
  const out: BalancePoint[] = []
  let sats = currentSats
  let next = 0
  for (const [at, usd] of points) {
    while (next < rows.length && rows[next].at > at) {
      sats -= rows[next].delta
      next += 1
    }
    const held = Math.max(0, sats)
    out.push({ at, sats: held, usd: (held / 1e8) * usd })
  }
  return out.reverse()
}
