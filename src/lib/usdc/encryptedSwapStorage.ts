import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'
import type { GetSwapResponse, StoredSwap, SwapStorage } from '@lendasat/lendaswap-sdk-pure'

const SEALED_FIELD_PREFIX = 'enc1:'
const STORAGE_HKDF_SALT = Uint8Array.from(new TextEncoder().encode('arkade-satora-swap-storage-v1'))
const STORAGE_HKDF_INFO = Uint8Array.from(new TextEncoder().encode('aes-256-gcm'))

const toBase64 = (bytes: Uint8Array): string => {
  let binary = ''
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
  return btoa(binary)
}

const fromBase64 = (encoded: string): Uint8Array<ArrayBuffer> => {
  const binary = atob(encoded)
  const out = new Uint8Array(new ArrayBuffer(binary.length))
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

const deriveStorageKey = async (privateKey: Uint8Array): Promise<CryptoKey> => {
  const raw = hkdf(sha256, Uint8Array.from(privateKey), STORAGE_HKDF_SALT, STORAGE_HKDF_INFO, 32)
  const keyBytes = new Uint8Array(new ArrayBuffer(32))
  keyBytes.set(raw)
  raw.fill(0)
  try {
    return await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-GCM', length: 256 }, false, [
      'encrypt',
      'decrypt',
    ])
  } finally {
    keyBytes.fill(0)
  }
}

const sealSecret = async (key: CryptoKey, value: string): Promise<string> => {
  if (!value || value.startsWith(SEALED_FIELD_PREFIX)) return value
  const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)))
  const plaintext = new TextEncoder().encode(value)
  const input = new Uint8Array(new ArrayBuffer(plaintext.byteLength))
  input.set(plaintext)
  const encrypted = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, input))
  const combined = new Uint8Array(iv.length + encrypted.length)
  combined.set(iv, 0)
  combined.set(encrypted, iv.length)
  return `${SEALED_FIELD_PREFIX}${toBase64(combined)}`
}

const unsealSecret = async (key: CryptoKey, value: string): Promise<string> => {
  if (!value || !value.startsWith(SEALED_FIELD_PREFIX)) return value
  const combined = fromBase64(value.slice(SEALED_FIELD_PREFIX.length))
  if (combined.length < 13) throw new Error('Corrupt encrypted swap secret')
  const iv = new Uint8Array(new ArrayBuffer(12))
  iv.set(combined.subarray(0, 12))
  const ciphertext = combined.slice(12)
  const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext)
  return new TextDecoder().decode(decrypted)
}

/**
 * Wraps Satora's `IdbSwapStorage` so per-swap secrets (`secretKey`, `preimage`)
 * are sealed with AES-256-GCM under a session-derived key held only while the
 * wallet is unlocked. Pre-existing plaintext records remain readable and are
 * sealed on the next write/update.
 */
export class EncryptedSwapStorage implements SwapStorage {
  private readonly inner: SwapStorage
  private readonly keyPromise: Promise<CryptoKey>

  constructor(inner: SwapStorage, privateKey: Uint8Array) {
    this.inner = inner
    this.keyPromise = deriveStorageKey(privateKey)
  }

  private async sealSwap(swap: StoredSwap): Promise<StoredSwap> {
    const key = await this.keyPromise
    const [secretKey, preimage] = await Promise.all([sealSecret(key, swap.secretKey), sealSecret(key, swap.preimage)])
    return { ...swap, secretKey, preimage }
  }

  private async unsealSwap(swap: StoredSwap): Promise<StoredSwap> {
    const key = await this.keyPromise
    const [secretKey, preimage] = await Promise.all([
      unsealSecret(key, swap.secretKey),
      unsealSecret(key, swap.preimage),
    ])
    return { ...swap, secretKey, preimage }
  }

  async get(swapId: string): Promise<StoredSwap | null> {
    const stored = await this.inner.get(swapId)
    return stored ? this.unsealSwap(stored) : null
  }

  async store(swap: StoredSwap): Promise<void> {
    await this.inner.store(await this.sealSwap(swap))
  }

  async update(swapId: string, response: GetSwapResponse): Promise<void> {
    const existing = await this.inner.get(swapId)
    if (
      existing &&
      (!existing.secretKey.startsWith(SEALED_FIELD_PREFIX) || !existing.preimage.startsWith(SEALED_FIELD_PREFIX))
    ) {
      await this.inner.store(await this.sealSwap({ ...existing, response, updatedAt: Date.now() }))
      return
    }
    await this.inner.update(swapId, response)
  }

  async delete(swapId: string): Promise<void> {
    await this.inner.delete(swapId)
  }

  async list(): Promise<string[]> {
    return this.inner.list()
  }

  async getAll(): Promise<StoredSwap[]> {
    const swaps = await this.inner.getAll()
    return Promise.all(swaps.map((swap) => this.unsealSwap(swap)))
  }

  async clear(): Promise<void> {
    await this.inner.clear()
  }
}
