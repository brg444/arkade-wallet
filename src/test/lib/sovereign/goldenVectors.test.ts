import { hex } from '@scure/base'
import { describe, expect, it } from 'vitest'
import { OPTION_GOLDEN_VECTORS, bindContracts } from '../../../lib/sovereign/adapter'

describe('Sovereign option contract golden vectors (SDK derivation lock)', () => {
  it('ships golden vectors covering all 5 option kinds and both bitcoin and mutinynet', () => {
    expect(OPTION_GOLDEN_VECTORS.length).toBeGreaterThanOrEqual(6)
    const kinds = new Set(OPTION_GOLDEN_VECTORS.map((v) => v.kind))
    expect(kinds).toEqual(new Set([0, 1, 2, 3, 4]))
    const networks = new Set(OPTION_GOLDEN_VECTORS.map((v) => v.network))
    expect(networks.has('bitcoin')).toBe(true)
    expect(networks.has('mutinynet')).toBe(true)
  })

  for (const vector of OPTION_GOLDEN_VECTORS) {
    it(`derives identical intent, vault, and pkScripts for ${vector.name}`, () => {
      const bound = bindContracts({
        side: vector.side,
        kind: vector.kind,
        strike: BigInt(vector.strike),
        limit: BigInt(vector.limit),
        collateral: BigInt(vector.collateral),
        premium: BigInt(vector.premium),
        expiry: BigInt(vector.expiry),
        deadline: BigInt(vector.deadline),
        exit: BigInt(vector.exit),
        voidAfter: BigInt(vector.voidAfter),
        fallbackDelay: BigInt(vector.fallbackDelay),
        finalExitDelay: BigInt(vector.finalExitDelay),
        programId: vector.programId,
        hrp: vector.hrp,
        serverKey: hex.decode(vector.serverKeyHex),
        emulatorKey: hex.decode(vector.emulatorKeyHex),
        writerPk: hex.decode(vector.writerPkHex),
        holderPk: hex.decode(vector.holderPkHex),
        oraclePk: hex.decode(vector.oraclePkHex),
        backupPk: hex.decode(vector.backupPkHex),
      })

      expect(bound.intentAddress).toBe(vector.expected.intentAddress)
      expect(bound.vaultAddress).toBe(vector.expected.vaultAddress)
      expect(hex.encode(bound.userPkScript)).toBe(vector.expected.userPkScript)
      expect(hex.encode(bound.vaultPkScript)).toBe(vector.expected.vaultPkScript)
    })
  }
})
