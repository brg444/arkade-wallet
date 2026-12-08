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
import { useOptionsTranslation } from './Sovereign/english'
import { NavigationContext, Pages } from '../../providers/navigation'
import { WalletContext } from '../../providers/wallet'
import { formatShare } from './Sovereign/format'
import { setEarnProtectTab, type EarnProtectTab } from '../../lib/sovereign/tab'

/**
 * Home's entries into Earn and Protect (below PredictSection).
 * Never opens Arkade/Nostr sockets and never runs 30s polling: reads active count
 * from localStorage and loads one cached 5-minute TTL Deribit preview lazily.
 */
export default function SovereignSection() {
  const { aspInfo } = useContext(AspContext)
  const { wallet } = useContext(WalletContext)
  const { navigate } = useContext(NavigationContext)
  const { t } = useOptionsTranslation()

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
  const [shareHi, setShareHi] = useState<number | null>(null)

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
    void Promise.all([import('../../lib/sovereign/adapter'), import('./Sovereign/model')])
      .then(async ([adapter, model]) => {
        const snap = await adapter.fetchCachedDeribitPreview()
        if (!active || snap.spotCents === null || !snap.points) return
        const ctx = { spot: snap.spotCents, points: snap.points, now: Math.floor(Date.now() / 1000) }
        const picks = (flow: 'cap' | 'carry') => ({ ...model.defaultPicks(flow, 0n), days: 30 })
        const highs = [
          model.earnShareRange('cap', picks('cap'), ctx)?.hi,
          model.earnShareRange('carry', picks('carry'), ctx)?.hi,
        ].filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0)
        if (highs.length > 0) setShareHi(Math.max(...highs))
      })
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [enabled])

  if (!enabled) return null

  const open = (tab: EarnProtectTab) => {
    hapticLight()
    setEarnProtectTab(tab)
    navigate(Pages.Sovereign)
  }

  const line = shareHi !== null ? t('sovereign.homeLine', { hi: formatShare(shareHi) }) : t('sovereign.homeLineNoRate')

  return (
    <section className='home-section'>
      <div className='home-section__header'>
        <h2 className='home-section-label'>{t('sovereign.title')}</h2>
        {activeCount > 0 ? (
          <span className='predict-tag predict-tag--won' data-testid='home-sovereign-active'>
            {t('sovereign.homeOpen', { count: activeCount })}
          </span>
        ) : null}
      </div>
      {(['earn', 'protect'] as const).map((tab) => (
        <button
          key={tab}
          type='button'
          className='predict-home focusable sovereign-home__row'
          onClick={() => open(tab)}
          data-testid={`home-action-${tab}`}
        >
          <span className='predict-well predict-well--tint' aria-hidden='true'>
            <Glyph name={tab === 'earn' ? 'layers' : 'shield'} size={20} strokeWidth={2} />
          </span>
          <span className='flex min-w-0 flex-1 flex-col gap-0.5 text-left'>
            <span className='predict-home__title'>
              {tab === 'earn' ? t('sovereign.tabEarn') : t('sovereign.tabProtect')}
            </span>
            <span className='predict-note' data-testid={tab === 'earn' ? 'home-sovereign-line' : 'home-protect-line'}>
              {tab === 'earn' ? line : t('sovereign.homeProtectLine')}
            </span>
          </span>
          <Glyph name='chevronRight' size={18} strokeWidth={2} className='sovereign-home__chev' />
        </button>
      ))}
    </section>
  )
}
