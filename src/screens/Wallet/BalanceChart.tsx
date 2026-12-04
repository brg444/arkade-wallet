import { useContext, useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { balanceHistory, type BalancePoint, type PricePoint } from '../../lib/balanceHistory'
import { fetchBtcUsdHistory, type PriceSpan } from '../../lib/priceHistory'
import { formatBitcoinAmountParts, prettyFiatAmount } from '../../lib/format'
import { Currencies, Unit } from '../../lib/types'
import { ConfigContext } from '../../providers/config'
import { FiatContext } from '../../providers/fiat'
import { WalletContext } from '../../providers/wallet'
import { useTranslation } from '../../providers/language'

type Range = '1w' | '1m' | '3m' | '1y' | 'all'
const RANGES: Range[] = ['1w', '1m', '3m', '1y', 'all']
const DAY_MS = 86_400_000
const SPAN: Record<Range, PriceSpan> = { '1w': '1m', '1m': '1m', '3m': '1y', '1y': '1y', all: 'all' }
const WINDOW_MS: Record<Range, number> = {
  '1w': 7 * DAY_MS,
  '1m': 30 * DAY_MS,
  '3m': 90 * DAY_MS,
  '1y': 365 * DAY_MS,
  all: Infinity,
}
const PAD_Y = 10
/** How many points a chart in Bitcoin draws: it needs moments, not prices. */
const STEPS = 180

/** Evenly spaced moments from `from` to now, each carrying a stand-in price so the balance walk can use them. */
const moments = (from: number, now: number): PricePoint[] =>
  Array.from({ length: STEPS + 1 }, (_, i) => [from + ((now - from) * i) / STEPS, 1] as PricePoint)

/**
 * Desktop Home's chart of the Bitcoin account over time: what it held at each
 * point, valued at Bitcoin's price then (Deribit's BTC/USD index, turned into
 * the wallet's currency at today's rate). It hides its figures with the balance.
 *
 * `priced` says the wallet may ask Deribit for that history, which it already
 * does only where Predict or Options run. Without it, or when the wallet counts
 * in Bitcoin, the chart shows the Bitcoin held and asks no one.
 */
export default function BalanceChart({ priced = false }: { priced?: boolean }) {
  const { config } = useContext(ConfigContext)
  const { toFiat, toFiatAmount } = useContext(FiatContext)
  const { balance, txs } = useContext(WalletContext)
  const { t, language } = useTranslation()
  const [range, setRange] = useState<Range>('1m')
  const [prices, setPrices] = useState<{ span: PriceSpan; points: [number, number][] } | null>(null)
  const [failed, setFailed] = useState(false)
  const [hover, setHover] = useState<number | null>(null)
  const box = useRef<HTMLDivElement | null>(null)
  const [size, setSize] = useState({ w: 640, h: 200 })

  useEffect(() => {
    const el = box.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect
      if (width > 0 && height > 0) setSize({ w: Math.round(width), h: Math.round(height) })
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const inBitcoin = config.currency === Currencies.BTC || !priced

  useEffect(() => {
    setFailed(false)
    if (inBitcoin) return
    const controller = new AbortController()
    fetchBtcUsdHistory(SPAN[range], controller.signal)
      .then((points) => setPrices({ span: SPAN[range], points }))
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true)
      })
    return () => controller.abort()
  }, [range, inBitcoin])

  // the index is in dollars; other currencies take today's exchange rate
  const usdPerBtc = toFiatAmount(1e8, Currencies.USD)
  const rate = !inBitcoin && usdPerBtc > 0 ? toFiat(1e8) / usdPerBtc : 1

  // the prices this range needs are in hand, or none are needed
  const ready = inBitcoin || (prices !== null && prices.span === SPAN[range])
  const series: BalancePoint[] = useMemo(() => {
    if (!ready) return []
    const now = Date.now()
    const firstTx = txs.reduce((min, tx) => (tx.createdAt ? Math.min(min, tx.createdAt * 1000) : min), now)
    // All reaches back to the first row, and never less than a week, so a new wallet still has a line
    const from = range === 'all' ? Math.min(firstTx - DAY_MS, now - WINDOW_MS['1w']) : now - WINDOW_MS[range]
    const points = inBitcoin ? moments(from, now) : (prices?.points ?? []).filter(([at]) => at >= from)
    return balanceHistory(txs, balance, points)
  }, [ready, inBitcoin, prices, range, txs, balance])
  // a pointer resting on the plot while the series shortens points past its end
  const at = hover !== null && hover < series.length ? hover : null

  const valueOf = (p: BalancePoint) => (inBitcoin ? p.sats : p.usd * rate)
  const money = (value: number) =>
    inBitcoin
      ? Object.values(
          formatBitcoinAmountParts(value, config.unit, { maximumFractionDigits: config.unit === Unit.SATS ? 0 : 8 }),
        )
          .filter(Boolean)
          .join(' ')
      : prettyFiatAmount(value, config.currency, { maximumFractionDigits: 2, minimumFractionDigits: 2 })
  const day = (at: number) =>
    new Date(at).toLocaleDateString(
      language,
      range === 'all' || range === '1y' ? { month: 'short', year: 'numeric' } : { month: 'short', day: 'numeric' },
    )

  const values = series.map(valueOf)
  const lo = values.length ? Math.min(...values) : 0
  const hi = values.length ? Math.max(...values) : 1
  const span = hi - lo || Math.max(1, hi)
  const x = (i: number) => (series.length < 2 ? 0 : (i / (series.length - 1)) * size.w)
  const y = (v: number) => PAD_Y + (1 - (v - lo) / span) * (size.h - 2 * PAD_Y)
  const line = values.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)} ${y(v).toFixed(1)}`).join(' ')
  const area = values.length > 1 ? `${line} L${size.w} ${size.h} L0 ${size.h} Z` : ''
  // an account that has held nothing in the range has no change to report
  const change = values.length > 1 && values.some((v) => v !== 0) ? values[values.length - 1] - values[0] : null
  const shown = config.showBalance

  const onMove = (event: PointerEvent<HTMLDivElement>) => {
    if (series.length < 2) return
    const rect = event.currentTarget.getBoundingClientRect()
    const i = Math.round(((event.clientX - rect.left) / rect.width) * (series.length - 1))
    setHover(Math.max(0, Math.min(series.length - 1, i)))
  }
  // the arrow keys walk the line a step at a time, Home and End jump to its ends
  const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (series.length < 2) return
    const last = series.length - 1
    const step = Math.max(1, Math.round(series.length / 40))
    const from = at ?? last
    const next =
      event.key === 'ArrowLeft'
        ? from - step
        : event.key === 'ArrowRight'
          ? from + step
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? last
              : null
    if (next === null) return
    event.preventDefault()
    setHover(Math.max(0, Math.min(last, next)))
  }

  // five dates along the axis, keyed by where they sit since a short series repeats them
  const ticks =
    series.length > 1
      ? [0, 0.25, 0.5, 0.75, 1].map((f) => ({ f, at: series[Math.round(f * (series.length - 1))].at }))
      : []
  const short: Record<Range, string> = {
    '1w': t('wallet.chartRange1w'),
    '1m': t('wallet.chartRange1m'),
    '3m': t('wallet.chartRange3m'),
    '1y': t('wallet.chartRange1y'),
    all: t('wallet.chartRangeAll'),
  }
  const changeText = (amount: string) =>
    range === '1w'
      ? t('wallet.chartChange1w', { amount })
      : range === '1m'
        ? t('wallet.chartChange1m', { amount })
        : range === '3m'
          ? t('wallet.chartChange3m', { amount })
          : range === '1y'
            ? t('wallet.chartChange1y', { amount })
            : t('wallet.chartChangeAll', { amount })

  return (
    <section className='balance-chart' aria-label={t('wallet.bitcoinAccountChart')}>
      <div className='balance-chart__head'>
        <div className='balance-chart__readout' aria-live='polite'>
          <span className='balance-chart__label'>{t('wallet.bitcoinAccount')}</span>
          {at !== null ? (
            <span className='balance-chart__value'>
              <b>{shown ? money(values[at]) : '••••'}</b> {day(series[at].at)}
            </span>
          ) : null}
          {at === null && change !== null && shown ? (
            <span className={change >= 0 ? 'balance-chart__change balance-chart__change--up' : 'balance-chart__change'}>
              {changeText(`${change >= 0 ? '+' : '−'}${money(Math.abs(change))}`)}
            </span>
          ) : null}
        </div>
        <div className='balance-chart__ranges' role='radiogroup' aria-label={t('wallet.chartRangeLabel')}>
          {RANGES.map((r) => (
            <button
              key={r}
              type='button'
              role='radio'
              aria-checked={range === r}
              className='balance-chart__range'
              data-testid={`balance-chart-range-${r}`}
              onClick={() => {
                setHover(null)
                setRange(r)
              }}
            >
              {short[r]}
            </button>
          ))}
        </div>
      </div>
      <div
        ref={box}
        className='balance-chart__plot'
        onPointerMove={onMove}
        onPointerLeave={() => setHover(null)}
        tabIndex={series.length > 1 ? 0 : undefined}
        aria-label={series.length > 1 ? t('wallet.bitcoinAccountChartKeys') : undefined}
        onKeyDown={onKey}
        onFocus={() => series.length > 1 && setHover(series.length - 1)}
        onBlur={() => setHover(null)}
        data-testid='balance-chart-plot'
      >
        {series.length > 1 ? (
          <svg width={size.w} height={size.h} role='img' aria-label={t('wallet.bitcoinAccountChart')}>
            <path d={`M0 ${size.h / 2}H${size.w}`} className='balance-chart__grid' />
            <path d={area} className='balance-chart__area' />
            <path d={line} className='balance-chart__line' />
            {at !== null ? (
              <>
                <path d={`M${x(at)} 0V${size.h}`} className='balance-chart__cursor' />
                <circle cx={x(at)} cy={y(values[at])} r={4.5} className='balance-chart__dot' />
              </>
            ) : null}
          </svg>
        ) : (
          <p className='balance-chart__empty'>
            {failed ? t('wallet.chartUnavailable') : ready ? t('wallet.chartNoHistory') : t('common.loading')}
          </p>
        )}
      </div>
      <div className='balance-chart__axis' aria-hidden='true'>
        {ticks.map((tick) => (
          <span key={tick.f}>{day(tick.at)}</span>
        ))}
      </div>
    </section>
  )
}
