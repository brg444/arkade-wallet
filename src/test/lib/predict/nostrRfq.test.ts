import { networks } from '@arkade-os/sdk'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { describe, expect, it } from 'vitest'
import {
  MAINNET_BACKUP_PUBKEY,
  MAINNET_DESK,
  MAINNET_EXIT,
  MAINNET_FALLBACK_DELAY,
  MAINNET_FINAL_EXIT_DELAY,
  MAINNET_ORACLE_PUBKEY,
  PAIR,
  POSITION_KIND,
  POSITION_TAG,
  PREDICT_READ_FEE,
  PREDICT_VAULT_PROGRAM_ID,
  PREDICT_VOID_AFTER,
} from '../../../lib/predict/constants'
import { bindPredictContracts } from '../../../lib/predict/contracts'
import { bytesToHex, hexToBytes } from '../../../lib/predict/hex'
import { acceptNostrPredictPosition, parseNostrPredictPosition, parseRfqReply } from '../../../lib/predict/nostrRfq'
import { upsertPredictPosition, type PredictPosition } from '../../../lib/predict/storage'

describe('predict Nostr RFQ wire compatibility', () => {
  it('parses a COINFLIP desk PredictVaultV3 rfq_quote payload and proves exact address parity', () => {
    const raw = {
      v: 1,
      type: 'rfq_quote',
      rfq_id: 'bb'.repeat(32),
      pair: PAIR,
      from_amount: '10000',
      to_amount: '31600',
      solver_pubkey: MAINNET_DESK.pubkey,
      valid_until: 1795616802,
      profile: {
        writer_pubkey: MAINNET_DESK.pubkey,
        writer_pk_script: '51208633dd23f452ea7cca529c86cff8b4e83f3e9b5d8e2a51d76a4992a7466d88f0',
        backup_pubkey: MAINNET_BACKUP_PUBKEY,
        void_after: Number(PREDICT_VOID_AFTER),
        fallback_delay: Number(MAINNET_FALLBACK_DELAY),
        final_exit_delay: Number(MAINNET_FINAL_EXIT_DELAY),
        oracle_pubkey: MAINNET_ORACLE_PUBKEY,
        deadline: 1795616832,
        exit: Number(MAINNET_EXIT),
        intent_address:
          'ark1qzpq904am6clw3pgqwyh4p02708fy4xs0hcpwt7rwfdttuxsjamec6m6nq4tlspre6p4q077r02aga40v73vwndyuwa6gmtw3v2qt88dn5afpg',
        vault_address:
          'ark1qzpq904am6clw3pgqwyh4p02708fy4xs0hcpwt7rwfdttuxsjamecdfaav6d8xwzem5z7392s7vg9drf37ak6u7u7tuet6gyqsy4aasngwjts8',
      },
    }

    const parsed = parseRfqReply(raw)
    expect(parsed).not.toBeNull()
    expect(parsed?.type).toBe('rfq_quote')
    if (parsed?.type === 'rfq_quote') {
      expect(parsed.to_amount).toBe('31600')
      expect(parsed.profile.oracle_pubkey).toBe(MAINNET_ORACLE_PUBKEY)
      expect(parsed.profile.intent_address).toBe(raw.profile.intent_address)
      expect(parsed.profile.vault_address).toBe(raw.profile.vault_address)

      // Prove exact address & script parity with arkade-options PredictVaultV3.
      const bound = bindPredictContracts({
        kind: 2,
        strike: 5_834_115n,
        collateral: BigInt(parsed.to_amount),
        stake: BigInt(parsed.from_amount),
        expiry: 1_795_617_000n,
        deadline: BigInt(parsed.profile.deadline),
        exit: MAINNET_EXIT,
        writerPk: hexToBytes(parsed.profile.writer_pubkey),
        holderPk: hexToBytes('1b84c5567b126440995d3ed5aaba0565d71e1834604819ff9c17f5e9d5dd078f'),
        oraclePk: hexToBytes(parsed.profile.oracle_pubkey),
        backupPk: hexToBytes(parsed.profile.backup_pubkey),
        voidAfter: BigInt(parsed.profile.void_after),
        fallbackDelay: BigInt(parsed.profile.fallback_delay),
        finalExitDelay: BigInt(parsed.profile.final_exit_delay),
        readFee: PREDICT_READ_FEE,
        serverKey: hexToBytes('038202bebddeb1f7442803897a85eaf3ce9254d07df0172fc3725ab5f0d097779c'),
        emulatorKey: hexToBytes('0239c196415da47b26456a101daaa12ba9e445bfe153197f1e2b750bf40e52092e'),
        hrp: networks.bitcoin.hrp,
      })
      expect(bound.intentAddress).toBe(parsed.profile.intent_address)
      expect(bound.vaultAddress).toBe(parsed.profile.vault_address)
      expect(bytesToHex(bound.writerPkScript)).toBe(parsed.profile.writer_pk_script)
    }
  })

  it('parses an rfq_refusal reply', () => {
    const parsed = parseRfqReply({
      v: 1,
      type: 'rfq_refusal',
      rfq_id: 'aa'.repeat(32),
      reason: 'window line not set',
    })
    expect(parsed).toEqual({
      v: 1,
      type: 'rfq_refusal',
      rfq_id: 'aa'.repeat(32),
      reason: 'window line not set',
    })
  })

  it('parses a COINFLIP PredictVaultV3 option_position event and ignores legacy PredictVaultV2 events', () => {
    const raw = {
      v: 1,
      type: 'option_position',
      program_id: PREDICT_VAULT_PROGRAM_ID,
      rfq_id: 'cc'.repeat(32),
      pair: PAIR,
      kind: 2,
      collateral: '31600',
      stake: '10000',
      strike: '5834115',
      expiry: 1795617000,
      exit: Number(MAINNET_EXIT),
      writer_pubkey: MAINNET_DESK.pubkey,
      writer_pk_script: '51208633dd23f452ea7cca529c86cff8b4e83f3e9b5d8e2a51d76a4992a7466d88f0',
      holder_pubkey: '1b84c5567b126440995d3ed5aaba0565d71e1834604819ff9c17f5e9d5dd078f',
      holder_pk_script: '5120954ab5a2fdcf7704a5f335bc05d870ccf63f10a045e620dbe1c22418887ecb99',
      backup_pubkey: MAINNET_BACKUP_PUBKEY,
      void_after: Number(PREDICT_VOID_AFTER),
      fallback_delay: Number(MAINNET_FALLBACK_DELAY),
      final_exit_delay: Number(MAINNET_FINAL_EXIT_DELAY),
      oracle_pubkey: MAINNET_ORACLE_PUBKEY,
      vault_address:
        'ark1qzpq904am6clw3pgqwyh4p02708fy4xs0hcpwt7rwfdttuxsjamecdfaav6d8xwzem5z7392s7vg9drf37ak6u7u7tuet6gyqsy4aasngwjts8',
      fill_txid: 'dd'.repeat(32),
    }

    const parsed = parseNostrPredictPosition(raw)
    expect(parsed).not.toBeNull()
    expect(parsed?.strike).toBe(5834115)
    expect(parsed?.oracle_pubkey).toBe(MAINNET_ORACLE_PUBKEY)
    expect(parsed?.fill_txid).toBe('dd'.repeat(32))

    expect(parseNostrPredictPosition({ ...raw, program_id: 'PredictVaultV2' })).toBeNull()
  })

  it('rejects kind-30078 position events from untrusted writers or non-pinned oracles', () => {
    const deskSk = generateSecretKey()
    const deskPk = getPublicKey(deskSk)
    const attackerSk = generateSecretKey()
    const attackerPk = getPublicKey(attackerSk)
    const holderScript = '5120954ab5a2fdcf7704a5f335bc05d870ccf63f10a045e620dbe1c22418887ecb99'

    const payload = (overrides: Record<string, unknown> = {}) => ({
      v: 1,
      type: 'option_position',
      program_id: PREDICT_VAULT_PROGRAM_ID,
      rfq_id: 'cc'.repeat(32),
      pair: PAIR,
      kind: 2,
      collateral: '31600',
      stake: '10000',
      strike: 5834115,
      expiry: 1795617000,
      exit: Number(MAINNET_EXIT),
      writer_pubkey: deskPk,
      writer_pk_script: '51208633dd23f452ea7cca529c86cff8b4e83f3e9b5d8e2a51d76a4992a7466d88f0',
      holder_pubkey: '1b84c5567b126440995d3ed5aaba0565d71e1834604819ff9c17f5e9d5dd078f',
      holder_pk_script: holderScript,
      backup_pubkey: MAINNET_BACKUP_PUBKEY,
      void_after: Number(PREDICT_VOID_AFTER),
      fallback_delay: Number(MAINNET_FALLBACK_DELAY),
      final_exit_delay: Number(MAINNET_FINAL_EXIT_DELAY),
      oracle_pubkey: MAINNET_ORACLE_PUBKEY,
      vault_address:
        'ark1qzpq904am6clw3pgqwyh4p02708fy4xs0hcpwt7rwfdttuxsjamecdfaav6d8xwzem5z7392s7vg9drf37ak6u7u7tuet6gyqsy4aasngwjts8',
      fill_txid: 'dd'.repeat(32),
      ...overrides,
    })

    const sign = (sk: Uint8Array, body: Record<string, unknown>) =>
      finalizeEvent(
        {
          kind: POSITION_KIND,
          created_at: Math.floor(Date.now() / 1000),
          tags: [['t', POSITION_TAG]],
          content: JSON.stringify(body),
        },
        sk,
      )

    const opts = {
      holderPkScript: holderScript,
      allowedWriters: [deskPk],
      expectedOraclePubkey: MAINNET_ORACLE_PUBKEY,
    }

    // Validly signed event from the configured desk passes.
    expect(acceptNostrPredictPosition(sign(deskSk, payload()), opts)?.fill_txid).toBe('dd'.repeat(32))

    // Validly signed event from an attacker naming themselves as writer_pubkey is rejected.
    expect(acceptNostrPredictPosition(sign(attackerSk, payload({ writer_pubkey: attackerPk })), opts)).toBeNull()

    // Valid desk signature with a non-pinned oracle pubkey is rejected.
    expect(acceptNostrPredictPosition(sign(deskSk, payload({ oracle_pubkey: '99'.repeat(32) })), opts)).toBeNull()
  })

  it('refuses to overwrite a locally funded position with a conflicting vault address', () => {
    const funded: PredictPosition = {
      id: 'rfq-1',
      network: 'bitcoin',
      mode: 'live',
      kind: 2,
      strikeCents: '5834115',
      stakeSats: '10000',
      payoutSats: '31600',
      multiplier: 3.16,
      expiry: 1795617000,
      deadline: 1795616832,
      exit: Number(MAINNET_EXIT),
      voidAfter: Number(PREDICT_VOID_AFTER),
      fallbackDelay: Number(MAINNET_FALLBACK_DELAY),
      finalExitDelay: Number(MAINNET_FINAL_EXIT_DELAY),
      holderAddress: 'ark1holder',
      holderPubkey: '11'.repeat(32),
      deskName: 'COINFLIP',
      deskPkHex: MAINNET_DESK.pubkey,
      backupPkHex: MAINNET_BACKUP_PUBKEY,
      oraclePkHex: MAINNET_ORACLE_PUBKEY,
      intentAddress: 'ark1intent-real',
      vaultAddress: 'ark1vault-real',
      phase: 'funded',
      refundable: false,
      createdAt: 1000,
    }

    const updated = upsertPredictPosition([funded], {
      ...funded,
      intentAddress: '',
      vaultAddress: 'ark1vault-spoofed',
      phase: 'filled',
    })
    expect(updated).toHaveLength(1)
    expect(updated[0].vaultAddress).toBe('ark1vault-real')
    expect(updated[0].phase).toBe('funded')
  })
})
