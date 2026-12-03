import { useCallback, useContext, useEffect, useRef, useState } from 'react'
import Content from '../../../components/Content'
import Header from '../../../components/Header'
import Padded from '../../../components/Padded'
import Glyph from '../../../icons/Glyph'
import { useSovereign } from '../../../hooks/useSovereign'
import { hapticLight, hapticSubtle } from '../../../lib/haptics'
import {
  AMOUNTS,
  CAPS,
  LIMITS,
  STRIKES,
  TENORS,
  UW_STRIKES,
  type FlowPicks,
  type OptionFlow,
} from '../../../lib/sovereign/adapter'
import { useTranslation } from '../../../providers/language'
import { NavigationContext, holdBackLayer } from '../../../providers/navigation'
import DealView from './DealView'
import EarnPicker from './EarnPicker'
import FirmQuoteSheet from './FirmQuoteSheet'
import HowItWorksSheet from './HowItWorksSheet'
import PositionDetail from './PositionDetail'
import PositionsList from './PositionsList'
import StagedFlow, { type DealSnapshot } from './StagedFlow'

type HubTab = 'earn' | 'protect'

type View =
  | { name: 'hub' }
  | { name: 'flow'; flow: 'cap' | 'carry'; step: number }
  | { name: 'deal'; snapshot: DealSnapshot; fromHubProtect: boolean }
  | { name: 'positions' }
  | { name: 'position'; rfqId: string }

function defaultPicksFor(flow: OptionFlow, minCollateral: bigint): FlowPicks {
  const defaultAmount = AMOUNTS.find((a) => a >= minCollateral) ?? minCollateral
  return {
    amount: defaultAmount,
    days: TENORS[1] ?? 30,
    near: flow === 'cap' ? (CAPS[1] ?? 15) : flow === 'carry' ? (UW_STRIKES[1] ?? 10) : (STRIKES[1] ?? 5),
    far: LIMITS[1] ?? 30,
  }
}

export default function Sovereign() {
  const { goBack } = useContext(NavigationContext)
  const { t } = useTranslation()

  const {
    config,
    addressError,
    spotCents,
    surface,
    surfaceUnavailable,
    positions,
    activeCount,
    refreshPositions,
    requestQuotes,
    fundQuote,
    cancelPosition,
    settlePosition,
    refundVoidPosition,
    reboardPosition,
    forgetPosition,
  } = useSovereign()

  const [tab, setTab] = useState<HubTab>('earn')
  const [view, setView] = useState<View>({ name: 'hub' })
  const [protectStep, setProtectStep] = useState(0)
  const [picksByFlow, setPicksByFlow] = useState<Record<OptionFlow, FlowPicks>>(() => ({
    cap: defaultPicksFor('cap', config.profile.collateralMin),
    carry: defaultPicksFor('carry', config.profile.collateralMin),
    protect: defaultPicksFor('protect', config.profile.collateralMin),
  }))
  const [quoteOpen, setQuoteOpen] = useState(false)
  const [howOpen, setHowOpen] = useState(false)
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000))

  useEffect(() => {
    const id = setInterval(() => setNowSec(Math.floor(Date.now() / 1000)), 1_000)
    return () => clearInterval(id)
  }, [])

  useEffect(() => {
    if (view.name === 'positions' || view.name === 'position') {
      void refreshPositions()
    }
  }, [refreshPositions, view.name])

  const stepBack = useCallback((): boolean => {
    if (view.name === 'position') {
      setView({ name: 'positions' })
      return true
    }
    if (view.name === 'positions') {
      setView({ name: 'hub' })
      return true
    }
    if (view.name === 'deal') {
      if (view.fromHubProtect) {
        setTab('protect')
        setView({ name: 'hub' })
      } else {
        const flow = view.snapshot.flow === 'carry' ? 'carry' : 'cap'
        setView({ name: 'flow', flow, step: flow === 'cap' ? 2 : 3 })
      }
      return true
    }
    if (view.name === 'flow') {
      if (view.step > 0) {
        setView({ ...view, step: view.step - 1 })
      } else {
        setView({ name: 'hub' })
      }
      return true
    }
    if (view.name === 'hub' && tab === 'protect' && protectStep > 0) {
      setProtectStep((s) => Math.max(0, s - 1))
      return true
    }
    return false
  }, [protectStep, tab, view])

  const hasInternalBack = view.name !== 'hub' || (tab === 'protect' && protectStep > 0)
  const stepBackRef = useRef(stepBack)
  stepBackRef.current = stepBack

  // Integrate with arkade-wallet's hardware/browser Back layer stack.
  useEffect(() => {
    if (!hasInternalBack) return
    return holdBackLayer(() => {
      stepBackRef.current()
    })
  }, [hasInternalBack])

  const handleHeaderBack = () => {
    if (!stepBack()) goBack()
  }

  const updatePicks = (flow: OptionFlow, next: FlowPicks) => {
    setPicksByFlow((prev) => ({ ...prev, [flow]: next }))
  }

  if (view.name === 'positions') {
    return (
      <PositionsList
        positions={positions}
        onBack={() => setView({ name: 'hub' })}
        onSelect={(pos) => setView({ name: 'position', rfqId: pos.rfqId })}
      />
    )
  }

  if (view.name === 'position') {
    const found = positions.find((p) => p.rfqId === view.rfqId)
    if (found) {
      return (
        <PositionDetail
          position={found}
          spotCents={spotCents}
          nowSec={nowSec}
          onBack={() => setView({ name: 'positions' })}
          onCancel={cancelPosition}
          onSettle={settlePosition}
          onRefundVoid={refundVoidPosition}
          onReboard={reboardPosition}
          onForget={forgetPosition}
        />
      )
    }
  }

  const positionsButton = (
    <span className='predict-positions-icon'>
      <Glyph name='lines' size={22} strokeWidth={2} />
      {activeCount > 0 ? <span className='predict-positions-icon__count'>{activeCount}</span> : null}
    </span>
  )

  const headerTitle =
    view.name === 'flow'
      ? view.flow === 'cap'
        ? t('sovereign.capTitle')
        : t('sovereign.carryTitle')
      : view.name === 'deal'
        ? t('sovereign.reviewDealTitle')
        : t('sovereign.title')

  return (
    <>
      <Header
        text={headerTitle}
        back={handleHeaderBack}
        auxIcon={positionsButton}
        auxAriaLabel={t('sovereign.positionsAria', { count: activeCount })}
        auxFunc={() => {
          hapticLight()
          setView({ name: 'positions' })
        }}
      />
      <Content>
        <Padded>
          <div className='sovereign-wrap' data-testid='sovereign-screen'>
            {config.configWarning === 'backup_key_conflict' ? (
              <p className='sovereign-warning mb-4' role='alert' data-testid='sovereign-config-warning'>
                {t('sovereign.backupKeyConflictBanner')}
              </p>
            ) : !config.rfqReady ? (
              <p className='sovereign-banner mb-4' role='status' data-testid='sovereign-preview-banner'>
                {t('sovereign.previewModeBanner')}
              </p>
            ) : null}

            {view.name === 'hub' ? (
              <>
                <div className='sovereign-hub-bar'>
                  <div className='predict-calls flex-1' role='tablist' aria-label={t('sovereign.title')}>
                    <button
                      type='button'
                      role='tab'
                      aria-selected={tab === 'earn'}
                      aria-checked={tab === 'earn'}
                      className='predict-call'
                      data-testid='sovereign-tab-earn'
                      onClick={() => {
                        hapticSubtle()
                        setTab('earn')
                      }}
                    >
                      {t('sovereign.tabEarn')}
                    </button>
                    <button
                      type='button'
                      role='tab'
                      aria-selected={tab === 'protect'}
                      aria-checked={tab === 'protect'}
                      className='predict-call'
                      data-testid='sovereign-tab-protect'
                      onClick={() => {
                        hapticSubtle()
                        setTab('protect')
                      }}
                    >
                      {t('sovereign.tabProtect')}
                    </button>
                  </div>
                  <button
                    type='button'
                    className='icon-button sovereign-how-btn'
                    aria-label={t('sovereign.howTitle')}
                    data-testid='sovereign-how-btn'
                    onClick={() => {
                      hapticLight()
                      setHowOpen(true)
                    }}
                  >
                    <Glyph name='info' size={20} strokeWidth={2} />
                  </button>
                </div>

                {tab === 'earn' ? (
                  <EarnPicker
                    spotCents={spotCents}
                    surface={surface}
                    defaultAmount={picksByFlow.cap.amount}
                    onPick={(flow) => setView({ name: 'flow', flow, step: 0 })}
                  />
                ) : (
                  <StagedFlow
                    flow='protect'
                    picks={picksByFlow.protect}
                    stepIndex={protectStep}
                    config={config}
                    spotCents={spotCents}
                    surface={surface}
                    surfaceUnavailable={surfaceUnavailable}
                    onChangePicks={(next) => updatePicks('protect', next)}
                    onChangeStep={setProtectStep}
                    onReviewDeal={(snapshot) => setView({ name: 'deal', snapshot, fromHubProtect: true })}
                  />
                )}
              </>
            ) : null}

            {view.name === 'flow' ? (
              <StagedFlow
                flow={view.flow}
                picks={picksByFlow[view.flow]}
                stepIndex={view.step}
                config={config}
                spotCents={spotCents}
                surface={surface}
                surfaceUnavailable={surfaceUnavailable}
                onChangePicks={(next) => updatePicks(view.flow, next)}
                onChangeStep={(step) => setView({ ...view, step })}
                onReviewDeal={(snapshot) => setView({ name: 'deal', snapshot, fromHubProtect: false })}
              />
            ) : null}

            {view.name === 'deal' ? (
              <DealView
                snapshot={view.snapshot}
                rfqReady={config.rfqReady}
                addressError={addressError}
                onEditTerms={() => stepBack()}
                onGetFirmPrice={() => setQuoteOpen(true)}
              />
            ) : null}
          </div>
        </Padded>
      </Content>

      {view.name === 'deal' ? (
        <FirmQuoteSheet
          isOpen={quoteOpen}
          snapshot={view.snapshot}
          onClose={() => setQuoteOpen(false)}
          onRequestQuotes={requestQuotes}
          onFundQuote={fundQuote}
          onFunded={(pos) => {
            setQuoteOpen(false)
            setView({ name: 'position', rfqId: pos.rfqId })
          }}
        />
      ) : null}

      <HowItWorksSheet isOpen={howOpen} onClose={() => setHowOpen(false)} />
    </>
  )
}
