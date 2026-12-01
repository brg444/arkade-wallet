/**
 * Device-local non-extractable AES-256-GCM wrapping key persisted in IndexedDB
 * for passwordless wallets.
 *
 * Replaces the legacy public default password ('noah') so that `localStorage`
 * alone never carries a seed decryptable from source constants, while keeping
 * passwordless startup automatic on the same device.
 */
export const DEVICE_KEY_DB_NAME = 'arkade-device-key'
const STORE_NAME = 'keys'
const KEY_ID = 'default'

/** Prefix distinguishing device-key ciphertexts from legacy PBKDF2 base64 blobs. */
export const DEVICE_KEY_PREFIX = 'dk1:'

let inMemoryFallbackKey: CryptoKey | undefined
let pendingCreate: Promise<CryptoKey> | undefined

const hasIndexedDb = (): boolean => typeof indexedDB !== 'undefined' && typeof indexedDB.open === 'function'

export const isDeviceKeyCiphertext = (value: string | null | undefined): boolean =>
  typeof value === 'string' && value.startsWith(DEVICE_KEY_PREFIX)

const openDeviceKeyDb = (): Promise<IDBDatabase> =>
  new Promise((resolve, reject) => {
    const req = indexedDB.open(DEVICE_KEY_DB_NAME, 1)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME)
      }
    }
    req.onerror = () => reject(req.error ?? new Error('Failed to open device key database'))
    req.onsuccess = () => {
      const db = req.result
      db.onversionchange = () => db.close()
      resolve(db)
    }
  })

const readStoredKey = (db: IDBDatabase): Promise<CryptoKey | null> =>
  new Promise((resolve, reject) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly')
      const req = tx.objectStore(STORE_NAME).get(KEY_ID)
      req.onerror = () => reject(req.error ?? new Error('Failed to read device key'))
      req.onsuccess = () => resolve((req.result as CryptoKey | undefined) ?? null)
    } catch (err) {
      reject(err)
    }
  })

const writeKeyIfAbsent = (db: IDBDatabase, candidate: CryptoKey): Promise<CryptoKey> =>
  new Promise((resolve, reject) => {
    let chosen = candidate
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite')
      const store = tx.objectStore(STORE_NAME)
      const existingReq = store.get(KEY_ID)
      existingReq.onerror = () => reject(existingReq.error ?? new Error('Failed to check device key'))
      existingReq.onsuccess = () => {
        const existing = existingReq.result as CryptoKey | undefined
        if (existing) {
          chosen = existing
        } else {
          store.put(candidate, KEY_ID)
        }
      }
      tx.oncomplete = () => resolve(chosen)
      tx.onerror = () => reject(tx.error ?? new Error('Failed to persist device key'))
      tx.onabort = () => reject(tx.error ?? new Error('Device key transaction aborted'))
    } catch (err) {
      reject(err)
    }
  })

const generateNonExtractableKey = (): Promise<CryptoKey> =>
  crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])

const getOrCreateDeviceKey = async (): Promise<CryptoKey> => {
  if (!hasIndexedDb()) {
    if (!inMemoryFallbackKey) inMemoryFallbackKey = await generateNonExtractableKey()
    return inMemoryFallbackKey
  }
  if (pendingCreate) return pendingCreate
  pendingCreate = (async () => {
    const db = await openDeviceKeyDb()
    try {
      const existing = await readStoredKey(db)
      if (existing) return existing
      const fresh = await generateNonExtractableKey()
      return await writeKeyIfAbsent(db, fresh)
    } finally {
      db.close()
    }
  })()
  try {
    return await pendingCreate
  } finally {
    pendingCreate = undefined
  }
}

const getExistingDeviceKey = async (): Promise<CryptoKey | null> => {
  if (!hasIndexedDb()) return inMemoryFallbackKey ?? null
  const db = await openDeviceKeyDb()
  try {
    return await readStoredKey(db)
  } finally {
    db.close()
  }
}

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

export const encryptWithDeviceKey = async (plaintext: Uint8Array): Promise<string> => {
  const key = await getOrCreateDeviceKey()
  const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)))
  const input = new Uint8Array(new ArrayBuffer(plaintext.byteLength))
  input.set(plaintext)
  const encrypted = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, input))
  const combined = new Uint8Array(iv.length + encrypted.length)
  combined.set(iv, 0)
  combined.set(encrypted, iv.length)
  return `${DEVICE_KEY_PREFIX}${toBase64(combined)}`
}

export const decryptWithDeviceKey = async (payload: string): Promise<Uint8Array> => {
  if (!isDeviceKeyCiphertext(payload)) throw new Error('Not a device-key ciphertext')
  const key = await getExistingDeviceKey()
  if (!key) throw new Error('Device key unavailable')
  const combined = fromBase64(payload.slice(DEVICE_KEY_PREFIX.length))
  if (combined.length < 13) throw new Error('Corrupt device-key ciphertext')
  const iv = combined.slice(0, 12)
  const ciphertext = combined.slice(12)
  const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext)
  return new Uint8Array(decrypted)
}

/** Destroys the device-local key on wallet reset. Never throws so reset completes. */
export const deleteDeviceKey = async (): Promise<void> => {
  inMemoryFallbackKey = undefined
  pendingCreate = undefined
  if (typeof indexedDB === 'undefined' || typeof indexedDB.deleteDatabase !== 'function') return
  await new Promise<void>((resolve) => {
    try {
      const req = indexedDB.deleteDatabase(DEVICE_KEY_DB_NAME)
      req.onsuccess = () => resolve()
      req.onerror = () => resolve()
      req.onblocked = () => resolve()
    } catch {
      resolve()
    }
  })
}
