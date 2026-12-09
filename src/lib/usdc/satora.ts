/**
 * Swaps between Bitcoin on Arkade and USDC on Arbitrum, through Satora.
 *
 * Both directions are gasless. Bitcoin → USDC: the wallet funds Satora's VHTLC
 * on Arkade, Satora locks the EVM side, and a gasless claim swaps it into USDC
 * paid to the account. USDC → Bitcoin: the account signs a Permit2 witness
 * (plus a one-time EIP-2612 permit), Satora's relayer pulls the USDC into the
 * HTLC, and the wallet claims the Bitcoin on Arkade.
 *
 * The client is built from the BIP-32 root as an xprv, which Satora never
 * persists; it derives the same `m/44'/60'/0'/0/0` key the account uses, so
 * swaps fund from and pay into the address that shows the balance. Only its
 * per-swap key index and swap secrets are stored, in its own IndexedDB.
 *
 * Imported dynamically only: the SDK is large.
 */
import {
  Asset,
  Client,
  IdbSwapStorage,
  IdbWalletStorage,
  bytesToHex,
  deriveEvmAddress,
} from '@lendasat/lendaswap-sdk-pure'
import { ARBITRUM_CHAIN_ID, SATORA_DEFAULT_AA_CONFIG, USDC_ARBITRUM_ADDRESS, usdcConfig } from './config'
import { EncryptedSwapStorage } from './encryptedSwapStorage'
import { deriveSessionRootXprv, type UsdcSession } from './keys'
import {
  claimVerifiedToUsdcSwap,
  fundVerifiedToArkadeSwap,
  verifyAndSnapshotToUsdcEvmTerms,
  verifyToArkadeSwapTerms,
  verifyToUsdcVhtlc,
} from './satoraVerify'
import {
  CONTINUATION_WINDOW_MS,
  MAX_BLIND_REFUND_ATTEMPTS,
  SatoraSwapRejected,
  blindRefundDue,
  isRefundedStatus,
  isUnfundedStatus,
  needsClaim,
  needsContinuation,
  needsRefund,
  registerSatoraLifecycle,
  type ToUsdcEvmTerms,
  type UsdcSwapDirection,
  type UsdcSwapRecord,
} from './swaps'

// Keyed by the account address, never by the root key: the only copy of the
// xprv outside the session is the one inside the client, and it is dropped
// with the client on lock and reset.
let cached:
  | {
      address: string
      arkServerUrl: string
      client: Promise<Client>
      signerStorage: IdbWalletStorage
      swapStorage: EncryptedSwapStorage
    }
  | undefined

export const satoraClient = (session: UsdcSession, arkServerUrl: string): Promise<Client> => {
  if (cached && cached.address === session.address && cached.arkServerUrl === arkServerUrl) return cached.client
  const signerStorage = new IdbWalletStorage()
  const swapStorage = new EncryptedSwapStorage(new IdbSwapStorage(), session.privateKey)
  const { rpcUrl, satoraApiUrl } = usdcConfig()
  let builder = Client.builder()
    .withSignerStorage(signerStorage)
    .withSwapStorage(swapStorage)
    .withXprv(deriveSessionRootXprv(session))
    .withArkadeServerUrl(arkServerUrl)
    .withAa({ ...SATORA_DEFAULT_AA_CONFIG, rpcUrl })
  if (satoraApiUrl) builder = builder.withBaseUrl(satoraApiUrl)
  const client = builder.build()
  cached = { address: session.address, arkServerUrl, client, signerStorage, swapStorage }
  client.catch(() => {
    if (cached?.client === client) cached = undefined
  })
  return client
}

export const forgetSatoraClient = (): void => {
  cached = undefined
}

/** Empties Satora's stores through the handles this client opened. */
const wipeSatoraStores = async (): Promise<void> => {
  const stores = cached
  if (!stores) return
  await Promise.allSettled([stores.swapStorage.clear(), stores.signerStorage.clear()])
}

registerSatoraLifecycle({ forget: forgetSatoraClient, wipe: wipeSatoraStores })

export interface UsdcSwapQuote {
  /** What the person sends and gets after every fee, in sats or USDC base
   * units according to the direction. */
  sourceAmount: bigint
  targetAmount: bigint
  /** Satora bounds a swap by its Bitcoin side, in sats, in both directions. */
  minSats: bigint
  maxSats: bigint
  /** Protocol and network fees, in sats. */
  feeSats: number
  /** The part of {@link feeSats} that scales with the swap's size. */
  protocolFeeSats?: number
}

type QuoteResponse = Awaited<ReturnType<Client['getQuote']>>

/**
 * `requested` is the amount the person typed, in source units. It is what the
 * swap is created for, so it is carried through as given, never read back
 * from a field Satora might populate differently.
 */
export const toUsdcSwapQuote = (quote: QuoteResponse, requested: bigint): UsdcSwapQuote => ({
  sourceAmount: requested,
  targetAmount: toBigInt(quote.net_target_amount || quote.target_amount),
  minSats: toBigInt(quote.min_amount),
  maxSats: toBigInt(quote.max_amount),
  feeSats: (quote.protocol_fee ?? 0) + (quote.network_fee ?? 0) + (quote.gasless_network_fee ?? 0),
  protocolFeeSats: quote.protocol_fee ?? 0,
})

type QuoteChain = Parameters<Client['getQuote']>[0]['sourceChain']
const ARKADE_CHAIN = 'Arkade' as QuoteChain
const ARBITRUM_CHAIN = String(ARBITRUM_CHAIN_ID) as QuoteChain

const toBigInt = (value: string | number | undefined): bigint => {
  if (value === undefined || value === '') return BigInt(0)
  return BigInt(typeof value === 'number' ? Math.round(value) : value.split('.')[0])
}

export const quoteToUsdc = async (client: Client, sats: bigint): Promise<UsdcSwapQuote> => {
  const quote = await client.getQuote({
    sourceChain: ARKADE_CHAIN,
    sourceToken: Asset.BTC_ARKADE.tokenId,
    targetChain: ARBITRUM_CHAIN,
    targetToken: USDC_ARBITRUM_ADDRESS,
    sourceAmount: sats,
  })
  return toUsdcSwapQuote(quote, sats)
}

export const quoteToArkade = async (client: Client, usdc: bigint): Promise<UsdcSwapQuote> => {
  const quote = await client.getQuote({
    sourceChain: ARBITRUM_CHAIN,
    sourceToken: USDC_ARBITRUM_ADDRESS,
    targetChain: ARKADE_CHAIN,
    targetToken: Asset.BTC_ARKADE.tokenId,
    sourceAmount: usdc,
  })
  return toUsdcSwapQuote(quote, usdc)
}

const swapContracts = (response: { evm_coordinator_address?: string; evm_htlc_address?: string }): string[] =>
  [response.evm_coordinator_address, response.evm_htlc_address]
    .filter((address): address is string => !!address)
    .map((address) => address.toLowerCase())

export interface ToUsdcSwap {
  record: UsdcSwapRecord
  /** The Arkade address the wallet must send `fundSats` to. */
  vhtlcAddress: string
  fundSats: number
  /** Locally verified Arkade VHTLC refund locktime (unix seconds). */
  vhtlcRefundLocktimeSec?: number
  /** Server-reported swap creation timestamp (unix seconds), used to bound Satora's funding acceptance window. */
  swapCreatedAtSec?: number
}

/** What Satora created, for checking against the quote before funding. */
export interface CreatedSwapTerms {
  sourceAmount: bigint
  targetAmount: bigint
}

export const createdTerms = (record: Pick<UsdcSwapRecord, 'sourceAmount' | 'targetAmount'>): CreatedSwapTerms => ({
  sourceAmount: toBigInt(record.sourceAmount),
  targetAmount: toBigInt(record.targetAmount),
})

/**
 * Creates a Bitcoin → USDC swap and locally verifies the Arkade VHTLC address,
 * timelock/delay bounds, and Arbitrum HTLC contract terms before anything is
 * funded. Rejects and deletes the unfunded swap from Satora's store on any mismatch.
 */
export const createToUsdcSwap = async (
  client: Client,
  session: UsdcSession,
  sats: bigint,
  refundArkAddress: string,
  { arkServerPubkey, network }: { arkServerPubkey: string; network?: string },
): Promise<ToUsdcSwap> => {
  const { response, swapParams } = await client.createArkadeToEvmSwapGeneric({
    targetAddress: session.address,
    tokenAddress: USDC_ARBITRUM_ADDRESS,
    evmChainId: ARBITRUM_CHAIN_ID,
    sourceAmount: sats,
    gasless: true,
  })
  let evmTerms: ToUsdcEvmTerms
  try {
    verifyToUsdcVhtlc({ response, swapParams, arkServerPubkey, network })
    evmTerms = verifyAndSnapshotToUsdcEvmTerms({
      response,
      expectedHashLock: `0x${bytesToHex(swapParams.preimageHash)}`,
      expectedClaimAddress: deriveEvmAddress(swapParams.secretKey),
      expectedDestination: session.address,
      checkCreationLocktimeWindow: true,
    })
  } catch (err) {
    await forgetUnfundedSwap(client, response.id)
    throw err
  }
  const now = Date.now()
  const parsedCreatedMs = Date.parse(response.created_at)
  const swapCreatedAtSec = Number.isFinite(parsedCreatedMs)
    ? Math.floor(parsedCreatedMs / 1000)
    : Math.floor(now / 1000)
  return {
    vhtlcAddress: response.btc_vhtlc_address,
    fundSats: Number(response.source_amount),
    vhtlcRefundLocktimeSec: response.vhtlc_refund_locktime,
    swapCreatedAtSec,
    record: {
      id: response.id,
      direction: 'toUsdc',
      createdAt: now,
      updatedAt: now,
      sourceAmount: response.source_amount,
      targetAmount: response.target_amount,
      status: response.status,
      arkAddress: refundArkAddress,
      funded: false,
      counterparties: swapContracts(response),
      evmTerms,
    },
  }
}

/**
 * Creates a USDC → Bitcoin swap. Fund it with {@link fundToArkadeSwap} once the
 * record is saved, so a funding call that lands but never answers still leaves
 * a swap the resume loop can see through.
 */
export const createToArkadeSwap = async (
  client: Client,
  session: UsdcSession,
  usdc: bigint,
  arkAddress: string,
): Promise<UsdcSwapRecord> => {
  const { response, swapParams } = await client.createEvmToArkadeSwapGeneric({
    targetAddress: arkAddress,
    tokenAddress: USDC_ARBITRUM_ADDRESS,
    evmChainId: ARBITRUM_CHAIN_ID,
    userAddress: session.address,
    sourceAmount: usdc,
    gasless: true,
  })
  try {
    verifyToArkadeSwapTerms({
      response,
      swapParams,
      expectedSourceAmount: usdc,
      expectedTargetArkAddress: arkAddress,
    })
  } catch (err) {
    await forgetUnfundedSwap(client, response.id)
    throw err
  }
  const now = Date.now()
  const record: UsdcSwapRecord = {
    id: response.id,
    direction: 'toArkade',
    createdAt: now,
    updatedAt: now,
    sourceAmount: response.source_amount,
    targetAmount: response.target_amount,
    status: response.status,
    arkAddress,
    funded: false,
    counterparties: swapContracts(response),
  }
  return record
}

/** Funds a USDC → Bitcoin swap through Satora's gasless Permit2 relay with pinned targets and bounded permit. */
export const fundToArkadeSwap = async (
  client: Client,
  swapId: string,
  session: UsdcSession,
  maxSourceAmount: bigint,
): Promise<void> => {
  await fundVerifiedToArkadeSwap({ client, session, swapId, maxSourceAmount })
}

type AnySwap = Awaited<ReturnType<Client['getSwap']>>

/** Satora's own record of this wallet's funding transaction, if it has one. */
const hasFundingTx = (direction: UsdcSwapDirection, swap: AnySwap): boolean => {
  const fields = swap as { btc_fund_txid?: string | null; evm_fund_txid?: string | null }
  return Boolean(direction === 'toUsdc' ? fields.btc_fund_txid : fields.evm_fund_txid)
}

const arkadeTxidFromSwap = (direction: UsdcSwapDirection, swap: AnySwap): string | undefined => {
  const fields = swap as {
    btc_fund_txid?: string | null
    btc_claim_txid?: string | null
    arkade_fund_txid?: string | null
    arkade_claim_txid?: string | null
  }
  const raw =
    direction === 'toUsdc'
      ? (fields.btc_fund_txid ?? fields.arkade_fund_txid)
      : (fields.btc_claim_txid ?? fields.arkade_claim_txid)
  return typeof raw === 'string' && raw ? raw : undefined
}

const recordFromSwap = (swap: AnySwap, arkAddress: string): UsdcSwapRecord | undefined => {
  if (swap.direction !== 'arkade_to_evm' && swap.direction !== 'evm_to_arkade') return undefined
  const direction: UsdcSwapDirection = swap.direction === 'arkade_to_evm' ? 'toUsdc' : 'toArkade'
  const created = Date.parse(swap.created_at) || Date.now()
  const arkadeTxid = arkadeTxidFromSwap(direction, swap)
  return {
    id: swap.id,
    direction,
    createdAt: created,
    updatedAt: Date.now(),
    sourceAmount: swap.source_amount,
    targetAmount: swap.target_amount,
    status: swap.status,
    arkAddress: swap.direction === 'evm_to_arkade' ? swap.target_arkade_address : arkAddress,
    funded: hasFundingTx(direction, swap) || !isUnfundedStatus(swap.status),
    counterparties: swapContracts(swap),
    ...(arkadeTxid ? { arkadeTxid } : {}),
  }
}

/**
 * Swaps Satora's store knows that the wallet's own index does not: a swap
 * created (or a refund continued) right before a crash or a dropped response.
 * They are adopted so the resume loop drives them like any other. Matched on
 * the index's own ids only: a record pointing at a continuation does not mean
 * the continuation itself is indexed.
 */
export const reconcileStoredSwaps = async (
  client: Client,
  known: UsdcSwapRecord[],
  arkAddress: string,
): Promise<UsdcSwapRecord[]> => {
  const knownIds = new Set(known.map((record) => record.id))
  const continuations = new Set(known.flatMap((record) => (record.continuedTo ? [record.continuedTo] : [])))
  const adopted: UsdcSwapRecord[] = []
  for (const stored of await client.listAllSwaps()) {
    if (knownIds.has(stored.swapId)) continue
    const record = recordFromSwap(stored.response, arkAddress)
    // a continuation is funded from the refund by the time it exists
    if (record) adopted.push(continuations.has(record.id) ? { ...record, funded: true } : record)
  }
  return adopted
}

/** Drops a swap Satora created that was never funded, so reconcile does not
 * adopt it later. Never throws: the swap is harmless either way. */
export const forgetUnfundedSwap = async (client: Client, swapId: string): Promise<void> => {
  try {
    await client.deleteSwap(swapId)
  } catch {
    // left in Satora's store; it expires unfunded
  }
}

export interface AdvanceOptions {
  /** Saves a record at once: called before any step that cannot be repeated. */
  persist: (record: UsdcSwapRecord) => void
  /** Where a refund goes when the record carries no address of its own. */
  arkAddress: string
  /** This wallet's Arbitrum USDC address: the only allowed payout destination for `toUsdc` claims. */
  evmAddress?: string
  /** Throws (e.g. {@link UsdcStoreWiped}) if a wallet reset invalidated this pass. */
  assertLive?: () => void
}

/**
 * Satora's claim and Arkade-refund methods resolve with `{ success: false }`
 * instead of throwing when a step cannot run (not funded yet, locktime still
 * active, missing local swap). Turn that into a thrown error so the caller
 * never mistakes a rejected attempt for a succeeded one.
 */
const assertSdkOk = (result: { success?: boolean; message?: string } | undefined, fallback: string): void => {
  if (result && result.success === false) throw new Error(result.message || fallback)
}

/**
 * Reads Satora's latest state for a swap. For `toUsdc` swaps we always fetch
 * read-only (`updateStorage: false`) so status polls can never overwrite the
 * creation-time contract terms stored in IndexedDB.
 */
const fetchSwap = async (client: Client, id: string, updateStorage = true): Promise<AnySwap> => {
  if (!updateStorage) return client.getSwap(id, { updateStorage: false })
  try {
    return await client.getSwap(id, { updateStorage: true })
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('Swap not found:')) {
      return client.getSwap(id, { updateStorage: false })
    }
    throw err
  }
}

/**
 * Swaps a refunded USD → Bitcoin swap's lock token on to Arkade. The record
 * stays `needed` (and so pending) through every failure here, so the next
 * pass tries again; it only gives up once Satora has said for a full day,
 * counted from the first pass after the refund landed, that there is nothing
 * left to continue.
 */
const continueRefund = async (
  client: Client,
  record: UsdcSwapRecord,
  { persist, arkAddress, assertLive }: AdvanceOptions,
): Promise<{ record: UsdcSwapRecord; continued?: UsdcSwapRecord }> => {
  const since = record.continuationSince ?? Date.now()
  // the window opens the first time the refund is seen landed
  if (record.continuationSince === undefined) persist({ ...record, continuationSince: since })
  const info = await client.getRefundedEvmSwapContinuation(record.id)
  assertLive?.()
  if (!info.eligible) {
    const gaveUp = Date.now() - since > CONTINUATION_WINDOW_MS
    return {
      record: {
        ...record,
        continuation: gaveUp ? 'unavailable' : 'needed',
        continuationSince: since,
        error: info.reason ?? 'refund cannot be continued yet',
        updatedAt: Date.now(),
      },
    }
  }
  const destination = record.arkAddress || arkAddress
  const continuation = await client.continueRefundedEvmSwap(record.id, { targetAddress: destination, target: 'arkade' })
  // The refund is spent from here on. The new swap is indexed before the old
  // one is closed, so no failure past this point can leave it untracked.
  const now = Date.now()
  persist({
    id: continuation.newSwapId,
    direction: 'toArkade',
    createdAt: now,
    updatedAt: now,
    sourceAmount: record.sourceAmount,
    targetAmount: record.targetAmount,
    status: 'pending',
    arkAddress: destination,
    funded: true,
    provisional: true,
  })
  const done: UsdcSwapRecord = {
    ...record,
    continuation: 'done',
    continuationSince: since,
    continuedTo: continuation.newSwapId,
    error: undefined,
    updatedAt: now,
  }
  persist(done)
  // the new swap's own terms, not the ones the refunded swap was quoted at
  const created = recordFromSwap(await fetchSwap(client, continuation.newSwapId), destination)
  return { record: done, continued: created ? { ...created, funded: true } : undefined }
}

/** Satora's refund timelock on the EVM side has passed. */
const evmTimelockPassed = (swap: AnySwap, now = Date.now()): boolean => {
  const locktime = (swap as { evm_refund_locktime?: number }).evm_refund_locktime
  return typeof locktime === 'number' && locktime > 0 && now / 1000 >= locktime
}

/**
 * Refunds an EVM-sourced swap: collaboratively with Satora, and once the
 * HTLC's timelock has passed, on this key's own authority when Satora will
 * not co-sign. Either way the lock token lands in this account.
 */
const refundEvmSide = async (client: Client, swapId: string, swap: AnySwap): Promise<void> => {
  try {
    await client.collabRefundEvmSwap(swapId)
  } catch (err) {
    if (!evmTimelockPassed(swap)) throw err
    await client.refundEvmSponsored(swapId)
  }
}

/** Permit2 funding signatures expire 30m after creation; add 5m slack before finalizing unfunded expired EVM swaps. */
const PERMIT2_EXPIRY_SETTLE_MS = 35 * 60_000

const isDefiniteUnfundedEvmRefundError = (err: unknown): boolean =>
  err instanceof Error &&
  /Failed to fetch collab refund params:|No active lock on |No secret key found for this swap/i.test(err.message)

/**
 * Moves one swap forward: refreshes its status, claims once Satora has locked
 * its side, refunds when the swap can no longer complete, and continues a
 * refunded USD → Bitcoin swap on to Arkade. Returns the updated record plus
 * any follow-up swap. Safe to call repeatedly: each step that cannot be
 * repeated is recorded before it runs.
 */
export const advanceUsdcSwap = async (
  client: Client,
  record: UsdcSwapRecord,
  options: AdvanceOptions,
): Promise<{ record: UsdcSwapRecord; continued?: UsdcSwapRecord }> => {
  const { persist, arkAddress, assertLive } = options
  const allowStorageUpdate = record.direction !== 'toUsdc'
  const swap = await fetchSwap(client, record.id, allowStorageUpdate)
  assertLive?.()
  let next: UsdcSwapRecord = {
    ...record,
    status: swap.status,
    arkadeTxid: record.arkadeTxid ?? arkadeTxidFromSwap(record.direction, swap),
    updatedAt: Date.now(),
    error: undefined,
  }
  // indexed before its terms were read: take them now
  if (record.provisional) {
    const terms = recordFromSwap(swap, record.arkAddress || arkAddress)
    if (terms) {
      next = {
        ...next,
        sourceAmount: terms.sourceAmount,
        targetAmount: terms.targetAmount,
        createdAt: terms.createdAt,
        counterparties: terms.counterparties,
        arkadeTxid: next.arkadeTxid ?? terms.arkadeTxid,
        provisional: undefined,
      }
    }
  }
  // Satora can know about the funding when the wallet does not (a reload
  // mid-send): trust its status, and its record of the funding transaction
  // even on a swap it has since expired
  if (!next.funded && (hasFundingTx(next.direction, swap) || !isUnfundedStatus(swap.status))) {
    next = { ...next, funded: true }
  }

  if (needsContinuation(next) && isRefundedStatus(next.status)) return continueRefund(client, next, options)

  if (needsClaim(next)) {
    assertLive?.()
    let claimTxid: string | undefined
    if (next.direction === 'toUsdc') {
      const destination = options.evmAddress ?? next.evmTerms?.destination
      if (!destination) throw new SatoraSwapRejected('missing wallet USDC destination address for claim')
      const storedSwap = await client.getStoredSwap(next.id)
      if (!storedSwap) throw new Error(`Swap ${next.id} not found in local storage.`)
      await claimVerifiedToUsdcSwap({ storedSwap, record: next, destination })
    } else {
      const claimRes = await client.claimArkade(next.id, { destinationAddress: next.arkAddress || arkAddress })
      assertSdkOk(claimRes, 'Arkade claim failed')
      claimTxid = claimRes?.txId || undefined
    }
    assertLive?.()
    const after = await fetchSwap(client, next.id, allowStorageUpdate)
    const arkadeTxid = claimTxid ?? next.arkadeTxid ?? arkadeTxidFromSwap(next.direction, after)
    return {
      record: { ...next, status: after.status, ...(arkadeTxid ? { arkadeTxid } : {}), updatedAt: Date.now() },
    }
  }

  if (needsRefund(next)) {
    const createdMs = Math.max(record.createdAt || 0, Date.parse(swap.created_at) || 0)
    const unfundedToArkadePastPermitDeadline =
      !next.funded &&
      next.direction === 'toArkade' &&
      swap.status === 'expired' &&
      !hasFundingTx('toArkade', swap) &&
      createdMs > 0 &&
      Date.now() >= createdMs + PERMIT2_EXPIRY_SETTLE_MS

    // a swap only known to have attempted funding gets a bounded number of
    // tries, spaced out over more than a day
    if (!next.funded) {
      if (!unfundedToArkadePastPermitDeadline && !blindRefundDue(next)) return { record: next }
      next = { ...next, refundAttempts: (next.refundAttempts ?? 0) + 1, refundAttemptAt: Date.now() }
      persist(next)
    }
    if (next.direction === 'toUsdc') {
      assertLive?.()
      const refundRes = await client.refundSwap(next.id, { destinationAddress: next.arkAddress || arkAddress })
      assertSdkOk(refundRes, 'Arkade refund failed')
      const arkadeRefundTxid = (refundRes as { txId?: string } | undefined)?.txId || next.arkadeRefundTxid
      assertLive?.()
      const after = await fetchSwap(client, next.id, allowStorageUpdate)
      return {
        record: {
          ...next,
          status: after.status,
          funded: true,
          ...(arkadeRefundTxid ? { arkadeRefundTxid } : {}),
          updatedAt: Date.now(),
        },
      }
    }
    if (unfundedToArkadePastPermitDeadline) {
      try {
        await client.collabRefundEvmSwap(next.id)
      } catch (err) {
        if (isDefiniteUnfundedEvmRefundError(err)) {
          return {
            record: {
              ...next,
              refundAttempts: MAX_BLIND_REFUND_ATTEMPTS,
              error: undefined,
              updatedAt: Date.now(),
            },
          }
        }
        throw err
      }
      assertLive?.()
      const after = await fetchSwap(client, next.id)
      next = { ...next, status: after.status, funded: true, continuation: 'needed', updatedAt: Date.now() }
      persist(next)
      return isRefundedStatus(next.status) ? continueRefund(client, next, options) : { record: next }
    }
    // An EVM-sourced refund returns the HTLC's lock token, not USDC. For funded
    // swaps, record the need to swap it on before the refund goes out so a crash
    // or failed continuation never strands the lock token unseen; unfunded blind
    // probes only stamp continuation once a refund actually succeeds.
    if (next.funded) {
      next = { ...next, continuation: 'needed' }
      persist(next)
    }
    await refundEvmSide(client, next.id, swap)
    assertLive?.()
    const after = await fetchSwap(client, next.id)
    next = { ...next, status: after.status, funded: true, continuation: 'needed', updatedAt: Date.now() }
    persist(next)
    return isRefundedStatus(next.status) ? continueRefund(client, next, options) : { record: next }
  }

  return { record: next }
}
