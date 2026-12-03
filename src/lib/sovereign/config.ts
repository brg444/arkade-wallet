import type { NetworkName } from '@arkade-os/sdk'
import {
  DEFAULT_RELAYS,
  isRfqReady,
  resolveClientConfig,
  type NetworkProfile,
  type ResolvedSovereignConfig,
  type SovereignClientConfig,
  type SovereignDeskConfig,
} from '@arkade-os/sovereign-client'
import { fromRuntimeEnv } from '../constants'
import { isSovereignEnabled, normalizeSovereignNetwork } from './storage'

const HEX64 = /^[0-9a-f]{64}$/

export interface SovereignWalletConfig {
  enabled: boolean
  rfqReady: boolean
  clientConfig: SovereignClientConfig
  resolved: ResolvedSovereignConfig
  profile: NetworkProfile
}

function normalizeUrl(url: string | undefined): string | undefined {
  const trimmed = url?.trim() ?? ''
  if (!trimmed) return undefined
  const withScheme = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : /^(localhost|127\.0\.0\.1)(:|\/|$)/i.test(trimmed)
      ? `http://${trimmed}`
      : `https://${trimmed}`
  return withScheme.replace(/\/+$/, '')
}

function parseHex64(raw: string | undefined): string | null {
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

export function getSovereignConfig(
  network?: NetworkName | string | null,
  arkServerUrl?: string,
): SovereignWalletConfig {
  const networkId = normalizeSovereignNetwork(network)
  const enabled = isSovereignEnabled(networkId)
  const desks = parseSovereignDesks(fromRuntimeEnv(import.meta.env.VITE_SOVEREIGN_DESKS))
  const oraclePubkey = parseHex64(fromRuntimeEnv(import.meta.env.VITE_SOVEREIGN_ORACLE_PUBKEY))
  const backupPubkey = parseHex64(fromRuntimeEnv(import.meta.env.VITE_SOVEREIGN_BACKUP_PUBKEY))
  const envRelays = fromRuntimeEnv(import.meta.env.VITE_SOVEREIGN_RELAYS)
    ?.split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  const emulatorUrl = normalizeUrl(fromRuntimeEnv(import.meta.env.VITE_SOVEREIGN_EMULATOR_URL))
  const executorUrlRaw = fromRuntimeEnv(import.meta.env.VITE_SOVEREIGN_EXECUTOR_URL)
  const executorUrl = executorUrlRaw !== undefined ? (normalizeUrl(executorUrlRaw) ?? '') : undefined
  const oracleFixingUrl = normalizeUrl(fromRuntimeEnv(import.meta.env.VITE_SOVEREIGN_ORACLE_FIXING_URL))

  const clientConfig: SovereignClientConfig = {
    network: networkId,
    desks,
    oraclePubkey,
    backupPubkey,
    relays: envRelays && envRelays.length > 0 ? envRelays : [...DEFAULT_RELAYS],
    arkUrl: normalizeUrl(arkServerUrl),
    emulatorUrl,
    executorUrl,
    oracleFixingUrl,
    storageMode: 'memory',
  }

  const resolved = resolveClientConfig(clientConfig)
  return {
    enabled,
    rfqReady: isRfqReady(resolved),
    clientConfig,
    resolved,
    profile: resolved.profile,
  }
}
