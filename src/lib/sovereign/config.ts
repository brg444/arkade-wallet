import type { NetworkName } from '@arkade-os/sdk'
import {
  DEFAULT_RELAYS,
  isRfqReady,
  resolveClientConfig,
  type NetworkProfile,
  type ResolvedSovereignConfig,
  type SovereignClientConfig,
} from '@arkade-os/sovereign-client'
import { fromRuntimeEnv } from '../constants'
import { readSovereignEnvPins, type SovereignConfigWarning } from './env'

export { parseSovereignDesks, type SovereignConfigWarning } from './env'

export interface SovereignWalletConfig {
  enabled: boolean
  rfqReady: boolean
  configWarning: SovereignConfigWarning | null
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

export function getSovereignConfig(
  network?: NetworkName | string | null,
  arkServerUrl?: string,
): SovereignWalletConfig {
  const pins = readSovereignEnvPins(network)
  const envRelays = fromRuntimeEnv(import.meta.env.VITE_SOVEREIGN_RELAYS)
    ?.split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  const emulatorUrl = normalizeUrl(fromRuntimeEnv(import.meta.env.VITE_SOVEREIGN_EMULATOR_URL))
  const executorUrlRaw = fromRuntimeEnv(import.meta.env.VITE_SOVEREIGN_EXECUTOR_URL)
  const executorUrl = executorUrlRaw !== undefined ? (normalizeUrl(executorUrlRaw) ?? '') : undefined
  const oracleFixingUrl = normalizeUrl(fromRuntimeEnv(import.meta.env.VITE_SOVEREIGN_ORACLE_FIXING_URL))

  const clientConfig: SovereignClientConfig = {
    network: pins.networkId,
    desks: pins.desks,
    oraclePubkey: pins.oraclePubkey,
    backupPubkey: pins.backupPubkey,
    relays: envRelays && envRelays.length > 0 ? envRelays : [...DEFAULT_RELAYS],
    arkUrl: normalizeUrl(arkServerUrl),
    emulatorUrl,
    executorUrl,
    oracleFixingUrl,
    storageMode: 'memory',
  }

  const resolved = resolveClientConfig(clientConfig)
  return {
    enabled: pins.enabled,
    rfqReady: isRfqReady(resolved),
    configWarning: pins.configWarning,
    clientConfig,
    resolved,
    profile: resolved.profile,
  }
}
