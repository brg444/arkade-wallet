/**
 * The wallet's own record of the Satora swaps it started between Arkade and
 * USDC. Satora keeps the swap secrets in its IndexedDB store; this is the small
 * typed index the screens and the resume loop read, kept in localStorage so a
 * wallet reset wipes it with everything else.
 */
export const USDC_SWAPS_STORAGE_KEY = 'usdcSwaps'

/** Satora's own IndexedDB database (swap secrets, key index), dropped on wallet reset. */
export const SATORA_DATABASE_NAME = 'lendaswap-v3'

/** `toUsdc`: Bitcoin on Arkade in, USDC out. `toArkade`: the reverse. */
export type UsdcSwapDirection = 'toUsdc' | 'toArkade'

export type UsdcSwapPhase = 'pending' | 'complete' | 'refunded' | 'failed'

/**
 * `needed`: a USD → Bitcoin swap was refunded as Satora's lock token, which
 * still has to be swapped on to Arkade. `done`: it was. `unavailable`: the
 * refund could not be continued and stays in the account as that token.
 */
export type UsdcSwapContinuation = 'needed' | 'done' | 'unavailable'

/**
 * Creation-time Arbitrum HTLC parameters verified before funding a BTC → USD
 * swap. Stored here immutably so later status polls cannot overwrite them
 * before the wallet discloses its preimage on claim.
 */
export interface ToUsdcEvmTerms {
  chainId: number
  htlcAddress: string
  coordinatorAddress: string
  htlcVersion: number
  lockToken: string
  expectedLockAmount: string
  serverEvmAddress: string
  claimEvmAddress: string
  destination: string
  refundLocktime: number
  hashLock: string
}

export interface UsdcSwapRecord {
  id: string
  direction: UsdcSwapDirection
  createdAt: number
  updatedAt: number
  /** Sats for `toUsdc`, USDC base units for `toArkade`, as decimal strings. */
  sourceAmount: string
  targetAmount: string
  /** Optional explicit minimum USDC output (6-decimal base units) enforced on Arbitrum claim (overrides default -2% floor when higher). */
  minTargetAmount?: string
  /** Satora's raw status. */
  status: string
  /** Arkade address that receives Bitcoin, or refunds for `toUsdc`. */
  arkAddress: string
  /** Set once this wallet knows it has locked its side of the swap. Never
   * goes back to false: see {@link mergeUsdcSwap}. */
  funded: boolean
  /** Set just before the funding call goes out. Funding can land without this
   * wallet ever hearing back (a timeout, a closed tab), so a swap that only
   * got this far is still refunded when it can no longer complete. */
  fundingAttempted?: boolean
  /** Refunds tried on a swap that is only known to have attempted funding,
   * and when the last one went out: they are spaced, see
   * {@link BLIND_REFUND_BACKOFF_MS}. */
  refundAttempts?: number
  refundAttemptAt?: number
  continuation?: UsdcSwapContinuation
  /** When the refund was first seen landed with a continuation still needed,
   * to bound how long it is retried. */
  continuationSince?: number
  /** The swap a refund was continued into. */
  continuedTo?: string
  /** Satora's EVM contracts for this swap (lowercase), so the USDC legs of a
   * swap are not listed a second time as plain transfers. */
  counterparties?: string[]
  /** Arkade txid for this swap's Bitcoin leg: funding (`toUsdc`) or claim (`toArkade`). */
  arkadeTxid?: string
  /** Arkade txid returning funds on a refunded `toUsdc` swap. */
  arkadeRefundTxid?: string
  /** Indexed before Satora's terms for it were read (a refund continued
   * right before a failure): its amounts are placeholders until then. */
  provisional?: boolean
  /** Verified creation-time Arbitrum HTLC terms for a `toUsdc` swap. */
  evmTerms?: ToUsdcEvmTerms
  error?: string
}

const COMPLETE = new Set(['clientredeemed', 'serverredeemed'])
const REFUNDED = new Set([
  'clientrefunded',
  'clientrefundedserverfunded',
  'clientrefundedserverrefunded',
  'clientredeemedandclientrefunded',
])
/** States where this wallet's funds are locked and the swap will not complete. */
const NEEDS_REFUND = new Set([
  'expired',
  'clientinvalidfunded',
  'clientfundedtoolate',
  'serverwontfund',
  'clientfundedserverrefunded',
])
/** Statuses Satora reports before it has seen this wallet's funding. */
const UNFUNDED = new Set(['pending', 'expired'])

/**
 * How long to wait before each refund try on a swap that may never have been
 * funded. Spread over more than a day, so a refund that cannot go through yet
 * (a timelock still running, a server briefly down) is not given up on within
 * a minute of polling.
 */
export const BLIND_REFUND_BACKOFF_MS = [0, 60_000, 10 * 60_000, 60 * 60_000, 6 * 60 * 60_000, 24 * 60 * 60_000]
export const MAX_BLIND_REFUND_ATTEMPTS = BLIND_REFUND_BACKOFF_MS.length
/** How long a refunded swap keeps trying to continue on to Arkade. */
export const CONTINUATION_WINDOW_MS = 24 * 60 * 60 * 1000

type PhaseFields = Pick<UsdcSwapRecord, 'status' | 'funded'> &
  Partial<Pick<UsdcSwapRecord, 'fundingAttempted' | 'refundAttempts' | 'continuation'>>

export const isRefundedStatus = (status: string): boolean => REFUNDED.has(status)
export const isUnfundedStatus = (status: string): boolean => UNFUNDED.has(status)

export const needsRefund = (record: PhaseFields): boolean => {
  if (!NEEDS_REFUND.has(record.status)) return false
  if (record.funded) return true
  return Boolean(record.fundingAttempted) && (record.refundAttempts ?? 0) < MAX_BLIND_REFUND_ATTEMPTS
}

/** Whether the next spaced refund try on a not-known-funded swap is due. */
export const blindRefundDue = (
  record: Pick<UsdcSwapRecord, 'refundAttempts' | 'refundAttemptAt'>,
  now = Date.now(),
): boolean => {
  const attempts = record.refundAttempts ?? 0
  if (attempts >= MAX_BLIND_REFUND_ATTEMPTS) return false
  return now - (record.refundAttemptAt ?? 0) >= BLIND_REFUND_BACKOFF_MS[attempts]
}

export const needsContinuation = (record: Pick<UsdcSwapRecord, 'continuation'>): boolean =>
  record.continuation === 'needed'

export const swapPhase = (record: PhaseFields): UsdcSwapPhase => {
  if (COMPLETE.has(record.status)) return 'complete'
  // refunded (or about to be) on Satora's side, but the money is not back
  // where it belongs until the refund has been swapped on
  if (needsContinuation(record) && (REFUNDED.has(record.status) || needsRefund(record))) return 'pending'
  if (REFUNDED.has(record.status)) return 'refunded'
  if (NEEDS_REFUND.has(record.status)) return needsRefund(record) ? 'pending' : 'failed'
  return 'pending'
}

export const needsClaim = (record: Pick<UsdcSwapRecord, 'status'>): boolean => record.status === 'serverfunded'

export const loadUsdcSwaps = (): UsdcSwapRecord[] => {
  try {
    const raw = localStorage.getItem(USDC_SWAPS_STORAGE_KEY)
    const parsed = raw ? (JSON.parse(raw) as unknown) : []
    return Array.isArray(parsed) ? (parsed as UsdcSwapRecord[]) : []
  } catch {
    return []
  }
}

const CONTINUATION_RANK: Record<UsdcSwapContinuation, number> = { needed: 1, unavailable: 2, done: 3 }

/**
 * Folds a new version of a record into the stored one. Two writers touch a
 * record at once (the funding call and the resume loop), each from its own
 * snapshot, so the facts that only ever move forward are merged, never
 * overwritten: a swap known to be funded stays funded, and a continuation
 * never steps back.
 */
export const mergeUsdcSwap = (existing: UsdcSwapRecord | undefined, incoming: UsdcSwapRecord): UsdcSwapRecord => {
  if (!existing) return incoming
  const continuation =
    existing.continuation && incoming.continuation
      ? CONTINUATION_RANK[existing.continuation] > CONTINUATION_RANK[incoming.continuation]
        ? existing.continuation
        : incoming.continuation
      : (incoming.continuation ?? existing.continuation)
  const counterparties = [...new Set([...(existing.counterparties ?? []), ...(incoming.counterparties ?? [])])]
  return {
    ...incoming,
    funded: existing.funded || incoming.funded,
    fundingAttempted: existing.fundingAttempted || incoming.fundingAttempted || undefined,
    refundAttempts: Math.max(existing.refundAttempts ?? 0, incoming.refundAttempts ?? 0) || undefined,
    refundAttemptAt: Math.max(existing.refundAttemptAt ?? 0, incoming.refundAttemptAt ?? 0) || undefined,
    continuation,
    continuationSince: existing.continuationSince ?? incoming.continuationSince,
    continuedTo: incoming.continuedTo ?? existing.continuedTo,
    counterparties: counterparties.length ? counterparties : undefined,
    arkadeTxid: incoming.arkadeTxid || existing.arkadeTxid || undefined,
    arkadeRefundTxid: incoming.arkadeRefundTxid || existing.arkadeRefundTxid || undefined,
    minTargetAmount: existing.minTargetAmount ?? incoming.minTargetAmount,
    evmTerms: existing.evmTerms ?? incoming.evmTerms,
  }
}

const swapListeners = new Set<() => void>()

const notifyUsdcSwaps = () => {
  for (const listener of swapListeners) listener()
}

export const subscribeUsdcSwaps = (listener: () => void): (() => void) => {
  swapListeners.add(listener)
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === USDC_SWAPS_STORAGE_KEY) listener()
  }
  if (typeof window !== 'undefined') window.addEventListener('storage', onStorage)
  return () => {
    swapListeners.delete(listener)
    if (typeof window !== 'undefined') window.removeEventListener('storage', onStorage)
  }
}

export const saveUsdcSwap = (record: UsdcSwapRecord): UsdcSwapRecord[] => {
  const stored = loadUsdcSwaps()
  const merged = mergeUsdcSwap(
    stored.find((existing) => existing.id === record.id),
    record,
  )
  const next = [merged, ...stored.filter((existing) => existing.id !== record.id)].sort(
    (a, b) => b.createdAt - a.createdAt,
  )
  localStorage.setItem(USDC_SWAPS_STORAGE_KEY, JSON.stringify(next))
  notifyUsdcSwaps()
  return next
}

/**
 * Removes a definitely unfunded swap from the local index (e.g. rejected before
 * Permit2 signing or broadcast, or after `OptionIntentV2` cancel finalized so no
 * funds ever reached Satora's VHTLC). Refuses to remove a swap marked funded.
 */
export const removeUnfundedUsdcSwap = (id: string): UsdcSwapRecord[] => {
  const stored = loadUsdcSwaps()
  const existing = stored.find((item) => item.id === id)
  if (!existing || existing.funded) return stored
  const next = stored.filter((item) => item.id !== id)
  localStorage.setItem(USDC_SWAPS_STORAGE_KEY, JSON.stringify(next))
  notifyUsdcSwaps()
  return next
}

// Swaps whose funding call is in flight right now. The resume loop leaves them
// alone until it returns, so it never acts on a half-funded snapshot.
const funding = new Set<string>()
export const beginFunding = (id: string): void => void funding.add(id)
export const endFunding = (id: string): void => void funding.delete(id)
export const isFunding = (id: string): boolean => funding.has(id)

// Swaps between Satora creation and either indexing or deletion on moved terms.
// Unlock reconcile defers while any are in flight so it never adopts a swap
// that is about to be deleted or has not yet been indexed.
let creatingSwaps = 0
export const beginCreatingSwap = (): void => {
  creatingSwaps += 1
}
export const endCreatingSwap = (): void => {
  creatingSwaps = Math.max(0, creatingSwaps - 1)
}
export const isCreatingSwap = (): boolean => creatingSwaps > 0

// The Satora client lives in a lazy chunk; once built it registers how to
// drop itself and empty its stores, so lock and reset reach it without
// loading that chunk themselves.
let forgetSatora: (() => void) | undefined
let wipeSatora: (() => Promise<void>) | undefined

export const registerSatoraLifecycle = (hooks: { forget: () => void; wipe: () => Promise<void> }): void => {
  forgetSatora = hooks.forget
  wipeSatora = hooks.wipe
}

/** Drops the cached Satora client, and with it the wallet root it was built from. */
export const forgetSatoraSession = (): void => forgetSatora?.()

// Bumped by every reset. A resume pass that started before one must not write
// its records back into the storage the reset just emptied.
let wipes = 0
export const satoraWipeCount = (): number => wipes

/** A resume pass outlived a wallet reset: whatever it held is not this wallet's. */
export class UsdcStoreWiped extends Error {
  constructor() {
    super('the wallet was reset while a swap was being advanced')
    this.name = 'UsdcStoreWiped'
  }
}

/** Satora returned swap parameters that failed local cryptographic or policy checks. Nothing was funded. */
export class SatoraSwapRejected extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SatoraSwapRejected'
  }
}

/** Swap funding failed before any signature or relay submission left this wallet. Nothing was funded. */
export class SatoraFundingNotSubmitted extends Error {
  readonly cause?: unknown
  constructor(message: string, cause?: unknown) {
    super(message)
    this.name = 'SatoraFundingNotSubmitted'
    this.cause = cause
  }
}

/** Empties and deletes Satora's own database and collateral-advance records. Never throws: a reset must finish. */
export const wipeSatoraData = async (): Promise<void> => {
  wipes += 1
  try {
    await wipeSatora?.()
  } catch {
    // fall through to the delete below
  }
  forgetSatora?.()
  try {
    if (typeof localStorage !== 'undefined') localStorage.removeItem('usdcCollateralAdvances')
  } catch {
    // storage may be unavailable during teardown
  }
  if (typeof indexedDB !== 'undefined') indexedDB.deleteDatabase(SATORA_DATABASE_NAME)
}

/**
 * The swap ids in Satora's own store, read natively so that checking for
 * swaps the index lacks does not load the Satora chunk. Undefined when the
 * store cannot be read this way: the caller then asks Satora itself.
 */
export const storedSatoraSwapIds = async (): Promise<string[] | undefined> => {
  if (typeof indexedDB === 'undefined') return []
  if (typeof indexedDB.databases === 'function') {
    try {
      const databases = await indexedDB.databases()
      if (!databases.some((database) => database.name === SATORA_DATABASE_NAME)) return []
    } catch {
      // Fall through to non-creating open probe below.
    }
  }
  if (typeof indexedDB.open !== 'function') return undefined
  let request: IDBOpenDBRequest | undefined
  try {
    request = indexedDB.open(SATORA_DATABASE_NAME)
  } catch {
    return undefined
  }
  if (!request) return undefined
  return new Promise((resolve) => {
    let abortedFresh = false
    // If the database does not exist yet (oldVersion === 0), abort the upgrade
    // transaction so we neither create an empty store nor force loading the Satora SDK.
    request.onupgradeneeded = (event) => {
      if (event.oldVersion === 0) abortedFresh = true
      request.transaction?.abort()
    }
    request.onerror = () => resolve(abortedFresh ? [] : undefined)
    request.onblocked = () => resolve(undefined)
    request.onsuccess = () => {
      const database = request.result
      // never hold up Satora's own schema upgrade
      database.onversionchange = () => database.close()
      const done = (ids: string[] | undefined) => {
        database.close()
        resolve(ids)
      }
      try {
        if (!database.objectStoreNames.contains('swaps')) return done([])
        const keys = database.transaction('swaps', 'readonly').objectStore('swaps').getAllKeys()
        keys.onsuccess = () => done(keys.result.map(String))
        keys.onerror = () => done(undefined)
      } catch {
        done(undefined)
      }
    }
  })
}
