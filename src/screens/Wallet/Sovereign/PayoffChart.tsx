import { useCallback, useMemo, useRef, useState } from 'react'
import { clientBitcoinAt, valueAt, type OptionTerms } from '../../../lib/sovereign/adapter'
import { useTranslation } from '../../../providers/language'
import { Unit } from '../../../lib/types'
import { formatOptionBtc, formatUsdCompact } from './format'

interface PayoffChartProps {
  terms: OptionTerms
  premiumSats: bigint
  spotCents: number | null
  fixCents?: number | null
  unit?: Unit
  compact?: boolean
}

const WIDTH = 360
const HEIGHT = 180
const PAD_L = 12
const PAD_R = 12
const PAD_T = 22
const PAD_B = 26
const SAMPLES = 48

export default function PayoffChart({
  terms,
  premiumSats,
  spotCents,
  fixCents,
  unit = Unit.BTC,
  compact = false,
}: PayoffChartProps) {
  const { t } = useTranslation()
  const svgRef = useRef<SVGSVGElement | null>(null)

  const anchorCents = spotCents && spotCents > 0 ? spotCents : terms.strike
  const minPriceCents = useMemo(() => {
    const lowCandidates = [anchorCents * 0.55, terms.strike * 0.65]
    if (terms.floor > 0) lowCandidates.push(terms.floor * 0.75)
    if (fixCents && fixCents > 0) lowCandidates.push(fixCents * 0.85)
    return Math.max(100, Math.round(Math.min(...lowCandidates)))
  }, [anchorCents, fixCents, terms.floor, terms.strike])

  const maxPriceCents = useMemo(() => {
    const highCandidates = [anchorCents * 1.55, terms.strike * 1.4]
    if (terms.limit > terms.strike) highCandidates.push(terms.limit * 1.25)
    if (fixCents && fixCents > 0) highCandidates.push(fixCents * 1.15)
    return Math.max(minPriceCents + 1000, Math.round(Math.max(...highCandidates)))
  }, [anchorCents, fixCents, minPriceCents, terms.limit, terms.strike])

  const defaultScrub = fixCents && fixCents > 0 ? fixCents : anchorCents
  const [scrubCents, setScrubCents] = useState<number | null>(null)
  const activeCents = scrubCents ?? defaultScrub

  const curve = useMemo(() => {
    const pts: { priceCents: number; withUsd: number; withoutUsd: number }[] = []
    for (let i = 0; i <= SAMPLES; i++) {
      const priceCents = Math.round(minPriceCents + ((maxPriceCents - minPriceCents) * i) / SAMPLES)
      const val = valueAt(terms, premiumSats, priceCents, spotCents ?? undefined)
      pts.push({ priceCents, withUsd: val.with, withoutUsd: val.without })
    }
    let yMin = Number.POSITIVE_INFINITY
    let yMax = Number.NEGATIVE_INFINITY
    for (const p of pts) {
      yMin = Math.min(yMin, p.withUsd, p.withoutUsd)
      yMax = Math.max(yMax, p.withUsd, p.withoutUsd)
    }
    if (!Number.isFinite(yMin) || !Number.isFinite(yMax) || yMax <= yMin) {
      yMin = 0
      yMax = 100
    }
    const padY = (yMax - yMin) * 0.12
    yMin = Math.max(0, yMin - padY)
    yMax += padY

    const xOf = (cents: number) =>
      PAD_L +
      ((Math.max(minPriceCents, Math.min(maxPriceCents, cents)) - minPriceCents) / (maxPriceCents - minPriceCents)) *
        (WIDTH - PAD_L - PAD_R)
    const yOf = (usd: number) => HEIGHT - PAD_B - ((usd - yMin) / (yMax - yMin)) * (HEIGHT - PAD_T - PAD_B)

    const withPath = pts
      .map((p, idx) => `${idx === 0 ? 'M' : 'L'}${xOf(p.priceCents).toFixed(1)},${yOf(p.withUsd).toFixed(1)}`)
      .join(' ')
    const withoutPath = pts
      .map((p, idx) => `${idx === 0 ? 'M' : 'L'}${xOf(p.priceCents).toFixed(1)},${yOf(p.withoutUsd).toFixed(1)}`)
      .join(' ')
    const areaPath = `${withPath} L${xOf(maxPriceCents).toFixed(1)},${(HEIGHT - PAD_B).toFixed(1)} L${xOf(minPriceCents).toFixed(1)},${(HEIGHT - PAD_B).toFixed(1)} Z`

    return { withPath, withoutPath, areaPath, xOf, yOf }
  }, [maxPriceCents, minPriceCents, premiumSats, spotCents, terms])

  const updateFromClientX = useCallback(
    (clientX: number) => {
      const svg = svgRef.current
      if (!svg) return
      const rect = svg.getBoundingClientRect()
      if (rect.width <= 0) return
      const rel = Math.max(
        0,
        Math.min(
          1,
          (clientX - rect.left - (PAD_L / WIDTH) * rect.width) / (((WIDTH - PAD_L - PAD_R) / WIDTH) * rect.width),
        ),
      )
      const next = Math.round(minPriceCents + rel * (maxPriceCents - minPriceCents))
      setScrubCents(next)
    },
    [maxPriceCents, minPriceCents],
  )

  const handleKeyDown = (e: React.KeyboardEvent<SVGSVGElement>) => {
    const step = Math.max(100, Math.round((maxPriceCents - minPriceCents) / 24))
    if (e.key === 'ArrowRight') {
      e.preventDefault()
      setScrubCents(Math.min(maxPriceCents, activeCents + step))
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault()
      setScrubCents(Math.max(minPriceCents, activeCents - step))
    }
  }

  const activeVal = valueAt(terms, premiumSats, activeCents, spotCents ?? undefined)
  const activeBtc = clientBitcoinAt(terms, premiumSats, activeCents)
  const deltaUsd = activeVal.with - activeVal.without
  const activeX = curve.xOf(activeCents)
  const activeY = curve.yOf(activeVal.with)
  const strikeX = curve.xOf(terms.strike)
  const spotX = spotCents ? curve.xOf(spotCents) : null
  const fixX = fixCents ? curve.xOf(fixCents) : null

  return (
    <div
      className={compact ? 'sovereign-chart sovereign-chart--compact' : 'sovereign-chart'}
      data-testid='sovereign-payoff-chart'
    >
      <div className='sovereign-chart__readout'>
        <div>
          <span className='sovereign-chart__readout-label'>
            {fixCents && scrubCents === null ? t('sovereign.chartFixingLabel') : t('sovereign.chartAtPrice')}
          </span>
          <strong className='sovereign-chart__readout-price' data-testid='sovereign-chart-price'>
            {formatUsdCompact(activeCents / 100)}
          </strong>
        </div>
        <div className='text-right'>
          <strong className='sovereign-chart__readout-val' data-testid='sovereign-chart-value'>
            {formatOptionBtc(activeBtc, unit)}
          </strong>
          <span className='sovereign-chart__readout-sub'>
            {formatUsdCompact(activeVal.with)} ({deltaUsd >= 0 ? '+' : '−'}
            {formatUsdCompact(Math.abs(deltaUsd))} {t('sovereign.chartVsHold')})
          </span>
        </div>
      </div>

      <svg
        ref={svgRef}
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
        className='sovereign-chart__svg'
        role='slider'
        tabIndex={0}
        aria-label={t('sovereign.chartAriaLabel')}
        aria-valuemin={Math.round(minPriceCents / 100)}
        aria-valuemax={Math.round(maxPriceCents / 100)}
        aria-valuenow={Math.round(activeCents / 100)}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture?.(e.pointerId)
          updateFromClientX(e.clientX)
        }}
        onPointerMove={(e) => {
          if (e.buttons > 0 || e.pointerType === 'touch') updateFromClientX(e.clientX)
        }}
        onKeyDown={handleKeyDown}
      >
        <path d={curve.areaPath} className='sovereign-chart__area' />
        <line
          x1={PAD_L}
          y1={HEIGHT - PAD_B}
          x2={WIDTH - PAD_R}
          y2={HEIGHT - PAD_B}
          className='sovereign-chart__baseline'
        />
        <line x1={strikeX} y1={PAD_T} x2={strikeX} y2={HEIGHT - PAD_B} className='sovereign-chart__strike' />
        {spotX !== null ? (
          <line x1={spotX} y1={PAD_T} x2={spotX} y2={HEIGHT - PAD_B} className='sovereign-chart__spot' />
        ) : null}
        {fixX !== null ? (
          <line x1={fixX} y1={PAD_T} x2={fixX} y2={HEIGHT - PAD_B} className='sovereign-chart__fix' />
        ) : null}
        <path d={curve.withoutPath} className='sovereign-chart__hold' />
        <path d={curve.withPath} className='sovereign-chart__curve' />
        <line x1={activeX} y1={PAD_T} x2={activeX} y2={HEIGHT - PAD_B} className='sovereign-chart__cursor' />
        <circle cx={activeX} cy={activeY} r='6' className='sovereign-chart__halo' />
        <circle cx={activeX} cy={activeY} r='3.5' className='sovereign-chart__dot' />
        <text x={PAD_L} y={HEIGHT - 8} className='sovereign-chart__axis'>
          {formatUsdCompact(minPriceCents / 100)}
        </text>
        <text x={strikeX} y={13} textAnchor='middle' className='sovereign-chart__axis'>
          {formatUsdCompact(terms.strike / 100)}
        </text>
        <text x={WIDTH - PAD_R} y={HEIGHT - 8} textAnchor='end' className='sovereign-chart__axis'>
          {formatUsdCompact(maxPriceCents / 100)}
        </text>
      </svg>

      <div className='sovereign-chart__legend'>
        <span className='sovereign-chart__legend-item'>
          <span className='sovereign-chart__swatch sovereign-chart__swatch--brand' />
          {t('sovereign.chartWithOption')}
        </span>
        <span className='sovereign-chart__legend-item'>
          <span className='sovereign-chart__swatch sovereign-chart__swatch--hold' />
          {t('sovereign.chartHoldBtc')}
        </span>
      </div>
    </div>
  )
}
