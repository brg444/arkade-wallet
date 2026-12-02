import { describe, expect, it, beforeEach } from 'vitest'
import {
  setMnemonic,
  getMnemonic,
  hasMnemonic,
  deriveNostrKeyFromMnemonic,
  deriveNostrBackupKeyFromMnemonic,
  needsMnemonicKdfUpgrade,
} from '../../lib/mnemonic'
import { PASSWORD_KDF_V2_PREFIX } from '../../lib/passwordCrypto'
import { MNEMONIC_STORAGE_KEY, NSEC_STORAGE_KEY } from '@/lib/storageKeys'
import { MnemonicIdentity, toXOnlySignerHex } from '@arkade-os/sdk'
import { getPublicKey } from 'nostr-tools'
import { hex } from '@scure/base'

const testMnemonic = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const testPassword = 'testpassword'

describe('mnemonic storage', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  describe('hasMnemonic', () => {
    it('should return false when no mnemonic is stored', () => {
      expect(hasMnemonic()).toBe(false)
    })

    it('should return true after storing a mnemonic', async () => {
      await setMnemonic(testMnemonic, testPassword)
      expect(hasMnemonic()).toBe(true)
    })
  })

  describe('setMnemonic / getMnemonic', () => {
    it('should encrypt, store, and decrypt a mnemonic', async () => {
      await setMnemonic(testMnemonic, testPassword)
      const result = await getMnemonic(testPassword)
      expect(result).toBe(testMnemonic)
    })

    it('should throw on wrong password', async () => {
      await setMnemonic(testMnemonic, testPassword)
      await expect(getMnemonic('wrongpassword')).rejects.toThrow()
    })

    it('should throw when no mnemonic is stored', async () => {
      await expect(getMnemonic(testPassword)).rejects.toThrow('No encrypted mnemonic found')
    })

    it('should remove private key when setting a new mnemonic', async () => {
      localStorage.setItem(NSEC_STORAGE_KEY, 'somekey')
      expect(localStorage.getItem(NSEC_STORAGE_KEY)).toBe('somekey')
      await setMnemonic(testMnemonic, testPassword)
      expect(localStorage.getItem(NSEC_STORAGE_KEY)).toBeNull()
    })
  })

  describe('deriveNostrKeyFromMnemonic', () => {
    it('should return a 32-byte key', () => {
      const key = deriveNostrKeyFromMnemonic(testMnemonic, false)
      expect(key).toBeInstanceOf(Uint8Array)
      expect(key.length).toBe(32)
    })

    it('should be deterministic', () => {
      const key1 = deriveNostrKeyFromMnemonic(testMnemonic, false)
      const key2 = deriveNostrKeyFromMnemonic(testMnemonic, false)
      expect(key1).toEqual(key2)
    })

    it('should produce different keys for mainnet vs testnet', () => {
      const mainnet = deriveNostrKeyFromMnemonic(testMnemonic, true)
      const testnet = deriveNostrKeyFromMnemonic(testMnemonic, false)
      expect(mainnet).not.toEqual(testnet)
    })

    it('should throw on invalid mnemonic', () => {
      expect(() => deriveNostrKeyFromMnemonic('invalid words here', false)).toThrow('Invalid mnemonic phrase')
    })

    // the p tag on backup events is config.pubkey, which comes from the identity
    it.each([true, false])('should match the wallet identity key (mainnet: %s)', async (isMainnet) => {
      const identity = MnemonicIdentity.fromMnemonic(testMnemonic, { isMainnet })
      const identityPubkey = toXOnlySignerHex(hex.encode(await identity.compressedPublicKey()))
      expect(getPublicKey(deriveNostrKeyFromMnemonic(testMnemonic, isMainnet))).toBe(identityPubkey)
    })
  })

  describe('deriveNostrBackupKeyFromMnemonic (#21) & PBKDF2 v2 (#20)', () => {
    it.each([true, false])(
      'derives a dedicated backup pubkey distinct from the wallet identity (mainnet: %s)',
      async (isMainnet) => {
        const identity = MnemonicIdentity.fromMnemonic(testMnemonic, { isMainnet })
        const identityPubkey = toXOnlySignerHex(hex.encode(await identity.compressedPublicKey()))
        const backupKey = deriveNostrBackupKeyFromMnemonic(testMnemonic, isMainnet)
        expect(backupKey).toHaveLength(32)
        expect(getPublicKey(backupKey)).not.toBe(identityPubkey)
      },
    )

    it('stores new password-encrypted mnemonics with the 600k pbkdf2v2 prefix and still decrypts legacy 100k blobs', async () => {
      await setMnemonic(testMnemonic, testPassword)
      expect(localStorage.getItem(MNEMONIC_STORAGE_KEY)?.startsWith(PASSWORD_KDF_V2_PREFIX)).toBe(true)
      expect(needsMnemonicKdfUpgrade()).toBe(false)

      // Synthesize a legacy 100,000-iteration raw base64 blob and verify backward-compatible decryption.
      const salt = crypto.getRandomValues(new Uint8Array(16))
      const iv = crypto.getRandomValues(new Uint8Array(12))
      const keyMat = await crypto.subtle.importKey('raw', new TextEncoder().encode(testPassword), 'PBKDF2', false, [
        'deriveKey',
      ])
      const key = await crypto.subtle.deriveKey(
        { name: 'PBKDF2', salt, iterations: 100_000, hash: 'SHA-256' },
        keyMat,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt'],
      )
      const encrypted = new Uint8Array(
        await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(testMnemonic)),
      )
      const combined = new Uint8Array(salt.length + iv.length + encrypted.length)
      combined.set(salt, 0)
      combined.set(iv, 16)
      combined.set(encrypted, 28)
      localStorage.setItem(MNEMONIC_STORAGE_KEY, btoa(String.fromCharCode(...combined)))

      expect(needsMnemonicKdfUpgrade()).toBe(true)
      await expect(getMnemonic(testPassword)).resolves.toBe(testMnemonic)
    })
  })
})
