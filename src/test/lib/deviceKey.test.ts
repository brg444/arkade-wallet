import { readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defaultPassword } from '../../lib/constants'
import { DEVICE_KEY_PREFIX, deleteDeviceKey, isDeviceKeyCiphertext } from '../../lib/deviceKey'
import { getMnemonic, isLegacyEncryptedMnemonic, setMnemonic } from '../../lib/mnemonic'
import { getPrivateKey, isValidPassword, noUserDefinedPassword, setPrivateKey } from '../../lib/privateKey'
import { MNEMONIC_STORAGE_KEY, NSEC_STORAGE_KEY } from '../../lib/storageKeys'

const SAMPLE_MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'

const decryptLegacyPbkdf2 = async (encoded: string, password: string): Promise<string> => {
  const combined = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0))
  const salt = combined.slice(0, 16)
  const iv = combined.slice(16, 28)
  const ciphertext = combined.slice(28)
  const keyMaterial = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, [
    'deriveKey',
  ])
  const key = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt'],
  )
  const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext)
  return new TextDecoder().decode(decrypted)
}

const encryptLegacyPbkdf2 = async (plaintext: string, password: string): Promise<string> => {
  const encoder = new TextEncoder()
  const keyMaterial = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveKey'])
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const key = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt'],
  )
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoder.encode(plaintext))
  const combined = new Uint8Array(salt.length + iv.length + encrypted.byteLength)
  combined.set(salt, 0)
  combined.set(iv, salt.length)
  combined.set(new Uint8Array(encrypted), salt.length + iv.length)
  return btoa(String.fromCharCode(...combined))
}

describe('Passwordless wallet encryption (#4)', () => {
  beforeEach(async () => {
    localStorage.clear()
    await deleteDeviceKey()
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await deleteDeviceKey()
  })

  it('encrypts passwordless mnemonics under a non-extractable device key rather than the literal default password', async () => {
    const generateSpy = vi.spyOn(crypto.subtle, 'generateKey')

    await setMnemonic(SAMPLE_MNEMONIC, defaultPassword)

    const stored = localStorage.getItem(MNEMONIC_STORAGE_KEY)
    expect(stored).toBeTruthy()
    expect(isDeviceKeyCiphertext(stored)).toBe(true)
    expect(stored!.startsWith(DEVICE_KEY_PREFIX)).toBe(true)
    expect(isLegacyEncryptedMnemonic()).toBe(false)

    // Key must be generated non-extractable (extractable === false).
    expect(generateSpy).toHaveBeenCalledWith({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])

    // Attempting to decrypt localStorage directly with the public constant 'noah' must fail.
    await expect(decryptLegacyPbkdf2(stored!, defaultPassword)).rejects.toThrow()
    await expect(decryptLegacyPbkdf2(stored!.slice(DEVICE_KEY_PREFIX.length), defaultPassword)).rejects.toThrow()

    // Passwordless unlock works, wrong password fails.
    expect(await getMnemonic(defaultPassword)).toBe(SAMPLE_MNEMONIC)
    expect(await noUserDefinedPassword()).toBe(true)
    expect(await isValidPassword('wrong-password')).toBe(false)
    await expect(getMnemonic('wrong-password')).rejects.toThrow('Invalid password')
  })

  it('encrypts passwordless nsec private keys under the non-extractable device key too', async () => {
    const pk = new Uint8Array(32).fill(0x7a)
    await setPrivateKey(pk, defaultPassword)

    const stored = localStorage.getItem(NSEC_STORAGE_KEY)
    expect(isDeviceKeyCiphertext(stored)).toBe(true)
    expect(await getPrivateKey(defaultPassword)).toEqual(pk)
    expect(await noUserDefinedPassword()).toBe(true)
    await expect(getPrivateKey('not-the-default')).rejects.toThrow('Invalid password')
  })

  it('keeps user-defined password encryption on PBKDF2 and remains backward-compatible with legacy default wallets', async () => {
    await setMnemonic(SAMPLE_MNEMONIC, 'correct-horse-battery-staple')
    expect(isDeviceKeyCiphertext(localStorage.getItem(MNEMONIC_STORAGE_KEY))).toBe(false)
    expect(await noUserDefinedPassword()).toBe(false)
    expect(await getMnemonic('correct-horse-battery-staple')).toBe(SAMPLE_MNEMONIC)

    // Legacy wallet encrypted under PBKDF2('noah') still unlocks cleanly so upgrade can migrate it.
    const legacy = await encryptLegacyPbkdf2(SAMPLE_MNEMONIC, defaultPassword)
    localStorage.setItem(MNEMONIC_STORAGE_KEY, legacy)
    expect(isLegacyEncryptedMnemonic()).toBe(true)
    expect(await noUserDefinedPassword()).toBe(true)
    expect(await getMnemonic(defaultPassword)).toBe(SAMPLE_MNEMONIC)
  })

  it('destroys the device key on reset so old ciphertext cannot be decrypted', async () => {
    await setMnemonic(SAMPLE_MNEMONIC, defaultPassword)
    const stored = localStorage.getItem(MNEMONIC_STORAGE_KEY)!
    await deleteDeviceKey()
    localStorage.setItem(MNEMONIC_STORAGE_KEY, stored)
    await expect(getMnemonic(defaultPassword)).rejects.toThrow()
  })
})

describe('Wallet origin third-party script isolation (#4)', () => {
  const root = process.cwd()

  it('loads no external scripts from index.html', () => {
    const html = readFileSync(path.join(root, 'index.html'), 'utf8')
    expect(html).not.toMatch(/plausible\.io/i)
    expect(html).not.toMatch(/<script[^>]+src=["']https?:/i)
  })

  it('allows zero third-party origins in script-src and restricts form-action across both CSP header files', () => {
    for (const rel of ['public/_headers', 'nginx-security-headers.conf']) {
      const text = readFileSync(path.join(root, rel), 'utf8')
      const cspLine = text
        .split('\n')
        .find((line) => !line.trim().startsWith('#') && line.includes('Content-Security-Policy'))
      expect(cspLine).toBeDefined()
      const scriptSrc = cspLine!.match(/script-src\s[^";]+/)?.[0] ?? ''
      expect(scriptSrc).not.toMatch(/https?:\/\//i)
      expect(scriptSrc).not.toMatch(/plausible|chatwoot|cloudflareinsights/i)
      expect(cspLine).toContain("form-action 'self'")
    }
  })
})
