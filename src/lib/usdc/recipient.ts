import { formatUsdc } from './amount'
import { isDisallowedUsdcRecipient, usdcSendNetwork, usdcSendNetworkByChainId, type UsdcSendNetworkId } from './cctp'
import { isValidEvmAddress } from './keys'

export type ScannedRecipient =
  | { address: string; network?: UsdcSendNetworkId; amountUnits?: bigint }
  /** `network`: the code asks for an unsupported chain. `token`: it asks for a token
   * other than native USDC on that chain. `unsupported`: a contract call this wallet does not make. */
  | { error: 'network' | 'token' | 'unsupported' }

export interface UsdcScanPrefill {
  address?: string
  network?: UsdcSendNetworkId
  amount?: string
  error?: string
}

const BARE_EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/
const CHAIN_PREFIX_RE = /^(arbitrum|base|optimism|polygon|avalanche):(0x[0-9a-fA-F]{40})$/i

const getParamCaseInsensitive = (query: string | undefined, name: string): string | null => {
  if (!query) return null
  const lower = name.toLowerCase()
  for (const [key, value] of new URLSearchParams(query)) {
    if (key.toLowerCase() === lower) return value
  }
  return null
}

/**
 * Parses an EIP-681 `uint256` token-amount parameter (plain integer or scientific
 * integer notation like `5e6` / `1.5e6`) into positive USDC base units.
 * Returns undefined for zero, negative, fractional-sub-unit, or malformed values.
 */
const parseEip681Uint256 = (raw: string | null): bigint | undefined => {
  if (!raw) return undefined
  const value = raw.trim()
  if (/^\d+$/.test(value)) {
    const units = BigInt(value)
    return units > 0n ? units : undefined
  }
  const sci = value.match(/^(\d+)(?:\.(\d+))?[eE]\+?(\d+)$/)
  if (!sci) return undefined
  const [, whole, frac = '', expText] = sci
  const exp = Number(expText)
  if (!Number.isSafeInteger(exp) || exp > 30) return undefined
  if (frac.length > exp) {
    // Only exact integer base units are valid; non-zero trailing decimals past exp are rejected.
    if (!/^0*$/.test(frac.slice(exp))) return undefined
    const units = BigInt(`${whole}${frac.slice(0, exp)}`)
    return units > 0n ? units : undefined
  }
  const units = BigInt(`${whole}${frac}${'0'.repeat(exp - frac.length)}`)
  return units > 0n ? units : undefined
}

/**
 * Reads the recipient (and optional network / amount) out of a scanned code:
 * a bare address, a chain-prefixed address (`base:0x…`), or an EIP-681 `ethereum:` URI.
 *
 * In a token payment request (`ethereum:<token>@<chain>/transfer?address=<to>&uint256=<units>`)
 * the address after `ethereum:` is the token contract, not the payee. Taking it
 * as the recipient would send the money to the USDC contract itself, where it
 * is gone for good, so the URI is parsed properly: the payee comes from the
 * `address` parameter, the token must be native USDC on that chain, and a code
 * that names an unsupported chain is refused rather than quietly paid elsewhere.
 */
export const parseScannedRecipient = (data: string): ScannedRecipient => {
  const text = data.trim()
  const chainPrefix = text.match(CHAIN_PREFIX_RE)
  if (chainPrefix) {
    return { address: chainPrefix[2], network: chainPrefix[1].toLowerCase() as UsdcSendNetworkId }
  }
  if (!/^ethereum:/i.test(text)) return { address: text }

  const match = text.match(/^ethereum:(?:pay-)?(0x[0-9a-fA-F]{40})(?:@(\d+))?(?:\/([A-Za-z0-9_]+))?(?:\?(.*))?$/i)
  if (!match) return { error: 'unsupported' }
  const [, target, chainId, fn, query] = match
  const network = chainId !== undefined ? usdcSendNetworkByChainId(Number(chainId)) : undefined
  if (chainId !== undefined && !network) return { error: 'network' }
  if (!fn) return network ? { address: target, network: network.id } : { address: target }
  if (fn !== 'transfer') return { error: 'unsupported' }
  const expectedNet = network ?? usdcSendNetwork('arbitrum')
  if (target.toLowerCase() !== expectedNet.usdcAddress.toLowerCase()) return { error: 'token' }
  const payee = getParamCaseInsensitive(query, 'address')
  if (!payee || !BARE_EVM_ADDRESS_RE.test(payee)) return { error: 'unsupported' }
  const amountUnits = parseEip681Uint256(getParamCaseInsensitive(query, 'uint256'))
  return {
    address: payee,
    ...(network ? { network: network.id } : {}),
    ...(amountUnits !== undefined ? { amountUnits } : {}),
  }
}

/**
 * Classifies a scanned QR payload when it clearly targets an EVM / USDC rail
 * (`ethereum:` URI, supported chain prefix like `base:0x…`, or a 20-byte `0x`
 * address). Returns `null` for non-EVM payloads (Bitcoin, Arkade, Lightning,
 * ArkNotes, LNURL, etc.) so multi-rail scanners route those to BTC/Arkade Send.
 */
export const parseEvmRecipientScan = (data: string): ScannedRecipient | null => {
  const text = data.trim()
  if (!text) return null
  if (/^ethereum:/i.test(text) || CHAIN_PREFIX_RE.test(text) || BARE_EVM_ADDRESS_RE.test(text)) {
    return parseScannedRecipient(text)
  }
  return null
}

/** Converts a parsed EVM scan result into prefill fields for the Send USD screen. */
export const usdcPrefillFromScan = (scanned: ScannedRecipient, unsupportedMessage: string): UsdcScanPrefill => {
  if ('error' in scanned) return { error: unsupportedMessage }
  return {
    address: scanned.address,
    network: scanned.network,
    amount: scanned.amountUnits !== undefined ? formatUsdc(scanned.amountUnits, 0).replace(/,/g, '') : undefined,
  }
}

/**
 * An address USDC can sensibly be sent to: well formed, and neither a known
 * USDC contract, Circle's CCTP TokenMessenger, nor the zero address, any of
 * which would swallow a transfer for good.
 */
export const isSendableRecipient = (address: string): boolean => {
  if (!isValidEvmAddress(address)) return false
  return !isDisallowedUsdcRecipient(address)
}
