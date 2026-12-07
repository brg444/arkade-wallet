import { useCallback, useContext, useEffect, useRef, useState } from 'react'
import DesktopSidePanel from '../../../components/DesktopSidePanel'
import Header from '../../../components/Header'
import Glyph from '../../../icons/Glyph'
import { useIsDesktop } from '../../../hooks/useIsDesktop'
import { useSovereign } from '../../../hooks/useSovereign'
import { hapticLight } from '../../../lib/haptics'
import type { FlowPicks, OptionFlow } from '../../../lib/sovereign/adapter'
import { setEarnProtectTab, useEarnProtectTab } from '../../../lib/sovereign/tab'
import { NavigationContext, holdBackLayer } from '../../../providers/navigation'
import Checkout from './Checkout'
import Composer from './Composer'
import { useOptionsTranslation } from './english'
import HowSheet from './HowSheet'
import PositionDetail from './PositionDetail'
import PositionsList from './PositionsList'
import { defaultPicks, type DealSnapshot } from './model'

type View =
  | { name: 'hub' }
  | { name: 'deal'; snapshot: DealSnapshot }
  | { name: 'positions' }
  | { name: 'position'; rfqId: string }

/**
 * Earn (Sell your upside, Sell downside protection) and Protect, each one sentence
 * whose terms you change in place, with what it pays or costs under it; then the
 * deal, a firm price from the desk, and the positions they open.
 */
export default function Sovereign() {
  const { goBack } = useContext(NavigationContext)
  const { t } = useOptionsTranslation()
  const sov = useSovereign()
  const { config, spotCents, surface, positions, activeCount, refreshPositions } = sov
  const desktop = useIsDesktop()

  const tab = useEarnProtectTab()
  const [earnFlow, setEarnFlow] = useState<'cap' | 'carry'>('cap')
  const [view, setView] = useState<View>({ name: 'hub' })
  const [picks, setPicks] = useState<Record<OptionFlow, FlowPicks>>(() => ({
    cap: defaultPicks('cap', config.profile.collateralMin),
    carry: defaultPicks('carry', config.profile.collateralMin),
    protect: defaultPicks('protect', config.profile.collateralMin),
  }))
  const [howOpen, setHowOpen] = useState(false)
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000))
  const flow: OptionFlow = tab === 'protect' ? 'protect' : earnFlow

  // switching between Earn and Protect, here or from the sidebar, starts from its sentence
  const shownTab = useRef(tab)
  useEffect(() => {
    if (shownTab.current === tab) return
    shownTab.current = tab
    setView({ name: 'hub' })
  }, [tab])

  useEffect(() => {
    const id = setInterval(() => setNowSec(Math.floor(Date.now() / 1000)), 1_000)
    return () => clearInterval(id)
  }, [])

  useEffect(() => {
    if (view.name === 'positions' || view.name === 'position') void refreshPositions()
  }, [refreshPositions, view.name])

  const back = useCallback((): boolean => {
    // a desktop window opened the position over the hub, so closing it lands back there
    if (view.name === 'position') return (setView(desktop ? { name: 'hub' } : { name: 'positions' }), true)
    if (view.name === 'positions' || view.name === 'deal') return (setView({ name: 'hub' }), true)
    return false
  }, [view, desktop])

  // The hardware and browser Back step through the screens before leaving Options.
  const backRef = useRef(back)
  backRef.current = back
  const inside = view.name !== 'hub'
  useEffect(() => {
    if (!inside) return
    return holdBackLayer(() => {
      backRef.current()
    })
  }, [inside])

  const openPosition = view.name === 'position' ? positions.find((p) => p.rfqId === view.rfqId) : undefined
  const positionDetail = openPosition ? (
    <PositionDetail
      position={openPosition}
      spotCents={spotCents}
      nowSec={nowSec}
      onBack={() => setView(desktop ? { name: 'hub' } : { name: 'positions' })}
      onCancel={sov.cancelPosition}
      onSettle={sov.settlePosition}
      onRefundVoid={sov.refundVoidPosition}
      onReboard={sov.reboardPosition}
      onForget={sov.forgetPosition}
    />
  ) : null

  const checkout =
    view.name === 'deal' ? (
      <Checkout
        snapshot={view.snapshot}
        rfqReady={config.rfqReady}
        addressError={sov.addressError}
        nowSec={nowSec}
        onChange={() => setView({ name: 'hub' })}
        onRequestQuotes={sov.requestQuotes}
        onFundQuote={sov.fundQuote}
        onFunded={(pos) => setView({ name: 'position', rfqId: pos.rfqId })}
      />
    ) : null

  if (!desktop) {
    if (view.name === 'positions') {
      return (
        <PositionsList
          positions={positions}
          spotCents={spotCents}
          nowSec={nowSec}
          onBack={() => setView({ name: 'hub' })}
          onSelect={(pos) => setView({ name: 'position', rfqId: pos.rfqId })}
        />
      )
    }
    if (positionDetail) return positionDetail
    if (checkout) return checkout
  }

  const positionsButton = (
    <span className='predict-positions-icon'>
      <Glyph name='lines' size={22} strokeWidth={2} />
      {activeCount > 0 ? <span className='predict-positions-icon__count'>{activeCount}</span> : null}
    </span>
  )

  const composer = (
    <Composer
      tab={tab}
      flow={flow}
      picks={picks[flow]}
      config={config}
      spotCents={spotCents}
      surface={surface}
      surfaceUnavailable={sov.surfaceUnavailable}
      nowSec={nowSec}
      desktop={desktop}
      onTab={setEarnProtectTab}
      onFlow={setEarnFlow}
      onPicks={(next) => setPicks((prev) => ({ ...prev, [flow]: next }))}
      onReview={(snapshot) => setView({ name: 'deal', snapshot })}
      onHow={() => setHowOpen(true)}
    />
  )

  return (
    <>
      <Header
        text={tab === 'earn' ? t('sovereign.tabEarn') : t('sovereign.tabProtect')}
        back={() => {
          if (!back()) goBack()
        }}
        auxIcon={desktop ? undefined : positionsButton}
        auxAriaLabel={desktop ? undefined : t('sovereign.positionsAria', { count: activeCount })}
        auxFunc={() => {
          hapticLight()
          setView({ name: 'positions' })
        }}
      />
      {desktop ? (
        <div className='sovereign-desk'>
          <div className='sovereign-desk__main'>{composer}</div>
          <aside className='sovereign-desk__side'>
            <PositionsList
              embedded
              positions={positions}
              spotCents={spotCents}
              nowSec={nowSec}
              onBack={() => setView({ name: 'hub' })}
              onSelect={(pos) => setView({ name: 'position', rfqId: pos.rfqId })}
            />
          </aside>
        </div>
      ) : (
        composer
      )}

      {/* a desktop window opens the deal and a position as a panel over the composer */}
      {desktop && checkout ? (
        <DesktopSidePanel
          label={t('sovereign.yourDeal')}
          onClose={() => setView({ name: 'hub' })}
          testId='sovereign-deal-panel'
        >
          {checkout}
        </DesktopSidePanel>
      ) : null}
      {desktop && positionDetail ? (
        <DesktopSidePanel
          label={t('sovereign.positionsTitle')}
          onClose={() => setView({ name: 'hub' })}
          testId='sovereign-position-panel'
        >
          {positionDetail}
        </DesktopSidePanel>
      ) : null}

      <HowSheet isOpen={howOpen} onClose={() => setHowOpen(false)} />
    </>
  )
}
