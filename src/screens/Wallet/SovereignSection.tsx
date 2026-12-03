import { toXOnlySignerHex } from '@arkade-os/sdk'
import { useContext, useEffect, useMemo, useState } from 'react'
import Glyph from '../../icons/Glyph'
import { hapticLight } from '../../lib/haptics'
import {
  isActiveSovereignPosition,
  isSovereignEnabled,
  normalizeSovereignNetwork,
  readSovereignPositions,
  subscribeSovereignPositions,
} from '../../lib/sovereign/storage'
import { AspContext } from '../../providers/asp'
import { useTranslation } from '../../providers/language'
import { NavigationContext, Pages } from '../../providers/navigation'
import { WalletContext } from '../../providers/wallet'
import { formatApy } from './Sovereign/format'

/**
 * Home's entry card into Sovereign Options (below PredictSection).
 * Never opens Arkade/Nostr sockets and never runs 30s polling: reads active count
 * from localStorage and loads one cached 5-minute TTL Deribit preview lazily.
 */
export default function SovereignSection() {
  const { aspInfo } = useContext(AspContext)
  const { wallet } = useContext(WalletContext)
  const { navigate } = useContext(NavigationContext)
  const { t } = useTranslation()

  const enabled = isSovereignEnabled(aspInfo.network)
  const networkId = normalizeSovereignNetwork(aspInfo.network)
  const signerPubkey = useMemo(() => {
    if (!wallet.pubkey) return ''
    try {
      return toXOnlySignerHex(wallet.pubkey).toLowerCase()
    } catch {
      return ''
    }
  }, [wallet.pubkey])

  const [activeCount, setActiveCount] = useState(0)
  const [apyRange, setApyRange] = useState<{ lo: number; hi: number } | null>(null)

  useEffect(() => {
    if (!enabled || !signerPubkey) {
      setActiveCount(0)
      return
    }
    const sync = () => {
      const list = readSovereignPositions(networkId, signerPubkey)
      setActiveCount(list.filter(isActiveSovereignPosition).length)
    }
    sync()
    return subscribeSovereignPositions(sync)
  }, [enabled, networkId, signerPubkey])

  useEffect(() => {
    if (!enabled) return
    let active = true
    void import('../../lib/sovereign/adapter')
      .then(({ fetchCachedDeribitPreview }) => fetchCachedDeribitPreview())
      .then((snap) => {
        if (!active) return
        if (snap.earnApyLo != null && snap.earnApyHi != null) {
          setApyRange({ lo: snap.earnApyLo, hi: snap.earnApyHi })
        }
      })
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [enabled])

  if (!enabled) return null

  const open = () => {
    hapticLight()
    navigate(Pages.Sovereign)
  }

  const subtitle = apyRange
    ? t('sovereign.homeSubtitleRange', { lo: formatApy(apyRange.lo), hi: formatApy(apyRange.hi) })
    : t('sovereign.homeSubtitleFallback')

  return (
    <section className='home-section'>
      <div className='home-section__header'>
        <button type='button' className='predict-home__heading' onClick={open}>
          <h2 className='home-section-label'>{t('sovereign.homeTitle')}</h2>
          <Glyph name='chevronRight' size={18} strokeWidth={2} />
        </button>
      </div>
      <button type='button' className='sovereign-home focusable' onClick={open} data-testid='home-action-sovereign'>
        <span className='sovereign-home__icon' aria-hidden='true'>
          <Glyph name='options' size={20} strokeWidth={2} />
        </span>
        <span className='flex min-w-0 flex-1 flex-col gap-0.5 text-left'>
          <span className='sovereign-home__title'>{t('sovereign.homeCardTitle')}</span>
          <span className='sovereign-note' data-testid='home-sovereign-line'>
            {subtitle}
          </span>
        </span>
        {activeCount > 0 ? (
          <span className='sovereign-pill sovereign-pill--brand' data-testid='home-sovereign-active'>
            {activeCount}
          </span>
        ) : (
          <Glyph name='chevronRight' size={18} strokeWidth={2} className='text-[var(--ink-3)]' />
        )}
      </button>
    </section>
  )
}
