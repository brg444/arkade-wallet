import { afterEach, describe, expect, it, vi } from 'vitest'
import { getSovereignConfig, parseSovereignDesks } from '../../../lib/sovereign/config'

const DESK_PK = '11'.repeat(32)
const DESK_PK_2 = '22'.repeat(32)
const ORACLE_PK = '33'.repeat(32)
const BACKUP_PK = '44'.repeat(32)

describe('sovereign config & runtime env parsing', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('parses single-format VITE_SOVEREIGN_DESKS entries with optional names and deduplicates', () => {
    expect(parseSovereignDesks(undefined)).toEqual([])
    expect(parseSovereignDesks(`Alpha:${DESK_PK}, ${DESK_PK_2}, invalid, dup:${DESK_PK}`)).toEqual([
      { name: 'Alpha', pubkey: DESK_PK },
      { name: 'Desk', pubkey: DESK_PK_2 },
    ])
  })

  it('defaults to indicative-only mode (rfqReady: false) when pins are unset or Docker placeholders', () => {
    vi.stubEnv('VITE_SOVEREIGN_DESKS', '__VITE_SOVEREIGN_DESKS__')
    vi.stubEnv('VITE_SOVEREIGN_ORACLE_PUBKEY', '__VITE_SOVEREIGN_ORACLE_PUBKEY__')
    vi.stubEnv('VITE_SOVEREIGN_BACKUP_PUBKEY', '__VITE_SOVEREIGN_BACKUP_PUBKEY__')

    const cfg = getSovereignConfig('bitcoin')
    expect(cfg.enabled).toBe(true)
    expect(cfg.rfqReady).toBe(false)
    expect(cfg.clientConfig.desks).toEqual([])
    expect(cfg.clientConfig.oraclePubkey).toBeNull()
    expect(cfg.clientConfig.backupPubkey).toBeNull()
    expect(cfg.clientConfig.storageMode).toBe('memory')
  })

  it('requires backupPubkey on bitcoin mainnet for rfqReady() but allows mutinynet without backupPubkey', () => {
    vi.stubEnv('VITE_SOVEREIGN_DESKS', `Desk:${DESK_PK}`)
    vi.stubEnv('VITE_SOVEREIGN_ORACLE_PUBKEY', ORACLE_PK)
    vi.stubEnv('VITE_SOVEREIGN_BACKUP_PUBKEY', '')

    expect(getSovereignConfig('mutinynet').rfqReady).toBe(true)
    expect(getSovereignConfig('bitcoin').rfqReady).toBe(false)

    vi.stubEnv('VITE_SOVEREIGN_BACKUP_PUBKEY', BACKUP_PK)
    expect(getSovereignConfig('bitcoin').rfqReady).toBe(true)
  })

  it('respects VITE_SOVEREIGN_ENABLED override and normalizes custom URLs', () => {
    vi.stubEnv('VITE_SOVEREIGN_ENABLED', 'false')
    expect(getSovereignConfig('bitcoin').enabled).toBe(false)

    vi.stubEnv('VITE_SOVEREIGN_ENABLED', 'true')
    vi.stubEnv('VITE_SOVEREIGN_ORACLE_FIXING_URL', 'https://sovereign.example.com/oracle/fixing/')
    vi.stubEnv('VITE_SOVEREIGN_RELAYS', 'wss://r1.example.com, wss://r2.example.com')

    const cfg = getSovereignConfig('regtest', 'http://127.0.0.1:7070/')
    expect(cfg.enabled).toBe(true)
    expect(cfg.resolved.arkUrl).toBe('http://127.0.0.1:7070')
    expect(cfg.resolved.oracleFixingUrl).toBe('https://sovereign.example.com/oracle/fixing')
    expect(cfg.resolved.relays).toEqual(['wss://r1.example.com', 'wss://r2.example.com'])
  })
})
