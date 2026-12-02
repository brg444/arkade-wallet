import { isDeviceKeyCiphertext } from './deviceKey'

/** Prefix identifying PBKDF2-SHA256 600,000-iteration AES-256-GCM ciphertexts. */
export const PASSWORD_KDF_V2_PREFIX = 'pbkdf2v2:'
export const PBKDF2_ITERATIONS_V2 = 600_000
export const PBKDF2_ITERATIONS_LEGACY = 100_000
export const MIN_USER_PASSWORD_LENGTH = 8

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

const deriveAesGcmKey = async (
  password: string,
  salt: Uint8Array<ArrayBuffer>,
  iterations: number,
  usage: KeyUsage,
): Promise<CryptoKey> => {
  const keyMaterial = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, [
    'deriveKey',
  ])
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    [usage],
  )
}

export const isLegacyPbkdf2Ciphertext = (value: string | null | undefined): boolean =>
  typeof value === 'string' &&
  value.length > 0 &&
  !isDeviceKeyCiphertext(value) &&
  !value.startsWith(PASSWORD_KDF_V2_PREFIX)

export const encryptWithPassword = async (plaintext: Uint8Array, password: string): Promise<string> => {
  const salt = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(16)))
  const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)))
  const key = await deriveAesGcmKey(password, salt, PBKDF2_ITERATIONS_V2, 'encrypt')

  const input = new Uint8Array(new ArrayBuffer(plaintext.byteLength))
  input.set(plaintext)
  const encrypted = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, input))

  const combined = new Uint8Array(salt.length + iv.length + encrypted.length)
  combined.set(salt, 0)
  combined.set(iv, salt.length)
  combined.set(encrypted, salt.length + iv.length)
  return `${PASSWORD_KDF_V2_PREFIX}${toBase64(combined)}`
}

export const decryptWithPassword = async (payload: string, password: string): Promise<Uint8Array> => {
  const isV2 = payload.startsWith(PASSWORD_KDF_V2_PREFIX)
  const encoded = isV2 ? payload.slice(PASSWORD_KDF_V2_PREFIX.length) : payload
  const combined = fromBase64(encoded)
  if (combined.length < 29) throw new Error('Corrupt encrypted secret')

  const salt = new Uint8Array(new ArrayBuffer(16))
  salt.set(combined.subarray(0, 16))
  const iv = new Uint8Array(new ArrayBuffer(12))
  iv.set(combined.subarray(16, 28))
  const ciphertext = combined.slice(28)

  const iterations = isV2 ? PBKDF2_ITERATIONS_V2 : PBKDF2_ITERATIONS_LEGACY
  const key = await deriveAesGcmKey(password, salt, iterations, 'decrypt')
  const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext)
  return new Uint8Array(decrypted)
}
