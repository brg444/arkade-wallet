import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { getPublicKey, nip19 } from 'nostr-tools'
import { defaultPassword } from './constants'
import { decryptWithDeviceKey, encryptWithDeviceKey, isDeviceKeyCiphertext } from './deviceKey'
import { decryptWithPassword, encryptWithPassword, isLegacyPbkdf2Ciphertext } from './passwordCrypto'
import { MNEMONIC_STORAGE_KEY, NSEC_STORAGE_KEY } from './storageKeys'

const NOSTR_BACKUP_HKDF_SALT = Uint8Array.from(new TextEncoder().encode('arkade-nostr-backup-v1'))
const NOSTR_BACKUP_HKDF_INFO = Uint8Array.from(new TextEncoder().encode('nsec'))

/** Derives a dedicated Nostr backup key from an nsec private key via HKDF-SHA256. */
export const deriveNostrBackupKeyFromPrivateKey = (privateKey: Uint8Array): Uint8Array => {
  if (invalidPrivateKey(privateKey)) throw new Error('Invalid private key')
  return hkdf(sha256, Uint8Array.from(privateKey), NOSTR_BACKUP_HKDF_SALT, NOSTR_BACKUP_HKDF_INFO, 32)
}

export const invalidPrivateKey = (key: Uint8Array): string => {
  if (key.length === 0) return ''
  if (key.length !== 32) return 'Invalid length: private key must be 32 bytes'
  return ''
}

export const invalidNpub = (npub: string): string => {
  if (!npub) return 'Please enter a npub'
  if (!/^npub/.test(npub)) return 'Invalid prefix: must start with npub'
  if (npub.length !== 63) return 'Invalid length: npub must be 63 characters'
  try {
    nip19.decode(npub)
  } catch {
    return 'Unable to validate npub format'
  }
  return ''
}

export const nsecToPrivateKey = (nsec: string): Uint8Array => {
  const { type, data } = nip19.decode(nsec)
  if (type !== 'nsec') throw 'Invalid nsec format'
  return data
}

export const privateKeyToNsec = (privateKey: Uint8Array): string => {
  if (invalidPrivateKey(privateKey)) throw 'Invalid private key'
  return nip19.nsecEncode(privateKey)
}

export const privateKeyToNpub = (privateKey: Uint8Array): string => {
  if (invalidPrivateKey(privateKey)) throw 'Invalid private key'
  return nip19.npubEncode(getPublicKey(privateKey))
}

export const isLegacyEncryptedPrivateKey = (): boolean => {
  const stored = getEncryptedPrivateKey()
  return stored !== null && !isDeviceKeyCiphertext(stored)
}

export const needsPrivateKeyKdfUpgrade = (): boolean => {
  return isLegacyPbkdf2Ciphertext(getEncryptedPrivateKey())
}

export const getPrivateKey = async (password: string): Promise<Uint8Array> => {
  const encryptedPrivateKey = getEncryptedPrivateKey()
  if (!encryptedPrivateKey) throw new Error('No encrypted private key found')
  if (isDeviceKeyCiphertext(encryptedPrivateKey)) {
    if (password !== defaultPassword) throw new Error('Invalid password')
    return decryptWithDeviceKey(encryptedPrivateKey)
  }
  return decryptWithPassword(encryptedPrivateKey, password)
}

export const setPrivateKey = async (privateKey: Uint8Array, password: string): Promise<void> => {
  try {
    const encryptedPrivateKey =
      password === defaultPassword
        ? await encryptWithDeviceKey(privateKey)
        : await encryptWithPassword(privateKey, password)
    storeEncryptedPrivateKey(encryptedPrivateKey)
    localStorage.removeItem(MNEMONIC_STORAGE_KEY)
  } catch (error) {
    console.error('Failed to encrypt and store private key:', error)
    throw new Error('Failed to set private key')
  }
}

export const isValidPassword = async (password: string): Promise<boolean> => {
  try {
    if (localStorage.getItem(MNEMONIC_STORAGE_KEY)) {
      const { getMnemonic } = await import('./mnemonic')
      await getMnemonic(password)
      return true
    }
    await getPrivateKey(password)
    return true
  } catch {
    return false
  }
}

export const noUserDefinedPassword = async (): Promise<boolean> => {
  return await isValidPassword(defaultPassword)
}

const storeEncryptedPrivateKey = (encryptedPrivateKey: string): void => {
  try {
    localStorage.setItem(NSEC_STORAGE_KEY, encryptedPrivateKey)
  } catch (error) {
    console.error('Failed to store encrypted private key:', error)
    throw new Error('Failed to store encrypted private key')
  }
}

const getEncryptedPrivateKey = (): string | null => {
  try {
    return localStorage.getItem(NSEC_STORAGE_KEY)
  } catch (error) {
    console.error('Failed to retrieve encrypted private key:', error)
    return null
  }
}
