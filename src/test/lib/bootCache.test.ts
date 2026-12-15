import { beforeEach, describe, expect, it } from 'vitest'
import {
  FIAT_PRICES_MAX_AGE_MS,
  HOME_SNAPSHOT_TXS,
  loadedCopyOf,
  readAspInfoSnapshot,
  readAssetRegistrySnapshot,
  readFiatPricesSnapshot,
  readHomeSnapshot,
  readReceiveAddressesSnapshot,
  readUsdcAddressSnapshot,
  readUsdcBalanceSnapshot,
  saveAspInfoSnapshot,
  saveAssetRegistrySnapshot,
  saveFiatPricesSnapshot,
  saveHomeSnapshot,
  saveReceiveAddressesSnapshot,
  saveUsdcAddressSnapshot,
  saveUsdcBalanceSnapshot,
  sameAspInfo,
  type HomeSnapshot,
} from '../../lib/bootCache'
import { clearStorage } from '../../lib/storage'
import { emptyOperatorInfo } from '../../lib/operator'
import type { Tx } from '../../lib/types'

const URL = 'https://server.example'
const info = { ...emptyOperatorInfo, url: URL, network: 'mutinynet', signerPubkey: '02'.repeat(33), dust: 330n }

const tx = (n: number): Tx =>
  ({
    amount: 1000 + n,
    boardingTxid: '',
    createdAt: 1_700_000_000 + n,
    explorable: undefined,
    preconfirmed: false,
    redeemTxid: `redeem-${n}`,
    roundTxid: '',
    settled: true,
    type: 'received',
  }) as Tx

const home = (over: Partial<HomeSnapshot> = {}): HomeSnapshot => ({
  build: 'build-1',
  pubkey: 'pubkey-1',
  aspUrl: URL,
  savedAt: 1,
  balance: 148_000,
  availableBalance: 140_000,
  assetBalances: [{ assetId: 'aa'.repeat(34), amount: 5n }],
  availableAssetBalances: [{ assetId: 'aa'.repeat(34), amount: 2n }],
  txs: [tx(1), tx(2)],
  ...over,
})

beforeEach(() => localStorage.clear())

describe('server info snapshot', () => {
  it('gives back the last answer for the same server, bigints intact', () => {
    saveAspInfoSnapshot(info, 'build-1')

    const read = readAspInfoSnapshot(URL, 'build-1')

    expect(read?.network).toBe('mutinynet')
    expect(read?.dust).toBe(330n)
    expect(read?.utxoMaxAmount).toBe(-1n)
  })

  it('has nothing for another server', () => {
    saveAspInfoSnapshot(info, 'build-1')

    expect(readAspInfoSnapshot('https://other.example', 'build-1')).toBeUndefined()
  })

  it('has nothing for another build, whose fields may not be the same', () => {
    saveAspInfoSnapshot(info, 'build-1')

    expect(readAspInfoSnapshot(URL, 'build-2')).toBeUndefined()
  })

  it('never keeps an unreachable answer', () => {
    saveAspInfoSnapshot({ ...emptyOperatorInfo, url: URL, unreachable: true }, 'build-1')

    expect(readAspInfoSnapshot(URL, 'build-1')).toBeUndefined()
  })

  it('reads a damaged entry as nothing', () => {
    localStorage.setItem('aspInfoSnapshot', '{"build":"build-1","info":{"url":"https://server.example"')
    expect(readAspInfoSnapshot(URL, 'build-1')).toBeUndefined()

    const partial = { url: URL, unreachable: false, network: 'mutinynet' }
    localStorage.setItem('aspInfoSnapshot', JSON.stringify({ build: 'build-1', info: partial }))
    expect(readAspInfoSnapshot(URL, 'build-1')).toBeUndefined()
  })

  it('reads a session whose times are not bigints as nothing', () => {
    saveAspInfoSnapshot(info, 'build-1')
    const stored = JSON.parse(localStorage.getItem('aspInfoSnapshot')!)
    stored.info.scheduledSession.period = 3600
    localStorage.setItem('aspInfoSnapshot', JSON.stringify(stored))

    expect(readAspInfoSnapshot(URL, 'build-1')).toBeUndefined()
  })

  it('keeps the session times as bigints', () => {
    saveAspInfoSnapshot(info, 'build-1')

    expect(typeof readAspInfoSnapshot(URL, 'build-1')?.scheduledSession?.period).toBe('bigint')
  })
})

describe('fiat prices snapshot', () => {
  const prices = { eur: 60_000, usd: 65_000, chf: 58_000, jpy: 9_000_000, gbp: 51_000, cny: 470_000, brl: 350_000 }

  it('gives back prices saved within the last day', () => {
    saveFiatPricesSnapshot(prices, 1_000)

    expect(readFiatPricesSnapshot(1_000 + FIAT_PRICES_MAX_AGE_MS)).toEqual(prices)
  })

  it('has nothing once they are more than a day old', () => {
    saveFiatPricesSnapshot(prices, 1_000)

    expect(readFiatPricesSnapshot(1_001 + FIAT_PRICES_MAX_AGE_MS)).toBeUndefined()
  })

  it('does not keep a feed that left a currency out', () => {
    saveFiatPricesSnapshot({ ...prices, usd: undefined as unknown as number }, 1_000)

    expect(readFiatPricesSnapshot(1_000)).toBeUndefined()
  })

  // An empty answer passed the check, and overwrote good prices with ones that read back as nothing.
  it('keeps the last good prices when the feed answers with nothing', () => {
    saveFiatPricesSnapshot(prices, 1_000)
    saveFiatPricesSnapshot({} as typeof prices, 2_000)

    expect(readFiatPricesSnapshot(2_000)?.eur).toBe(prices.eur)
  })
})

describe('comparing server answers', () => {
  it('finds two answers alike when every field is, bigints included', () => {
    expect(sameAspInfo(info, { ...info })).toBe(true)
    expect(sameAspInfo(info, { ...info, dust: 500n })).toBe(false)
  })
})

describe('Home snapshot', () => {
  it('gives back what was saved for this wallet and build, bigints intact', () => {
    saveHomeSnapshot(home())

    const read = readHomeSnapshot('pubkey-1', 'build-1')

    expect(read?.balance).toBe(148_000)
    expect(read?.assetBalances).toEqual([{ assetId: 'aa'.repeat(34), amount: 5n }])
    expect(read?.txs.map((row) => row.redeemTxid)).toEqual(['redeem-1', 'redeem-2'])
  })

  it('reads an entry without a save time as nothing', () => {
    saveHomeSnapshot({ ...home(), savedAt: 'yesterday' as unknown as number })

    expect(readHomeSnapshot('pubkey-1', 'build-1')).toBeUndefined()
  })

  it('has nothing for another wallet', () => {
    saveHomeSnapshot(home())

    expect(readHomeSnapshot('pubkey-2', 'build-1')).toBeUndefined()
    expect(readHomeSnapshot(undefined, 'build-1')).toBeUndefined()
  })

  it('has nothing for another build, whose rows may not have the same shape', () => {
    saveHomeSnapshot(home())

    expect(readHomeSnapshot('pubkey-1', 'build-2')).toBeUndefined()
  })

  it('keeps only the rows Home can use', () => {
    saveHomeSnapshot(home({ txs: Array.from({ length: 40 }, (_, n) => tx(n)) }))

    expect(readHomeSnapshot('pubkey-1', 'build-1')?.txs).toHaveLength(HOME_SNAPSHOT_TXS)
  })

  it('reads a damaged entry as nothing rather than handing a screen a broken row', () => {
    saveHomeSnapshot(home())
    const stored = JSON.parse(localStorage.getItem('homeSnapshot')!)
    stored.txs[0] = { amount: 'lots' }
    localStorage.setItem('homeSnapshot', JSON.stringify(stored))

    expect(readHomeSnapshot('pubkey-1', 'build-1')).toBeUndefined()
  })

  it('goes with everything else when the wallet is reset', async () => {
    saveHomeSnapshot(home())
    saveAspInfoSnapshot(info, 'build-1')

    await clearStorage()

    expect(readHomeSnapshot('pubkey-1', 'build-1')).toBeUndefined()
    expect(readAspInfoSnapshot(URL, 'build-1')).toBeUndefined()
  })
})

describe('the loaded copy of a stored row', () => {
  const stored = { ...tx(1), settled: false }

  it('is the loaded row for the same payment, which may have settled since', () => {
    const loaded = [tx(2), { ...tx(1), settled: true }]
    expect(loadedCopyOf(stored, loaded)).toEqual({ ...tx(1), settled: true })
  })

  it('goes by the history key when both rows have one', () => {
    const keyed = { ...stored, historyKey: 'activity-7' }
    expect(loadedCopyOf(keyed, [{ ...tx(9), historyKey: 'activity-7' }])?.redeemTxid).toBe('redeem-9')
  })

  it('is nothing when the load does not have the payment', () => {
    expect(loadedCopyOf(stored, [tx(2)])).toBeUndefined()
  })
})

describe('USDC balance snapshot', () => {
  it('gives back the saved bigint balance for the same wallet and network, including zero', () => {
    saveUsdcBalanceSnapshot({ pubkey: 'pubkey-1', network: 'bitcoin', balance: 25_500_000n, savedAt: 100 })
    expect(readUsdcBalanceSnapshot('pubkey-1', 'bitcoin')).toEqual({
      pubkey: 'pubkey-1',
      network: 'bitcoin',
      balance: 25_500_000n,
      savedAt: 100,
    })

    saveUsdcBalanceSnapshot({ pubkey: 'pubkey-1', network: 'bitcoin', balance: 0n, savedAt: 200 })
    expect(readUsdcBalanceSnapshot('pubkey-1', 'bitcoin')?.balance).toBe(0n)
  })

  it('has nothing for another wallet, another network, or missing keys', () => {
    saveUsdcBalanceSnapshot({ pubkey: 'pubkey-1', network: 'bitcoin', balance: 10_000_000n, savedAt: 100 })

    expect(readUsdcBalanceSnapshot('pubkey-2', 'bitcoin')).toBeUndefined()
    expect(readUsdcBalanceSnapshot('pubkey-1', 'mutinynet')).toBeUndefined()
    expect(readUsdcBalanceSnapshot(undefined, 'bitcoin')).toBeUndefined()
    expect(readUsdcBalanceSnapshot('pubkey-1', undefined)).toBeUndefined()
  })

  it('rejects negative balances or damaged entries and clears on wallet reset', async () => {
    saveUsdcBalanceSnapshot({ pubkey: 'pubkey-1', network: 'bitcoin', balance: -1n, savedAt: 100 })
    expect(readUsdcBalanceSnapshot('pubkey-1', 'bitcoin')).toBeUndefined()

    localStorage.setItem(
      'usdcBalanceSnapshot',
      JSON.stringify({ pubkey: 'pubkey-1', network: 'bitcoin', balance: 42, savedAt: 100 }),
    )
    expect(readUsdcBalanceSnapshot('pubkey-1', 'bitcoin')).toBeUndefined()

    saveUsdcBalanceSnapshot({ pubkey: 'pubkey-1', network: 'bitcoin', balance: 5_000_000n, savedAt: 100 })
    await clearStorage()
    expect(readUsdcBalanceSnapshot('pubkey-1', 'bitcoin')).toBeUndefined()
  })
})

describe('asset registry snapshot', () => {
  it('gives back verified ids for the same network and ignores other networks', () => {
    const ids = ['a'.repeat(68), 'b'.repeat(68)]
    saveAssetRegistrySnapshot('mutinynet', ids)

    expect(readAssetRegistrySnapshot('mutinynet')).toEqual(ids)
    expect(readAssetRegistrySnapshot('bitcoin')).toBeUndefined()
    expect(readAssetRegistrySnapshot(undefined)).toBeUndefined()
  })

  it('keeps the last good list when handed an empty list and clears on reset', async () => {
    const ids = ['a'.repeat(68)]
    saveAssetRegistrySnapshot('bitcoin', ids)
    saveAssetRegistrySnapshot('bitcoin', [])

    expect(readAssetRegistrySnapshot('bitcoin')).toEqual(ids)

    await clearStorage()
    expect(readAssetRegistrySnapshot('bitcoin')).toBeUndefined()
  })

  it('reads a damaged registry entry as nothing', () => {
    localStorage.setItem('assetRegistrySnapshot', JSON.stringify({ network: 'bitcoin', assetIds: [123] }))
    expect(readAssetRegistrySnapshot('bitcoin')).toBeUndefined()
  })
})

describe('receive addresses snapshot', () => {
  it('gives back saved Arkade and Bitcoin addresses for the same wallet and server', () => {
    saveReceiveAddressesSnapshot({
      pubkey: 'pubkey-1',
      aspUrl: URL,
      offchainAddr: 'ark1cached',
      boardingAddr: 'bc1cached',
      savedAt: 100,
    })

    expect(readReceiveAddressesSnapshot('pubkey-1', URL)).toEqual({
      pubkey: 'pubkey-1',
      aspUrl: URL,
      offchainAddr: 'ark1cached',
      boardingAddr: 'bc1cached',
      savedAt: 100,
    })
    expect(readReceiveAddressesSnapshot('pubkey-2', URL)).toBeUndefined()
    expect(readReceiveAddressesSnapshot('pubkey-1', 'https://other.example')).toBeUndefined()
    expect(readReceiveAddressesSnapshot(undefined, URL)).toBeUndefined()
  })

  it('ignores incomplete or damaged entries and clears on wallet reset', async () => {
    saveReceiveAddressesSnapshot({
      pubkey: 'pubkey-1',
      aspUrl: URL,
      offchainAddr: '',
      boardingAddr: 'bc1x',
      savedAt: 1,
    })
    expect(readReceiveAddressesSnapshot('pubkey-1', URL)).toBeUndefined()

    localStorage.setItem(
      'receiveAddressesSnapshot',
      JSON.stringify({ pubkey: 'pubkey-1', aspUrl: URL, offchainAddr: 42 }),
    )
    expect(readReceiveAddressesSnapshot('pubkey-1', URL)).toBeUndefined()

    saveReceiveAddressesSnapshot({
      pubkey: 'pubkey-1',
      aspUrl: URL,
      offchainAddr: 'ark1cached',
      boardingAddr: 'bc1cached',
      savedAt: 100,
    })
    await clearStorage()
    expect(readReceiveAddressesSnapshot('pubkey-1', URL)).toBeUndefined()
  })
})

describe('USDC address snapshot', () => {
  const evm = '0x9858EfFD232B4033E47d90003D41EC34EcaEda94'

  it('gives back the saved EVM deposit address for the same wallet and network', () => {
    saveUsdcAddressSnapshot({ pubkey: 'pubkey-1', network: 'bitcoin', address: evm, savedAt: 100 })
    expect(readUsdcAddressSnapshot('pubkey-1', 'bitcoin')).toEqual({
      pubkey: 'pubkey-1',
      network: 'bitcoin',
      address: evm,
      savedAt: 100,
    })
    expect(readUsdcAddressSnapshot('pubkey-2', 'bitcoin')).toBeUndefined()
    expect(readUsdcAddressSnapshot('pubkey-1', 'mutinynet')).toBeUndefined()
  })

  it('rejects non-EVM addresses and clears on wallet reset', async () => {
    saveUsdcAddressSnapshot({ pubkey: 'pubkey-1', network: 'bitcoin', address: 'not-an-address', savedAt: 100 })
    expect(readUsdcAddressSnapshot('pubkey-1', 'bitcoin')).toBeUndefined()

    saveUsdcAddressSnapshot({ pubkey: 'pubkey-1', network: 'bitcoin', address: evm, savedAt: 100 })
    await clearStorage()
    expect(readUsdcAddressSnapshot('pubkey-1', 'bitcoin')).toBeUndefined()
  })
})
