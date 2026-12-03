import { useMemo } from 'react'
import Glyph from '../../../icons/Glyph'
import { hapticLight } from '../../../lib/haptics'
import {
  AMOUNTS,
  CAPS,
  LIMITS,
  TENORS,
  UW_STRIKES,
  yieldRange,
  type FlowPicks,
  type SurfacePoint,
} from '../../../lib/sovereign/adapter'
import { useTranslation } from '../../../providers/language'
import { formatApy } from './format'

interface EarnPickerProps {
  spotCents: number | null
  surface: SurfacePoint[] | null
  defaultAmount: bigint
  onPick: (flow: 'cap' | 'carry') => void
}

export default function EarnPicker({ spotCents, surface, defaultAmount, onPick }: EarnPickerProps) {
  const { t } = useTranslation()

  const ranges = useMemo(() => {
    if (!spotCents || !surface || surface.length === 0) return { cap: null, carry: null }
    const now = Math.floor(Date.now() / 1000)
    const base: FlowPicks = {
      amount: defaultAmount || AMOUNTS[0] || 1_000_000n,
      days: TENORS[1] ?? 30,
      near: CAPS[1] ?? 10,
      far: LIMITS[1] ?? 30,
    }
    const ctx = { spot: spotCents, points: surface, now }
    return {
      cap: yieldRange('cap', base, ctx),
      carry: yieldRange('carry', { ...base, near: UW_STRIKES[1] ?? 10 }, ctx),
    }
  }, [defaultAmount, spotCents, surface])

  const formatRange = (r: { lo: number; hi: number } | null) =>
    r ? t('sovereign.apyRange', { lo: formatApy(r.lo), hi: formatApy(r.hi) }) : t('sovereign.apyEstimatePending')

  return (
    <div className='sovereign-picker'>
      <p className='sovereign-picker__lead'>{t('sovereign.earnLead')}</p>

      <div className='sovereign-cards'>
        <button
          type='button'
          className='sovereign-choice focusable'
          data-testid='sovereign-pick-cap'
          onClick={() => {
            hapticLight()
            onPick('cap')
          }}
        >
          <div className='sovereign-choice__head'>
            <span className='sovereign-choice__title'>{t('sovereign.capTitle')}</span>
            <span className='sovereign-pill sovereign-pill--brand'>{formatRange(ranges.cap)}</span>
          </div>
          <p className='sovereign-choice__body'>{t('sovereign.capDesc')}</p>
          <span className='sovereign-choice__cta'>
            {t('sovereign.chooseTerms')}
            <Glyph name='chevronRight' size={16} strokeWidth={2} />
          </span>
        </button>

        <button
          type='button'
          className='sovereign-choice focusable'
          data-testid='sovereign-pick-carry'
          onClick={() => {
            hapticLight()
            onPick('carry')
          }}
        >
          <div className='sovereign-choice__head'>
            <span className='sovereign-choice__title'>{t('sovereign.carryTitle')}</span>
            <span className='sovereign-pill sovereign-pill--brand'>{formatRange(ranges.carry)}</span>
          </div>
          <p className='sovereign-choice__body'>{t('sovereign.carryDesc')}</p>
          <span className='sovereign-choice__cta'>
            {t('sovereign.chooseTerms')}
            <Glyph name='chevronRight' size={16} strokeWidth={2} />
          </span>
        </button>
      </div>

      <div className='sovereign-guarantees'>
        <span>{t('sovereign.guaranteeNoCustody')}</span>
        <span>·</span>
        <span>{t('sovereign.guaranteeNoLiquidation')}</span>
        <span>·</span>
        <span>{t('sovereign.guaranteeKeylessSettle')}</span>
      </div>
    </div>
  )
}
