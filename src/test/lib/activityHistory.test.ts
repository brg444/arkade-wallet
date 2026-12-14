import { beforeEach, describe, it, expect, vi } from 'vitest'

const consoleError = vi.hoisted(() => vi.fn())
vi.mock('../../lib/logs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/logs')>()),
  consoleError: (...args: unknown[]) => consoleError(...args),
}))
import { lnSwapLabel, lnurlLabel } from '../../lib/swapDisplay'
import { translate } from '../../lib/i18n'
import { Language } from '../../lib/types'
import { createDefaultActivityRegistry, ServiceWorkerWallet, type Activity, type ArkTransaction } from '@arkade-os/sdk'
import { activitiesToTxs, getActivities } from '../../lib/activityHistory'
import { ASSET_SWAP_ACTIVITY_KIND, swapRecordResolver, type LnSendView } from '../../lib/swapRecords'
import type { SwapRecord } from '@arkade-os/swap'
import { readAllTransactionActivityMetadata, saveTransactionActivityMetadata } from '../../lib/storage'
import type { ExitRecord } from '../../lib/exitHistory'
import type { WalletAssetSwap } from '../../lib/swapRepository'
import type { UsdcSwapRecord } from '../../lib/usdc/swaps'
import type { NclPositionRecord } from '../../lib/borrow/types'
import type { PredictPosition } from '../../lib/predict/storage'
import { lnurlActivityResolver, sentActivityResolver, type SentPayment } from '@arkade-os/lnurl-client/arkade'
import type { StoredPayment } from '@arkade-os/lnurl-client'

const t = (key: string, params?: Record<string, string | number>) => translate(Language.English, key, params)

beforeEach(() => localStorage.clear())

const arkTx = (arkTxid: string, over: Partial<ArkTransaction> = {}): ArkTransaction =>
  ({
    amount: 1000,
    createdAt: 1_700_000_000_000,
    settled: true,
    type: 'RECEIVED',
    ...over,
    key: { arkTxid, boardingTxid: '', commitmentTxid: '' },
  }) as ArkTransaction

const activity = (id: string, txs: ArkTransaction[], intent?: Activity['intent']): Activity => ({
  id,
  intent,
  txs,
  amount: 0,
  createdAt: txs[0].createdAt,
  settled: txs.every((tx) => tx.settled),
})

const swapIntent = (swapId: string): Activity['intent'] => ({
  kind: ASSET_SWAP_ACTIVITY_KIND,
  label: 'Swap',
  metadata: { swapId },
})

const swap = (over: Partial<WalletAssetSwap> = {}): WalletAssetSwap =>
  ({
    id: 'swap-1',
    fromAsset: 'btc',
    toAsset: 'f1'.repeat(34),
    fromAmount: '10000',
    toAmount: '992',
    swapAddress: 'tark1q...',
    swapPkScript: '5120' + 'ab'.repeat(32),
    offerHex: '0100',
    fundingTxid: 'funding-txid',
    status: 'pending',
    createdAt: 2_000,
    ...over,
  }) as WalletAssetSwap

const empty = { swaps: [], metadata: {} }

describe('activitiesToTxs', () => {
  it('collapses a swap group into one row keyed on the activity id', () => {
    const fulfilled = swap({ status: 'fulfilled', spentTxid: 'fill-txid' })
    const fill = arkTx('fill-txid', { assets: [{ assetId: fulfilled.toAsset, amount: BigInt(54_321) }] })

    const txs = activitiesToTxs([activity('swap:swap-1', [arkTx('funding-txid'), fill], swapIntent('swap-1'))], {
      ...empty,
      swaps: [fulfilled],
    })

    expect(txs).toHaveLength(1)
    expect(txs[0]).toMatchObject({
      type: 'swap',
      historyKey: 'swap:swap-1',
      redeemTxid: 'fill-txid',
      assetSwap: { toAmount: BigInt(54_321), status: 'completed', fundingTxid: 'funding-txid', fillTxid: 'fill-txid' },
    })
  })

  it('emits one row per member for a group it does not collapse, with distinct keys', () => {
    const deposit = activity('boarding:abc', [arkTx('a'), arkTx('b')], { kind: 'boarding', label: 'Deposit' })

    const txs = activitiesToTxs([deposit], empty)

    expect(txs.map((tx) => tx.historyKey)).toEqual(['boarding:abc:a', 'boarding:abc:b'])
  })

  it('keeps keys distinct when members share a txid', () => {
    const deposit = activity('boarding:abc', [arkTx('a'), arkTx('a')], { kind: 'boarding', label: 'Deposit' })

    const txs = activitiesToTxs([deposit], empty)

    expect(txs.map((tx) => tx.historyKey)).toEqual(['boarding:abc:a', 'boarding:abc:a:1'])
  })

  it('falls back to plain member rows when the swap record is not there yet', () => {
    const txs = activitiesToTxs([activity('swap:swap-1', [arkTx('funding-txid')], swapIntent('swap-1'))], empty)

    expect(txs).toHaveLength(1)
    expect(txs[0]).toMatchObject({ type: 'received', historyKey: 'swap:swap-1:funding-txid' })
    expect(txs[0].assetSwap).toBeUndefined()
  })

  it('still builds the swap row while the fill tx is missing from history', () => {
    // the window between applySwaps writing spentTxid and the reload that
    // refetches history: the stored toAmount is the only received amount there is
    const cancelling = swap({ status: 'fulfilled', spentTxid: 'fill-txid' })

    const [tx] = activitiesToTxs([activity('swap:swap-1', [arkTx('funding-txid')], swapIntent('swap-1'))], {
      ...empty,
      swaps: [cancelling],
    })

    expect(tx.assetSwap).toMatchObject({ toAmount: BigInt(992), status: 'completed' })
  })

  it('grafts local metadata onto member rows by their txid', () => {
    const txs = activitiesToTxs([activity('a', [arkTx('a', { type: 'SENT' as ArkTransaction['type'] })])], {
      ...empty,
      metadata: { a: { destination: 'tark1dest', networkFee: 12, savedAt: 0 } },
    })

    expect(txs[0]).toMatchObject({ destination: 'tark1dest', networkFee: 12 })
  })

  it('takes a grouped row metadata from the funding member, not the first match', () => {
    const fulfilled = swap({ status: 'fulfilled', spentTxid: 'fill-txid' })
    const group = activity('swap:swap-1', [arkTx('fill-txid'), arkTx('funding-txid')], swapIntent('swap-1'))

    const [tx] = activitiesToTxs([group], {
      swaps: [fulfilled],
      metadata: {
        'fill-txid': { networkFee: 99, savedAt: 0 },
        'funding-txid': { networkFee: 12, destination: 'tark1dest', savedAt: 0 },
      },
    })

    expect(tx).toMatchObject({ networkFee: 12, destination: 'tark1dest' })
  })

  it('re-sorts the produced rows rather than trusting the builder order', () => {
    const older = activity('old', [arkTx('old', { createdAt: 1_000 })])
    const newer = activity('new', [arkTx('new', { createdAt: 9_000 })])

    expect(activitiesToTxs([older, newer], empty).map((tx) => tx.redeemTxid)).toEqual(['new', 'old'])
  })
})

describe('getActivities', () => {
  it('returns an empty list when the wallet call fails', async () => {
    const wallet = {
      getActivityHistory: async () => {
        throw new Error('offline')
      },
    }

    expect(await getActivities(wallet)).toEqual([])
  })
})

/**
 * The v2 records the client writes, reduced to what the resolver reads. Cast
 * rather than built through the package: nothing here exercises the record's
 * own invariants, and a full fixture would pin fields the resolver ignores.
 */
const offerRecord = (over: Record<string, unknown> = {}): SwapRecord =>
  ({
    id: 'swap-1',
    family: 'offer',
    status: 'pending',
    route: { give: { corridor: 'arkade' }, take: { corridor: 'arkade' } },
    fundingTxid: 'funding-txid',
    offerHex: '0100',
    swapAddress: 'tark1q...',
    swapPkScript: '5120' + 'ab'.repeat(32),
    give: { asset: 'arkade:mutinynet/slip44:0', amount: '10000' },
    take: { asset: 'arkade:mutinynet/asset:' + 'f1'.repeat(34), amount: '992' },
    fee: { asset: 'arkade:mutinynet/slip44:0', amount: '0' },
    createdAt: 2,
    updatedAt: 2,
    ...over,
  }) as unknown as SwapRecord

const corridorRecord = (over: Record<string, unknown> = {}): SwapRecord =>
  ({
    id: 'rfq:quote-1',
    family: 'rfq',
    lockupAddress: 'tark1qlockup',
    route: { give: { corridor: 'arkade' }, take: { corridor: 'lightning' } },
    kind: 'lightning_send',
    state: 'pending',
    rfqId: 'rfq-1',
    fundingTxid: 'ln-funding-txid',
    give: { asset: 'arkade:mutinynet/slip44:0', amount: '1030' },
    take: { asset: 'bolt11:mutinynet/slip44:0', amount: '1000' },
    fee: { asset: 'arkade:mutinynet/slip44:0', amount: '30' },
    createdAt: 2,
    updatedAt: 2,
    ...over,
  }) as unknown as SwapRecord

describe('swapRecordResolver', () => {
  it('groups the funding and spending txs of one swap and leaves the rest plain', async () => {
    const resolver = swapRecordResolver(async () => [offerRecord({ spentTxid: 'fill-txid' })])
    await resolver.prepare?.()

    expect(resolver.resolve(arkTx('funding-txid'))).toEqual([
      { groupId: 'swap:swap-1', kind: 'swap', label: 'Swap', metadata: { swapId: 'swap-1' } },
    ])
    expect(resolver.resolve(arkTx('fill-txid'))?.[0].groupId).toBe('swap:swap-1')
    expect(resolver.resolve(arkTx('unrelated'))).toBeUndefined()
  })

  it('labels a corridor group and keys it on the rfq id, not the swap id', async () => {
    // Both halves matter to the row builder: `swapKind` is what tells a
    // Lightning row from an asset swap row, and the rfq id is what the
    // ungrouped-send pass matches a stored send against.
    const resolver = swapRecordResolver(async () => [corridorRecord()])
    await resolver.prepare?.()

    expect(resolver.resolve(arkTx('ln-funding-txid'))).toEqual([
      {
        groupId: 'swap:rfq-1',
        kind: 'swap',
        label: 'Lightning send',
        outcome: 'pending',
        metadata: { rfqId: 'rfq-1', swapKind: 'lightning_send' },
      },
    ])
  })

  it('groups a claimed receive on the LOCKUP’s txid, not on its claim', async () => {
    // `arkTxId` SPENT the lockup; `txid` created it, and that is the row.
    const LOCKUP_SCRIPT = '5120ce5e5994'
    const LOCKUP_FUNDING = '3e722476'
    const CLAIM = '365b1e00'
    const resolver = swapRecordResolver(
      async () => [
        corridorRecord({
          kind: 'lightning_receive',
          state: 'settled',
          fundingTxid: undefined,
          lockupPkScript: LOCKUP_SCRIPT,
          lockupSpendTxids: [CLAIM],
          profile: { claimTxid: CLAIM },
        }),
      ],
      async (script) => (script === LOCKUP_SCRIPT ? [{ txid: LOCKUP_FUNDING, arkTxId: CLAIM }] : []),
    )
    await resolver.prepare?.()

    expect(resolver.resolve(arkTx(LOCKUP_FUNDING))?.[0]).toMatchObject({
      groupId: 'swap:rfq-1',
      label: 'Lightning receive',
      metadata: { swapKind: 'lightning_receive' },
    })
  })

  it.each([
    ['pending', false],
    ['settled', true],
  ] as const)('is quiet about an empty lockup on a %s swap: loud=%s', async (state, loud) => {
    // A receive's lockup exists from the moment it is derived and holds nothing
    // until the sender pays, so an error here would fire on every history load
    // during a live receive — which is how the real one gets ignored.
    consoleError.mockClear()
    const resolver = swapRecordResolver(
      async () => [
        corridorRecord({ kind: 'lightning_receive', state, fundingTxid: undefined, lockupPkScript: '5120aa' }),
      ],
      async () => [],
    )
    await resolver.prepare?.()

    expect(consoleError).toHaveBeenCalledTimes(loud ? 1 : 0)
  })

  it('reads no lockup for a leg that funded one itself', async () => {
    const reads: string[] = []
    const resolver = swapRecordResolver(
      async () => [corridorRecord({ fundingTxid: 'funding-txid' })],
      async (script) => (reads.push(script), []),
    )
    await resolver.prepare?.()

    expect(reads).toEqual([])
  })

  it('labels the claimed receive end to end, resolver through row', async () => {
    const resolver = swapRecordResolver(async () => [
      corridorRecord({
        kind: 'lightning_receive',
        state: 'settled',
        fundingTxid: undefined,
        profile: { claimTxid: 'claim-txid' },
      }),
    ])
    await resolver.prepare?.()
    const intent = resolver.resolve(arkTx('claim-txid'))?.[0]

    const claim = arkTx('claim-txid', { amount: 2_006, createdAt: 7_000 })
    const [row] = activitiesToTxs(
      [{ ...activity('swap:rfq-1', [claim], intent as Activity['intent']), amount: 2_006 }],
      empty,
    )

    expect(row.type).toBe('received')
    expect(lnSwapLabel(row, t)).toBe('Received')
  })

  it('carries a corridor spend into the same group, so a refund is not a stray row', async () => {
    const resolver = swapRecordResolver(async () => [corridorRecord({ state: 'refunded', refundTxid: 'refund-txid' })])
    await resolver.prepare?.()

    expect(resolver.resolve(arkTx('refund-txid'))?.[0].groupId).toBe('swap:rfq-1')
    expect(resolver.resolve(arkTx('refund-txid'))?.[0].outcome).toBe('refunded')
  })

  it('re-reads the store on every prepare, so records written after the first load still group', async () => {
    let records: SwapRecord[] = []
    const resolver = swapRecordResolver(async () => records)

    await resolver.prepare?.()
    expect(resolver.resolve(arkTx('funding-txid'))).toBeUndefined()

    records = [offerRecord()]
    await resolver.prepare?.()
    expect(resolver.resolve(arkTx('funding-txid'))?.[0].groupId).toBe('swap:swap-1')
  })
})

describe('end to end through the SDK grouping', () => {
  // buildActivities is not exported, but the wallet method that calls it with
  // the registered resolvers is
  const activityHistoryOf = async (txs: ArkTransaction[], swaps: WalletAssetSwap[]) => {
    const registry = createDefaultActivityRegistry()
    // The v1 rows this fixture describes reach the resolver as v2 offer
    // records: the two carry the same three txids, and the grouping is what is
    // under test rather than the record shape.
    registry.use(
      swapRecordResolver(async () =>
        swaps.map((swap) =>
          offerRecord({ id: swap.id, fundingTxid: swap.fundingTxid, spentTxid: swap.spentTxid, status: swap.status }),
        ),
      ),
    )
    const wallet = {
      activity: registry,
      getTransactionHistory: async () => txs,
      getActivityHistory: ServiceWorkerWallet.prototype.getActivityHistory,
    }
    return await wallet.getActivityHistory()
  }

  const MINT_TXID = 'ab'.repeat(32)

  it('collapses only the swap couple, and grafts metadata onto the rows it kept', async () => {
    const fulfilled = swap({ status: 'fulfilled', spentTxid: 'fill-txid', createdAt: 4_000 })
    const sent = (arkTxid: string, createdAt: number, over: Partial<ArkTransaction> = {}) =>
      arkTx(arkTxid, { type: 'SENT' as ArkTransaction['type'], settled: false, createdAt, ...over })
    const history: ArkTransaction[] = [
      sent('funding-txid', 4_000),
      arkTx('fill-txid', { createdAt: 5_000, assets: [{ assetId: fulfilled.toAsset, amount: BigInt(54_321) }] }),
      // an asset id encodes its genesis txid, which is what arms assetMintResolver
      sent(MINT_TXID, 6_000, { assets: [{ assetId: `${MINT_TXID}0000`, amount: BigInt(10) }] }),
      arkTx('plain-received', { createdAt: 7_000 }),
      {
        ...arkTx('', { createdAt: 8_000 }),
        key: { arkTxid: '', boardingTxid: 'boarding-txid', commitmentTxid: '' },
      } as ArkTransaction,
    ]
    saveTransactionActivityMetadata(MINT_TXID, { assetAction: 'issued', destination: 'tark1dest', networkFee: 42 })

    const txs = activitiesToTxs(await activityHistoryOf(history, [fulfilled]), {
      swaps: [fulfilled],
      metadata: readAllTransactionActivityMetadata(),
    })

    // boarding and mint are grouped by the SDK built-ins but must stay one row
    // each; only the swap's two members collapse
    expect(txs.map((tx) => [tx.type, tx.historyKey])).toEqual([
      ['received', 'boarding:boarding-txid:boarding-txid'],
      ['received', 'plain-received:plain-received'],
      ['sent', `mint:${MINT_TXID}0000:${MINT_TXID}`],
      ['swap', 'swap:swap-1'],
    ])
    expect(txs[2]).toMatchObject({ assetAction: 'issued', destination: 'tark1dest', networkFee: 42 })
    expect(txs[3]).toMatchObject({ assetSwap: { toAmount: BigInt(54_321), status: 'completed' } })
  })
})

describe('lightning send activities', () => {
  const RFQ_ID = 'a'.repeat(64)

  const lnIntent = (outcome: string): Activity['intent'] => ({
    kind: 'swap',
    label: 'Lightning send',
    outcome,
    metadata: { rfqId: RFQ_ID, swapKind: 'lightning_send' },
  })

  const funding = arkTx('funding-txid', {
    type: 'SENT' as ArkTransaction['type'],
    amount: 1_030,
    settled: false,
    createdAt: 4_000,
  })
  const refund = arkTx('refund-txid', { amount: 1_000, createdAt: 5_000 })

  it('shows a refunded send as one row costing only its fees', () => {
    const [row, ...rest] = activitiesToTxs(
      // -1030 out, +1000 back: what the swap actually cost
      [{ ...activity(`swap:${RFQ_ID}`, [funding, refund], lnIntent('refunded')), amount: -30 }],
      empty,
    )

    expect(rest).toEqual([])
    expect(row).toMatchObject({
      amount: 30,
      type: 'sent',
      historyKey: `swap:${RFQ_ID}`,
      lnSwap: { label: 'Lightning send', outcome: 'refunded' },
    })
    // the receipt screen resolves the covenant's spender off this txid, so the
    // grouped row has to keep the funding leg's identity
    expect(row.redeemTxid).toBe('funding-txid')
  })

  it('shows a send still in flight at its full amount', () => {
    const [row] = activitiesToTxs(
      [{ ...activity(`swap:${RFQ_ID}`, [funding], lnIntent('pending')), amount: -1_030 }],
      empty,
    )

    expect(row).toMatchObject({ amount: 1_030, type: 'sent', lnSwap: { outcome: 'pending' } })
    expect(row.lnurl).toBeUndefined()
  })

  const lnurlSendIntent: Activity['intent'] = { kind: 'lnurl-send', label: '→ alice@pay.example' }

  it('shows an LNURL send over Lightning once, as the swap it funded', () => {
    const rows = activitiesToTxs(
      [
        { ...activity(`swap:${RFQ_ID}`, [funding], lnIntent('pending')), amount: -1_030 },
        { ...activity('sent:funding-txid', [funding], lnurlSendIntent), amount: -1_030 },
      ],
      empty,
    )

    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ historyKey: `swap:${RFQ_ID}`, lnSwap: { label: 'Lightning send' } })
    expect(rows[0].lnurl).toBeUndefined()
  })

  it('still shows an LNURL send no other group covers', () => {
    const paid = arkTx('ark-txid', { type: 'SENT' as ArkTransaction['type'], amount: 2_100 })
    const rows = activitiesToTxs([activity('sent:ark-txid', [paid], lnurlSendIntent)], empty)

    expect(rows).toEqual([expect.objectContaining({ redeemTxid: 'ark-txid', type: 'sent' })])
  })

  it('grafts the local metadata the funding leg carries', () => {
    saveTransactionActivityMetadata('funding-txid', { destination: 'lnbc10u1p...', networkFee: 30 })

    const [row] = activitiesToTxs([{ ...activity(`swap:${RFQ_ID}`, [funding], lnIntent('pending')), amount: -1_030 }], {
      ...empty,
      metadata: readAllTransactionActivityMetadata(),
    })

    expect(row).toMatchObject({ destination: 'lnbc10u1p...', networkFee: 30 })
  })

  const view = (over: Partial<LnSendView> = {}): LnSendView => ({
    rfqId: RFQ_ID,
    fundingTxid: 'funding-txid',
    kind: 'lightning_send',
    state: 'pending',
    amount: 1_030,
    createdAt: 4_000,
    ...over,
  })

  it('shows a send in flight from its record, before any tx of it reaches history', () => {
    // The funding tx pays a covenant this wallet registered, so Arkade counts
    // the lockup as change and reports no movement at all. Nothing appears
    // until the solver spends the lockup — which is the wait the payer cannot
    // see and cannot control.
    const [row, ...rest] = activitiesToTxs([], { ...empty, lnSends: [view()] })

    expect(rest).toEqual([])
    expect(row).toMatchObject({
      amount: 1_030,
      type: 'sent',
      createdAt: 4_000,
      redeemTxid: 'funding-txid',
      settled: true,
      historyKey: `swap:${RFQ_ID}`,
      lnSwap: { label: 'Lightning send', outcome: 'pending', fundingTxid: 'funding-txid' },
    })
    expect(lnSwapLabel(row, t)).toBe('Sending')
  })

  it('shows an on-chain send in flight too — the corridor that needed it most', () => {
    // Same invisibility, and the corridor a payer actually leaves during.
    const [row, ...rest] = activitiesToTxs([], { ...empty, lnSends: [view({ kind: 'onchain_send' })] })

    expect(rest).toEqual([])
    expect(row).toMatchObject({
      type: 'sent',
      redeemTxid: 'funding-txid',
      historyKey: `swap:${RFQ_ID}`,
      lnSwap: { label: 'Onchain send', outcome: 'pending', fundingTxid: 'funding-txid' },
    })
    expect(lnSwapLabel(row, t)).toBe('Onchain send pending')
  })

  it('gives that row the invoice and fee saved against the funding tx', () => {
    saveTransactionActivityMetadata('funding-txid', { destination: 'lnbc10u1p...', networkFee: 30 })

    const [row] = activitiesToTxs([], {
      ...empty,
      lnSends: [view()],
      metadata: readAllTransactionActivityMetadata(),
    })

    expect(row).toMatchObject({ destination: 'lnbc10u1p...', networkFee: 30 })
  })

  it('grafts the metadata under the txid the wallet funded, not the group’s sent member', () => {
    // The live defect: the surviving member is the lockup SPEND, not the funding.
    saveTransactionActivityMetadata('funding-txid', { destination: 'lnbc10u1p...', networkFee: 54 })
    const spend = arkTx('lockup-spend-txid', {
      type: 'SENT' as ArkTransaction['type'],
      amount: 1_054,
      createdAt: 6_000,
    })

    const [row] = activitiesToTxs([{ ...activity(`swap:${RFQ_ID}`, [spend], lnIntent('pending')), amount: -1_054 }], {
      ...empty,
      lnSends: [view()],
      metadata: readAllTransactionActivityMetadata(),
    })

    expect(row).toMatchObject({ destination: 'lnbc10u1p...', networkFee: 54 })
    expect(row.lnSwap?.fundingTxid).toBe('funding-txid')
  })

  it('routes an on-chain send group through the same builder', () => {
    saveTransactionActivityMetadata('funding-txid', { destination: 'tb1qmt3ue2s', networkFee: 862 })
    const spend = arkTx('lockup-spend-txid', {
      type: 'SENT' as ArkTransaction['type'],
      amount: 22_862,
      createdAt: 6_000,
    })
    const intent = {
      kind: 'swap',
      label: 'Onchain send',
      outcome: 'pending',
      metadata: { rfqId: RFQ_ID, swapKind: 'onchain_send' },
    } as Activity['intent']

    const [row, ...rest] = activitiesToTxs([{ ...activity(`swap:${RFQ_ID}`, [spend], intent), amount: -22_862 }], {
      ...empty,
      lnSends: [view({ kind: 'onchain_send' })],
      metadata: readAllTransactionActivityMetadata(),
    })

    expect(rest).toEqual([])
    expect(row).toMatchObject({ destination: 'tb1qmt3ue2s', networkFee: 862, lnSwap: { label: 'Onchain send' } })
  })

  it('carries the record facts history cannot know onto the row', () => {
    const [row] = activitiesToTxs([{ ...activity(`swap:${RFQ_ID}`, [funding], lnIntent('pending')), amount: -1_054 }], {
      ...empty,
      lnSends: [
        view({
          corridor: 'bitcoin',
          takeAmount: 22_152,
          feeAmount: 710,
          solver: 'ln-solver-mutinynet',
          claimTxid: 'l1-claim-txid',
        }),
      ],
    })

    expect(row.lnSwap).toMatchObject({
      corridor: 'bitcoin',
      takeAmount: 22_152,
      feeAmount: 710,
      solver: 'ln-solver-mutinynet',
      claimTxid: 'l1-claim-txid',
    })
  })

  it('keeps naming a refunded send, whose refund tx history reports no better', () => {
    // A refund returns the money through a tx that nets to zero the same way
    // the funding did. Dropping the record's row on a terminal state would make
    // the payment vanish from the list at the moment it came back.
    const [row] = activitiesToTxs([], {
      ...empty,
      lnSends: [view({ state: 'refunded', spendTxid: 'refund-txid' })],
    })

    expect(row.lnSwap).toMatchObject({ outcome: 'refunded', spendTxid: 'refund-txid' })
    expect(lnSwapLabel(row, t)).toBe('Send refunded')
  })

  it('yields to the group once one exists, under the same key', () => {
    // The lockup spend is a tx of ours, so the group finally forms — and the
    // real row replaces the record's rather than doubling it.
    const rows = activitiesToTxs([{ ...activity(`swap:${RFQ_ID}`, [funding], lnIntent('pending')), amount: -1_030 }], {
      ...empty,
      lnSends: [view()],
    })

    expect(rows).toHaveLength(1)
    expect(rows[0].historyKey).toBe(`swap:${RFQ_ID}`)
  })
})

describe('lightning receive activities', () => {
  const RFQ_ID = 'c'.repeat(64)

  const recvIntent = (outcome: string): Activity['intent'] => ({
    kind: 'swap',
    label: 'Lightning receive',
    outcome,
    metadata: { rfqId: RFQ_ID, swapKind: 'lightning_receive' },
  })

  // The only transaction of ours on this leg: the SOLVER funds the lockup, we
  // claim it. There is no funding member to anchor on.
  const claim = arkTx('claim-txid', { amount: 10_000, createdAt: 7_000 })

  it('shows a settled receive as one labelled row, not a bare incoming tx', () => {
    const [row, ...rest] = activitiesToTxs(
      [{ ...activity(`swap:${RFQ_ID}`, [claim], recvIntent('settled')), amount: 10_000 }],
      empty,
    )

    expect(rest).toEqual([])
    expect(row).toMatchObject({
      amount: 10_000,
      type: 'received',
      historyKey: `swap:${RFQ_ID}`,
      lnSwap: { label: 'Lightning receive', outcome: 'settled' },
    })
  })

  it('carries no fundingTxid, so it cannot open the send leg’s receipt', () => {
    const [row] = activitiesToTxs(
      [{ ...activity(`swap:${RFQ_ID}`, [claim], recvIntent('settled')), amount: 10_000 }],
      empty,
    )

    // `useCorridorSendReceipt` keys off exactly this field and returns undefined
    // without it — which is what keeps a receive out of a receipt built for a
    // send.
    expect(row.lnSwap?.fundingTxid).toBeUndefined()
  })

  it('renders a lost receive as lost, never as refunded', () => {
    // The resolver emits `lost` for a `lightning_receive` that ended
    // `refunded`, because on this leg the lockup going back means the payment
    // never arrived. Reachable in history only for a receive that got SOME of
    // its money — one that got none contributes no tx of ours, so it forms no
    // group at all.
    const [row] = activitiesToTxs(
      [{ ...activity(`swap:${RFQ_ID}`, [claim], recvIntent('lost')), amount: 4_000 }],
      empty,
    )

    expect(row.lnSwap?.outcome).toBe('lost')
    expect(lnSwapLabel(row, t)).toBe('Receive lost')
  })

  it('falls back to plain member rows rather than dropping a group it cannot anchor', () => {
    // No RECEIVED member means the record named a txid this history does not
    // have. Whatever IS here is still the user's money moving, so it is emitted
    // rather than swallowed — the same rule the send builder follows.
    const stray = arkTx('stray-txid', { type: 'SENT' as ArkTransaction['type'], amount: 500, createdAt: 8_000 })

    const rows = activitiesToTxs([{ ...activity(`swap:${RFQ_ID}`, [stray], recvIntent('lost')), amount: -500 }], empty)

    expect(rows.map((tx) => tx.historyKey)).toEqual([`swap:${RFQ_ID}:stray-txid`])
    expect(rows[0].lnSwap).toBeUndefined()
  })

  // A receive that never arrived at all contributes no transaction of ours, so
  // it forms no activity and reaches this function not at all. That absence is
  // upstream of the row builder and cannot be asserted here.
})

describe('unilateral exits', () => {
  const exit = (over: Partial<ExitRecord> = {}): ExitRecord => ({
    txid: 'exit-txid',
    vout: 0,
    value: 5_000,
    exitedAt: 1_700_090_000,
    ...over,
  })

  it('synthesises one row per exited coin, keyed on the outpoint', () => {
    const rows = activitiesToTxs([], { ...empty, exits: [exit({ vout: 0 }), exit({ vout: 1 })] })

    expect(rows).toHaveLength(2)
    expect(rows.map((row) => row.historyKey).sort()).toEqual(['exit:exit-txid:0', 'exit:exit-txid:1'])
    expect(rows.every((row) => row.type === 'exit' && row.settled && !row.preconfirmed)).toBe(true)
    expect(rows.map((row) => row.amount)).toEqual([5_000, 5_000])
  })

  it('dates the row by the exit, not by the receive that created the coin', () => {
    const receive = activity('a', [arkTx('receive-txid')])

    const rows = activitiesToTxs([receive], { ...empty, exits: [exit()] })
    const exitRow = rows.find((row) => row.type === 'exit')

    // the receive is at 1_700_000_000; sorted by the coin's own createdAt the
    // exit would tie with it instead of leading the list
    expect(exitRow?.createdAt).toBe(1_700_090_000)
    expect(rows[0]).toBe(exitRow)
  })

  it('leaves the original receive standing — the money arrived and then left', () => {
    const receive = activity('a', [arkTx('receive-txid')])

    const rows = activitiesToTxs([receive], { ...empty, exits: [exit({ txid: 'receive-txid' })] })

    expect(rows).toHaveLength(2)
    expect(rows.map((row) => row.type).sort()).toEqual(['exit', 'received'])
  })

  it('does not wear the receive metadata it shares a txid with', () => {
    saveTransactionActivityMetadata('receive-txid', { destination: 'someone', networkFee: 42 })

    const [row] = activitiesToTxs([], {
      ...empty,
      metadata: readAllTransactionActivityMetadata(),
      exits: [exit({ txid: 'receive-txid' })],
    })

    expect(row.destination).toBeUndefined()
    expect(row.networkFee).toBe(0)
  })

  it('links to the exit transaction', () => {
    const [row] = activitiesToTxs([], { ...empty, exits: [exit()] })

    expect(row.redeemTxid).toBe('exit-txid')
    expect(row.boardingTxid).toBe('')
  })
})

// Unlike the hand-built intents above, these drive the REAL package resolvers
// through the SDK's own grouping, so a package change to the intent shape or
// `railOf` breaks here too.
describe('lnurl resolvers, driven end to end from the vendored package', () => {
  const namedReceive = (): StoredPayment => ({
    key: 'https://lnurl.example|payment-hash-1',
    baseUrl: 'https://lnurl.example',
    domain: 'lnurl.example',
    lightningAddress: 'alice@lnurl.example',
    handle: 'alice',
    identifier: 'payment-hash-1',
    kind: 'bolt11',
    settled: true,
    amountMsat: 3_000_000,
    createdAt: 1_000,
    settledAt: 1_500,
    swapId: null,
    paymentReference: null,
    payoutReference: 'claim-txid-named',
    preimage: 'ff'.repeat(32),
    paymentOption: null,
    covenantScript: null,
  })

  const namelessReceive = (): StoredPayment => ({
    ...namedReceive(),
    key: 'https://lnurl.example|session-id-1',
    lightningAddress: null,
    handle: 'session-id-1',
    identifier: 'session-id-1',
    kind: 'destination',
    paymentOption: 'arkade',
    payoutReference: 'claim-txid-nameless',
  })

  const sentPayment = (): SentPayment => ({
    txid: 'send-txid',
    target: 'bob@pay.example',
    railId: 'lnurl-arkade',
    amountSat: 2_000,
    feeSat: 0,
    createdAt: 2_000,
  })

  const activityHistoryOf = async (txs: ArkTransaction[], payments: StoredPayment[], sends: SentPayment[]) => {
    const registry = createDefaultActivityRegistry()
    registry.use(lnurlActivityResolver(() => payments))
    registry.use(sentActivityResolver(() => sends))
    const wallet = {
      activity: registry,
      getTransactionHistory: async () => txs,
      getActivityHistory: ServiceWorkerWallet.prototype.getActivityHistory,
    }
    return await wallet.getActivityHistory()
  }

  it('carries a named receive onto the row and its rendered label', async () => {
    const claim = arkTx('claim-txid-named', { amount: 3_000, createdAt: 1_500 })
    const [row] = activitiesToTxs(await activityHistoryOf([claim], [namedReceive()], []), empty)

    expect(row.lnurl).toEqual({ address: 'alice@lnurl.example', rail: 'lightning' })
    expect(lnurlLabel(row, t)).toBe('Received at alice@lnurl.example')
  })

  it('carries a nameless receive by its rail alone', async () => {
    const claim = arkTx('claim-txid-nameless', { amount: 1_500, createdAt: 1_500 })
    const [row] = activitiesToTxs(await activityHistoryOf([claim], [namelessReceive()], []), empty)

    expect(row.lnurl).toEqual({ address: undefined, rail: 'arkade' })
    expect(lnurlLabel(row, t)).toBe('Received')
  })

  it('carries a real send onto the row, which reads as a plain send', async () => {
    const paid = arkTx('send-txid', { type: 'SENT' as ArkTransaction['type'], amount: 2_000, createdAt: 2_000 })
    const [row] = activitiesToTxs(await activityHistoryOf([paid], [], [sentPayment()]), empty)

    expect(row.lnurl).toEqual({ address: 'bob@pay.example', rail: 'lnurl-arkade' })
    expect(lnurlLabel(row, t)).toBeUndefined()
  })
})

describe('activitiesToTxs — Satora USDC swaps and Predict positions', () => {
  const usdcSwap = (over: Partial<UsdcSwapRecord> = {}): UsdcSwapRecord => ({
    id: 'satora-1',
    direction: 'toUsdc',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_060_000,
    sourceAmount: '50000',
    targetAmount: '45000000',
    status: 'serverredeemed',
    arkAddress: 'ark1qholder',
    funded: true,
    ...over,
  })

  const predictPos = (over: Partial<PredictPosition> = {}): PredictPosition => ({
    id: 'rfq-1',
    rfqId: 'rfq-1',
    network: 'bitcoin',
    mode: 'live',
    kind: 2,
    strikeCents: '9500000',
    stakeSats: '25000',
    payoutSats: '47500',
    multiplier: 1.9,
    expiry: 1_700_000_300,
    deadline: 1_700_000_030,
    exit: 605_184,
    voidAfter: 86_400,
    fallbackDelay: 605_184,
    finalExitDelay: 691_200,
    holderAddress: 'ark1qholder',
    holderPubkey: 'aa'.repeat(32),
    deskName: 'COINFLIP',
    deskPkHex: 'bb'.repeat(32),
    backupPkHex: 'cc'.repeat(32),
    oraclePkHex: 'dd'.repeat(32),
    intentAddress: 'ark1qintent',
    vaultAddress: 'ark1qvault',
    phase: 'filled',
    refundable: false,
    fundingTxid: 'a'.repeat(64),
    createdAt: 1_700_000_000,
    ...over,
  })

  it('collapses a BTC -> USD Satora swap leg by exact arkadeTxid into a swap row', () => {
    const fundingTx = arkTx('satora-fund-tx', {
      type: 'SENT' as ArkTransaction['type'],
      amount: 50_000,
      createdAt: 1_700_000_005_000,
    })
    const rows = activitiesToTxs([activity('tx:1', [fundingTx])], {
      ...empty,
      usdcSwaps: [usdcSwap({ arkadeTxid: 'satora-fund-tx' })],
    })

    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      type: 'swap',
      historyKey: 'usdc-swap:satora-1',
      assetSwap: {
        fromAssetId: 'btc',
        fromTicker: 'sats',
        fromAmount: 50_000n,
        toAssetId: undefined,
        toTicker: 'USD',
        toAmount: 45_000_000n,
        fiatAmount: 45,
        status: 'completed',
        fundingTxid: 'satora-fund-tx',
      },
    })
  })

  it('collapses both funding and refund Arkade legs of a refunded BTC -> USD swap into one row', () => {
    const fundingTx = arkTx('satora-fund-tx', {
      type: 'SENT' as ArkTransaction['type'],
      amount: 50_000,
      createdAt: 1_700_000_005_000,
    })
    const refundTx = arkTx('satora-refund-tx', {
      type: 'RECEIVED' as ArkTransaction['type'],
      amount: 50_000,
      createdAt: 1_700_000_120_000,
    })
    const rows = activitiesToTxs([activity('tx:1', [fundingTx]), activity('tx:2', [refundTx])], {
      ...empty,
      usdcSwaps: [
        usdcSwap({
          status: 'clientrefunded',
          arkadeTxid: 'satora-fund-tx',
          arkadeRefundTxid: 'satora-refund-tx',
        }),
      ],
    })

    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      type: 'swap',
      assetSwap: {
        status: 'refunded',
        fundingTxid: 'satora-fund-tx',
        fillTxid: 'satora-refund-tx',
      },
    })
  })

  it('collapses a legacy USD -> BTC Satora swap without arkadeTxid by amount and timestamp window', () => {
    const claimTx = arkTx('satora-claim-tx', {
      type: 'RECEIVED' as ArkTransaction['type'],
      amount: 50_000,
      createdAt: 1_700_000_040_000,
    })
    const rows = activitiesToTxs([activity('tx:claim', [claimTx])], {
      ...empty,
      usdcSwaps: [
        usdcSwap({
          id: 'satora-in',
          direction: 'toArkade',
          sourceAmount: '45000000',
          targetAmount: '50000',
          status: 'clientredeemed',
        }),
      ],
    })

    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      type: 'swap',
      historyKey: 'usdc-swap:satora-in',
      assetSwap: {
        fromAssetId: undefined,
        fromTicker: 'USD',
        fromAmount: 45_000_000n,
        toAssetId: 'btc',
        toTicker: 'sats',
        toAmount: 50_000n,
        status: 'completed',
        fillTxid: 'satora-claim-tx',
      },
    })
  })

  it('emits an in-flight USD -> BTC Satora swap even before any Arkade claim tx arrives', () => {
    const rows = activitiesToTxs([], {
      ...empty,
      usdcSwaps: [
        usdcSwap({
          id: 'satora-pending',
          direction: 'toArkade',
          sourceAmount: '25000000',
          targetAmount: '27000',
          status: 'pending',
        }),
      ],
    })

    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      type: 'swap',
      preconfirmed: true,
      settled: false,
      assetSwap: {
        fromTicker: 'USD',
        toTicker: 'sats',
        status: 'pending',
      },
    })
  })

  it('tags active/lost Predict positions and hides intermediate stakes once payout or refund is shown', () => {
    const wonStakeTx = arkTx('a'.repeat(64), {
      type: 'SENT' as ArkTransaction['type'],
      amount: 25_000,
      createdAt: 1_700_000_000_000,
    })
    const payoutTx = arkTx('b'.repeat(64), {
      type: 'RECEIVED' as ArkTransaction['type'],
      amount: 47_500,
      createdAt: 1_700_000_360_000,
    })
    const refundStakeTx = arkTx('e'.repeat(64), {
      type: 'SENT' as ArkTransaction['type'],
      amount: 30_000,
      createdAt: 1_700_000_400_000,
    })
    const refundTx = arkTx('c'.repeat(64), {
      type: 'RECEIVED' as ArkTransaction['type'],
      amount: 30_000,
      createdAt: 1_700_000_500_000,
    })
    const activeStakeTx = arkTx('f'.repeat(64), {
      type: 'SENT' as ArkTransaction['type'],
      amount: 15_000,
      createdAt: 1_700_000_550_000,
    })
    const lostStakeTx = arkTx('9'.repeat(64), {
      type: 'SENT' as ArkTransaction['type'],
      amount: 20_000,
      createdAt: 1_700_000_580_000,
    })
    const demoTx = arkTx('d'.repeat(64), {
      type: 'SENT' as ArkTransaction['type'],
      amount: 10_000,
      createdAt: 1_700_000_600_000,
    })

    const rows = activitiesToTxs(
      [
        activity('tx:won-stake', [wonStakeTx]),
        activity('tx:payout', [payoutTx]),
        activity('tx:refund-stake', [refundStakeTx]),
        activity('tx:refund', [refundTx]),
        activity('tx:active-stake', [activeStakeTx]),
        activity('tx:lost-stake', [lostStakeTx]),
        activity('tx:demo', [demoTx]),
      ],
      {
        ...empty,
        predictPositions: [
          predictPos({
            id: 'won-pos',
            phase: 'settled',
            fundingTxid: 'a'.repeat(64),
            settleTxid: 'b'.repeat(64),
            userPayoutSats: '47500',
          }),
          predictPos({
            id: 'refunded-pos',
            phase: 'refunded',
            stakeSats: '30000',
            fundingTxid: 'e'.repeat(64),
            closeTxid: 'c'.repeat(64),
          }),
          predictPos({
            id: 'active-pos',
            phase: 'filled',
            stakeSats: '15000',
            fundingTxid: 'f'.repeat(64),
          }),
          predictPos({
            id: 'lost-pos',
            phase: 'settled',
            stakeSats: '20000',
            fundingTxid: '9'.repeat(64),
            userPayoutSats: '0',
            deskPayoutSats: '38000',
          }),
          predictPos({
            id: 'demo-pos',
            mode: 'demo',
            fundingTxid: 'd'.repeat(64),
          }),
        ],
      },
    )

    const byId = new Map(rows.map((r) => [r.redeemTxid, r]))
    // Intermediate stakes for won & refunded positions are hidden once outcome rows exist
    expect(byId.has('a'.repeat(64))).toBe(false)
    expect(byId.has('e'.repeat(64))).toBe(false)
    expect(byId.get('b'.repeat(64))?.predict).toMatchObject({ positionId: 'won-pos', role: 'payout', kind: 2 })
    expect(byId.get('c'.repeat(64))?.predict).toMatchObject({ positionId: 'refunded-pos', role: 'refund' })
    // Active stake stays visible; confirmed loss shows as lost
    expect(byId.get('f'.repeat(64))?.predict).toMatchObject({ positionId: 'active-pos', role: 'stake', kind: 2 })
    expect(byId.get('9'.repeat(64))?.predict).toMatchObject({ positionId: 'lost-pos', role: 'lost', kind: 2 })
    expect(byId.get('d'.repeat(64))?.predict).toBeUndefined()
  })

  it('keeps a Nostr-replayed stake while in flight, then hides it once the payout arrives', () => {
    const stakeTx = arkTx('replayed-stake-tx', {
      type: 'SENT' as ArkTransaction['type'],
      amount: 25_000,
      createdAt: 1_700_000_020_000,
    })
    const payoutTx = arkTx('fresh-payout-tx', {
      type: 'RECEIVED' as ArkTransaction['type'],
      amount: 47_500,
      createdAt: 1_700_000_370_000,
    })
    const pos = predictPos({
      id: 'nostr-pos',
      phase: 'filled',
      fundingTxid: undefined,
      settleTxid: undefined,
    })

    const inFlight = activitiesToTxs([activity('tx:s', [stakeTx])], {
      ...empty,
      predictPositions: [pos],
    })
    expect(inFlight).toHaveLength(1)
    expect(inFlight[0]?.predict).toMatchObject({ positionId: 'nostr-pos', role: 'stake' })

    const settled = activitiesToTxs([activity('tx:s', [stakeTx]), activity('tx:p', [payoutTx])], {
      ...empty,
      predictPositions: [pos],
    })
    expect(settled).toHaveLength(1)
    expect(settled[0]?.redeemTxid).toBe('fresh-payout-tx')
    expect(settled[0]?.predict).toMatchObject({ positionId: 'nostr-pos', role: 'payout' })
  })

  it('hides intermediate stakes when payout or refund lands before Predict refreshes phase', () => {
    const fundedStake = arkTx('funded-stake-tx', {
      type: 'SENT' as ArkTransaction['type'],
      amount: 25_000,
      createdAt: 1_700_000_005_000,
    })
    const fundedPayout = arkTx('funded-payout-tx', {
      type: 'RECEIVED' as ArkTransaction['type'],
      amount: 47_500,
      createdAt: 1_700_000_360_000,
    })
    const expiredStake = arkTx('expired-stake-tx', {
      type: 'SENT' as ArkTransaction['type'],
      amount: 30_000,
      createdAt: 1_700_000_010_000,
    })
    const expiredRefund = arkTx('expired-refund-tx', {
      type: 'RECEIVED' as ArkTransaction['type'],
      amount: 30_000,
      createdAt: 1_700_000_060_000,
    })

    const rows = activitiesToTxs(
      [
        activity('tx:fs', [fundedStake]),
        activity('tx:fp', [fundedPayout]),
        activity('tx:es', [expiredStake]),
        activity('tx:er', [expiredRefund]),
      ],
      {
        ...empty,
        predictPositions: [
          predictPos({
            id: 'funded-win',
            phase: 'funded',
            fundingTxid: 'funded-stake-tx',
            settleTxid: undefined,
          }),
          predictPos({
            id: 'expired-refund',
            phase: 'expired',
            stakeSats: '30000',
            fundingTxid: 'expired-stake-tx',
            closeTxid: undefined,
          }),
        ],
      },
    )

    const byId = new Map(rows.map((r) => [r.redeemTxid, r]))
    expect(rows).toHaveLength(2)
    expect(byId.has('funded-stake-tx')).toBe(false)
    expect(byId.has('expired-stake-tx')).toBe(false)
    expect(byId.get('funded-payout-tx')?.predict).toMatchObject({ positionId: 'funded-win', role: 'payout' })
    expect(byId.get('expired-refund-tx')?.predict).toMatchObject({ positionId: 'expired-refund', role: 'refund' })
  })

  it('enriches large histories with indexed lookups for swaps and predict positions', () => {
    const activities: Activity[] = []
    const usdcSwaps: UsdcSwapRecord[] = []
    const predictPositions: PredictPosition[] = []

    for (let i = 0; i < 150; i++) {
      const swapTxid = `usdc-tx-${i}`
      activities.push(
        activity(`act:u:${i}`, [
          arkTx(swapTxid, {
            type: 'SENT' as ArkTransaction['type'],
            amount: 50_000 + i,
            createdAt: 1_700_000_000_000 + i * 1000,
          }),
        ]),
      )
      usdcSwaps.push({
        id: `swap-${i}`,
        direction: 'toUsdc',
        createdAt: 1_700_000_000_000 + i * 1000,
        updatedAt: 1_700_000_010_000 + i * 1000,
        sourceAmount: String(50_000 + i),
        targetAmount: '50000000',
        status: 'serverclaimed',
        arkAddress: 'ark1test',
        arkadeTxid: swapTxid,
        funded: true,
      })
    }

    for (let i = 0; i < 150; i++) {
      const stakeTxid = `pred-stake-${i}`
      const payoutTxid = `pred-payout-${i}`
      activities.push(
        activity(`act:ps:${i}`, [
          arkTx(stakeTxid, {
            type: 'SENT' as ArkTransaction['type'],
            amount: 25_000,
            createdAt: 1_700_001_000_000 + i * 1000,
          }),
        ]),
        activity(`act:pp:${i}`, [
          arkTx(payoutTxid, {
            type: 'RECEIVED' as ArkTransaction['type'],
            amount: 47_500,
            createdAt: 1_700_002_000_000 + i * 1000,
          }),
        ]),
      )
      predictPositions.push(
        predictPos({
          id: `pos-${i}`,
          phase: 'settled',
          fundingTxid: stakeTxid,
          settleTxid: payoutTxid,
        }),
      )
    }

    const rows = activitiesToTxs(activities, { ...empty, usdcSwaps, predictPositions })
    // 150 collapsed USDC swaps + 150 Predict payouts (intermediate stakes superseded)
    expect(rows).toHaveLength(300)
    expect(rows.filter((r) => r.type === 'swap')).toHaveLength(150)
    expect(rows.filter((r) => r.predict?.role === 'payout')).toHaveLength(150)
  })

  it('tags Sovereign Options rows by exact txid before Predict fallback heuristics and distinguishes all 6 roles', () => {
    const baseSovereign = (overrides: Record<string, unknown> = {}) =>
      ({
        network: 'bitcoin' as const,
        rfqId: 'sov-1',
        desk: 'Desk',
        deskPubkey: '11'.repeat(32),
        validUntil: 1_700_000_060,
        side: 0 as const,
        kind: 0 as const,
        strike: '10000000',
        limit: '0',
        collateral: '1000000',
        premium: '25000',
        expiry: 1_700_100_000,
        deadline: 1_700_000_300,
        exit: 605_184,
        voidAfter: 86_400,
        fallbackDelay: 605_184,
        finalExitDelay: 691_200,
        writerPubkey: 'aa'.repeat(32),
        writerPkScript: `5120${'aa'.repeat(32)}`,
        holderPubkey: '11'.repeat(32),
        holderPkScript: `5120${'11'.repeat(32)}`,
        oraclePubkey: '33'.repeat(32),
        backupPubkey: '44'.repeat(32),
        intentAddress: 'ark1intent',
        vaultAddress: 'ark1vault',
        userAddress: 'ark1user',
        userPubkey: 'aa'.repeat(32),
        userPkScript: `5120${'aa'.repeat(32)}`,
        sendSats: '1000000',
        status: 'settled' as const,
        refundable: false,
        createdAt: 1_700_000_000,
        spotCents: '9000000',
        fundingTxid: '',
        fillTxid: '',
        refundTxid: '',
        vaultTxid: '',
        settleTxid: '',
        walletTxid: '',
        received: '',
        fixCents: '',
        unrolled: false,
        uri: '',
        notional: '1000000',
        ...overrides,
      }) as any

    const earnLock = arkTx('sov-earn-lock', {
      type: 'SENT' as ArkTransaction['type'],
      amount: 1_000_000,
      createdAt: 1_700_000_005_000,
    })
    const earnPremium = arkTx('sov-earn-fill', {
      type: 'RECEIVED' as ArkTransaction['type'],
      amount: 25_000,
      createdAt: 1_700_000_010_000,
    })
    const earnReturned = arkTx('sov-earn-settle', {
      type: 'RECEIVED' as ArkTransaction['type'],
      amount: 1_000_000,
      createdAt: 1_700_100_100_000,
    })
    // Same amount & timestamp as a Predict position without fundingTxid — Sovereign exact-txid MUST win!
    const protectCost = arkTx('sov-protect-cost', {
      type: 'SENT' as ArkTransaction['type'],
      amount: 25_000,
      createdAt: 1_700_000_020_000,
    })
    // Side-1 fill returning change to user MUST NOT be tagged `premium`!
    const protectFillChange = arkTx('sov-protect-fill', {
      type: 'RECEIVED' as ArkTransaction['type'],
      amount: 5_000,
      createdAt: 1_700_000_025_000,
    })
    const protectPayout = arkTx('sov-protect-settle', {
      type: 'RECEIVED' as ArkTransaction['type'],
      amount: 250_000,
      createdAt: 1_700_100_120_000,
    })
    const cancelRefund = arkTx('sov-cancel-refund', {
      type: 'RECEIVED' as ArkTransaction['type'],
      amount: 500_000,
      createdAt: 1_700_000_400_000,
    })

    const rows = activitiesToTxs(
      [
        activity('tx:el', [earnLock]),
        activity('tx:ep', [earnPremium]),
        activity('tx:er', [earnReturned]),
        activity('tx:pc', [protectCost]),
        activity('tx:pf', [protectFillChange]),
        activity('tx:pp', [protectPayout]),
        activity('tx:cr', [cancelRefund]),
      ],
      {
        ...empty,
        sovereignPositions: [
          baseSovereign({
            rfqId: 'earn-1',
            side: 0,
            kind: 0,
            status: 'settled',
            fundingTxid: 'sov-earn-lock',
            fillTxid: 'sov-earn-fill',
            settleTxid: 'sov-earn-settle',
          }),
          baseSovereign({
            rfqId: 'protect-1',
            side: 1,
            kind: 1,
            status: 'settled',
            fundingTxid: 'sov-protect-cost',
            fillTxid: 'sov-protect-fill',
            settleTxid: 'sov-protect-settle',
          }),
          baseSovereign({
            rfqId: 'cancel-1',
            side: 0,
            kind: 0,
            status: 'returned',
            refundTxid: 'sov-cancel-refund',
          }),
        ],
        predictPositions: [
          // Fallback Predict position with matching 25_000 sats stake & timestamp should NOT steal `sov-protect-cost`!
          predictPos({
            id: 'predict-heuristic',
            phase: 'filled',
            stakeSats: '25000',
            fundingTxid: undefined,
            settleTxid: undefined,
          }),
        ],
      },
    )

    const byId = new Map(rows.map((r) => [r.redeemTxid, r]))
    expect(byId.get('sov-earn-lock')?.sovereign?.role).toBe('lock')
    expect(byId.get('sov-earn-fill')?.sovereign?.role).toBe('premium')
    expect(byId.get('sov-earn-settle')?.sovereign?.role).toBe('returned')
    expect(byId.get('sov-protect-cost')?.sovereign?.role).toBe('cost')
    expect(byId.get('sov-protect-cost')?.predict).toBeUndefined()
    // Side-1 fill change stays untagged (never mislabeled as Options yield received).
    expect(byId.get('sov-protect-fill')?.sovereign).toBeUndefined()
    expect(byId.get('sov-protect-settle')?.sovereign?.role).toBe('payout')
    expect(byId.get('sov-cancel-refund')?.sovereign?.role).toBe('refund')
  })
})

describe('Borrow dollars rows', () => {
  const borrowPos = (over: Partial<NclPositionRecord> = {}): NclPositionRecord =>
    ({
      id: 'ncl-1',
      programVersion: 'ncl_v1',
      seriesId: 'series-1',
      symbol: 'NCL-20270326-K24000',
      network: 'bitcoin',
      deskUrl: 'https://desk.ncl.test',
      mmId: 'mm-a',
      payoutRail: 'btc',
      strike1Cents: '2400000',
      strike2Cents: '0',
      expiry: 1_709_000_000,
      longAssetId: `${'11'.repeat(32)}0001`,
      shortAssetId: `${'11'.repeat(32)}0002`,
      controlAssetId: `${'11'.repeat(32)}0000`,
      vaultAddress: 'ark1vault',
      mintAddress: 'ark1mint',
      genesisTxid: '11'.repeat(32),
      placeholderBurnTxid: '22'.repeat(32),
      bindTxids: ['33'.repeat(32)],
      genesisVaultPkScriptHex: `5120${'44'.repeat(32)}`,
      oracles: ['aa'.repeat(32), 'bb'.repeat(32), 'cc'.repeat(32)],
      backupPkA: 'dd'.repeat(32),
      backupPkB: 'ee'.repeat(32),
      emergencyDelay: 2_592_000,
      loanAmountCents: '100000',
      btcNotionalSats: '100000',
      payoutAmount: '48000',
      payoutAssetId: null,
      payoutPkScriptHex: `5120${'55'.repeat(32)}`,
      userPkHex: '66'.repeat(32),
      userPayoutKeyHex: '77'.repeat(32),
      intentAddress: 'ark1intent',
      intentPkScriptHex: `5120${'88'.repeat(32)}`,
      deadline: 1_700_000_180,
      exitDelay: 12_800,
      status: 'redeemed',
      createdAt: 1_700_000_000,
      updatedAt: 1_700_000_000,
      ...over,
    }) as NclPositionRecord

  it('labels the lock, dollars swap, BTC advance, early repayment, and maturity redemption by exact txid and swap id', () => {
    const lock = arkTx('ncl-lock', { type: 'SENT' as ArkTransaction['type'], amount: 100_000 })
    const back = arkTx('ncl-redeem', { amount: 30_000, createdAt: 1_709_000_100_000 })
    const early = arkTx('ncl2-exit', { amount: 40_000, createdAt: 1_705_000_000_000 })
    const bitcoinAdvance = arkTx('ncl2-fill', { amount: 48_000, createdAt: 1_700_000_050_000 })
    const unrelated = arkTx('other', { amount: 30_000, createdAt: 1_709_000_100_000 })
    const rows = activitiesToTxs(
      [
        activity('tx:l', [lock]),
        activity('tx:s', [back]),
        activity('tx:c', [early]),
        activity('tx:f', [bitcoinAdvance]),
        activity('tx:o', [unrelated]),
      ],
      {
        ...empty,
        usdcSwaps: [
          {
            id: 'satora-adv',
            direction: 'toUsdc',
            createdAt: 1_700_000_040_000,
            updatedAt: 1_700_000_060_000,
            sourceAmount: '48000',
            targetAmount: '1000000000',
            status: 'serverredeemed',
            arkAddress: 'ark1qholder',
            funded: true,
          } as UsdcSwapRecord,
        ],
        borrowPositions: [
          borrowPos({ fundingTxid: 'ncl-lock', swapId: 'satora-adv', redeemTxid: 'ncl-redeem' }),
          borrowPos({
            id: 'ncl-2',
            payoutRail: 'btc',
            status: 'exited',
            fillTxid: 'ncl2-fill',
            exitTxid: 'ncl2-exit',
          }),
        ],
      },
    )
    const byId = new Map(rows.map((r) => [r.redeemTxid, r]))
    expect(byId.get('ncl-lock')?.advance?.role).toBe('lock')
    expect(byId.get('ncl-redeem')?.advance?.role).toBe('returned')
    expect(byId.get('ncl2-exit')?.advance?.role).toBe('settledEarly')
    expect(byId.get('ncl2-fill')?.advance?.role).toBe('advance')
    expect(rows.find((r) => r.historyKey === 'usdc-swap:satora-adv')?.advance?.role).toBe('dollars')
    expect(byId.get('other')?.advance).toBeUndefined()
  })
})
