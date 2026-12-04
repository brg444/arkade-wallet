import { describe, expect, it } from 'vitest'
import { activityCsv } from '../../lib/activityExport'
import type { Tx } from '../../lib/types'

const tx = (type: string, amount: number, atS: number, extra: Partial<Tx> = {}): Tx => ({
  amount,
  boardingTxid: '',
  createdAt: atS,
  explorable: undefined,
  preconfirmed: false,
  redeemTxid: '',
  roundTxid: '',
  settled: true,
  type,
  ...extra,
})

describe('activityCsv', () => {
  it('writes a header and one row per transaction, newest first, with signed amounts', () => {
    const csv = activityCsv([
      tx('received', 150_000, 1_700_000_000, { redeemTxid: 'aa' }),
      tx('sent', 2_000, 1_700_000_100, { explorable: 'bb', settled: false }),
    ])
    const lines = csv.trim().split('\r\n')
    expect(lines[0]).toBe('Date (UTC),Type,Amount (sats),Amount (BTC),Status,Counterparty,Transaction ID')
    expect(lines[1]).toBe('2023-11-14T22:15:00.000Z,Sent,-2000,-0.00002000,Pending,,bb')
    expect(lines[2]).toBe('2023-11-14T22:13:20.000Z,Received,150000,0.00150000,Settled,,aa')
  })

  it('names counterparties from contacts and quotes commas', () => {
    const csv = activityCsv([tx('sent', 1, 1, { destination: 'ark1x' })], (a) =>
      a === 'ark1x' ? 'Doe, Jane' : undefined,
    )
    expect(csv).toContain(',"Doe, Jane",')
  })

  it('says where pending, refunded and cancelled rows stand rather than calling them settled', () => {
    const csv = activityCsv([
      tx('sent', 1, 3, { lnSwap: { outcome: 'pending' } }),
      tx('sent', 1, 2, { lnSwap: { outcome: 'refunded' } }),
      tx('swap', 0, 1, { assetSwap: { fromAssetId: 'btc', fromTicker: 'sats', toTicker: 'USD', status: 'cancelled' } }),
    ])
    const status = csv
      .trim()
      .split('\r\n')
      .slice(1)
      .map((line) => line.split(',')[4])
    expect(status).toEqual(['Pending', 'Refunded', 'Cancelled'])
  })

  it('leaves a receive without a counterparty, since its Lightning address is the wallet’s own', () => {
    const csv = activityCsv([tx('received', 1, 1, { lnurl: { address: 'me@arkade.money' } })])
    expect(csv).not.toContain('me@arkade.money')
  })

  it('names a Lightning address send from its contact', () => {
    const csv = activityCsv([tx('sent', 1, 1, { lnurl: { address: 'alice@getalby.com' } })], (a) =>
      a === 'alice@getalby.com' ? 'Alice' : undefined,
    )
    expect(csv).toContain(',Alice,')
  })

  it('keeps a counterparty from running as a spreadsheet formula', () => {
    const csv = activityCsv([tx('sent', 1, 1, { destination: 'x' })], () => '=HYPERLINK("http://evil")')
    expect(csv).toContain(`"'=HYPERLINK(""http://evil"")"`)
  })
})
