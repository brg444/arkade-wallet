import { secp256k1 } from '@noble/curves/secp256k1.js'
import { hexToBytes } from '@noble/hashes/utils.js'
import { describe, expect, it } from 'vitest'
import {
  nclCapCents,
  nclLongPayoff,
  nclRepaymentCents,
  nclShortPayoff,
  resolvePinnedDiaKeyIndex,
} from '../../../lib/usdc/ncl'

// Recorded DIA BTC/USD registry samples, in contract key order.
const samples = [
  {
    price: 52950249541040475209728n,
    time: 1796310958,
    nonce: 1795165907483585562n,
    intentExpiry: 1796314558,
    sig: hexToBytes(
      'ba3cd638cde7b9f311a5e002a8a83919b5be13a86658572bdde23eb095c1568f65387e4f5995e8d589aacd2892a6ad162ebcb39d129ac03a756545908ea2e020',
    ),
  },
  {
    price: 63907720609324293160960n,
    time: 1794696202,
    nonce: 1793790301274550603n,
    intentExpiry: 1794699802,
    sig: hexToBytes(
      'c7036e95adf3073c3cd65e440505f447ff9397685952de165a2871f28fc24b5b2764dfd31c3a6e1cb2d8378175227fa523616c7fe9ca4cd6c752494a5598209e',
    ),
  },
]

describe('NCL V1 fixing verification', () => {
  it('accepts each pinned signer and rejects high-S and tampered samples', () => {
    samples.forEach((sample, i) => {
      const { r, s } = secp256k1.Signature.fromBytes(sample.sig)
      const sig = new secp256k1.Signature(r, secp256k1.Point.Fn.ORDER - s).toBytes()
      expect(resolvePinnedDiaKeyIndex(sample)).toBe(i)
      expect(resolvePinnedDiaKeyIndex({ ...sample, sig })).toBe(-1)
      expect(resolvePinnedDiaKeyIndex({ ...sample, price: sample.price + 1n })).toBe(-1)
    })
  })
})

describe('V1 loan amounts and token payoffs', () => {
  it('keeps truncating repayment and cap for the same fractional cent as the desk', () => {
    expect(nclRepaymentCents(100_099n, 2_500_000n)).toBe(2502n)
    expect(nclCapCents(100_099n, 8_000_000n)).toBe(8007n)
    expect(nclCapCents(100_099n, 0n)).toBeNull()
  })

  it('floors the two payoffs separately at and around the strikes', () => {
    for (const qty of [0n, 1n, 100_003n, 1_000_000_000n]) {
      for (const cap of [0n, 80n]) {
        for (const price of [0n, 24n, 25n, 26n, 79n, 80n, 81n, 1_000_000_000n]) {
          const effective = cap && price > cap ? cap : price
          const numerator = effective > 25n ? effective - 25n : 0n
          expect(nclLongPayoff(qty, 25n, cap, price)).toBe(price ? (qty * numerator) / price : 0n)
          expect(nclShortPayoff(qty, 25n, cap, price)).toBe(price ? (qty * (price - numerator)) / price : qty)
        }
      }
    }
  })
})
