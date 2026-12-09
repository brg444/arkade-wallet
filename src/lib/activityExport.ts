import { activityStatus, satsDelta } from './balanceHistory'
import { contactAddressForActivity } from './contacts'
import type { Tx } from './types'

const HEADER = ['Date (UTC)', 'Type', 'Amount (sats)', 'Amount (BTC)', 'Status', 'Counterparty', 'Transaction ID']

/** A spreadsheet runs a cell that starts with one of these as a formula. */
const FORMULA_LEAD = /^[=+\-@\t\r]/

const cell = (value: string | number, text = false): string => {
  let out = String(value)
  if (text && FORMULA_LEAD.test(out)) out = `'${out}`
  return /[",\n\r]/.test(out) ? `"${out.replace(/"/g, '""')}"` : out
}

const kind = (tx: Tx): string =>
  tx.advance
    ? 'Get dollars'
    : tx.predict
      ? 'Prediction'
      : tx.sovereign
        ? 'Options'
        : tx.type === 'swap'
          ? 'Swap'
          : tx.type === 'exit'
            ? 'Exit'
            : tx.type === 'sent'
              ? 'Sent'
              : 'Received'

/**
 * Who the row paid: a send's destination, named when it is a contact. A receive
 * has none to give, since the Lightning address on it is the wallet's own.
 */
export function activityCounterparty(tx: Tx, contactName: (address: string) => string | undefined): string {
  if (tx.type !== 'sent') return ''
  const address = contactAddressForActivity(tx) ?? tx.destination
  return (address && contactName(address)) || address || ''
}

/**
 * Activity as CSV, newest first, one row per history row. The signed Bitcoin
 * amount is the change it made to the Bitcoin account; counterparties come from
 * the caller's contacts and are guarded against spreadsheet formulas.
 */
export function activityCsv(txs: Tx[], contactName: (address: string) => string | undefined = () => undefined): string {
  const rows = [...txs]
    .sort((a, b) => b.createdAt - a.createdAt)
    .map((tx) => {
      const sats = satsDelta(tx)
      const counterparty = activityCounterparty(tx, contactName)
      const txid = tx.explorable || tx.redeemTxid || tx.roundTxid || tx.boardingTxid || ''
      return [
        cell(tx.createdAt ? new Date(tx.createdAt * 1000).toISOString() : ''),
        cell(kind(tx)),
        cell(sats),
        cell((sats / 1e8).toFixed(8)),
        cell(activityStatus(tx)),
        cell(counterparty, true),
        cell(txid, true),
      ].join(',')
    })
  return [HEADER.join(','), ...rows].join('\r\n') + '\r\n'
}

/** Hands text to the browser as a file download. */
export function downloadText(filename: string, text: string, type = 'text/csv;charset=utf-8'): void {
  const url = URL.createObjectURL(new Blob([text], { type }))
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 0)
}
