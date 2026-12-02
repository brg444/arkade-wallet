import { MnemonicIdentity } from '@arkade-os/sdk'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { hex } from '@scure/base'
import { HDKey } from '@scure/bip32'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { formatUsd, formatUsdBalance, formatUsdc, parseUsdc, usdcToNumber } from '../../../lib/usdc/amount'
import {
  CCTP_TOKEN_MESSENGER_V2,
  USDC_SEND_NETWORKS,
  clearCctpFeeCache,
  computeCctpBridgeMaxFee,
  evmAddressToBytes32,
  isCrossChainNetwork,
  isDisallowedUsdcRecipient,
  quoteCctpBridgeFee,
  usdcSendNetwork,
  usdcSendNetworkByChainId,
} from '../../../lib/usdc/cctp'
import { USDC_ARBITRUM_ADDRESS } from '../../../lib/usdc/config'
import {
  clearUsdcSession,
  deriveSessionRootXprv,
  deriveUsdcSession,
  EVM_DERIVATION_PATH,
  getUsdcSession,
  isValidEvmAddress,
  setUsdcSessionFromMnemonic,
  toChecksumAddress,
} from '../../../lib/usdc/keys'
import { EncryptedSwapStorage } from '../../../lib/usdc/encryptedSwapStorage'
import {
  isSendableRecipient,
  parseEvmRecipientScan,
  parseScannedRecipient,
  usdcPrefillFromScan,
} from '../../../lib/usdc/recipient'

const testMnemonic = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const payee = '0x9858EfFD232B4033E47d90003D41EC34EcaEda94'
const baseUsdc = usdcSendNetwork('base').usdcAddress
const ethUsdc = usdcSendNetwork('ethereum').usdcAddress

describe('USD account amounts', () => {
  it('parses typed amounts into base units', () => {
    expect(parseUsdc('12')).toBe(BigInt(12_000_000))
    expect(parseUsdc('12.5')).toBe(BigInt(12_500_000))
    expect(parseUsdc('0.000001')).toBe(BigInt(1))
    expect(parseUsdc('.5')).toBe(BigInt(500_000))
    expect(parseUsdc('1,000.25')).toBe(BigInt(1_000_250_000))
  })

  it('refuses rather than rounds what is not an amount', () => {
    expect(parseUsdc('')).toBeUndefined()
    expect(parseUsdc('.')).toBeUndefined()
    expect(parseUsdc('1.0000001')).toBeUndefined()
    expect(parseUsdc('-1')).toBeUndefined()
    expect(parseUsdc('1e3')).toBeUndefined()
  })

  it('formats base units as dollars', () => {
    expect(formatUsdc(BigInt(12_500_000))).toBe('12.50')
    expect(formatUsdc(BigInt(1))).toBe('0.000001')
    expect(formatUsdc(BigInt(1_234_000_000))).toBe('1,234.00')
    expect(formatUsd(BigInt(12_500_000))).toBe('12.50 USD')
    expect(formatUsdBalance(BigInt(10_249_530))).toBe('10.24 USD')
    expect(formatUsdBalance(BigInt(999))).toBe('0.00 USD')
    expect(usdcToNumber(BigInt(2_500_000))).toBe(2.5)
  })
})

describe('USD account keys', () => {
  it('derives the standard BIP-44 Ethereum address for the seed', () => {
    expect(EVM_DERIVATION_PATH).toBe("m/44'/60'/0'/0/0")
    expect(deriveUsdcSession(testMnemonic).address).toBe(payee)
  })

  it.each([true, false])('shares its BIP-32 root with the Arkade wallet identity (mainnet %s)', async (isMainnet) => {
    const session = deriveUsdcSession(testMnemonic)
    const rootXprv = deriveSessionRootXprv(session)
    const root = HDKey.fromExtendedKey(rootXprv)
    const arkadeKey = root.derive(`m/86'/${isMainnet ? 0 : 1}'/0'/0/0`).privateKey!
    const identity = MnemonicIdentity.fromMnemonic(testMnemonic, { isMainnet })
    expect(hex.encode(secp256k1.getPublicKey(arkadeKey, true))).toBe(hex.encode(await identity.compressedPublicKey()))
  })

  it('matches the address Satora derives as its gasless depositor', async () => {
    const { Client } = await import('@lendasat/lendaswap-sdk-pure')
    const session = deriveUsdcSession(testMnemonic)
    const client = await Client.builder().withXprv(deriveSessionRootXprv(session)).build()
    expect(client.getEvmAddress()).toBe(session.address)
  })

  it('rejects an invalid mnemonic', () => {
    expect(() => deriveUsdcSession('not a real mnemonic')).toThrow()
  })

  it('keeps the session in memory only without storing rootXprv and wipes seed bytes on clear', () => {
    setUsdcSessionFromMnemonic(testMnemonic)
    const session = getUsdcSession()!
    expect(session.address).toBe(payee)
    expect('rootXprv' in session).toBe(false)
    const rootXprv = deriveSessionRootXprv(session)
    expect(JSON.stringify(localStorage)).not.toContain(rootXprv)
    clearUsdcSession()
    expect(getUsdcSession()).toBeUndefined()
    expect(session.privateKey.every((byte) => byte === 0)).toBe(true)
    expect(session.masterSeed.every((byte) => byte === 0)).toBe(true)
    expect(() => deriveSessionRootXprv(session)).toThrow()
  })

  it('seals Satora swap secretKey and preimage at rest in EncryptedSwapStorage', async () => {
    const { InMemorySwapStorage } = await import('@lendasat/lendaswap-sdk-pure')
    const rawInner = new InMemorySwapStorage()
    const key = new Uint8Array(32).fill(0x55)
    const encrypted = new EncryptedSwapStorage(rawInner, key)

    const secretKey = '11'.repeat(32)
    const preimage = '22'.repeat(32)
    await encrypted.store({
      version: 2,
      swapId: 'swap-enc-1',
      keyIndex: 0,
      response: {} as never,
      publicKey: '02' + '33'.repeat(32),
      preimage,
      preimageHash: '44'.repeat(32),
      secretKey,
      storedAt: 1,
      updatedAt: 1,
    })

    const rawStored = await rawInner.get('swap-enc-1')
    expect(rawStored?.secretKey).toMatch(/^enc1:/)
    expect(rawStored?.preimage).toMatch(/^enc1:/)
    expect(rawStored?.secretKey).not.toContain(secretKey)
    expect(rawStored?.preimage).not.toContain(preimage)

    const decrypted = await encrypted.get('swap-enc-1')
    expect(decrypted?.secretKey).toBe(secretKey)
    expect(decrypted?.preimage).toBe(preimage)
  })

  it('validates addresses and their EIP-55 checksum', () => {
    expect(toChecksumAddress(payee.toLowerCase())).toBe(payee)
    expect(isValidEvmAddress(payee)).toBe(true)
    expect(isValidEvmAddress(payee.toLowerCase())).toBe(true)
    expect(isValidEvmAddress('0x9858efFD232B4033E47d90003D41EC34EcaEda94')).toBe(false)
    expect(isValidEvmAddress('0x1234')).toBe(false)
    expect(isValidEvmAddress('ark1qq')).toBe(false)
  })
})

describe('USD send recipients', () => {
  it('reads a bare address and a plain ethereum: URI', () => {
    expect(parseScannedRecipient(` ${payee} `)).toEqual({ address: payee })
    expect(parseScannedRecipient(`ethereum:${payee}`)).toEqual({ address: payee })
    expect(parseScannedRecipient(`ethereum:${payee}@42161`)).toEqual({ address: payee, network: 'arbitrum' })
  })

  it('detects supported cross-chain networks from EIP-681 @chainId URIs', () => {
    expect(parseScannedRecipient(`ethereum:${payee}@1`)).toEqual({ address: payee, network: 'ethereum' })
    expect(parseScannedRecipient(`ethereum:${payee}@8453`)).toEqual({ address: payee, network: 'base' })
    expect(parseScannedRecipient(`ethereum:${payee}@10`)).toEqual({ address: payee, network: 'optimism' })
    expect(parseScannedRecipient(`ethereum:${payee}@137`)).toEqual({ address: payee, network: 'polygon' })
    expect(parseScannedRecipient(`ethereum:${payee}@43114`)).toEqual({ address: payee, network: 'avalanche' })
  })

  it('takes the payee, never the token contract, from a USDC payment request on any supported chain', () => {
    expect(
      parseScannedRecipient(`ethereum:${USDC_ARBITRUM_ADDRESS}@42161/transfer?address=${payee}&uint256=5000000`),
    ).toEqual({ address: payee, network: 'arbitrum', amountUnits: BigInt(5_000_000) })
    expect(parseScannedRecipient(`ethereum:${baseUsdc}@8453/transfer?address=${payee}&uint256=5000000`)).toEqual({
      address: payee,
      network: 'base',
      amountUnits: BigInt(5_000_000),
    })
    expect(parseScannedRecipient(`ethereum:${ethUsdc}@1/transfer?address=${payee}`)).toEqual({
      address: payee,
      network: 'ethereum',
    })
  })

  it('extracts EIP-681 uint256 amounts (plain and scientific) and ignores invalid amounts', () => {
    expect(parseScannedRecipient(`ethereum:${baseUsdc}@8453/transfer?ADDRESS=${payee}&UINT256=1.25e6`)).toEqual({
      address: payee,
      network: 'base',
      amountUnits: BigInt(1_250_000),
    })
    expect(parseScannedRecipient(`ethereum:${baseUsdc}@8453/transfer?address=${payee}&uint256=5e6`)).toEqual({
      address: payee,
      network: 'base',
      amountUnits: BigInt(5_000_000),
    })
    expect(parseScannedRecipient(`ethereum:${baseUsdc}@8453/transfer?address=${payee}&uint256=0`)).toEqual({
      address: payee,
      network: 'base',
    })
    expect(parseScannedRecipient(`ethereum:${baseUsdc}@8453/transfer?address=${payee}&uint256=1.5`)).toEqual({
      address: payee,
      network: 'base',
    })
    expect(parseScannedRecipient(`ethereum:${baseUsdc}@8453/transfer?address=${payee}&uint256=1e31`)).toEqual({
      address: payee,
      network: 'base',
    })
  })

  it('detects chain-prefixed EVM addresses', () => {
    expect(parseScannedRecipient(`base:${payee}`)).toEqual({ address: payee, network: 'base' })
    expect(parseScannedRecipient(`ARBITRUM:${payee}`)).toEqual({ address: payee, network: 'arbitrum' })
    expect(parseScannedRecipient(`polygon:${payee}`)).toEqual({ address: payee, network: 'polygon' })
  })

  it('classifies EVM / USDC scans separately from Bitcoin, Arkade, Lightning, and ArkNote payloads', () => {
    expect(parseEvmRecipientScan(payee)).toEqual({ address: payee })
    expect(parseEvmRecipientScan(`base:${payee}`)).toEqual({ address: payee, network: 'base' })
    expect(parseEvmRecipientScan(`ethereum:${baseUsdc}@8453/transfer?address=${payee}&uint256=12500000`)).toEqual({
      address: payee,
      network: 'base',
      amountUnits: BigInt(12_500_000),
    })
    expect(parseEvmRecipientScan(`ethereum:${payee}@56`)).toEqual({ error: 'network' })

    expect(parseEvmRecipientScan('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4')).toBeNull()
    expect(
      parseEvmRecipientScan(
        'bitcoin:?ark=tark1qplnj2gett9j483fchy6chaxn4y52c4g7n5djh9xua3ywdxw0ldatc3e9xcj9xpx0r5tmr0dgvu2f4s352muklg0tcxx0scnnkraajy9jgz4xl&assetid=abc&amount=10',
      ),
    ).toBeNull()
    expect(parseEvmRecipientScan('lightning:lnbc10u1p0test')).toBeNull()
    expect(parseEvmRecipientScan('alice@pay.example')).toBeNull()
    expect(
      parseEvmRecipientScan('arknoted5e23929b122982678e8bd8ded4338a4d611a2b7cb7d0f5e0c67c3139d87dec885'),
    ).toBeNull()
    expect(parseEvmRecipientScan('')).toBeNull()
    expect(parseEvmRecipientScan('0x1234')).toBeNull()
  })

  it('builds Send USD prefill payloads without thousands separators and surfaces scan errors', () => {
    expect(
      usdcPrefillFromScan({ address: payee, network: 'base', amountUnits: BigInt(1_250_500_000) }, 'Unsupported code'),
    ).toEqual({
      address: payee,
      network: 'base',
      amount: '1250.5',
    })
    expect(usdcPrefillFromScan({ address: payee }, 'Unsupported code')).toEqual({
      address: payee,
      network: undefined,
      amount: undefined,
    })
    expect(usdcPrefillFromScan({ error: 'network' }, 'Unsupported code')).toEqual({
      error: 'Unsupported code',
    })
  })

  it('refuses an unsupported chain, another token, a mismatched chain token, or an unsupported call', () => {
    expect(parseScannedRecipient(`ethereum:${payee}@56`)).toEqual({ error: 'network' })
    expect(parseScannedRecipient(`ethereum:${USDC_ARBITRUM_ADDRESS}@8453/transfer?address=${payee}`)).toEqual({
      error: 'token',
    })
    expect(
      parseScannedRecipient(`ethereum:0xdAC17F958D2ee523a2206206994597C13D831ec7@42161/transfer?address=${payee}`),
    ).toEqual({ error: 'token' })
    expect(parseScannedRecipient(`ethereum:${USDC_ARBITRUM_ADDRESS}@42161/approve?address=${payee}`)).toEqual({
      error: 'unsupported',
    })
    expect(parseScannedRecipient(`ethereum:${USDC_ARBITRUM_ADDRESS}@42161/transfer`)).toEqual({ error: 'unsupported' })
    expect(parseScannedRecipient('ethereum:vitalik.eth')).toEqual({ error: 'unsupported' })
  })

  it('never offers any USDC contract, TokenMessengerV2, or the zero address as a recipient', () => {
    expect(isSendableRecipient(payee)).toBe(true)
    expect(isSendableRecipient(USDC_ARBITRUM_ADDRESS)).toBe(false)
    expect(isSendableRecipient(USDC_ARBITRUM_ADDRESS.toLowerCase())).toBe(false)
    expect(isSendableRecipient(ethUsdc)).toBe(false)
    expect(isSendableRecipient(baseUsdc)).toBe(false)
    expect(isSendableRecipient(CCTP_TOKEN_MESSENGER_V2)).toBe(false)
    expect(isSendableRecipient('0x0000000000000000000000000000000000000000')).toBe(false)
    expect(isSendableRecipient('0x1234')).toBe(false)
  })
})

describe('Circle CCTP V2 multi-chain sends', () => {
  beforeEach(() => clearCctpFeeCache())
  afterEach(() => vi.unstubAllGlobals())

  it('registers Arbitrum plus all five Circle Forwarding EVM destinations', () => {
    expect(USDC_SEND_NETWORKS.map((net) => net.id)).toEqual([
      'arbitrum',
      'ethereum',
      'base',
      'optimism',
      'polygon',
      'avalanche',
    ])
    expect(usdcSendNetworkByChainId(42161)?.id).toBe('arbitrum')
    expect(usdcSendNetworkByChainId(1)?.id).toBe('ethereum')
    expect(usdcSendNetworkByChainId(8453)?.id).toBe('base')
    expect(usdcSendNetworkByChainId(10)?.id).toBe('optimism')
    expect(usdcSendNetworkByChainId(137)?.id).toBe('polygon')
    expect(usdcSendNetworkByChainId(43114)?.id).toBe('avalanche')
    expect(usdcSendNetworkByChainId(56)).toBeUndefined()
    expect(isCrossChainNetwork('arbitrum')).toBe(false)
    expect(isCrossChainNetwork('base')).toBe(true)
  })

  it('left-pads 20-byte EVM addresses into 32-byte CCTP words', () => {
    expect(evmAddressToBytes32(payee)).toBe('0x0000000000000000000000009858effd232b4033e47d90003d41ec34ecaeda94')
    expect(() => evmAddressToBytes32('0x1234')).toThrow()
  })

  it('blocks the zero address, TokenMessengerV2, and every network USDC contract as recipients', () => {
    expect(isDisallowedUsdcRecipient('0x0000000000000000000000000000000000000000')).toBe(true)
    expect(isDisallowedUsdcRecipient(CCTP_TOKEN_MESSENGER_V2)).toBe(true)
    for (const net of USDC_SEND_NETWORKS) {
      expect(isDisallowedUsdcRecipient(net.usdcAddress)).toBe(true)
    }
    expect(isDisallowedUsdcRecipient(payee)).toBe(false)
  })

  it('computes CCTP fast + forwarding maxFee from an IRIS entry with 25% protocol-fee buffer', () => {
    const maxFee = computeCctpBridgeMaxFee(
      { finalityThreshold: 1000, minimumFee: 1, forwardFee: { low: 150_000, med: 180_000, high: 200_000 } },
      BigInt(100_000_000),
      BigInt(250_000),
    )
    expect(maxFee).toBe(BigInt(212_525))
  })

  it('returns zero fee for Arbitrum without contacting IRIS', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    await expect(quoteCctpBridgeFee('arbitrum', BigInt(10_000_000))).resolves.toEqual({
      maxFee: BigInt(0),
      source: 'iris',
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('quotes live IRIS fees for cross-chain sends and caches per destination domain', async () => {
    const fetchMock = vi.fn<(url: string) => Promise<Response>>(async () => {
      return new Response(
        JSON.stringify([
          { finalityThreshold: 2000, minimumFee: 0, forwardFee: { low: 100_000, med: 120_000, high: 150_000 } },
          { finalityThreshold: 1000, minimumFee: 1.3, forwardFee: { low: 150_000, med: 200_000, high: 220_000 } },
        ]),
        { status: 200 },
      )
    })
    vi.stubGlobal('fetch', fetchMock)

    const first = await quoteCctpBridgeFee('base', BigInt(10_000_000))
    const second = await quoteCctpBridgeFee('base', BigInt(20_000_000))

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0][0])).toContain('/v2/burn/USDC/fees/3/6?forward=true')
    expect(first.source).toBe('iris')
    expect(second.source).toBe('iris')
    expect(second.maxFee).toBeGreaterThan(first.maxFee)
  })

  it('falls back to conservative baseline fees when IRIS is unreachable', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('network blocked')
      }),
    )

    const ethQuote = await quoteCctpBridgeFee('ethereum', BigInt(10_000_000))
    const baseQuote = await quoteCctpBridgeFee('base', BigInt(10_000_000))

    expect(ethQuote.source).toBe('fallback')
    expect(ethQuote.maxFee).toBeGreaterThanOrEqual(usdcSendNetwork('ethereum').defaultForwardingFee)
    expect(baseQuote.source).toBe('fallback')
    expect(baseQuote.maxFee).toBeGreaterThanOrEqual(usdcSendNetwork('base').defaultForwardingFee)
  })
})
