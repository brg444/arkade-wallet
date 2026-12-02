import { HDKey } from '@scure/bip32'
import { mnemonicToSeedSync, validateMnemonic } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english'
import { defaultPassword } from './constants'
import { decryptWithDeviceKey, encryptWithDeviceKey, isDeviceKeyCiphertext } from './deviceKey'
import { decryptWithPassword, encryptWithPassword, isLegacyPbkdf2Ciphertext } from './passwordCrypto'
import { MNEMONIC_STORAGE_KEY, NSEC_STORAGE_KEY } from './storageKeys'

export const hasMnemonic = (): boolean => {
  return localStorage.getItem(MNEMONIC_STORAGE_KEY) !== null
}

export const isLegacyEncryptedMnemonic = (): boolean => {
  const stored = localStorage.getItem(MNEMONIC_STORAGE_KEY)
  return stored !== null && !isDeviceKeyCiphertext(stored)
}

export const needsMnemonicKdfUpgrade = (): boolean => {
  return isLegacyPbkdf2Ciphertext(localStorage.getItem(MNEMONIC_STORAGE_KEY))
}

export const setMnemonic = async (mnemonic: string, password: string): Promise<void> => {
  const bytes = new TextEncoder().encode(mnemonic)
  const encrypted =
    password === defaultPassword ? await encryptWithDeviceKey(bytes) : await encryptWithPassword(bytes, password)
  localStorage.setItem(MNEMONIC_STORAGE_KEY, encrypted)
  localStorage.removeItem(NSEC_STORAGE_KEY)
}

/** Drops whatever secret an abandoned attempt left behind, so it cannot be read back as another wallet's. */
export const forgetStoredSecret = (): void => {
  localStorage.removeItem(MNEMONIC_STORAGE_KEY)
  localStorage.removeItem(NSEC_STORAGE_KEY)
}

export const getMnemonic = async (password: string): Promise<string> => {
  const encrypted = localStorage.getItem(MNEMONIC_STORAGE_KEY)
  if (!encrypted) throw new Error('No encrypted mnemonic found')
  if (isDeviceKeyCiphertext(encrypted)) {
    if (password !== defaultPassword) throw new Error('Invalid password')
    return new TextDecoder().decode(await decryptWithDeviceKey(encrypted))
  }
  return new TextDecoder().decode(await decryptWithPassword(encrypted, password))
}

/**
 * Legacy Nostr backup key at BIP86 Taproot path (m/86'/coinType'/0'/0/0).
 * Kept strictly for reading older backups published before key separation;
 * new backups use {@link deriveNostrBackupKeyFromMnemonic}.
 */
export const deriveNostrKeyFromMnemonic = (mnemonic: string, isMainnet: boolean): Uint8Array => {
  if (!validateMnemonic(mnemonic, wordlist)) {
    throw new Error('Invalid mnemonic phrase')
  }
  const seed = mnemonicToSeedSync(mnemonic)
  const masterNode = HDKey.fromMasterSeed(seed)
  const coinType = isMainnet ? 0 : 1
  const derived = masterNode.derive(`m/86'/${coinType}'/0'`).deriveChild(0).deriveChild(0)
  if (!derived.privateKey) throw new Error('BIP32 derivation yielded no private key')
  return derived.privateKey
}

/**
 * Dedicated Nostr backup key at NIP-06 path (m/44'/1237'/coinType'/0/0),
 * separated from the wallet's BIP86 Arkade/Bitcoin identity key so relay
 * observers cannot link Nostr backup events to wallet addresses.
 */
export const deriveNostrBackupKeyFromMnemonic = (mnemonic: string, isMainnet: boolean): Uint8Array => {
  if (!validateMnemonic(mnemonic, wordlist)) {
    throw new Error('Invalid mnemonic phrase')
  }
  const seed = mnemonicToSeedSync(mnemonic)
  const masterNode = HDKey.fromMasterSeed(seed)
  const account = isMainnet ? 0 : 1
  const derived = masterNode.derive(`m/44'/1237'/${account}'/0/0`)
  if (!derived.privateKey) throw new Error('BIP32 derivation yielded no private key')
  return derived.privateKey
}
