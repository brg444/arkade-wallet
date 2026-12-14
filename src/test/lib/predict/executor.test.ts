import { networks } from '@arkade-os/sdk'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  MAINNET_BACKUP_PUBKEY,
  MAINNET_DESK,
  MAINNET_EXIT,
  MAINNET_FALLBACK_DELAY,
  MAINNET_FINAL_EXIT_DELAY,
  MAINNET_ORACLE_PUBKEY,
  PREDICT_VOID_AFTER,
} from '../../../lib/predict/constants'
import { bindPredictContracts } from '../../../lib/predict/contracts'
import { registerPredictExecutorDelegations } from '../../../lib/predict/executor'
import { bytesToHex, hexToBytes } from '../../../lib/contracts/bytes'

const SERVER_KEY = secp256k1.getPublicKey(hexToBytes('11'.repeat(32)), true).subarray(1)
const EMULATOR_KEY = secp256k1.getPublicKey(hexToBytes('22'.repeat(32)), true)
const HOLDER_KEY = secp256k1.getPublicKey(hexToBytes('33'.repeat(32)), true).subarray(1)

const bound = bindPredictContracts({
  kind: 2,
  strike: 6_500_000n,
  collateral: 19_000n,
  stake: 10_000n,
  expiry: 1_800_000_000n,
  deadline: 1_799_999_730n,
  exit: MAINNET_EXIT,
  writerPk: hexToBytes(MAINNET_DESK.pubkey),
  holderPk: HOLDER_KEY,
  oraclePk: hexToBytes(MAINNET_ORACLE_PUBKEY),
  backupPk: hexToBytes(MAINNET_BACKUP_PUBKEY),
  voidAfter: PREDICT_VOID_AFTER,
  fallbackDelay: MAINNET_FALLBACK_DELAY,
  finalExitDelay: MAINNET_FINAL_EXIT_DELAY,
  serverKey: SERVER_KEY,
  emulatorKey: EMULATOR_KEY,
  hrp: networks.bitcoin.hrp,
})

describe('registerPredictExecutorDelegations (#10)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('rejects an executor whose /v1/info server or emulator pubkey does not match', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            serverPubkey: 'ff'.repeat(32),
            emulatorPubkey: bytesToHex(EMULATOR_KEY.subarray(1)),
          }),
          { status: 200 },
        ),
    )
    vi.stubGlobal('fetch', fetchMock)

    const res = await registerPredictExecutorDelegations({
      executorUrl: 'https://mismatch.executor.test',
      serverKey: SERVER_KEY,
      emulatorKey: EMULATOR_KEY,
      bound,
    })
    expect(res).toEqual({ cancel: false, reboard: false })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('uploads flattened artifacts, creates templates, and registers both cancel and reboard delegations', async () => {
    const delegations: Record<string, unknown>[] = []
    const artifacts: Record<string, unknown>[] = []
    let templateCounter = 0

    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/v1/info')) {
        return new Response(
          JSON.stringify({
            serverPubkey: `02${bytesToHex(SERVER_KEY)}`,
            emulatorPubkey: bytesToHex(EMULATOR_KEY),
          }),
          { status: 200 },
        )
      }
      if (url.endsWith('/v1/artifact')) {
        const body = JSON.parse(String(init?.body)) as { document: string }
        artifacts.push(JSON.parse(body.document) as Record<string, unknown>)
        return new Response(JSON.stringify({ artifact: { id: `art-${artifacts.length}` } }), { status: 200 })
      }
      if (url.endsWith('/v1/template')) {
        templateCounter += 1
        return new Response(JSON.stringify({ template: { id: `tpl-${templateCounter}` } }), { status: 200 })
      }
      if (url.endsWith('/v1/delegation')) {
        delegations.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      throw new Error(`unexpected url ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    const res = await registerPredictExecutorDelegations({
      executorUrl: 'https://valid.executor.test',
      serverKey: SERVER_KEY,
      emulatorKey: EMULATOR_KEY,
      bound,
    })

    expect(res).toEqual({ cancel: true, reboard: true })
    expect(artifacts).toHaveLength(2)
    // ScriptPubKey constructor inputs must be flattened to .program + .version
    for (const art of artifacts) {
      const inputs = art.constructorInputs as { type: string }[]
      expect(inputs.some((i) => i.type === 'ScriptPubKey')).toBe(false)
    }
    expect(delegations).toHaveLength(2)
    expect(delegations[0]).toMatchObject({ templateId: 'tpl-1' })
    expect(delegations[1]).toMatchObject({ templateId: 'tpl-2' })
  })
})
