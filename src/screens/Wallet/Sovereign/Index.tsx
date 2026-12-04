import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import Button from '../../../components/Button'
import ButtonsOnBottom from '../../../components/ButtonsOnBottom'
import Content from '../../../components/Content'
import Header from '../../../components/Header'
import Padded from '../../../components/Padded'
import Glyph from '../../../icons/Glyph'
import { useSovereign } from '../../../hooks/useSovereign'
import { hapticLight, hapticSubtle } from '../../../lib/haptics'
import { protectCostRange, type FlowPicks, type OptionFlow } from '../../../lib/sovereign/adapter'
import { ConfigContext } from '../../../providers/config'
import { useOptionsTranslation } from './english'
import { useIsDesktop } from '../../../hooks/useIsDesktop'
import { NavigationContext, holdBackLayer } from '../../../providers/navigation'
import Deal from './Deal'
import Flow from './Flow'
import HowSheet from './HowSheet'
import PositionDetail from './PositionDetail'
import PositionsList from './PositionsList'
import { formatOptionBtc, formatShareRange } from './format'
import { FLOW_STEPS, defaultPicks, earnShareRange, type DealSnapshot } from './model'

type Tab = 'earn' | 'protect'

type View =
  | { name: 'hub' }
  | { name: 'flow'; flow: OptionFlow; step: number }
  | { name: 'deal'; snapshot: DealSnapshot }
  | { name: 'positions' }
  | { name: 'position'; rfqId: string }

/**
 * Options: Earn (Capped upside, Downside risk) and Protect, each a few short
 * questions ending on the deal, then a firm price from the desk; and the
 * positions they open. One screen at a time, with Back stepping through them.
 */
export default function Sovereign() {
  const { goBack } = useContext(NavigationContext)
  const { config: walletConfig } = useContext(ConfigContext)
  const { t } = useOptionsTranslation()
  const sov = useSovereign()
  const { config, spotCents, surface, positions, activeCount, refreshPositions } = sov
  const desktop = useIsDesktop()

  const [tab, setTab] = useState<Tab>('earn')
  const [view, setView] = useState<View>({ name: 'hub' })
  const [picks, setPicks] = useState<Record<OptionFlow, FlowPicks>>(() => ({
    cap: defaultPicks('cap', config.profile.collateralMin),
    carry: defaultPicks('carry', config.profile.collateralMin),
    protect: defaultPicks('protect', config.profile.collateralMin),
  }))
  const [howOpen, setHowOpen] = useState(false)
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000))

  useEffect(() => {
    const id = setInterval(() => setNowSec(Math.floor(Date.now() / 1000)), 1_000)
    return () => clearInterval(id)
  }, [])

  useEffect(() => {
    if (view.name === 'positions' || view.name === 'position') void refreshPositions()
  }, [refreshPositions, view.name])

  const back = useCallback((): boolean => {
    if (view.name === 'position') return (setView({ name: 'positions' }), true)
    if (view.name === 'positions') return (setView({ name: 'hub' }), true)
    if (view.name === 'deal') {
      const flow = view.snapshot.flow
      setView({ name: 'flow', flow, step: FLOW_STEPS[flow].length - 1 })
      return true
    }
    if (view.name === 'flow') {
      setView(view.step > 0 ? { ...view, step: view.step - 1 } : { name: 'hub' })
      return true
    }
    return false
  }, [view])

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

  const startFlow = (flow: OptionFlow) => {
    hapticLight()
    setView({ name: 'flow', flow, step: 0 })
  }

  // What each strategy pays or costs on the hub, always for 30 days.
  const ranges = useMemo(() => {
    const ctx = { spot: spotCents, points: surface, now: nowSec - (nowSec % 60) }
    return {
      cap: earnShareRange('cap', { ...picks.cap, days: 30 }, ctx),
      carry: earnShareRange('carry', { ...picks.carry, days: 30 }, ctx),
      protect: protectCostRange({ ...picks.protect, days: 30 }, ctx),
    }
    // The minute is enough: ranges move with the market, not the clock.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [picks, spotCents, surface, Math.floor(nowSec / 60)])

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

  if (view.name === 'position') {
    const found = positions.find((p) => p.rfqId === view.rfqId)
    if (found) {
      return (
        <PositionDetail
          position={found}
          spotCents={spotCents}
          nowSec={nowSec}
          onBack={() => setView({ name: 'positions' })}
          onCancel={sov.cancelPosition}
          onSettle={sov.settlePosition}
          onRefundVoid={sov.refundVoidPosition}
          onReboard={sov.reboardPosition}
          onForget={sov.forgetPosition}
        />
      )
    }
  }

  if (view.name === 'flow') {
    return (
      <Flow
        flow={view.flow}
        step={view.step}
        picks={picks[view.flow]}
        config={config}
        spotCents={spotCents}
        surface={surface}
        surfaceUnavailable={sov.surfaceUnavailable}
        nowSec={nowSec}
        onBack={back}
        onPicks={(next) => setPicks((prev) => ({ ...prev, [view.flow]: next }))}
        onStep={(step) => setView({ ...view, step })}
        onDeal={(snapshot) => setView({ name: 'deal', snapshot })}
      />
    )
  }

  if (view.name === 'deal') {
    return (
      <Deal
        snapshot={view.snapshot}
        rfqReady={config.rfqReady}
        addressError={sov.addressError}
        nowSec={nowSec}
        onBack={back}
        onEdit={(step) => setView({ name: 'flow', flow: view.snapshot.flow, step })}
        onRequestQuotes={sov.requestQuotes}
        onFundQuote={sov.fundQuote}
        onFunded={(pos) => setView({ name: 'position', rfqId: pos.rfqId })}
      />
    )
  }

  const positionsButton = (
    <span className='predict-positions-icon'>
      <Glyph name='lines' size={22} strokeWidth={2} />
      {activeCount > 0 ? <span className='predict-positions-icon__count'>{activeCount}</span> : null}
    </span>
  )

  const strategies = [
    { flow: 'cap' as const, glyph: 'trendUp' as const, range: ranges.cap },
    { flow: 'carry' as const, glyph: 'trendDown' as const, range: ranges.carry },
  ]

  // The hub itself; a desktop window puts your positions beside it.
  const hubBody = (
    <>
      <Content className='sovereign-content'>
        <Padded>
          <div className='sovereign-wrap' data-testid='sovereign-screen'>
            {config.configWarning === 'backup_key_conflict' ? (
              <p
                className='sovereign-notice sovereign-notice--warn'
                role='alert'
                data-testid='sovereign-config-warning'
              >
                {t('sovereign.backupKeyConflict')}
              </p>
            ) : !config.rfqReady ? (
              <p className='predict-status sovereign-status' role='status' data-testid='sovereign-preview-banner'>
                <span className='predict-tag'>{t('sovereign.previewTag')}</span>
                {t('sovereign.previewStatus')}
              </p>
            ) : null}

            <div className='predict-calls' role='radiogroup' aria-label={t('sovereign.title')}>
              {(['earn', 'protect'] as const).map((id) => (
                <button
                  key={id}
                  type='button'
                  role='radio'
                  aria-checked={tab === id}
                  className='predict-call'
                  data-testid={`sovereign-tab-${id}`}
                  onClick={() => {
                    hapticSubtle()
                    setTab(id)
                  }}
                >
                  <Glyph name={id === 'earn' ? 'layers' : 'shield'} size={18} strokeWidth={2} />
                  {id === 'earn' ? t('sovereign.tabEarn') : t('sovereign.tabProtect')}
                </button>
              ))}
            </div>

            {tab === 'earn' ? (
              <section className='sovereign-hub' aria-labelledby='sovereign-earn-title'>
                <h2 id='sovereign-earn-title' className='predict-summary'>
                  {t('sovereign.earnTitle')}
                </h2>
                <p className='sovereign-lede'>{t('sovereign.earnLede')}</p>
                <h3 className='home-section-label sovereign-hub__label'>{t('sovereign.chooseStrategy')}</h3>
                <div>
                  {strategies.map((s) => (
                    <button
                      key={s.flow}
                      type='button'
                      className='predict-card sovereign-strategy'
                      data-testid={`sovereign-pick-${s.flow}`}
                      onClick={() => startFlow(s.flow)}
                    >
                      <span className='predict-well predict-well--tint'>
                        <Glyph name={s.glyph} size={20} strokeWidth={2} />
                      </span>
                      <span className='flex min-w-0 flex-1 flex-col gap-0.5 text-left'>
                        <span className='predict-card__title'>
                          {s.flow === 'cap' ? t('sovereign.capTitle') : t('sovereign.carryTitle')}
                        </span>
                        <span className='sovereign-strategy__rate'>
                          <span className='predict-tag predict-tag--won'>
                            {s.range
                              ? formatShareRange(s.range.lo, s.range.hi, (lo, hi) =>
                                  t('sovereign.shareRange', { lo, hi }),
                                )
                              : t('sovereign.sharePending')}
                          </span>
                          {s.range ? <span>{t('sovereign.forThirtyDays')}</span> : null}
                        </span>
                        <span className='predict-note'>
                          {s.flow === 'cap' ? t('sovereign.capBody') : t('sovereign.carryBody')}
                        </span>
                      </span>
                      <Glyph name='chevronRight' size={18} strokeWidth={2} className='sovereign-strategy__chev' />
                    </button>
                  ))}
                </div>
                <p className='predict-note sovereign-foot'>
                  {t('sovereign.shareFootnote')}{' '}
                  <button
                    type='button'
                    className='sovereign-link'
                    data-testid='sovereign-how-link'
                    onClick={() => setHowOpen(true)}
                  >
                    {t('sovereign.howLink')}
                  </button>
                </p>
              </section>
            ) : (
              <section className='sovereign-hub' aria-labelledby='sovereign-protect-title'>
                <h2 id='sovereign-protect-title' className='predict-summary'>
                  {t('sovereign.protectTitle')}
                </h2>
                <p className='sovereign-lede'>
                  {t('sovereign.protectLede')}{' '}
                  <button
                    type='button'
                    className='sovereign-link'
                    data-testid='sovereign-how-link'
                    onClick={() => setHowOpen(true)}
                  >
                    {t('sovereign.howLink')}
                  </button>
                </p>
                <div className='mt-2'>
                  {(
                    [
                      ['lock', t('sovereign.protectKeepTitle'), t('sovereign.protectKeep')],
                      ['check', t('sovereign.protectPaidTitle'), t('sovereign.protectPaid')],
                    ] as const
                  ).map(([icon, title, body]) => (
                    <div key={title} className='predict-step'>
                      <span className='predict-well predict-well--tint'>
                        <Glyph name={icon} size={20} strokeWidth={2} />
                      </span>
                      <span className='flex flex-col gap-0.5'>
                        <span className='predict-step__title'>{title}</span>
                        <span className='predict-note'>{body}</span>
                      </span>
                    </div>
                  ))}
                </div>
              </section>
            )}
          </div>
        </Padded>
      </Content>

      {tab === 'protect' ? (
        <ButtonsOnBottom>
          <p className='predict-estimate' data-testid='sovereign-protect-range'>
            {ranges.protect
              ? t('sovereign.protectRange', { lo: formatOptionBtc(ranges.protect.loSats, walletConfig.unit) })
              : t('sovereign.protectRangePending')}
          </p>
          <Button
            label={t('sovereign.protectStart')}
            onClick={() => startFlow('protect')}
            testId='sovereign-pick-protect'
          />
        </ButtonsOnBottom>
      ) : null}
    </>
  )

  return (
    <>
      <Header
        text={t('sovereign.title')}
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
          <div className='sovereign-desk__main'>{hubBody}</div>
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
        hubBody
      )}

      <HowSheet isOpen={howOpen} onClose={() => setHowOpen(false)} />
    </>
  )
}
