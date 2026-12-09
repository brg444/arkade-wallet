import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ARKADE_HTLC_SCRIPT_VERSION_STRICT,
  CLIENT_AGENT,
  PROTOCOL_HEADERS,
  StrictVhtlcScript,
  bytesToHex,
  deriveEvmAddress,
  type ArkadeToEvmSwapResponse,
  type StoredSwap,
  type SwapParams,
} from '@lendasat/lendaswap-sdk-pure'
import { ripemd160 } from '@noble/hashes/legacy.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { decodeFunctionData, encodeAbiParameters, encodeFunctionData, erc20Abi, keccak256, maxUint256 } from 'viem'
import {
  ARBITRUM_CHAIN_ID,
  KERNEL_V3_3_DELEGATE,
  SATORA_ARBITRUM_CALL_TARGETS,
  SATORA_ARBITRUM_DEPLOYMENTS,
  SATORA_ARBITRUM_LOCK_TOKENS,
  USDC_ARBITRUM_ADDRESS,
} from '../../../lib/usdc/config'
import {
  USDC_ARBITRUM_DOMAIN_SEPARATOR,
  claimVerifiedToUsdcSwap,
  encodeHtlcIsActiveCallData,
  fundVerifiedToArkadeSwap,
  verifyAndSnapshotToUsdcEvmTerms,
  verifyArbitrumHtlcActive,
  verifyToArkadeSwapTerms,
  verifyToUsdcVhtlc,
} from '../../../lib/usdc/satoraVerify'
import { createToArkadeSwap, createToUsdcSwap } from '../../../lib/usdc/satora'
import {
  SatoraFundingNotSubmitted,
  SatoraSwapRejected,
  type ToUsdcEvmTerms,
  type UsdcSwapRecord,
} from '../../../lib/usdc/swaps'
import type { UsdcSession } from '../../../lib/usdc/keys'

const smartAccountMocks = vi.hoisted(() => ({
  sendUserOperation: vi.fn<
    (params: { calls: { to: `0x${string}`; data: `0x${string}`; value: bigint }[] }) => Promise<string>
  >(async () => '0xuserop-hash'),
  waitForUserOperationReceipt: vi.fn(async () => ({
    success: true,
    receipt: { transactionHash: '0xclaim-tx-hash' },
  })),
  createSwapSmartAccountClient: vi.fn(),
}))

vi.mock('@lendasat/lendaswap-sdk-pure', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@lendasat/lendaswap-sdk-pure')>()
  return {
    ...actual,
    createSwapSmartAccountClient: (...args: unknown[]) => smartAccountMocks.createSwapSmartAccountClient(...args),
  }
})

const WALLET_ADDRESS = '0x9858EfFD232B4033E47d90003D41EC34EcaEda94'
const SERVER_EVM_ADDRESS = '0x5555555555555555555555555555555555555555'
const DEX_ROUTER_ADDRESS = '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45'
const ATTACKER_ADDRESS = '0x3333333333333333333333333333333333333333'

// Deterministic valid secp256k1 compressed pubkeys (x-coordinates on curve).
const USER_PUBKEY_HEX = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'
const SERVER_PUBKEY_HEX = '02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5'
const RECEIVER_PUBKEY_HEX = '02f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9'

const PREIMAGE_BYTES = new Uint8Array(32).fill(0x42)
const PREIMAGE_HASH = sha256(PREIMAGE_BYTES)
const HASH_LOCK = `0x${bytesToHex(PREIMAGE_HASH)}`
const SECRET_KEY = new Uint8Array(32).fill(0x11)
const CLAIM_EVM_ADDRESS = deriveEvmAddress(SECRET_KEY)

const hexToBytesLocal = (hex: string): Uint8Array => {
  const bytes = new Uint8Array(hex.length / 2)
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return bytes
}

const buildValidVhtlcAddress = (
  refundLocktime: number,
  delays = { claim: 512, refund: 1024, refundWithoutReceiver: 2048 },
  serverHex = SERVER_PUBKEY_HEX,
) => {
  const serverXOnly = hexToBytesLocal(serverHex).slice(1)
  const vhtlc = new StrictVhtlcScript({
    sender: hexToBytesLocal(USER_PUBKEY_HEX).slice(1),
    receiver: hexToBytesLocal(RECEIVER_PUBKEY_HEX).slice(1),
    server: serverXOnly,
    preimageHash: ripemd160(PREIMAGE_HASH),
    refundLocktime: BigInt(refundLocktime),
    unilateralClaimDelay: { type: 'seconds', value: BigInt(delays.claim) },
    unilateralRefundDelay: { type: 'seconds', value: BigInt(delays.refund) },
    unilateralRefundWithoutReceiverDelay: { type: 'seconds', value: BigInt(delays.refundWithoutReceiver) },
  })
  return vhtlc.address('ark', serverXOnly).encode()
}

const makeValidSwapFixture = (nowSec = Math.floor(Date.now() / 1000)) => {
  const vhtlcRefundLocktime = nowSec + 24 * 3600
  const evmRefundLocktime = nowSec + 12 * 3600
  const deployment = SATORA_ARBITRUM_DEPLOYMENTS[0]
  const lockToken = SATORA_ARBITRUM_LOCK_TOKENS[0]
  const vhtlcAddress = buildValidVhtlcAddress(vhtlcRefundLocktime)

  const swapParams: SwapParams = {
    secretKey: SECRET_KEY,
    publicKey: hexToBytesLocal(USER_PUBKEY_HEX),
    preimage: PREIMAGE_BYTES,
    preimageHash: PREIMAGE_HASH,
    userId: new Uint8Array(32).fill(0x22),
    keyIndex: 0,
  }

  const response = {
    id: 'swap-btc-usdc-1',
    status: 'pending',
    direction: 'arkade_to_evm',
    created_at: new Date(nowSec * 1000).toISOString(),
    source_amount: '100000',
    target_amount: '95000000',
    fee_sats: 1000,
    arkade_htlc_script_version: ARKADE_HTLC_SCRIPT_VERSION_STRICT,
    arkade_server_pk: SERVER_PUBKEY_HEX,
    sender_pk: USER_PUBKEY_HEX,
    receiver_pk: RECEIVER_PUBKEY_HEX,
    hash_lock: HASH_LOCK,
    btc_vhtlc_address: vhtlcAddress,
    vhtlc_refund_locktime: vhtlcRefundLocktime,
    unilateral_claim_delay: 512,
    unilateral_refund_delay: 1024,
    unilateral_refund_without_receiver_delay: 2048,
    evm_chain_id: ARBITRUM_CHAIN_ID,
    evm_htlc_kind: 'erc20',
    evm_htlc_version: deployment.htlcVersion,
    evm_htlc_address: deployment.htlcAddress,
    evm_coordinator_address: deployment.coordinatorAddress,
    wbtc_address: lockToken,
    evm_expected_sats: '1000000000000000',
    evm_refund_locktime: evmRefundLocktime,
    server_evm_address: SERVER_EVM_ADDRESS,
    client_evm_address: CLAIM_EVM_ADDRESS,
    target_evm_address: WALLET_ADDRESS,
    source_token: { chain: 'Arkade', token_id: 'btc', symbol: 'BTC', name: 'Bitcoin', decimals: 8 },
    target_token: {
      chain: '42161',
      token_id: USDC_ARBITRUM_ADDRESS,
      symbol: 'USDC',
      name: 'USD Coin',
      decimals: 6,
    },
    chain: '42161',
    network: 'bitcoin',
  } as unknown as ArkadeToEvmSwapResponse

  return { response, swapParams, nowSec }
}

describe('Satora BTC -> USD local VHTLC verification (#2)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('accepts a swap whose VHTLC matches locally reconstructed parameters and snapshots immutable EVM terms', async () => {
    const { response, swapParams } = makeValidSwapFixture()
    const deleteSwap = vi.fn(async () => {})
    const client = {
      createArkadeToEvmSwapGeneric: vi.fn(async () => ({ response, swapParams })),
      deleteSwap,
    } as unknown as Parameters<typeof createToUsdcSwap>[0]

    const created = await createToUsdcSwap(
      client,
      { address: WALLET_ADDRESS } as UsdcSession,
      BigInt(100_000),
      'ark1refundme',
      { arkServerPubkey: SERVER_PUBKEY_HEX, network: 'bitcoin' },
    )

    expect(created.vhtlcAddress).toBe(response.btc_vhtlc_address)
    expect(created.record.evmTerms).toMatchObject({
      chainId: ARBITRUM_CHAIN_ID,
      htlcAddress: SATORA_ARBITRUM_DEPLOYMENTS[0].htlcAddress,
      coordinatorAddress: SATORA_ARBITRUM_DEPLOYMENTS[0].coordinatorAddress,
      lockToken: SATORA_ARBITRUM_LOCK_TOKENS[0],
      destination: WALLET_ADDRESS.toLowerCase(),
      claimEvmAddress: CLAIM_EVM_ADDRESS.toLowerCase(),
      hashLock: HASH_LOCK,
    })
    expect(deleteSwap).not.toHaveBeenCalled()
  })

  it('rejects a server-substituted btc_vhtlc_address and deletes the unfunded swap before anything is sent', async () => {
    const { response, swapParams } = makeValidSwapFixture()
    const tampered = { ...response, btc_vhtlc_address: 'ark1attackercontrolledaddressnotavhtlc' }
    const deleteSwap = vi.fn(async () => {})
    const client = {
      createArkadeToEvmSwapGeneric: vi.fn(async () => ({ response: tampered, swapParams })),
      deleteSwap,
    } as unknown as Parameters<typeof createToUsdcSwap>[0]

    await expect(
      createToUsdcSwap(client, { address: WALLET_ADDRESS } as UsdcSession, BigInt(100_000), 'ark1refundme', {
        arkServerPubkey: SERVER_PUBKEY_HEX,
        network: 'bitcoin',
      }),
    ).rejects.toThrow(SatoraSwapRejected)
    expect(deleteSwap).toHaveBeenCalledWith(response.id)
  })

  it('rejects a VHTLC built against an untrusted Arkade server pubkey', () => {
    const { response, swapParams, nowSec } = makeValidSwapFixture()
    const rogueServerHex = RECEIVER_PUBKEY_HEX
    const rogueResponse = {
      ...response,
      arkade_server_pk: rogueServerHex,
      btc_vhtlc_address: buildValidVhtlcAddress(response.vhtlc_refund_locktime, undefined, rogueServerHex),
    }

    expect(() =>
      verifyToUsdcVhtlc({
        response: rogueResponse,
        swapParams,
        arkServerPubkey: SERVER_PUBKEY_HEX,
        network: 'bitcoin',
        nowSec,
      }),
    ).toThrow(SatoraSwapRejected)
  })

  it('rejects hostile refund locktimes, unilateral delays, and unrecognized script versions', () => {
    const { response, swapParams, nowSec } = makeValidSwapFixture()

    expect(() =>
      verifyToUsdcVhtlc({
        response: { ...response, vhtlc_refund_locktime: nowSec + 365 * 24 * 3600 },
        swapParams,
        arkServerPubkey: SERVER_PUBKEY_HEX,
        nowSec,
      }),
    ).toThrow(SatoraSwapRejected)

    expect(() =>
      verifyToUsdcVhtlc({
        response: { ...response, unilateral_refund_delay: 90 * 24 * 3600 },
        swapParams,
        arkServerPubkey: SERVER_PUBKEY_HEX,
        nowSec,
      }),
    ).toThrow(SatoraSwapRejected)

    expect(() =>
      verifyToUsdcVhtlc({
        response: { ...response, arkade_htlc_script_version: 2 },
        swapParams,
        arkServerPubkey: SERVER_PUBKEY_HEX,
        nowSec,
      }),
    ).toThrow(SatoraSwapRejected)
  })

  it('rejects unrecognized EVM coordinator or HTLC addresses at creation time', () => {
    const { response, nowSec } = makeValidSwapFixture()
    expect(() =>
      verifyAndSnapshotToUsdcEvmTerms({
        response: { ...response, evm_coordinator_address: ATTACKER_ADDRESS },
        expectedHashLock: HASH_LOCK,
        expectedClaimAddress: CLAIM_EVM_ADDRESS,
        expectedDestination: WALLET_ADDRESS,
        checkCreationLocktimeWindow: true,
        nowSec,
      }),
    ).toThrow(SatoraSwapRejected)
  })
})

describe('Satora BTC -> USD verified claim preimage protection (#3)', () => {
  const makeClaimFixtures = () => {
    const { response, nowSec } = makeValidSwapFixture()
    const evmTerms: ToUsdcEvmTerms = verifyAndSnapshotToUsdcEvmTerms({
      response,
      expectedHashLock: HASH_LOCK,
      expectedClaimAddress: CLAIM_EVM_ADDRESS,
      expectedDestination: WALLET_ADDRESS,
      checkCreationLocktimeWindow: true,
      nowSec,
    })
    const record: UsdcSwapRecord = {
      id: response.id,
      direction: 'toUsdc',
      createdAt: nowSec * 1000,
      updatedAt: nowSec * 1000,
      sourceAmount: '100000',
      targetAmount: '95000000',
      status: 'serverfunded',
      arkAddress: 'ark1refundme',
      funded: true,
      evmTerms,
    }
    const storedSwap = {
      version: 1,
      swapId: response.id,
      keyIndex: 0,
      preimage: bytesToHex(PREIMAGE_BYTES),
      preimageHash: bytesToHex(PREIMAGE_HASH),
      secretKey: bytesToHex(SECRET_KEY),
      publicKey: USER_PUBKEY_HEX,
      userId: '22'.repeat(32),
      // Even if Satora's stored response were mutated to attacker addresses, pinned evmTerms + destination win.
      response: {
        ...response,
        target_evm_address: ATTACKER_ADDRESS,
        evm_coordinator_address: ATTACKER_ADDRESS,
        evm_expected_sats: '1',
      },
      storedAt: nowSec * 1000,
      updatedAt: nowSec * 1000,
    } as unknown as StoredSwap
    return { evmTerms, record, storedSwap, nowSec }
  }

  beforeEach(() => {
    vi.clearAllMocks()
    smartAccountMocks.createSwapSmartAccountClient.mockResolvedValue({
      client: {
        sendUserOperation: smartAccountMocks.sendUserOperation,
        waitForUserOperationReceipt: smartAccountMocks.waitForUserOperationReceipt,
      },
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('refuses to disclose the preimage when the Arbitrum HTLC is not active on-chain', async () => {
    const { record, storedSwap, nowSec } = makeClaimFixtures()
    const fetchMock = vi.fn<(url: string | URL) => Promise<Response>>(
      async () =>
        new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: `0x${'0'.repeat(64)}` }), { status: 200 }),
    )
    vi.stubGlobal('fetch', fetchMock)

    await expect(claimVerifiedToUsdcSwap({ storedSwap, record, destination: WALLET_ADDRESS, nowSec })).rejects.toThrow(
      SatoraSwapRejected,
    )

    // Only the Arbitrum RPC isActive check ran — never touched DEX API or bundler/paymaster.
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0][0])).toContain('arbitrum.io')
    expect(smartAccountMocks.createSwapSmartAccountClient).not.toHaveBeenCalled()
    expect(smartAccountMocks.sendUserOperation).not.toHaveBeenCalled()
  })

  it('refuses to claim when the EVM HTLC timelock margin is too short', async () => {
    const { evmTerms, nowSec } = makeClaimFixtures()
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    await expect(
      verifyArbitrumHtlcActive({ ...evmTerms, refundLocktime: nowSec + 30 }, 'https://arb1.arbitrum.io/rpc', nowSec),
    ).rejects.toThrow(SatoraSwapRejected)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('refuses to disclose the preimage when Satora returns a dust estimated_amount_out', async () => {
    const { record, storedSwap, nowSec } = makeClaimFixtures()
    const fetchMock = vi.fn(async (url: string | URL) => {
      if (String(url).includes('dex-calldata/fund')) {
        return new Response(
          JSON.stringify({
            estimated_amount_out: '1',
            payload: { kind: 'evm', calls: [{ target: DEX_ROUTER_ADDRESS, value: '0', data: '0xdeadbeef' }] },
          }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: `0x${'0'.repeat(63)}1` }), { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)

    await expect(claimVerifiedToUsdcSwap({ storedSwap, record, destination: WALLET_ADDRESS, nowSec })).rejects.toThrow(
      /below reviewed minimum/i,
    )
    expect(smartAccountMocks.sendUserOperation).not.toHaveBeenCalled()
  })

  it('verifies HTLC on Arbitrum RPC first, enforces local minAmountOut, and pins coordinator and destination', async () => {
    const { evmTerms, record, storedSwap, nowSec } = makeClaimFixtures()
    expect(encodeHtlcIsActiveCallData(evmTerms).startsWith('0x160c723c')).toBe(true)

    const fetchOrder: string[] = []
    const fetchMock = vi.fn(async (url: string | URL) => {
      fetchOrder.push(String(url))
      if (String(url).includes('dex-calldata/fund')) {
        return new Response(
          JSON.stringify({
            estimated_amount_out: '94000000',
            payload: { kind: 'evm', calls: [{ target: DEX_ROUTER_ADDRESS, value: '0', data: '0x12345678' }] },
          }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: `0x${'0'.repeat(63)}1` }), { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const res = await claimVerifiedToUsdcSwap({ storedSwap, record, destination: WALLET_ADDRESS, nowSec })
    expect(res.txHash).toBe('0xclaim-tx-hash')
    expect(fetchOrder[0]).toContain('arbitrum.io')
    expect(fetchOrder[1]).toContain('/dex-calldata/fund')

    const callArg = smartAccountMocks.sendUserOperation.mock.calls[0][0]
    expect(callArg.calls[0].to).toBe(SATORA_ARBITRUM_DEPLOYMENTS[0].coordinatorAddress)

    const decoded = decodeFunctionData({
      abi: [
        {
          name: 'redeemAndExecute',
          type: 'function',
          stateMutability: 'nonpayable',
          inputs: [
            { name: 'preimage', type: 'bytes32' },
            { name: 'amount', type: 'uint256' },
            { name: 'token', type: 'address' },
            { name: 'sender', type: 'address' },
            { name: 'timelock', type: 'uint256' },
            {
              name: 'calls',
              type: 'tuple[]',
              components: [
                { name: 'target', type: 'address' },
                { name: 'value', type: 'uint256' },
                { name: 'data', type: 'bytes' },
              ],
            },
            { name: 'sweepToken', type: 'address' },
            { name: 'minAmountOut', type: 'uint256' },
            { name: 'destination', type: 'address' },
            { name: 'v', type: 'uint8' },
            { name: 'r', type: 'bytes32' },
            { name: 's', type: 'bytes32' },
          ],
          outputs: [],
        },
      ] as const,
      data: callArg.calls[0].data,
    })
    expect(decoded.functionName).toBe('redeemAndExecute')
    expect(decoded.args[1]).toBe(BigInt(evmTerms.expectedLockAmount))
    expect(decoded.args[2].toLowerCase()).toBe(evmTerms.lockToken.toLowerCase())
    expect(decoded.args[6].toLowerCase()).toBe(USDC_ARBITRUM_ADDRESS.toLowerCase())
    expect(decoded.args[7]).toBe(BigInt(94_000_000))
    expect(decoded.args[8].toLowerCase()).toBe(WALLET_ADDRESS.toLowerCase())
  })

  it('enforces explicit record.minTargetAmount floor above the default -2% tolerance on Arbitrum claim', async () => {
    const { record, storedSwap, nowSec } = makeClaimFixtures()
    // Reviewed target is 95 USDC (default -2% floor = 93.1 USDC), but user was promised at least 94.5 USDC.
    const recordWithFloor = { ...record, minTargetAmount: '94500000' }
    const fetchMock = vi.fn(async (url: string | URL) => {
      if (String(url).includes('dex-calldata/fund')) {
        return new Response(
          JSON.stringify({
            estimated_amount_out: '94000000', // above 93.1 default floor, but below 94.5 promised minTargetAmount
            payload: { kind: 'evm', calls: [{ target: DEX_ROUTER_ADDRESS, value: '0', data: '0x12345678' }] },
          }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: `0x${'0'.repeat(63)}1` }), { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)

    await expect(
      claimVerifiedToUsdcSwap({ storedSwap, record: recordWithFloor, destination: WALLET_ADDRESS, nowSec }),
    ).rejects.toThrow(/below reviewed minimum/i)
    expect(smartAccountMocks.sendUserOperation).not.toHaveBeenCalled()
  })
})

describe('Satora USD -> BTC Permit2 & creation-term pinning (#15)', () => {
  const ACCOUNT_KEY = new Uint8Array(32).fill(0x33)
  const ACCOUNT_ADDRESS = deriveEvmAddress(ACCOUNT_KEY)
  const SESSION: UsdcSession = {
    address: ACCOUNT_ADDRESS,
    privateKey: ACCOUNT_KEY,
    masterSeed: new Uint8Array(64).fill(0x44),
  }
  const ARK_TARGET = 'ark1qwalletreceiveaddress'
  const SOURCE_AMOUNT = BigInt(100_000_000)

  const computeCallsHash = (calls: { target: `0x${string}`; value: bigint; call_data: `0x${string}` }[]) =>
    keccak256(
      encodeAbiParameters(
        [
          {
            type: 'tuple[]',
            components: [
              { name: 'target', type: 'address' },
              { name: 'value', type: 'uint256' },
              { name: 'data', type: 'bytes' },
            ],
          },
        ],
        [calls.map((c) => ({ target: c.target, value: c.value, data: c.call_data }))],
      ),
    )

  const makeToArkadeCreationResponse = (nowSec = Math.floor(Date.now() / 1000)) => {
    const deployment = SATORA_ARBITRUM_DEPLOYMENTS[0]
    return {
      id: 'swap-usdc-btc-1',
      status: 'pending',
      direction: 'evm_to_arkade',
      created_at: new Date(nowSec * 1000).toISOString(),
      source_amount: SOURCE_AMOUNT.toString(),
      target_amount: '95000',
      evm_chain_id: ARBITRUM_CHAIN_ID,
      evm_htlc_kind: 'erc20',
      evm_htlc_version: deployment.htlcVersion,
      evm_htlc_address: deployment.htlcAddress,
      evm_coordinator_address: deployment.coordinatorAddress,
      evm_refund_locktime: nowSec + 12 * 3600,
      server_evm_address: SERVER_EVM_ADDRESS,
      target_arkade_address: ARK_TARGET,
      hash_lock: HASH_LOCK,
      source_token: {
        chain: '42161',
        token_id: USDC_ARBITRUM_ADDRESS,
        symbol: 'USDC',
        name: 'USD Coin',
        decimals: 6,
      },
    }
  }

  const makeFundingPayload = (
    calls: { target: `0x${string}`; value: bigint; call_data: `0x${string}` }[],
    nowSec: number,
    overrides: Record<string, unknown> = {},
  ) => {
    const deployment = SATORA_ARBITRUM_DEPLOYMENTS[0]
    return {
      coordinator_address: deployment.coordinatorAddress,
      htlc_address: deployment.htlcAddress,
      lock_token_address: SATORA_ARBITRUM_LOCK_TOKENS[0],
      source_token_address: USDC_ARBITRUM_ADDRESS,
      source_amount: SOURCE_AMOUNT.toString(),
      preimage_hash: HASH_LOCK,
      claim_address: SERVER_EVM_ADDRESS,
      timelock: nowSec + 12 * 3600,
      calls: calls.map((c) => ({ target: c.target, value: c.value.toString(), call_data: c.call_data })),
      calls_hash: computeCallsHash(calls),
      eip2612: {
        supported: true,
        already_approved: false,
        domain_separator: USDC_ARBITRUM_DOMAIN_SEPARATOR,
        nonce: 3,
      },
      ...overrides,
    }
  }

  const makeMockExpectationClient = (nowSec: number) => {
    const deployment = SATORA_ARBITRUM_DEPLOYMENTS[0]
    return {
      getEvmFundingExpectation: vi.fn(async () => ({
        hashLock: HASH_LOCK,
        terms: {
          chainId: ARBITRUM_CHAIN_ID,
          coordinator: deployment.coordinatorAddress.toLowerCase(),
          htlcAddress: deployment.htlcAddress.toLowerCase(),
          htlcKind: 'erc20',
          htlcVersion: deployment.htlcVersion,
          claimAddress: SERVER_EVM_ADDRESS.toLowerCase(),
          timelock: nowSec + 12 * 3600,
          sourceToken: USDC_ARBITRUM_ADDRESS.toLowerCase(),
          sourceAmount: SOURCE_AMOUNT.toString(),
        },
      })),
    }
  }

  it('rejects attacker coordinator, wrong chain, or wrong source token on createToArkadeSwap and deletes unfunded swap', async () => {
    const nowSec = Math.floor(Date.now() / 1000)
    const base = makeToArkadeCreationResponse(nowSec)
    const swapParams = { preimageHash: PREIMAGE_HASH }
    const deleteSwap = vi.fn(async () => {})

    const attackerClient = {
      createEvmToArkadeSwapGeneric: vi.fn(async () => ({
        response: { ...base, evm_coordinator_address: ATTACKER_ADDRESS },
        swapParams,
      })),
      deleteSwap,
    } as unknown as Parameters<typeof createToArkadeSwap>[0]

    await expect(createToArkadeSwap(attackerClient, SESSION, SOURCE_AMOUNT, ARK_TARGET)).rejects.toThrow(
      SatoraSwapRejected,
    )
    expect(deleteSwap).toHaveBeenCalledWith(base.id)

    expect(() =>
      verifyToArkadeSwapTerms({
        response: { ...base, evm_chain_id: 1 } as never,
        swapParams,
        expectedSourceAmount: SOURCE_AMOUNT,
        expectedTargetArkAddress: ARK_TARGET,
        nowSec,
      }),
    ).toThrow(SatoraSwapRejected)

    expect(() =>
      verifyToArkadeSwapTerms({
        response: { ...base, source_token: { ...base.source_token, token_id: ATTACKER_ADDRESS } } as never,
        swapParams,
        expectedSourceAmount: SOURCE_AMOUNT,
        expectedTargetArkAddress: ARK_TARGET,
        nowSec,
      }),
    ).toThrow(SatoraSwapRejected)
  })

  it('refuses to sign Permit2 when calls target an unpinned router contract', async () => {
    const nowSec = Math.floor(Date.now() / 1000)
    const maliciousCalls = [
      {
        target: USDC_ARBITRUM_ADDRESS as `0x${string}`,
        value: BigInt(0),
        call_data: encodeFunctionData({
          abi: erc20Abi,
          functionName: 'approve',
          args: [ATTACKER_ADDRESS, SOURCE_AMOUNT],
        }),
      },
      { target: ATTACKER_ADDRESS as `0x${string}`, value: BigInt(0), call_data: '0xdeadbeef' as `0x${string}` },
    ]
    const fetcher = vi.fn(async (input: string | URL) => {
      if (String(input).includes('swap-and-lock-calldata-permit2')) {
        return new Response(JSON.stringify(makeFundingPayload(maliciousCalls, nowSec)), { status: 200 })
      }
      throw new Error(`unexpected fetch ${String(input)}`)
    })

    await expect(
      fundVerifiedToArkadeSwap({
        client: makeMockExpectationClient(nowSec),
        session: SESSION,
        swapId: 'swap-usdc-btc-1',
        maxSourceAmount: SOURCE_AMOUNT,
        fetcher: fetcher as unknown as typeof fetch,
        nowSec,
      }),
    ).rejects.toThrow(SatoraSwapRejected)
    // Never posted a signature to /fund-gasless.
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('refuses to sign an EIP-2612 permit with a server-forged domain separator', async () => {
    const nowSec = Math.floor(Date.now() / 1000)
    const router = SATORA_ARBITRUM_CALL_TARGETS[0]
    const validCalls = [
      {
        target: USDC_ARBITRUM_ADDRESS as `0x${string}`,
        value: BigInt(0),
        call_data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [router, SOURCE_AMOUNT] }),
      },
      { target: router, value: BigInt(0), call_data: '0x12345678' as `0x${string}` },
    ]
    const forgedDomainPayload = makeFundingPayload(validCalls, nowSec, {
      eip2612: {
        supported: true,
        already_approved: false,
        domain_separator: `0x${'ff'.repeat(32)}`,
        nonce: 0,
      },
    })
    const fetcher = vi.fn(async (input: string | URL) => {
      if (String(input).includes('swap-and-lock-calldata-permit2')) {
        return new Response(JSON.stringify(forgedDomainPayload), { status: 200 })
      }
      if (String(input).includes('arbitrum.io')) {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x' }), { status: 200 })
      }
      throw new Error(`unexpected fetch ${String(input)}`)
    })

    await expect(
      fundVerifiedToArkadeSwap({
        client: makeMockExpectationClient(nowSec),
        session: SESSION,
        swapId: 'swap-usdc-btc-1',
        maxSourceAmount: SOURCE_AMOUNT,
        fetcher: fetcher as unknown as typeof fetch,
        nowSec,
      }),
    ).rejects.toThrow(/domain separator/i)
    expect(fetcher.mock.calls.some(([url]) => String(url).includes('/fund-gasless'))).toBe(false)
  })

  it('signs Permit2 + bounded EIP-2612 permit (never maxUint256) when deployment, router, lock token, and domain all verify', async () => {
    const nowSec = Math.floor(Date.now() / 1000)
    const router = SATORA_ARBITRUM_CALL_TARGETS[0]
    const validCalls = [
      {
        target: USDC_ARBITRUM_ADDRESS as `0x${string}`,
        value: BigInt(0),
        call_data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [router, SOURCE_AMOUNT] }),
      },
      { target: router, value: BigInt(0), call_data: '0x12345678' as `0x${string}` },
    ]
    let postedBody: Record<string, unknown> | undefined
    const fetcher = vi.fn(async (input: string | URL, init?: RequestInit) => {
      if (String(input).includes('swap-and-lock-calldata-permit2')) {
        return new Response(JSON.stringify(makeFundingPayload(validCalls, nowSec)), { status: 200 })
      }
      if (String(input).includes('arbitrum.io')) {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x' }), { status: 200 })
      }
      if (String(input).includes('/fund-gasless')) {
        postedBody = JSON.parse(String(init?.body)) as Record<string, unknown>
        return new Response(JSON.stringify({ id: 'swap-usdc-btc-1', message: 'ok', tx_hash: '0xfund-tx' }), {
          status: 200,
        })
      }
      throw new Error(`unexpected fetch ${String(input)}`)
    })

    const res = await fundVerifiedToArkadeSwap({
      client: makeMockExpectationClient(nowSec),
      session: SESSION,
      swapId: 'swap-usdc-btc-1',
      maxSourceAmount: SOURCE_AMOUNT,
      fetcher: fetcher as unknown as typeof fetch,
      nowSec,
    })

    expect(res.txHash).toBe('0xfund-tx')
    expect(postedBody?.permit2_signature).toMatch(/^0x[0-9a-f]{130}$/)
    const permit = postedBody?.eip2612_permit as { value: string; nonce: number }
    expect(permit.value).toBe(SOURCE_AMOUNT.toString())
    expect(permit.value).not.toBe(maxUint256.toString())
    expect(permit.nonce).toBe(3)
  })

  it('allows canonical Arbitrum One Uniswap V3 SwapRouter in Permit2 funding calls', async () => {
    const nowSec = Math.floor(Date.now() / 1000)
    const uniswapV3Router = '0xE592427A0AEce92De3Edee1F18E0157C05861564' as const
    expect(SATORA_ARBITRUM_CALL_TARGETS.map((addr) => addr.toLowerCase())).toContain(uniswapV3Router.toLowerCase())
    const validCalls = [
      {
        target: USDC_ARBITRUM_ADDRESS as `0x${string}`,
        value: BigInt(0),
        call_data: encodeFunctionData({
          abi: erc20Abi,
          functionName: 'approve',
          args: [uniswapV3Router, SOURCE_AMOUNT],
        }),
      },
      { target: uniswapV3Router, value: BigInt(0), call_data: '0xc04b8d59' as `0x${string}` },
    ]
    const fetcher = vi.fn(async (input: string | URL) => {
      if (String(input).includes('swap-and-lock-calldata-permit2')) {
        return new Response(JSON.stringify(makeFundingPayload(validCalls, nowSec)), { status: 200 })
      }
      if (String(input).includes('arbitrum.io')) {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x' }), { status: 200 })
      }
      if (String(input).includes('/fund-gasless')) {
        return new Response(JSON.stringify({ id: 'swap-usdc-btc-1', message: 'ok', tx_hash: '0xuniv3-tx' }), {
          status: 200,
        })
      }
      throw new Error(`unexpected fetch ${String(input)}`)
    })

    const res = await fundVerifiedToArkadeSwap({
      client: makeMockExpectationClient(nowSec),
      session: SESSION,
      swapId: 'swap-usdc-btc-1',
      maxSourceAmount: SOURCE_AMOUNT,
      fetcher: fetcher as unknown as typeof fetch,
      nowSec,
    })

    expect(res.txHash).toBe('0xuniv3-tx')
  })

  it('sends Satora protocol headers and signs wrapped Kernel ERC-1271 signatures for EIP-7702 Kernel V3.3 accounts', async () => {
    const nowSec = Math.floor(Date.now() / 1000)
    const router = '0xE592427A0AEce92De3Edee1F18E0157C05861564' as const
    const validCalls = [
      {
        target: USDC_ARBITRUM_ADDRESS as `0x${string}`,
        value: BigInt(0),
        call_data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [router, SOURCE_AMOUNT] }),
      },
      { target: router, value: BigInt(0), call_data: '0xc04b8d59' as `0x${string}` },
    ]
    const kernelBytecode = `0xef0100${KERNEL_V3_3_DELEGATE.slice(2).toLowerCase()}`
    const seenHeaders: Record<string, Record<string, string>> = {}
    let postedBody: Record<string, unknown> | undefined
    const fetcher = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('swap-and-lock-calldata-permit2')) {
        seenHeaders.permit2 = (init?.headers ?? {}) as Record<string, string>
        return new Response(JSON.stringify(makeFundingPayload(validCalls, nowSec)), { status: 200 })
      }
      if (url.includes('arbitrum.io')) {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: kernelBytecode }), { status: 200 })
      }
      if (url.includes('/fund-gasless')) {
        seenHeaders.fund = (init?.headers ?? {}) as Record<string, string>
        postedBody = JSON.parse(String(init?.body)) as Record<string, unknown>
        return new Response(JSON.stringify({ id: 'swap-usdc-btc-1', message: 'ok', tx_hash: '0xkernel-tx' }), {
          status: 200,
        })
      }
      throw new Error(`unexpected fetch ${url}`)
    })

    const res = await fundVerifiedToArkadeSwap({
      client: makeMockExpectationClient(nowSec),
      session: SESSION,
      swapId: 'swap-usdc-btc-1',
      maxSourceAmount: SOURCE_AMOUNT,
      fetcher: fetcher as unknown as typeof fetch,
      nowSec,
    })

    expect(res.txHash).toBe('0xkernel-tx')
    expect(seenHeaders.permit2).toMatchObject({ 'X-Lendaswap-Client': CLIENT_AGENT, ...PROTOCOL_HEADERS })
    expect(seenHeaders.fund).toMatchObject({
      'X-Lendaswap-Client': CLIENT_AGENT,
      ...PROTOCOL_HEADERS,
      'content-type': 'application/json',
    })
    // Kernel V3.3 ERC-1271 wrapped signatures are 66 bytes (0x00 sudo prefix + 65-byte ECDSA sig).
    expect(postedBody?.permit2_signature).toMatch(/^0x00[0-9a-f]{130}$/)
    const permit = postedBody?.eip2612_permit as { signature: string; value: string; nonce: number }
    expect(permit.signature).toMatch(/^0x00[0-9a-f]{130}$/)
    expect(permit.value).toBe(SOURCE_AMOUNT.toString())
  })

  it('rejects accounts delegated to an unexpected EIP-7702 contract', async () => {
    const nowSec = Math.floor(Date.now() / 1000)
    const router = '0xE592427A0AEce92De3Edee1F18E0157C05861564' as const
    const validCalls = [
      {
        target: USDC_ARBITRUM_ADDRESS as `0x${string}`,
        value: BigInt(0),
        call_data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [router, SOURCE_AMOUNT] }),
      },
      { target: router, value: BigInt(0), call_data: '0xc04b8d59' as `0x${string}` },
    ]
    const fetcher = vi.fn(async (input: string | URL) => {
      const url = String(input)
      if (url.includes('swap-and-lock-calldata-permit2')) {
        return new Response(JSON.stringify(makeFundingPayload(validCalls, nowSec)), { status: 200 })
      }
      if (url.includes('arbitrum.io')) {
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: 1, result: `0xef0100${ATTACKER_ADDRESS.slice(2).toLowerCase()}` }),
          { status: 200 },
        )
      }
      throw new Error(`unexpected fetch ${url}`)
    })

    await expect(
      fundVerifiedToArkadeSwap({
        client: makeMockExpectationClient(nowSec),
        session: SESSION,
        swapId: 'swap-usdc-btc-1',
        maxSourceAmount: SOURCE_AMOUNT,
        fetcher: fetcher as unknown as typeof fetch,
        nowSec,
      }),
    ).rejects.toThrow(SatoraSwapRejected)
    expect(fetcher.mock.calls.some(([url]) => String(url).includes('/fund-gasless'))).toBe(false)
  })

  it('throws SatoraFundingNotSubmitted when Permit2 calldata lookup fails before relay submission', async () => {
    const nowSec = Math.floor(Date.now() / 1000)
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ error: 'bad request' }), { status: 400 }))

    await expect(
      fundVerifiedToArkadeSwap({
        client: makeMockExpectationClient(nowSec),
        session: SESSION,
        swapId: 'swap-usdc-btc-1',
        maxSourceAmount: SOURCE_AMOUNT,
        fetcher: fetcher as unknown as typeof fetch,
        nowSec,
      }),
    ).rejects.toThrow(SatoraFundingNotSubmitted)
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
})
