import type { WalletBalance } from '@arkade-os/sdk'
import type { OperatorInfo } from './operator'
import type { FiatPrices } from './fiat'
import type { Tx } from './types'
import { getStorageItem, setStorageItemSafely } from './storage'

/**
 * What the wallet last knew, kept so a returning visit has something to start
 * from while the network answers.
 *
 * The entries live in localStorage beside the wallet and its config, hold
 * nothing the wallet's own stores do not already hold in the clear, and go
 * with everything else when the wallet is reset (`clearStorage`). None is ever
 * acted on: the server info and the prices are replaced by the live answers as
 * soon as they arrive, and the Home snapshot is only drawn, with the syncing
 * line beside it, until the first live load takes over.
 */

const ASP_INFO_KEY = 'aspInfoSnapshot'
const ASSET_REGISTRY_KEY = 'assetRegistrySnapshot'
const FIAT_PRICES_KEY = 'fiatPricesSnapshot'
const HOME_KEY = 'homeSnapshot'
const RECEIVE_ADDRESSES_KEY = 'receiveAddressesSnapshot'
const USDC_ADDRESS_KEY = 'usdcAddressSnapshot'
const USDC_BALANCE_KEY = 'usdcBalanceSnapshot'

/** How old the last prices may be and still price the first frame. Past a day the figure they give is no longer close. */
export const FIAT_PRICES_MAX_AGE_MS = 24 * 60 * 60 * 1000

/**
 * The shape of the Home snapshot this code writes and reads. A snapshot is keyed by it rather than by
 * the build, so it outlives a deploy and the first visit after one still opens on Home. Bump it
 * whenever `HomeSnapshot` or a `Tx` row changes shape: an older snapshot is then left unread.
 */
export const HOME_SNAPSHOT_SHAPE = 'home-2'

/** How many history rows the Home snapshot keeps. Home draws three; the rest is headroom for rows its list hides. */
export const HOME_SNAPSHOT_TXS = 12

// JSON has no bigint, and both snapshots carry them (server limits, asset amounts).
const encode = (value: unknown): string =>
  JSON.stringify(value, (_, v) => (typeof v === 'bigint' ? { $bigint: v.toString() } : v))

const decode = (text: string): unknown =>
  JSON.parse(text, (_, v) =>
    v && typeof v === 'object' && typeof v.$bigint === 'string' && Object.keys(v).length === 1 ? BigInt(v.$bigint) : v,
  )

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

/**
 * Keep the server's last answer, for the next visit to start from. Only a reachable answer is
 * worth keeping, and `build` marks who wrote it: a snapshot is read back only by the code that
 * saved it, so a field an update added or reshaped is never missing from what a screen is handed.
 */
export const saveAspInfoSnapshot = (info: OperatorInfo, build: string): void => {
  if (info.unreachable || !info.url || !info.network || !info.signerPubkey || !build) return
  setStorageItemSafely(ASP_INFO_KEY, encode({ build, info }), 'Failed to save server info snapshot')
}

/** Whether two server answers say the same thing, so a live answer can keep the cached object. */
export const sameAspInfo = (a: OperatorInfo, b: OperatorInfo): boolean => encode(a) === encode(b)

// The session times are bigints and are added to one another; a number among them would throw.
const isScheduledSession = (value: unknown): boolean =>
  isRecord(value) &&
  ['nextStartTime', 'nextEndTime', 'duration', 'period'].every((field) => typeof value[field] === 'bigint')

const isAspInfoSnapshot = (info: unknown, url: string): info is OperatorInfo => {
  if (!isRecord(info)) return false
  if (info.url !== url || info.unreachable !== false) return false
  if (typeof info.network !== 'string' || !info.network) return false
  if (typeof info.signerPubkey !== 'string' || !info.signerPubkey) return false
  if (typeof info.dust !== 'bigint' || !isRecord(info.fees)) return false
  if (info.scheduledSession !== undefined && !isScheduledSession(info.scheduledSession)) return false
  return true
}

/** The server's last answer for `url`, if this build saved one. */
export const readAspInfoSnapshot = (url: string, build: string): OperatorInfo | undefined =>
  getStorageItem<OperatorInfo | undefined>(ASP_INFO_KEY, undefined, (text) => {
    const stored = decode(text)
    if (!isRecord(stored) || stored.build !== build || !isAspInfoSnapshot(stored.info, url)) return undefined
    return stored.info
  })

/** Keep the last prices, so the next visit can show a fiat figure before the feed has answered. */
export const saveFiatPricesSnapshot = (prices: FiatPrices, now = Date.now()): void => {
  // A feed that left a currency out, or answered with nothing, is not one to start the next visit from.
  const values = Object.values(prices)
  if (values.length === 0 || !values.every((value) => typeof value === 'number' && value > 0)) return
  setStorageItemSafely(FIAT_PRICES_KEY, JSON.stringify({ at: now, prices }), 'Failed to save fiat prices snapshot')
}

const isFiatPrices = (value: unknown): value is FiatPrices => {
  if (!isRecord(value)) return false
  const values = Object.values(value)
  return values.length > 0 && values.every((entry) => typeof entry === 'number' && entry > 0)
}

/** The last prices, if they are recent enough to show. */
export const readFiatPricesSnapshot = (now = Date.now()): FiatPrices | undefined =>
  getStorageItem<FiatPrices | undefined>(FIAT_PRICES_KEY, undefined, (text) => {
    const stored = JSON.parse(text)
    if (!isRecord(stored) || typeof stored.at !== 'number' || !isFiatPrices(stored.prices)) return undefined
    if (now - stored.at > FIAT_PRICES_MAX_AGE_MS || stored.at > now) return undefined
    return stored.prices
  })

export type HomeSnapshot = {
  /** The shape it was written in (`HOME_SNAPSHOT_SHAPE`): a row whose shape an update changed is
   * never handed to a screen that does not expect it. */
  build: string
  /** The wallet these figures belong to. A snapshot is only ever shown for its own wallet on its own server. */
  pubkey: string
  aspUrl: string
  savedAt: number
  balance: WalletBalance['total']
  availableBalance: WalletBalance['available']
  assetBalances: WalletBalance['assets']
  availableAssetBalances: WalletBalance['availableAssets']
  txs: Tx[]
}

/** Keep what Home shows, so the next visit can draw it before the wallet has loaded. */
export const saveHomeSnapshot = (snapshot: HomeSnapshot): void => {
  if (!snapshot.build || !snapshot.pubkey || !snapshot.aspUrl) return
  setStorageItemSafely(
    HOME_KEY,
    encode({ ...snapshot, txs: snapshot.txs.slice(0, HOME_SNAPSHOT_TXS) }),
    'Failed to save Home snapshot',
  )
}

const isAssetBalance = (value: unknown): boolean =>
  isRecord(value) && typeof value.assetId === 'string' && ['bigint', 'number'].includes(typeof value.amount)

// Checks the fields that draw a row's figure, against a damaged entry. The other fields are as this code
// wrote them, which `HOME_SNAPSHOT_SHAPE` guarantees; a row tapped on stored Home opens on its loaded copy.
const isTx = (value: unknown): boolean =>
  isRecord(value) &&
  typeof value.amount === 'number' &&
  typeof value.createdAt === 'number' &&
  typeof value.type === 'string' &&
  typeof value.settled === 'boolean' &&
  typeof value.preconfirmed === 'boolean'

const isHomeSnapshot = (snapshot: unknown, pubkey: string | undefined, build: string): snapshot is HomeSnapshot => {
  if (!pubkey || !isRecord(snapshot) || snapshot.pubkey !== pubkey || snapshot.build !== build) return false
  if (typeof snapshot.aspUrl !== 'string' || !snapshot.aspUrl) return false
  // No age limit, on purpose: a snapshot is only ever drawn with the syncing line beside it, and
  // the first load replaces it. `savedAt` is kept for diagnosis, and checked only for its type.
  if (typeof snapshot.savedAt !== 'number') return false
  if (typeof snapshot.balance !== 'number' || typeof snapshot.availableBalance !== 'number') return false
  if (!Array.isArray(snapshot.assetBalances) || !snapshot.assetBalances.every(isAssetBalance)) return false
  if (!Array.isArray(snapshot.availableAssetBalances) || !snapshot.availableAssetBalances.every(isAssetBalance)) {
    return false
  }
  return Array.isArray(snapshot.txs) && snapshot.txs.every(isTx)
}

/** What Home last showed for the wallet `pubkey`, if this build saved it. */
export const readHomeSnapshot = (pubkey: string | undefined, build: string): HomeSnapshot | undefined =>
  getStorageItem<HomeSnapshot | undefined>(HOME_KEY, undefined, (text) => {
    const snapshot = decode(text)
    return isHomeSnapshot(snapshot, pubkey, build) ? snapshot : undefined
  })

/**
 * The loaded copy of a history row that came from the snapshot, if the load has it. A row tapped on
 * stored Home holds the stored copy until the load lands, and the payment may have settled since.
 */
export const loadedCopyOf = (row: Tx, loaded: Tx[]): Tx | undefined =>
  loaded.find((tx) =>
    row.historyKey && tx.historyKey
      ? tx.historyKey === row.historyKey
      : tx.type === row.type &&
        tx.roundTxid === row.roundTxid &&
        tx.redeemTxid === row.redeemTxid &&
        tx.boardingTxid === row.boardingTxid,
  )

export type UsdcBalanceSnapshot = {
  /** The wallet this figure belongs to. A snapshot is only ever shown for its own wallet on its own network. */
  pubkey: string
  network: string
  /** Arbitrum USDC base units (6 decimals). */
  balance: bigint
  savedAt: number
}

/** Keep the last live USDC balance so a returning visit draws the full USD total alongside cached BTC. */
export const saveUsdcBalanceSnapshot = (snapshot: UsdcBalanceSnapshot): void => {
  if (!snapshot.pubkey || !snapshot.network || typeof snapshot.balance !== 'bigint' || snapshot.balance < 0n) return
  if (typeof snapshot.savedAt !== 'number') return
  setStorageItemSafely(USDC_BALANCE_KEY, encode(snapshot), 'Failed to save USDC balance snapshot')
}

const isUsdcBalanceSnapshot = (
  snapshot: unknown,
  pubkey: string | undefined,
  network: string | undefined,
): snapshot is UsdcBalanceSnapshot => {
  if (!pubkey || !network || !isRecord(snapshot)) return false
  if (snapshot.pubkey !== pubkey || snapshot.network !== network) return false
  if (typeof snapshot.balance !== 'bigint' || snapshot.balance < 0n) return false
  return typeof snapshot.savedAt === 'number'
}

/** The last live USDC balance for `pubkey` on `network`, if stored. */
export const readUsdcBalanceSnapshot = (
  pubkey: string | undefined,
  network: string | undefined,
): UsdcBalanceSnapshot | undefined =>
  getStorageItem<UsdcBalanceSnapshot | undefined>(USDC_BALANCE_KEY, undefined, (text) => {
    const snapshot = decode(text)
    return isUsdcBalanceSnapshot(snapshot, pubkey, network) ? snapshot : undefined
  })

/** Keep the verified asset registry for `network` so designated Arkade fiat accounts classify on frame 1. */
export const saveAssetRegistrySnapshot = (network: string, assetIds: string[]): void => {
  if (!network || assetIds.length === 0 || !assetIds.every((id) => typeof id === 'string')) return
  setStorageItemSafely(
    ASSET_REGISTRY_KEY,
    JSON.stringify({ network, assetIds }),
    'Failed to save asset registry snapshot',
  )
}

/** The last verified asset registry for `network`, if stored. */
export const readAssetRegistrySnapshot = (network: string | undefined): string[] | undefined => {
  if (!network) return undefined
  return getStorageItem<string[] | undefined>(ASSET_REGISTRY_KEY, undefined, (text) => {
    const stored = JSON.parse(text)
    if (
      !isRecord(stored) ||
      stored.network !== network ||
      !Array.isArray(stored.assetIds) ||
      stored.assetIds.length === 0 ||
      !stored.assetIds.every((id): id is string => typeof id === 'string')
    ) {
      return undefined
    }
    return stored.assetIds
  })
}

export type ReceiveAddressesSnapshot = {
  /** The wallet these receiving addresses belong to. */
  pubkey: string
  /** The Ark server these addresses were derived for. */
  aspUrl: string
  offchainAddr: string
  boardingAddr: string
  savedAt: number
}

/** Keep the wallet's public Arkade and Bitcoin receiving addresses so Receive opens immediately during boot sync. */
export const saveReceiveAddressesSnapshot = (snapshot: ReceiveAddressesSnapshot): void => {
  if (!snapshot.pubkey || !snapshot.aspUrl || !snapshot.offchainAddr || !snapshot.boardingAddr) return
  if (typeof snapshot.savedAt !== 'number') return
  setStorageItemSafely(RECEIVE_ADDRESSES_KEY, JSON.stringify(snapshot), 'Failed to save receive addresses snapshot')
}

const isReceiveAddressesSnapshot = (
  snapshot: unknown,
  pubkey: string | undefined,
  aspUrl: string | undefined,
): snapshot is ReceiveAddressesSnapshot => {
  if (!pubkey || !aspUrl || !isRecord(snapshot)) return false
  if (snapshot.pubkey !== pubkey || snapshot.aspUrl !== aspUrl) return false
  if (typeof snapshot.offchainAddr !== 'string' || !snapshot.offchainAddr) return false
  if (typeof snapshot.boardingAddr !== 'string' || !snapshot.boardingAddr) return false
  return typeof snapshot.savedAt === 'number'
}

/** The wallet's last known Arkade and Bitcoin receiving addresses for `pubkey` on `aspUrl`, if stored. */
export const readReceiveAddressesSnapshot = (
  pubkey: string | undefined,
  aspUrl: string | undefined,
): ReceiveAddressesSnapshot | undefined =>
  getStorageItem<ReceiveAddressesSnapshot | undefined>(RECEIVE_ADDRESSES_KEY, undefined, (text) => {
    const snapshot = JSON.parse(text)
    return isReceiveAddressesSnapshot(snapshot, pubkey, aspUrl) ? snapshot : undefined
  })

export type UsdcAddressSnapshot = {
  /** The wallet this EVM deposit address belongs to. */
  pubkey: string
  network: string
  address: string
  savedAt: number
}

const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/

/** Keep the wallet's public USD (Arbitrum USDC) deposit address so USD Receive opens immediately during boot sync. */
export const saveUsdcAddressSnapshot = (snapshot: UsdcAddressSnapshot): void => {
  if (!snapshot.pubkey || !snapshot.network || !EVM_ADDRESS_RE.test(snapshot.address)) return
  if (typeof snapshot.savedAt !== 'number') return
  setStorageItemSafely(USDC_ADDRESS_KEY, JSON.stringify(snapshot), 'Failed to save USDC address snapshot')
}

const isUsdcAddressSnapshot = (
  snapshot: unknown,
  pubkey: string | undefined,
  network: string | undefined,
): snapshot is UsdcAddressSnapshot => {
  if (!pubkey || !network || !isRecord(snapshot)) return false
  if (snapshot.pubkey !== pubkey || snapshot.network !== network) return false
  if (typeof snapshot.address !== 'string' || !EVM_ADDRESS_RE.test(snapshot.address)) return false
  return typeof snapshot.savedAt === 'number'
}

/** The wallet's last known USD deposit address for `pubkey` on `network`, if stored. */
export const readUsdcAddressSnapshot = (
  pubkey: string | undefined,
  network: string | undefined,
): UsdcAddressSnapshot | undefined =>
  getStorageItem<UsdcAddressSnapshot | undefined>(USDC_ADDRESS_KEY, undefined, (text) => {
    const snapshot = JSON.parse(text)
    return isUsdcAddressSnapshot(snapshot, pubkey, network) ? snapshot : undefined
  })
