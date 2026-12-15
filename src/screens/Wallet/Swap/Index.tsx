import Decimal from 'decimal.js'
import { AnimatePresence, LayoutGroup, motion } from 'framer-motion'
import { fromAtomic, type OfferPlan } from '@arkade-os/solver-discovery'
import { useOfferQuote } from '@arkade-os/solver-discovery/react'
import type { Quote } from '@arkade-os/swap'
import { type ReactNode, useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from 'react'
import AssetAvatar from '../../../components/AssetAvatar'
import Button from '../../../components/Button'
import Content from '../../../components/Content'
import ErrorMessage from '../../../components/Error'
import { PrivateFigure } from '../../../components/Figure'
import Header from '../../../components/Header'
import Padded from '../../../components/Padded'
import TokenLogo, { tokenLogoTickerForAsset } from '../../../components/TokenLogo'
import { toast } from '../../../components/Toast'
import UnverifiedBadge from '../../../components/UnverifiedBadge'
import WalletSuccessSplash from '../../../components/WalletSuccessSplash'
import { Drawer, DrawerContent, DrawerDescription, DrawerHeader, DrawerTitle } from '../../../components/ui/drawer'
import AmountIcon from '../../../icons/Amount'
import ArrowUpDownIcon from '../../../icons/ArrowUpDown'
import FeesIcon from '../../../icons/Fees'
import Glyph from '../../../icons/Glyph'
import InfoIcon from '../../../icons/Info'
import SwapIcon from '../../../icons/Swap'
import { EASE_IN_OUT_QUINT_TUPLE, EASE_OUT_QUINT_TUPLE } from '../../../lib/animations'
import { atomicToUnits, unitsToAtomic } from '../../../lib/assets'
import { extractError } from '../../../lib/error'
import {
  formatFiatAmountParts,
  normalizeBitcoinUnit,
  prettyFiatAmount,
  prettyLongText,
  prettyNumber,
} from '../../../lib/format'
import { hapticLight, hapticSubtle, hapticTap } from '../../../lib/haptics'
import { swapRouteTicker } from '../../../lib/swapDisplay'
import { BTC_ASSET_ID, findMarket, makeCachedFeedFetch, QUOTE_OPTIONS, validatePlan } from '@arkade-os/swap/protocol'
import { preFeeDisplayRate } from '../../../lib/swapMarkets'
import { type AssetSwapQuoteSnapshot } from '../../../lib/swapRepository'
import { Currencies, Unit } from '../../../lib/types'
import { OperatorContext } from '../../../providers/operator'
import { isSwapFundingTimeout, QuoteUnavailable, SwapsContext } from '../../../providers/swaps'
import { ConfigContext } from '../../../providers/config'
import { FiatContext } from '../../../providers/fiat'
import { FlowContext } from '../../../providers/flow'
import { NavigationContext, Pages } from '../../../providers/navigation'
import { WalletContext } from '../../../providers/wallet'
import { usePortfolioFiat, type PortfolioRow } from '../../../hooks/usePortfolioFiat'
import { useReducedMotion } from '../../../hooks/useReducedMotion'
import { normalizeAssetMinorUnits, verifiedDesignatedCurrency } from '../../../lib/accountAssets'
import { useTranslation } from '../../../providers/language'
import { UsdcContext } from '../../../providers/usdc'
import { USD_ACCOUNT_ID, USDC_DECIMALS } from '../../../lib/usdc/config'
import { resolveSwapRoute, routeQuoteFromPlan, type RouteQuote, type SwapRail } from '../../../lib/swapRoute'
import {
  SatoraFundingUncertain,
  SatoraQuoteMoved,
  executeSatoraSwap,
  routeQuoteFromSatora,
  satoraGiveLimit,
  satoraSourceUnits,
} from '../../../lib/usdc/route'
import { useSatoraQuote } from '../../../hooks/useSatoraQuote'
import type { UsdcSwapQuote } from '../../../lib/usdc/satora'
import type { UsdcSwapDirection } from '../../../lib/usdc/swaps'
import { consoleError } from '../../../lib/logs'

type AssetTarget = 'from' | 'to'
type DrawerState = 'to' | 'review' | null
type SwapStep = 'select-from' | 'compose'
type AmountMode = 'asset' | 'fiat'
type SwapValidationState = 'idle' | 'insufficient-balance' | 'quote-unavailable'

interface SwapAsset {
  assetId: string
  name: string
  ticker: string
  currency?: Currencies
  decimals: number
  balance: number | bigint
  fiatText?: string
  icon?: string
  usdPrice?: number
  verified: boolean
}

interface SwapQuote {
  fromAsset: SwapAsset
  toAsset?: SwapAsset
  fromAmount: string
  fromCurrency: string
  toAmount: string
  toCurrency: string
  feeLabel: string
  rateFromTicker: string
  rateToTicker: string
  rateLabel: string
  fromCurrencyValue: number
  toCurrencyValue: number
  giveCurrencyValue: number
  /** Adverse shortfall below the wallet's own independent reference rate (net of fee_bps), 0..1. */
  priceDeviation: number
}

export const SWAP_PRICE_WARNING_THRESHOLD = 0.03
export const SWAP_PRICE_BLOCK_THRESHOLD = 0.15

const keypadKeys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '.', '0', 'Back']
const rateNote = 'Rates are dynamic and may update before you confirm.'
const rateNoteAutoDismissMs = 2400
const emptySwapAsset: SwapAsset = {
  assetId: 'swap-empty',
  name: 'Asset',
  ticker: 'ASSET',
  decimals: 0,
  balance: BigInt(0),
  usdPrice: 0,
  verified: false,
}

export default function WalletSwap() {
  const { operatorInfo } = useContext(OperatorContext)
  const { acceptSwapQuote, exchange, markets, quoteExchange, swapAvailable } = useContext(SwapsContext)
  const { config } = useContext(ConfigContext)
  const { fiatDecimals, fromFiatAmount, toFiat, toFiatAmount } = useContext(FiatContext)
  const { swapFromAssetId, setSwapFromAssetId } = useContext(FlowContext)
  const { goBack, navigate } = useContext(NavigationContext)
  const { assetMetadataCache, availableAssetBalances, availableBalance, isVerifiedAsset, reloadWallet, svcWallet } =
    useContext(WalletContext)
  const { rows } = usePortfolioFiat()
  const usdc = useContext(UsdcContext)
  const prefersReduced = useReducedMotion()
  const { t } = useTranslation()

  const btcUnit = normalizeBitcoinUnit(config.unit)
  const swapAssets = useMemo<SwapAsset[]>(() => {
    const marketAssets = markets.flatMap((market) => [market.base_asset, market.quote_asset])
    const uniqueAssets = new Map(
      marketAssets.filter((asset) => !asset.id.match('slip44:0')).map((asset) => [asset.id, asset]),
    )
    uniqueAssets.set(BTC_ASSET_ID, {
      id: BTC_ASSET_ID,
      name: 'Bitcoin',
      ticker: 'BTC',
      decimals: 8,
    })

    return [...uniqueAssets.values()].map((asset) => {
      if (asset.id === BTC_ASSET_ID) {
        const bitcoinRow = rows.find((row) => row.assetId === 'btc')
        return {
          assetId: BTC_ASSET_ID,
          name: 'Bitcoin',
          // BTC enters/displays in whatever unit the wallet's bitcoin-unit
          // setting picks (sats/BTC/₿), same as the rest of the wallet
          ticker: btcUnit === Unit.BTC ? 'BTC' : btcUnit,
          currency: Currencies.BTC,
          decimals: btcUnit === Unit.BTC ? 8 : 0,
          // the SDK's `available` already holds back the asset dust carrier
          balance: BigInt(availableBalance),
          fiatText: bitcoinRow?.hasFiatPrice
            ? prettyFiatAmount(bitcoinRow.fiatAmount, config.currency, { bitcoinUnit: config.unit })
            : undefined,
          usdPrice: bitcoinRow
            ? estimateRowUsdPrice(bitcoinRow, true, config.currency, fromFiatAmount, toFiat, toFiatAmount)
            : 0,
          verified: true,
        }
      }

      const row = rows.find((candidate) => candidate.assetId === asset.id)
      // spendable, not owned: the composer offers this as a max
      const spendable = availableAssetBalances.find((balance) => balance.assetId === asset.id)
      const verified = isVerifiedAsset(asset.id)
      const designatedCurrency = verifiedDesignatedCurrency(operatorInfo.network, asset.id, isVerifiedAsset)
      return {
        assetId: asset.id,
        name: row?.name ?? designatedCurrency ?? asset.name,
        ticker: row?.ticker ?? designatedCurrency ?? asset.ticker,
        currency: designatedCurrency,
        decimals: asset.decimals,
        balance: BigInt(spendable?.amount ?? 0),
        fiatText:
          verified && row?.hasFiatPrice
            ? prettyFiatAmount(row.fiatAmount, config.currency, { bitcoinUnit: config.unit })
            : undefined,
        icon: verified ? assetMetadataCache.get(asset.id)?.metadata?.icon : undefined,
        usdPrice: row ? estimateRowUsdPrice(row, verified, config.currency, fromFiatAmount, toFiat, toFiatAmount) : 0,
        verified,
      }
    })
  }, [
    assetMetadataCache,
    operatorInfo.network,
    availableAssetBalances,
    availableBalance,
    btcUnit,
    config.currency,
    config.unit,
    fromFiatAmount,
    isVerifiedAsset,
    markets,
    rows,
    toFiat,
    toFiatAmount,
  ])
  // The USD account is filled by Satora, not an Arkade market, but it is an
  // asset like any other here: it composes, reviews and confirms through the
  // same screen, and only the rail underneath changes (see lib/swapRoute).
  // While it exists it is the one USD, so no other USD-designated asset shows.
  const usdRow = rows.find((row) => row.assetId === USD_ACCOUNT_ID)
  // a USD-designated Arkade asset with a market is the account's Arkade rail
  const arkadeUsdAsset = usdc.available ? swapAssets.find((asset) => asset.currency === Currencies.USD) : undefined
  // only the rails that can actually be swapped here count toward the shown
  // fiat value, so balance and fiatText agree when an Arkade dollar has no market
  const usdSwappableFiat =
    usdRow?.hasFiatPrice && usdRow.sources
      ? usdRow.sources
          .filter((source) => source.rail === 'arbitrum' || source.assetId === arkadeUsdAsset?.assetId)
          .reduce((sum, source) => sum + source.fiatAmount, 0)
      : usdRow?.fiatAmount
  const usdAsset = useMemo<SwapAsset | undefined>(
    () =>
      usdc.available
        ? {
            assetId: USD_ACCOUNT_ID,
            name: Currencies.USD,
            ticker: Currencies.USD,
            currency: Currencies.USD,
            // entered and shown in cents like any USD account; every dollar the
            // account holds, on whichever rail
            decimals: 2,
            balance:
              normalizeAssetMinorUnits(usdc.balance ?? BigInt(0), USDC_DECIMALS, 2) +
              (arkadeUsdAsset
                ? normalizeAssetMinorUnits(assetBalanceAtomic(arkadeUsdAsset), arkadeUsdAsset.decimals, 2)
                : BigInt(0)),
            fiatText:
              usdRow?.hasFiatPrice && usdSwappableFiat !== undefined
                ? prettyFiatAmount(usdSwappableFiat, config.currency, { bitcoinUnit: config.unit })
                : undefined,
            usdPrice: 1,
            verified: true,
          }
        : undefined,
    [
      usdc.available,
      usdc.balance,
      arkadeUsdAsset,
      usdRow?.hasFiatPrice,
      usdSwappableFiat,
      config.currency,
      config.unit,
    ],
  )
  // the USD account's own USDC alone: what the Satora rail can spend
  const usdArbitrumAsset: SwapAsset | undefined = usdAsset
    ? { ...usdAsset, balance: normalizeAssetMinorUnits(usdc.balance ?? BigInt(0), USDC_DECIMALS, 2) }
    : undefined
  const routeFor = (fromId: string, toId: string, giveUsd?: number) =>
    resolveSwapRoute({
      fromId,
      toId,
      btcId: BTC_ASSET_ID,
      usdId: USD_ACCOUNT_ID,
      arkadeUsdId: arkadeUsdAsset?.assetId,
      hasMarket: (a, b) => Boolean(findMarket(markets, a, b)?.market),
      giveUsd,
      arkadeUsdBalance: arkadeUsdAsset
        ? Number(atomicToUnits(assetBalanceAtomic(arkadeUsdAsset), arkadeUsdAsset.decimals))
        : 0,
    })
  const routeForRef = useRef(routeFor)
  routeForRef.current = routeFor
  // an Arkade dollar asked for by its own screen opens as the USD account
  const requestedFromAssetId =
    usdAsset && arkadeUsdAsset && swapFromAssetId === arkadeUsdAsset.assetId ? USD_ACCOUNT_ID : swapFromAssetId
  const allAssets = useMemo(
    () => (usdAsset ? [...swapAssets.filter((asset) => asset.currency !== Currencies.USD), usdAsset] : swapAssets),
    [swapAssets, usdAsset],
  )
  const initialFromAssetId = resolveInitialFromAssetId(allAssets, requestedFromAssetId)
  const openedWithPreselectedAsset = useRef(Boolean(swapFromAssetId))
  const [step, setStep] = useState<SwapStep>(swapFromAssetId && initialFromAssetId ? 'compose' : 'select-from')
  const [search, setSearch] = useState('')
  const [amount, setAmount] = useState('0')
  const [selectedAmountMode, setSelectedAmountMode] = useState<AmountMode>('fiat')
  // Any path that changes the effective give amount must clear this pair.
  const [preservedAmountPair, setPreservedAmountPair] = useState<{
    assetId: string
    assetAmount: string
    currencyAmount: string
    entryMode: AmountMode
  }>()
  const [fromAssetId, setFromAssetId] = useState(initialFromAssetId ?? allAssets[0]?.assetId ?? 'btc')
  const [toAssetId, setToAssetId] = useState<string | undefined>()
  const [drawer, setDrawer] = useState<DrawerState>(null)
  const [swapTurn, setSwapTurn] = useState(0)
  const [confirming, setConfirming] = useState(false)
  const [confirmError, setConfirmError] = useState('')
  const [successQuote, setSuccessQuote] = useState<SwapQuote>()

  const fromAsset =
    allAssets.find((asset) => asset.assetId === fromAssetId) ??
    firstPositiveBalanceAsset(allAssets) ??
    allAssets[0] ??
    emptySwapAsset
  const toAsset = toAssetId
    ? allAssets.find((asset) => asset.assetId === toAssetId && asset.assetId !== fromAsset.assetId)
    : undefined
  const unitOfAccountUsd = toFiatAmount(fromFiatAmount(1, config.currency), Currencies.USD)
  const currencyConversionUseful = hasDistinctCurrencyConversion(fromAsset, config.currency, unitOfAccountUsd)
  const amountMode = currencyConversionUseful ? selectedAmountMode : 'asset'

  useEffect(() => {
    if (currencyConversionUseful || selectedAmountMode !== 'fiat') return
    setPreservedAmountPair(undefined)
    setAmount('0')
    setSelectedAmountMode('asset')
  }, [currencyConversionUseful, selectedAmountMode])

  const preservedAmounts = preservedAmountPair?.assetId === fromAsset.assetId ? preservedAmountPair : undefined
  const assetAmount =
    preservedAmounts?.assetAmount ?? amountInAssetUnits(amount, amountMode, fromAsset, unitOfAccountUsd)

  // the rail is a property of the pair (and, selling USD, of the amount): see
  // resolveSwapRoute. `quoteFromAsset`/`quoteToAsset` are the concrete assets
  // the rail trades; `fromAsset`/`toAsset` stay what the person sees.
  const route = toAsset
    ? routeFor(fromAsset.assetId, toAsset.assetId, fromAsset.assetId === USD_ACCOUNT_ID ? Number(assetAmount) : 0)
    : undefined
  const satoraDirection = route?.rail === 'satora' ? route.direction : undefined
  const rail: SwapRail = satoraDirection ? 'satora' : 'arkade'
  const findAsset = (assetId: string) => swapAssets.find((asset) => asset.assetId === assetId)
  const quoteFromAsset =
    route?.rail === 'arkade'
      ? (findAsset(route.fromId) ?? fromAsset)
      : fromAsset.assetId === USD_ACCOUNT_ID && usdArbitrumAsset
        ? usdArbitrumAsset
        : fromAsset
  const quoteToAsset = route?.rail === 'arkade' ? (findAsset(route.toId) ?? toAsset) : toAsset
  const pair = route?.rail === 'arkade' ? findMarket(markets, route.fromId, route.toId) : undefined
  // per-mount cache: a burst of keystroke-debounced quotes reuses one feed
  // value instead of getting rate-limited into "Quote unavailable"
  const feedFetch = useMemo(() => makeCachedFeedFetch(), [])
  const { plan, setGiveAmount, solvable, status } = useOfferQuote(pair?.market ?? null, {
    give: pair?.give,
    fetchImpl: feedFetch,
    ...QUOTE_OPTIONS,
  })
  const satora = useSatoraQuote(satoraDirection)
  const setSatoraGiveAmount = satora.setGiveAmount

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const give = Number(assetAmount) > 0 ? amountForQuote(assetAmount, fromAsset) : ''
      setGiveAmount(give)
      setSatoraGiveAmount(give)
    }, 600)
    return () => window.clearTimeout(timer)
  }, [assetAmount, fromAsset, setGiveAmount, setSatoraGiveAmount])

  const planMatchesAssetAmount = Boolean(
    plan && new Decimal(plan.deposit.display).eq(amountForQuote(assetAmount, fromAsset) || '0'),
  )
  const currentPlan = !satoraDirection && status === 'success' && planMatchesAssetAmount ? plan : null
  const satoraQuote =
    satoraDirection &&
    satora.status === 'success' &&
    satora.direction === satoraDirection &&
    satora.quote &&
    satoraSourceUnits(satoraDirection, satora.give) ===
      satoraSourceUnits(satoraDirection, amountForQuote(assetAmount, fromAsset) || '0')
      ? satora.quote
      : undefined
  // what the composer reads, whichever rail priced it
  const routeQuote = useMemo<RouteQuote | null>(
    () =>
      satoraDirection
        ? satoraQuote
          ? routeQuoteFromSatora(satoraDirection, satoraQuote)
          : null
        : currentPlan
          ? routeQuoteFromPlan(currentPlan)
          : null,
    [currentPlan, satoraDirection, satoraQuote],
  )
  const quoteStatus = satoraDirection ? satora.status : status
  const quoteStale = Boolean(toAsset && Number(assetAmount) > 0 && !routeQuote)
  const planError = currentPlan
    ? validatePlan(currentPlan, assetBalanceAtomic(quoteFromAsset), operatorInfo.dust)
    : undefined
  const amountAtomic = unitsToAtomic(assetAmount, quoteFromAsset.decimals)
  const exceedsBalance = amountAtomic > assetBalanceAtomic(quoteFromAsset)
  // a partial asset deposit leaves asset change, and that change needs a second
  // dust carrier; without one the SDK fails with a bare "Insufficient funds"
  const lacksChangeCarrier =
    rail === 'arkade' &&
    quoteFromAsset.assetId !== BTC_ASSET_ID &&
    amountAtomic < assetBalanceAtomic(quoteFromAsset) &&
    availableBalance < 2 * Number(operatorInfo.dust)
  const validationMessage = satoraDirection
    ? satoraValidationMessage({
        amount,
        exceedsBalance,
        status: satora.status,
        limit: satoraQuote && routeQuote ? satoraLimitMessage(satoraDirection, satoraQuote, routeQuote, fromAsset) : '',
      })
    : swapValidationMessage({
        amount,
        exceedsBalance,
        lacksChangeCarrier,
        fromAsset,
        pairAvailable: toAsset ? Boolean(pair?.market) : undefined,
        plan: currentPlan,
        planError,
        solvable: solvable ?? undefined,
        status,
      })
  const quote = useMemo(
    () =>
      buildQuoteFromRoute(routeQuote, assetAmount, fromAsset, toAsset, unitOfAccountUsd, config.currency, config.unit),
    [assetAmount, config.currency, config.unit, routeQuote, fromAsset, toAsset, unitOfAccountUsd],
  )
  const currentCurrencyValue = quote.fromCurrencyValue > 0 ? quote.fromCurrencyValue : undefined
  const alternateCurrencyAmount =
    Number(assetAmount) === 0
      ? '0'
      : currentCurrencyValue !== undefined
        ? prettyNumber(currentCurrencyValue, fiatDecimals(), false, fiatDecimals())
        : undefined
  const hasPositiveAmount = Number(amount) > 0
  const validationState: SwapValidationState =
    validationMessage && validationMessage !== 'Insufficient balance'
      ? 'quote-unavailable'
      : validationMessage === 'Insufficient balance'
        ? 'insufficient-balance'
        : 'idle'
  const balanceValidation = isBalanceLimitValidation(validationMessage) ? validationMessage : ''

  const quoteLoading = quoteStatus === 'loading' || (quoteStale && hasPositiveAmount)
  const priceDeviationPct = Math.round(quote.priceDeviation * 1000) / 10
  const priceDeviationBlocked = Boolean(toAsset && routeQuote && quote.priceDeviation >= SWAP_PRICE_BLOCK_THRESHOLD)
  const priceDeviationWarn = Boolean(
    toAsset && routeQuote && !priceDeviationBlocked && quote.priceDeviation >= SWAP_PRICE_WARNING_THRESHOLD,
  )
  const priceBlockedMessage = priceDeviationBlocked
    ? t('swap.priceDeviationBlocked', { percent: priceDeviationPct })
    : ''
  const effectiveValidationMessage = validationMessage || priceBlockedMessage
  const canContinue = Boolean(toAsset && routeQuote && !planError && !effectiveValidationMessage)
  const [priceImpactAck, setPriceImpactAck] = useState(false)
  const canConfirmSwap = canContinue && (!priceDeviationWarn || priceImpactAck)

  useEffect(() => {
    setPriceImpactAck(false)
  }, [drawer, fromAssetId, toAssetId, assetAmount, routeQuote])

  const stageTransition = prefersReduced ? { duration: 0 } : { duration: 0.28, ease: EASE_IN_OUT_QUINT_TUPLE }

  // Holds the firm quote negotiated during Review so retrying Confirm reuses
  // the same quote.id (letting the SDK reconcile instead of funding twice).
  const firmQuoteRef = useRef<{ key: string; quote: Quote } | null>(null)
  const firmQuoteKey =
    rail === 'arkade' && plan && quoteToAsset
      ? `${quoteFromAsset.assetId}:${quoteToAsset.assetId}:${plan.deposit.atomic.toString()}`
      : ''

  useEffect(() => {
    if (drawer !== 'review' || !firmQuoteKey) {
      firmQuoteRef.current = null
      return
    }
    if (firmQuoteRef.current && firmQuoteRef.current.key !== firmQuoteKey) {
      firmQuoteRef.current = null
    }
  }, [drawer, firmQuoteKey])

  useEffect(() => {
    if (allAssets.length === 0) return
    const currentAssetStillAvailable = allAssets.some((asset) => asset.assetId === fromAssetId)
    if (currentAssetStillAvailable) return
    setFromAssetId(resolveInitialFromAssetId(allAssets, requestedFromAssetId) ?? allAssets[0]?.assetId ?? 'btc')
  }, [allAssets, fromAssetId, requestedFromAssetId])

  const focusFromAsset = useCallback((assetId: string) => {
    setFromAssetId(assetId)
    setToAssetId((current) =>
      current && current !== assetId && routeForRef.current(assetId, current) ? current : undefined,
    )
    setSearch('')
    setStep('compose')
  }, [])

  useEffect(() => {
    if (!swapFromAssetId || allAssets.length === 0) return
    if (!swapAvailable && !usdAsset) {
      setSwapFromAssetId(undefined)
      setStep('select-from')
      return
    }

    const nextFromAssetId = resolveInitialFromAssetId(allAssets, requestedFromAssetId) ?? allAssets[0]?.assetId ?? 'btc'

    focusFromAsset(nextFromAssetId)
    setSwapFromAssetId(undefined)
  }, [allAssets, focusFromAsset, requestedFromAssetId, setSwapFromAssetId, swapAvailable, swapFromAssetId, usdAsset])

  const swapCommitted = confirming || Boolean(successQuote)

  useEffect(() => {
    if (swapCommitted || validationState === 'idle') return
    hapticSubtle()
  }, [swapCommitted, validationState])

  useEffect(() => {
    if (swapCommitted || balanceValidation || !validationMessage) {
      toast.dismiss('swap-validation')
      return
    }
    toast.error(swapValidationText(validationMessage, t), { id: 'swap-validation' })
  }, [amount, balanceValidation, swapCommitted, validationMessage, t])

  useEffect(
    () => () => {
      toast.dismiss('swap-validation')
    },
    [],
  )

  const openDrawer = (nextDrawer: DrawerState) => {
    hapticLight()
    if (nextDrawer === 'review') setConfirmError('')
    setDrawer(nextDrawer)
  }

  const selectFromAsset = (asset: SwapAsset) => {
    hapticLight()
    setPreservedAmountPair(undefined)
    focusFromAsset(asset.assetId)
  }

  const selectToAsset = (_target: AssetTarget, asset: SwapAsset) => {
    hapticLight()
    setConfirmError('')
    setToAssetId(asset.assetId)
    if (asset.assetId === fromAsset.assetId) setFromAssetId(toAsset?.assetId ?? fromAsset.assetId)
    setDrawer(null)
  }

  const swapSides = () => {
    if (!toAsset) return
    hapticLight()
    setPreservedAmountPair(undefined)
    setAmount('0')
    setGiveAmount('')
    // or the flipped pair prices the old amount in the other direction
    setSatoraGiveAmount('')
    setSwapTurn((current) => current + 1)
    setFromAssetId(toAsset.assetId)
    setToAssetId(fromAsset.assetId)
  }

  const pressKey = (key: string) => {
    setConfirmError('')
    const maxDecimals = amountMode === 'fiat' ? fiatDecimals() : fromAsset.decimals
    const canApplyKey = (current: string) => {
      if (key === 'Back') return current !== '0'
      const base = current === '0' && key !== '.' ? '' : current
      if (key === '.') return maxDecimals > 0 && !base.includes('.')
      const decimalIndex = base.indexOf('.')
      return decimalIndex < 0 || base.length - decimalIndex - 1 < maxDecimals
    }

    if (!canApplyKey(amount)) return
    hapticTap()
    setPreservedAmountPair(undefined)

    if (key === 'Back') {
      setAmount((current) => current.slice(0, -1) || '0')
      return
    }
    setAmount((current) => {
      const base = current === '0' && key !== '.' ? '' : current
      if (key === '.') return maxDecimals > 0 && !base.includes('.') ? `${base}.` : current
      const decimalIndex = base.indexOf('.')
      if (decimalIndex >= 0 && base.length - decimalIndex - 1 >= maxDecimals) return current
      return `${base}${key}`.slice(0, 10)
    })
  }

  const toggleAmountMode = () => {
    const nextAmount =
      amountMode === 'fiat'
        ? (preservedAmounts?.assetAmount ?? amountInAssetUnits(amount, amountMode, fromAsset, unitOfAccountUsd))
        : (preservedAmounts?.currencyAmount ?? alternateCurrencyAmount)
    if (nextAmount === undefined) return
    hapticLight()
    setPreservedAmountPair({
      assetId: fromAsset.assetId,
      assetAmount: amountMode === 'asset' ? amount : nextAmount,
      currencyAmount: amountMode === 'fiat' ? amount : nextAmount,
      entryMode: preservedAmounts?.entryMode ?? amountMode,
    })
    setAmount(nextAmount)
    setSelectedAmountMode((current) => (current === 'asset' ? 'fiat' : 'asset'))
  }

  const useMaxBalance = () => {
    // A swap draws on one rail, so USD's max is the largest balance among the
    // rails that can actually reach the chosen asset: the USDC only swaps to
    // Bitcoin, the Arkade dollars only where they have a market. Arkade
    // dollars are entered at their own precision, so no dust is left behind
    // as change.
    const maxSource =
      fromAsset.assetId === USD_ACCOUNT_ID
        ? [
            usdArbitrumAsset && (!toAsset || toAsset.assetId === BTC_ASSET_ID) ? usdArbitrumAsset : undefined,
            arkadeUsdAsset && (!toAsset || findMarket(markets, arkadeUsdAsset.assetId, toAsset.assetId)?.market)
              ? arkadeUsdAsset
              : undefined,
          ].reduce<SwapAsset | undefined>(
            (best, asset) =>
              asset &&
              (!best ||
                normalizeAssetMinorUnits(assetBalanceAtomic(asset), asset.decimals, USDC_DECIMALS) >
                  normalizeAssetMinorUnits(assetBalanceAtomic(best), best.decimals, USDC_DECIMALS))
                ? asset
                : best,
            undefined,
          )
        : fromAsset
    const rawBalance = maxSource ? assetBalanceAtomic(maxSource) : BigInt(0)
    if (!maxSource || rawBalance <= BigInt(0)) return
    hapticLight()
    setConfirmError('')
    setPreservedAmountPair(undefined)
    // enter the exact balance in the asset's own units — sidestep the fiat
    // round-trip so "max" funds the whole balance to the last atomic unit
    setSelectedAmountMode('asset')
    setAmount(atomicToUnits(rawBalance, maxSource.decimals))
  }

  const handleBack = () => {
    if (step === 'compose' && !openedWithPreselectedAsset.current) {
      setStep('select-from')
      return
    }
    goBack()
  }

  const handleSuccessDone = useCallback(() => {
    setSuccessQuote(undefined)
    navigate(Pages.Wallet)
  }, [navigate])

  useEffect(() => {
    if (!successQuote) return
    const timer = window.setTimeout(handleSuccessDone, 3000)
    return () => window.clearTimeout(timer)
  }, [handleSuccessDone, successQuote])

  const confirmSwap = async () => {
    if (!toAsset || confirming || !canContinue) return
    if (priceDeviationBlocked || (priceDeviationWarn && !priceImpactAck)) return
    if (rail === 'arkade' && (!plan || !pair?.market)) return
    if (rail === 'satora' && (!satoraDirection || !satoraQuote || !usdc.session || !svcWallet)) return

    setConfirmError('')
    setConfirming(true)
    try {
      if (satoraDirection && satoraQuote && usdc.session && svcWallet) {
        await executeSatoraSwap({
          session: usdc.session,
          arkServerUrl: operatorInfo.url,
          arkServerPubkey: operatorInfo.signerPubkey,
          network: operatorInfo.network,
          wallet: svcWallet,
          direction: satoraDirection,
          quote: satoraQuote,
          recordSwap: usdc.recordSwap,
        })
        if (satoraDirection === 'toUsdc') reloadWallet().catch(consoleError)
        else usdc.refresh()
      } else if (plan && pair?.market) {
        // The market the plan was quoted against, not one re-looked-up at confirm
        // time: `accept` funds the plan the user just read, and a second lookup
        // could name a different card.
        // the receipt stores atomic amounts, so it carries the decimals of the
        // assets the market actually traded, not the USD account's display
        const snapshotQuote = { ...quote, fromAsset: quoteFromAsset, toAsset: quoteToAsset }
        const snapshot = buildQuoteSnapshot(plan, snapshotQuote, config.currency)
        if (quoteExchange && acceptSwapQuote) {
          const nowSec = Math.floor(Date.now() / 1000)
          const cached = firmQuoteRef.current
          const firm =
            cached && cached.key === firmQuoteKey && cached.quote.expiresAt > nowSec
              ? cached.quote
              : await quoteExchange(plan)
          if (firm.take.amount < plan.receive.atomic) {
            firmQuoteRef.current = null
            throw new Error('The rate moved while you were confirming — go back and try again')
          }
          firmQuoteRef.current = { key: firmQuoteKey, quote: firm }
          await acceptSwapQuote(firm, snapshot)
          firmQuoteRef.current = null
        } else {
          await exchange(pair.market, plan, snapshot)
        }
      }
      setDrawer(null)
      setSuccessQuote(quote)
      hapticLight()
    } catch (error) {
      if (error instanceof SatoraFundingUncertain) {
        // The funding call failed where this wallet cannot tell whether it
        // landed. The swap is on record and will be finished or refunded, so
        // Confirm must not be offered again: a second tap would fund twice.
        consoleError(error.cause, 'Satora swap funding did not confirm')
        setDrawer(null)
        toast.error(t('usdc.swapUncertain'), { duration: 8000 })
        navigate(Pages.Usdc)
      } else if (error instanceof SatoraQuoteMoved) {
        // nothing was sent: price it again and let the person review that
        satora.refresh()
        setConfirmError(t('usdc.quoteMoved'))
      } else if (isSwapFundingTimeout(error)) {
        // The funding call timed out or the driver tab closed mid-accept, so
        // this wallet cannot tell whether the covenant was funded. Close the
        // drawer instead of re-arming Confirm: a second tap could fund twice.
        firmQuoteRef.current = null
        consoleError(error, 'Arkade swap funding did not confirm')
        setDrawer(null)
        toast.error(t('swap.swapUncertain'), { duration: 8000 })
        navigate(Pages.Wallet)
      } else if (error instanceof QuoteUnavailable) {
        firmQuoteRef.current = null
        setConfirmError(extractError(error))
      } else {
        setConfirmError(extractError(error))
      }
    } finally {
      setConfirming(false)
    }
  }

  const receiveAssets = allAssets.filter((asset) => Boolean(routeFor(fromAsset.assetId, asset.assetId)))

  return (
    <>
      <Header text={t('swap.title')} back={handleBack} />
      <Content className='asset-swap-content'>
        <Padded>
          <div className='asset-swap-lab'>
            <AnimatePresence mode='wait' initial={false}>
              {step === 'select-from' ? (
                <motion.section
                  key='select-from'
                  className='swap-flow-stage'
                  initial={prefersReduced ? false : { opacity: 0, x: -16 }}
                  animate={{ opacity: 1, x: 0 }}
                  exit={prefersReduced ? undefined : { opacity: 0, x: -16 }}
                  transition={stageTransition}
                >
                  {swapAvailable || usdAsset ? (
                    <SwapAssetList
                      title={t('swap.chooseAssetToSwap')}
                      search={search}
                      assets={allAssets}
                      onSearch={setSearch}
                      onSelect={selectFromAsset}
                    />
                  ) : (
                    <SwapUnavailableState />
                  )}
                </motion.section>
              ) : (
                <motion.section
                  key='compose'
                  className='swap-flow-stage swap-flow-stage--compose'
                  initial={prefersReduced ? false : { opacity: 0, x: 18 }}
                  animate={{ opacity: 1, x: 0 }}
                  exit={prefersReduced ? undefined : { opacity: 0, x: 18 }}
                  transition={stageTransition}
                >
                  <SwapComposer
                    amount={amount}
                    assetAmount={assetAmount}
                    amountMode={amountMode}
                    currency={config.currency}
                    bitcoinUnit={config.unit}
                    alternateCurrencyAmount={preservedAmounts?.currencyAmount ?? alternateCurrencyAmount}
                    currencyConversionUseful={currencyConversionUseful}
                    quote={quote}
                    fromAsset={fromAsset}
                    toAsset={toAsset}
                    onAmountFocus={() => {}}
                    onModeToggle={toggleAmountMode}
                    onOpenReceiveDrawer={() => openDrawer('to')}
                    onSwapSides={swapSides}
                    onUseMaxBalance={useMaxBalance}
                    validationState={validationState}
                    balanceValidation={balanceValidation}
                    quoteLoading={quoteLoading}
                    swapTurn={swapTurn}
                  />
                  <Keypad
                    amount={amount}
                    allowDecimal={(amountMode === 'fiat' ? fiatDecimals() : fromAsset.decimals) > 0}
                    onPress={pressKey}
                  />
                  {Boolean(priceBlockedMessage) ? (
                    <div role='alert' data-testid='swap-price-blocked'>
                      <ErrorMessage error text={priceBlockedMessage} />
                    </div>
                  ) : null}
                  <Button label={t('common.continue')} disabled={!canContinue} onClick={() => openDrawer('review')} />
                </motion.section>
              )}
            </AnimatePresence>
          </div>
        </Padded>
      </Content>

      <AssetPickerDrawer
        open={drawer === 'to'}
        target='to'
        assets={receiveAssets}
        selectedId={toAsset?.assetId}
        onOpenChange={(open) => {
          if (!open) setDrawer(null)
        }}
        onSelect={selectToAsset}
      />

      <ReviewDrawer
        open={drawer === 'review'}
        quote={quote}
        canConfirm={canConfirmSwap}
        confirming={confirming}
        error={confirmError || priceBlockedMessage}
        quoteLoading={quoteLoading}
        priceDeviationPct={priceDeviationWarn ? priceDeviationPct : 0}
        priceImpactAck={priceImpactAck}
        onPriceImpactAckChange={setPriceImpactAck}
        onOpenChange={(open) => {
          // keep the drawer up while the swap is being created so a late
          // failure still has a surface to report on
          if (!open && !confirming) setDrawer(null)
        }}
        onConfirm={confirmSwap}
      />
      <SwapSuccessOverlay quote={successQuote} onDone={handleSuccessDone} />
    </>
  )
}

function SwapUnavailableState() {
  const { t } = useTranslation()
  return (
    <div className='swap-unavailable-state'>
      <span className='swap-unavailable-state__icon'>
        <SwapIcon />
      </span>
      <div>
        <p>{t('swap.swapsUnavailable')}</p>
        <span>{t('swap.swapsUnavailableText')}</span>
      </div>
    </div>
  )
}

function SwapAssetList({
  title,
  search,
  assets,
  selectedId,
  onSearch,
  onSelect,
}: {
  title: string
  search: string
  assets: SwapAsset[]
  selectedId?: string
  onSearch: (value: string) => void
  onSelect: (asset: SwapAsset) => void
}) {
  const prefersReduced = useReducedMotion()
  const { t } = useTranslation()
  const [showUnverified, setShowUnverified] = useState(false)
  const listId = useId()
  const verified = assets.filter((asset) => asset.verified)
  const filteredAssets = filterAssets(showUnverified ? assets : verified, search)

  return (
    <div className='swap-asset-list-panel'>
      <div className='swap-step-heading'>
        <p>{title}</p>
        <span>{t('swap.selectAssetToTradeFrom')}</span>
      </div>
      <label className='swap-search-field'>
        <span>{t('swap.searchAssets')}</span>
        <input
          type='search'
          value={search}
          placeholder={t('swap.searchAssets')}
          autoComplete='off'
          spellCheck={false}
          onChange={(event) => onSearch(event.target.value)}
        />
      </label>
      {verified.length < assets.length ? (
        <UnverifiedAssetsToggle expanded={showUnverified} controls={listId} onToggle={setShowUnverified} />
      ) : null}
      <div id={listId} className='swap-token-list swap-token-list--page'>
        {filteredAssets.length === 0 ? (
          <div className='swap-empty-state'>{t('swap.noAssetsMatch')}</div>
        ) : (
          filteredAssets.map((asset, index) => (
            <motion.div
              key={asset.assetId}
              initial={prefersReduced ? false : { opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              transition={
                prefersReduced ? { duration: 0 } : { duration: 0.22, delay: index * 0.035, ease: EASE_OUT_QUINT_TUPLE }
              }
            >
              <SwapAssetRow asset={asset} active={selectedId === asset.assetId} onClick={() => onSelect(asset)} />
            </motion.div>
          ))
        )}
      </div>
    </div>
  )
}

function SwapComposer({
  amount,
  assetAmount,
  amountMode,
  currency,
  bitcoinUnit,
  alternateCurrencyAmount,
  currencyConversionUseful,
  quote,
  fromAsset,
  toAsset,
  onAmountFocus,
  onModeToggle,
  onOpenReceiveDrawer,
  onSwapSides,
  onUseMaxBalance,
  validationState,
  balanceValidation,
  quoteLoading,
  swapTurn,
}: {
  amount: string
  assetAmount: string
  amountMode: AmountMode
  currency: Currencies
  bitcoinUnit: Unit
  alternateCurrencyAmount?: string
  currencyConversionUseful: boolean
  quote: SwapQuote
  fromAsset: SwapAsset
  toAsset?: SwapAsset
  onAmountFocus: () => void
  onModeToggle: () => void
  onOpenReceiveDrawer: () => void
  onSwapSides: () => void
  onUseMaxBalance: () => void
  validationState: SwapValidationState
  balanceValidation: string
  quoteLoading: boolean
  swapTurn: number
}) {
  const prefersReduced = useReducedMotion()
  const { t } = useTranslation()
  const currencyAmountLabel =
    amountMode === 'fiat' || alternateCurrencyAmount !== undefined
      ? formatCurrencyInputAmount(
          amountMode === 'fiat' ? amount : alternateCurrencyAmount || '0',
          currency,
          bitcoinUnit,
        )
      : quote.fromCurrency
  const assetAmountLabel = `${groupTypedDigits(assetAmount)} ${fromAsset.ticker}`
  const secondaryAmountLabel = amountMode === 'fiat' ? assetAmountLabel : currencyAmountLabel
  const primaryAmountLabel = amountMode === 'fiat' ? currencyAmountLabel : assetAmountLabel
  const secondaryAmountMode = amountMode === 'fiat' ? 'asset' : 'fiat'
  const nextAmountModeLabel = amountMode === 'fiat' ? t('swap.assetAmount') : t('swap.currencyAmount', { currency })
  const amountValueTransition = prefersReduced ? { duration: 0 } : { duration: 0.22, ease: EASE_IN_OUT_QUINT_TUPLE }
  const amountLayoutId = useId()
  const secondaryMotion = {
    initial: prefersReduced ? false : { opacity: 0, y: 4, scale: 0.97 },
    animate: { opacity: 1, y: 0, scale: 1 },
    exit: prefersReduced ? undefined : { opacity: 0, y: -4, scale: 0.97 },
    transition: { duration: prefersReduced ? 0 : 0.16, ease: EASE_OUT_QUINT_TUPLE },
  }

  return (
    <div className='swap-composer'>
      <section className='swap-figure' aria-label={fromAsset.name}>
        <LayoutGroup id={amountLayoutId}>
          <button
            type='button'
            className={
              validationState === 'idle' ? 'swap-amount-display' : 'swap-amount-display swap-amount-display--invalid'
            }
            onClick={onAmountFocus}
            aria-label={`Swap amount, ${primaryAmountLabel}`}
          >
            <motion.span
              className='swap-amount-value-shake'
              data-testid='swap-amount-value-shake'
              animate={prefersReduced || validationState === 'idle' ? undefined : { x: [0, -7, 6, -4, 2, 0] }}
              transition={
                prefersReduced || validationState === 'idle'
                  ? undefined
                  : { duration: 0.32, ease: EASE_OUT_QUINT_TUPLE }
              }
            >
              <motion.span
                key={amountMode}
                layoutId={`swap-amount-${amountMode}`}
                className='swap-amount-value-row'
                transition={{ layout: amountValueTransition }}
              >
                <AnimatedAmountValue
                  value={primaryAmountLabel}
                  reducedMotion={prefersReduced}
                  className={
                    validationState === 'idle'
                      ? 'swap-amount-value--primary'
                      : 'swap-amount-value--primary swap-amount-value--invalid'
                  }
                />
              </motion.span>
            </motion.span>
          </button>
          {currencyConversionUseful ? (
            <button
              type='button'
              className='swap-amount-secondary'
              onClick={onModeToggle}
              aria-label={t('swap.showFirst', { mode: nextAmountModeLabel })}
            >
              <motion.span
                className='swap-amount-secondary__icon'
                layout='position'
                transition={{ layout: amountValueTransition }}
                aria-hidden='true'
              >
                <Glyph name='arrowUpDown' size={15} strokeWidth={2.25} />
              </motion.span>
              <motion.span
                key={secondaryAmountMode}
                layoutId={`swap-amount-${secondaryAmountMode}`}
                className='swap-amount-secondary__label swap-amount-value--secondary'
                transition={{ layout: amountValueTransition }}
                aria-hidden='true'
              >
                {secondaryAmountLabel}
              </motion.span>
            </button>
          ) : null}
        </LayoutGroup>
        <div className='swap-figure__note' aria-live='polite'>
          <AnimatePresence initial={false}>
            {balanceValidation ? (
              <motion.p key={balanceValidation} className='amount-screen__warning' {...secondaryMotion}>
                <Glyph name='info' size={16} strokeWidth={2} />
                {swapValidationText(balanceValidation, t)}
              </motion.p>
            ) : null}
          </AnimatePresence>
        </div>
      </section>

      <div className='swap-pair'>
        <div className='swap-pair__row swap-pair__row--from'>
          <TokenAvatar asset={fromAsset} size={40} />
          <div className='swap-pair__copy'>
            <span className='inline-flex items-center'>
              {fromAsset.name}
              {!fromAsset.verified ? <UnverifiedBadge /> : null}
            </span>
            <small>{formatAssetBalance(fromAsset)}</small>
          </div>
          <button
            type='button'
            className='swap-pair__max'
            onClick={onUseMaxBalance}
            aria-label={t('swap.useMaximum', { balance: formatAssetBalance(fromAsset) })}
          >
            {t('swap.max')}
          </button>
        </div>

        <motion.button
          type='button'
          className='swap-flip-button'
          aria-label={t('swap.switchSwapDirection')}
          animate={{ rotate: swapTurn * 180 }}
          transition={prefersReduced ? { duration: 0 } : { duration: 0.22, ease: EASE_IN_OUT_QUINT_TUPLE }}
          disabled={!toAsset}
          onClick={onSwapSides}
        >
          <Glyph name='arrowDown' size={18} strokeWidth={2} />
        </motion.button>

        <button type='button' className='swap-pair__row swap-receive-card' onClick={onOpenReceiveDrawer}>
          {toAsset ? (
            <>
              <TokenAvatar asset={toAsset} size={40} />
              <div className='swap-pair__copy'>
                <span className='inline-flex items-center'>
                  {t('swap.receive')} {toAsset.ticker}
                  {!toAsset.verified ? <UnverifiedBadge /> : null}
                </span>
                <small>
                  {quoteLoading ? <SwapSkeletonText width='5.75rem' /> : `${quote.toAmount} ${toAsset.ticker}`}
                </small>
              </div>
              {/* the value only adds something when it is in another currency than the estimate */}
              {quote.toCurrency && toAsset.currency !== currency ? (
                <strong>{quoteLoading ? <SwapSkeletonText width='3.75rem' /> : quote.toCurrency}</strong>
              ) : null}
              <Glyph name='chevronDown' size={18} strokeWidth={2} className='swap-pair__chevron' />
            </>
          ) : (
            <>
              <span className='swap-receive-card__empty' aria-hidden='true'>
                <Glyph name='plus' size={18} strokeWidth={2} />
              </span>
              <div className='swap-pair__copy'>
                <span>{t('swap.receive')}</span>
                <small>{t('swap.chooseAsset')}</small>
              </div>
              <Glyph name='chevronDown' size={18} strokeWidth={2} className='swap-pair__chevron' />
            </>
          )}
        </button>
      </div>
    </div>
  )
}

function SwapSkeletonText({ width }: { width: string }) {
  return <span className='swap-skeleton-text' style={{ width }} aria-hidden='true' />
}

function AnimatedAmountValue({
  value,
  reducedMotion,
  className,
}: {
  value: string
  reducedMotion: boolean
  className: string
}) {
  const previousValueRef = useRef(value)
  const characters = Array.from(value)
  const previousCharacters = Array.from(previousValueRef.current)
  const previousCharacterBySlot = new Map(
    previousCharacters.map((character, index) => [
      amountCharacterSlotKey(character, index, previousCharacters),
      character,
    ]),
  )
  const shouldAnimate = previousValueRef.current !== value
  const isAdding = value.length > previousValueRef.current.length
  const minorStart = minorUnitsStart(value)
  const minorEnd = minorStart < 0 ? -1 : minorStart + 3

  useEffect(() => {
    previousValueRef.current = value
  }, [value])

  return (
    <span
      className={`swap-amount-value ${className}`}
      aria-label={value}
      style={{ '--swap-amount-scale': amountFontScale(value.length) } as React.CSSProperties}
    >
      <AnimatePresence mode='popLayout' initial={false}>
        {characters.map((character, characterIndex) => {
          const slotKey = amountCharacterSlotKey(character, characterIndex, characters)
          const entering = shouldAnimate && previousCharacterBySlot.get(slotKey) !== character
          return (
            <motion.span
              key={slotKey}
              layout={!reducedMotion}
              className={
                characterIndex >= minorStart && characterIndex < minorEnd
                  ? `${amountCharacterSlotClassName(character)} figure__minor`
                  : amountCharacterSlotClassName(character)
              }
              initial={reducedMotion ? false : { opacity: 0, y: isAdding ? 12 : 7 }}
              animate={reducedMotion ? undefined : { opacity: 1, y: 0 }}
              exit={reducedMotion ? undefined : { opacity: 0, y: -7 }}
              transition={
                reducedMotion
                  ? { duration: 0 }
                  : {
                      duration: isAdding ? 0.28 : 0.16,
                      ease: EASE_OUT_QUINT_TUPLE,
                      layout: { duration: 0.22, ease: EASE_OUT_QUINT_TUPLE },
                    }
              }
            >
              <AnimatePresence mode='popLayout' initial={shouldAnimate}>
                <motion.span
                  key={character}
                  className={
                    entering && !reducedMotion
                      ? 'swap-amount-character swap-amount-character--entering'
                      : 'swap-amount-character'
                  }
                  initial={reducedMotion ? false : { opacity: 0, y: isAdding ? 12 : 7 }}
                  animate={reducedMotion ? undefined : { opacity: 1, y: 0 }}
                  exit={reducedMotion ? undefined : { opacity: 0, y: -6 }}
                  transition={
                    reducedMotion ? { duration: 0 } : { duration: isAdding ? 0.28 : 0.16, ease: EASE_OUT_QUINT_TUPLE }
                  }
                  aria-hidden='true'
                >
                  {character === ' ' ? '\u00a0' : character}
                </motion.span>
              </AnimatePresence>
            </motion.span>
          )
        })}
      </AnimatePresence>
    </span>
  )
}

function amountFontScale(length: number): number {
  if (length <= 6) return 1
  if (length <= 8) return 72 / 84
  if (length <= 11) return 56 / 84
  if (length <= 15) return 42 / 84
  return 32 / 84
}

function groupTypedDigits(value: string): string {
  return value.replace(/^\d+/, (whole) => whole.replace(/\B(?=(\d{3})+(?!\d))/g, ','))
}

function minorUnitsStart(value: string): number {
  const match = /^(.*\d)([.,]\d{2})(\D*)$/.exec(value)
  return match ? match[1].length : -1
}

function amountCharacterSlotKey(character: string, characterIndex: number, source: string[]): string {
  if (/\d/.test(character)) {
    const digitPosition = source.slice(0, characterIndex).filter((candidate) => /\d/.test(candidate)).length
    return `digit-${digitPosition}`
  }

  if (character === '.') return 'decimal-point'
  if (character === ' ')
    return `space-${source.slice(0, characterIndex).filter((candidate) => candidate === ' ').length}`
  // a repeated letter in the ticker suffix (e.g. the two 's' in "sats") must
  // not collapse onto the same React key, or the animated renderer smears it
  return `symbol-${character}-${source.slice(0, characterIndex).filter((candidate) => candidate === character).length}`
}

function amountCharacterSlotClassName(character: string): string {
  if (character === ' ') return 'swap-amount-character-slot swap-amount-character-slot--space'
  if (/\d/.test(character)) return 'swap-amount-character-slot swap-amount-character-slot--digit'
  return 'swap-amount-character-slot'
}

function SwapAssetRow({ asset, active, onClick }: { asset: SwapAsset; active?: boolean; onClick: () => void }) {
  return (
    <button
      type='button'
      className={active ? 'swap-token-row swap-token-row--active' : 'swap-token-row'}
      data-testid={`swap-asset-row-${asset.ticker.toLowerCase()}`}
      onClick={onClick}
    >
      <TokenAvatar asset={asset} size={40} />
      <span className='swap-token-row__copy'>
        <span className='inline-flex items-center'>
          {asset.name}
          {!asset.verified ? <UnverifiedBadge /> : null}
        </span>
        <small>
          {!asset.verified
            ? `${formatAssetBalance(asset)} · ${prettyLongText(asset.assetId, 8)}`
            : formatAssetBalance(asset)}
        </small>
      </span>
      {asset.verified && asset.fiatText ? <strong className='swap-token-row__value'>{asset.fiatText}</strong> : null}
    </button>
  )
}

function TokenAvatar({ asset, size }: { asset: SwapAsset; size: number }) {
  const tokenLogoTicker = asset.verified ? tokenLogoTickerForAsset(asset.assetId, asset.ticker) : undefined
  if (tokenLogoTicker) {
    return (
      <span className='swap-token-avatar' style={{ width: size, height: size }}>
        <TokenLogo ticker={tokenLogoTicker} />
      </span>
    )
  }
  return (
    <AssetAvatar icon={asset.verified ? asset.icon : undefined} name={asset.name} ticker={asset.ticker} size={size} />
  )
}

function Keypad({
  amount,
  allowDecimal,
  onPress,
}: {
  amount: string
  allowDecimal: boolean
  onPress: (key: string) => void
}) {
  const prefersReduced = useReducedMotion()
  const { t } = useTranslation()

  return (
    <motion.div
      className='keypad swap-keypad'
      role='group'
      aria-label={t('swap.keypadFor', { amount: amount || '0' })}
      initial={prefersReduced ? false : { opacity: 0, y: 14 }}
      animate={{ opacity: 1, y: 0 }}
      transition={prefersReduced ? { duration: 0 } : { duration: 0.22, ease: EASE_OUT_QUINT_TUPLE }}
    >
      {keypadKeys.map((key) =>
        key === '.' && !allowDecimal ? (
          <span key={key} />
        ) : (
          <button
            key={key}
            type='button'
            onClick={() => onPress(key)}
            aria-label={key === 'Back' ? t('swap.deleteDigit') : key}
          >
            {key === 'Back' ? <Glyph name='arrowLeft' size={26} /> : key}
          </button>
        ),
      )}
    </motion.div>
  )
}

function AssetPickerDrawer({
  open,
  target,
  assets,
  selectedId,
  onOpenChange,
  onSelect,
}: {
  open: boolean
  target: AssetTarget
  assets: SwapAsset[]
  selectedId?: string
  onOpenChange: (open: boolean) => void
  onSelect: (target: AssetTarget, asset: SwapAsset) => void
}) {
  const [query, setQuery] = useState('')
  const [showUnverified, setShowUnverified] = useState(false)
  const listId = useId()
  const verified = useMemo(() => assets.filter((asset) => asset.verified), [assets])
  const filteredAssets = useMemo(
    () => filterAssets(showUnverified ? assets : verified, query),
    [assets, query, showUnverified, verified],
  )
  const { t } = useTranslation()

  return (
    <Drawer open={open} onOpenChange={onOpenChange}>
      <DrawerContent
        className='swap-drawer-content swap-review-drawer-content'
        initialFocus={(openType) => openType === 'keyboard'}
        finalFocus={(closeType) => closeType === 'keyboard'}
      >
        <DrawerHeader className='swap-picker-header'>
          <DrawerTitle>{target === 'from' ? t('swap.chooseAssetToSwap') : t('swap.chooseAssetToReceive')}</DrawerTitle>
          <DrawerDescription>{t('swap.pickAssetForSide')}</DrawerDescription>
        </DrawerHeader>
        <div className='swap-drawer-body'>
          <label className='swap-search-field'>
            <span>{t('swap.searchAssets')}</span>
            <input
              type='search'
              value={query}
              placeholder={t('swap.searchAssets')}
              autoComplete='off'
              spellCheck={false}
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
          {verified.length < assets.length ? (
            <UnverifiedAssetsToggle expanded={showUnverified} controls={listId} onToggle={setShowUnverified} />
          ) : null}
          <div id={listId} className='swap-token-list'>
            {filteredAssets.map((asset) => (
              <SwapAssetRow
                key={asset.assetId}
                asset={asset}
                active={selectedId === asset.assetId}
                onClick={() => onSelect(target, asset)}
              />
            ))}
          </div>
        </div>
      </DrawerContent>
    </Drawer>
  )
}

function UnverifiedAssetsToggle({
  expanded,
  controls,
  onToggle,
}: {
  expanded: boolean
  controls: string
  onToggle: (expanded: boolean) => void
}) {
  const { t } = useTranslation()

  return (
    <button
      type='button'
      className='min-h-6 self-start rounded-sm px-1 text-xs text-muted-foreground underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-ring'
      aria-expanded={expanded}
      aria-controls={controls}
      onClick={() => onToggle(!expanded)}
    >
      {t(expanded ? 'swap.hideUnverifiedAssets' : 'swap.showUnverifiedAssets')}
    </button>
  )
}

function ReviewDrawer({
  open,
  quote,
  canConfirm,
  confirming,
  error,
  quoteLoading,
  priceDeviationPct,
  priceImpactAck,
  onPriceImpactAckChange,
  onOpenChange,
  onConfirm,
}: {
  open: boolean
  quote: SwapQuote
  canConfirm: boolean
  confirming: boolean
  error: string
  quoteLoading: boolean
  priceDeviationPct: number
  priceImpactAck: boolean
  onPriceImpactAckChange: (checked: boolean) => void
  onOpenChange: (open: boolean) => void
  onConfirm: () => void
}) {
  const { t } = useTranslation()

  return (
    <Drawer open={open} onOpenChange={onOpenChange}>
      <DrawerContent className='swap-drawer-content'>
        <DrawerHeader className='sr-only'>
          <DrawerTitle>{t('swap.reviewSwap')}</DrawerTitle>
          <DrawerDescription>{t('swap.reviewSwapDescription')}</DrawerDescription>
        </DrawerHeader>
        <div className='swap-review-drawer-body'>
          <ReviewSummary quote={quote} loading={quoteLoading} />
          {priceDeviationPct > 0 ? (
            <div
              role='alert'
              data-testid='swap-price-impact-warning'
              className='mt-3 flex flex-col gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-foreground'
            >
              <p>{t('swap.priceDeviationWarning', { percent: priceDeviationPct })}</p>
              <label className='flex items-start gap-2 cursor-pointer'>
                <input
                  type='checkbox'
                  checked={priceImpactAck}
                  onChange={(event) => onPriceImpactAckChange(event.target.checked)}
                  data-testid='swap-price-impact-ack'
                />
                <span>{t('swap.priceDeviationAck')}</span>
              </label>
            </div>
          ) : null}
        </div>
        <div className='swap-review-action'>
          <ErrorMessage error={Boolean(error)} text={error} />
          <Button
            label={t('swap.confirmSwap')}
            disabled={!canConfirm || confirming}
            loading={confirming}
            onClick={onConfirm}
          />
          <Button label={t('common.cancel')} clear disabled={confirming} onClick={() => onOpenChange(false)} />
        </div>
      </DrawerContent>
    </Drawer>
  )
}

function SwapSuccessOverlay({ quote, onDone }: { quote?: SwapQuote; onDone: () => void }) {
  const { t } = useTranslation()
  const { config } = useContext(ConfigContext)
  const given = quote
    ? quote.giveCurrencyValue > 0
      ? prettyFiatAmount(quote.giveCurrencyValue, config.currency, { bitcoinUnit: config.unit })
      : `${quote.fromAmount} ${quote.fromAsset.ticker}`
    : undefined
  return (
    <WalletSuccessSplash
      show={Boolean(quote)}
      headline={t('swap.swapCreated')}
      text={
        quote
          ? `${swapRouteTicker(quote.fromAsset.assetId, quote.fromAsset.ticker, quote.fromAsset.verified)} ${t('swap.routeConnector')} ${swapRouteTicker(quote.toAsset?.assetId, quote.toAsset?.ticker, quote.toAsset?.verified)} · ${t('swap.waitingForFill')}`
          : undefined
      }
      backdrop={given ? <PrivateFigure value={given} /> : undefined}
      onDone={onDone}
    />
  )
}

function ReviewSummary({ quote, loading }: { quote: SwapQuote; loading: boolean }) {
  const { t } = useTranslation()
  const received = quote.toAsset ? `${quote.toAmount} ${quote.toAsset.ticker}` : t('swap.chooseAsset')
  const unverifiedAssets = [quote.fromAsset, ...(quote.toAsset ? [quote.toAsset] : [])].filter(
    (asset) => !asset.verified,
  )
  return (
    <div className='swap-review'>
      <section className='swap-review__route' aria-label={t('swap.swapRoute')}>
        <div className='swap-review-avatars'>
          <TokenAvatar asset={quote.fromAsset} size={48} />
          {quote.toAsset ? <TokenAvatar asset={quote.toAsset} size={48} /> : null}
        </div>
        <h3 className='swap-review__pair'>
          {swapRouteTicker(quote.fromAsset.assetId, quote.fromAsset.ticker, quote.fromAsset.verified)}{' '}
          {t('swap.routeConnector')}{' '}
          {swapRouteTicker(quote.toAsset?.assetId, quote.toAsset?.ticker, quote.toAsset?.verified) ?? t('swap.asset')}
        </h3>
        {unverifiedAssets.length > 0 ? (
          <div className='mt-1 flex flex-wrap items-center justify-center gap-1.5 text-xs text-muted-foreground'>
            <UnverifiedBadge />
            {unverifiedAssets.map((asset) => (
              <span key={asset.assetId} className='font-mono'>
                {prettyLongText(asset.assetId, 8)}
              </span>
            ))}
          </div>
        ) : null}
      </section>
      <section
        className='transaction-amount-summary'
        aria-label={t('swap.receive')}
        style={{ '--amount-chars': Math.max(received.length, 1) } as React.CSSProperties}
      >
        <span className='transaction-amount-summary__label'>{t('swap.receive')}</span>
        <span className='transaction-amount-summary__value text-heading-xl'>
          {loading ? <SwapSkeletonText width='9rem' /> : received}
        </span>
      </section>
      {quote.toCurrency && !loading ? (
        <p className='text-center text-xs text-muted-foreground' data-testid='swap-review-receive-fiat'>
          {`≈ ${quote.toCurrency}`}
        </p>
      ) : null}
      <div className='swap-review__rows'>
        <MetricRow
          icon={<AmountIcon />}
          label={t('swap.title')}
          value={
            <>
              {`${quote.fromAmount} ${quote.fromAsset.ticker}`}
              {quote.fromCurrency ? (
                <span data-testid='swap-review-give-fiat' className='ml-1 text-muted-foreground'>
                  ({quote.fromCurrency})
                </span>
              ) : null}
            </>
          }
          loading={loading}
        />
        <MetricRow icon={<FeesIcon />} label={t('swap.fees')} value={quote.feeLabel} loading={loading} />
        <MetricRow
          icon={<ArrowUpDownIcon />}
          label={<RateLabel />}
          value={
            quote.toAsset ? `1 ${quote.rateFromTicker} = ${quote.rateLabel} ${quote.rateToTicker}` : t('swap.pending')
          }
          loading={loading}
        />
      </div>
    </div>
  )
}

function RateLabel() {
  const tooltipId = useId()
  const prefersReduced = useReducedMotion()
  const dismissTimer = useRef<number>()
  const [tooltipOpen, setTooltipOpen] = useState(false)

  const clearDismissTimer = useCallback(() => {
    if (!dismissTimer.current) return
    window.clearTimeout(dismissTimer.current)
    dismissTimer.current = undefined
  }, [])

  const showTooltip = useCallback(
    (autoDismiss: boolean) => {
      clearDismissTimer()
      setTooltipOpen(true)
      if (!autoDismiss) return
      dismissTimer.current = window.setTimeout(() => {
        setTooltipOpen(false)
        dismissTimer.current = undefined
      }, rateNoteAutoDismissMs)
    },
    [clearDismissTimer],
  )

  const hideTooltip = useCallback(() => {
    clearDismissTimer()
    setTooltipOpen(false)
  }, [clearDismissTimer])

  useEffect(() => clearDismissTimer, [clearDismissTimer])

  return (
    <div className='swap-rate-label'>
      Rate
      <span className='swap-rate-disclosure'>
        <button
          type='button'
          aria-label={rateNote}
          aria-describedby={tooltipOpen ? tooltipId : undefined}
          title={rateNote}
          className='swap-rate-info'
          onClick={() => showTooltip(true)}
          onBlur={hideTooltip}
          onPointerEnter={(event) => {
            if (event.pointerType === 'mouse') showTooltip(false)
          }}
          onPointerLeave={(event) => {
            if (event.pointerType === 'mouse') hideTooltip()
          }}
        >
          <InfoIcon />
        </button>
        <AnimatePresence>
          {tooltipOpen ? (
            <motion.div
              id={tooltipId}
              role='tooltip'
              className='swap-rate-tooltip'
              initial={prefersReduced ? false : { opacity: 0, y: 4, scale: 0.97 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 2, scale: 0.98 }}
              transition={prefersReduced ? { duration: 0 } : { duration: 0.18, ease: EASE_OUT_QUINT_TUPLE }}
            >
              {rateNote}
            </motion.div>
          ) : null}
        </AnimatePresence>
      </span>
    </div>
  )
}

function MetricRow({
  icon,
  label,
  value,
  loading,
}: {
  icon: ReactNode
  label: ReactNode
  value: ReactNode
  loading?: boolean
}) {
  return (
    <div className='swap-metric-row'>
      <span className='swap-metric-row__label'>
        {icon}
        {label}
      </span>
      <span className='swap-metric-row__value'>{loading ? <SwapSkeletonText width='7rem' /> : value}</span>
    </div>
  )
}

function buildQuoteFromRoute(
  route: RouteQuote | null,
  assetAmount: string,
  fromAsset: SwapAsset,
  toAsset: SwapAsset | undefined,
  unitOfAccountUsd: number,
  currency: Currencies,
  bitcoinUnit: Unit,
): SwapQuote {
  const parsed = Number(assetAmount) || 0
  const fromUsd = estimateSwapUsd(fromAsset)
  const toUsd = toAsset ? estimateSwapUsd(toAsset) : 0
  const fromScale = protocolToDisplayScale(fromAsset)
  const toScale = toAsset ? protocolToDisplayScale(toAsset) : 1
  // fromUsd/toUsd price per whole protocol unit (whole BTC, not sats), same
  // as the solver's plan.*.display — do the USD math and the rate in that
  // scale, and only convert to sats for the on-screen amount labels below.
  const estimatedFromUnitsProtocol = parsed / fromScale
  const fromUnitsProtocol = route ? route.deposit : estimatedFromUnitsProtocol
  const receivedProtocol = route && toAsset ? route.receive : 0
  const fromUnits = fromUnitsProtocol * fromScale
  const received = receivedProtocol * toScale
  const fromCurrencyAvailable = hasCurrencyConversion(fromAsset, unitOfAccountUsd)
  const toCurrencyAvailable = Boolean(toAsset && hasCurrencyConversion(toAsset, unitOfAccountUsd))
  const receivedCurrencyAmount = toCurrencyAvailable ? (receivedProtocol * toUsd) / unitOfAccountUsd : 0
  const feeFraction = route?.feeFraction ?? 0
  // received amounts are net of the fee; grossUp recovers the pre-fee total
  const grossUp = feeFraction < 1 ? 1 / (1 - feeFraction) : 0
  // Always value the give side from the wallet's own independent price estimate
  // rather than reconstructing it from the solver's quote: overwriting the give
  // side with the solver's rate hides a manipulated or severely off-market feed.
  const giveEstimate = fromCurrencyAvailable ? (fromUnitsProtocol * fromUsd) / unitOfAccountUsd : 0
  const selectedCurrencyAmount = giveEstimate
  const expectedNetCurrency = giveEstimate * (1 - feeFraction)
  const priceDeviation =
    route &&
    toAsset &&
    fromCurrencyAvailable &&
    toCurrencyAvailable &&
    expectedNetCurrency > 0 &&
    receivedCurrencyAmount > 0
      ? Math.max(0, (expectedNetCurrency - receivedCurrencyAmount) / expectedNetCurrency)
      : 0
  // the review drawer's Fees row itemizes the fee, so the Rate row quotes the
  // market feed's pre-fee price — a net-derived rate would count the fee
  // twice and read consistently fee_bps below the market
  const rate = route ? route.rate : 0
  // the market fee is deducted from the payout, so show it in the receive
  // asset (like the Swap/Receive rows), not the wallet's fiat display currency:
  // the fee is the gross-minus-net gap
  const feeReceived = received * feeFraction * grossUp
  const formatOptions = { bitcoinUnit }

  return {
    fromAsset,
    toAsset,
    fromAmount: formatAssetQuantity(fromUnits, fromAsset.decimals),
    fromCurrency: fromCurrencyAvailable ? prettyFiatAmount(selectedCurrencyAmount, currency, formatOptions) : '',
    toAmount: toAsset ? formatAssetQuantity(received, toAsset.decimals) : '0',
    toCurrency: toCurrencyAvailable ? prettyFiatAmount(receivedCurrencyAmount, currency, formatOptions) : '',
    feeLabel: toAsset ? `${formatAssetQuantity(feeReceived, toAsset.decimals)} ${toAsset.ticker}` : '',
    // the rate is always quoted per whole BTC even though amounts display in
    // sats — "1 sats = 0.0000006 USD" is technically correct but unreadable
    rateFromTicker: swapRouteTicker(fromAsset.assetId, fromAsset.ticker, fromAsset.verified) ?? '',
    rateToTicker: toAsset ? (swapRouteTicker(toAsset.assetId, toAsset.ticker, toAsset.verified) ?? '') : '',
    rateLabel: prettyNumber(rate, swapAmountDecimals(rate)),
    fromCurrencyValue: fromCurrencyAvailable ? selectedCurrencyAmount : 0,
    toCurrencyValue: receivedCurrencyAmount,
    giveCurrencyValue: fromCurrencyAvailable ? giveEstimate : 0,
    priceDeviation,
  }
}

/** BTC's USD price and the solver's plan.*.display are both in whole-BTC
 * scale, but the swap screen enters/displays BTC in whatever unit the wallet
 * picks — sats/₿ (0 entry decimals) needs scaling up from whole BTC, while
 * BTC entry (8 decimals) is already that same scale (a no-op, like every
 * other asset). */
function protocolToDisplayScale(asset: SwapAsset): number {
  return asset.assetId === BTC_ASSET_ID && asset.decimals === 0 ? 1e8 : 1
}

/** Currency amount converted into the asset's entry/display scale (sats for
 * BTC, the asset's own decimals otherwise). Returns undefined with no price feed. */
function assetUnitsFromCurrencyAmount(
  amount: string,
  fromAsset: SwapAsset,
  unitOfAccountUsd: number,
): number | undefined {
  const assetUsd = estimateSwapUsd(fromAsset)
  if (!assetUsd || !unitOfAccountUsd) return undefined
  return (((Number(amount) || 0) * unitOfAccountUsd) / assetUsd) * protocolToDisplayScale(fromAsset)
}

function amountInAssetUnits(amount: string, mode: AmountMode, fromAsset: SwapAsset, unitOfAccountUsd: number): string {
  if (mode === 'asset') return amount
  const units = assetUnitsFromCurrencyAmount(amount, fromAsset, unitOfAccountUsd)
  if (units === undefined) return ''
  // this string is parsed by Number()/BigInt downstream (the quote debounce
  // gate, amountForQuote, the solver's giveAmount) — no thousands separators
  return prettyNumber(fromAsset.decimals === 0 ? Math.floor(units) : units, fromAsset.decimals, false)
}

function amountForQuote(amount: string, fromAsset: SwapAsset): string {
  // BTC entered in whole-BTC (8 decimals) is already the solver's expected
  // format — only a sats/₿ (0-decimal) entry needs converting to atomic
  if (fromAsset.assetId !== BTC_ASSET_ID || fromAsset.decimals > 0) return amount
  return fromAtomic(BigInt(amount.split('.')[0].replace(/\D/g, '') || '0'), 8)
}

function swapValidationMessage({
  amount,
  exceedsBalance,
  lacksChangeCarrier,
  fromAsset,
  pairAvailable,
  plan,
  planError,
  solvable,
  status,
}: {
  amount: string
  exceedsBalance: boolean
  lacksChangeCarrier: boolean
  fromAsset: SwapAsset
  pairAvailable: boolean | undefined
  plan: OfferPlan | null
  planError: ReturnType<typeof validatePlan>
  solvable: boolean | undefined
  status: string
}): string {
  if (!Number(amount)) return ''
  if (exceedsBalance) return 'Insufficient balance'
  if (lacksChangeCarrier) {
    return "You don't have enough bitcoin to do a partial swap. Please swap all or acquire some bitcoin."
  }
  if (pairAvailable === undefined) return ''
  if (!pairAvailable || solvable === false) return 'Swap unavailable for this pair'
  if (status === 'error') return 'Quote unavailable'
  if (!plan) return ''
  switch (planError) {
    case 'insufficient-balance':
      return 'Insufficient balance'
    case 'side-disabled':
      return 'Swap unavailable for this pair'
    case 'below-min':
      return formatLimitMessage('Minimum', plan.limits.min, plan, fromAsset)
    case 'above-max':
      return formatLimitMessage('Maximum', plan.limits.max, plan, fromAsset)
    case 'below-dust':
      return 'Amount too small'
    default:
      return ''
  }
}

function satoraValidationMessage({
  amount,
  exceedsBalance,
  status,
  limit,
}: {
  amount: string
  exceedsBalance: boolean
  status: string
  limit: string
}): string {
  if (!Number(amount)) return ''
  if (exceedsBalance) return 'Insufficient balance'
  if (status === 'error') return 'Quote unavailable'
  return limit
}

/** Satora bounds a swap by its Bitcoin side in sats; quote it on the give side. */
function satoraLimitMessage(
  direction: UsdcSwapDirection,
  satoraQuote: UsdcSwapQuote,
  route: RouteQuote,
  fromAsset: SwapAsset,
): string {
  // the fees take the whole amount: there is no price left to quote a bound in
  if (satoraQuote.targetAmount <= BigInt(0)) return 'Amount too small'
  const bitcoinSide = direction === 'toUsdc' ? satoraQuote.sourceAmount : satoraQuote.targetAmount
  if (satoraQuote.minSats > BigInt(0) && bitcoinSide < satoraQuote.minSats) {
    const limit = satoraGiveLimit(direction, satoraQuote.minSats, route, satoraQuote)
    return limit > 0 ? formatGiveLimit('Minimum', limit, fromAsset) : 'Amount too small'
  }
  if (satoraQuote.maxSats > BigInt(0) && bitcoinSide > satoraQuote.maxSats) {
    const limit = satoraGiveLimit(direction, satoraQuote.maxSats, route, satoraQuote)
    return limit > 0 ? formatGiveLimit('Maximum', limit, fromAsset) : 'Quote unavailable'
  }
  return ''
}

function isBalanceLimitValidation(message: string): boolean {
  return message === 'Insufficient balance' || message.startsWith('Minimum ') || message.startsWith('Maximum ')
}

/** swapValidationMessage() doubles as both an internal state marker and the
 * user-facing error text. Keep the markers as-is for state logic and localize
 * only the strings actually rendered (inline error / validation toast). */
function swapValidationText(message: string, t: (key: string) => string): string {
  if (message === 'Insufficient balance') return t('swap.insufficientBalance')
  if (message === 'Swap unavailable for this pair') return t('swap.pairUnavailable')
  if (message === 'Quote unavailable') return t('swap.quoteUnavailable')
  if (message === 'Amount too small') return t('swap.amountTooSmall')
  if (message === "You don't have enough bitcoin to do a partial swap. Please swap all or acquire some bitcoin.")
    return t('swap.partialSwapNeedsBtc')
  const minMatch = message.match(/^Minimum (.*)$/)
  if (minMatch) return `${t('swap.minimum')} ${minMatch[1]}`
  const maxMatch = message.match(/^Maximum (.*)$/)
  if (maxMatch) return `${t('swap.maximum')} ${maxMatch[1]}`
  return message
}

/** plan.limits bound the RECEIVE side (see validatePlan), but the user is
 * typing the GIVE (from) side — quoting a receive-side minimum/maximum while
 * they're staring at the from-asset field reads as a typo ("Minimum 1 USDT"
 * while typing a BTC amount). Convert through the plan's own price into the
 * equivalent give-side amount instead. */
function formatLimitMessage(
  label: string,
  limit: OfferPlan['limits']['min'],
  plan: OfferPlan,
  fromAsset: SwapAsset,
): string {
  if (!limit) return ''
  const rate = preFeeDisplayRate(plan)
  if (!rate) return ''
  const limitReceiveProtocol = Number(limit.display)
  // the limits bound the NET receive side (post-fee), but the rate is the
  // pre-fee price — gross the bound up by the market fee or the suggested
  // give amount pays out just under the minimum
  const feeFraction = plan.market.fee_bps / 10_000
  const grossUp = feeFraction < 1 ? 1 / (1 - feeFraction) : 1
  // the rate is oriented give→receive, so dividing the receive-side limit by
  // it lands back on the give side in both market orientations
  const giveProtocol = (limitReceiveProtocol / rate) * grossUp
  // the market card also bounds the give side directly (atomic units of the
  // deposit asset); the user must satisfy whichever constraint is tighter —
  // e.g. a 1,000-sat card floor outranks a smaller converted receive minimum
  const isMin = label === 'Minimum'
  const giveCardAtomic = Number(
    isMin
      ? plan.give === 'base'
        ? plan.market.min_base_amount
        : plan.market.min_quote_amount
      : plan.give === 'base'
        ? plan.market.max_base_amount
        : plan.market.max_quote_amount,
  )
  const giveCardProtocol = giveCardAtomic / Math.pow(10, plan.deposit.asset.decimals)
  const combinedProtocol = isMin
    ? Math.max(giveProtocol, giveCardProtocol)
    : Math.min(giveProtocol, giveCardProtocol || Infinity)
  return formatGiveLimit(label, combinedProtocol, fromAsset)
}

/** A give-side bound in whole protocol units, as the person types it. */
function formatGiveLimit(label: string, combinedProtocol: number, fromAsset: SwapAsset): string {
  const isMin = label === 'Minimum'
  const raw = combinedProtocol * protocolToDisplayScale(fromAsset)
  // round the bound so the displayed amount actually satisfies it: a minimum
  // rounds up, a maximum rounds down — round-to-nearest could display a
  // minimum one atomic unit short of clearing the check, so entering exactly
  // the suggested amount still failed (the epsilon absorbs float noise). The
  // bound can never be finer than the asset's own precision: a 0-decimal
  // sats/₿ unit ceils to whole units, never "296.3665 sats"
  const decimals = Math.min(swapAmountDecimals(raw), fromAsset.decimals)
  const scale = Math.pow(10, decimals)
  const value = isMin ? Math.ceil(raw * scale - 1e-9) / scale : Math.floor(raw * scale + 1e-9) / scale
  return `${label} ${prettyNumber(value, decimals)} ${fromAsset.ticker}`.trim()
}

function buildQuoteSnapshot(plan: OfferPlan, quote: SwapQuote, currency: Currencies): AssetSwapQuoteSnapshot {
  // ticker and decimals must come from the same source (quote.*Asset) —
  // plan.*.asset.decimals is the solver's real protocol decimals (8 for
  // BTC), which mismatches the 'sats' ticker the receipt actually stores
  return {
    fromTicker: quote.fromAsset.ticker,
    fromDecimals: quote.fromAsset.decimals,
    toTicker: quote.toAsset?.ticker ?? plan.receive.asset.ticker,
    toDecimals: quote.toAsset?.decimals ?? plan.receive.asset.decimals,
    feeBps: plan.market.fee_bps,
    // TODO: when currency is BTC this snapshot is write-only — every branch of
    // swapUnitOfAccountAmount ignores a BTC-denominated fiatAmount (it values
    // the BTC leg's sats directly, since the snapshot's sats-vs-BTC meaning
    // depends on the bitcoin-unit setting at swap time). Skip persisting it
    // next time the store shape changes.
    // unpriceable trade: omit rather than persist a fabricated zero
    ...(quote.giveCurrencyValue > 0 || quote.fromCurrencyValue > 0
      ? {
          fiatCurrency: currency,
          fromFiatAmount: quote.giveCurrencyValue > 0 ? quote.giveCurrencyValue : quote.fromCurrencyValue,
        }
      : {}),
  }
}

function formatCurrencyInputAmount(amount: string, currency: Currencies, bitcoinUnit: Unit): string {
  const normalized = amount || '0'
  const fractionDigits = normalized.includes('.') ? (normalized.split('.')[1]?.length ?? 0) : 0
  const parts = formatFiatAmountParts(Number(normalized) || 0, currency, {
    bitcoinUnit,
    maximumFractionDigits: fractionDigits,
    minimumFractionDigits: fractionDigits,
  })
  const formattedAmount = normalized.endsWith('.') ? `${parts.amount}.` : parts.amount
  return parts.unit ? `${formattedAmount} ${parts.unit}` : formattedAmount
}

function swapAmountDecimals(value: number): number {
  if (value >= 1000) return 2
  if (value >= 1) return 4
  return 8
}

/** An asset amount at its full protocol precision, zero-padded — no compact
 * "100K", no trimmed trailing zeros: BRL/BTC always show their 8 decimals, a
 * 2-decimal currency shows 2, and the 0-decimal sats/₿ units stay whole
 * (never a fractional sat). */
function formatAssetQuantity(value: number | string | Decimal, decimals: number): string {
  return prettyNumber(value, decimals, true, decimals)
}

function estimateSwapUsd(asset: SwapAsset): number {
  return Number.isFinite(asset.usdPrice) ? (asset.usdPrice ?? 0) : 0
}

function hasCurrencyConversion(asset: SwapAsset, unitOfAccountUsd: number): boolean {
  return Boolean(estimateSwapUsd(asset) && unitOfAccountUsd)
}

function hasDistinctCurrencyConversion(asset: SwapAsset, currency: Currencies, unitOfAccountUsd: number): boolean {
  return asset.currency !== currency && hasCurrencyConversion(asset, unitOfAccountUsd)
}

function estimateRowUsdPrice(
  row: PortfolioRow,
  verified: boolean,
  fiat: Currencies,
  fromFiatAmount: (amount: number, currency: Currencies) => number,
  toFiat: (satoshis?: number) => number,
  toFiatAmount: (satoshis: number, currency: Currencies) => number,
): number {
  const ticker = row.ticker.trim().toUpperCase()
  const convertFiat = (amount: number, from: Currencies, to: Currencies) =>
    toFiatAmount(fromFiatAmount(amount, from), to)
  if (row.assetId === 'btc') return convertFiat(toFiat(100_000_000), fiat, Currencies.USD)
  if (!verified) return 0
  // verified fiat accounts price from their designation, not their ticker —
  // and the row's full-precision fiatAmount never has to divide a truncated balance
  if (row.fiatCurrency) return convertFiat(1, row.fiatCurrency, Currencies.USD)
  if (ticker === 'USDT' || ticker === 'USDC' || ticker === 'AUSD') return convertFiat(1, Currencies.USD, Currencies.USD)

  const rawBalance = typeof row.balance === 'bigint' ? Number(row.balance) : row.balance
  const unitBalance = rawBalance / 10 ** row.decimals
  if (!unitBalance || !row.hasFiatPrice) return 0

  return convertFiat(row.fiatAmount / unitBalance, fiat, Currencies.USD)
}

function filterAssets(assets: SwapAsset[], query: string): SwapAsset[] {
  const normalized = query.trim().toLowerCase()
  if (!normalized) return assets
  return assets.filter((asset) => {
    // the BTC row's ticker is the display unit ('sats'/'₿'), not 'BTC' —
    // let searching "btc" still find it
    const searchableTicker = asset.assetId === BTC_ASSET_ID ? 'btc' : asset.ticker.toLowerCase()
    return asset.name.toLowerCase().includes(normalized) || searchableTicker.includes(normalized)
  })
}

function resolveInitialFromAssetId(assets: SwapAsset[], requestedAssetId?: string): string | undefined {
  if (requestedAssetId) return assets.find((asset) => asset.assetId === requestedAssetId)?.assetId
  const verified = assets.filter((asset) => asset.verified)
  return (
    firstPositiveBalanceAsset(verified)?.assetId ??
    verified[0]?.assetId ??
    firstPositiveBalanceAsset(assets)?.assetId ??
    assets[0]?.assetId
  )
}

/** The asset's atomic balance as a bigint, whichever way SwapAsset.balance holds it. */
function assetBalanceAtomic(asset: SwapAsset): bigint {
  return typeof asset.balance === 'bigint' ? asset.balance : BigInt(asset.balance)
}

function firstPositiveBalanceAsset(assets: SwapAsset[]): SwapAsset | undefined {
  return assets.find((asset) => assetBalanceAtomic(asset) > BigInt(0))
}

function formatAssetBalance(asset: SwapAsset): string {
  return `${formatAssetQuantity(atomicToUnits(assetBalanceAtomic(asset), asset.decimals), asset.decimals)} ${asset.ticker}`
}
