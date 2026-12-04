import type { NetworkId, SovereignDeskConfig } from '@arkade-os/sovereign-client'
import { fromRuntimeEnv } from '../constants'

export type SovereignConfigWarning = 'backup_key_conflict'

const HEX64 = /^[0-9a-f]{64}$/

export function normalizeSovereignNetwork(raw?: string | null): NetworkId {
  const clean = raw?.trim().toLowerCase() ?? ''
  if (clean === '' || clean === 'mainnet' || clean === 'bitcoin') return 'bitcoin'
  if (clean === 'mutinynet') return 'mutinynet'
  if (clean === 'regtest') return 'regtest'
  if (clean === 'testnet') return 'testnet'
  if (clean === 'signet') return 'signet'
  return 'bitcoin'
}

export function parseHex64(raw: string | undefined): string | null {
  const clean = raw?.trim().toLowerCase() ?? ''
  return HEX64.test(clean) ? clean : null
}

/**
 * Parse comma-separated `name:pubkey` or `pubkey` desk pins (matching Sovereign's `VITE_DESKS` format).
 */
export function parseSovereignDesks(raw: string | undefined): SovereignDeskConfig[] {
  if (!raw) return []
  const desks: SovereignDeskConfig[] = []
  const seen = new Set<string>()
  for (const part of raw.split(',')) {
    const entry = part.trim()
    if (!entry) continue
    const sep = entry.indexOf(':')
    const name = sep > 0 ? entry.slice(0, sep).trim() : ''
    const pubkey = (sep > 0 ? entry.slice(sep + 1) : entry).trim().toLowerCase()
    if (!HEX64.test(pubkey) || seen.has(pubkey)) continue
    seen.add(pubkey)
    desks.push({ name: name || 'Desk', pubkey })
  }
  return desks
}

export interface SovereignEnvPins {
  networkId: NetworkId
  enabled: boolean
  hasRfqPins: boolean
  desks: SovereignDeskConfig[]
  oraclePubkey: string | null
  backupPubkey: string | null
  configWarning: SovereignConfigWarning | null
}

/**
 * Zero-SDK runtime env reader shared by Home/Sidebar (`isSovereignEnabled`) and `getSovereignConfig`.
 * Default visibility: hidden unless valid RFQ pins are configured for `bitcoin`/`mutinynet`,
 * or explicitly forced via `VITE_SOVEREIGN_ENABLED=true` (for Preview mode) / `false` (kill switch).
 */
export function readSovereignEnvPins(network?: string | null): SovereignEnvPins {
  const networkId = normalizeSovereignNetwork(network)
  const desks = parseSovereignDesks(fromRuntimeEnv(import.meta.env.VITE_SOVEREIGN_DESKS))
  const oraclePubkey = parseHex64(fromRuntimeEnv(import.meta.env.VITE_SOVEREIGN_ORACLE_PUBKEY))
  const rawBackup = parseHex64(fromRuntimeEnv(import.meta.env.VITE_SOVEREIGN_BACKUP_PUBKEY))

  const backupConflicts =
    rawBackup !== null && (rawBackup === oraclePubkey || desks.some((d) => d.pubkey === rawBackup))
  const backupPubkey = backupConflicts ? null : rawBackup
  const configWarning: SovereignConfigWarning | null = backupConflicts ? 'backup_key_conflict' : null

  const hasRfqPins = desks.length > 0 && oraclePubkey !== null && (networkId !== 'bitcoin' || backupPubkey !== null)

  const envEnabled = fromRuntimeEnv(import.meta.env.VITE_SOVEREIGN_ENABLED)
    ?.trim()
    .toLowerCase()
  let enabled: boolean
  if (envEnabled === 'false' || envEnabled === '0') {
    enabled = false
  } else if (envEnabled === 'true' || envEnabled === '1') {
    enabled = true
  } else {
    enabled = (networkId === 'bitcoin' || networkId === 'mutinynet') && hasRfqPins
  }

  return {
    networkId,
    enabled,
    hasRfqPins,
    desks,
    oraclePubkey,
    backupPubkey,
    configWarning,
  }
}
