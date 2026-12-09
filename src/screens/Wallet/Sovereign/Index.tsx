import { useContext, useEffect, useMemo, useRef, useState } from 'react'
import {
  ContractDesk,
  ContractList,
  paneButton,
  takeRequestedContract,
  useContractPane,
} from '../../../components/Contract'
import Content from '../../../components/Content'
import Header from '../../../components/Header'
import Padded from '../../../components/Padded'
import Glyph from '../../../icons/Glyph'
import { useIsDesktop } from '../../../hooks/useIsDesktop'
import { useSovereign } from '../../../hooks/useSovereign'
import { hapticLight } from '../../../lib/haptics'
import type { FlowPicks, OptionFlow } from '../../../lib/sovereign/adapter'
import { setEarnProtectTab, useEarnProtectTab, type EarnProtectTab } from '../../../lib/sovereign/tab'
import { NavigationContext, holdBackLayer } from '../../../providers/navigation'
import Choose from './Choose'
import { t } from './format'
import { defaultPicks } from './model'
import { isEarnPosition, sovereignRow } from './rows'
import Track from './Track'

type View = { name: 'choose' } | { name: 'list' } | { name: 'track'; rfqId: string }

/**
 * Earn (Sell your upside, Sell cover for a fall) and Protect: Choose, then the firm
 * price in a drawer over it, then Track for each contract it opens. A phone reaches the
 * contracts as a screen of their own; a desktop window keeps them in a pane beside.
 */
export default function Sovereign() {
  const { goBack } = useContext(NavigationContext)
  const sov = useSovereign()
  const { config, positions, refreshPositions } = sov
  const desktop = useIsDesktop()
  const pane = useContractPane()

  const tab = useEarnProtectTab()
  const [earnFlow, setEarnFlow] = useState<'cap' | 'carry'>('cap')
  const [view, setView] = useState<View>({ name: 'choose' })
  const [picks, setPicks] = useState<Record<OptionFlow, FlowPicks>>(() => ({
    cap: defaultPicks('cap', config.profile.collateralMin),
    carry: defaultPicks('carry', config.profile.collateralMin),
    protect: defaultPicks('protect', config.profile.collateralMin),
  }))
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000))
  const flow: OptionFlow = tab === 'protect' ? 'protect' : earnFlow

  // switching between Earn and Protect from the nav starts from Choose
  const shownTab = useRef<EarnProtectTab>(tab)
  useEffect(() => {
    if (shownTab.current === tab) return
    shownTab.current = tab
    setView({ name: 'choose' })
  }, [tab])

  // Home opens a contract here by id; it shows once positions load, then drops if not found.
  const requested = useRef<string | null>(null)
  const positionsChecked = useRef(false)
  useEffect(() => {
    if (requested.current === null) requested.current = takeRequestedContract('sovereign')
  }, [])
  useEffect(() => {
    if (!requested.current) return
    const pos = positions.find((p) => p.rfqId === requested.current)
    if (pos) {
      requested.current = null
      const target: EarnProtectTab = isEarnPosition(pos) ? 'earn' : 'protect'
      shownTab.current = target
      setEarnProtectTab(target)
      setView({ name: 'track', rfqId: pos.rfqId })
      return
    }
    if (positions.length > 0 || positionsChecked.current) requested.current = null
    else positionsChecked.current = true
  }, [positions])

  useEffect(() => {
    const id = setInterval(() => setNowSec(Math.floor(Date.now() / 1000)), 30_000)
    return () => clearInterval(id)
  }, [])

  useEffect(() => {
    if (view.name !== 'choose') void refreshPositions()
  }, [refreshPositions, view.name])

  const rows = useMemo(
    () => positions.filter((p) => isEarnPosition(p) === (tab === 'earn')).map((p) => sovereignRow(p, nowSec)),
    [nowSec, positions, tab],
  )
  const actionCount = rows.filter((row) => row.status === 'action').length
  const tracked = view.name === 'track' ? positions.find((p) => p.rfqId === view.rfqId) : undefined
  const shown = tracked ? 'track' : view.name === 'list' && !desktop ? 'list' : 'choose'

  // a phone steps back from a contract to the list; a desktop window has the list beside it
  const back = (): boolean => {
    if (shown === 'track') return (setView(desktop ? { name: 'choose' } : { name: 'list' }), true)
    if (shown === 'list') return (setView({ name: 'choose' }), true)
    return false
  }
  // the hardware and browser Back step through the screens before leaving
  const backRef = useRef(back)
  backRef.current = back
  const inside = shown !== 'choose'
  useEffect(() => {
    if (!inside) return
    return holdBackLayer(() => {
      backRef.current()
    })
  }, [inside])

  const select = (rfqId: string) => setView({ name: 'track', rfqId })
  const list = <ContractList rows={rows} onSelect={select} testId='sovereign-contracts' />

  const header = (
    <Header
      text={
        shown === 'list'
          ? t('contract.yourContracts')
          : tab === 'earn'
            ? t('sovereign.tabEarn')
            : t('sovereign.tabProtect')
      }
      back={() => {
        if (!back()) goBack()
      }}
      {...(desktop
        ? pane.open
          ? {}
          : paneButton(rows, pane.toggle)
        : shown === 'choose'
          ? {
              auxIcon: (
                <span className='cx-pane-toggle'>
                  <Glyph name='clock' size={22} strokeWidth={2} />
                  {actionCount ? <i className='cx-dot' aria-hidden='true' /> : null}
                </span>
              ),
              auxAriaLabel: t('contract.yourContracts'),
              auxFunc: () => {
                hapticLight()
                setView({ name: 'list' })
              },
            }
          : {})}
    />
  )

  const main =
    shown === 'track' && tracked ? (
      <Track
        key={tracked.rfqId}
        position={tracked}
        sov={sov}
        nowSec={nowSec}
        onRemoved={() =>
          setView((cur) =>
            cur.name === 'track' && cur.rfqId === tracked.rfqId ? { name: desktop ? 'choose' : 'list' } : cur,
          )
        }
      />
    ) : shown === 'list' ? (
      <Content>
        <Padded>{list}</Padded>
      </Content>
    ) : (
      <Choose
        sov={sov}
        flow={flow}
        picks={picks[flow]}
        nowSec={nowSec}
        onFlow={setEarnFlow}
        onPicks={(next) => setPicks((prev) => ({ ...prev, [flow]: next }))}
        onFunded={(pos) => select(pos.rfqId)}
      />
    )

  return (
    <ContractDesk active={desktop} pane={list} paneOpen={pane.open} onHidePane={pane.toggle}>
      {header}
      {main}
    </ContractDesk>
  )
}
