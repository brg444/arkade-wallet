import { ArkAddress, type ExtendedVirtualCoin, type IWallet } from '@arkade-os/sdk'
import { sendOffChain } from '../operator'
import {
  DUST_SATS,
  PAIR,
  PREDICT_DEADLINE_SKEW_S,
  PREDICT_LOCK_S,
  PREDICT_READ_FEE,
  QUOTE_TTL_S,
  type PredictConfig,
  type PredictKind,
  type PredictNetworkId,
} from './constants'
import { backupKeyMatches, bindPredictContracts, oracleKeyMatches, resolvePredictSignerBinding } from './contracts'
import { registerPredictExecutorDelegations } from './executor'
import { isPreSubmitSelectionError, pickSmallestFitVtxo as sharedPickSmallestFitVtxo } from '../contracts/arkade'
import { bytesToHex, hexToBytes, xOnly } from '../contracts/bytes'
import {
  cancelLivePredictIntent,
  connectPredictClient,
  reboardLivePredictVault,
  refreshLivePosition,
  refundLivePredictVault,
  settleLivePredictVault,
} from './lifecycle'
import { isPriceWithinTolerance } from './marketFeed'
import { collectRfqReplies, randomRfqId, type PredictRfqRequest } from './nostrRfq'
import { holderPayoff, payoutMultiplier, payoutRefusal, predictMultiplier, predictPayout } from './pricing'
import type { PredictPosition } from './storage'

/** Minimum ratio of quoted multiplier to locally computed fair multiplier from independent spot. */
export const MIN_FAIR_MULTIPLIER_RATIO = 0.8

/**
 * Thrown when `fundPredictOffChain` fails with an ambiguous error after the
 * stake transfer may already have reached the operator. The position was
 * persisted as `open` before sending so refresh/cancel can recover it.
 */
export class PredictFundingUncertain extends Error {
  readonly position: PredictPosition
  constructor(position: PredictPosition, cause: unknown) {
    super('Prediction funding status is uncertain — check Positions before trying again')
    this.name = 'PredictFundingUncertain'
    this.position = position
    this.cause = cause
  }
}

export function buildOpenPredictPosition(
  quote: PredictQuote,
  network: PredictNetworkId,
  mode: 'live' | 'demo',
  holderAddress: string,
  holderPubkey: string,
  createdAt = Math.floor(Date.now() / 1000),
): PredictPosition {
  return {
    id: quote.rfqId,
    rfqId: quote.rfqId,
    network,
    mode,
    kind: quote.kind,
    strikeCents: quote.lineCents.toString(),
    stakeSats: quote.stakeSats.toString(),
    payoutSats: quote.payoutSats.toString(),
    multiplier: quote.multiplier,
    expiry: quote.expiry,
    deadline: quote.deadline,
    exit: quote.exit,
    voidAfter: quote.voidAfter,
    fallbackDelay: quote.fallbackDelay,
    finalExitDelay: quote.finalExitDelay,
    holderAddress,
    holderPubkey,
    deskName: quote.deskName,
    deskPkHex: quote.deskPkHex,
    backupPkHex: quote.backupPkHex,
    oraclePkHex: quote.oraclePkHex,
    intentAddress: quote.intentAddress,
    vaultAddress: quote.vaultAddress,
    phase: 'open',
    refundable: false,
    createdAt,
  }
}

export interface PredictQuoteInput {
  kind: PredictKind
  lineCents: number
  stakeSats: bigint
  expiry: number
  holderAddress: string
  holderPubkey: string
  spotCents?: number
  /** Independent BTC/USD spot index in cents used to reject skewed strikes and payouts. */
  referenceSpotCents?: number
  vol?: number
}

export interface PredictQuote {
  rfqId: string
  deskName: string
  deskPkHex: string
  backupPkHex: string
  kind: PredictKind
  lineCents: number
  stakeSats: bigint
  payoutSats: bigint
  multiplier: number
  validUntil: number
  deadline: number
  expiry: number
  exit: number
  voidAfter: number
  fallbackDelay: number
  finalExitDelay: number
  oraclePkHex: string
  intentAddress: string
  vaultAddress: string
}

export interface PredictEngine {
  readonly mode: 'live' | 'demo'
  requestQuote(input: PredictQuoteInput): Promise<{ quotes: PredictQuote[]; note: string }>
  fundQuote(
    quote: PredictQuote,
    holderAddress: string,
    holderPubkey: string,
    options?: { onBeforeSend?: (openPosition: PredictPosition) => void },
  ): Promise<PredictPosition>
  refreshPosition(position: PredictPosition, currentSpotCents?: number | null): Promise<PredictPosition>
  cancelPosition(position: PredictPosition): Promise<{ txid: string }>
  settlePosition(
    position: PredictPosition,
    currentSpotCents?: number | null,
  ): Promise<{
    result: string
    txid?: string
    payoutSats?: bigint
    settleCents?: bigint
  }>
  refundVoidPosition(position: PredictPosition): Promise<{
    result: string
    txid?: string
    payoutSats?: bigint
    settleCents?: bigint
  }>
  reboardPosition(position: PredictPosition): Promise<{ result: 'reboarded' | 'missing'; commitmentTxid?: string }>
}

/**
 * Pick a single plain (non-asset) VTXO covering `targetAmount` with minimal
 * leftover change so a partial bet doesn't tie up an oversized or asset-bearing
 * coin. Prefers an exact match (`value === targetAmount`), then the smallest
 * coin with valid change (`>= minChange`), breaking ties by soonest expiry.
 */
export function pickSmallestFitVtxo<T extends Pick<ExtendedVirtualCoin, 'value' | 'expiresAt' | 'assets'>>(
  vtxos: readonly T[],
  targetAmount: number,
  minChange = Number(DUST_SATS),
): T | undefined {
  return sharedPickSmallestFitVtxo(vtxos, targetAmount, minChange)
}

export async function fundPredictOffChain(wallet: IWallet, amount: number, address: string): Promise<string> {
  let picked: ExtendedVirtualCoin | undefined
  if (typeof wallet.getSpendableVtxos === 'function') {
    try {
      const spendable = await wallet.getSpendableVtxos({
        withRecoverable: false,
        genericallySpendableOnly: true,
      })
      picked = pickSmallestFitVtxo(spendable, amount)
    } catch {
      // Fall back to default SDK coin selection if reading spendable VTXOs fails.
    }
  }
  if (picked) {
    try {
      return await wallet.send({
        recipients: [{ address, amount }],
        selectedVtxos: [picked],
        maxChangeFee: 0,
      })
    } catch (err) {
      if (!isPreSubmitSelectionError(err)) throw err
    }
  }
  return sendOffChain(wallet, amount, address)
}

export function createLivePredictEngine(config: PredictConfig, svcWallet: IWallet | undefined): PredictEngine {
  return {
    mode: 'live',

    async requestQuote(input) {
      if (input.referenceSpotCents != null && !isPriceWithinTolerance(input.lineCents, input.referenceSpotCents)) {
        return { quotes: [], note: 'price_skew' }
      }
      const { profile, desks, relays, backupPubkey, oraclePubkey } = config
      const names = new Map(desks.map((d) => [d.pubkey.toLowerCase(), d.name]))
      const decoded = ArkAddress.decode(input.holderAddress)
      if (decoded.hrp !== profile.hrp) {
        throw new Error(`Wallet address HRP (${decoded.hrp}) does not match ${profile.label}`)
      }
      const { client } = await connectPredictClient(profile)
      if (!client.emulatorKey) throw new Error('Emulator key unavailable')
      if (bytesToHex(xOnly(client.serverKey)) !== bytesToHex(xOnly(decoded.serverPubKey))) {
        throw new Error('Wallet address belongs to a different Arkade server')
      }

      const binding = resolvePredictSignerBinding({
        address: input.holderAddress,
        pubkey: input.holderPubkey,
        serverKey: client.serverKey,
        exit: profile.exit,
        emulatorKey: client.emulatorKey,
        disallowedKeys: [oraclePubkey, ...(backupPubkey ? [backupPubkey] : [])],
      })
      if (!binding.signerKey || binding.kind === 'invalid' || binding.kind === 'pasted') {
        throw new Error('Wallet address does not match expected Predict signer key')
      }
      const signerKey = binding.signerKey
      const rfqId = randomRfqId()
      const request: PredictRfqRequest = {
        v: 1,
        type: 'rfq_request',
        rfq_id: rfqId,
        pair: PAIR,
        amount_side: 'from',
        amount: input.stakeSats.toString(),
        profile: {
          kind: input.kind,
          strike: input.lineCents,
          expiry: input.expiry,
          holder_pubkey: bytesToHex(signerKey),
          holder_pk_script: bytesToHex(decoded.pkScript),
        },
      }

      let replies = await collectRfqReplies({
        relays,
        recipients: desks.map((d) => d.pubkey),
        payload: request,
        timeoutMs: 8_000,
      })
      if (replies.length === 0) {
        replies = await collectRfqReplies({
          relays,
          recipients: desks.map((d) => d.pubkey),
          payload: request,
          timeoutMs: 8_000,
        })
      }

      const now = Math.floor(Date.now() / 1000)
      const quotes: PredictQuote[] = []
      const reasons: string[] = []

      for (const incoming of replies) {
        if (!names.has(incoming.from)) continue
        if (incoming.message.type === 'rfq_refusal') {
          reasons.push(incoming.message.reason)
          continue
        }
        const q = incoming.message
        if (q.from_amount !== request.amount) continue
        if (q.solver_pubkey !== incoming.from || q.profile.writer_pubkey !== incoming.from) continue
        if (q.valid_until <= now || q.profile.deadline < now + 15) continue
        if (q.profile.deadline > Math.min(input.expiry - 30, now + PREDICT_LOCK_S + PREDICT_DEADLINE_SKEW_S)) continue
        if (q.valid_until > q.profile.deadline) continue
        if (q.profile.exit !== Number(profile.exit)) continue
        if (q.profile.void_after !== Number(profile.voidAfter)) continue
        if (q.profile.fallback_delay !== Number(profile.fallbackDelay)) continue
        if (q.profile.final_exit_delay !== Number(profile.finalExitDelay)) continue
        if (!oracleKeyMatches(q.profile.oracle_pubkey, oraclePubkey)) continue
        if (
          !backupKeyMatches(
            q.profile.backup_pubkey,
            q.profile.writer_pubkey,
            client.emulatorKey,
            backupPubkey,
            profile.id,
          )
        ) {
          continue
        }
        const payoutSats = BigInt(q.to_amount)
        if (payoutRefusal(payoutSats, input.stakeSats, PREDICT_READ_FEE, profile.qMax)) continue

        const referenceSpot = input.referenceSpotCents ?? input.spotCents
        if (referenceSpot != null) {
          const years = Math.max(60, input.expiry - now) / (365.25 * 86_400)
          const fair = predictMultiplier({
            kind: input.kind,
            spotCents: referenceSpot,
            lineCents: input.lineCents,
            years,
            vol: input.vol ?? 0.55,
          })
          if (fair == null || payoutMultiplier(input.stakeSats, payoutSats) < fair * MIN_FAIR_MULTIPLIER_RATIO) {
            continue
          }
        }

        let bound
        try {
          bound = bindPredictContracts({
            kind: input.kind,
            strike: BigInt(input.lineCents),
            collateral: payoutSats,
            stake: input.stakeSats,
            expiry: BigInt(input.expiry),
            deadline: BigInt(q.profile.deadline),
            exit: profile.exit,
            writerPk: hexToBytes(q.profile.writer_pubkey),
            holderPk: signerKey,
            holderPayoutKey: binding.payoutKey,
            oraclePk: hexToBytes(q.profile.oracle_pubkey),
            backupPk: hexToBytes(q.profile.backup_pubkey),
            voidAfter: BigInt(q.profile.void_after),
            fallbackDelay: BigInt(q.profile.fallback_delay),
            finalExitDelay: BigInt(q.profile.final_exit_delay),
            readFee: PREDICT_READ_FEE,
            serverKey: client.serverKey,
            emulatorKey: client.emulatorKey,
            hrp: profile.hrp,
          })
        } catch {
          continue
        }

        if (bound.intentAddress !== q.profile.intent_address) continue
        if (bound.vaultAddress !== q.profile.vault_address) continue
        if (bytesToHex(bound.writerPkScript) !== q.profile.writer_pk_script) continue

        quotes.push({
          rfqId,
          deskName: names.get(incoming.from) ?? 'Desk',
          deskPkHex: q.profile.writer_pubkey,
          backupPkHex: q.profile.backup_pubkey,
          kind: input.kind,
          lineCents: input.lineCents,
          stakeSats: input.stakeSats,
          payoutSats,
          multiplier: payoutMultiplier(input.stakeSats, payoutSats),
          validUntil: q.valid_until,
          deadline: q.profile.deadline,
          expiry: input.expiry,
          exit: q.profile.exit,
          voidAfter: q.profile.void_after,
          fallbackDelay: q.profile.fallback_delay,
          finalExitDelay: q.profile.final_exit_delay,
          oraclePkHex: q.profile.oracle_pubkey,
          intentAddress: q.profile.intent_address,
          vaultAddress: q.profile.vault_address,
        })
      }

      if (quotes.length === 0) {
        return {
          quotes,
          note: reasons[0] ? reasons[0] : 'no_answer',
        }
      }
      quotes.sort((a, b) => (a.payoutSats > b.payoutSats ? -1 : a.payoutSats < b.payoutSats ? 1 : 0))
      return { quotes, note: '' }
    },

    async fundQuote(quote, holderAddress, holderPubkey, options) {
      if (!svcWallet) throw new Error('Wallet is not ready')
      const nowSec = Math.floor(Date.now() / 1000)
      if (quote.validUntil <= nowSec) throw new Error('Quote expired — get a fresh quote')
      if (quote.deadline <= nowSec) throw new Error('Fill deadline passed — get a fresh quote')
      if (quote.validUntil > quote.deadline) throw new Error('Quote validity exceeds fill deadline')
      if (quote.deadline > Math.min(quote.expiry - 30, nowSec + PREDICT_LOCK_S + PREDICT_DEADLINE_SKEW_S)) {
        throw new Error('Quote fill deadline is too far in the future')
      }

      // Persist the open position with full quote terms BEFORE funds move so a
      // lost finalizeTx / tab crash never orphans the intent script parameters.
      const openPosition = buildOpenPredictPosition(
        quote,
        config.profile.id,
        'live',
        holderAddress,
        holderPubkey,
        nowSec,
      )
      options?.onBeforeSend?.(openPosition)

      // Register auto-cancel & vault reboard delegations BEFORE sending funds
      // (bounded so an unreachable executor never blocks funding).
      if (config.profile.executorUrl) {
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          await Promise.race([
            (async () => {
              const { client } = await connectPredictClient(config.profile)
              if (!client.emulatorKey) return
              const binding = resolvePredictSignerBinding({
                address: holderAddress,
                pubkey: holderPubkey,
                serverKey: client.serverKey,
                exit: BigInt(quote.exit),
                emulatorKey: client.emulatorKey,
                disallowedKeys: [quote.deskPkHex, quote.oraclePkHex, quote.backupPkHex],
              })
              if (!binding.signerKey || binding.kind === 'invalid' || binding.kind === 'pasted') return
              const bound = bindPredictContracts({
                kind: quote.kind,
                strike: BigInt(quote.lineCents),
                collateral: quote.payoutSats,
                stake: quote.stakeSats,
                expiry: BigInt(quote.expiry),
                deadline: BigInt(quote.deadline),
                exit: BigInt(quote.exit),
                writerPk: hexToBytes(quote.deskPkHex),
                holderPk: binding.signerKey,
                holderPayoutKey: binding.payoutKey,
                oraclePk: hexToBytes(quote.oraclePkHex),
                backupPk: hexToBytes(quote.backupPkHex),
                voidAfter: BigInt(quote.voidAfter),
                fallbackDelay: BigInt(quote.fallbackDelay),
                finalExitDelay: BigInt(quote.finalExitDelay),
                readFee: PREDICT_READ_FEE,
                serverKey: client.serverKey,
                emulatorKey: client.emulatorKey,
                hrp: config.profile.hrp,
              })
              await registerPredictExecutorDelegations({
                executorUrl: config.profile.executorUrl,
                serverKey: client.serverKey,
                emulatorKey: client.emulatorKey,
                bound,
              })
            })(),
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, 3_000)
            }),
          ])
        } catch {
          // Non-fatal: manual cancel/reboard remain available in Positions.
        } finally {
          if (timer) clearTimeout(timer)
        }
      }

      let fundingTxid: string
      try {
        fundingTxid = await fundPredictOffChain(svcWallet, Number(quote.stakeSats), quote.intentAddress)
      } catch (err) {
        const definitePreSubmit =
          isPreSubmitSelectionError(err) || (err instanceof Error && /insufficient/i.test(err.message))
        if (definitePreSubmit) throw err
        throw new PredictFundingUncertain(openPosition, err)
      }

      return {
        ...openPosition,
        phase: 'funded',
        fundingTxid,
      }
    },

    async refreshPosition(position) {
      return refreshLivePosition(position, config.profile, config.oracleFixingUrl)
    },

    async cancelPosition(position) {
      if (position.phase !== 'expired') {
        throw new Error('Only expired predictions can be cancelled')
      }
      return cancelLivePredictIntent(position, config.profile)
    },

    async settlePosition(position) {
      return settleLivePredictVault(position, config.profile, config.oracleFixingUrl, config.oraclePubkey)
    },

    async refundVoidPosition(position) {
      // Attempt settlement against a verified oracle fixing first so a winning
      // vault is never downgraded to a stake-only void refund while a fixing exists.
      const settled = await settleLivePredictVault(
        position,
        config.profile,
        config.oracleFixingUrl,
        config.oraclePubkey,
      )
      if (settled.result !== 'unfixed') return settled
      return refundLivePredictVault(position, config.profile)
    },

    async reboardPosition(position) {
      return reboardLivePredictVault(position, config.profile)
    },
  }
}

export function createDemoPredictEngine(config: PredictConfig): PredictEngine {
  return {
    mode: 'demo',

    async requestQuote(input) {
      const now = Math.floor(Date.now() / 1000)
      const years = Math.max(60, input.expiry - now) / (365.25 * 86_400)
      const spot = input.spotCents ?? input.lineCents
      const vol = input.vol ?? 0.55
      const mult =
        predictMultiplier({
          kind: input.kind,
          spotCents: spot,
          lineCents: input.lineCents,
          years,
          vol,
        }) ?? 1.9
      const payoutSats = predictPayout(input.stakeSats, mult)
      if (payoutRefusal(payoutSats, input.stakeSats, PREDICT_READ_FEE, config.profile.qMax)) {
        return { quotes: [], note: 'payout' }
      }
      const rfqId = randomRfqId()
      const prefix = config.profile.hrp
      return {
        quotes: [
          {
            rfqId,
            deskName: `${config.desks[0]?.name ?? 'COINFLIP'} (Demo)`,
            deskPkHex: config.desks[0]?.pubkey ?? '0'.repeat(64),
            backupPkHex: config.backupPubkey ?? '1'.repeat(64),
            kind: input.kind,
            lineCents: input.lineCents,
            stakeSats: input.stakeSats,
            payoutSats,
            multiplier: mult,
            validUntil: now + QUOTE_TTL_S,
            deadline: Math.min(now + PREDICT_LOCK_S, input.expiry - 30),
            expiry: input.expiry,
            exit: Number(config.profile.exit),
            voidAfter: Number(config.profile.voidAfter),
            fallbackDelay: Number(config.profile.fallbackDelay),
            finalExitDelay: Number(config.profile.finalExitDelay),
            oraclePkHex: config.oraclePubkey,
            intentAddress: `${prefix}1demo${rfqId.slice(0, 32)}`,
            vaultAddress: `${prefix}1vlt${rfqId.slice(0, 32)}`,
          },
        ],
        note: '',
      }
    },

    async fundQuote(quote, holderAddress, holderPubkey) {
      const now = Math.floor(Date.now() / 1000)
      return {
        id: quote.rfqId,
        rfqId: quote.rfqId,
        network: config.profile.id,
        mode: 'demo',
        kind: quote.kind,
        strikeCents: quote.lineCents.toString(),
        stakeSats: quote.stakeSats.toString(),
        payoutSats: quote.payoutSats.toString(),
        multiplier: quote.multiplier,
        expiry: quote.expiry,
        deadline: quote.deadline,
        exit: quote.exit,
        voidAfter: quote.voidAfter,
        fallbackDelay: quote.fallbackDelay,
        finalExitDelay: quote.finalExitDelay,
        holderAddress,
        holderPubkey,
        deskName: quote.deskName,
        deskPkHex: quote.deskPkHex,
        backupPkHex: quote.backupPkHex,
        oraclePkHex: quote.oraclePkHex,
        intentAddress: quote.intentAddress,
        vaultAddress: quote.vaultAddress,
        phase: 'funded',
        refundable: false,
        fundingTxid: `demo${quote.rfqId.slice(4)}`,
        createdAt: now,
      }
    },

    async refreshPosition(position, currentSpotCents) {
      const now = Math.floor(Date.now() / 1000)
      if (position.phase === 'settled' || position.phase === 'refunded') return position
      if (position.phase === 'funded' && now - position.createdAt >= 2) {
        return {
          ...position,
          phase: 'filled',
          fillTxid: position.fillTxid || `fill${position.id.slice(4)}`,
        }
      }
      if (position.phase === 'filled' && now >= position.expiry) {
        const settlePrice = BigInt(currentSpotCents ?? Number(position.strikeCents))
        const payout = BigInt(position.payoutSats)
        const gross = holderPayoff(position.kind, settlePrice, BigInt(position.strikeCents), payout)
        return {
          ...position,
          phase: 'settled',
          settleTxid: `setl${position.id.slice(4)}`,
          settleCents: settlePrice.toString(),
          userPayoutSats: gross > 0n ? payout.toString() : '0',
          deskPayoutSats: gross > 0n ? '0' : payout.toString(),
        }
      }
      return position
    },

    async cancelPosition(position) {
      if (position.phase !== 'expired') {
        throw new Error('Only expired predictions can be cancelled')
      }
      return { txid: `cncl${position.id.slice(4)}` }
    },

    async settlePosition(position, currentSpotCents) {
      const settlePrice = BigInt(currentSpotCents ?? Number(position.strikeCents))
      const payout = BigInt(position.payoutSats)
      const gross = holderPayoff(position.kind, settlePrice, BigInt(position.strikeCents), payout)
      return {
        result: 'settled',
        txid: `setl${position.id.slice(4)}`,
        payoutSats: gross > 0n ? payout : 0n,
        settleCents: settlePrice,
      }
    },

    async refundVoidPosition(position) {
      return { result: 'refunded', txid: `void${position.id.slice(4)}` }
    },

    async reboardPosition() {
      return { result: 'reboarded', commitmentTxid: 'demo-commitment' }
    },
  }
}
