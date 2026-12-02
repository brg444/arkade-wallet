import { secp256k1 } from '@noble/curves/secp256k1.js'
import { keccak_256 } from '@noble/hashes/sha3.js'
import { hex } from '@scure/base'
import { HDKey } from '@scure/bip32'
import { mnemonicToSeedSync, validateMnemonic } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english'
import { forgetSatoraSession } from './swaps'

/**
 * The standard BIP-44 Ethereum path. Satora derives its gasless depositor key
 * from the same root at the same path, so the address that holds the USDC
 * balance is the one Satora funds swaps from and pays claims into, and any
 * Ethereum wallet can recover it from the seed in an emergency.
 */
export const EVM_DERIVATION_PATH = "m/44'/60'/0'/0/0"

export interface UsdcSession {
  /** EIP-55 checksummed address of the Arbitrum account. */
  address: string
  /** 32-byte secp256k1 key at {@link EVM_DERIVATION_PATH}. */
  privateKey: Uint8Array
  /** 64-byte BIP-39 master seed kept as wipeable bytes; xprv is derived lazily on demand. */
  masterSeed: Uint8Array
}

/** Derives the BIP-32 root xprv lazily for Satora without keeping an unwipeable string on the session. */
export const deriveSessionRootXprv = (session: UsdcSession): string => {
  if (session.masterSeed.length === 0 || session.masterSeed.every((byte) => byte === 0)) {
    throw new Error('USDC session seed is unavailable')
  }
  return HDKey.fromMasterSeed(session.masterSeed).privateExtendedKey
}

export const toChecksumAddress = (address: string): string => {
  const lower = address.toLowerCase().replace(/^0x/, '')
  const hash = hex.encode(keccak_256(new TextEncoder().encode(lower)))
  let out = '0x'
  for (let i = 0; i < lower.length; i++) {
    out += parseInt(hash[i], 16) >= 8 ? lower[i].toUpperCase() : lower[i]
  }
  return out
}

export const evmAddressFromPrivateKey = (privateKey: Uint8Array): string => {
  const uncompressed = secp256k1.getPublicKey(privateKey, false)
  const digest = keccak_256(uncompressed.slice(1))
  return toChecksumAddress(hex.encode(digest.slice(-20)))
}

/**
 * A plain EVM address: 20 hex bytes. All-lowercase and all-uppercase forms
 * carry no checksum and are accepted as typed; a mixed-case address must match
 * its EIP-55 checksum, which catches most single-character typos.
 */
export const isValidEvmAddress = (value: string): boolean => {
  if (!/^0x[0-9a-fA-F]{40}$/.test(value)) return false
  const body = value.slice(2)
  if (body === body.toLowerCase() || body === body.toUpperCase()) return true
  return toChecksumAddress(value) === value
}

export const deriveUsdcSession = (mnemonic: string): UsdcSession => {
  if (!validateMnemonic(mnemonic, wordlist)) throw new Error('Invalid mnemonic phrase')
  const masterSeed = new Uint8Array(mnemonicToSeedSync(mnemonic))
  const root = HDKey.fromMasterSeed(masterSeed)
  const derivedKey = root.derive(EVM_DERIVATION_PATH).privateKey
  if (!derivedKey) {
    masterSeed.fill(0)
    throw new Error('BIP32 derivation yielded no private key')
  }
  const privateKey = new Uint8Array(derivedKey)
  return { address: evmAddressFromPrivateKey(privateKey), privateKey, masterSeed }
}

// Memory only, like the Nostr backup key: set on unlock, dropped on lock and
// reset, never written to storage.
let session: UsdcSession | undefined
const listeners = new Set<(session: UsdcSession | undefined) => void>()

const wipeSession = (target: UsdcSession | undefined): void => {
  if (!target) return
  target.privateKey.fill(0)
  target.masterSeed.fill(0)
}

export const setUsdcSessionFromMnemonic = (mnemonic: string): void => {
  const next = deriveUsdcSession(mnemonic)
  // a session being replaced is wiped like one being cleared
  wipeSession(session)
  session = next
  listeners.forEach((listener) => listener(session))
}

export const clearUsdcSession = (): void => {
  wipeSession(session)
  session = undefined
  // the Satora client holds the same root; it goes with the session
  forgetSatoraSession()
  listeners.forEach((listener) => listener(undefined))
}

export const getUsdcSession = (): UsdcSession | undefined => session

export const onUsdcSession = (listener: (session: UsdcSession | undefined) => void): (() => void) => {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
