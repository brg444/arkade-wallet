import { AnimatePresence, motion } from 'framer-motion'
import { Liveline, type HoverPoint, type LivelinePoint } from 'liveline'
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import AssetBackingSection from './AssetBackingSection'
import ActivityFilter, { type ActivityFilterValue } from '../../components/ActivityFilter'
import Content from '../../components/Content'
import Header from '../../components/Header'
import Padded from '../../components/Padded'
import { PrivacyAmount } from '../../components/PrivacyAmount'
import SegmentedControl from '../../components/SegmentedControl'
import SwapComingSoonSheet from '../../components/SwapComingSoonSheet'
import Glyph from '../../icons/Glyph'
import Figure from '../../components/Figure'
import QuietZeros from '../../components/QuietZeros'
import TransactionsList, { matchesAssetFilter, shouldHideDevAssetTx } from '../../components/TransactionsList'
import { usePortfolioFiat, type PortfolioRow } from '../../hooks/usePortfolioFiat'
import { EASE_OUT_QUINT_TUPLE, walletLoadInChild, walletLoadInContainer } from '../../lib/animations'
import {
  prettyBitcoinAmount,
  prettyBitcoinHide,
  prettyChartDateTime,
  prettyCurrencyAssetAmount,
  prettyFiatAmount,
  prettyFiatHide,
  prettyNumber,
} from '../../lib/format'
import { fiatDecimalsFor } from '../../lib/fiat'
import { hapticLight, hapticSubtle } from '../../lib/haptics'
import { consoleError } from '../../lib/logs'
import { Currencies, Themes, Unit } from '../../lib/types'
import { useReducedMotion } from '../../hooks/useReducedMotion'
import { SwapsContext } from '../../providers/swaps'
import { ConfigContext } from '../../providers/config'
import { FiatContext } from '../../providers/fiat'
import { FlowContext, emptyRecvInfo } from '../../providers/flow'
import { NavigationContext, Pages } from '../../providers/navigation'
import { buildConstantMarketSeries, buildCrossRatePoints, fetchHistoricalMarketData } from '../../lib/marketData'
import { MUTINYNET_USDT_ASSET_ID, accountChartColorToken } from '../../lib/accountAssets'
import { nclAvailable, normalizeSovereignNetwork } from '../../lib/borrow/config'
import { OperatorContext } from '../../providers/operator'
import { WalletContext } from '../../providers/wallet'
import { useTranslation } from '../../providers/language'
import { UsdcContext } from '../../providers/usdc'
import { sendInfoForRow } from './accountSend'

type AssetPane = 'price' | 'activity'

const CHART_WINDOWS = [
  { label: '1H', secs: 3_600 },
  { label: '1D', secs: 86_400 },
  { label: '1W', secs: 604_800 },
  { label: '1M', secs: 2_592_000 },
  { label: '1Y', secs: 31_536_000 },
  { label: 'All', secs: -1 },
]

const MIN_CHART_WINDOW_SECS = 30
const marketChartCache = new Map<string, LivelinePoint[]>()

type MarketChartStatus = 'loading' | 'ready' | 'unavailable'

const unavailableRow: PortfolioRow = {
  assetId: '',
  name: 'Account unavailable',
  ticker: 'TKN',
  decimals: 0,
  balance: BigInt(0),
  spendableBalance: BigInt(0),
  fiatAmount: 0,
  satsEquivalent: 0,
  hasFiatPrice: false,
}

export default function BitcoinDetail({ assetId = 'btc' }: { assetId?: string }) {
  const { operatorInfo } = useContext(OperatorContext)
  const { config } = useContext(ConfigContext)
  const { fromFiatAmount, toFiatAmount } = useContext(FiatContext)
  const { setRecvInfo, setSendInfo, setSwapFromAssetId } = useContext(FlowContext)
  const { navigate } = useContext(NavigationContext)
  const { swapAvailable } = useContext(SwapsContext)
  const usdc = useContext(UsdcContext)
  const { assetMetadataCache, txs } = useContext(WalletContext)
  const { rows } = usePortfolioFiat()
  const prefersReduced = useReducedMotion()
  const { t } = useTranslation()

  const [chartWindow, setChartWindow] = useState(CHART_WINDOWS[2].secs)
  const [chartInteracting, setChartInteracting] = useState(false)
  const [activityFilter, setActivityFilter] = useState<ActivityFilterValue>('all')
  const [swapSheetOpen, setSwapSheetOpen] = useState(false)
  const [pane, setPane] = useState<AssetPane>('price')
  const chartHapticState = useRef({ lastPointTime: 0, lastTriggerTime: 0 })

  const selectedRow = rows.find((candidate) => candidate.assetId === assetId)
  const row = selectedRow ?? unavailableRow
  const rowName = row === unavailableRow ? t('accounts.accountUnavailable') : row.name
  const isBitcoin = row.assetId === 'btc'
  const sourceFiat = isBitcoin ? Currencies.BTC : row.fiatCurrency
  const marketFiat = isBitcoin && config.currency === Currencies.BTC ? Currencies.USD : config.currency
  const bitcoinUnit = config.unit
  const marketDecimals = fiatDecimalsFor(marketFiat, bitcoinUnit)
  const currentUnitPrice = currentPriceForRow(isBitcoin, sourceFiat, marketFiat, fromFiatAmount, toFiatAmount)
  const marketChart = useAccountMarketChartData(
    sourceFiat,
    marketFiat,
    chartWindow,
    bitcoinUnit,
    sourceFiat === Currencies.BTC ? undefined : currentUnitPrice,
  )
  const chartUnitPrice = marketChart.data.at(-1)?.value ?? currentUnitPrice ?? 0
  const safeBitcoinBalance =
    isBitcoin && typeof row.balance === 'number' && Number.isFinite(row.balance)
      ? Math.max(0, Math.floor(row.balance))
      : 0
  const fiatValue = isBitcoin
    ? currentUnitPrice === undefined
      ? undefined
      : (safeBitcoinBalance / 100_000_000) * currentUnitPrice
    : row.hasFiatPrice
      ? row.fiatAmount
      : undefined
  const formattedFiat =
    fiatValue === undefined
      ? undefined
      : prettyFiatAmount(fiatValue, marketFiat, {
          bitcoinUnit,
          maximumFractionDigits: marketDecimals,
          minimumFractionDigits: marketDecimals,
        })
  const rawBalance = typeof row.balance === 'bigint' ? row.balance : BigInt(Math.max(0, Math.floor(row.balance)))
  const formattedBalance = isBitcoin
    ? prettyBitcoinAmount(safeBitcoinBalance, bitcoinUnit)
    : `${prettyCurrencyAssetAmount(rawBalance, row.decimals, row.ticker, true)} ${row.ticker}`
  // the chart change states its period, which follows the range picked under the chart
  const periodLabel =
    chartWindow === 3_600
      ? t('accounts.periodHour')
      : chartWindow === 86_400
        ? t('accounts.periodDay')
        : chartWindow === 604_800
          ? t('accounts.periodWeek')
          : chartWindow === 2_592_000
            ? t('accounts.periodMonth')
            : chartWindow === 31_536_000
              ? t('accounts.periodYear')
              : t('accounts.periodAll')
  const lockedSats =
    isBitcoin && typeof row.spendableBalance === 'number' ? Math.max(0, safeBitcoinBalance - row.spendableBalance) : 0
  const maskedBalance = isBitcoin ? prettyBitcoinHide(safeBitcoinBalance, bitcoinUnit) : `•••• ${row.ticker}`
  const chartColor = useTokenColor(accountChartColorToken(row.ticker), config.theme)
  const chartTheme = useResolvedChartTheme(config.theme)
  const chartDisplayData = useMemo(
    () => smoothChartData(marketChart.data, chartWindow, chartInteracting),
    [chartInteracting, chartWindow, marketChart.data],
  )
  const chartDelta = calculateDelta(marketChart.data)
  const livelineWindow = useMemo(
    () => getLivelineWindowSecs(chartDisplayData, chartWindow),
    [chartDisplayData, chartWindow],
  )
  const canRenderChart =
    marketChart.status === 'ready' && marketChart.data.length >= 2 && typeof ResizeObserver !== 'undefined'
  const sourceAssetId = row.sourceAsset?.assetId ?? (!isBitcoin ? row.assetId : undefined)
  // the same send Home's account picker opens for this account
  const sendInfo = sendInfoForRow(row)
  const sendAccount = sendInfo.account
  const activityAssetFilter = isBitcoin ? 'btc' : row.assetId
  const hasAssetSwaps = txs.some(
    (tx) =>
      !shouldHideDevAssetTx(tx, assetMetadataCache) &&
      tx.type === 'swap' &&
      matchesAssetFilter(tx, activityAssetFilter),
  )
  const activeActivityFilter = hasAssetSwaps ? activityFilter : 'all'

  useEffect(() => {
    if (!hasAssetSwaps && activityFilter !== 'all') setActivityFilter('all')
  }, [activityFilter, hasAssetSwaps])
  const priceText =
    currentUnitPrice === undefined
      ? t('accounts.priceUnavailable')
      : prettyFiatAmount(currentUnitPrice, marketFiat, {
          bitcoinUnit,
          maximumFractionDigits: marketDecimals,
          minimumFractionDigits: marketDecimals,
        })

  const handleSend = () => {
    hapticLight()
    setSendInfo(sendInfo)
    navigate(Pages.SendForm)
  }

  const handleReceive = () => {
    hapticLight()
    setRecvInfo(
      isBitcoin || !sourceAssetId
        ? emptyRecvInfo
        : { ...emptyRecvInfo, assetId: sourceAssetId, assetAmount: BigInt(0) },
    )
    navigate(Pages.ReceiveQRCode)
  }

  const handleSwap = () => {
    hapticLight()
    // with no Arkade market up, Bitcoin can still swap to the USD account
    if (swapAvailable || (isBitcoin && usdc.available)) {
      setSwapFromAssetId(row.assetId)
      navigate(Pages.WalletSwap)
    } else {
      setSwapSheetOpen(true)
    }
  }

  const advanceNetwork = normalizeSovereignNetwork(operatorInfo.network)
  const showAdvanceAction =
    (isBitcoin || row.assetId === MUTINYNET_USDT_ASSET_ID || row.fiatCurrency === Currencies.USD) &&
    (nclAvailable(advanceNetwork) || (usdc.nclPositions?.length ?? 0) > 0)

  const handleAdvance = () => {
    hapticLight()
    navigate(Pages.Advance)
  }

  const handleChartPress = useCallback(() => {
    if (prefersReduced) return
    hapticSubtle()
  }, [prefersReduced])

  const setChartScrubbing = useCallback((value: boolean) => {
    setChartInteracting((current) => (current === value ? current : value))
  }, [])

  const handleChartHover = useCallback(
    (point: HoverPoint | null) => {
      if (!point || prefersReduced) return

      const pointTime = Math.round(point.time)
      const now = performance.now()
      const state = chartHapticState.current

      if (!pointTime || pointTime === state.lastPointTime) return
      if (now - state.lastTriggerTime < 120) return

      chartHapticState.current = {
        lastPointTime: pointTime,
        lastTriggerTime: now,
      }
      hapticSubtle()
    },
    [prefersReduced],
  )

  if (!selectedRow) {
    return (
      <>
        <Header text='' back />
        <Content>
          <Padded>
            <div className='asset-detail-page'>{t('accounts.accountUnavailable')}</div>
          </Padded>
        </Content>
      </>
    )
  }

  return (
    <>
      <Header text={rowName} back />
      <Content className='asset-detail-content'>
        <Padded>
          <motion.div
            className='asset-detail-page'
            variants={prefersReduced ? undefined : walletLoadInContainer}
            initial={prefersReduced ? false : 'initial'}
            animate='animate'
          >
            <motion.section className='asset-detail-hero' variants={prefersReduced ? undefined : walletLoadInChild}>
              <div className='asset-detail-value'>
                {formattedFiat === undefined || fiatValue === undefined ? (
                  <span className='asset-detail-price--unavailable'>{t('accounts.valueUnavailable')}</span>
                ) : (
                  <PrivacyAmount masked={prettyFiatHide(fiatValue, marketFiat, { bitcoinUnit })}>
                    <Figure value={formattedFiat} />
                  </PrivacyAmount>
                )}
              </div>
              <p className='asset-detail-holding-line'>
                <span className='sr-only'>{t('common.balance')}</span>
                <PrivacyAmount masked={maskedBalance}>
                  <span className='asset-detail-holding-amount'>
                    {isBitcoin ? <QuietZeros sats={safeBitcoinBalance} unit={bitcoinUnit} /> : formattedBalance}
                  </span>
                </PrivacyAmount>
                {lockedSats > 0 ? (
                  <>
                    <span className='asset-detail-holding-sep' aria-hidden='true'>
                      ·
                    </span>
                    <span>
                      <QuietZeros sats={lockedSats} unit={bitcoinUnit} /> {t('accounts.lockedSuffix')}
                    </span>
                  </>
                ) : null}
              </p>
            </motion.section>

            <motion.div className='asset-detail-actions' variants={prefersReduced ? undefined : walletLoadInChild}>
              <div
                className='home-actions asset-detail-actions-row'
                role='toolbar'
                aria-label={t('wallet.walletActions')}
              >
                <button
                  type='button'
                  className='button outline'
                  onClick={handleReceive}
                  data-testid='home-action-receive'
                  disabled={!isBitcoin && !sourceAssetId}
                >
                  <Glyph name='arrowDownLeft' size={18} strokeWidth={2} />
                  <span className='home-actions__label'>{t('wallet.receive')}</span>
                </button>
                <button
                  type='button'
                  className='button dark'
                  onClick={handleSend}
                  data-testid='home-action-send'
                  disabled={rawBalance === BigInt(0) || (!isBitcoin && !sendAccount && !sourceAssetId)}
                >
                  <Glyph name='arrowUpRight' size={18} strokeWidth={2} />
                  <span className='home-actions__label'>{t('wallet.send')}</span>
                </button>
                <button type='button' className='button outline' onClick={handleSwap} data-testid='asset-detail-swap'>
                  <Glyph name='swap' size={18} strokeWidth={2} />
                  <span className='home-actions__label'>{t('wallet.swap')}</span>
                </button>
              </div>
            </motion.div>

            <motion.section className='asset-detail-panel' variants={prefersReduced ? undefined : walletLoadInChild}>
              <SegmentedControl
                options={['price', 'activity']}
                selected={pane}
                onChange={(value) => {
                  hapticSubtle()
                  setPane(value as AssetPane)
                }}
                getLabel={(value) => (value === 'price' ? t('accounts.price') : t('wallet.activity'))}
              />
              {pane === 'price' ? (
                <div className='asset-detail-price-line'>
                  <span className='asset-detail-price-label'>{t('accounts.assetPrice', { name: rowName })}</span>
                  <span className='asset-detail-price-now'>{priceText}</span>
                  {marketChart.status === 'ready' && marketChart.data.length >= 2 ? (
                    <span className={`asset-detail-change ${chartDelta >= 0 ? 'is-up' : 'is-down'}`}>
                      {chartDelta >= 0 ? '+' : ''}
                      {prettyNumber(chartDelta, 2)}% {periodLabel}
                    </span>
                  ) : null}
                </div>
              ) : null}
              {pane === 'price' ? (
                <div className='asset-detail-chart-section'>
                  <div
                    className='asset-detail-chart'
                    onPointerDown={() => {
                      if (!canRenderChart) return
                      setChartScrubbing(true)
                      handleChartPress()
                    }}
                    onPointerEnter={() => {
                      if (canRenderChart) setChartScrubbing(true)
                    }}
                    onPointerLeave={() => setChartScrubbing(false)}
                    onPointerUp={() => setChartScrubbing(false)}
                    onPointerCancel={() => setChartScrubbing(false)}
                  >
                    {canRenderChart ? (
                      <Liveline
                        data={chartDisplayData}
                        value={chartDisplayData.at(-1)?.value ?? chartUnitPrice}
                        color={chartColor}
                        theme={chartTheme}
                        window={livelineWindow}
                        badge={false}
                        badgeTail
                        badgeVariant='minimal'
                        formatValue={(value) => prettyFiatAmount(value, marketFiat, { bitcoinUnit })}
                        formatTime={prettyChartDateTime}
                        grid={false}
                        paused={chartInteracting}
                        pulse={false}
                        scrub={!prefersReduced}
                        momentum={false}
                        fill={false}
                        showValue={false}
                        valueMomentumColor={false}
                        degen={false}
                        exaggerate={false}
                        lineWidth={2}
                        tooltipY={-18}
                        padding={{ top: 28, right: 32, bottom: 8, left: 12 }}
                        lerpSpeed={prefersReduced ? 1 : 0.1}
                        onHover={(point) => {
                          setChartScrubbing(Boolean(point))
                          handleChartHover(point)
                        }}
                        cursor='default'
                      />
                    ) : (
                      <div className='asset-detail-chart-fallback' role='status'>
                        {marketChart.status === 'loading'
                          ? t('accounts.loadingPriceHistory')
                          : t('accounts.priceHistoryUnavailable')}
                      </div>
                    )}
                  </div>
                </div>
              ) : (
                <div className='asset-detail-activity' role='tabpanel' aria-label={t('wallet.recentActivity')}>
                  <AnimatePresence mode='wait' initial={false}>
                    <motion.div
                      key={activeActivityFilter}
                      initial={prefersReduced ? false : { opacity: 0, y: 4 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={prefersReduced ? undefined : { opacity: 0, y: 2 }}
                      transition={prefersReduced ? { duration: 0 } : { duration: 0.16, ease: EASE_OUT_QUINT_TUPLE }}
                    >
                      <TransactionsList
                        mode='static'
                        assetIdFilter={activityAssetFilter}
                        typeFilter={activeActivityFilter === 'swaps' ? 'swap' : undefined}
                        limit={5}
                      />
                    </motion.div>
                  </AnimatePresence>
                </div>
              )}
              <div className='asset-detail-panel-controls'>
                {pane === 'price' ? (
                  <div className='asset-detail-range-tabs' role='tablist' aria-label={t('accounts.priceChartRange')}>
                    {CHART_WINDOWS.map((option) => (
                      <motion.button
                        key={option.label}
                        type='button'
                        role='tab'
                        aria-selected={chartWindow === option.secs}
                        className='asset-detail-range-tab'
                        onClick={() => {
                          hapticSubtle()
                          setChartWindow(option.secs)
                        }}
                        whileTap={prefersReduced ? undefined : { scale: 0.96 }}
                        transition={{ duration: 0.14 }}
                      >
                        {option.label === 'All' ? t('common.all') : option.label}
                      </motion.button>
                    ))}
                  </div>
                ) : hasAssetSwaps ? (
                  <ActivityFilter value={activityFilter} onChange={setActivityFilter} />
                ) : null}
              </div>
            </motion.section>

            {sourceAssetId ? <AssetBackingSection assetId={sourceAssetId} decimals={row.decimals} /> : null}

            {showAdvanceAction ? (
              <motion.div variants={prefersReduced ? undefined : walletLoadInChild}>
                <button
                  type='button'
                  className='asset-detail-borrow focusable'
                  onClick={handleAdvance}
                  data-testid='asset-detail-advance'
                >
                  <span className='asset-detail-borrow__well' aria-hidden='true'>
                    <Glyph name='dollar' size={17} strokeWidth={2} />
                  </span>
                  <span className='asset-detail-borrow__text'>
                    <span className='asset-detail-borrow__title'>{t('usdc.advanceTitle')}</span>
                    <span className='asset-detail-borrow__line'>{t('usdc.advanceAssetLine')}</span>
                  </span>
                  <Glyph name='chevronRight' size={18} strokeWidth={2} className='asset-detail-borrow__chev' />
                </button>
              </motion.div>
            ) : null}
          </motion.div>
        </Padded>
      </Content>
      <SwapComingSoonSheet isOpen={swapSheetOpen} onClose={() => setSwapSheetOpen(false)} />
    </>
  )
}

function useTokenColor(token: string, theme: Themes): string {
  const [color, setColor] = useState(`var(${token})`)

  useEffect(() => {
    const root = getComputedStyle(document.documentElement)
    const next = root.getPropertyValue(token).trim()
    if (next) setColor(next)
  }, [theme, token])

  return color
}

function useResolvedChartTheme(theme: Themes): 'light' | 'dark' {
  const [resolved, setResolved] = useState<'light' | 'dark'>('light')

  useEffect(() => {
    const query = window.matchMedia('(prefers-color-scheme: dark)')
    const update = () => {
      setResolved(theme === Themes.Dark || (theme === Themes.Auto && query.matches) ? 'dark' : 'light')
    }
    update()
    query.addEventListener('change', update)
    return () => query.removeEventListener('change', update)
  }, [theme])

  return resolved
}

function currentPriceForRow(
  isBitcoin: boolean,
  sourceFiat: Currencies | undefined,
  marketFiat: Currencies,
  fromFiatAmount: (amount: number, currency: Currencies) => number,
  toFiatAmount: (satoshis: number, currency: Currencies) => number,
): number | undefined {
  if (isBitcoin) return toFiatAmount(100_000_000, marketFiat)
  if (!sourceFiat) return undefined
  if (sourceFiat === marketFiat) return 1

  const converted = toFiatAmount(fromFiatAmount(1, sourceFiat), marketFiat)
  return Number.isFinite(converted) && converted > 0 ? converted : undefined
}

function useAccountMarketChartData(
  sourceFiat: Currencies | undefined,
  marketFiat: Currencies,
  windowSecs: number,
  bitcoinUnit: Unit,
  fallbackUnitPrice?: number,
): { data: LivelinePoint[]; status: MarketChartStatus } {
  const [chart, setChart] = useState<{ data: LivelinePoint[]; status: MarketChartStatus }>({
    data: [],
    status: sourceFiat ? 'loading' : 'unavailable',
  })

  useEffect(() => {
    const controller = new AbortController()
    const cacheKey = marketChartCacheKey(sourceFiat, marketFiat, windowSecs, bitcoinUnit)
    const cached = marketChartCache.get(cacheKey)
    const fallback =
      fallbackUnitPrice && Number.isFinite(fallbackUnitPrice) && fallbackUnitPrice > 0
        ? buildConstantMarketSeries(fallbackUnitPrice, windowSecs)
        : []

    if (!sourceFiat) {
      setChart({ data: [], status: 'unavailable' })
      return () => controller.abort()
    }

    if (cached) {
      setChart({ data: cached, status: 'ready' })
      return () => controller.abort()
    }

    if (sourceFiat === marketFiat) {
      const points = buildConstantMarketSeries(1, windowSecs)
      marketChartCache.set(cacheKey, points)
      setChart({ data: points, status: 'ready' })
      return () => controller.abort()
    }

    setChart({ data: [], status: 'loading' })
    fetchAccountMarketData(sourceFiat, marketFiat, windowSecs, bitcoinUnit, controller.signal)
      .then((points) => {
        if (controller.signal.aborted) return
        if (points.length < 2) {
          setChart({ data: fallback, status: fallback.length ? 'ready' : 'unavailable' })
          return
        }
        marketChartCache.set(cacheKey, points)
        setChart({ data: points, status: 'ready' })
      })
      .catch((err) => {
        if (controller.signal.aborted) return
        consoleError(err, 'error fetching account market chart')
        setChart({ data: fallback, status: fallback.length ? 'ready' : 'unavailable' })
      })

    return () => controller.abort()
  }, [bitcoinUnit, fallbackUnitPrice, marketFiat, sourceFiat, windowSecs])

  return chart
}

async function fetchAccountMarketData(
  sourceFiat: Currencies,
  marketFiat: Currencies,
  windowSecs: number,
  bitcoinUnit: Unit,
  signal: AbortSignal,
): Promise<LivelinePoint[]> {
  if (sourceFiat === Currencies.BTC) return fetchHistoricalMarketData(windowSecs, marketFiat, signal)

  if (marketFiat === Currencies.BTC) {
    const sourcePoints = await fetchHistoricalMarketData(windowSecs, sourceFiat, signal)
    const bitcoinUnitScale = bitcoinUnit === Unit.BTC ? 1 : 100_000_000
    return sourcePoints
      .filter((point) => Number.isFinite(point.value) && point.value > 0)
      .map((point) => ({ time: point.time, value: bitcoinUnitScale / point.value }))
  }

  const [sourcePoints, marketPoints] = await Promise.all([
    fetchHistoricalMarketData(windowSecs, sourceFiat, signal),
    fetchHistoricalMarketData(windowSecs, marketFiat, signal),
  ])
  return buildCrossRatePoints(sourcePoints, marketPoints)
}

function smoothChartData(data: LivelinePoint[], windowSecs: number, isInteracting: boolean): LivelinePoint[] {
  if (isInteracting || data.length < 8 || (!isAllChartWindow(windowSecs) && windowSecs <= 3_600)) return data

  const targetPoints = chartTargetPointCount(windowSecs)
  const bucketed = bucketAveragePoints(data, targetPoints)
  const radius = chartSmoothingRadius(windowSecs)
  if (radius <= 0) return bucketed

  return bucketed.map((point, index) => {
    if (index === 0 || index === bucketed.length - 1) return point

    const start = Math.max(0, index - radius)
    const end = Math.min(bucketed.length - 1, index + radius)
    let totalWeight = 0
    let totalValue = 0

    for (let cursor = start; cursor <= end; cursor += 1) {
      const distance = Math.abs(cursor - index)
      const weight = radius + 1 - distance
      totalWeight += weight
      totalValue += bucketed[cursor].value * weight
    }

    return {
      time: point.time,
      value: totalValue / totalWeight,
    }
  })
}

function bucketAveragePoints(data: LivelinePoint[], targetPoints: number): LivelinePoint[] {
  if (data.length <= targetPoints) return data

  const bucketSize = Math.ceil(data.length / targetPoints)
  const points: LivelinePoint[] = [data[0]]

  for (let index = 1; index < data.length - 1; index += bucketSize) {
    const bucket = data.slice(index, index + bucketSize)
    if (!bucket.length) continue

    const time = bucket[Math.floor(bucket.length / 2)].time
    const value = bucket.reduce((sum, point) => sum + point.value, 0) / bucket.length
    points.push({ time, value })
  }

  const last = data.at(-1)
  if (last && points.at(-1)?.time !== last.time) points.push(last)

  return points
}

function chartTargetPointCount(windowSecs: number): number {
  if (isAllChartWindow(windowSecs)) return 120
  if (windowSecs >= 31_536_000) return 116
  if (windowSecs >= 2_592_000) return 96
  if (windowSecs >= 86_400) return 72
  return 84
}

function chartSmoothingRadius(windowSecs: number): number {
  if (isAllChartWindow(windowSecs)) return 5
  if (windowSecs >= 31_536_000) return 4
  if (windowSecs >= 2_592_000) return 3
  if (windowSecs >= 86_400) return 2
  return 2
}

function getLivelineWindowSecs(data: LivelinePoint[], windowSecs: number): number {
  if (!isAllChartWindow(windowSecs)) return windowSecs

  const first = data[0]
  const last = data.at(-1)
  if (!first || !last) return 86_400

  const now = Math.floor(Date.now() / 1000)
  const rightEdge = Math.max(now, last.time)
  return Math.max(MIN_CHART_WINDOW_SECS, rightEdge - first.time)
}

function calculateDelta(data: LivelinePoint[]): number {
  const first = data[0]?.value ?? 0
  const last = data.at(-1)?.value ?? first
  if (!first) return 0
  return ((last - first) / first) * 100
}

function marketChartCacheKey(
  sourceFiat: Currencies | undefined,
  marketFiat: Currencies,
  windowSecs: number,
  bitcoinUnit: Unit,
): string {
  return `${sourceFiat ?? 'unpriced'}:${marketFiat}:${windowSecs}:${bitcoinUnit}`
}

function isAllChartWindow(windowSecs: number): boolean {
  return windowSecs < 0
}
