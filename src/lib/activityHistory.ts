import type { Activity } from '@arkade-os/sdk'
import { isRfqSwapTerminal } from '@arkade-os/swap'
import { lnurlActivity } from '@arkade-os/lnurl-client/arkade'
import { ASSET_SWAP_ACTIVITY_KIND, CORRIDOR_LABEL, type LnSendView } from './swapRecords'
import { consoleError } from './logs'
import type { TransactionActivityMetadata } from './storage'
import { buildAssetSwapActivityTx } from './swapDisplay'
import type { ExitRecord } from './exitHistory'
import type { WalletAssetSwap } from './swapRepository'
import { arkTransactionToTx, sortLocalTxs, txidOfArkTransaction } from './transactionHistory'
import { Currencies, type AdvanceTxActivity, type PredictTxActivity, type SovereignTxActivity, type Tx } from './types'
import type { NclPositionRecord } from './borrow/types'
import { USDC_DECIMALS } from './usdc/config'
import { swapPhase, type UsdcSwapRecord } from './usdc/swaps'
import type { PredictPosition } from './predict/storage'
import { SOVEREIGN_STATUS_RANK, type WalletSovereignPosition } from './sovereign/storage'

export interface ActivityHistoryOptions {
  /** Live records — the resolver only correlated txids to swap ids. */
  swaps: WalletAssetSwap[]
  /** Satora BTC <-> USDC swap records, so their Arkade legs render as swaps rather than plain sends/receives. */
  usdcSwaps?: UsdcSwapRecord[]
  /** Persisted live Predict positions for this wallet and network, so stakes/payouts/refunds render as predictions. */
  predictPositions?: PredictPosition[]
  /** Persisted Sovereign Options positions for this wallet and network, matched by exact txids before Predict heuristics. */
  sovereignPositions?: WalletSovereignPosition[]
  /** Persisted Borrow dollars (NCL) positions, matched by exact txids (and linked USD swap by id) before every other contract. */
  borrowPositions?: NclPositionRecord[]
  /** The Lightning sends, as stored. `RfqSwapManager` owns their state; this
   * is the read side of it, and the only source of a row's outcome detail and
   * of the receipt's second txid — and, for a send Arkade's history does not
   * report at all, the only source of the row itself. See
   * `ungroupedLnSendTx`. */
  lnSends?: LnSendView[]
  /** The unilaterally exited coins, already dated by `resolveExits`. Passed as
   * records rather than read back out of `metadata`: an unconfirmed exit is
   * deliberately never persisted, so the store cannot answer for it. See
   * `exitTx`. */
  exits?: ExitRecord[]
  /** Snapshot taken alongside the activity fetch. Never read in here: this
   * runs in a `useMemo`, so a `localStorage` read would be an undeclared dep. */
  metadata: Record<string, TransactionActivityMetadata>
  network?: string
  /** Deliberately a closure over the metadata cache ref rather than a memo dep:
   * rows do not re-derive on late-arriving metadata, matching the pre-activity
   * behaviour. `reloadWallet` prefetches into the cache before it sets history,
   * so the recompute that new history triggers already sees fresh entries. */
  assetDisplay?: (assetId: string) => { ticker?: string; decimals?: number } | undefined
}

const graftMetadata = (tx: Tx, metadata?: TransactionActivityMetadata): Tx =>
  metadata
    ? {
        ...tx,
        assetAction: metadata.assetAction ?? tx.assetAction,
        destination: metadata.destination ?? tx.destination,
        lnSend: metadata.lnSend ?? tx.lnSend,
        networkFee: metadata.networkFee ?? tx.networkFee,
      }
    : tx

const swapIdOf = (activity: Activity): string | undefined =>
  activity.intent?.kind === ASSET_SWAP_ACTIVITY_KIND
    ? (activity.intent.metadata?.swapId as string | undefined)
    : undefined

/** Every swap group carries the same `swap` kind, so the corridor is what
 * tells them apart — and it is `swapKind`, never the group id, since both
 * namespaces are `swap:`. Set by `swapRecordResolver` for the client's own
 * records and by the package's resolver for the v1 rows. */
const rfqSwapKindOf = (activity: Activity): string | undefined =>
  activity.intent?.metadata?.swapKind as string | undefined

/** Which swap a group belongs to, by the resolver's own metadata. The group id
 * says the same thing, but only by string surgery on a namespace the package
 * owns. */
const rfqIdOf = (activity: Activity): string | undefined => activity.intent?.metadata?.rfqId as string | undefined

/** The lightning address and the rail, as either lnurl-client resolver recorded them. */
const lnurlIntentOf = (activity: Activity): Tx['lnurl'] => {
  const lnurl = lnurlActivity(activity)
  return lnurl && { address: lnurl.address, rail: lnurl.rail }
}

/** The record's own facts, which no transaction in history carries. */
const corridorFacts = (record: LnSendView | undefined) => ({
  corridor: record?.corridor,
  takeAmount: record?.takeAmount,
  feeAmount: record?.feeAmount,
  solver: record?.solver,
  claimTxid: record?.claimTxid,
  htlcAddress: record?.htlcAddress,
  refundLocktime: record?.refundLocktime,
})

/** One row for a corridor send — Lightning or on-chain.
 *
 *  **The record says which tx funded the swap; the group cannot.** History nets
 *  the funding row to zero and drops it — it pays a covenant this wallet
 *  registered — so the member that survives is the LOCKUP BEING SPENT. Keying
 *  the metadata or the record off it looked both up where nothing was written. */
const corridorSendTx = (
  activity: Activity,
  metadata: Record<string, TransactionActivityMetadata>,
  lnSendsByRfqId: Map<string, LnSendView>,
): Tx | undefined => {
  const leg = activity.txs.find((tx) => tx.type === 'SENT')
  if (!leg) return undefined
  const rfqId = rfqIdOf(activity)
  const record = rfqId ? lnSendsByRfqId.get(rfqId) : undefined
  const fundingTxid = record?.fundingTxid ?? txidOfArkTransaction(leg)
  const base = arkTransactionToTx(leg, metadata[fundingTxid])
  return {
    ...base,
    amount: Math.abs(activity.amount),
    // Signed by the net, not by the funding leg: a refund larger than the
    // funding is not a thing this corridor can produce, but reading the
    // direction off the number is what keeps the row honest if it ever were.
    type: activity.amount > 0 ? 'received' : 'sent',
    lnSwap: {
      label: activity.intent?.label,
      outcome: activity.intent?.outcome,
      fundingTxid,
      // The receipt's second row, carried on the row rather than looked up when
      // the receipt opens: the store was already read to build this history,
      // and re-asking the indexer for a permanent answer is the lookup this
      // refactor exists to remove.
      spendTxid: record?.spendTxid,
      ...corridorFacts(record),
    },
    historyKey: activity.id,
  }
}

/**
 * One row for a Lightning receive: the claim that paid us.
 *
 * The mirror of the send, minus the funding leg — on this corridor the SOLVER
 * funds the lockup, so the only transaction of ours is the claim. That has a
 * consequence worth stating: a receive that ended `refunded` has no transaction
 * in this wallet's history at all, so it produces no group and therefore no
 * row. The `lost` copy below is reachable only for a receive that got some of
 * its money — a piecemeal funding we partly claimed — not for one that never
 * arrived. Surfacing those is an activity-model question, not a row-builder
 * one.
 *
 * No `fundingTxid` is set, deliberately: `useCorridorSendReceipt` keys the send
 * receipt off exactly that field and returns undefined without it, which is
 * what keeps a receive row from opening a receipt built for the other leg.
 */
const lightningReceiveTx = (
  activity: Activity,
  metadata: Record<string, TransactionActivityMetadata>,
): Tx | undefined => {
  const claim = activity.txs.find((tx) => tx.type === 'RECEIVED')
  if (!claim) return undefined
  const claimTxid = txidOfArkTransaction(claim)
  return {
    ...arkTransactionToTx(claim, metadata[claimTxid]),
    amount: Math.abs(activity.amount),
    type: activity.amount < 0 ? 'sent' : 'received',
    lnSwap: { label: activity.intent?.label, outcome: activity.intent?.outcome },
    historyKey: activity.id,
  }
}

/**
 * One row for a Lightning send Arkade's own history does not report.
 *
 * **Why any send is missing at all.** Funding the lockup is an ordinary Arkade
 * transaction, but the covenant it pays is a contract THIS wallet registered
 * (`registerLockupContract`), so `buildTransactionHistory` sees the lockup
 * output among the wallet's own outputs and counts it as change. Funding minus
 * change is then zero on a corridor with no fee, and a zero-amount movement is
 * not emitted — so the transaction that committed the money produces no row,
 * and nothing appears until a SECOND transaction spends the lockup. That second
 * transaction is the solver's claim, which lands only once the invoice is
 * actually paid — a wait the payer does not control and that can outlast the
 * app being open. The payment was in flight the whole time with nothing on
 * screen to say so.
 *
 * So the record answers for it. It holds what history has lost — the amount,
 * the funding txid, the time, the state — and it is written before the refresh
 * that rebuilds this list, so the row is there on the first render after
 * signing.
 *
 * Emitted only for a send no group covers. Once the lockup is spent the group
 * exists and `lightningSendTx` builds the real row from the transactions
 * themselves, under this same key, so the row is replaced rather than doubled.
 * Terminal sends are kept for the same reason they are worth showing at all: a
 * refund returns the money through a transaction that nets to zero the same
 * way, so dropping them here would make a payment vanish from the list at the
 * moment it came back.
 */
const ungroupedLnSendTx = (send: LnSendView, metadata: Record<string, TransactionActivityMetadata>): Tx =>
  graftMetadata(
    {
      amount: send.amount,
      boardingTxid: '',
      createdAt: send.createdAt,
      // Offchain: there is no on-chain transaction to open in an explorer.
      explorable: undefined,
      // The wallet's own send convention (see `arkTransactionToTx`): an
      // outgoing Arkade transaction is final as soon as it is signed. What is
      // pending here is the swap, and `outcome` is what says so.
      preconfirmed: false,
      redeemTxid: send.fundingTxid,
      roundTxid: '',
      settled: true,
      type: 'sent',
      lnSwap: {
        // The same copy the package's resolver emits for this corridor, so a
        // row does not rename itself when the group finally arrives.
        label: CORRIDOR_LABEL[send.kind] ?? 'Swap',
        // `RFQ_SWAP_TERMINAL_STATES` and the resolver's outcome tokens are the
        // same three words, which is what lets the state stand in for the
        // token: everything short of an ending reads as pending.
        outcome: isRfqSwapTerminal(send.state) ? send.state : 'pending',
        fundingTxid: send.fundingTxid,
        spendTxid: send.spendTxid,
        ...corridorFacts(send),
      },
      // The group id the resolver would give this swap, so the key survives the
      // handover to the real row.
      historyKey: `swap:${send.rfqId}`,
    },
    metadata[send.fundingTxid],
  )

/**
 * One row for a unilateral exit, which Arkade's history does not report.
 *
 * The sent side of `buildTransactionHistory` is gated on `isSpent`, and the SDK
 * is explicit that an unrolled output never sets it — *"not set to true if the
 * virtual output is unrolled or swept, only when it's spent offchain"*. So an
 * exit leaves the original RECEIVED row standing and adds nothing, and the
 * balance drops with nothing to explain it. Same shape of problem as
 * `ungroupedLnSendTx`, same answer.
 *
 * Both rows stay. The money did arrive and then leave.
 *
 * No metadata graft: the store is keyed by txid, and for an exit that txid is
 * the receive's — grafting would hang the receive's destination and network fee
 * on the exit. `settled` because the exit is done, not because the sweep is:
 * the sats are onchain behind their CSV timelock until the exit tool moves
 * them. `networkFee` is 0 rather than `defaultFee` because a unilateral exit
 * pays no Ark fee — its real cost went to miners across the exit branch, which
 * this wallet never saw and cannot price.
 */
const exitTx = (exit: ExitRecord): Tx => ({
  amount: exit.value,
  boardingTxid: '',
  createdAt: exit.exitedAt,
  explorable: exit.txid,
  historyKey: `exit:${exit.txid}:${exit.vout}`,
  networkFee: 0,
  preconfirmed: false,
  // Onchain once unrolled, which is why the receipt must not treat this row as
  // an offchain tx — see `isOffchainTx` in `screens/Wallet/Transaction`.
  redeemTxid: exit.txid,
  roundTxid: '',
  settled: true,
  type: 'exit',
})

const safeBigInt = (value: string | undefined): bigint => {
  if (!value) return 0n
  try {
    return BigInt(value.split('.')[0] || '0')
  } catch {
    return 0n
  }
}

const txIdsOf = (tx: Tx): string[] =>
  [tx.redeemTxid, tx.roundTxid, tx.boardingTxid].filter(Boolean).map((id) => id.toLowerCase())

const isPlainBtcRow = (tx: Tx): boolean =>
  !tx.assets?.length &&
  !tx.assetSwap &&
  !tx.lnSwap &&
  !tx.lnurl &&
  !tx.predict &&
  !tx.sovereign &&
  !tx.advance &&
  (tx.type === 'sent' || tx.type === 'received')

const buildUsdcSwapActivityTx = (swap: UsdcSwapRecord, primary?: Tx, refund?: Tx): Tx => {
  const phase = swapPhase(swap)
  const toUsdc = swap.direction === 'toUsdc'
  const status: NonNullable<Tx['assetSwap']>['status'] =
    phase === 'complete' ? 'completed' : phase === 'failed' ? 'failed' : phase === 'refunded' ? 'refunded' : 'pending'
  const btcSats = safeBigInt(toUsdc ? swap.sourceAmount : swap.targetAmount)
  const usdcUnits = safeBigInt(toUsdc ? swap.targetAmount : swap.sourceAmount)
  const receivedBtcSats = !toUsdc && primary && primary.amount > 0 ? BigInt(primary.amount) : btcSats
  const primaryTxid = primary?.redeemTxid || primary?.roundTxid || undefined
  const refundTxid = refund?.redeemTxid || refund?.roundTxid || undefined
  const fundingTxid = toUsdc ? swap.arkadeTxid || primaryTxid : undefined
  const fillTxid = toUsdc ? swap.arkadeRefundTxid || refundTxid : swap.arkadeTxid || primaryTxid
  return {
    amount: primary?.amount ?? Number(receivedBtcSats),
    boardingTxid: '',
    createdAt: primary?.createdAt || Math.floor(swap.createdAt / 1000),
    explorable: undefined,
    historyKey: `usdc-swap:${swap.id}`,
    preconfirmed: status === 'pending',
    redeemTxid: fillTxid ?? fundingTxid ?? '',
    roundTxid: '',
    settled: status !== 'pending',
    type: 'swap',
    assetSwap: {
      fromAssetId: toUsdc ? 'btc' : undefined,
      fromTicker: toUsdc ? 'sats' : 'USD',
      fromDecimals: toUsdc ? 0 : USDC_DECIMALS,
      fromAmount: toUsdc ? btcSats : usdcUnits,
      toAssetId: toUsdc ? undefined : 'btc',
      toTicker: toUsdc ? 'USD' : 'sats',
      toDecimals: toUsdc ? USDC_DECIMALS : 0,
      toAmount: toUsdc ? usdcUnits : receivedBtcSats,
      fiatAmount: usdcUnits > 0n ? Number(usdcUnits) / 10 ** USDC_DECIMALS : undefined,
      fiatCurrency: Currencies.USD,
      status,
      fundingTxid,
      fillTxid,
    },
  }
}

interface PlainBtcIndex {
  byTxid: Map<string, number[]>
  sentByAmount: Map<number, number[]>
  receivedByAmount: Map<number, number[]>
  receivedIndices: number[]
}

const pushIndex = <K>(map: Map<K, number[]>, key: K, idx: number) => {
  const list = map.get(key)
  if (list) list.push(idx)
  else map.set(key, [idx])
}

const indexPlainBtcRows = (rows: Tx[]): PlainBtcIndex => {
  const byTxid = new Map<string, number[]>()
  const sentByAmount = new Map<number, number[]>()
  const receivedByAmount = new Map<number, number[]>()
  const receivedIndices: number[] = []
  for (let i = 0; i < rows.length; i++) {
    const tx = rows[i]
    if (!isPlainBtcRow(tx)) continue
    if (tx.type === 'sent') {
      pushIndex(sentByAmount, tx.amount, i)
    } else {
      receivedIndices.push(i)
      pushIndex(receivedByAmount, tx.amount, i)
    }
    for (const id of txIdsOf(tx)) pushIndex(byTxid, id, i)
  }
  return { byTxid, sentByAmount, receivedByAmount, receivedIndices }
}

const findUnclaimedByTxid = (
  index: PlainBtcIndex,
  rows: Tx[],
  claimed: Set<number>,
  txid: string,
  expectedType?: 'sent' | 'received',
): number | undefined => {
  const candidates = index.byTxid.get(txid)
  if (!candidates) return undefined
  for (const idx of candidates) {
    if (claimed.has(idx)) continue
    if (expectedType && rows[idx].type !== expectedType) continue
    return idx
  }
  return undefined
}

const findClosestIndex = (
  rows: Tx[],
  candidates: number[] | undefined,
  claimed: Set<number>,
  predicate: (tx: Tx) => boolean,
  targetTime: number,
  preferExactAmount?: number,
): number | undefined => {
  if (!candidates || candidates.length === 0) return undefined
  let bestIdx: number | undefined
  let bestExact = false
  let bestDiff = Number.POSITIVE_INFINITY
  for (const i of candidates) {
    if (claimed.has(i)) continue
    const tx = rows[i]
    if (!predicate(tx)) continue
    const exact = preferExactAmount !== undefined && tx.amount === preferExactAmount
    const diff = Math.abs(tx.createdAt - targetTime)
    if (bestIdx === undefined || (exact && !bestExact) || (exact === bestExact && diff < bestDiff)) {
      bestIdx = i
      bestExact = exact
      bestDiff = diff
    }
  }
  return bestIdx
}

/** Collapse Satora BTC <-> USDC swap legs into proper `type: 'swap'` rows. */
const applyUsdcSwaps = (rows: Tx[], usdcSwaps: UsdcSwapRecord[]): Tx[] => {
  if (usdcSwaps.length === 0) return rows
  const claimed = new Set<number>()
  const primaryBySwap = new Map<string, number>()
  const refundBySwap = new Map<string, number>()
  const index = indexPlainBtcRows(rows)

  // Pass 1: exact Arkade txid matches.
  for (const swap of usdcSwaps) {
    const primaryId = swap.arkadeTxid?.toLowerCase()
    if (primaryId) {
      const idx = findUnclaimedByTxid(index, rows, claimed, primaryId)
      if (idx !== undefined) {
        claimed.add(idx)
        primaryBySwap.set(swap.id, idx)
      }
    }
    const refundId = swap.arkadeRefundTxid?.toLowerCase()
    if (refundId) {
      const idx = findUnclaimedByTxid(index, rows, claimed, refundId)
      if (idx !== undefined) {
        claimed.add(idx)
        refundBySwap.set(swap.id, idx)
      }
    }
  }

  // Pass 2: conservative fallback for legacy swap records saved before arkadeTxid tracking.
  for (const swap of usdcSwaps) {
    const phase = swapPhase(swap)
    const createdSec = Math.floor(swap.createdAt / 1000)
    const updatedSec = Math.floor(Math.max(swap.createdAt, swap.updatedAt) / 1000)
    if (swap.direction === 'toUsdc') {
      const sourceSats = Number(safeBigInt(swap.sourceAmount))
      if (!primaryBySwap.has(swap.id) && !swap.arkadeTxid && sourceSats > 0) {
        const idx = findClosestIndex(
          rows,
          index.sentByAmount.get(sourceSats),
          claimed,
          (tx) => tx.createdAt >= createdSec - 120 && tx.createdAt <= updatedSec + 600,
          createdSec,
        )
        if (idx !== undefined) {
          claimed.add(idx)
          primaryBySwap.set(swap.id, idx)
        }
      }
      if (phase === 'refunded' && !refundBySwap.has(swap.id) && !swap.arkadeRefundTxid && sourceSats > 0) {
        const idx = findClosestIndex(
          rows,
          index.receivedByAmount.get(sourceSats),
          claimed,
          (tx) => tx.createdAt >= createdSec - 60 && tx.createdAt <= updatedSec + 600,
          updatedSec,
        )
        if (idx !== undefined) {
          claimed.add(idx)
          refundBySwap.set(swap.id, idx)
        }
      }
    } else {
      const targetSats = Number(safeBigInt(swap.targetAmount))
      if (
        !primaryBySwap.has(swap.id) &&
        !swap.arkadeTxid &&
        targetSats > 0 &&
        (phase === 'complete' || swap.status === 'serverfunded')
      ) {
        const maxSats = Math.ceil(targetSats * 1.01)
        const idx = findClosestIndex(
          rows,
          index.receivedIndices,
          claimed,
          (tx) =>
            tx.amount >= targetSats &&
            tx.amount <= maxSats &&
            tx.createdAt >= createdSec - 60 &&
            tx.createdAt <= updatedSec + 600,
          updatedSec,
          targetSats,
        )
        if (idx !== undefined) {
          claimed.add(idx)
          primaryBySwap.set(swap.id, idx)
        }
      }
    }
  }

  const next = rows.filter((_, idx) => !claimed.has(idx))
  for (const swap of usdcSwaps) {
    const primaryIdx = primaryBySwap.get(swap.id)
    const refundIdx = refundBySwap.get(swap.id)
    next.push(
      buildUsdcSwapActivityTx(
        swap,
        primaryIdx !== undefined ? rows[primaryIdx] : undefined,
        refundIdx !== undefined ? rows[refundIdx] : undefined,
      ),
    )
  }
  return next
}

const borrowPayload = (pos: NclPositionRecord, role: AdvanceTxActivity['role']): AdvanceTxActivity => ({
  positionId: pos.id,
  role,
  payoutMode: pos.payoutRail === 'usd' || Boolean(pos.swapId) ? 'usdc' : 'btc',
  expiry: pos.expiry,
})

/**
 * Tag rows that belong to Borrow dollars (NCL V1) positions: the collateral lock, the USD
 * swap or Arkade USD payout (or the Bitcoin payout when paid out as Bitcoin), early repayment,
 * maturity redemption, and cancel refunds. Exact txids and swap ids only, so it runs before
 * Sovereign and Predict and nothing else can claim these rows.
 */
const applyBorrowPositions = (rows: Tx[], positions: NclPositionRecord[]): Tx[] => {
  if (positions.length === 0 || rows.length === 0) return rows
  const out = [...rows]
  const claimed = new Set<number>()
  const index = indexPlainBtcRows(out)
  const swapRow = new Map<string, number>()
  out.forEach((tx, idx) => {
    if (tx.historyKey?.startsWith('usdc-swap:')) swapRow.set(tx.historyKey.slice('usdc-swap:'.length), idx)
  })

  const tag = (idx: number, pos: NclPositionRecord, role: AdvanceTxActivity['role']) => {
    claimed.add(idx)
    out[idx] = { ...out[idx], advance: borrowPayload(pos, role) }
  }
  const byTxid = (txid: string | undefined, direction: 'sent' | 'received') => {
    const id = txid?.trim().toLowerCase()
    if (!id) return undefined
    const plain = findUnclaimedByTxid(index, out, claimed, id, direction)
    if (plain !== undefined) return plain
    for (let i = 0; i < out.length; i++) {
      if (claimed.has(i)) continue
      const tx = out[i]
      if (tx.type !== direction || tx.assetSwap || tx.lnSwap || tx.lnurl || tx.predict || tx.sovereign || tx.advance) {
        continue
      }
      if (txIdsOf(tx).includes(id)) return i
    }
    return undefined
  }

  for (const pos of positions) {
    const lock = byTxid(pos.fundingTxid, 'sent')
    if (lock !== undefined) tag(lock, pos, 'lock')

    const swapIdx = pos.swapId ? swapRow.get(pos.swapId) : undefined
    if (swapIdx !== undefined && !claimed.has(swapIdx)) tag(swapIdx, pos, 'dollars')
    else {
      const fill = byTxid(pos.fillTxid, 'received')
      if (fill !== undefined) tag(fill, pos, pos.payoutRail === 'usd' ? 'dollars' : 'advance')
    }

    const redeemed = pos.status === 'redeemed' ? byTxid(pos.redeemTxid, 'received') : undefined
    if (redeemed !== undefined) tag(redeemed, pos, 'returned')
    const exited = pos.status === 'exited' ? byTxid(pos.exitTxid, 'received') : undefined
    if (exited !== undefined) tag(exited, pos, 'settledEarly')
    const cancelled = byTxid(pos.cancelTxid, 'received')
    if (cancelled !== undefined) tag(cancelled, pos, 'refund')
  }
  return out
}

const sovereignPayload = (pos: WalletSovereignPosition, role: SovereignTxActivity['role']): SovereignTxActivity => ({
  positionId: pos.rfqId,
  role,
  side: pos.side,
  kind: pos.kind,
  strikeCents: pos.strike,
  expiry: pos.expiry,
  status: pos.status,
})

/**
 * Tag Arkade rows belonging to Sovereign Options positions using exact txids only.
 * Runs BEFORE `applyPredictPositions` so Predict's amount-and-time fallback heuristics
 * never steal Sovereign rows.
 */
const applySovereignPositions = (rows: Tx[], positions: WalletSovereignPosition[]): Tx[] => {
  if (positions.length === 0 || rows.length === 0) return rows
  const out = [...rows]
  const claimed = new Set<number>()
  const index = indexPlainBtcRows(out)

  const tag = (idx: number, pos: WalletSovereignPosition, role: SovereignTxActivity['role']) => {
    claimed.add(idx)
    out[idx] = { ...out[idx], sovereign: sovereignPayload(pos, role) }
  }

  for (const pos of positions) {
    // 1. Outgoing funding leg (collateral lock on side 0; protection premium cost on side 1).
    let matchedSend = false
    const fundingId = pos.fundingTxid?.trim().toLowerCase()
    if (fundingId) {
      const idx = findUnclaimedByTxid(index, out, claimed, fundingId, 'sent')
      if (idx !== undefined) {
        tag(idx, pos, pos.side === 0 ? 'lock' : 'cost')
        matchedSend = true
      }
    }
    const walletId = pos.walletTxid?.trim().toLowerCase()
    if (!matchedSend && walletId && walletId !== fundingId) {
      const idx = findUnclaimedByTxid(index, out, claimed, walletId, 'sent')
      if (idx !== undefined) {
        tag(idx, pos, pos.side === 0 ? 'lock' : 'cost')
      }
    }

    // 2. Upfront Earn yield received — strictly gated on side 0 + filled/active rank
    // so side-1 fill change or cancel-refunds are never mislabeled as yield!
    const fillId = pos.fillTxid?.trim().toLowerCase()
    if (fillId && pos.side === 0 && SOVEREIGN_STATUS_RANK[pos.status] >= SOVEREIGN_STATUS_RANK.active) {
      const idx = findUnclaimedByTxid(index, out, claimed, fillId, 'received')
      if (idx !== undefined) {
        tag(idx, pos, 'premium')
      }
    }

    // 3. Intent cancel-refund leg (returned unfilled deposit).
    const refundId = pos.refundTxid?.trim().toLowerCase()
    if (refundId) {
      const idx = findUnclaimedByTxid(index, out, claimed, refundId, 'received')
      if (idx !== undefined) {
        tag(idx, pos, 'refund')
      }
    }

    // 4. Vault settlement / void-refund leg.
    // Earn settlements return collateral (`returned`), never misread as profit (`payout`).
    const settleId = pos.settleTxid?.trim().toLowerCase()
    if (settleId) {
      const idx = findUnclaimedByTxid(index, out, claimed, settleId, 'received')
      if (idx !== undefined) {
        if (pos.status === 'refunded') {
          tag(idx, pos, 'refund')
        } else {
          tag(idx, pos, pos.side === 0 ? 'returned' : 'payout')
        }
      }
    }
  }

  return out
}

const predictPayload = (pos: PredictPosition, role: PredictTxActivity['role']): PredictTxActivity => ({
  positionId: pos.id,
  role,
  kind: pos.kind,
  strikeCents: pos.strikeCents,
  expiry: pos.expiry,
  phase: pos.phase,
})

/** Tag Arkade rows that belong to live Predict stakes, payouts, or refunds,
 *  and hide intermediate stake legs once an outcome row (payout or refund) is present. */
const applyPredictPositions = (rows: Tx[], positions: PredictPosition[]): Tx[] => {
  const live = positions.filter((pos) => pos.mode === 'live')
  if (live.length === 0 || rows.length === 0) return rows

  const out = [...rows]
  const claimed = new Set<number>()
  const stakeIndexByPos = new Map<string, number>()
  const matchedPayout = new Set<string>()
  const matchedRefund = new Set<string>()
  const index = indexPlainBtcRows(out)

  const tag = (idx: number, pos: PredictPosition, role: PredictTxActivity['role']) => {
    claimed.add(idx)
    if (role === 'stake') stakeIndexByPos.set(pos.id, idx)
    else if (role === 'payout') matchedPayout.add(pos.id)
    else if (role === 'refund') matchedRefund.add(pos.id)
    out[idx] = { ...out[idx], predict: predictPayload(pos, role) }
  }

  // Pass 1: exact txid matches.
  for (const pos of live) {
    const fundingId = pos.fundingTxid?.toLowerCase()
    if (fundingId) {
      const idx = findUnclaimedByTxid(index, out, claimed, fundingId, 'sent')
      if (idx !== undefined) tag(idx, pos, 'stake')
    }
    const settleId = pos.settleTxid?.toLowerCase()
    if (settleId) {
      const idx = findUnclaimedByTxid(index, out, claimed, settleId, 'received')
      if (idx !== undefined) tag(idx, pos, 'payout')
    }
    const closeId = pos.phase === 'refunded' ? pos.closeTxid?.toLowerCase() : undefined
    if (closeId) {
      const idx = findUnclaimedByTxid(index, out, claimed, closeId, 'received')
      if (idx !== undefined) tag(idx, pos, 'refund')
    }
  }

  // Pass 2: conservative fallback for Nostr-replayed stakes (missing fundingTxid) and
  // settled payouts that arrived before the Positions screen refreshed settleTxid.
  for (const pos of live) {
    const stakeSats = Number(safeBigInt(pos.stakeSats))
    if (!stakeIndexByPos.has(pos.id) && !pos.fundingTxid && stakeSats > 0) {
      const idx = findClosestIndex(
        out,
        index.sentByAmount.get(stakeSats),
        claimed,
        (tx) => tx.createdAt >= pos.expiry - 4200 && tx.createdAt <= pos.expiry + 60,
        pos.createdAt || pos.expiry - 300,
      )
      if (idx !== undefined) tag(idx, pos, 'stake')
    }

    const wonAmount = safeBigInt(
      pos.userPayoutSats && safeBigInt(pos.userPayoutSats) > 0n ? pos.userPayoutSats : pos.payoutSats,
    )
    const canExpectPayout =
      pos.phase === 'funded' ||
      pos.phase === 'filled' ||
      (pos.phase === 'settled' && safeBigInt(pos.userPayoutSats ?? pos.payoutSats) > 0n)
    if (!matchedPayout.has(pos.id) && canExpectPayout && wonAmount > 0n) {
      const expectedSats = Number(wonAmount)
      const idx = findClosestIndex(
        out,
        index.receivedByAmount.get(expectedSats),
        claimed,
        (tx) => tx.createdAt >= pos.expiry - 60 && tx.createdAt <= pos.expiry + 86_400,
        pos.expiry + 60,
      )
      if (idx !== undefined) tag(idx, pos, 'payout')
    }

    if (
      !matchedRefund.has(pos.id) &&
      !matchedPayout.has(pos.id) &&
      (pos.phase === 'refunded' || pos.phase === 'expired') &&
      !pos.closeTxid &&
      stakeSats > 0
    ) {
      const refundFloor = pos.phase === 'refunded' ? pos.createdAt - 60 : (pos.deadline || pos.createdAt) - 60
      const idx = findClosestIndex(
        out,
        index.receivedByAmount.get(stakeSats),
        claimed,
        (tx) => tx.createdAt >= refundFloor && tx.createdAt <= pos.expiry + 90_000,
        pos.expiry,
      )
      if (idx !== undefined) tag(idx, pos, 'refund')
    }
  }

  const superseded = new Set<number>()
  for (const pos of live) {
    const stakeIdx = stakeIndexByPos.get(pos.id)
    if (stakeIdx === undefined) continue
    if (matchedPayout.has(pos.id) || matchedRefund.has(pos.id)) {
      superseded.add(stakeIdx)
    } else if (pos.phase === 'settled' && pos.userPayoutSats !== undefined && safeBigInt(pos.userPayoutSats) === 0n) {
      out[stakeIdx] = { ...out[stakeIdx], predict: predictPayload(pos, 'lost') }
    }
  }

  return superseded.size > 0 ? out.filter((_, idx) => !superseded.has(idx)) : out
}

/** `Activity[]` -> the `Tx[]` the UI already reads. Pure and synchronous.
 *
 * Only groups we know how to collapse become a single row; everything else
 * emits one row per member, so a built-in grouping deposits or exits cannot
 * change the row count. */
export const activitiesToTxs = (activities: Activity[], options: ActivityHistoryOptions): Tx[] => {
  const {
    swaps,
    usdcSwaps = [],
    predictPositions = [],
    sovereignPositions = [],
    borrowPositions = [],
    metadata,
    network,
    assetDisplay,
    lnSends = [],
    exits = [],
  } = options
  const rows: Tx[] = []
  const lnSendsByRfqId = new Map<string, LnSendView>()
  for (const send of lnSends) {
    if (!lnSendsByRfqId.has(send.rfqId)) lnSendsByRfqId.set(send.rfqId, send)
  }
  const swapsById = new Map<string, WalletAssetSwap>()
  for (const record of swaps) {
    if (!swapsById.has(record.id)) swapsById.set(record.id, record)
  }
  const groupsOf = new Map<string, number>()
  for (const tx of activities.flatMap((activity) => activity.txs)) {
    const txid = txidOfArkTransaction(tx)
    groupsOf.set(txid, (groupsOf.get(txid) ?? 0) + 1)
  }
  for (const activity of activities) {
    // The SDK emits a tx under every group claiming it; a swap's row already stands for its LNURL send.
    if (
      lnurlActivity(activity)?.direction === 'sent' &&
      activity.txs.length > 0 &&
      activity.txs.every((tx) => (groupsOf.get(txidOfArkTransaction(tx)) ?? 0) > 1)
    ) {
      continue
    }
    const swapKind = rfqSwapKindOf(activity)
    if (swapKind === 'lightning_send' || swapKind === 'onchain_send') {
      const row = corridorSendTx(activity, metadata, lnSendsByRfqId)
      if (row) {
        rows.push(row)
        continue
      }
      // No sent member means the record named a txid this history does not
      // have. Fall through rather than drop the group: whatever IS here is
      // still the user's money moving.
    }
    if (swapKind === 'lightning_receive') {
      const row = lightningReceiveTx(activity, metadata)
      if (row) {
        rows.push(row)
        continue
      }
    }
    const swapId = swapIdOf(activity)
    const swap = swapId ? swapsById.get(swapId) : undefined
    if (swap) {
      const members = activity.txs.map((tx) => arkTransactionToTx(tx))
      // a grouped row takes its metadata from the tx the group is anchored on
      const funding = activity.txs.find((tx) => txidOfArkTransaction(tx) === swap.fundingTxid)
      rows.push({
        ...graftMetadata(
          buildAssetSwapActivityTx(swap, members, { network, assetDisplay }),
          funding && metadata[txidOfArkTransaction(funding)],
        ),
        historyKey: activity.id,
      })
      continue
    }
    // members of one activity share `activity.id`, so the member txid is what
    // keeps the row key unique; members can also share a txid (two receives in
    // one transaction), so repeats get an occurrence suffix
    const lnurl = lnurlIntentOf(activity)
    const seenKeys = new Map<string, number>()
    for (const tx of activity.txs) {
      const txid = txidOfArkTransaction(tx)
      const base = `${activity.id}:${txid}`
      const n = seenKeys.get(base) ?? 0
      seenKeys.set(base, n + 1)
      rows.push({
        ...arkTransactionToTx(tx, metadata[txid]),
        ...(lnurl ? { lnurl } : {}),
        historyKey: n === 0 ? base : `${base}:${n}`,
      })
    }
  }
  // The sends history cannot see, from the store that can — see
  // `ungroupedLnSendTx`. Keyed on the rfq id rather than the funding txid: that
  // is what the group carries, and a send whose funding tx IS in history is
  // grouped by it.
  const grouped = new Set(activities.flatMap((activity) => rfqIdOf(activity) ?? []))
  for (const send of lnSends) {
    if (!grouped.has(send.rfqId)) rows.push(ungroupedLnSendTx(send, metadata))
  }
  // Exits last, for the same reason: history reports none of them either.
  for (const exit of exits) rows.push(exitTx(exit))
  const withUsdcSwaps = applyUsdcSwaps(rows, usdcSwaps)
  const withBorrow = applyBorrowPositions(withUsdcSwaps, borrowPositions)
  const withSovereign = applySovereignPositions(withBorrow, sovereignPositions)
  const enriched = applyPredictPositions(withSovereign, predictPositions)
  return sortLocalTxs(enriched)
}

interface ActivityHistorySource {
  getActivityHistory(): Promise<Activity[]>
}

export const getActivities = async (wallet: ActivityHistorySource): Promise<Activity[]> => {
  try {
    return await wallet.getActivityHistory()
  } catch (err) {
    consoleError(err, 'error getting activity history')
    return []
  }
}
