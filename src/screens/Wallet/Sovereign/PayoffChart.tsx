import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { clientBitcoinAt, valueAt, type OptionTerms } from '../../../lib/sovereign/adapter'
import { Unit } from '../../../lib/types'
import { useOptionsTranslation } from './english'
import { formatOptionBtc, formatUsdCompact, formatUsdCents } from './format'
import { safely } from './model'

interface PayoffChartProps {
  terms: OptionTerms
  premiumSats: bigint
  spotCents: number | null
  fixCents?: number | null
  unit?: Unit
  /** Grow to fill the height its screen has left, as Predict's chart does on a phone. */
  fill?: boolean
}

const PAD_TOP = 30
const PAD_BOTTOM = 26
const SAMPLES = 64
const TAG_W = 84

/**
 * What the position is worth on the expiry date against what the price ends at,
 * drawn the way Predict draws its market: the contract in ink, simply holding as
 * a dashed rule, and the prices where the contract does better tinted. Dragging,
 * or the arrow keys, read off any price; it starts at today's price, or the fixing
 * once there is one.
 */
export default function PayoffChart({
  terms,
  premiumSats,
  spotCents,
  fixCents,
  unit = Unit.BTC,
  fill = false,
}: PayoffChartProps) {
  const { t } = useOptionsTranslation()
  const box = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ w: 0, h: 0 })
  const [scrub, setScrub] = useState<number | null>(null)

  useEffect(() => {
    const el = box.current
    if (!el) return
    const measure = () => setSize({ w: el.clientWidth, h: el.clientHeight })
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const anchor = spotCents && spotCents > 0 ? spotCents : terms.strike
  const [lo, hi] = useMemo(() => {
    const low = [anchor * 0.6, terms.strike * 0.7]
    if (terms.floor > 0) low.push(terms.floor * 0.8)
    if (fixCents) low.push(fixCents * 0.9)
    const high = [anchor * 1.4, terms.strike * 1.3]
    if (fixCents) high.push(fixCents * 1.1)
    // whole thousands of dollars at the ends, so the axis reads cleanly
    const a = Math.max(100_000, Math.floor(Math.min(...low) / 100_000) * 100_000)
    return [a, Math.max(a + 100_000, Math.ceil(Math.max(...high) / 100_000) * 100_000)]
  }, [anchor, fixCents, terms.floor, terms.strike])

  const at = Math.min(hi, Math.max(lo, scrub ?? (fixCents && fixCents > 0 ? fixCents : anchor)))
  const premiumSpot = spotCents ?? undefined

  const curve = useMemo(() => {
    const pts = safely(
      () =>
        Array.from({ length: SAMPLES + 1 }, (_, i) => {
          const price = lo + ((hi - lo) * i) / SAMPLES
          const v = valueAt(terms, premiumSats, price, premiumSpot)
          return { price, with: v.with, without: v.without }
        }),
      [] as { price: number; with: number; without: number }[],
    )
    let min = Math.min(...pts.flatMap((p) => [p.with, p.without]))
    let max = Math.max(...pts.flatMap((p) => [p.with, p.without]))
    if (!Number.isFinite(min) || !Number.isFinite(max) || max <= min) {
      min = 0
      max = 1
    }
    const pad = (max - min) * 0.08
    return { pts, min: Math.max(0, min - pad), max: max + pad }
  }, [hi, lo, premiumSats, premiumSpot, terms])

  const read = useCallback(
    (clientX: number) => {
      const el = box.current
      if (!el) return
      const rect = el.getBoundingClientRect()
      if (rect.width <= 0) return
      const rel = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width))
      setScrub(Math.round((lo + rel * (hi - lo)) / 10_000) * 10_000)
    },
    [hi, lo],
  )

  const onKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const step = Math.max(10_000, Math.round((hi - lo) / 40 / 10_000) * 10_000)
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
      e.preventDefault()
      setScrub(Math.min(hi, at + step))
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
      e.preventDefault()
      setScrub(Math.max(lo, at - step))
    } else if (e.key === 'Home') {
      e.preventDefault()
      setScrub(null)
    }
  }

  const value = safely(() => valueAt(terms, premiumSats, at, premiumSpot), { with: 0, without: 0 })
  const btc = safely(() => clientBitcoinAt(terms, premiumSats, at), 0n)
  const diff = value.with - value.without
  const { w, h } = size

  // terms the payoff cannot price draw nothing rather than a broken chart
  if (curve.pts.length === 0) return null

  let body: JSX.Element | null = null
  if (w > 0 && h > 0) {
    const bottom = h - PAD_BOTTOM
    const x = (price: number) => ((price - lo) / (hi - lo)) * w
    const y = (usd: number) => PAD_TOP + ((curve.max - usd) / (curve.max - curve.min)) * (bottom - PAD_TOP)
    const path = (key: 'with' | 'without') =>
      curve.pts.map((p, i) => `${i ? 'L' : 'M'}${x(p.price).toFixed(1)},${y(p[key]).toFixed(1)}`).join(' ')
    const bands: { from: number; to: number }[] = []
    for (let i = 0; i < curve.pts.length; i++) {
      const p = curve.pts[i]!
      const ahead = p.with > p.without + 0.5
      const last = bands[bands.length - 1]
      if (ahead && last && last.to === i - 1) last.to = i
      else if (ahead) bands.push({ from: i, to: i })
    }
    const ax = x(at)
    const ay = y(value.with)
    const marks = [terms.strike, ...(terms.floor > 0 && terms.floor !== terms.strike ? [terms.floor] : [])]
    const tagX = (mx: number) => Math.min(w - TAG_W, Math.max(0, mx - TAG_W / 2))

    body = (
      <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden='true'>
        {bands.map((b) => {
          const x0 = x(curve.pts[b.from]!.price)
          const x1 = x(curve.pts[b.to]!.price)
          return (
            <rect
              key={b.from}
              className='predict-chart__win'
              x={x0}
              y={PAD_TOP}
              width={Math.max(0, x1 - x0)}
              height={bottom - PAD_TOP}
            />
          )
        })}
        {marks.map((m) => (
          <line key={m} className='predict-chart__close' x1={x(m)} x2={x(m)} y1={PAD_TOP} y2={bottom} />
        ))}
        <path className='predict-chart__line sovereign-chart__hold' d={path('without')} />
        <path className='predict-chart__price' d={path('with')} />
        {fixCents ? (
          <line className='sovereign-chart__fix' x1={x(fixCents)} x2={x(fixCents)} y1={PAD_TOP} y2={bottom} />
        ) : null}
        <line className='sovereign-chart__cursor' x1={ax} x2={ax} y1={PAD_TOP} y2={bottom} />
        <circle className='predict-chart__halo' cx={ax} cy={ay} r={9} />
        <circle className='predict-chart__dot' cx={ax} cy={ay} r={4.5} />
        {marks.map((m) => (
          <g key={`tag-${m}`}>
            <rect className='predict-chart__tag' x={tagX(x(m))} y={2} width={TAG_W} height={22} rx={6} />
            <text className='predict-chart__tag-text' x={tagX(x(m)) + TAG_W / 2} y={17} textAnchor='middle'>
              {formatUsdCompact(m / 100)}
            </text>
          </g>
        ))}
        <text className='predict-chart__axis' x={0} y={h - 8}>
          {formatUsdCompact(lo / 100)}
        </text>
        <text className='predict-chart__axis' x={w} y={h - 8} textAnchor='end'>
          {formatUsdCompact(hi / 100)}
        </text>
      </svg>
    )
  }

  return (
    <div
      className={fill ? 'sovereign-chart sovereign-chart--fill' : 'sovereign-chart'}
      data-testid='sovereign-payoff-chart'
    >
      <div className='sovereign-chart__read' aria-live='polite'>
        <span className='sovereign-chart__side'>
          <span className='predict-note'>
            {fixCents && scrub === null ? t('sovereign.chartFixed') : t('sovereign.chartIfEnds')}
          </span>
          <span className='sovereign-chart__price' data-testid='sovereign-chart-price'>
            {formatUsdCents(at)}
          </span>
        </span>
        <span className='sovereign-chart__side sovereign-chart__side--end'>
          <span className='predict-note'>
            {formatUsdCompact(value.with)} ·{' '}
            {t(diff >= 0 ? 'sovereign.chartAhead' : 'sovereign.chartBehind', {
              amount: formatUsdCompact(Math.abs(diff)),
            })}
          </span>
          <span className='sovereign-chart__price' data-testid='sovereign-chart-value'>
            {formatOptionBtc(btc, unit)}
          </span>
        </span>
      </div>
      <div
        ref={box}
        className='sovereign-chart__plot predict-chart'
        role='slider'
        tabIndex={0}
        aria-label={t('sovereign.chartLabel')}
        aria-valuemin={Math.round(lo / 100)}
        aria-valuemax={Math.round(hi / 100)}
        aria-valuenow={Math.round(at / 100)}
        aria-valuetext={formatUsdCents(at)}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture?.(e.pointerId)
          read(e.clientX)
        }}
        onPointerMove={(e) => {
          if (e.buttons > 0 || e.pointerType === 'mouse') read(e.clientX)
        }}
        onPointerLeave={(e) => {
          if (e.pointerType === 'mouse') setScrub(null)
        }}
        onKeyDown={onKey}
      >
        {body}
      </div>
      <p className='sovereign-chart__legend'>
        <span>
          <i className='sovereign-chart__key sovereign-chart__key--with' />
          {t('sovereign.chartWith')}
        </span>
        <span>
          <i className='sovereign-chart__key sovereign-chart__key--hold' />
          {t('sovereign.chartHold')}
        </span>
      </p>
    </div>
  )
}
