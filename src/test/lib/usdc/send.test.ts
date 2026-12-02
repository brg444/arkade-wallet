import { decodeFunctionData, erc20Abi, parseAbi } from 'viem'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CCTP_FINALITY_FAST,
  CCTP_FORWARDING_HOOK_DATA,
  CCTP_TOKEN_MESSENGER_V2,
  CCTP_ZERO_BYTES32,
  clearCctpFeeCache,
  evmAddressToBytes32,
} from '../../../lib/usdc/cctp'
import {
  UsdcSendUncertain,
  computeCirclePaymasterMaxFee,
  estimateUsdcSendFee,
  isDefiniteBundlerRejection,
  sendUsdc,
} from '../../../lib/usdc/send'
import { CIRCLE_PAYMASTER_V07, PAYMASTER_ALLOWANCE, USDC_ARBITRUM_ADDRESS } from '../../../lib/usdc/config'
import type { UsdcSession } from '../../../lib/usdc/keys'

const TOKEN_MESSENGER_ABI = parseAbi([
  'function depositForBurnWithHook(uint256 amount, uint32 destinationDomain, bytes32 mintRecipient, address burnToken, bytes32 destinationCaller, uint256 maxFee, uint32 minFinalityThreshold, bytes hookData) external',
])

const mocks = vi.hoisted(() => ({
  prepareUserOperation: vi.fn(),
  sendUserOperation: vi.fn(),
  waitForUserOperationReceipt: vi.fn(),
  readContract: vi.fn(),
  signTypedData: vi.fn(),
  signUserOperation: vi.fn(),
  encodeCalls: vi.fn(),
  lastClientConfig: undefined as
    | {
        paymaster?: {
          getPaymasterData?: () => Promise<{
            paymaster: string
            paymasterData: string
            paymasterPostOpGasLimit?: bigint
            paymasterVerificationGasLimit?: bigint
          }>
        }
      }
    | undefined,
}))

vi.mock('viem', async (importOriginal) => {
  const actual = await importOriginal<typeof import('viem')>()
  return {
    ...actual,
    createPublicClient: vi.fn(() => ({
      readContract: mocks.readContract,
      estimateFeesPerGas: vi.fn(async () => ({ maxFeePerGas: BigInt(100_000_000), maxPriorityFeePerGas: BigInt(0) })),
    })),
  }
})

vi.mock('@zerodev/sdk', () => ({
  createKernelAccount: vi.fn(async () => ({
    address: '0x9858EfFD232B4033E47d90003D41EC34EcaEda94',
    encodeCalls: mocks.encodeCalls,
    signTypedData: mocks.signTypedData,
    signUserOperation: mocks.signUserOperation,
  })),
  createKernelAccountClient: vi.fn((config: unknown) => {
    mocks.lastClientConfig = config as typeof mocks.lastClientConfig
    return {
      prepareUserOperation: mocks.prepareUserOperation,
      sendUserOperation: mocks.sendUserOperation,
      waitForUserOperationReceipt: mocks.waitForUserOperationReceipt,
    }
  }),
}))

vi.mock('@zerodev/sdk/constants', () => ({
  KERNEL_7702_DELEGATION_ADDRESS: '0xd6CEDDe84be40893d153Be9d467CD6aD37875b28',
  KERNEL_V3_3: '0.3.3',
  getEntryPoint: () => ({ address: '0x0000000071727De22E5E9d8BAf0edAc6f37da032', version: '0.7' }),
}))

const session: UsdcSession = {
  address: '0x9858EfFD232B4033E47d90003D41EC34EcaEda94',
  privateKey: new Uint8Array(32).fill(7),
  masterSeed: new Uint8Array(64).fill(9),
}
const recipient = '0x1111111111111111111111111111111111111111'

describe('USDC gasless sends (Circle Paymaster v0.7)', () => {
  const defaultPreparedOp = {
    sender: session.address as `0x${string}`,
    nonce: BigInt(1),
    callData: '0xdead' as `0x${string}`,
    callGasLimit: BigInt(36_000),
    verificationGasLimit: BigInt(60_000),
    preVerificationGas: BigInt(80_000),
    maxFeePerGas: BigInt(30_000_000),
    maxPriorityFeePerGas: BigInt(1_000_000),
    paymaster: CIRCLE_PAYMASTER_V07 as `0x${string}`,
    paymasterData: '0x1234' as `0x${string}`,
    paymasterVerificationGasLimit: BigInt(420_000),
    paymasterPostOpGasLimit: BigInt(50_000),
    signature: `0x${'ab'.repeat(65)}` as `0x${string}`,
  }

  beforeEach(() => {
    vi.clearAllMocks()
    clearCctpFeeCache()
    mocks.encodeCalls.mockResolvedValue('0xdead')
    mocks.signTypedData.mockResolvedValue(`0x00${'ab'.repeat(65)}`)
    mocks.signUserOperation.mockResolvedValue(`0x${'cd'.repeat(65)}`)
    mocks.prepareUserOperation.mockResolvedValue(defaultPreparedOp)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it('computes max USDC gas fee with Circle 10% surcharge rounded up', () => {
    const fee = computeCirclePaymasterMaxFee({
      preVerificationGas: BigInt(79_900),
      verificationGasLimit: BigInt(61_585),
      callGasLimit: BigInt(35_910),
      paymasterVerificationGasLimit: BigInt(422_502),
      paymasterPostOpGasLimit: BigInt(12_370),
      additionalGasCharge: BigInt(35_000),
      maxFeePerGas: BigInt(29_185_200),
      ethUsdPrice: BigInt(169_799_358_155), // $1,697.99358155 (8 decimals)
      oracleDecimals: 8,
    })
    expect(fee).toBe(BigInt(35_284)) // ~$0.035284
  })

  it('estimates fee from prepared UserOperation and Circle Paymaster oracle without needing ZeroDev env vars', async () => {
    mocks.prepareUserOperation.mockResolvedValue({
      preVerificationGas: BigInt(80_000),
      verificationGasLimit: BigInt(60_000),
      callGasLimit: BigInt(36_000),
      paymasterVerificationGasLimit: BigInt(420_000),
      paymasterPostOpGasLimit: BigInt(15_000),
      maxFeePerGas: BigInt(30_000_000),
    })
    mocks.readContract.mockImplementation(async ({ functionName }: { functionName: string }) => {
      if (functionName === 'nonces') return BigInt(2)
      if (functionName === 'additionalGasCharge') return BigInt(35_000)
      if (functionName === 'oracle') return '0x639Fe6ab55C921f74e7fac1ee960C0B6293ba612'
      if (functionName === 'latestRoundData')
        return [BigInt(1), BigInt(200_000_000_000), BigInt(0), BigInt(0), BigInt(1)]
      if (functionName === 'decimals') return 8
      throw new Error(`unexpected readContract: ${functionName}`)
    })

    const quote = await estimateUsdcSendFee(session, recipient, BigInt(1_000_000))
    expect(quote).toEqual({ gasFee: BigInt(42_636), bridgeFee: BigInt(0), totalFee: BigInt(42_636) })

    // Verify paymaster callback packs Circle Paymaster v0.7 permit with live nonce, 66-byte ERC-1271 sig,
    // postOp floor above `additionalGasCharge` (35k), and leaves verification gas to bundler estimation
    const pm = await mocks.lastClientConfig?.paymaster?.getPaymasterData?.()
    expect(pm?.paymaster).toBe(CIRCLE_PAYMASTER_V07)
    expect(pm?.paymasterData.toLowerCase()).toContain(USDC_ARBITRUM_ADDRESS.slice(2).toLowerCase())
    expect(pm?.paymasterPostOpGasLimit).toBe(BigInt(50_000))
    expect(pm?.paymasterVerificationGasLimit).toBeUndefined()
    expect(mocks.signTypedData).toHaveBeenCalledWith(
      expect.objectContaining({
        primaryType: 'Permit',
        message: expect.objectContaining({
          spender: CIRCLE_PAYMASTER_V07,
          value: PAYMASTER_ALLOWANCE,
          nonce: BigInt(2),
        }),
      }),
    )
  })

  it('batches USDC approve + TokenMessengerV2 depositForBurnWithHook for cross-chain CCTP V2 sends', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify([
              { finalityThreshold: 1000, minimumFee: 1, forwardFee: { low: 150_000, med: 180_000, high: 200_000 } },
            ]),
            { status: 200 },
          ),
      ),
    )
    mocks.prepareUserOperation.mockResolvedValue({
      ...defaultPreparedOp,
      preVerificationGas: BigInt(80_000),
      verificationGasLimit: BigInt(60_000),
      callGasLimit: BigInt(250_000),
      paymasterVerificationGasLimit: BigInt(420_000),
      paymasterPostOpGasLimit: BigInt(50_000),
      maxFeePerGas: BigInt(30_000_000),
    })
    mocks.readContract.mockImplementation(async ({ functionName }: { functionName: string }) => {
      if (functionName === 'additionalGasCharge') return BigInt(35_000)
      if (functionName === 'oracle') return '0x639Fe6ab55C921f74e7fac1ee960C0B6293ba612'
      if (functionName === 'latestRoundData')
        return [BigInt(1), BigInt(200_000_000_000), BigInt(0), BigInt(0), BigInt(1)]
      if (functionName === 'decimals') return 8
      throw new Error(`unexpected readContract: ${functionName}`)
    })

    const amount = BigInt(10_000_000)
    const quote = await estimateUsdcSendFee(session, recipient, amount, 'base')
    expect(quote.bridgeFee).toBe(BigInt(201_275))
    expect(quote.bridgeFeeSource).toBe('iris')
    expect(quote.totalFee).toBe(quote.gasFee + quote.bridgeFee)

    mocks.sendUserOperation.mockResolvedValue('0xop-cctp')
    mocks.waitForUserOperationReceipt.mockResolvedValue({
      success: true,
      receipt: { transactionHash: '0xtx-cctp' },
    })

    const result = await sendUsdc(session, recipient, amount, { network: 'base', bridgeFee: quote.bridgeFee })
    expect(result).toEqual({
      userOpHash: '0xop-cctp',
      txHash: '0xtx-cctp',
      network: 'base',
      bridgeFee: quote.bridgeFee,
    })

    const calls = mocks.encodeCalls.mock.calls.at(-1)?.[0] as { to: string; value: bigint; data: `0x${string}` }[]
    expect(calls).toHaveLength(2)
    expect(calls[0].to).toBe(USDC_ARBITRUM_ADDRESS)
    expect(decodeFunctionData({ abi: erc20Abi, data: calls[0].data })).toEqual({
      functionName: 'approve',
      args: [CCTP_TOKEN_MESSENGER_V2, amount + quote.bridgeFee],
    })
    expect(calls[1].to).toBe(CCTP_TOKEN_MESSENGER_V2)
    expect(decodeFunctionData({ abi: TOKEN_MESSENGER_ABI, data: calls[1].data })).toEqual({
      functionName: 'depositForBurnWithHook',
      args: [
        amount + quote.bridgeFee,
        6,
        evmAddressToBytes32(recipient),
        USDC_ARBITRUM_ADDRESS,
        CCTP_ZERO_BYTES32,
        quote.bridgeFee,
        CCTP_FINALITY_FAST,
        CCTP_FORWARDING_HOOK_DATA,
      ],
    })
  })

  it('throws UsdcSendUncertain when waiting for the receipt fails after the bundler accepted the UserOp', async () => {
    mocks.sendUserOperation.mockResolvedValue('0xop123')
    mocks.waitForUserOperationReceipt.mockRejectedValue(new Error('timed out'))

    const err = await sendUsdc(session, recipient, BigInt(1_000_000)).catch((caught) => caught)
    expect(err).toBeInstanceOf(UsdcSendUncertain)
    expect((err as UsdcSendUncertain).userOpHash).toBe('0xop123')
  })

  it('does not classify pre-submission rejection or an on-chain revert as uncertain', async () => {
    mocks.prepareUserOperation.mockRejectedValueOnce(new Error('paymaster estimation failed'))
    const prepareErr = await sendUsdc(session, recipient, BigInt(1_000_000)).catch((caught) => caught)
    expect(prepareErr).not.toBeInstanceOf(UsdcSendUncertain)

    mocks.sendUserOperation.mockRejectedValueOnce(new Error('AA21 didnt pay prefund'))
    const preSubmitErr = await sendUsdc(session, recipient, BigInt(1_000_000)).catch((caught) => caught)
    expect(preSubmitErr).not.toBeInstanceOf(UsdcSendUncertain)

    mocks.sendUserOperation.mockResolvedValueOnce('0xop456')
    mocks.waitForUserOperationReceipt.mockResolvedValueOnce({ success: false, receipt: { transactionHash: '0xtx' } })
    const revertErr = await sendUsdc(session, recipient, BigInt(1_000_000)).catch((caught) => caught)
    expect(revertErr).not.toBeInstanceOf(UsdcSendUncertain)
    expect(revertErr).toBeInstanceOf(Error)
  })

  it('classifies transport, timeout, and non-AAxx eth_sendUserOperation failures as UsdcSendUncertain with local hash (#16)', async () => {
    const timeoutErr = Object.assign(new Error('The request took too long to respond.'), { name: 'TimeoutError' })
    mocks.sendUserOperation.mockRejectedValueOnce(timeoutErr)

    const caughtTimeout = await sendUsdc(session, recipient, BigInt(1_000_000)).catch((err) => err)
    expect(caughtTimeout).toBeInstanceOf(UsdcSendUncertain)
    expect((caughtTimeout as UsdcSendUncertain).userOpHash).toMatch(/^0x[0-9a-f]{64}$/)

    const httpErr = Object.assign(new Error('HTTP request failed (502 Bad Gateway)'), { name: 'HttpRequestError' })
    mocks.sendUserOperation.mockRejectedValueOnce(httpErr)

    const caughtHttp = await sendUsdc(session, recipient, BigInt(1_000_000)).catch((err) => err)
    expect(caughtHttp).toBeInstanceOf(UsdcSendUncertain)
    expect((caughtHttp as UsdcSendUncertain).userOpHash).toBe((caughtTimeout as UsdcSendUncertain).userOpHash)

    expect(isDefiniteBundlerRejection(new Error('AA33 reverted'))).toBe(true)
    expect(isDefiniteBundlerRejection(Object.assign(new Error('validation failed'), { code: -32500 }))).toBe(true)
    expect(isDefiniteBundlerRejection(timeoutErr)).toBe(false)
    expect(isDefiniteBundlerRejection(httpErr)).toBe(false)
    expect(isDefiniteBundlerRejection(new Error('internal bundler error'))).toBe(false)
  })

  it('uses a finite EIP-2612 permit deadline and aborts before signing when send-time gas exceeds maxGasFee (#43)', async () => {
    mocks.readContract.mockImplementation(async ({ functionName }: { functionName: string }) => {
      if (functionName === 'nonces') return BigInt(3)
      if (functionName === 'additionalGasCharge') return BigInt(35_000)
      if (functionName === 'oracle') return '0x639Fe6ab55C921f74e7fac1ee960C0B6293ba612'
      if (functionName === 'latestRoundData')
        return [BigInt(1), BigInt(200_000_000_000), BigInt(0), BigInt(0), BigInt(1)]
      if (functionName === 'decimals') return 8
      throw new Error(`unexpected readContract: ${functionName}`)
    })

    // Spiked maxFeePerGas (10x normal) produces a gas fee far above maxGasFee = 50_000 ($0.05).
    mocks.prepareUserOperation.mockResolvedValueOnce({
      ...defaultPreparedOp,
      maxFeePerGas: BigInt(500_000_000),
    })

    await expect(sendUsdc(session, recipient, BigInt(1_000_000), { maxGasFee: BigInt(50_000) })).rejects.toThrow(
      'Network fee increased above the reviewed quote',
    )
    expect(mocks.signUserOperation).not.toHaveBeenCalled()
    expect(mocks.sendUserOperation).not.toHaveBeenCalled()

    // Check permit deadline is finite (~10 min from now), not maxUint256.
    await mocks.lastClientConfig?.paymaster?.getPaymasterData?.()
    const typedCall = mocks.signTypedData.mock.calls.at(-1)?.[0] as { message: { deadline: bigint } }
    const nowSec = BigInt(Math.floor(Date.now() / 1000))
    expect(typedCall.message.deadline).toBeGreaterThan(nowSec)
    expect(typedCall.message.deadline).toBeLessThan(nowSec + BigInt(3600))
  })
})
