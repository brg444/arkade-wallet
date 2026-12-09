import { toXOnlySignerHex } from '@arkade-os/sdk'
import { BTC_ASSET_ID, findMarket } from '@arkade-os/swap/protocol'
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import Button from '../../../components/Button'
import ButtonsOnBottom from '../../../components/ButtonsOnBottom'
import Content from '../../../components/Content'
import ErrorMessage from '../../../components/Error'
import Figure from '../../../components/Figure'
import Header from '../../../components/Header'
import Padded from '../../../components/Padded'
import SheetModal from '../../../components/SheetModal'
import { toast } from '../../../components/Toast'
import Glyph from '../../../icons/Glyph'
import { MUTINYNET_USDT_ASSET_ID } from '../../../lib/accountAssets'
import { getReceivingAddresses } from '../../../lib/asp'
import { prettyBitcoinAmount, prettyDate } from '../../../lib/format'
import { hapticLight, hapticSubtle } from '../../../lib/haptics'
import { consoleError } from '../../../lib/logs'
import {
  CollateralAdvanceFundingUncertain,
  computeAllInCostDisclosure,
  type AllInCostDisclosure,
  type CollateralAdvanceOutcome,
  type CollateralAdvancePositionRecord,
  type CollateralAdvanceRequestParams,
  type SovereignCollateralQuote,
} from '../../../lib/usdc/collateralAdvance'
import {
  canEarlySettlePosition,
  executeCollateralAdvanceClose,
  requestCollateralAdvanceCloseQuote,
  type CollateralAdvanceCloseResult,
  type SovereignCloseQuote,
} from '../../../lib/usdc/collateralAdvanceClose'
import {
  arkAddressToPkScriptHex,
  fetchDeskCollateralQuote,
  fetchSovereignDeskInfo,
  nextFridayExpirySec,
  quoteArkadeUsdAssetSwap,
  reconcileLiveCollateralAdvance,
  runLiveCollateralAdvance,
  type SovereignDeskInfo,
} from '../../../lib/usdc/collateralAdvanceLive'
import { needsCollateralAdvanceReconcile } from '../../../lib/usdc/collateralAdvanceStorage'
import {
  collateralAdvanceAvailable,
  collateralAdvanceConfig,
  normalizeSovereignNetwork,
  resolvePinnedEmulatorPubkeyHex,
  type CollateralAdvanceConfig,
} from '../../../lib/usdc/config'
import type { UsdcSwapQuote } from '../../../lib/usdc/satora'
import { Currencies } from '../../../lib/types'
import { AspContext } from '../../../providers/asp'
import { ConfigContext } from '../../../providers/config'
import { FiatContext } from '../../../providers/fiat'
import { useTranslation } from '../../../providers/language'
import { SwapsContext } from '../../../providers/swaps'
import { UsdcContext } from '../../../providers/usdc'
import { WalletContext } from '../../../providers/wallet'

const LTV_PRESETS = [40, 50, 60] as const
const TENOR_PRESETS = [90, 108, 180] as const
const CAP_MULTIPLIER = 1.6 // +60% above spot for kind 7 capped upside
export const MAX_SPOT_DIVERGENCE = 0.01 // 1% max drift between desk spot and wallet fiat price
/** Largest dollar amount offered per position while the single-swap route is the only USD path. */
export const MAX_ADVANCE_USD = 5_000
const MIN_ADVANCE_USD = 50
/** Extra Bitcoin sent into the USD swap so the user receives at least the amount they asked for (clears Satora's 1% slippage tolerance). */
export const USD_TARGET_BUFFER_BPS = 150
/** Collateral headroom covering the 10 bps payout pin applied on the Satora USD route. */
const COLLATERAL_HEADROOM_BPS = 10

// English-only copy for this screen, kept beside it until the wording is signed off.
const copy = {
  amountLabel: 'How much do you need?',
  amountHint: 'Up to ${max} per position for now',
  overCap: 'The most you can request is ${max} per position for now.',
  ltv: 'LTV',
  strikeAt: 'strike',
  term: 'Term',
  rateHeading: 'Want a lower rate? Cap your upside.',
  keepAllShort: 'All upside',
  keepAllSub: 'You keep every dollar of gain above your strike.',
  capShort: 'Cap +60%',
  capAt: 'Capped at',
  capSub: 'You give up gains above',
  andLock: 'and lock',
  less: 'less',
  capUnavailable: 'The capped option is not available at this LTV.',
  allOfIt: 'All of it',
  upside: 'Upside',
  receiveAs: 'Receive as',
  receiveUsdDetail: 'USDC in your USD account',
  receiveArkadeUsdDetail: 'USD asset on Arkade (Mutinynet)',
  receiveBtcDetail: 'Bitcoin in this wallet',
  swapping: 'Converting to USD…',
  arkadeSwapDone: 'Collateral posted and Arkade USD delivered to your wallet.',
  arkadeSwapPartial: 'Bitcoin advance received; USD asset swap did not complete — you can swap from Wallet anytime.',
  lock: 'Bitcoin to lock',
  lockVerb: 'Lock',
  until: 'until',
  perYear: 'a year',
  receiveAtLeast: 'You receive at least',
  receiveAtLeastOrBack: 'at least {target}, or your Bitcoin advance returns',
  receiveAbout: 'You receive about',
  arkadeSwapCapExceeded:
    'This amount exceeds the Mutinynet USD swap cap (~{cap} BTC). Try a smaller amount or receive Bitcoin.',
  receiveBitcoin: 'You receive',
  receiveVerb: 'receive',
  receiveAboutVerb: 'receive about',
  surplus: 'Expected surplus',
  matures: 'Matures',
  days: 'days',
  settlement: 'Settlement at maturity',
  totalCost: 'Total cost',
  review: 'Review terms',
  annualCost: 'Annual cost',
  termsTab: 'Terms',
  maturityTab: 'At maturity',
  ifPrice: 'What comes back if Bitcoin’s price is',
  at: 'At',
  nothingBack: 'Nothing, you keep the dollars',
  know: 'You do not send dollars back. At maturity the settlement amount is paid out of your locked Bitcoin at that day’s price and the rest returns to your wallet. Below your strike, the collateral covers it and you keep the dollars.',
  noEarlyExit: 'No margin calls during the term. You can settle early anytime from Positions.',
  positionsTitle: 'Positions',
  locked: 'Collateral locked',
  open: 'open',
  noOpen: 'No open positions',
  nextMaturity: 'Next maturity',
  yourPositions: 'Your positions',
  checkStatus: 'Check status',
  settleEarly: 'Settle early',
  earlySettleTitle: 'Early settlement',
  earlySettleReceive: 'You receive now',
  earlySettleSpot: 'Current Bitcoin price',
  earlySettleNote:
    'Settling early closes the vault immediately and returns your remaining Bitcoin equity to this wallet.',
  earlySettleConfirm: 'Confirm early settle',
  earlySettleRefresh: 'Get fresh quote',
  earlySettleExpired: 'Quote expired — fetch a fresh quote to continue.',
  earlySettleDone: 'Position settled early. Remaining Bitcoin returned to your wallet.',
  statusClosed: 'Settled early',
  newAmount: 'New amount',
  unlockUsd: 'Unlock your USD account to receive USD, or choose Bitcoin.',
  swapUnavailable: 'The USD swap did not return a usable quote. Try again or receive Bitcoin.',
  outOfRange: 'This amount needs more or less collateral than the desk accepts.',
  reviewHeadline: 'Lock {btc} until {date}',
  ack: 'I understand I don’t send dollars back. At maturity {settlement} worth of my locked Bitcoin settles this, and below {strike} none of it comes back.',
  ackGuaranteedFloor:
    'I understand I receive at least {target}, or my Bitcoin back, and I don’t send dollars back. At maturity {settlement} worth of my locked Bitcoin settles this, and below {strike} none of it comes back.',
  cancel: 'Cancel',
  capHelpAria: 'What does capping your upside mean?',
  capHelpTitle: 'Capping your upside',
  capHelpBody:
    'On the maturity date, every dollar Bitcoin’s price is above your strike comes back to you. A cap puts a ceiling on that: gains above the cap go to the desk, and in return you pay a lower rate and lock less Bitcoin.',
  capHelpLegendAll: 'All upside',
  capHelpLegendCap: 'Capped',
  capHelpLegendGiven: 'Given up',
  capHelpPrice: 'Bitcoin’s price',
  capHelpRate: 'Annual cost',
  capHelpToday: 'today',
  capHelpAtCap: 'the cap',
  capHelpFit:
    'A cap suits you if you don’t expect Bitcoin to rise more than 60% before maturity. Below your strike nothing comes back either way, and you keep the dollars.',
  capHelpDone: 'Got it',
}

export const checkDeskSpotAgainstWallet = (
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

const formatUsdNumber = (value: number): string =>
  `${value < 0 ? '-' : ''}$${Math.abs(value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

const formatUsdWhole = (value: number): string =>
  `${value < 0 ? '-' : ''}$${Math.round(Math.abs(value)).toLocaleString('en-US')}`

type OptionPreview =
  | { ok: true; request: CollateralAdvanceRequestParams; disclosure: AllInCostDisclosure }
  | { ok: false; message: string }

type PreviewState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; uncapped: OptionPreview; capped: OptionPreview }
  | { status: 'error'; message: string }

type Stage = 'idle' | 'quoting' | 'verifying' | 'funding' | 'waiting_fill' | 'swapping' | 'cancelling'
type View = 'configure' | 'positions'
type Picker = 'ltv' | 'term' | 'receive'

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

/** Bitcoin returned to the user at maturity for a given fixing price (kind 0 uncapped, kind 7 capped). */
const bitcoinBackAtMaturity = (request: CollateralAdvanceRequestParams, priceUsd: number): number => {
  const strikeUsd = request.strikeCents / 100
  if (!(priceUsd > strikeUsd)) return 0
  const capUsd = request.limitCents > 0 ? request.limitCents / 100 : priceUsd
  const sats = (Number(request.collateralSats) * (Math.min(priceUsd, capUsd) - strikeUsd)) / priceUsd
  return Math.max(0, Math.floor(sats))
}

export default function UsdcAdvance({ back, overrides }: { back: () => void; overrides?: UsdcAdvanceOverrides }) {
  const { aspInfo } = useContext(AspContext)
  const { config: walletConfig } = useContext(ConfigContext)
  const { toFiatAmount } = useContext(FiatContext)
  const {
    session,
    collateralPositions = [],
    recordSwap,
    recordCollateralPosition = () => {},
    refresh,
  } = useContext(UsdcContext)
  const { balance: btcBalance, svcWallet, wallet, reloadWallet } = useContext(WalletContext)
  const { markets, exchange } = useContext(SwapsContext)
  const { language, t } = useTranslation()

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

  const [view, setView] = useState<View>(() =>
    !configured && collateralPositions.length > 0 ? 'positions' : 'configure',
  )
  const [reviewTab, setReviewTab] = useState<'terms' | 'maturity'>('terms')
  const [openPicker, setOpenPicker] = useState<Picker | null>(null)
  const [capHelpOpen, setCapHelpOpen] = useState(false)
  const [reviewOpen, setReviewOpen] = useState(false)
  const [understood, setUnderstood] = useState(false)
  const [amountText, setAmountText] = useState(() =>
    cfg.minAdvanceUsd !== undefined ? String(cfg.minAdvanceUsd) : testnetLowMin ? '50' : '1,000',
  )
  const [ltvPct, setLtvPct] = useState<(typeof LTV_PRESETS)[number]>(50)
  const [tenorDays, setTenorDays] = useState<(typeof TENOR_PRESETS)[number]>(108)
  const [capped, setCapped] = useState(false)
  const [payoutMode, setPayoutMode] = useState<'usdc' | 'btc'>(() => (usdRail === 'none' ? 'btc' : 'usdc'))
  const userPickedMode = useRef(false)
  const confirmLockRef = useRef(false)
  const closeLockRef = useRef(false)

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
  const [submitError, setSubmitError] = useState('')
  const [uncertainPosition, setUncertainPosition] = useState<CollateralAdvancePositionRecord | null>(null)
  const [reconcilingId, setReconcilingId] = useState<string | null>(null)
  const [closingTarget, setClosingTarget] = useState<{
    position: CollateralAdvancePositionRecord
    quote: SovereignCloseQuote
  } | null>(null)
  const [closeQuotingId, setCloseQuotingId] = useState<string | null>(null)
  const [closeSubmitting, setCloseSubmitting] = useState(false)
  const [closeError, setCloseError] = useState('')
  const [closeClockSec, setCloseClockSec] = useState(() => Math.floor(Date.now() / 1000))

  useEffect(() => {
    if (!closingTarget) return
    setCloseClockSec(Math.floor(Date.now() / 1000))
    const interval = setInterval(() => setCloseClockSec(Math.floor(Date.now() / 1000)), 1_000)
    return () => clearInterval(interval)
  }, [closingTarget])

  const maxAdvanceUsd = deskInfo?.maxAdvanceCents ? Math.floor(deskInfo.maxAdvanceCents / 100) : MAX_ADVANCE_USD
  const maxAdvanceCents = deskInfo?.maxAdvanceCents ?? MAX_ADVANCE_USD * 100
  const amountHintText = copy.amountHint.replace('{max}', maxAdvanceUsd.toLocaleString('en-US'))
  const overCapText = copy.overCap.replace('{max}', maxAdvanceUsd.toLocaleString('en-US'))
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
      ? t('usdc.advanceSpotMismatch', { pct: (spotCheck.diffPct ?? 0).toFixed(2) })
      : t('usdc.advanceWalletPriceUnavailable')
    : ''
  const expirySec = useMemo(() => nextFridayExpirySec(tenorDays), [tenorDays])
  const strikeCents = spotCents ? Math.round((spotCents * ltvPct) / 100 / 100) * 100 : 0
  const capLimitCents = spotCents ? Math.round((spotCents * CAP_MULTIPLIER) / 100) * 100 : 0
  const usableTargetUsd =
    targetUsd !== undefined && targetUsd >= minAdvanceUsd && targetUsd <= maxAdvanceUsd ? targetUsd : undefined
  const promisesExactFloor = payoutMode === 'usdc' && usdRail === 'satora'
  const minTargetUsdc =
    promisesExactFloor && usableTargetUsd !== undefined ? BigInt(Math.round(usableTargetUsd * 1e6)) : undefined

  // Debounced solve: the dollar target fixes the Bitcoin payout, then one indicative desk quote per
  // upside option scales the collateral needed to fund it (desk pricing is proportional to collateral).
  useEffect(() => {
    if (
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
      setPreview({ status: 'error', message: t('usdc.advanceUnavailable') })
      return
    }

    let cancelled = false
    setPreview({ status: 'loading' })
    const deskApiUrl = cfg.deskApiUrl
    const minCollateral = deskInfo.collateralMinSats
    const maxCollateral = deskInfo.collateralMaxSats
    const timer = setTimeout(async () => {
      try {
        const baseSats = BigInt(Math.ceil((usableTargetUsd / (spotCents / 100)) * 1e8))
        let payoutSats = baseSats
        let swapQuote: UsdcSwapQuote | null = null
        if (payoutMode === 'usdc') {
          const getSwap =
            overrideFetchSwapQuote ??
            (session
              ? async (sats: bigint) => {
                  const { fetchSatoraQuote } = await import('../../../lib/usdc/route')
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
                    if (!planned) throw new Error(copy.swapUnavailable)
                    return planned.quote
                  }
                : null)
          if (getSwap) {
            const probe = await getSwap(baseSats)
            const probeUsd = Number(probe.targetAmount) / 1e6
            if (!(probeUsd > 0)) throw new Error(copy.swapUnavailable)
            const grossUp = (usableTargetUsd * (1 + USD_TARGET_BUFFER_BPS / 10_000)) / probeUsd
            payoutSats = BigInt(Math.ceil(Number(baseSats) * grossUp))
            swapQuote = await getSwap(payoutSats)
          }
        }
        if (cancelled) return

        const quoteFn = overrideFetchPreviewQuote ?? fetchDeskCollateralQuote
        const nowSec = Math.floor(Date.now() / 1000)
        // Enforce the desk's advertised per-position advance cap on the actual BTC payout (including USD buffer).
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
            if (probeAdvance <= BigInt(0)) throw new Error(copy.outOfRange)
            const scaled = (probeCollateral * payoutSats + probeAdvance - BigInt(1)) / probeAdvance
            const headroomBps = promisesExactFloor ? COLLATERAL_HEADROOM_BPS : 0
            let collateralSats =
              headroomBps > 0 ? (scaled * BigInt(10_000 + headroomBps) + BigInt(9_999)) / BigInt(10_000) : scaled
            // Keep BTC-mode headroom within the desk's maxAdvanceCents so requesting at the cap does not trip "advance cap".
            const maxDeskAdvanceSats = (BigInt(maxAdvanceCents) * BigInt(100_000_000)) / BigInt(spotCents)
            const maxCapCollateral = (probeCollateral * maxDeskAdvanceSats) / probeAdvance
            if (payoutMode === 'btc' && maxCapCollateral >= scaled && collateralSats > maxCapCollateral) {
              collateralSats = maxCapCollateral
            }
            if (collateralSats < minCollateral || collateralSats > maxCollateral) {
              return { ok: false, message: copy.outOfRange }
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
              minTargetUsdc,
              usdRail: usdRail === 'arkade' ? 'arkade' : 'satora',
            })
            return { ok: true, request, disclosure }
          } catch (err) {
            return { ok: false, message: err instanceof Error ? err.message : String(err) }
          }
        }
        const [uncapped, cappedOption] = await Promise.all([solve(0), solve(7)])
        if (cancelled) return
        setPreview({ status: 'ready', uncapped, capped: cappedOption })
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
    promisesExactFloor,
    minTargetUsdc,
    t,
  ])

  const uncappedOption = preview.status === 'ready' ? preview.uncapped : null
  const cappedOption = preview.status === 'ready' ? preview.capped : null
  const selectedOption = capped ? cappedOption : uncappedOption
  const requestParams = selectedOption?.ok ? selectedOption.request : null
  const disclosure = selectedOption?.ok ? selectedOption.disclosure : null
  const selectedError = selectedOption && !selectedOption.ok ? selectedOption.message : ''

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
  const canConfirm = canReview && !busy && understood

  const handleConfirm = useCallback(async () => {
    if (!requestParams || !disclosure || !spotCents || !pinnedEmulatorKeyHex || !canConfirm || confirmLockRef.current)
      return
    confirmLockRef.current = true
    hapticLight()
    setSubmitError('')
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
            if (!svcWallet || !network) throw new Error('Wallet is not ready')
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
            if (!arkPlan) throw new Error(copy.swapUnavailable)
            await exchange(arkPlan.market, arkPlan.plan)
            toast.success(copy.arkadeSwapDone)
          } catch (swapErr) {
            consoleError(swapErr, 'Mutinynet Arkade USD leg failed after collateral advance fill')
            setSubmitError(copy.arkadeSwapPartial)
            toast.info(copy.arkadeSwapPartial)
          }
        } else {
          toast.success(requestParams.payoutMode === 'usdc' ? t('usdc.advanceFilled') : t('usdc.advanceFilledBtc'))
        }
        if (outcome.vhtlcCoinExpiryWarning) setSubmitError(outcome.vhtlcCoinExpiryWarning)
        void reloadWallet()
        void refresh()
      } else {
        toast.info(t('usdc.advanceCancelled'))
        void reloadWallet()
      }
      setReviewOpen(false)
      setView('positions')
    } catch (err) {
      if (err instanceof CollateralAdvanceFundingUncertain) {
        setReviewOpen(false)
        setView('positions')
        setUncertainPosition(err.position)
        recordCollateralPosition(err.position)
        setSubmitError(t('usdc.advanceUncertain'))
      } else {
        setSubmitError(err instanceof Error ? err.message : String(err))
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
    t,
    reloadWallet,
    refresh,
  ])

  const handleReconcile = useCallback(
    async (pos: CollateralAdvancePositionRecord) => {
      if (reconcilingId) return
      setReconcilingId(pos.rfqId)
      setSubmitError('')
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
        setSubmitError(err instanceof Error ? err.message : String(err))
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
      hapticLight()
      setCloseQuotingId(pos.rfqId)
      setCloseError('')
      setSubmitError('')
      try {
        const quote = overrides?.requestCloseQuote
          ? await overrides.requestCloseQuote(pos)
          : await (async () => {
              if (!svcWallet?.identity || !network) throw new Error('Wallet is not ready')
              return requestCollateralAdvanceCloseQuote({
                position: pos,
                identity: svcWallet.identity,
                arkServerPubkey: aspInfo.signerPubkey,
                network,
                reportedDeskEmulatorKeyHex: deskInfo?.emulatorKey || undefined,
                config: cfg,
              })
            })()
        setClosingTarget({ position: pos, quote })
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (closingTarget?.position.rfqId === pos.rfqId) setCloseError(msg)
        else setSubmitError(msg)
      } finally {
        setCloseQuotingId(null)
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
    if (!closingTarget || closeSubmitting || closeLockRef.current) return
    closeLockRef.current = true
    hapticLight()
    setCloseSubmitting(true)
    setCloseError('')
    try {
      const result = overrides?.executeClose
        ? await overrides.executeClose(closingTarget.position, closingTarget.quote)
        : await (async () => {
            if (!svcWallet?.identity || !network) throw new Error('Wallet is not ready')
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
      toast.success(copy.earlySettleDone)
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

  const stageLabel =
    stage === 'quoting'
      ? t('usdc.advanceQuoting')
      : stage === 'verifying'
        ? t('usdc.advanceVerifying')
        : stage === 'funding'
          ? t('usdc.advanceFunding')
          : stage === 'waiting_fill'
            ? t('usdc.advanceWaitingFill')
            : stage === 'swapping'
              ? copy.swapping
              : stage === 'cancelling'
                ? t('usdc.advanceCancelling')
                : t('usdc.advanceConfirm')

  const statusLabel = (status: CollateralAdvancePositionRecord['status']) =>
    status === 'filled'
      ? t('usdc.advanceStatusFilled')
      : status === 'closed'
        ? copy.statusClosed
        : status === 'cancelled'
          ? t('usdc.advanceStatusCancelled')
          : status === 'recovery_needed'
            ? t('usdc.advanceStatusRecovery')
            : t('usdc.advanceStatusPending')

  const btc = (sats: bigint | number) => prettyBitcoinAmount(Number(sats), walletConfig.unit)
  const rate = (d: AllInCostDisclosure) => `${d.impliedAnnualizedRatePct.toFixed(1)}% ${copy.perYear}`
  const collateralValueUsd = (request: CollateralAdvanceRequestParams) =>
    spotCents ? (Number(request.collateralSats) / 1e8) * (spotCents / 100) : 0

  type Field = [string, string]

  const termFields: Field[] =
    disclosure && requestParams
      ? [
          [copy.ltv, `${ltvPct}%`],
          [
            copy.matures,
            `${prettyDate(requestParams.expirySec, language)} · ${Math.round(disclosure.tenorDays)} ${copy.days}`,
          ],
          [copy.settlement, formatUsdNumber(disclosure.strikeUsd)],
          ...(disclosure.expectedUsdc !== null && usableTargetUsd && disclosure.expectedUsdc > usableTargetUsd
            ? [[copy.surplus, formatUsdNumber(disclosure.expectedUsdc - usableTargetUsd)] as Field]
            : []),
          [copy.totalCost, formatUsdNumber(disclosure.allInCostUsd)],
          [
            copy.upside,
            requestParams.limitCents > 0
              ? `${copy.capAt} ${formatUsdWhole(requestParams.limitCents / 100)}`
              : copy.allOfIt,
          ],
        ]
      : []

  const maturityFields: Field[] =
    requestParams && spotCents
      ? [(requestParams.strikeCents / 100) * 0.75, spotCents / 100, (spotCents / 100) * 1.5].map((priceUsd) => {
          const backSats = bitcoinBackAtMaturity(requestParams, priceUsd)
          const value =
            backSats > 0 ? `${btc(backSats)} · ${formatUsdWhole((backSats / 1e8) * priceUsd)}` : copy.nothingBack
          return [`${copy.at} ${formatUsdWhole(priceUsd)}`, value] as Field
        })
      : []

  const openPositions = collateralPositions.filter((pos) => pos.status !== 'cancelled' && pos.status !== 'closed')
  const lockedSats = openPositions.reduce((sum, pos) => sum + Number(pos.collateralSats), 0)
  const nextMaturity = openPositions.reduce<number | null>(
    (soonest, pos) => (soonest === null || pos.expiry < soonest ? pos.expiry : soonest),
    null,
  )

  const cappedSaving =
    uncappedOption?.ok && cappedOption?.ok
      ? uncappedOption.request.collateralSats - cappedOption.request.collateralSats
      : null

  const capHelpRows: { price: string; note: string; all: string; cap: string }[] =
    uncappedOption?.ok && cappedOption?.ok && spotCents && capLimitCents
      ? [
          { cents: spotCents, note: copy.capHelpToday },
          { cents: capLimitCents, note: copy.capHelpAtCap },
          { cents: Math.round((capLimitCents * 1.25) / 100) * 100, note: '' },
        ].map(({ cents, note }) => {
          const priceUsd = cents / 100
          const back = (request: CollateralAdvanceRequestParams) =>
            formatUsdWhole((bitcoinBackAtMaturity(request, priceUsd) / 1e8) * priceUsd)
          return {
            price: formatUsdWhole(priceUsd),
            note,
            all: back(uncappedOption.request),
            cap: back(cappedOption.request),
          }
        })
      : []

  const ltvLabel = `${ltvPct}%`
  const termLabel = `${tenorDays} ${copy.days} · ${prettyDate(expirySec, language)}`
  const receiveLabel = payoutMode === 'usdc' ? t('usdc.advanceDeliveryUsd') : t('usdc.advanceDeliveryBtc')

  const pickerOptions: Record<Picker, { label: string; detail?: string; on: boolean; pick: () => void }[]> = {
    ltv: LTV_PRESETS.map((pct) => ({
      label: `${pct}%`,
      detail: spotCents ? `${copy.strikeAt} ${formatUsdWhole(((spotCents / 100) * pct) / 100)}` : undefined,
      on: ltvPct === pct,
      pick: () => setLtvPct(pct),
    })),
    term: TENOR_PRESETS.map((days) => ({
      label: `${days} ${copy.days}`,
      detail: prettyDate(nextFridayExpirySec(days), language),
      on: tenorDays === days,
      pick: () => setTenorDays(days),
    })),
    receive: (['usdc', 'btc'] as const).map((mode) => ({
      label: mode === 'usdc' ? t('usdc.advanceDeliveryUsd') : t('usdc.advanceDeliveryBtc'),
      detail:
        mode === 'usdc'
          ? usdRail === 'arkade'
            ? copy.receiveArkadeUsdDetail
            : copy.receiveUsdDetail
          : copy.receiveBtcDetail,
      on: payoutMode === mode,
      pick: () => {
        userPickedMode.current = true
        setPayoutMode(mode)
      },
    })),
  }
  const pickerTitle: Record<Picker, string> = { ltv: copy.ltv, term: copy.term, receive: copy.receiveAs }

  const fieldRow = ([label, value]: Field, index: number) => (
    <div key={`${label}-${index}`} className='predict-field'>
      <span className='predict-field__label'>{label}</span>
      <span className='predict-field__value'>{value}</span>
    </div>
  )

  const pickerRow = (picker: Picker, label: string, value: string, testId: string) => (
    <button
      type='button'
      className='predict-field'
      disabled={busy}
      data-testid={testId}
      onClick={() => {
        hapticLight()
        setOpenPicker(picker)
      }}
    >
      <span className='predict-field__label'>{label}</span>
      <span className='predict-field__value'>
        {value}
        <Glyph name='chevronRight' size={18} strokeWidth={2} />
      </span>
    </button>
  )

  const errors = (
    <>
      {!configured ? <ErrorMessage error text={t('usdc.advanceUnavailable')} /> : null}
      {deskEmulatorMismatch ? <ErrorMessage error text={t('usdc.advanceEmulatorMismatch')} /> : null}
      {spotMismatchError ? <ErrorMessage error text={spotMismatchError} /> : null}
      {deskError ? <ErrorMessage error text={deskError} /> : null}
      {submitError && !reviewOpen ? <ErrorMessage error text={submitError} /> : null}
    </>
  )

  const configureErrors = (
    <>
      {overCap ? <ErrorMessage error text={overCapText} /> : null}
      {preview.status === 'error' ? <ErrorMessage error text={preview.message} /> : null}
      {selectedError ? <ErrorMessage error text={selectedError} /> : null}
      {overBalance ? <ErrorMessage error text={t('send.insufficientFunds')} /> : null}
      {needsUsdAccount ? <ErrorMessage error text={copy.unlockUsd} /> : null}
      {capExceeded && disclosure?.maxSwapSats ? (
        <ErrorMessage
          error
          text={
            usdRail === 'arkade'
              ? copy.arkadeSwapCapExceeded.replace('{cap}', (Number(disclosure.maxSwapSats) / 1e8).toFixed(4))
              : t('usdc.advanceCapExceeded', {
                  cap: (Number(disclosure.maxSwapSats) / 1e8).toFixed(2),
                })
          }
        />
      ) : null}
    </>
  )

  const configureView = (
    <div className='predict-layout'>
      <section className='predict-market' aria-labelledby='advance-amount-label'>
        <label id='advance-amount-label' htmlFor='advance-amount' className='advance-hero-label'>
          {copy.amountLabel}
        </label>
        <p className='predict-price advance-amount'>
          <span aria-hidden='true'>$</span>
          <input
            id='advance-amount'
            inputMode='decimal'
            autoComplete='off'
            value={amountText}
            placeholder='1,000'
            disabled={busy}
            data-testid='collateral-advance-amount'
            onChange={(event) => {
              setUncertainPosition(null)
              setAmountText(event.currentTarget.value)
            }}
          />
        </p>
        <p className='predict-status'>
          <span className='predict-tag predict-tag--won'>USD</span>
          {amountHintText}
        </p>
        {errors}
        {configureErrors}
      </section>

      <section className='predict-ticket' aria-labelledby='advance-rate-title'>
        <div className='advance-title-row predict-ticket__title'>
          <h2 id='advance-rate-title' className='home-section-label'>
            {copy.rateHeading}
          </h2>
          <button
            type='button'
            className='advance-help-btn'
            aria-label={copy.capHelpAria}
            data-testid='collateral-advance-cap-help'
            onClick={() => {
              hapticLight()
              setCapHelpOpen(true)
            }}
          >
            <Glyph name='info' size={20} strokeWidth={2} />
          </button>
        </div>
        <div className='predict-calls' role='radiogroup' aria-labelledby='advance-rate-title'>
          {(
            [
              { on: !capped, option: uncappedOption, label: copy.keepAllShort, glyph: 'trendUp', id: 'uncapped' },
              { on: capped, option: cappedOption, label: copy.capShort, glyph: 'lock', id: 'capped' },
            ] as const
          ).map((call) => (
            <button
              key={call.id}
              type='button'
              role='radio'
              aria-checked={call.on}
              className='predict-call'
              disabled={busy || Boolean(call.option && !call.option.ok)}
              data-testid={`collateral-advance-rate-${call.id}`}
              onClick={() => {
                hapticLight()
                setCapped(call.id === 'capped')
              }}
            >
              <Glyph name={call.glyph} size={18} strokeWidth={2} />
              {call.label}
              {call.option?.ok ? (
                <span className='predict-call__mult'>{`${call.option.disclosure.impliedAnnualizedRatePct.toFixed(1)}%`}</span>
              ) : null}
            </button>
          ))}
        </div>
        <p className='advance-call-note' data-testid='collateral-advance-rate-note'>
          {capped
            ? cappedOption && !cappedOption.ok
              ? copy.capUnavailable
              : `${copy.capSub} ${formatUsdWhole(capLimitCents / 100)}${
                  cappedSaving !== null && cappedSaving > BigInt(0)
                    ? ` ${copy.andLock} ${btc(cappedSaving)} ${copy.less}`
                    : ''
                }.`
            : copy.keepAllSub}
        </p>
        <div className='predict-fields'>
          {pickerRow('ltv', copy.ltv, ltvLabel, 'collateral-advance-ltv')}
          {pickerRow('term', copy.term, termLabel, 'collateral-advance-term')}
          {pickerRow('receive', copy.receiveAs, receiveLabel, 'collateral-advance-receive')}
          {fieldRow([copy.lock, requestParams ? btc(requestParams.collateralSats) : '—'], 0)}
        </div>
      </section>
    </div>
  )

  const reviewSheet =
    disclosure && requestParams ? (
      <div className='review'>
        <div className='review__who'>
          <span className='predict-well predict-well--lg'>
            <Glyph name='lock' size={26} strokeWidth={2} />
          </span>
          <h2 id='advance-review-title' className='review__destination'>
            {copy.reviewHeadline
              .replace('{btc}', btc(requestParams.collateralSats))
              .replace('{date}', prettyDate(requestParams.expirySec, language))}
          </h2>
        </div>

        <section
          className='transaction-amount-summary'
          aria-label={
            disclosure.expectedUsdc !== null
              ? promisesExactFloor
                ? copy.receiveAtLeast
                : copy.receiveAbout
              : copy.receiveBitcoin
          }
        >
          <span className='transaction-amount-summary__label' data-testid='collateral-advance-hero-label'>
            {disclosure.expectedUsdc !== null
              ? promisesExactFloor
                ? copy.receiveAtLeast
                : copy.receiveAbout
              : copy.receiveBitcoin}
          </span>
          <span className='transaction-amount-summary__value' data-testid='collateral-advance-hero'>
            {disclosure.expectedUsdc !== null && usableTargetUsd ? (
              <Figure value={formatUsdNumber(promisesExactFloor ? usableTargetUsd : disclosure.expectedUsdc)} />
            ) : (
              btc(disclosure.btcAdvanceSats)
            )}
          </span>
          <span className='transaction-amount-summary__label'>
            {promisesExactFloor && usableTargetUsd
              ? `${copy.receiveAtLeastOrBack.replace('{target}', formatUsdNumber(usableTargetUsd))} · ${copy.annualCost} ${rate(disclosure)}`
              : `${copy.annualCost} ${rate(disclosure)}`}
          </span>
        </section>

        {submitError ? <ErrorMessage error text={submitError} /> : null}

        <div className='predict-calls advance-tabs' role='tablist'>
          {(['terms', 'maturity'] as const).map((tab) => (
            <button
              key={tab}
              type='button'
              role='tab'
              aria-selected={reviewTab === tab}
              className='predict-call'
              disabled={busy}
              onClick={() => setReviewTab(tab)}
            >
              {tab === 'terms' ? copy.termsTab : copy.maturityTab}
            </button>
          ))}
        </div>
        <div className='advance-pane' data-active={reviewTab === 'terms'}>
          <div className='predict-rows'>{termFields.map(fieldRow)}</div>
        </div>
        <div className='advance-pane' data-active={reviewTab === 'maturity'}>
          <h3 className='advance-pane-title'>{copy.ifPrice}</h3>
          <div className='predict-rows'>{maturityFields.map(fieldRow)}</div>
          <p className='advance-know'>{copy.know}</p>
          <p className='advance-know' data-testid='collateral-advance-disclosure'>
            {disclosure.disclosureText}
          </p>
        </div>

        <p className='predict-note'>{copy.noEarlyExit}</p>

        <label className='predict-ack'>
          <input
            type='checkbox'
            checked={understood}
            disabled={busy}
            onChange={(event) => setUnderstood(event.target.checked)}
            data-testid='collateral-advance-ack'
          />
          <span>
            {(promisesExactFloor && usableTargetUsd
              ? copy.ackGuaranteedFloor.replace('{target}', formatUsdNumber(usableTargetUsd))
              : copy.ack
            )
              .replace('{settlement}', formatUsdNumber(disclosure.strikeUsd))
              .replace('{strike}', formatUsdWhole(requestParams.strikeCents / 100))}
          </span>
        </label>

        <div className='review__actions'>
          <Button
            label={stageLabel}
            loading={busy}
            disabled={!canConfirm}
            onClick={() => void handleConfirm()}
            testId='collateral-advance-confirm'
          />
          <Button onClick={() => setReviewOpen(false)} label={copy.cancel} clear disabled={busy} />
        </div>
      </div>
    ) : null

  const positionsView = (
    <div className='predict-layout'>
      <section className='predict-market' aria-labelledby='advance-locked-label'>
        <p id='advance-locked-label' className='advance-hero-label'>
          {copy.locked}
        </p>
        <p className='predict-price'>{btc(lockedSats)}</p>
        <p className='predict-status'>
          <span className='predict-tag predict-tag--won'>{`${openPositions.length} ${copy.open}`}</span>
          {nextMaturity !== null ? `${copy.nextMaturity} ${prettyDate(nextMaturity, language)}` : copy.noOpen}
        </p>
        {errors}
      </section>
      <section className='predict-ticket' aria-labelledby='advance-positions-title'>
        <h2 id='advance-positions-title' className='home-section-label predict-ticket__title'>
          {copy.yourPositions}
        </h2>
        <div className='activity-list activity-list--compact'>
          {collateralPositions.map((pos, index) => (
            <div
              key={pos.rfqId}
              className={`activity-row activity-row--static${index === 0 ? ' activity-row--first' : ''}`}
              data-testid={`collateral-position-${pos.rfqId}`}
            >
              <div className='activity-row__left'>
                <div className='activity-row__copy'>
                  <span
                    className={`activity-row__kind${pos.status === 'recovery_needed' ? ' advance-status--attention' : ''}`}
                  >
                    {statusLabel(pos.status)}
                  </span>
                  <span className='activity-row__meta'>
                    {`${btc(Number(pos.collateralSats))} · ${copy.matures.toLowerCase()} ${prettyDate(pos.expiry, language)}`}
                  </span>
                  {pos.vhtlcCoinExpiryWarning ? (
                    <span className='text-xs text-[var(--red)]'>{pos.vhtlcCoinExpiryWarning}</span>
                  ) : null}
                </div>
              </div>
              <div className='activity-row__right'>
                {needsCollateralAdvanceReconcile(pos) ? (
                  <Button
                    label={copy.checkStatus}
                    secondary
                    loading={reconcilingId === pos.rfqId}
                    disabled={Boolean(reconcilingId)}
                    onClick={() => void handleReconcile(pos)}
                  />
                ) : canEarlySettlePosition(pos) ? (
                  <Button
                    label={copy.settleEarly}
                    secondary
                    loading={closeQuotingId === pos.rfqId}
                    disabled={Boolean(closeQuotingId) || closeSubmitting}
                    testId={`collateral-early-settle-${pos.rfqId}`}
                    onClick={() => void handleRequestCloseQuote(pos)}
                  />
                ) : (
                  <span className='activity-row__amount'>
                    {btc(Number(pos.status === 'closed' ? (pos.closePayoutSats ?? pos.payoutSats) : pos.payoutSats))}
                  </span>
                )}
              </div>
            </div>
          ))}
        </div>
      </section>
    </div>
  )

  const title = view === 'positions' ? copy.positionsTitle : t('usdc.advanceTitle')
  const estimate =
    requestParams && disclosure
      ? `${copy.lockVerb} ${btc(requestParams.collateralSats)} (${formatUsdWhole(collateralValueUsd(requestParams))}) · ${
          disclosure.expectedUsdc !== null && usableTargetUsd
            ? promisesExactFloor
              ? `${copy.receiveAtLeast.toLowerCase()} ${formatUsdWhole(usableTargetUsd)}`
              : `${copy.receiveAboutVerb} ${formatUsdWhole(disclosure.expectedUsdc)}`
            : `${copy.receiveVerb} ${btc(disclosure.btcAdvanceSats)}`
        }`
      : preview.status === 'loading'
        ? t('usdc.advanceQuoting')
        : ''

  const closeQuoteExpired = Boolean(closingTarget && closeClockSec >= closingTarget.quote.validUntil)
  const closeSecondsLeft = closingTarget ? Math.max(0, closingTarget.quote.validUntil - closeClockSec) : 0
  const earlySettleSheet = closingTarget ? (
    <div className='review' data-testid='collateral-early-settle-sheet'>
      <div className='review__who'>
        <span className='predict-well predict-well--lg'>
          <Glyph name='check' size={26} strokeWidth={2} />
        </span>
        <h2 id='advance-early-settle-title' className='review__destination'>
          {copy.earlySettleTitle}
        </h2>
      </div>

      <section className='transaction-amount-summary' aria-label={copy.earlySettleReceive}>
        <span className='transaction-amount-summary__label'>{copy.earlySettleReceive}</span>
        <span className='transaction-amount-summary__value' data-testid='collateral-early-settle-payout'>
          {btc(closingTarget.quote.userPayoutSats)}
        </span>
        {closingTarget.quote.spotCents > 0 ? (
          <span className='transaction-amount-summary__label'>
            {`≈ ${formatUsdNumber((Number(closingTarget.quote.userPayoutSats) / 1e8) * (closingTarget.quote.spotCents / 100))}`}
          </span>
        ) : null}
      </section>

      {closeQuoteExpired ? (
        <ErrorMessage error text={copy.earlySettleExpired} />
      ) : closeError ? (
        <ErrorMessage error text={closeError} />
      ) : null}

      <div className='predict-rows'>
        {fieldRow([copy.locked, btc(closingTarget.quote.lockedSats)], 0)}
        {closingTarget.quote.spotCents > 0
          ? fieldRow([copy.earlySettleSpot, formatUsdNumber(closingTarget.quote.spotCents / 100)], 1)
          : null}
        {fieldRow([copy.matures, prettyDate(closingTarget.position.expiry, language)], 2)}
      </div>

      <p className='predict-note'>{copy.earlySettleNote}</p>

      <div className='review__actions'>
        {closeQuoteExpired ? (
          <Button
            label={copy.earlySettleRefresh}
            loading={closeQuotingId === closingTarget.position.rfqId}
            disabled={closeSubmitting || Boolean(closeQuotingId)}
            testId='collateral-early-settle-refresh'
            onClick={() => void handleRequestCloseQuote(closingTarget.position)}
          />
        ) : (
          <Button
            label={`${copy.earlySettleConfirm} (${closeSecondsLeft}s)`}
            loading={closeSubmitting}
            disabled={closeSubmitting}
            testId='collateral-early-settle-confirm'
            onClick={() => void handleConfirmEarlySettle()}
          />
        )}
        <Button
          onClick={() => {
            if (!closeSubmitting) {
              setClosingTarget(null)
              setCloseError('')
            }
          }}
          label={copy.cancel}
          clear
          disabled={closeSubmitting}
        />
      </div>
    </div>
  ) : null

  return (
    <>
      <Header
        text={title}
        back={view === 'configure' || !configured || busy ? back : () => setView('configure')}
        {...(view !== 'positions' && collateralPositions.length > 0
          ? {
              auxIcon: <Glyph name='lines' size={22} strokeWidth={2} />,
              auxAriaLabel: `${copy.positionsTitle} (${collateralPositions.length})`,
              auxFunc: () => {
                hapticLight()
                setView('positions')
              },
            }
          : {})}
      />
      <Content className='predict-content'>
        <Padded>
          <div className='predict-wrap advance-wrap'>
            {view === 'positions' ? positionsView : !configured ? errors : configureView}
          </div>
        </Padded>
      </Content>
      {configured ? (
        <ButtonsOnBottom>
          {view === 'positions' ? (
            <Button label={copy.newAmount} onClick={() => setView('configure')} testId='collateral-advance-new' />
          ) : (
            <>
              {estimate ? <p className='predict-estimate'>{estimate}</p> : null}
              <Button
                label={copy.review}
                loading={preview.status === 'loading'}
                disabled={!canReview}
                onClick={() => {
                  hapticLight()
                  setReviewTab('terms')
                  setUnderstood(false)
                  setReviewOpen(true)
                }}
                testId='collateral-advance-review'
              />
            </>
          )}
        </ButtonsOnBottom>
      ) : null}

      <SheetModal
        isOpen={closingTarget !== null}
        dismissible={!closeSubmitting}
        onClose={() => {
          if (!closeSubmitting) {
            setClosingTarget(null)
            setCloseError('')
          }
        }}
        labelledBy='advance-early-settle-title'
      >
        {earlySettleSheet}
      </SheetModal>

      <SheetModal
        isOpen={reviewOpen ? reviewSheet !== null : false}
        dismissible={!busy}
        onClose={() => {
          if (!busy) setReviewOpen(false)
        }}
        labelledBy='advance-review-title'
      >
        {reviewSheet}
      </SheetModal>

      <SheetModal isOpen={capHelpOpen} onClose={() => setCapHelpOpen(false)} labelledBy='advance-cap-help-title'>
        <div className='predict-intro' data-testid='collateral-advance-cap-help-sheet'>
          <svg className='predict-intro__art' viewBox='0 0 320 112' aria-hidden='true'>
            <polygon className='advance-art__given' points='200,54 320,8 320,54' />
            <line className='predict-chart__close' x1='200' x2='200' y1='0' y2='112' />
            <path className='advance-art__all' d='M0,104 L70,104 L320,8' />
            <path className='advance-art__cap' d='M0,104 L70,104 L200,54 L320,54' />
          </svg>
          <p className='advance-art__legend'>
            <span>
              <i className='advance-art__key advance-art__key--all' />
              {copy.capHelpLegendAll}
            </span>
            <span>
              <i className='advance-art__key' />
              {copy.capHelpLegendCap}
            </span>
            <span>
              <i className='advance-art__key advance-art__key--given' />
              {copy.capHelpLegendGiven}
            </span>
          </p>
          <h2 id='advance-cap-help-title' className='predict-intro__title'>
            {copy.capHelpTitle}
          </h2>
          <p className='predict-intro__body'>{copy.capHelpBody}</p>
          {capHelpRows.length > 0 && uncappedOption?.ok && cappedOption?.ok ? (
            <div className='advance-compare' role='table' aria-label={copy.capHelpTitle}>
              <div className='advance-compare__row advance-compare__head' role='row'>
                <span role='columnheader'>{copy.capHelpPrice}</span>
                <span role='columnheader'>{copy.capHelpLegendAll}</span>
                <span role='columnheader'>{copy.capHelpLegendCap}</span>
              </div>
              {capHelpRows.map((row) => (
                <div key={row.price} className='advance-compare__row' role='row'>
                  <span role='cell'>
                    {row.price}
                    {row.note ? <small>{row.note}</small> : null}
                  </span>
                  <span role='cell'>{row.all}</span>
                  <span role='cell'>{row.cap}</span>
                </div>
              ))}
              <div className='advance-compare__row' role='row'>
                <span role='cell'>{copy.capHelpRate}</span>
                <span role='cell'>{`${uncappedOption.disclosure.impliedAnnualizedRatePct.toFixed(1)}%`}</span>
                <span role='cell' className='advance-compare__win'>
                  {`${cappedOption.disclosure.impliedAnnualizedRatePct.toFixed(1)}%`}
                </span>
              </div>
            </div>
          ) : null}
          <p className='predict-note mt-3'>{copy.capHelpFit}</p>
          <div className='mt-4'>
            <Button
              label={copy.capHelpDone}
              onClick={() => {
                hapticLight()
                setCapHelpOpen(false)
              }}
              testId='collateral-advance-cap-help-done'
            />
          </div>
        </div>
      </SheetModal>

      <SheetModal isOpen={openPicker !== null} onClose={() => setOpenPicker(null)} labelledBy='advance-picker-title'>
        {openPicker ? (
          <>
            <h2 id='advance-picker-title' className='predict-sheet-title'>
              {pickerTitle[openPicker]}
            </h2>
            <div role='radiogroup' aria-labelledby='advance-picker-title' className='mt-2'>
              {pickerOptions[openPicker].map((option) => (
                <button
                  key={option.label}
                  type='button'
                  role='radio'
                  aria-checked={option.on}
                  className='predict-field'
                  onClick={() => {
                    hapticSubtle()
                    option.pick()
                    setOpenPicker(null)
                  }}
                >
                  <span className='predict-field__value'>{option.label}</span>
                  <span className='predict-field__label'>
                    {option.detail}
                    {option.on ? <Glyph name='check' size={18} strokeWidth={2.25} /> : null}
                  </span>
                </button>
              ))}
            </div>
          </>
        ) : null}
      </SheetModal>
    </>
  )
}
