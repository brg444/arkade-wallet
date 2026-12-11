import { toXOnlySignerHex } from '@arkade-os/sdk'
import { BTC_ASSET_ID, findMarket } from '@arkade-os/swap/protocol'
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from '../../../../components/Toast'
import { MUTINYNET_USDT_ASSET_ID } from '../../../../lib/accountAssets'
import { getReceivingAddresses } from '../../../../lib/asp'
import { hapticLight } from '../../../../lib/haptics'
import { consoleError } from '../../../../lib/logs'
import {
  CollateralAdvanceFundingUncertain,
  computeAllInCostDisclosure,
  type AllInCostDisclosure,
  type CollateralAdvanceOutcome,
  type CollateralAdvancePositionRecord,
  type CollateralAdvanceRequestParams,
  type SovereignCollateralQuote,
} from '../../../../lib/usdc/collateralAdvance'
import {
  executeCollateralAdvanceClose,
  requestCollateralAdvanceCloseQuote,
  type CollateralAdvanceCloseResult,
  type SovereignCloseQuote,
} from '../../../../lib/usdc/collateralAdvanceClose'
import {
  arkAddressToPkScriptHex,
  CollateralAdvanceDeskRefusal,
  fetchDeskCollateralQuote,
  fetchSovereignDeskInfo,
  nextFridayExpirySec,
  quoteArkadeUsdAssetSwap,
  reconcileLiveCollateralAdvance,
  runLiveCollateralAdvance,
  type SovereignDeskInfo,
} from '../../../../lib/usdc/collateralAdvanceLive'
import {
  collateralAdvanceAvailable,
  collateralAdvanceConfig,
  normalizeSovereignNetwork,
  resolvePinnedEmulatorPubkeyHex,
  type CollateralAdvanceConfig,
} from '../../../../lib/usdc/config'
import type { UsdcSwapQuote } from '../../../../lib/usdc/satora'
import { Currencies } from '../../../../lib/types'
import { AspContext } from '../../../../providers/asp'
import { FiatContext } from '../../../../providers/fiat'
import { SwapsContext } from '../../../../providers/swaps'
import { UsdcContext } from '../../../../providers/usdc'
import { WalletContext } from '../../../../providers/wallet'
import { btc, t, usd } from './rows'

export const LTV_PRESETS = [40, 50, 60] as const
export const TENOR_PRESETS = [90, 108, 180] as const
const CAP_MULTIPLIER = 1.6 // +60% above spot for kind 7 capped upside
const MAX_SPOT_DIVERGENCE = 0.01 // 1% max drift between desk spot and wallet fiat price
/** Largest dollar amount offered per position while the single-swap route is the only USD path. */
const MAX_ADVANCE_USD = 5_000
const MIN_ADVANCE_USD = 50
/** Max slippage below the quoted USD output enforced on Satora swaps (100 bps = 1%). */
const USD_SLIPPAGE_TOLERANCE_BPS = 100

const checkDeskSpotAgainstWallet = (
  deskSpotCents: number | null,
  walletSpotUsd: number,
  maxDivergence = MAX_SPOT_DIVERGENCE,
): { ok: true } | { ok: false; reason: 'missing_wallet_spot' | 'diverged'; diffPct?: number } => {
  if (deskSpotCents === null || !(deskSpotCents > 0)) return { ok: true }
  if (!Number.isFinite(walletSpotUsd) || !(walletSpotUsd > 0)) {
    return { ok: false, reason: 'missing_wallet_spot' }
  }
  const deskUsd = deskSpotCents / 100
  const diff = Math.abs(deskUsd - walletSpotUsd) / walletSpotUsd
  if (diff > maxDivergence) {
    return { ok: false, reason: 'diverged', diffPct: diff * 100 }
  }
  return { ok: true }
}

const parseUsd = (raw: string): number | undefined => {
  const clean = raw.trim().replace(/[$,\s]/g, '')
  if (!/^\d+(\.\d{0,2})?$/.test(clean)) return undefined
  const value = Number(clean)
  return value > 0 ? value : undefined
}

export type DeskRefusalKind = 'capacity' | 'busy' | 'temporary'

const CAPACITY_REFUSAL_REASONS = new Set(['float short', 'exposure', 'exposure cap', 'advance cap'])
const BUSY_REFUSAL_REASONS = new Set(['rate limit', 'too many open quotes', 'desk busy'])
const TRANSIENT_REFUSAL_REASONS = new Set([
  'price basis',
  'price moved',
  'oracle',
  'oracle stale',
  'oracle mismatch',
  'spot unavailable',
  'deribit unavailable',
  'draining',
  'register',
])

export const classifyDeskRefusal = (err: CollateralAdvanceDeskRefusal): DeskRefusalKind => {
  const reason = err.reason.trim().toLowerCase()
  if (err.status === 429 || BUSY_REFUSAL_REASONS.has(reason)) return 'busy'
  if (CAPACITY_REFUSAL_REASONS.has(reason)) return 'capacity'
  if (err.status === 502 || err.status === 503 || err.status === 504 || TRANSIENT_REFUSAL_REASONS.has(reason)) {
    return 'temporary'
  }
  return 'capacity'
}

export const deskRefusalMessage = (kind: DeskRefusalKind, amountUsd: number): string => {
  if (kind === 'busy') return t('dollars.deskBusy')
  if (kind === 'temporary') return t('dollars.deskTemporary')
  return t('dollars.deskRefused', { amount: usd(amountUsd) })
}

type OptionPreview =
  | {
      ok: true
      request: CollateralAdvanceRequestParams
      disclosure: AllInCostDisclosure
      validUntil: number
      minTargetUsdc?: bigint
    }
  | { ok: false; message: string; transient?: boolean }

type PreviewState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; uncapped: OptionPreview; capped: OptionPreview; at: number }
  | { status: 'error'; message: string }

type Stage = 'idle' | 'quoting' | 'verifying' | 'funding' | 'waiting_fill' | 'swapping' | 'cancelling'

export interface UsdcAdvanceOverrides {
  config?: CollateralAdvanceConfig
  fetchDeskInfo?: (url: string) => Promise<SovereignDeskInfo>
  fetchPreviewQuote?: (input: {
    deskApiUrl: string
    request: CollateralAdvanceRequestParams
    payoutPkScript: string
    indicative?: boolean
  }) => Promise<SovereignCollateralQuote>
  fetchSwapQuote?: (sats: bigint) => Promise<UsdcSwapQuote>
  executeAdvance?: (input: {
    request: CollateralAdvanceRequestParams
    spotCents: number
    pinnedEmulatorKeyHex: string
    reportedDeskEmulatorKeyHex?: string
    minTargetUsdc?: bigint
    onStage: (stage: Exclude<Stage, 'idle'>) => void
  }) => Promise<CollateralAdvanceOutcome>
  reconcilePosition?: (position: CollateralAdvancePositionRecord) => Promise<void>
  requestCloseQuote?: (position: CollateralAdvancePositionRecord) => Promise<SovereignCloseQuote>
  executeClose?: (
    position: CollateralAdvancePositionRecord,
    quote: SovereignCloseQuote,
  ) => Promise<CollateralAdvanceCloseResult>
}

/**
 * Everything Get dollars does with money: the desk's capabilities, the debounced estimate,
 * the quote, verify and fund run, reconciliation and settling early. The screen only shows it.
 * `onPlaced` opens the position once a run ends with one, filled, returned or uncertain.
 */
export function useAdvance(
  overrides: UsdcAdvanceOverrides | undefined,
  onPlaced: (rfqId: string) => void,
  /** quoting: false keeps the hook to tracking existing positions (Borrow dollars opens loans instead). */
  options?: { quoting?: boolean },
) {
  const quoting = options?.quoting !== false
  const { aspInfo } = useContext(AspContext)
  const { toFiatAmount } = useContext(FiatContext)
  const {
    session,
    collateralPositions = [],
    swaps = [],
    recordSwap,
    recordCollateralPosition = () => {},
    refresh,
  } = useContext(UsdcContext)
  const { balance: btcBalance, svcWallet, wallet, reloadWallet } = useContext(WalletContext)
  const { markets, exchange } = useContext(SwapsContext)
  const placed = useRef(onPlaced)
  placed.current = onPlaced

  const network = normalizeSovereignNetwork(aspInfo.network)
  const cfg = useMemo(() => overrides?.config ?? collateralAdvanceConfig(network), [overrides?.config, network])
  const pinnedEmulatorKeyHex = useMemo(
    () => (network ? resolvePinnedEmulatorPubkeyHex(network, cfg) : undefined),
    [network, cfg],
  )
  const configured = Boolean(network) && collateralAdvanceAvailable(cfg, network)
  const carrierSats = aspInfo.dust > BigInt(0) ? aspInfo.dust : undefined

  const overrideFetchDeskInfo = overrides?.fetchDeskInfo
  const overrideFetchPreviewQuote = overrides?.fetchPreviewQuote
  const overrideFetchSwapQuote = overrides?.fetchSwapQuote

  const arkadeUsdMarket = useMemo(
    () =>
      !session && network === 'mutinynet' ? findMarket(markets, BTC_ASSET_ID, MUTINYNET_USDT_ASSET_ID) : undefined,
    [session, network, markets],
  )
  const usdRail: 'satora' | 'arkade' | 'none' =
    session || overrideFetchSwapQuote ? 'satora' : arkadeUsdMarket ? 'arkade' : 'none'
  const testnetLowMin = !session && !overrideFetchSwapQuote && network !== 'bitcoin'
  const minAdvanceUsd = cfg.minAdvanceUsd ?? (testnetLowMin ? 5 : MIN_ADVANCE_USD)

  const [amountText, setAmountText] = useState(() =>
    cfg.minAdvanceUsd !== undefined ? String(cfg.minAdvanceUsd) : testnetLowMin ? '50' : '1,000',
  )
  const [ltvPct, setLtvPct] = useState<(typeof LTV_PRESETS)[number]>(50)
  const [tenorDays, setTenorDays] = useState<(typeof TENOR_PRESETS)[number]>(108)
  const [capped, setCapped] = useState(false)
  const [payoutMode, setPayoutMode] = useState<'usdc' | 'btc'>(() => (usdRail === 'none' ? 'btc' : 'usdc'))
  const [previewKey, setPreviewKey] = useState(0)
  const userPickedMode = useRef(false)
  const confirmLockRef = useRef(false)
  const closeLockRef = useRef(false)
  const closeSeqRef = useRef(0)

  // Auto-select Arkade USD once Mutinynet market discovery finishes unless user already chose manually.
  useEffect(() => {
    if (userPickedMode.current) return
    if (usdRail === 'arkade' && payoutMode === 'btc') setPayoutMode('usdc')
    else if (usdRail === 'none' && payoutMode === 'usdc' && network !== 'bitcoin') setPayoutMode('btc')
  }, [usdRail, payoutMode, network])

  const [deskInfo, setDeskInfo] = useState<SovereignDeskInfo | null>(null)
  const [deskError, setDeskError] = useState('')
  const [userPkScript, setUserPkScript] = useState('')
  const [preview, setPreview] = useState<PreviewState>({ status: 'idle' })
  const [stage, setStage] = useState<Stage>('idle')
  const [submitError, setSubmitError] = useState<{ scope: string; message: string } | null>(null)
  const [refusalKind, setRefusalKind] = useState<DeskRefusalKind | null>(null)
  const [uncertainPosition, setUncertainPosition] = useState<CollateralAdvancePositionRecord | null>(null)
  const [reconcilingId, setReconcilingId] = useState<string | null>(null)
  const [closingTarget, setClosingTarget] = useState<{
    position: CollateralAdvancePositionRecord
    quote: SovereignCloseQuote
    at: number
  } | null>(null)
  const [closeQuotingId, setCloseQuotingId] = useState<string | null>(null)
  const [closeSubmitting, setCloseSubmitting] = useState(false)
  const [closeError, setCloseError] = useState('')

  const maxAdvanceUsd = deskInfo?.maxAdvanceCents ? Math.floor(deskInfo.maxAdvanceCents / 100) : MAX_ADVANCE_USD
  const maxAdvanceCents = deskInfo?.maxAdvanceCents ?? MAX_ADVANCE_USD * 100
  const overCapText = t('dollars.overCap', { max: usd(maxAdvanceUsd) })
  const targetUsd = parseUsd(amountText)
  const overCap = targetUsd !== undefined && targetUsd > maxAdvanceUsd
  const spendableSats = BigInt(Math.max(0, btcBalance))
  const userPubkey = useMemo(() => {
    if (!wallet.pubkey) return ''
    try {
      return toXOnlySignerHex(wallet.pubkey).toLowerCase()
    } catch {
      return ''
    }
  }, [wallet.pubkey])
  const walletSpotUsd = toFiatAmount(100_000_000, Currencies.USD)

  // Load user's canonical Arkade payout script and Sovereign desk capabilities.
  useEffect(() => {
    let cancelled = false
    if (svcWallet) {
      getReceivingAddresses(svcWallet)
        .then(({ offchainAddr }) => {
          if (!cancelled && offchainAddr) setUserPkScript(arkAddressToPkScriptHex(offchainAddr))
        })
        .catch((err) => consoleError(err, 'failed to resolve user Arkade script'))
    }
    if (!configured || !cfg.deskApiUrl) return
    const loadInfo = overrideFetchDeskInfo ?? fetchSovereignDeskInfo
    loadInfo(cfg.deskApiUrl)
      .then((info) => {
        if (!cancelled) {
          setDeskInfo(info)
          setDeskError('')
        }
      })
      .catch((err) => {
        if (!cancelled) setDeskError(err instanceof Error ? err.message : String(err))
      })
    return () => {
      cancelled = true
    }
  }, [svcWallet, configured, cfg.deskApiUrl, overrideFetchDeskInfo])

  const spotCents = deskInfo?.spotCents ?? null
  const deskEmulatorMismatch = Boolean(
    pinnedEmulatorKeyHex && deskInfo?.emulatorKey && deskInfo.emulatorKey.toLowerCase() !== pinnedEmulatorKeyHex,
  )
  const spotCheck = useMemo(() => checkDeskSpotAgainstWallet(spotCents, walletSpotUsd), [spotCents, walletSpotUsd])
  const spotMismatchError = !spotCheck.ok
    ? spotCheck.reason === 'diverged'
      ? t('dollars.spotMismatch', { pct: (spotCheck.diffPct ?? 0).toFixed(2) })
      : t('dollars.walletPriceUnavailable')
    : ''
  const expirySec = useMemo(() => nextFridayExpirySec(tenorDays), [tenorDays])
  const strikeCents = spotCents ? Math.round((spotCents * ltvPct) / 100 / 100) * 100 : 0
  const capLimitCents = spotCents ? Math.round((spotCents * CAP_MULTIPLIER) / 100) * 100 : 0
  const usableTargetUsd =
    targetUsd !== undefined && targetUsd >= minAdvanceUsd && targetUsd <= maxAdvanceUsd ? targetUsd : undefined
  const hasSwapFloor = payoutMode === 'usdc' && usdRail === 'satora'

  // Debounced solve: the dollar target fixes the Bitcoin payout, then one indicative desk quote per
  // upside option scales the collateral needed to fund it (desk pricing is proportional to collateral).
  useEffect(() => {
    if (
      !quoting ||
      !configured ||
      !cfg.deskApiUrl ||
      !deskInfo ||
      !spotCents ||
      !usableTargetUsd ||
      !strikeCents ||
      !userPubkey ||
      !userPkScript ||
      deskEmulatorMismatch ||
      !spotCheck.ok
    ) {
      setPreview({ status: 'idle' })
      return
    }
    if (deskInfo.draining || deskInfo.oracleStale || !deskInfo.supportsV4 || !deskInfo.supportsIntentV2) {
      setPreview({ status: 'error', message: t('dollars.unavailable') })
      return
    }

    let cancelled = false
    setPreview({ status: 'loading' })
    const deskApiUrl = cfg.deskApiUrl
    const minCollateral = deskInfo.collateralMinSats
    const maxCollateral = deskInfo.collateralMaxSats
    const timer = setTimeout(async () => {
      try {
        // Exact BTC advance for the requested dollar amount (never grosses up past the per-position cap).
        const payoutSats = (BigInt(Math.round(usableTargetUsd * 100)) * BigInt(100_000_000)) / BigInt(spotCents)
        let swapQuote: UsdcSwapQuote | null = null
        let previewMinTargetUsdc: bigint | undefined
        if (payoutMode === 'usdc') {
          const getSwap =
            overrideFetchSwapQuote ??
            (session
              ? async (sats: bigint) => {
                  const { fetchSatoraQuote } = await import('../../../../lib/usdc/route')
                  return fetchSatoraQuote(session, aspInfo.url, 'toUsdc', sats)
                }
              : usdRail === 'arkade'
                ? async (sats: bigint) => {
                    const planned = quoteArkadeUsdAssetSwap({
                      markets,
                      usdAssetId: MUTINYNET_USDT_ASSET_ID,
                      sats,
                      spotUsd: spotCents / 100,
                      carrierSats,
                    })
                    if (!planned) throw new Error(t('dollars.swapUnavailable'))
                    return planned.quote
                  }
                : null)
          if (getSwap) {
            swapQuote = await getSwap(payoutSats)
            if (!(Number(swapQuote.targetAmount) > 0)) throw new Error(t('dollars.swapUnavailable'))
            if (hasSwapFloor) {
              const rawFloor = (swapQuote.targetAmount * BigInt(10_000 - USD_SLIPPAGE_TOLERANCE_BPS)) / BigInt(10_000)
              // Align down to whole cents so the displayed minimum matches the exact on-chain floor.
              const alignedFloor = rawFloor - (rawFloor % BigInt(10_000))
              previewMinTargetUsdc = alignedFloor > BigInt(0) ? alignedFloor : rawFloor
            }
          }
        }
        if (cancelled) return

        const quoteFn = overrideFetchPreviewQuote ?? fetchDeskCollateralQuote
        const nowSec = Math.floor(Date.now() / 1000)
        // Enforce the desk's advertised per-position advance cap on the BTC payout.
        if ((payoutSats * BigInt(spotCents)) / BigInt(100_000_000) > BigInt(maxAdvanceCents)) {
          setPreview({ status: 'error', message: overCapText })
          return
        }
        // Keep the proportional probe well inside the desk's advance cap so requesting near maxAdvanceUsd never trips "advance cap".
        const maxProbeCollateral = BigInt(
          Math.max(
            Number(minCollateral),
            Math.floor((((maxAdvanceUsd * 0.8) / (spotCents / 100)) * 1e8) / (ltvPct / 100)),
          ),
        )
        const solve = async (kind: 0 | 7): Promise<OptionPreview> => {
          try {
            let probeCollateral = BigInt(Math.ceil((Number(payoutSats) * 100) / (ltvPct * 0.9)))
            if (probeCollateral > maxProbeCollateral) probeCollateral = maxProbeCollateral
            if (probeCollateral < minCollateral) probeCollateral = minCollateral
            if (probeCollateral > maxCollateral) probeCollateral = maxCollateral
            const probeRequest: CollateralAdvanceRequestParams = {
              kind,
              collateralSats: probeCollateral,
              strikeCents,
              limitCents: kind === 7 ? capLimitCents : 0,
              expirySec,
              payoutMode,
              userPubkey,
              userPkScript,
            }
            const indicative = await quoteFn({
              deskApiUrl,
              request: probeRequest,
              payoutPkScript: userPkScript,
              indicative: true,
            })
            const probeAdvance = BigInt(indicative.to_amount)
            if (probeAdvance <= BigInt(0)) throw new Error(t('dollars.outOfRange'))
            const scaled = (probeCollateral * payoutSats + probeAdvance - BigInt(1)) / probeAdvance
            let collateralSats = scaled
            // Keep collateral within the desk's maxAdvanceCents so requesting at the cap does not trip "advance cap".
            const maxDeskAdvanceSats = (BigInt(maxAdvanceCents) * BigInt(100_000_000)) / BigInt(spotCents)
            const maxCapCollateral = (probeCollateral * maxDeskAdvanceSats) / probeAdvance
            if (maxCapCollateral > BigInt(0) && collateralSats > maxCapCollateral) {
              collateralSats = maxCapCollateral
            }
            if (collateralSats < minCollateral || collateralSats > maxCollateral) {
              return { ok: false, message: t('dollars.outOfRange') }
            }
            const request: CollateralAdvanceRequestParams = { ...probeRequest, collateralSats }
            const disclosedPayoutSats =
              swapQuote !== null ? payoutSats : (collateralSats * probeAdvance) / probeCollateral
            const disclosure = computeAllInCostDisclosure({
              collateralSats,
              payoutSats: disclosedPayoutSats,
              strikeCents: request.strikeCents,
              limitCents: request.limitCents,
              spotCents,
              expirySec: request.expirySec,
              nowSec,
              swapQuote,
              minTargetUsdc: previewMinTargetUsdc,
              usdRail: usdRail === 'arkade' ? 'arkade' : 'satora',
            })
            return {
              ok: true,
              request,
              disclosure,
              validUntil: indicative.valid_until,
              minTargetUsdc: previewMinTargetUsdc,
            }
          } catch (err) {
            // A desk reason is translated before it reaches the screen.
            if (err instanceof CollateralAdvanceDeskRefusal) {
              const kind = classifyDeskRefusal(err)
              return {
                ok: false,
                message: deskRefusalMessage(kind, usableTargetUsd),
                transient: kind !== 'capacity',
              }
            }
            const message = err instanceof Error ? err.message : String(err)
            return { ok: false, message }
          }
        }
        const [uncapped, cappedOption] = await Promise.all([solve(0), solve(7)])
        if (cancelled) return
        setPreview({ status: 'ready', uncapped, capped: cappedOption, at: nowSec })
      } catch (err) {
        if (!cancelled) {
          setPreview({ status: 'error', message: err instanceof Error ? err.message : String(err) })
        }
      }
    }, 300)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [
    quoting,
    previewKey,
    configured,
    cfg.deskApiUrl,
    deskInfo,
    spotCents,
    usableTargetUsd,
    strikeCents,
    capLimitCents,
    expirySec,
    ltvPct,
    payoutMode,
    userPubkey,
    userPkScript,
    deskEmulatorMismatch,
    spotCheck.ok,
    overrideFetchPreviewQuote,
    overrideFetchSwapQuote,
    session,
    usdRail,
    markets,
    carrierSats,
    aspInfo.url,
    maxAdvanceCents,
    maxAdvanceUsd,
    overCapText,
    hasSwapFloor,
  ])

  const uncappedOption = preview.status === 'ready' ? preview.uncapped : null
  const cappedOption = preview.status === 'ready' ? preview.capped : null
  const selectedOption = capped ? cappedOption : uncappedOption
  const requestParams = selectedOption?.ok ? selectedOption.request : null
  const disclosure = selectedOption?.ok ? selectedOption.disclosure : null
  const minTargetUsdc = selectedOption?.ok ? selectedOption.minTargetUsdc : undefined
  const selectedError = selectedOption && !selectedOption.ok ? selectedOption.message : ''
  const selectedTransient = Boolean(selectedOption && !selectedOption.ok && selectedOption.transient)

  const overBalance = requestParams !== null && requestParams.collateralSats > spendableSats
  const capExceeded = Boolean(disclosure?.exceedsSwapCap)
  const needsUsdAccount = payoutMode === 'usdc' && usdRail === 'none'
  const busy = stage !== 'idle'
  const canReview =
    configured &&
    !uncertainPosition &&
    !overBalance &&
    !capExceeded &&
    !deskEmulatorMismatch &&
    spotCheck.ok &&
    Boolean(pinnedEmulatorKeyHex) &&
    Boolean(requestParams) &&
    Boolean(disclosure) &&
    Boolean(spotCents) &&
    !needsUsdAccount
  // The firm price drawer keeps its button disabled until the holder ticks the acknowledgement.
  const canConfirm = canReview && !busy

  // Why Get a firm price is unavailable, most fundamental first.
  const blocker =
    [
      !configured && t('dollars.unavailable'),
      deskEmulatorMismatch && t('dollars.emulatorMismatch'),
      spotMismatchError,
      deskError,
      overCap && overCapText,
      preview.status === 'error' && preview.message,
      selectedError,
      overBalance && requestParams && t('dollars.overBalance', { btc: btc(requestParams.collateralSats) }),
      needsUsdAccount && t('dollars.unlockUsd'),
      capExceeded && disclosure?.maxSwapSats && t('dollars.swapCapExceeded', { btc: btc(disclosure.maxSwapSats) }),
    ].find(Boolean) || ''
  // the wallet holds too little and nothing else blocks: the only way on is to add Bitcoin
  const needsBitcoin =
    overBalance &&
    requestParams !== null &&
    blocker === t('dollars.overBalance', { btc: btc(requestParams.collateralSats) })
  const previewTransientError = selectedTransient && blocker === selectedError

  const validUntil = selectedOption?.ok ? selectedOption.validUntil : 0

  const handleConfirm = useCallback(async () => {
    if (
      !requestParams ||
      !disclosure ||
      !spotCents ||
      !pinnedEmulatorKeyHex ||
      !canConfirm ||
      confirmLockRef.current ||
      validUntil <= Math.floor(Date.now() / 1000)
    )
      return
    confirmLockRef.current = true
    hapticLight()
    setSubmitError(null)
    setRefusalKind(null)
    setStage('quoting')
    try {
      const useArkadeUsdLeg = requestParams.payoutMode === 'usdc' && usdRail === 'arkade'
      const leg1Request: CollateralAdvanceRequestParams = useArkadeUsdLeg
        ? { ...requestParams, payoutMode: 'btc' }
        : requestParams
      const minPayoutSats =
        leg1Request.payoutMode === 'btc' ? (disclosure.btcAdvanceSats * BigInt(99)) / BigInt(100) : undefined

      const outcome = overrides?.executeAdvance
        ? await overrides.executeAdvance({
            request: leg1Request,
            spotCents,
            pinnedEmulatorKeyHex,
            reportedDeskEmulatorKeyHex: deskInfo?.emulatorKey || undefined,
            minTargetUsdc,
            onStage: (next) => setStage(next),
          })
        : await (async () => {
            if (!svcWallet || !network) throw new Error(t('dollars.walletNotReady'))
            return runLiveCollateralAdvance({
              request: leg1Request,
              wallet: svcWallet,
              arkServerUrl: aspInfo.url,
              arkServerPubkey: aspInfo.signerPubkey,
              network,
              expectedExitSec: aspInfo.unilateralExitDelay,
              spotCents,
              reportedDeskEmulatorKeyHex: deskInfo?.emulatorKey || undefined,
              session,
              config: cfg,
              minTargetUsdc,
              minPayoutSats,
              recordSwap,
              recordPosition: recordCollateralPosition,
              onStage: (next) => setStage(next),
            })
          })()

      recordCollateralPosition(outcome.position)
      if (outcome.status === 'filled') {
        if (useArkadeUsdLeg) {
          setStage('swapping')
          try {
            if (svcWallet && typeof svcWallet.getVtxos === 'function') {
              const fillLower = outcome.fillTxid.toLowerCase()
              for (let attempt = 0; attempt < 16; attempt += 1) {
                try {
                  const coins = await svcWallet.getVtxos({ withRecoverable: false, withUnrolled: false })
                  if (coins.some((c) => c.txid.toLowerCase() === fillLower)) break
                } catch {
                  // wait for wallet indexer visibility
                }
                await new Promise<void>((resolve) => setTimeout(resolve, 500))
              }
            }
            await reloadWallet()
            const arkPlan = quoteArkadeUsdAssetSwap({
              markets,
              usdAssetId: MUTINYNET_USDT_ASSET_ID,
              sats: outcome.verified.payoutSats,
              spotUsd: spotCents / 100,
              carrierSats,
              safetyBps: 150,
            })
            if (!arkPlan) throw new Error(t('dollars.swapUnavailable'))
            await exchange(arkPlan.market, arkPlan.plan)
            toast.success(t('dollars.arkadeSwapDone'))
          } catch (swapErr) {
            consoleError(swapErr, 'Mutinynet Arkade USD leg failed after collateral advance fill')
            setSubmitError({ scope: outcome.position.rfqId, message: t('dollars.arkadeSwapPartial') })
            toast.info(t('dollars.arkadeSwapPartial'))
          }
        } else {
          toast.success(requestParams.payoutMode === 'usdc' ? t('dollars.filledUsd') : t('dollars.filledBtc'))
        }
        if (outcome.vhtlcCoinExpiryWarning) {
          setSubmitError({ scope: outcome.position.rfqId, message: outcome.vhtlcCoinExpiryWarning })
        }
        void reloadWallet()
        void refresh()
      } else {
        toast.info(t('dollars.cancelled'))
        void reloadWallet()
      }
      placed.current(outcome.position.rfqId)
    } catch (err) {
      if (err instanceof CollateralAdvanceFundingUncertain) {
        placed.current(err.position.rfqId)
        setUncertainPosition(err.position)
        recordCollateralPosition(err.position)
        setSubmitError({ scope: err.position.rfqId, message: t('dollars.uncertain') })
      } else {
        setSubmitError({ scope: 'choose', message: err instanceof Error ? err.message : String(err) })
        setRefusalKind(err instanceof CollateralAdvanceDeskRefusal ? classifyDeskRefusal(err) : null)
      }
    } finally {
      confirmLockRef.current = false
      setStage('idle')
    }
  }, [
    requestParams,
    disclosure,
    spotCents,
    pinnedEmulatorKeyHex,
    deskInfo?.emulatorKey,
    canConfirm,
    validUntil,
    usdRail,
    markets,
    carrierSats,
    exchange,
    overrides,
    svcWallet,
    aspInfo.url,
    aspInfo.signerPubkey,
    aspInfo.unilateralExitDelay,
    network,
    session,
    cfg,
    minTargetUsdc,
    recordSwap,
    recordCollateralPosition,
    reloadWallet,
    refresh,
  ])

  const handleReconcile = useCallback(
    async (pos: CollateralAdvancePositionRecord) => {
      if (reconcilingId) return
      setReconcilingId(pos.rfqId)
      setSubmitError(null)
      try {
        if (overrides?.reconcilePosition) {
          await overrides.reconcilePosition(pos)
        } else if (cfg.emulatorUrl && network) {
          await reconcileLiveCollateralAdvance({
            position: pos,
            arkServerUrl: aspInfo.url,
            emulatorUrl: cfg.emulatorUrl,
            network,
            session,
            recordPosition: recordCollateralPosition,
            recordSwap,
          })
        }
        if (uncertainPosition?.rfqId === pos.rfqId) setUncertainPosition(null)
        void reloadWallet()
        void refresh()
      } catch (err) {
        setSubmitError({ scope: pos.rfqId, message: err instanceof Error ? err.message : String(err) })
      } finally {
        setReconcilingId(null)
      }
    },
    [
      reconcilingId,
      overrides,
      cfg.emulatorUrl,
      aspInfo.url,
      network,
      session,
      recordCollateralPosition,
      recordSwap,
      uncertainPosition,
      reloadWallet,
      refresh,
    ],
  )

  const handleRequestCloseQuote = useCallback(
    async (pos: CollateralAdvancePositionRecord) => {
      if (closeQuotingId || closeSubmitting) return
      const seq = ++closeSeqRef.current
      hapticLight()
      setCloseQuotingId(pos.rfqId)
      setCloseError('')
      setSubmitError(null)
      try {
        const quote = overrides?.requestCloseQuote
          ? await overrides.requestCloseQuote(pos)
          : await (async () => {
              if (!svcWallet?.identity || !network) throw new Error(t('dollars.walletNotReady'))
              return requestCollateralAdvanceCloseQuote({
                position: pos,
                identity: svcWallet.identity,
                arkServerPubkey: aspInfo.signerPubkey,
                network,
                reportedDeskEmulatorKeyHex: deskInfo?.emulatorKey || undefined,
                config: cfg,
              })
            })()
        if (closeSeqRef.current !== seq) return
        setClosingTarget({ position: pos, quote, at: Math.floor(Date.now() / 1000) })
      } catch (err) {
        if (closeSeqRef.current !== seq) return
        const msg = err instanceof Error ? err.message : String(err)
        if (closingTarget?.position.rfqId === pos.rfqId) setCloseError(msg)
        else setSubmitError({ scope: pos.rfqId, message: msg })
      } finally {
        if (closeSeqRef.current === seq) setCloseQuotingId(null)
      }
    },
    [
      closeQuotingId,
      closeSubmitting,
      overrides,
      svcWallet,
      aspInfo.signerPubkey,
      network,
      deskInfo?.emulatorKey,
      cfg,
      closingTarget,
    ],
  )

  const handleConfirmEarlySettle = useCallback(async () => {
    if (
      !closingTarget ||
      closeSubmitting ||
      closeLockRef.current ||
      closingTarget.quote.validUntil <= Math.floor(Date.now() / 1000)
    )
      return
    closeLockRef.current = true
    hapticLight()
    setCloseSubmitting(true)
    setCloseError('')
    try {
      const result = overrides?.executeClose
        ? await overrides.executeClose(closingTarget.position, closingTarget.quote)
        : await (async () => {
            if (!svcWallet?.identity || !network) throw new Error(t('dollars.walletNotReady'))
            return executeCollateralAdvanceClose({
              position: closingTarget.position,
              quote: closingTarget.quote,
              identity: svcWallet.identity,
              arkServerUrl: aspInfo.url,
              arkServerPubkey: aspInfo.signerPubkey,
              network,
              checkpointTapscriptHex: aspInfo.checkpointTapscript || undefined,
              forfeitPubkeyHex: aspInfo.forfeitPubkey || undefined,
              reportedDeskEmulatorKeyHex: deskInfo?.emulatorKey || undefined,
              config: cfg,
              recordPosition: recordCollateralPosition,
            })
          })()
      recordCollateralPosition(result.position)
      setClosingTarget(null)
      toast.success(t('dollars.settledEarlyToast'))
      void reloadWallet()
      void refresh()
    } catch (err) {
      setCloseError(err instanceof Error ? err.message : String(err))
    } finally {
      closeLockRef.current = false
      setCloseSubmitting(false)
    }
  }, [
    closingTarget,
    closeSubmitting,
    overrides,
    svcWallet,
    aspInfo.url,
    aspInfo.signerPubkey,
    aspInfo.checkpointTapscript,
    aspInfo.forfeitPubkey,
    network,
    deskInfo?.emulatorKey,
    cfg,
    recordCollateralPosition,
    reloadWallet,
    refresh,
  ])

  const dismissClose = useCallback(() => {
    if (!closeSubmitting) {
      closeSeqRef.current += 1
      setCloseQuotingId(null)
      setClosingTarget(null)
      setCloseError('')
    }
  }, [closeSubmitting])

  const errorFor = (scope: string) => (submitError?.scope === scope ? submitError.message : '')

  return {
    configured,
    collateralPositions,
    swaps,
    usdRail,
    spotUsd: spotCents ? spotCents / 100 : walletSpotUsd,
    maxAdvanceUsd,
    spendableSats: Number(spendableSats),
    amountText,
    setAmount: (text: string) => {
      setUncertainPosition(null)
      setAmountText(text)
    },
    ltvPct,
    setLtvPct,
    tenorDays,
    setTenorDays,
    expirySec,
    spotCents,
    capLimitCents,
    capped,
    setCapped,
    payoutMode,
    pickPayoutMode: (mode: 'usdc' | 'btc') => {
      userPickedMode.current = true
      setPayoutMode(mode)
    },
    preview,
    refreshPreview: () => setPreviewKey((key) => key + 1),
    quotedAt: preview.status === 'ready' ? preview.at : 0,
    validUntil,
    uncappedOption,
    cappedOption,
    requestParams,
    disclosure,
    usableTargetUsd,
    hasSwapFloor,
    blocker,
    needsBitcoin,
    previewTransientError,
    canReview,
    stage,
    busy,
    errorFor,
    refused: refusalKind !== null,
    refusalKind,
    clearSubmit: () => {
      setSubmitError(null)
      setRefusalKind(null)
    },
    handleConfirm,
    reconcilingId,
    handleReconcile,
    closingTarget,
    closeQuotingId,
    closeSubmitting,
    closeError,
    handleRequestCloseQuote,
    handleConfirmEarlySettle,
    dismissClose,
  }
}
