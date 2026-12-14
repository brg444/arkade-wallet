import { keccak_256 } from '@noble/hashes/sha3.js'
import { concatBytes, hexToBytes } from './bytes'

export const DIA_SCALE = 10n ** 16n
export const DIA_HALF = DIA_SCALE / 2n
/** `0x10 ||` compressed secp256k1 key of the pinned DIA Lasernet signer. */
export const DIA_PUBKEY = hexToBytes('100211ee120bca9f272034d98b1b026bb4ab735ebeb5da8be6a69bf7ee0ea24cfd48')

const DIA_DOMAIN = hexToBytes('f57d55f057fd4aba6b1a7f8bccb6a3e826cf71fd34971f22a39d7ffd6e620fb3')
const DIA_TYPEHASH = hexToBytes('24e574fa7512cc24e9109b981256e33759d91bc2ee9b74a2bf633e013c0620b5')
const DIA_INTENT_TYPE = hexToBytes('ef9b6324ed493183babb66ed98fcf36e9bcb0243ae4c5a29fcd99184b08f1899')
const DIA_VERSION = hexToBytes('e6bbd6277e1bf288eed5e8d1780f9a50b239e86b153736bceebccf4ea79d90b3')
const DIA_SYMBOL = hexToBytes('ee62665949c883f9e0f6f002eac32e00bd59dfe6c34e92a91c37d6a8322d6489')
const DIA_SOURCE = hexToBytes('f5a695b63ab16fd8278cb1cf7d29f274a9574b64e0b894750e08c990fc8891bc')

export function abiWord(value: bigint): Uint8Array {
  if (value < 0n || value >= 1n << 255n) throw new Error('abi word')
  const out = new Uint8Array(32)
  let rest = value
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(rest & 0xffn)
    rest >>= 8n
  }
  return out
}

export function diaIntentDigest(intent: {
  price: bigint
  time: number
  nonce: bigint
  intentExpiry: number
}): Uint8Array {
  const body = concatBytes(
    DIA_TYPEHASH,
    DIA_INTENT_TYPE,
    DIA_VERSION,
    abiWord(1050n),
    abiWord(intent.nonce),
    abiWord(BigInt(intent.intentExpiry)),
    DIA_SYMBOL,
    abiWord(intent.price),
    abiWord(BigInt(intent.time)),
    DIA_SOURCE,
  )
  return keccak_256(concatBytes(Uint8Array.of(0x19, 0x01), DIA_DOMAIN, keccak_256(body)))
}
