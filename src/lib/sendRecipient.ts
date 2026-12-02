import { ArkNote, isValidArkAddress } from '@arkade-os/sdk'
import { isValidLnUrl } from '@arkade-os/lnurl-client'
import { VerifyStatus, type Payment, type VerifyResult } from '@branta-ops/branta'
import { isBTCAddress, isLightningInvoice, isURLWithLightningQueryString } from './address'
import { isArkNote } from './arknote'
import { decodeBip21, isBip21 } from './bip21'
import { decodeInvoice } from './bolt11'
import { consoleError } from './logs'

/** Spread before the one target a recipient sets, so the previous one cannot be paid instead. */
export const EMPTY_SEND_TARGET = {
  address: undefined,
  arkAddress: undefined,
  invoice: undefined,
  lnUrl: undefined,
  pendingLnSend: undefined,
} as const

// decodeBip21 ignores these, but the SDK can verify an on-chain URI that carries both;
// it matches decoded, lowercased names, so this must too
export const hasBrantaParams = (value: string): boolean => {
  const query = value.includes('?') ? value.slice(value.indexOf('?') + 1) : ''
  const names = new Set([...new URLSearchParams(query).keys()].map((name) => name.toLowerCase()))
  return names.has('branta_id') && names.has('branta_secret')
}

export const isPlainOnchainTypedRecipient = (value: string): boolean => {
  if (isBTCAddress(value)) return true
  if (!isBip21(value.toLowerCase())) return false

  try {
    const decoded = decodeBip21(value)
    return Boolean(
      decoded.address &&
        isBTCAddress(decoded.address) &&
        !decoded.arkAddress &&
        !decoded.invoice &&
        !decoded.lnUrl &&
        !decoded.assetId &&
        !hasBrantaParams(value),
    )
  } catch {
    return false
  }
}

const isHttpsUrl = (val: unknown): boolean => typeof val === 'string' && val.startsWith('https://')

// only a match earns the card; unknown, tampered and incomplete all show nothing
export const brantaCard = (result: VerifyResult): { payment: Payment; verifyUrl?: string } | null => {
  const payment = result.status === VerifyStatus.Match ? result.payments[0] : undefined
  if (!payment) return null
  return {
    payment: {
      ...payment,
      platformLogoUrl: isHttpsUrl(payment.platformLogoUrl) ? payment.platformLogoUrl : undefined,
      platformLogoLightUrl: isHttpsUrl(payment.platformLogoLightUrl) ? payment.platformLogoLightUrl : undefined,
    },
    verifyUrl: isHttpsUrl(result.verifyUrl) ? result.verifyUrl : undefined,
  }
}

export type ClassifiedSendRecipient =
  | { kind: 'empty' }
  | { kind: 'lightning_url'; lightning: string }
  | { kind: 'bip21'; cleaned: string }
  | { kind: 'ark'; arkAddress: string }
  | { kind: 'lightning_invoice'; invoice: string; satoshis: number }
  | { kind: 'btc_address'; address: string }
  | { kind: 'arknote'; note: string; satoshis: number }
  | { kind: 'lnurl'; lnUrl: string }
  | { kind: 'error'; errorKey: 'send.unableToDecodeInvoice' | 'send.invoiceMustHaveAmount' }
  | { kind: 'invalid' }

/**
 * Pure classification of a raw SendForm recipient string into its target rail.
 * Keeps recipient parsing testable and decoupled from React component state.
 */
export const classifySendRecipient = (recipient: string): ClassifiedSendRecipient => {
  if (!recipient) return { kind: 'empty' }
  const trimmedRecipient = recipient.trim()
  const cleanedRecipient = trimmedRecipient.replace(/^lightning:/i, '')
  const lowerCaseData = cleanedRecipient.toLowerCase()

  if (isURLWithLightningQueryString(recipient)) {
    const lightning = new URL(recipient).searchParams.get('lightning')
    if (lightning) return { kind: 'lightning_url', lightning }
  }
  if (isBip21(lowerCaseData)) {
    return { kind: 'bip21', cleaned: cleanedRecipient }
  }
  if (isValidArkAddress(lowerCaseData)) {
    return { kind: 'ark', arkAddress: lowerCaseData }
  }
  if (isLightningInvoice(lowerCaseData)) {
    let satoshis = 0
    try {
      satoshis = decodeInvoice(lowerCaseData).amountSats
    } catch {
      return { kind: 'error', errorKey: 'send.unableToDecodeInvoice' }
    }
    if (!satoshis) return { kind: 'error', errorKey: 'send.invoiceMustHaveAmount' }
    return { kind: 'lightning_invoice', invoice: lowerCaseData, satoshis }
  }
  if (isBTCAddress(recipient)) {
    return { kind: 'btc_address', address: recipient }
  }
  if (isArkNote(lowerCaseData)) {
    try {
      const { value } = ArkNote.fromString(recipient)
      return { kind: 'arknote', note: recipient, satoshis: value }
    } catch (err) {
      consoleError(err, 'error parsing ark note')
    }
  }
  if (isValidLnUrl(lowerCaseData)) {
    return { kind: 'lnurl', lnUrl: lowerCaseData }
  }
  return { kind: 'invalid' }
}
