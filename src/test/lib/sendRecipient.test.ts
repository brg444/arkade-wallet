import { describe, expect, it } from 'vitest'
import { ArkNote } from '@arkade-os/sdk'
import { VerifyStatus } from '@branta-ops/branta'
import { brantaCard, classifySendRecipient, isPlainOnchainTypedRecipient } from '../../lib/sendRecipient'
import fixtures from '../fixtures.json'

describe('sendRecipient helpers', () => {
  it('classifies empty, ark, btc, bip21, invoice, arknote, lnurl, and lightning query URLs', () => {
    expect(classifySendRecipient('')).toEqual({ kind: 'empty' })
    expect(classifySendRecipient('https://example.com/pay?lightning=lnbc100n1test')).toEqual({
      kind: 'lightning_url',
      lightning: 'lnbc100n1test',
    })

    const ark = fixtures.lib.address.ark[0].address
    expect(classifySendRecipient(`  ${ark.toUpperCase()}  `)).toEqual({
      kind: 'ark',
      arkAddress: ark.toLowerCase(),
    })

    const btc = fixtures.lib.address.btc[0]
    expect(classifySendRecipient(btc)).toEqual({
      kind: 'btc_address',
      address: btc,
    })

    expect(classifySendRecipient(`bitcoin:${btc}?amount=0.001`)).toEqual({
      kind: 'bip21',
      cleaned: `bitcoin:${btc}?amount=0.001`,
    })

    const invoice = fixtures.lib.bolt11.invoice
    const parsedInvoice = classifySendRecipient(`lightning:${invoice}`)
    expect(parsedInvoice.kind).toBe('lightning_invoice')

    const note = new ArkNote(new Uint8Array(32).fill(5), 2_500).toString()
    expect(classifySendRecipient(note)).toEqual({
      kind: 'arknote',
      note,
      satoshis: 2_500,
    })

    expect(classifySendRecipient('alice@example.com')).toEqual({
      kind: 'lnurl',
      lnUrl: 'alice@example.com',
    })

    expect(classifySendRecipient('not-a-valid-recipient')).toEqual({ kind: 'invalid' })
  })

  it('distinguishes plain on-chain typed recipients from hybrid or Branta-tagged BIP21 URIs', () => {
    const btc = fixtures.lib.address.btc[0]
    const ark = fixtures.lib.address.ark[0].address
    expect(isPlainOnchainTypedRecipient(btc)).toBe(true)
    expect(isPlainOnchainTypedRecipient(`bitcoin:${btc}?amount=0.001`)).toBe(true)
    expect(isPlainOnchainTypedRecipient(`bitcoin:${btc}?ark=${ark}`)).toBe(false)
    expect(isPlainOnchainTypedRecipient(`bitcoin:${btc}?branta_id=1&branta_secret=abc`)).toBe(false)
  })

  it('only keeps https URLs on matched Branta cards', () => {
    expect(brantaCard({ status: VerifyStatus.Unknown, payments: [] } as never)).toBeNull()
    const card = brantaCard({
      status: VerifyStatus.Match,
      verifyUrl: 'javascript:alert(1)',
      payments: [
        {
          platform: 'Acme',
          platformLogoUrl: 'https://cdn.example/logo.png',
          platformLogoLightUrl: 'http://insecure.example/logo.png',
        },
      ],
    } as never)
    expect(card).toEqual({
      payment: {
        platform: 'Acme',
        platformLogoUrl: 'https://cdn.example/logo.png',
        platformLogoLightUrl: undefined,
      },
      verifyUrl: undefined,
    })
  })
})
