import { DelegateVtxo, networks } from '@arkade-os/sdk'
import { decrypt, encrypt, getConversationKey } from 'nostr-tools/nip44'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  getPredictNetworkProfile,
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
  RFQ_KIND,
} from '../../../lib/predict/constants'
import { bindPredictContracts, payoutVtxo } from '../../../lib/predict/contracts'
import { bytesToHex, hexToBytes } from '../../../lib/contracts/bytes'
import {
  acceptNostrPredictPosition,
  collectRfqReplies,
  openReply,
  parseNostrPredictPosition,
  parseRfqReply,
  verifyNostrPredictPosition,
  watchNostrPredictPositions,
} from '../../../lib/predict/nostrRfq'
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

  it('verifyNostrPredictPosition accepts an authentic re-derived vault and rejects tampered terms or keys', () => {
    const serverKey = hexToBytes('038202bebddeb1f7442803897a85eaf3ce9254d07df0172fc3725ab5f0d097779c')
    const emulatorKey = hexToBytes('0239c196415da47b26456a101daaa12ba9e445bfe153197f1e2b750bf40e52092e')
    const holderPk = hexToBytes('1b84c5567b126440995d3ed5aaba0565d71e1834604819ff9c17f5e9d5dd078f')
    const profile = getPredictNetworkProfile('bitcoin')
    const holderAddress = payoutVtxo(holderPk, serverKey, MAINNET_EXIT)
      .address(networks.bitcoin.hrp, serverKey.subarray(1))
      .encode()

    const validPos = parseNostrPredictPosition({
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
      writer_pubkey: MAINNET_DESK.pubkey,
      writer_pk_script: '51208633dd23f452ea7cca529c86cff8b4e83f3e9b5d8e2a51d76a4992a7466d88f0',
      holder_pubkey: bytesToHex(holderPk),
      holder_pk_script: '5120954ab5a2fdcf7704a5f335bc05d870ccf63f10a045e620dbe1c22418887ecb99',
      backup_pubkey: MAINNET_BACKUP_PUBKEY,
      void_after: Number(PREDICT_VOID_AFTER),
      fallback_delay: Number(MAINNET_FALLBACK_DELAY),
      final_exit_delay: Number(MAINNET_FINAL_EXIT_DELAY),
      oracle_pubkey: MAINNET_ORACLE_PUBKEY,
      vault_address:
        'ark1qzpq904am6clw3pgqwyh4p02708fy4xs0hcpwt7rwfdttuxsjamecdfaav6d8xwzem5z7392s7vg9drf37ak6u7u7tuet6gyqsy4aasngwjts8',
      fill_txid: 'dd'.repeat(32),
    })!

    const opts = {
      holderAddress,
      profile,
      serverKey,
      emulatorKey,
      expectedOraclePubkey: MAINNET_ORACLE_PUBKEY,
      backupPubkey: MAINNET_BACKUP_PUBKEY,
    }

    expect(verifyNostrPredictPosition(validPos, opts)).toBe(true)
    expect(verifyNostrPredictPosition({ ...validPos, vault_address: 'ark1spoofed' }, opts)).toBe(false)
    expect(verifyNostrPredictPosition({ ...validPos, strike: 5_900_000 }, opts)).toBe(false)
    expect(verifyNostrPredictPosition({ ...validPos, collateral: '50000' }, opts)).toBe(false)
    expect(verifyNostrPredictPosition({ ...validPos, writer_pk_script: `5120${'aa'.repeat(32)}` }, opts)).toBe(false)
    expect(verifyNostrPredictPosition({ ...validPos, backup_pubkey: '99'.repeat(32) }, opts)).toBe(false)
    expect(verifyNostrPredictPosition({ ...validPos, oracle_pubkey: '88'.repeat(32) }, opts)).toBe(false)
    expect(verifyNostrPredictPosition({ ...validPos, exit: 123 }, opts)).toBe(false)
  })

  it('verifyNostrPredictPosition accepts a DelegateVtxo-bound vault and rejects spoofed holder_pubkey', () => {
    const serverKey = hexToBytes('038202bebddeb1f7442803897a85eaf3ce9254d07df0172fc3725ab5f0d097779c')
    const emulatorKey = hexToBytes('0239c196415da47b26456a101daaa12ba9e445bfe153197f1e2b750bf40e52092e')
    const holderPk = hexToBytes('1b84c5567b126440995d3ed5aaba0565d71e1834604819ff9c17f5e9d5dd078f')
    const delegatePk = hexToBytes('2b84c5567b126440995d3ed5aaba0565d71e1834604819ff9c17f5e9d5dd078f')
    const profile = getPredictNetworkProfile('bitcoin')
    const delegateScript = new DelegateVtxo.Script({
      pubKey: holderPk,
      serverPubKey: serverKey.subarray(1),
      delegatePubKey: delegatePk,
      csvTimelock: { type: 'seconds', value: MAINNET_EXIT },
    })
    const holderAddress = delegateScript.address(networks.bitcoin.hrp, serverKey.subarray(1)).encode()

    const bound = bindPredictContracts({
      kind: 2,
      strike: 5_834_115n,
      collateral: 31_600n,
      stake: 10_000n,
      expiry: 1_795_617_000n,
      deadline: 1_795_616_970n,
      exit: MAINNET_EXIT,
      writerPk: hexToBytes(MAINNET_DESK.pubkey),
      holderPk,
      holderPayoutKey: delegateScript.tweakedPublicKey,
      oraclePk: hexToBytes(MAINNET_ORACLE_PUBKEY),
      backupPk: hexToBytes(MAINNET_BACKUP_PUBKEY),
      voidAfter: PREDICT_VOID_AFTER,
      fallbackDelay: MAINNET_FALLBACK_DELAY,
      finalExitDelay: MAINNET_FINAL_EXIT_DELAY,
      readFee: PREDICT_READ_FEE,
      serverKey,
      emulatorKey,
      hrp: networks.bitcoin.hrp,
    })

    const delegatePos = parseNostrPredictPosition({
      v: 1,
      type: 'option_position',
      program_id: PREDICT_VAULT_PROGRAM_ID,
      rfq_id: 'cd'.repeat(32),
      pair: PAIR,
      kind: 2,
      collateral: '31600',
      stake: '10000',
      strike: 5_834_115,
      expiry: 1_795_617_000,
      exit: Number(MAINNET_EXIT),
      writer_pubkey: MAINNET_DESK.pubkey,
      writer_pk_script: bytesToHex(bound.writerPkScript),
      holder_pubkey: bytesToHex(holderPk),
      holder_pk_script: bytesToHex(delegateScript.pkScript),
      backup_pubkey: MAINNET_BACKUP_PUBKEY,
      void_after: Number(PREDICT_VOID_AFTER),
      fallback_delay: Number(MAINNET_FALLBACK_DELAY),
      final_exit_delay: Number(MAINNET_FINAL_EXIT_DELAY),
      oracle_pubkey: MAINNET_ORACLE_PUBKEY,
      vault_address: bound.vaultAddress,
      fill_txid: 'de'.repeat(32),
    })!

    const opts = {
      holderAddress,
      profile,
      serverKey,
      emulatorKey,
      expectedOraclePubkey: MAINNET_ORACLE_PUBKEY,
      backupPubkey: MAINNET_BACKUP_PUBKEY,
    }
    expect(verifyNostrPredictPosition(delegatePos, opts)).toBe(true)
    expect(verifyNostrPredictPosition({ ...delegatePos, holder_pubkey: MAINNET_ORACLE_PUBKEY }, opts)).toBe(false)
    expect(
      verifyNostrPredictPosition({ ...delegatePos, holder_pubkey: bytesToHex(delegateScript.tweakedPublicKey) }, opts),
    ).toBe(false)
  })
})

describe('predict Nostr RFQ encryption and relay transport', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('openReply decrypts NIP-44 quote/refusal payloads and returns null on wrong key or invalid ciphertext', () => {
    const clientSk = generateSecretKey()
    const clientPk = getPublicKey(clientSk)
    const deskSk = generateSecretKey()
    const deskPk = getPublicKey(deskSk)
    const otherSk = generateSecretKey()

    const refusal = { v: 1, type: 'rfq_refusal', rfq_id: 'ab'.repeat(32), reason: 'paused' }
    const content = encrypt(JSON.stringify(refusal), getConversationKey(deskSk, clientPk))

    expect(openReply(clientSk, { pubkey: deskPk, content })).toEqual(refusal)
    expect(openReply(otherSk, { pubkey: deskPk, content })).toBeNull()
    expect(openReply(clientSk, { pubkey: deskPk, content: 'not-nip44' })).toBeNull()
  })

  it('collectRfqReplies subscribes, publishes encrypted request on EOSE, filters mismatched replies, and returns valid quote', async () => {
    const deskSk = generateSecretKey()
    const deskPk = getPublicKey(deskSk)
    const rfqId = 'ef'.repeat(32)
    const wrongRfqId = '12'.repeat(32)

    const quoteBody = {
      v: 1,
      type: 'rfq_quote',
      rfq_id: rfqId,
      pair: PAIR,
      from_amount: '10000',
      to_amount: '19000',
      solver_pubkey: deskPk,
      valid_until: 1_800_000_030,
      profile: {
        writer_pubkey: deskPk,
        writer_pk_script: `5120${'aa'.repeat(32)}`,
        backup_pubkey: MAINNET_BACKUP_PUBKEY,
        void_after: Number(PREDICT_VOID_AFTER),
        fallback_delay: Number(MAINNET_FALLBACK_DELAY),
        final_exit_delay: Number(MAINNET_FINAL_EXIT_DELAY),
        oracle_pubkey: MAINNET_ORACLE_PUBKEY,
        deadline: 1_800_000_030,
        exit: Number(MAINNET_EXIT),
        intent_address: 'ark1intent',
        vault_address: 'ark1vault',
      },
    }

    const decryptedRequests: unknown[] = []

    class MockWebSocket {
      static CONNECTING = 0
      static OPEN = 1
      static CLOSING = 2
      static CLOSED = 3
      readyState = MockWebSocket.CONNECTING
      private listeners = new Map<string, ((ev: { data?: string }) => void)[]>()
      private subId = ''

      constructor(public url: string) {
        queueMicrotask(() => {
          this.readyState = MockWebSocket.OPEN
          this.emit('open', {})
        })
      }

      addEventListener(type: string, fn: (ev: { data?: string }) => void) {
        const list = this.listeners.get(type) ?? []
        list.push(fn)
        this.listeners.set(type, list)
      }

      private emit(type: string, ev: { data?: string }) {
        for (const fn of this.listeners.get(type) ?? []) fn(ev)
      }

      send(raw: string) {
        const frame = JSON.parse(raw) as unknown[]
        if (frame[0] === 'REQ') {
          this.subId = String(frame[1])
          queueMicrotask(() => this.emit('message', { data: JSON.stringify(['EOSE', this.subId]) }))
        } else if (frame[0] === 'EVENT') {
          const ev = frame[1] as { pubkey: string; content: string }
          const convKey = getConversationKey(deskSk, ev.pubkey)
          decryptedRequests.push(JSON.parse(decrypt(ev.content, convKey)))

          const sendReply = (body: unknown, idSuffix: string) => {
            const sealed = finalizeEvent(
              {
                kind: RFQ_KIND,
                created_at: Math.floor(Date.now() / 1000),
                tags: [['p', ev.pubkey]],
                content: encrypt(JSON.stringify(body), convKey),
              },
              deskSk,
            )
            this.emit('message', { data: JSON.stringify(['EVENT', this.subId, { ...sealed, id: idSuffix }]) })
          }

          queueMicrotask(() => {
            // Ignored: malformed JSON frame, undecryptable event, and wrong rfq_id
            this.emit('message', { data: 'not-json' })
            this.emit('message', {
              data: JSON.stringify([
                'EVENT',
                this.subId,
                {
                  id: 'bad-cipher',
                  pubkey: deskPk,
                  kind: RFQ_KIND,
                  created_at: 1,
                  tags: [],
                  content: 'corrupted',
                  sig: '0'.repeat(128),
                },
              ]),
            })
            sendReply({ ...quoteBody, rfq_id: wrongRfqId }, 'wrong-rfq')
            sendReply(quoteBody, 'valid-quote')
          })
        }
      }

      close() {
        this.readyState = MockWebSocket.CLOSED
      }
    }

    vi.stubGlobal('WebSocket', MockWebSocket)

    const replies = await collectRfqReplies({
      relays: ['wss://relay.example'],
      recipients: [deskPk],
      payload: {
        v: 1,
        type: 'rfq_request',
        rfq_id: rfqId,
        pair: PAIR,
        amount_side: 'from',
        amount: '10000',
        profile: {
          kind: 2,
          strike: 6_500_000,
          expiry: 1_800_000_300,
          holder_pubkey: '11'.repeat(32),
          holder_pk_script: `5120${'11'.repeat(32)}`,
        },
      },
      timeoutMs: 2_000,
    })

    expect(decryptedRequests).toHaveLength(1)
    expect(replies).toHaveLength(1)
    expect(replies[0]!.from).toBe(deskPk)
    expect(replies[0]!.message.type).toBe('rfq_quote')
    if (replies[0]!.message.type === 'rfq_quote') {
      expect(replies[0]!.message.to_amount).toBe('19000')
    }
  })

  it('collectRfqReplies rejects when the relay responds with OK false', async () => {
    const deskPk = getPublicKey(generateSecretKey())

    class RejectingWebSocket {
      static CONNECTING = 0
      static OPEN = 1
      static CLOSING = 2
      static CLOSED = 3
      readyState = RejectingWebSocket.CONNECTING
      private listeners = new Map<string, ((ev: { data?: string }) => void)[]>()
      private subId = ''

      constructor() {
        queueMicrotask(() => {
          this.readyState = RejectingWebSocket.OPEN
          for (const fn of this.listeners.get('open') ?? []) fn({})
        })
      }

      addEventListener(type: string, fn: (ev: { data?: string }) => void) {
        const list = this.listeners.get(type) ?? []
        list.push(fn)
        this.listeners.set(type, list)
      }

      send(raw: string) {
        const frame = JSON.parse(raw) as unknown[]
        if (frame[0] === 'REQ') {
          this.subId = String(frame[1])
          queueMicrotask(() => {
            for (const fn of this.listeners.get('message') ?? []) {
              fn({ data: JSON.stringify(['EOSE', this.subId]) })
            }
          })
        } else if (frame[0] === 'EVENT') {
          const ev = frame[1] as { id: string }
          queueMicrotask(() => {
            for (const fn of this.listeners.get('message') ?? []) {
              fn({ data: JSON.stringify(['OK', ev.id, false, 'rate-limited']) })
            }
          })
        }
      }

      close() {
        this.readyState = RejectingWebSocket.CLOSED
      }
    }

    vi.stubGlobal('WebSocket', RejectingWebSocket)

    await expect(
      collectRfqReplies({
        relays: ['wss://relay.example'],
        recipients: [deskPk],
        payload: {
          v: 1,
          type: 'rfq_request',
          rfq_id: 'ef'.repeat(32),
          pair: PAIR,
          amount_side: 'from',
          amount: '10000',
          profile: {
            kind: 2,
            strike: 6_500_000,
            expiry: 1_800_000_300,
            holder_pubkey: '11'.repeat(32),
            holder_pk_script: `5120${'11'.repeat(32)}`,
          },
        },
        timeoutMs: 2_000,
      }),
    ).rejects.toThrow('rate-limited')
  })

  it('watchNostrPredictPositions scopes REQ filter by allowed authors (#27)', async () => {
    const sentFrames: unknown[][] = []
    class CaptureWebSocket {
      static CONNECTING = 0
      static OPEN = 1
      static CLOSING = 2
      static CLOSED = 3
      readyState = CaptureWebSocket.CONNECTING
      private listeners = new Map<string, ((ev: { data?: string }) => void)[]>()
      constructor() {
        queueMicrotask(() => {
          this.readyState = CaptureWebSocket.OPEN
          for (const fn of this.listeners.get('open') ?? []) fn({})
        })
      }
      addEventListener(type: string, fn: (ev: { data?: string }) => void) {
        const list = this.listeners.get(type) ?? []
        list.push(fn)
        this.listeners.set(type, list)
      }
      send(raw: string) {
        sentFrames.push(JSON.parse(raw) as unknown[])
      }
      close() {
        this.readyState = CaptureWebSocket.CLOSED
      }
    }

    vi.stubGlobal('WebSocket', CaptureWebSocket)
    const holderPk = '11'.repeat(32)
    const sub = watchNostrPredictPositions({
      relays: ['wss://relay.example'],
      holderPkScript: `5120${'22'.repeat(32)}`,
      allowedWriters: [MAINNET_DESK.pubkey],
      holderPubkey: holderPk,
      expectedOraclePubkey: MAINNET_ORACLE_PUBKEY,
      onPosition: vi.fn(),
    })
    await Promise.resolve()
    sub.close()

    expect(sentFrames).toHaveLength(1)
    expect(sentFrames[0]![0]).toBe('REQ')
    expect(sentFrames[0]![2]).toEqual({
      kinds: [POSITION_KIND],
      '#t': [POSITION_TAG],
      authors: [MAINNET_DESK.pubkey.toLowerCase(), holderPk],
    })
  })
})
