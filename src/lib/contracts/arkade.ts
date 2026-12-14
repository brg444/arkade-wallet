import { DefaultVtxo, type ExtendedVirtualCoin } from '@arkade-os/sdk'
import { xOnly } from './bytes'

export function exitSequence(seconds: bigint): bigint {
  if (seconds <= 0n || seconds % 512n !== 0n) {
    throw new Error(`exit must be a positive multiple of 512 seconds, got ${seconds}`)
  }
  const units = seconds / 512n
  if (units > 0xffffn) throw new Error(`exit ${seconds} exceeds BIP68 seconds range`)
  return (1n << 22n) | units
}

export function payoutVtxo(pubKey: Uint8Array, serverKey: Uint8Array, exit: bigint): DefaultVtxo.Script {
  return new DefaultVtxo.Script({
    pubKey: xOnly(pubKey),
    serverPubKey: xOnly(serverKey),
    csvTimelock: { type: 'seconds', value: exit },
  })
}

export function directPayout(key: Uint8Array): { tweakedPublicKey: Uint8Array; pkScript: Uint8Array } {
  const tweakedPublicKey = xOnly(key)
  const pkScript = new Uint8Array(34)
  pkScript[0] = 0x51
  pkScript[1] = 0x20
  pkScript.set(tweakedPublicKey, 2)
  return { tweakedPublicKey, pkScript }
}

export function scriptArg(name: string, program: Uint8Array): Record<string, bigint | Uint8Array> {
  return { [`${name}.program`]: program, [`${name}.version`]: 1n }
}

/**
 * Pick a single plain (non-asset) VTXO covering `targetAmount` with minimal
 * leftover change so a contract send does not tie up an oversized or
 * asset-bearing coin. Prefers an exact match, then the smallest coin with valid
 * change (`>= minChange`), breaking ties by soonest expiry.
 */
export function pickSmallestFitVtxo<T extends Pick<ExtendedVirtualCoin, 'value' | 'expiresAt' | 'assets'>>(
  vtxos: readonly T[],
  targetAmount: number,
  minChange = 330,
): T | undefined {
  if (!Number.isSafeInteger(targetAmount) || targetAmount <= 0) return undefined
  const expiryOf = (vtxo: T) => vtxo.expiresAt?.getTime() ?? Number.POSITIVE_INFINITY
  let best: T | undefined
  for (const vtxo of vtxos) {
    if (vtxo.assets && vtxo.assets.length > 0) continue
    const fitsExact = vtxo.value === targetAmount
    const fitsWithChange = vtxo.value >= targetAmount + minChange
    if (!fitsExact && !fitsWithChange) continue
    if (!best) {
      best = vtxo
      continue
    }
    if (vtxo.value !== best.value) {
      if (vtxo.value < best.value) best = vtxo
      continue
    }
    if (expiryOf(vtxo) < expiryOf(best)) {
      best = vtxo
    }
  }
  return best
}

export function isPreSubmitSelectionError(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  if (err.name === 'VtxoReservedError') return true
  return err.message.includes('send({ selectedVtxos }):')
}
