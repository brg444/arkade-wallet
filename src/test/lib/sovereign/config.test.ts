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

  it('defaults to hidden (enabled: false) when pins are unset or Docker placeholders, and allows VITE_SOVEREIGN_ENABLED=true preview opt-in', () => {
    vi.stubEnv('VITE_SOVEREIGN_DESKS', '__VITE_SOVEREIGN_DESKS__')
    vi.stubEnv('VITE_SOVEREIGN_ORACLE_PUBKEY', '__VITE_SOVEREIGN_ORACLE_PUBKEY__')
    vi.stubEnv('VITE_SOVEREIGN_BACKUP_PUBKEY', '__VITE_SOVEREIGN_BACKUP_PUBKEY__')

    const hiddenCfg = getSovereignConfig('bitcoin')
    expect(hiddenCfg.enabled).toBe(false)
    expect(hiddenCfg.rfqReady).toBe(false)
    expect(hiddenCfg.configWarning).toBeNull()
    expect(hiddenCfg.clientConfig.desks).toEqual([])
    expect(hiddenCfg.clientConfig.oraclePubkey).toBeNull()
    expect(hiddenCfg.clientConfig.backupPubkey).toBeNull()
    expect(hiddenCfg.clientConfig.storageMode).toBe('memory')

    vi.stubEnv('VITE_SOVEREIGN_ENABLED', 'true')
    const previewCfg = getSovereignConfig('bitcoin')
    expect(previewCfg.enabled).toBe(true)
    expect(previewCfg.rfqReady).toBe(false)
  })

  it('auto-enables on bitcoin and mutinynet when valid RFQ pins are configured, requiring distinct backupPubkey on mainnet', () => {
    vi.stubEnv('VITE_SOVEREIGN_DESKS', `Desk:${DESK_PK}`)
    vi.stubEnv('VITE_SOVEREIGN_ORACLE_PUBKEY', ORACLE_PK)
    vi.stubEnv('VITE_SOVEREIGN_BACKUP_PUBKEY', '')

    const mutiny = getSovereignConfig('mutinynet')
    expect(mutiny.enabled).toBe(true)
    expect(mutiny.rfqReady).toBe(true)

    const mainnetNoBackup = getSovereignConfig('bitcoin')
    expect(mainnetNoBackup.enabled).toBe(false)
    expect(mainnetNoBackup.rfqReady).toBe(false)

    vi.stubEnv('VITE_SOVEREIGN_BACKUP_PUBKEY', BACKUP_PK)
    const mainnetReady = getSovereignConfig('bitcoin')
    expect(mainnetReady.enabled).toBe(true)
    expect(mainnetReady.rfqReady).toBe(true)
    expect(mainnetReady.configWarning).toBeNull()
  })

  it('surfaces backup_key_conflict warning when backupPubkey equals the desk or oracle key', () => {
    vi.stubEnv('VITE_SOVEREIGN_ENABLED', 'true')
    vi.stubEnv('VITE_SOVEREIGN_DESKS', `Desk:${DESK_PK}`)
    vi.stubEnv('VITE_SOVEREIGN_ORACLE_PUBKEY', ORACLE_PK)
    vi.stubEnv('VITE_SOVEREIGN_BACKUP_PUBKEY', DESK_PK)

    const conflictDesk = getSovereignConfig('bitcoin')
    expect(conflictDesk.rfqReady).toBe(false)
    expect(conflictDesk.clientConfig.backupPubkey).toBeNull()
    expect(conflictDesk.configWarning).toBe('backup_key_conflict')

    vi.stubEnv('VITE_SOVEREIGN_BACKUP_PUBKEY', ORACLE_PK)
    const conflictOracle = getSovereignConfig('bitcoin')
    expect(conflictOracle.rfqReady).toBe(false)
    expect(conflictOracle.configWarning).toBe('backup_key_conflict')
  })

  it('respects VITE_SOVEREIGN_ENABLED=false kill switch even when pins exist and normalizes custom URLs', () => {
    vi.stubEnv('VITE_SOVEREIGN_DESKS', `Desk:${DESK_PK}`)
    vi.stubEnv('VITE_SOVEREIGN_ORACLE_PUBKEY', ORACLE_PK)
    vi.stubEnv('VITE_SOVEREIGN_BACKUP_PUBKEY', BACKUP_PK)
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
