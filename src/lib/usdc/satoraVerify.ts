/**
 * Client-side cryptographic verification and verified Arbitrum claim execution
 * for Satora Bitcoin → USD (`arkade_to_evm`) swaps.
 *
 * Security invariants enforced here:
 * 1. Before funding, the Arkade VHTLC address is reconstructed locally from the
 *    wallet's own preimage hash, refund pubkey, and trusted `operatorInfo` server
 *    pubkey, with bounded refund locktime and unilateral delays.
 * 2. Before funding (and again before claiming), Arbitrum HTLC/Coordinator
 *    contracts, BTC lock token, destination address, claim key, and hash lock
 *    are checked against compiled-in allowlists and creation-time terms.
 * 3. Before disclosing the preimage on claim, the wallet verifies on-chain via
 *    its own Arbitrum RPC that the exact HTLC is active with safe remaining
 *    timelock, and enforces a local `minAmountOut` floor derived from the
 *    reviewed payout before signing `redeemAndExecute`.
 *
 * Imported only from `satora.ts` so it stays in the lazy Satora chunk.
 */
import {
  ARKADE_HTLC_SCRIPT_VERSION_STRICT,
  CLIENT_AGENT,
  PERMIT2_ADDRESS,
  PROTOCOL_HEADERS,
  StrictVhtlcScript,
  buildPermit2TypedData,
  bytesToHex,
  checkFundingPayload,
  createSwapSmartAccountClient,
  deriveEvmAddress,
  hexToBytes,
  isKernelDelegation,
  kernelErc1271Digest,
  parseEip7702Delegation,
  signEvmDigest,
  wrapKernelErc1271Signature,
  type ArkadeToEvmSwapResponse,
  type Client,
  type EvmSigner,
  type EvmToArkadeSwapResponse,
  type FundingPayload,
  type StoredSwap,
  type SwapParams,
} from '@lendasat/lendaswap-sdk-pure'
import { ripemd160 } from '@noble/hashes/legacy.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { domainSeparator, encodeAbiParameters, encodeFunctionData, hashTypedData, keccak256, toHex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { arbitrum } from 'viem/chains'
import { isMainnet } from '../constants'
import {
  ARBITRUM_CHAIN_ID,
  SATORA_ARBITRUM_CALL_TARGETS,
  SATORA_ARBITRUM_DEPLOYMENTS,
  SATORA_ARBITRUM_LOCK_TOKENS,
  SATORA_DEFAULT_AA_CONFIG,
  SATORA_DEFAULT_API_URL,
  USDC_ARBITRUM_ADDRESS,
  usdcConfig,
} from './config'
import type { UsdcSession } from './keys'
import { SatoraFundingNotSubmitted, SatoraSwapRejected, type ToUsdcEvmTerms, type UsdcSwapRecord } from './swaps'

export const MIN_VHTLC_REFUND_LOCKTIME_S = 60
export const MAX_VHTLC_REFUND_LOCKTIME_S = 7 * 24 * 60 * 60
export const MIN_UNILATERAL_DELAY_S = 512
export const MAX_UNILATERAL_DELAY_S = 14 * 24 * 60 * 60
export const MIN_EVM_REFUND_LOCKTIME_S = 60
export const MAX_EVM_REFUND_LOCKTIME_S = 7 * 24 * 60 * 60
/** Refuse to reveal the preimage if the EVM HTLC expires within 2 minutes. */
export const MIN_EVM_CLAIM_MARGIN_S = 120
/** Minimum claim payout floor relative to reviewed targetAmount (5% covers 1% DEX slippage, pool/peg spread, and brief BTC volatility while still blocking dust/drain payloads). */
export const CLAIM_MIN_OUT_TOLERANCE_BPS = BigInt(500)

const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000'
const UINT_STRING_RE = /^\d+$/
const HEX_DATA_RE = /^0x([0-9a-fA-F]{2})*$/

const HTLC_IS_ACTIVE_ABI = [
  {
    name: 'isActive',
    type: 'function',
    stateMutability: 'view',
    inputs: [
      { name: 'preimageHash', type: 'bytes32' },
      { name: 'amount', type: 'uint256' },
      { name: 'token', type: 'address' },
      { name: 'refundAddress', type: 'address' },
      { name: 'claimAddress', type: 'address' },
      { name: 'timelock', type: 'uint256' },
    ],
    outputs: [{ name: '', type: 'bool' }],
  },
] as const

const REDEEM_AND_EXECUTE_ABI = [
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
] as const

const COORDINATOR_CALLS_PARAM = [
  {
    type: 'tuple[]',
    components: [
      { name: 'target', type: 'address' },
      { name: 'value', type: 'uint256' },
      { name: 'data', type: 'bytes' },
    ],
  },
] as const

export interface CoordinatorCall {
  target: `0x${string}`
  value: bigint
  data: `0x${string}`
}

const strip0x = (value: string): string => value.replace(/^0x/i, '').toLowerCase()

const normalizeBytes32Hex = (value: string | undefined, label: string): `0x${string}` => {
  if (!value) throw new SatoraSwapRejected(`missing ${label}`)
  const clean = strip0x(value)
  if (!/^[0-9a-f]{64}$/.test(clean)) throw new SatoraSwapRejected(`invalid ${label}`)
  return `0x${clean}`
}

const normalizeAddress = (value: string | undefined, label: string): `0x${string}` => {
  if (!value || !EVM_ADDRESS_RE.test(value)) throw new SatoraSwapRejected(`invalid ${label}`)
  const lower = value.toLowerCase() as `0x${string}`
  if (lower === ZERO_ADDRESS) throw new SatoraSwapRejected(`zero ${label}`)
  return lower
}

const toXOnlyPubKey = (input: string | Uint8Array | undefined, label: string): Uint8Array => {
  if (!input) throw new SatoraSwapRejected(`missing ${label}`)
  let bytes: Uint8Array
  if (typeof input === 'string') {
    const clean = strip0x(input)
    if (!/^[0-9a-f]+$/.test(clean) || (clean.length !== 64 && clean.length !== 66)) {
      throw new SatoraSwapRejected(`invalid ${label}`)
    }
    bytes = hexToBytes(clean)
  } else {
    bytes = input
  }
  if (bytes.length === 33) {
    if (bytes[0] !== 0x02 && bytes[0] !== 0x03) throw new SatoraSwapRejected(`invalid ${label} prefix`)
    return bytes.slice(1)
  }
  if (bytes.length === 32) return bytes
  throw new SatoraSwapRejected(`invalid ${label} length`)
}

const bytesEqual = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((byte, idx) => byte === b[idx])

const assertBoundedInt = (value: unknown, min: number, max: number, label: string): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new SatoraSwapRejected(`${label} out of allowed bounds`)
  }
  return value
}

const matchAllowedDeployment = (htlcAddress: string, coordinatorAddress: string, htlcVersion?: number) => {
  const htlc = htlcAddress.toLowerCase()
  const coordinator = coordinatorAddress.toLowerCase()
  const deployment = SATORA_ARBITRUM_DEPLOYMENTS.find(
    (entry) => entry.htlcAddress.toLowerCase() === htlc && entry.coordinatorAddress.toLowerCase() === coordinator,
  )
  if (!deployment) throw new SatoraSwapRejected('unrecognized Satora Arbitrum HTLC or coordinator contract')
  if (htlcVersion !== undefined && htlcVersion !== deployment.htlcVersion) {
    throw new SatoraSwapRejected(`unexpected HTLC contract version ${htlcVersion}`)
  }
  return deployment
}

const assertAllowedLockToken = (tokenAddress: string): `0x${string}` => {
  const normalized = normalizeAddress(tokenAddress, 'lock token')
  const match = SATORA_ARBITRUM_LOCK_TOKENS.find((allowed) => allowed.toLowerCase() === normalized)
  if (!match) throw new SatoraSwapRejected(`unrecognized Arbitrum lock token ${tokenAddress}`)
  return match
}

/**
 * Reconstructs the Arkade VHTLC address locally from the wallet's own preimage
 * hash, refund pubkey, and trusted `operatorInfo` server pubkey, and enforces bounds
 * on the refund locktime and unilateral exit delays before any sats leave.
 */
export const verifyToUsdcVhtlc = ({
  response,
  swapParams,
  arkServerPubkey,
  network = 'bitcoin',
  nowSec = Math.floor(Date.now() / 1000),
}: {
  response: Pick<
    ArkadeToEvmSwapResponse,
    | 'arkade_htlc_script_version'
    | 'arkade_server_pk'
    | 'btc_vhtlc_address'
    | 'hash_lock'
    | 'receiver_pk'
    | 'sender_pk'
    | 'unilateral_claim_delay'
    | 'unilateral_refund_delay'
    | 'unilateral_refund_without_receiver_delay'
    | 'vhtlc_refund_locktime'
  >
  swapParams: Pick<SwapParams, 'preimageHash' | 'publicKey'>
  arkServerPubkey: string
  network?: string
  nowSec?: number
}): void => {
  if (response.arkade_htlc_script_version !== ARKADE_HTLC_SCRIPT_VERSION_STRICT) {
    throw new SatoraSwapRejected(
      `unsupported Arkade VHTLC script version ${String(response.arkade_htlc_script_version)}`,
    )
  }
  if (swapParams.preimageHash.length !== 32) {
    throw new SatoraSwapRejected('invalid local preimage hash')
  }
  const localHashLock = `0x${bytesToHex(swapParams.preimageHash)}`
  const serverHashLock = normalizeBytes32Hex(response.hash_lock, 'hash_lock')
  if (serverHashLock !== localHashLock) {
    throw new SatoraSwapRejected('swap hash lock does not match local preimage hash')
  }

  const localUserPk = toXOnlyPubKey(swapParams.publicKey, 'local refund pubkey')
  const responseSenderPk = toXOnlyPubKey(response.sender_pk, 'sender_pk')
  if (!bytesEqual(localUserPk, responseSenderPk)) {
    throw new SatoraSwapRejected('swap refund pubkey does not match local key')
  }

  const trustedServerPk = toXOnlyPubKey(arkServerPubkey, 'trusted Arkade server pubkey')
  const responseServerPk = toXOnlyPubKey(response.arkade_server_pk, 'arkade_server_pk')
  if (!bytesEqual(trustedServerPk, responseServerPk)) {
    throw new SatoraSwapRejected('swap Arkade server pubkey does not match trusted server')
  }

  const receiverPk = toXOnlyPubKey(response.receiver_pk, 'receiver_pk')
  if (bytesEqual(receiverPk, localUserPk) || bytesEqual(receiverPk, trustedServerPk)) {
    throw new SatoraSwapRejected('swap receiver pubkey collides with local or server key')
  }

  const refundLocktime = assertBoundedInt(
    response.vhtlc_refund_locktime,
    nowSec + MIN_VHTLC_REFUND_LOCKTIME_S,
    nowSec + MAX_VHTLC_REFUND_LOCKTIME_S,
    'vhtlc_refund_locktime',
  )
  const unilateralClaimDelay = assertBoundedInt(
    response.unilateral_claim_delay,
    MIN_UNILATERAL_DELAY_S,
    MAX_UNILATERAL_DELAY_S,
    'unilateral_claim_delay',
  )
  const unilateralRefundDelay = assertBoundedInt(
    response.unilateral_refund_delay,
    MIN_UNILATERAL_DELAY_S,
    MAX_UNILATERAL_DELAY_S,
    'unilateral_refund_delay',
  )
  const unilateralRefundWithoutReceiverDelay = assertBoundedInt(
    response.unilateral_refund_without_receiver_delay,
    MIN_UNILATERAL_DELAY_S,
    MAX_UNILATERAL_DELAY_S,
    'unilateral_refund_without_receiver_delay',
  )

  const preimageHash160 = ripemd160(swapParams.preimageHash)
  let computedAddress: string
  try {
    const vhtlc = new StrictVhtlcScript({
      sender: localUserPk,
      receiver: receiverPk,
      server: trustedServerPk,
      preimageHash: preimageHash160,
      refundLocktime: BigInt(refundLocktime),
      unilateralClaimDelay: { type: 'seconds', value: BigInt(unilateralClaimDelay) },
      unilateralRefundDelay: { type: 'seconds', value: BigInt(unilateralRefundDelay) },
      unilateralRefundWithoutReceiverDelay: {
        type: 'seconds',
        value: BigInt(unilateralRefundWithoutReceiverDelay),
      },
    })
    const hrp = isMainnet(network) ? 'ark' : 'tark'
    computedAddress = vhtlc.address(hrp, trustedServerPk).encode()
  } catch (err) {
    throw new SatoraSwapRejected(
      `failed to reconstruct Arkade VHTLC: ${err instanceof Error ? err.message : String(err)}`,
    )
  }

  if (computedAddress !== response.btc_vhtlc_address) {
    throw new SatoraSwapRejected('Satora VHTLC address does not match locally reconstructed script')
  }
}

/**
 * Validates the Arbitrum HTLC parameters returned at creation (or loaded from a
 * pre-upgrade local swap record) and returns an immutable snapshot for claim.
 */
export const verifyAndSnapshotToUsdcEvmTerms = ({
  response,
  expectedHashLock,
  expectedClaimAddress,
  expectedDestination,
  checkCreationLocktimeWindow,
  nowSec = Math.floor(Date.now() / 1000),
}: {
  response: Partial<ArkadeToEvmSwapResponse>
  expectedHashLock: string
  expectedClaimAddress: string
  expectedDestination: string
  checkCreationLocktimeWindow: boolean
  nowSec?: number
}): ToUsdcEvmTerms => {
  if (response.evm_chain_id !== ARBITRUM_CHAIN_ID) {
    throw new SatoraSwapRejected(`unexpected EVM chain ${String(response.evm_chain_id)}`)
  }
  if (response.evm_htlc_kind !== undefined && response.evm_htlc_kind !== 'erc20') {
    throw new SatoraSwapRejected(`unsupported EVM HTLC kind ${String(response.evm_htlc_kind)}`)
  }
  const htlcAddress = normalizeAddress(response.evm_htlc_address, 'evm_htlc_address')
  const coordinatorAddress = normalizeAddress(response.evm_coordinator_address, 'evm_coordinator_address')
  const deployment = matchAllowedDeployment(htlcAddress, coordinatorAddress, response.evm_htlc_version)
  const lockToken = assertAllowedLockToken(response.wbtc_address ?? '')

  const targetTokenId = response.target_token?.token_id
  if (!targetTokenId || targetTokenId.toLowerCase() !== USDC_ARBITRUM_ADDRESS.toLowerCase()) {
    throw new SatoraSwapRejected('swap target token is not Arbitrum USDC')
  }

  const destination = normalizeAddress(expectedDestination, 'destination')
  if (response.target_evm_address) {
    const responseDest = normalizeAddress(response.target_evm_address, 'target_evm_address')
    if (responseDest !== destination) {
      throw new SatoraSwapRejected('swap target address does not match this wallet')
    }
  }

  const claimEvmAddress = normalizeAddress(expectedClaimAddress, 'local claim address')
  const responseClaimAddr = normalizeAddress(response.client_evm_address, 'client_evm_address')
  if (responseClaimAddr !== claimEvmAddress) {
    throw new SatoraSwapRejected('swap claim address does not match locally derived key')
  }

  const serverEvmAddress = normalizeAddress(response.server_evm_address, 'server_evm_address')
  const hashLock = normalizeBytes32Hex(expectedHashLock, 'local hash_lock')
  const responseHashLock = normalizeBytes32Hex(response.hash_lock, 'hash_lock')
  if (responseHashLock !== hashLock) {
    throw new SatoraSwapRejected('swap hash lock does not match local preimage')
  }

  const expectedLockAmount = String(response.evm_expected_sats ?? '')
  if (!UINT_STRING_RE.test(expectedLockAmount) || BigInt(expectedLockAmount) <= BigInt(0)) {
    throw new SatoraSwapRejected('invalid evm_expected_sats')
  }

  const refundLocktime = checkCreationLocktimeWindow
    ? assertBoundedInt(
        response.evm_refund_locktime,
        nowSec + MIN_EVM_REFUND_LOCKTIME_S,
        nowSec + MAX_EVM_REFUND_LOCKTIME_S,
        'evm_refund_locktime',
      )
    : assertBoundedInt(response.evm_refund_locktime, 1, Number.MAX_SAFE_INTEGER, 'evm_refund_locktime')

  return {
    chainId: ARBITRUM_CHAIN_ID,
    htlcAddress: deployment.htlcAddress,
    coordinatorAddress: deployment.coordinatorAddress,
    htlcVersion: deployment.htlcVersion,
    lockToken,
    expectedLockAmount,
    serverEvmAddress,
    claimEvmAddress,
    destination,
    refundLocktime,
    hashLock,
  }
}

/** Re-validates a persisted `ToUsdcEvmTerms` snapshot against local keys and allowlists. */
export const verifyPinnedToUsdcEvmTerms = (
  terms: ToUsdcEvmTerms,
  expected: { hashLock: string; claimAddress: string; destination: string },
): ToUsdcEvmTerms => {
  if (terms.chainId !== ARBITRUM_CHAIN_ID) throw new SatoraSwapRejected(`unexpected EVM chain ${terms.chainId}`)
  const deployment = matchAllowedDeployment(terms.htlcAddress, terms.coordinatorAddress, terms.htlcVersion)
  const lockToken = assertAllowedLockToken(terms.lockToken)
  const hashLock = normalizeBytes32Hex(terms.hashLock, 'hashLock')
  if (hashLock !== normalizeBytes32Hex(expected.hashLock, 'expected hashLock')) {
    throw new SatoraSwapRejected('pinned hash lock does not match local preimage')
  }
  const claimEvmAddress = normalizeAddress(terms.claimEvmAddress, 'claimEvmAddress')
  if (claimEvmAddress !== normalizeAddress(expected.claimAddress, 'expected claimAddress')) {
    throw new SatoraSwapRejected('pinned claim address does not match local key')
  }
  const destination = normalizeAddress(terms.destination, 'destination')
  if (destination !== normalizeAddress(expected.destination, 'expected destination')) {
    throw new SatoraSwapRejected('pinned destination does not match this wallet')
  }
  const serverEvmAddress = normalizeAddress(terms.serverEvmAddress, 'serverEvmAddress')
  if (!UINT_STRING_RE.test(terms.expectedLockAmount) || BigInt(terms.expectedLockAmount) <= BigInt(0)) {
    throw new SatoraSwapRejected('invalid pinned expectedLockAmount')
  }
  assertBoundedInt(terms.refundLocktime, 1, Number.MAX_SAFE_INTEGER, 'refundLocktime')

  return {
    chainId: ARBITRUM_CHAIN_ID,
    htlcAddress: deployment.htlcAddress,
    coordinatorAddress: deployment.coordinatorAddress,
    htlcVersion: deployment.htlcVersion,
    lockToken,
    expectedLockAmount: terms.expectedLockAmount,
    serverEvmAddress,
    claimEvmAddress,
    destination,
    refundLocktime: terms.refundLocktime,
    hashLock,
  }
}

export const computeMinClaimOutput = (reviewedTargetAmount: bigint): bigint => {
  if (reviewedTargetAmount <= BigInt(0)) {
    throw new SatoraSwapRejected('swap has no positive reviewed target amount')
  }
  return (reviewedTargetAmount * (BigInt(10_000) - CLAIM_MIN_OUT_TOLERANCE_BPS)) / BigInt(10_000)
}

export const encodeHtlcIsActiveCallData = (terms: ToUsdcEvmTerms): `0x${string}` =>
  encodeFunctionData({
    abi: HTLC_IS_ACTIVE_ABI,
    functionName: 'isActive',
    args: [
      terms.hashLock as `0x${string}`,
      BigInt(terms.expectedLockAmount),
      terms.lockToken as `0x${string}`,
      terms.serverEvmAddress as `0x${string}`,
      terms.claimEvmAddress as `0x${string}`,
      BigInt(terms.refundLocktime),
    ],
  })

/**
 * Confirms directly against the wallet's own Arbitrum RPC that the exact
 * expected HTLC is active on-chain with a safe margin before refund expiry.
 * Runs BEFORE any preimage is signed or sent to a bundler/paymaster.
 */
export const verifyArbitrumHtlcActive = async (
  terms: ToUsdcEvmTerms,
  rpcUrl: string = usdcConfig().rpcUrl,
  nowSec: number = Math.floor(Date.now() / 1000),
): Promise<void> => {
  matchAllowedDeployment(terms.htlcAddress, terms.coordinatorAddress, terms.htlcVersion)
  assertAllowedLockToken(terms.lockToken)

  if (terms.refundLocktime - nowSec < MIN_EVM_CLAIM_MARGIN_S) {
    throw new SatoraSwapRejected('Arbitrum HTLC timelock has too little remaining margin to claim safely')
  }

  const data = encodeHtlcIsActiveCallData(terms)
  const res = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_call',
      params: [{ to: terms.htlcAddress, data }, 'latest'],
    }),
  })
  if (!res.ok) throw new Error(`Arbitrum RPC eth_call failed: ${res.status}`)
  const body = (await res.json()) as { result?: string; error?: { message?: string } }
  if (body.error) throw new Error(body.error.message ?? 'Arbitrum RPC eth_call failed')
  const raw = body.result
  if (!raw || !/^0x[0-9a-fA-F]{64}$/.test(raw) || BigInt(raw) !== BigInt(1)) {
    throw new SatoraSwapRejected('Arbitrum HTLC lock is not active on-chain for the expected swap terms')
  }
}

export const computeCoordinatorCallsHash = (calls: readonly CoordinatorCall[]): `0x${string}` =>
  keccak256(encodeAbiParameters(COORDINATOR_CALLS_PARAM, [calls]))

export const buildRedeemDigest = (params: {
  htlcAddress: `0x${string}`
  htlcVersion: number
  chainId: number
  preimage: `0x${string}`
  amount: bigint
  token: `0x${string}`
  sender: `0x${string}`
  timelock: number
  caller: `0x${string}`
  destination: `0x${string}`
  sweepToken: `0x${string}`
  minAmountOut: bigint
  callsHash: `0x${string}`
}): `0x${string}` =>
  hashTypedData({
    domain: {
      name: 'HTLCErc20',
      version: String(params.htlcVersion),
      chainId: params.chainId,
      verifyingContract: params.htlcAddress,
    },
    types: {
      Redeem: [
        { name: 'preimage', type: 'bytes32' },
        { name: 'amount', type: 'uint256' },
        { name: 'token', type: 'address' },
        { name: 'sender', type: 'address' },
        { name: 'timelock', type: 'uint256' },
        { name: 'caller', type: 'address' },
        { name: 'destination', type: 'address' },
        { name: 'sweepToken', type: 'address' },
        { name: 'minAmountOut', type: 'uint256' },
        { name: 'callsHash', type: 'bytes32' },
      ],
    },
    primaryType: 'Redeem',
    message: {
      preimage: params.preimage,
      amount: params.amount,
      token: params.token,
      sender: params.sender,
      timelock: BigInt(params.timelock),
      caller: params.caller,
      destination: params.destination,
      sweepToken: params.sweepToken,
      minAmountOut: params.minAmountOut,
      callsHash: params.callsHash,
    },
  })

export const encodeRedeemAndExecuteCallData = (params: {
  preimage: `0x${string}`
  amount: bigint
  token: `0x${string}`
  sender: `0x${string}`
  timelock: number
  calls: readonly CoordinatorCall[]
  sweepToken: `0x${string}`
  minAmountOut: bigint
  destination: `0x${string}`
  v: number
  r: `0x${string}`
  s: `0x${string}`
}): `0x${string}` =>
  encodeFunctionData({
    abi: REDEEM_AND_EXECUTE_ABI,
    functionName: 'redeemAndExecute',
    args: [
      params.preimage,
      params.amount,
      params.token,
      params.sender,
      BigInt(params.timelock),
      params.calls,
      params.sweepToken,
      params.minAmountOut,
      params.destination,
      params.v,
      params.r,
      params.s,
    ],
  })

const keyToKernelOwnerSigner = (secretKey: Uint8Array): EvmSigner => {
  const account = privateKeyToAccount(toHex(secretKey))
  const unsupported = (method: string) => async (): Promise<never> => {
    throw new Error(`keyToKernelOwnerSigner: ${method} is not supported on sponsored UserOp claim`)
  }
  return {
    address: account.address,
    chainId: ARBITRUM_CHAIN_ID,
    signMessage: ({ raw }) => account.signMessage({ message: { raw: raw as `0x${string}` } }),
    signTypedData: (typedData) =>
      account.signTypedData({
        domain: {
          ...typedData.domain,
          verifyingContract: typedData.domain.verifyingContract as `0x${string}` | undefined,
        },
        types: typedData.types,
        primaryType: typedData.primaryType,
        message: typedData.message,
      }),
    signAuthorization: async (auth) => {
      const signed = await account.signAuthorization({
        chainId: auth.chainId,
        address: auth.contractAddress as `0x${string}`,
        nonce: auth.nonce,
      })
      return {
        r: signed.r,
        s: signed.s,
        v: signed.v !== undefined ? Number(signed.v) : undefined,
        yParity: signed.yParity ?? 0,
        chainId: signed.chainId,
        address: signed.address,
        nonce: signed.nonce,
      }
    },
    sendTransaction: unsupported('sendTransaction'),
    waitForReceipt: unsupported('waitForReceipt'),
    getTransaction: unsupported('getTransaction'),
    call: unsupported('call'),
  }
}

interface DexCalldataFundResponse {
  estimated_amount_out?: string
  payload?: {
    kind?: string
    calls?: { target?: string; value?: string; data?: string }[]
  }
}

const satoraApiHeaders = (extra?: Record<string, string>): Record<string, string> => ({
  'X-Lendaswap-Client': CLIENT_AGENT,
  ...PROTOCOL_HEADERS,
  ...extra,
})

const fetchVerifiedDexCalls = async (
  terms: ToUsdcEvmTerms,
  minPayoutFloor: bigint,
  apiBaseUrl: string,
): Promise<{ calls: CoordinatorCall[]; minAmountOut: bigint }> => {
  const base = apiBaseUrl.replace(/\/+$/, '')
  const res = await fetch(`${base}/dex-calldata/fund`, {
    method: 'POST',
    headers: satoraApiHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify({
      from: { kind: 'evm', chain_id: ARBITRUM_CHAIN_ID, address: terms.lockToken },
      to: { kind: 'evm', chain_id: ARBITRUM_CHAIN_ID, address: USDC_ARBITRUM_ADDRESS },
      amount: { kind: 'exact_in', value: terms.expectedLockAmount },
      sender: terms.coordinatorAddress,
      slippage_bps: 100,
    }),
  })
  if (!res.ok) throw new Error(`Failed to fetch /dex-calldata/fund: ${res.status}`)
  const body = (await res.json()) as DexCalldataFundResponse
  if (body.payload?.kind !== 'evm' || !Array.isArray(body.payload.calls) || body.payload.calls.length === 0) {
    throw new SatoraSwapRejected('Satora returned invalid DEX calldata for claim')
  }

  const estRaw = String(body.estimated_amount_out ?? '')
  if (!UINT_STRING_RE.test(estRaw)) {
    throw new SatoraSwapRejected('Satora returned invalid estimated_amount_out')
  }
  const serverEstimate = BigInt(estRaw)
  if (serverEstimate < minPayoutFloor) {
    throw new SatoraSwapRejected(
      `Satora claim output (${serverEstimate.toString()}) is below reviewed minimum (${minPayoutFloor.toString()})`,
    )
  }

  const forbiddenTargets = new Set([terms.htlcAddress.toLowerCase(), terms.coordinatorAddress.toLowerCase()])
  const calls: CoordinatorCall[] = body.payload.calls.map((entry) => {
    const target = normalizeAddress(entry.target, 'DEX call target')
    if (forbiddenTargets.has(target)) {
      throw new SatoraSwapRejected(`DEX call targets protected Satora contract ${target}`)
    }
    const rawValue = String(entry.value ?? '0')
    if (!UINT_STRING_RE.test(rawValue) || BigInt(rawValue) !== BigInt(0)) {
      throw new SatoraSwapRejected('DEX call must not attach native value')
    }
    if (!entry.data || !HEX_DATA_RE.test(entry.data)) {
      throw new SatoraSwapRejected('DEX call contains invalid hex data')
    }
    return { target, value: BigInt(0), data: entry.data as `0x${string}` }
  })

  return {
    calls,
    minAmountOut: serverEstimate > minPayoutFloor ? serverEstimate : minPayoutFloor,
  }
}

/**
 * Claims an `arkade_to_evm` swap directly after:
 * 1. Verifying creation-time Arbitrum HTLC terms against local preimage/key,
 *    wallet destination address, and compiled-in contract allowlists;
 * 2. Verifying via the wallet's own Arbitrum RPC that the HTLC is active on-chain
 *    with safe timelock margin;
 * 3. Verifying DEX calldata and enforcing a local `minAmountOut` floor derived
 *    from the reviewed `targetAmount`.
 */
export const claimVerifiedToUsdcSwap = async ({
  storedSwap,
  record,
  destination,
  nowSec = Math.floor(Date.now() / 1000),
}: {
  storedSwap: StoredSwap
  record: UsdcSwapRecord
  destination: string
  nowSec?: number
}): Promise<{ txHash: string }> => {
  const preimageBytes = hexToBytes(strip0x(storedSwap.preimage))
  if (preimageBytes.length !== 32) throw new SatoraSwapRejected('stored swap preimage is invalid')
  const secretKeyBytes = hexToBytes(strip0x(storedSwap.secretKey))
  if (secretKeyBytes.length !== 32) throw new SatoraSwapRejected('stored swap secret key is invalid')

  const localHashLock = `0x${bytesToHex(sha256(preimageBytes))}`
  const localClaimAddress = deriveEvmAddress(secretKeyBytes)
  const expectedDestination = normalizeAddress(destination, 'wallet USDC address')

  const evmTerms = record.evmTerms
    ? verifyPinnedToUsdcEvmTerms(record.evmTerms, {
        hashLock: localHashLock,
        claimAddress: localClaimAddress,
        destination: expectedDestination,
      })
    : verifyAndSnapshotToUsdcEvmTerms({
        response: storedSwap.response as Partial<ArkadeToEvmSwapResponse>,
        expectedHashLock: localHashLock,
        expectedClaimAddress: localClaimAddress,
        expectedDestination,
        checkCreationLocktimeWindow: false,
        nowSec,
      })

  const { rpcUrl, satoraApiUrl } = usdcConfig()
  await verifyArbitrumHtlcActive(evmTerms, rpcUrl, nowSec)

  const reviewedTarget = UINT_STRING_RE.test(record.targetAmount) ? BigInt(record.targetAmount) : BigInt(0)
  const defaultFloor = computeMinClaimOutput(reviewedTarget)
  const explicitMinTarget =
    record.minTargetAmount && UINT_STRING_RE.test(record.minTargetAmount) ? BigInt(record.minTargetAmount) : BigInt(0)
  const minPayoutFloor = explicitMinTarget > defaultFloor ? explicitMinTarget : defaultFloor
  const { calls, minAmountOut } = await fetchVerifiedDexCalls(
    evmTerms,
    minPayoutFloor,
    satoraApiUrl ?? SATORA_DEFAULT_API_URL,
  )

  const preimageHex = `0x${bytesToHex(preimageBytes)}` as `0x${string}`
  const callsHash = computeCoordinatorCallsHash(calls)
  const digest = buildRedeemDigest({
    htlcAddress: evmTerms.htlcAddress as `0x${string}`,
    htlcVersion: evmTerms.htlcVersion,
    chainId: ARBITRUM_CHAIN_ID,
    preimage: preimageHex,
    amount: BigInt(evmTerms.expectedLockAmount),
    token: evmTerms.lockToken as `0x${string}`,
    sender: evmTerms.serverEvmAddress as `0x${string}`,
    timelock: evmTerms.refundLocktime,
    caller: evmTerms.coordinatorAddress as `0x${string}`,
    destination: evmTerms.destination as `0x${string}`,
    sweepToken: USDC_ARBITRUM_ADDRESS as `0x${string}`,
    minAmountOut,
    callsHash,
  })

  const sig = signEvmDigest(secretKeyBytes, digest)
  const data = encodeRedeemAndExecuteCallData({
    preimage: preimageHex,
    amount: BigInt(evmTerms.expectedLockAmount),
    token: evmTerms.lockToken as `0x${string}`,
    sender: evmTerms.serverEvmAddress as `0x${string}`,
    timelock: evmTerms.refundLocktime,
    calls,
    sweepToken: USDC_ARBITRUM_ADDRESS as `0x${string}`,
    minAmountOut,
    destination: evmTerms.destination as `0x${string}`,
    v: sig.v,
    r: sig.r as `0x${string}`,
    s: sig.s as `0x${string}`,
  })

  const signer = keyToKernelOwnerSigner(secretKeyBytes)
  const { client } = await createSwapSmartAccountClient({
    signer,
    aa: { ...SATORA_DEFAULT_AA_CONFIG, rpcUrl },
    chain: arbitrum,
  })
  const userOpHash = await client.sendUserOperation({
    calls: [{ to: evmTerms.coordinatorAddress as `0x${string}`, data, value: BigInt(0) }],
  })
  const receipt = await client.waitForUserOperationReceipt({ hash: userOpHash })
  if (!receipt.success) {
    throw new Error(
      `redeemAndExecute UserOp ${userOpHash} reverted on-chain (tx ${receipt.receipt.transactionHash})` +
        (receipt.reason ? `: ${receipt.reason}` : ''),
    )
  }
  return { txHash: receipt.receipt.transactionHash }
}

const USDC_PERMIT_DOMAIN = {
  name: 'USD Coin',
  version: '2',
  chainId: ARBITRUM_CHAIN_ID,
  verifyingContract: USDC_ARBITRUM_ADDRESS as `0x${string}`,
} as const

const EIP2612_PERMIT_TYPES = {
  Permit: [
    { name: 'owner', type: 'address' },
    { name: 'spender', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
} as const

/** Locally computed EIP-712 domain separator for native Arbitrum One USDC v2.2. */
export const USDC_ARBITRUM_DOMAIN_SEPARATOR: `0x${string}` = domainSeparator({ domain: USDC_PERMIT_DOMAIN })

/**
 * Verifies Satora's `evm_to_arkade` creation response against compiled-in
 * Arbitrum contracts, native USDC source token, wallet Arkade destination,
 * local preimage hash, and bounded refund locktime before funding.
 */
export const verifyToArkadeSwapTerms = ({
  response,
  swapParams,
  expectedSourceAmount,
  expectedTargetArkAddress,
  nowSec = Math.floor(Date.now() / 1000),
}: {
  response: Partial<EvmToArkadeSwapResponse> & { wbtc_address?: string | null }
  swapParams: Pick<SwapParams, 'preimageHash'>
  expectedSourceAmount: bigint
  expectedTargetArkAddress: string
  nowSec?: number
}): void => {
  if (response.evm_chain_id !== ARBITRUM_CHAIN_ID) {
    throw new SatoraSwapRejected(`unexpected EVM chain ${String(response.evm_chain_id)}`)
  }
  if (response.evm_htlc_kind !== undefined && response.evm_htlc_kind !== 'erc20') {
    throw new SatoraSwapRejected(`unsupported EVM HTLC kind ${String(response.evm_htlc_kind)}`)
  }

  const htlcAddress = normalizeAddress(response.evm_htlc_address, 'evm_htlc_address')
  const coordinatorAddress = normalizeAddress(response.evm_coordinator_address, 'evm_coordinator_address')
  matchAllowedDeployment(htlcAddress, coordinatorAddress, response.evm_htlc_version)

  const sourceTokenId = response.source_token?.token_id
  if (!sourceTokenId || sourceTokenId.toLowerCase() !== USDC_ARBITRUM_ADDRESS.toLowerCase()) {
    throw new SatoraSwapRejected('swap source token is not Arbitrum USDC')
  }

  // Creation responses for EVM -> Arkade may omit wbtc_address; when present, pin it now.
  if (response.wbtc_address) {
    assertAllowedLockToken(response.wbtc_address)
  }

  if (response.target_arkade_address !== expectedTargetArkAddress) {
    throw new SatoraSwapRejected('swap Arkade target address does not match this wallet')
  }

  if (swapParams.preimageHash.length !== 32) {
    throw new SatoraSwapRejected('invalid local preimage hash')
  }
  if (response.hash_lock) {
    const localHashLock = `0x${bytesToHex(swapParams.preimageHash)}`
    const serverHashLock = normalizeBytes32Hex(response.hash_lock, 'hash_lock')
    if (serverHashLock !== localHashLock) {
      throw new SatoraSwapRejected('swap hash lock does not match local preimage hash')
    }
  }

  normalizeAddress(response.server_evm_address, 'server_evm_address')

  assertBoundedInt(
    response.evm_refund_locktime,
    nowSec + MIN_EVM_REFUND_LOCKTIME_S,
    nowSec + MAX_EVM_REFUND_LOCKTIME_S,
    'evm_refund_locktime',
  )

  const rawSourceAmount = String(response.source_amount ?? '')
  if (!UINT_STRING_RE.test(rawSourceAmount) || BigInt(rawSourceAmount) !== expectedSourceAmount) {
    throw new SatoraSwapRejected('swap source amount does not match requested USDC amount')
  }

  const rawTargetAmount = String(response.target_amount ?? '')
  if (!UINT_STRING_RE.test(rawTargetAmount) || BigInt(rawTargetAmount) <= BigInt(0)) {
    throw new SatoraSwapRejected('swap target amount must be positive')
  }
}

interface Permit2CalldataServerResponse extends FundingPayload {
  eip2612?: {
    supported: boolean
    already_approved: boolean
    domain_separator?: string
    nonce?: number
  } | null
}

const isAccountKernelDelegatedOnArbitrum = async (
  address: `0x${string}`,
  rpcUrl: string,
  fetcher: typeof fetch = fetch,
): Promise<boolean> => {
  const res = await fetcher(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_getCode',
      params: [address, 'latest'],
    }),
  })
  if (!res.ok) throw new Error(`Arbitrum RPC eth_getCode returned HTTP ${res.status}`)
  const payload = (await res.json()) as { result?: string; error?: { message?: string } }
  if (payload.error) throw new Error(payload.error.message ?? 'Arbitrum RPC eth_getCode failed')
  const code = payload.result
  if (typeof code !== 'string' || !code.startsWith('0x')) {
    throw new Error('Arbitrum RPC returned invalid bytecode')
  }
  const delegate = parseEip7702Delegation(code)
  if (delegate === null) return false
  if (isKernelDelegation(code)) return true
  throw new SatoraSwapRejected(`account is delegated to unexpected EIP-7702 contract ${delegate}`)
}

const signDepositorDigest = (
  privateKeyHex: string,
  depositor: `0x${string}`,
  digest: `0x${string}`,
  delegated: boolean,
): `0x${string}` => {
  const toSign = delegated ? kernelErc1271Digest(digest, depositor, ARBITRUM_CHAIN_ID) : digest
  const sig = signEvmDigest(privateKeyHex, toSign)
  const compact = `0x${strip0x(sig.r)}${strip0x(sig.s)}${sig.v.toString(16).padStart(2, '0')}` as `0x${string}`
  return (delegated ? wrapKernelErc1271Signature(compact) : compact) as `0x${string}`
}

/**
 * Funds an `evm_to_arkade` swap via Satora's gasless Permit2 relay only after:
 * 1. Re-checking stored funding terms against compiled-in Arbitrum deployments
 *    and native USDC;
 * 2. Checking the server's Permit2 payload with `checkFundingPayload` pinning
 *    `allowedCallTargets`, `maxSourceAmount`, `maxRelayFee = 0`, and allowlisted
 *    lock tokens;
 * 3. Verifying any EIP-2612 domain separator against our locally computed
 *    Arbitrum USDC domain and signing a bounded allowance (`checked.sourceAmount`)
 *    rather than `maxUint256`.
 */
export const fundVerifiedToArkadeSwap = async ({
  client,
  session,
  swapId,
  maxSourceAmount,
  fetcher = fetch,
  nowSec = Math.floor(Date.now() / 1000),
}: {
  client: Pick<Client, 'getEvmFundingExpectation'>
  session: UsdcSession
  swapId: string
  maxSourceAmount: bigint
  fetcher?: typeof fetch
  nowSec?: number
}): Promise<{ txHash: string }> => {
  let baseUrl: string
  let checked: ReturnType<typeof checkFundingPayload>
  let nonce: bigint
  let deadline: bigint
  let compactSignature: `0x${string}`
  let eip2612Permit:
    | { signature: string; value: string; deadline: number; nonce: number }
    | { v: number; r: string; s: string; value: string; deadline: number; nonce: number }
    | undefined

  try {
    const { hashLock, terms } = await client.getEvmFundingExpectation(swapId)
    if (terms.chainId !== ARBITRUM_CHAIN_ID) {
      throw new SatoraSwapRejected(`unexpected EVM chain ${terms.chainId}`)
    }
    if (terms.sourceToken.toLowerCase() !== USDC_ARBITRUM_ADDRESS.toLowerCase()) {
      throw new SatoraSwapRejected('swap source token is not Arbitrum USDC')
    }
    const deployment = matchAllowedDeployment(terms.htlcAddress, terms.coordinator, terms.htlcVersion)
    if (terms.lockToken) assertAllowedLockToken(terms.lockToken)

    const { rpcUrl, satoraApiUrl } = usdcConfig()
    baseUrl = (satoraApiUrl ?? SATORA_DEFAULT_API_URL).replace(/\/+$/, '')

    const calldataResp = await fetcher(`${baseUrl}/swap/${swapId}/swap-and-lock-calldata-permit2`, {
      headers: satoraApiHeaders(),
    })
    if (!calldataResp.ok) {
      const body = await calldataResp.text()
      throw new Error(`Failed to get Permit2 funding data: ${calldataResp.status} ${body}`)
    }
    const serverData = (await calldataResp.json()) as Permit2CalldataServerResponse

    // Always pin lock_token_address even when creation omitted wbtc_address.
    assertAllowedLockToken(serverData.lock_token_address)

    try {
      checked = checkFundingPayload(terms, hashLock, serverData, {
        allowedCallTargets: SATORA_ARBITRUM_CALL_TARGETS,
        maxSourceAmount,
        maxRelayFee: BigInt(0),
      })
    } catch (err) {
      throw new SatoraSwapRejected(err instanceof Error ? err.message : String(err))
    }

    const depositorAddress = normalizeAddress(session.address, 'wallet USDC address')
    const privateKeyHex = bytesToHex(session.privateKey)
    if (deriveEvmAddress(session.privateKey).toLowerCase() !== depositorAddress) {
      throw new SatoraSwapRejected('USDC session key does not match account address')
    }

    const delegated = await isAccountKernelDelegatedOnArbitrum(depositorAddress, rpcUrl, fetcher)

    const nonceBytes = new Uint8Array(32)
    crypto.getRandomValues(nonceBytes)
    nonce = BigInt(`0x${bytesToHex(nonceBytes)}`)
    deadline = BigInt(nowSec + 30 * 60)
    // HTLCErc20 v7+ names the depositor as the HTLC sender/refundAddress; v6 names the coordinator.
    const refundAddress =
      (checked.htlcKind ?? 'erc20') === 'erc20' && (checked.htlcVersion ?? deployment.htlcVersion) >= 7
        ? depositorAddress
        : checked.coordinator

    const permit2TypedData = buildPermit2TypedData({
      chainId: ARBITRUM_CHAIN_ID,
      coordinatorAddress: checked.coordinator,
      sourceToken: checked.sourceToken,
      sourceAmount: checked.sourceAmount,
      preimageHash: checked.preimageHash,
      lockToken: checked.lockToken,
      claimAddress: checked.claimAddress,
      refundAddress,
      timelock: checked.timelock,
      callsHash: checked.callsHash,
      nonce,
      deadline,
    })
    const permit2Digest = hashTypedData({
      domain: {
        ...permit2TypedData.domain,
        verifyingContract: permit2TypedData.domain.verifyingContract as `0x${string}`,
      },
      types: permit2TypedData.types,
      primaryType: permit2TypedData.primaryType,
      message: permit2TypedData.message,
    })
    compactSignature = signDepositorDigest(privateKeyHex, depositorAddress, permit2Digest, delegated)

    if (serverData.eip2612?.supported && !serverData.eip2612.already_approved) {
      const serverDomainSeparator = normalizeBytes32Hex(serverData.eip2612.domain_separator, 'eip2612.domain_separator')
      if (serverDomainSeparator !== USDC_ARBITRUM_DOMAIN_SEPARATOR.toLowerCase()) {
        throw new SatoraSwapRejected('EIP-2612 domain separator does not match Arbitrum USDC')
      }
      const permitNonce = serverData.eip2612.nonce
      if (typeof permitNonce !== 'number' || !Number.isSafeInteger(permitNonce) || permitNonce < 0) {
        throw new SatoraSwapRejected('invalid EIP-2612 nonce')
      }
      // Sign a bounded EIP-2612 permit for only this swap's exact sourceAmount (never maxUint256),
      // computed locally over Arbitrum USDC's verified EIP-712 domain.
      const permitValue = checked.sourceAmount
      const eip2612Digest = hashTypedData({
        domain: USDC_PERMIT_DOMAIN,
        types: EIP2612_PERMIT_TYPES,
        primaryType: 'Permit',
        message: {
          owner: depositorAddress,
          spender: PERMIT2_ADDRESS as `0x${string}`,
          value: permitValue,
          nonce: BigInt(permitNonce),
          deadline,
        },
      })
      if (delegated) {
        eip2612Permit = {
          signature: signDepositorDigest(privateKeyHex, depositorAddress, eip2612Digest, true),
          value: permitValue.toString(),
          deadline: Number(deadline),
          nonce: permitNonce,
        }
      } else {
        const sig = signEvmDigest(privateKeyHex, eip2612Digest)
        eip2612Permit = {
          v: sig.v,
          r: strip0x(sig.r),
          s: strip0x(sig.s),
          value: permitValue.toString(),
          deadline: Number(deadline),
          nonce: permitNonce,
        }
      }
    }
  } catch (err) {
    if (err instanceof SatoraSwapRejected || err instanceof SatoraFundingNotSubmitted) throw err
    throw new SatoraFundingNotSubmitted(err instanceof Error ? err.message : String(err), err)
  }

  const fundResp = await fetcher(`${baseUrl}/swap/${swapId}/fund-gasless`, {
    method: 'POST',
    headers: satoraApiHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify({
      permit2_nonce: nonce.toString(),
      permit2_deadline: Number(deadline),
      permit2_signature: compactSignature,
      calls: checked.calls.map((call) => ({
        target: call.target,
        value: call.value.toString(),
        call_data: call.data,
      })),
      ...(eip2612Permit ? { eip2612_permit: eip2612Permit } : {}),
    }),
  })
  if (!fundResp.ok) {
    const body = await fundResp.text()
    throw new Error(`Gasless fund relay failed: ${fundResp.status} ${body}`)
  }
  const result = (await fundResp.json()) as { tx_hash: string }
  return { txHash: result.tx_hash }
}
