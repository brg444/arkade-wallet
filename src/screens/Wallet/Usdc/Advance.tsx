import { useEffect, useRef, useState } from 'react'
import Button from '../../../components/Button'
import Content from '../../../components/Content'
import {
  ContractDesk,
  ContractList,
  AddBitcoinFoot,
  paneButton,
  takeRequestedContract,
  useContractPane,
  type FirmPrice,
} from '../../../components/Contract'
import Header from '../../../components/Header'
import IntroSheet, { introSeen } from '../../../components/IntroSheet'
import Padded from '../../../components/Padded'
import { useIsDesktop } from '../../../hooks/useIsDesktop'
import Glyph from '../../../icons/Glyph'
import { useTranslation } from '../../../providers/language'
import { advanceRow, btc, day, disclose, t, usd } from './Advance/rows'
import Choose from './Advance/Choose'
import NclSeriesSection from './Advance/NclSeriesSection'
import NclTrack, { nclContractStatus } from './Advance/NclTrack'
import Review from './Advance/Review'
import Track from './Advance/Track'
import { deskRefusalMessage, useAdvance, type UsdcAdvanceOverrides } from './Advance/useAdvance'
import { useNcl } from './Advance/useNcl'

export type { UsdcAdvanceOverrides } from './Advance/useAdvance'

const REVIEW_LABEL = 'Review terms'
const DOLLARS_INTRO_KEY = 'arkade-dollars-intro-v1'

/** Get dollars' first-visit sketch: what comes back at the end, nothing below the price and more as Bitcoin rises. */
const dollarsIntroArt = (
  <svg viewBox='0 0 320 112' aria-hidden='true'>
    <line className='predict-chart__close' x1='110' x2='110' y1='0' y2='112' />
    <path className='advance-art__all' d='M0,104 L320,104' />
    <path className='advance-art__cap' d='M0,104 L110,104 L320,14' />
  </svg>
)

type View = { kind: 'choose' } | { kind: 'list' } | { kind: 'track'; id: string } | { kind: 'ncl'; id: string }

/** Unix seconds, ticking each second while a price is held and every 30s otherwise. */
function useNow(fast: boolean) {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000))
  useEffect(() => {
    setNow(Math.floor(Date.now() / 1000))
    const timer = setInterval(() => setNow(Math.floor(Date.now() / 1000)), fast ? 1_000 : 30_000)
    return () => clearInterval(timer)
  }, [fast])
  return now
}

/** Get dollars: Choose with the firm price drawer, Track for each position, and the contracts list. */
export default function UsdcAdvance({ back, overrides }: { back: () => void; overrides?: UsdcAdvanceOverrides }) {
  const { t: tr } = useTranslation()
  const desktop = useIsDesktop()
  const pane = useContractPane()
  const [view, setView] = useState<View>({ kind: 'choose' })
  const [firmOpen, setFirmOpen] = useState(false)
  const [introOpen, setIntroOpen] = useState(() => !introSeen(DOLLARS_INTRO_KEY))
  const a = useAdvance(overrides, (id) => {
    setFirmOpen(false)
    setView({ kind: 'track', id })
  })
  const ncl = useNcl((id) => {
    setView({ kind: 'ncl', id })
  })
  const now = useNow(firmOpen || a.closingTarget !== null || ncl.firmOpen !== null)

  // Home and the desktop pane open a position on arrival.
  const requested = useRef<string | null>(null)
  useEffect(() => {
    if (requested.current === null) requested.current = takeRequestedContract('dollars')
  }, [])
  useEffect(() => {
    if (!requested.current) return
    const match = a.collateralPositions.find((pos) => pos.rfqId === requested.current)
    requested.current = null
    if (match) setView({ kind: 'track', id: match.rfqId })
  }, [a.collateralPositions])

  const select = (id: string) => {
    a.dismissClose()
    if (id.startsWith('ncl:')) {
      setView({ kind: 'ncl', id: id.slice(4) })
      return
    }
    setView({ kind: 'track', id })
  }
  const nclRows = ncl.positions.map((pos) => ({
    id: `ncl:${pos.id}`,
    icon: 'dollar' as const,
    title: `${pos.symbol} · ${btc(pos.btcNotionalSats)}`,
    sub: t('dollars.until', { date: day(pos.expiry) }),
    status: nclContractStatus(pos, now),
    endsAt: pos.expiry,
  }))
  const rows = [...a.collateralPositions.map((pos) => advanceRow(pos, now)), ...nclRows]
  const tracked = view.kind === 'track' ? a.collateralPositions.find((pos) => pos.rfqId === view.id) : undefined
  const trackedNcl = view.kind === 'ncl' ? ncl.positions.find((pos) => pos.id === view.id) : undefined
  const shown = tracked || trackedNcl ? 'track' : view.kind === 'list' && !desktop ? 'list' : 'choose'
  const list = <ContractList rows={rows} onSelect={select} testId='collateral-positions' />

  const req = a.requestParams
  const d = a.disclosure
  const target = a.usableTargetUsd ?? 0
  const strikeUsd = req ? req.strikeCents / 100 : 0
  const kept = (exact: boolean) =>
    t('dollars.the', {
      what:
        d && d.expectedUsdc !== null
          ? usd(d.expectedUsdc, exact)
          : d
            ? btc(d.btcAdvanceSats, exact)
            : usd(target, exact),
    })
  const terms = (exact: boolean) =>
    req
      ? disclose({
          locked: btc(req.collateralSats, exact),
          kept: kept(exact),
          expirySec: req.expirySec,
          strikeCents: req.strikeCents,
          limitCents: req.limitCents,
        })
      : null

  const chooseError = a.errorFor('choose')
  const secondsLeft = Math.max(0, a.validUntil - now)
  const firmTransient = Boolean(
    (a.refusalKind && a.refusalKind !== 'capacity') || (!a.refusalKind && a.previewTransientError),
  )
  const firm: FirmPrice =
    a.refusalKind || (a.blocker && !a.busy)
      ? {
          state: 'refused',
          message: a.refusalKind ? deskRefusalMessage(a.refusalKind, target) : a.blocker,
          cta: firmTransient ? t('common.tryAgain') : t('dollars.changeAmount'),
          onCta: firmTransient
            ? () => {
                a.clearSubmit()
                a.refreshPreview()
              }
            : () => setFirmOpen(false),
        }
      : !req || !d || (!a.busy && a.preview.status !== 'ready')
        ? { state: 'fetching' }
        : secondsLeft <= 0 && !a.busy
          ? { state: 'expired', error: chooseError || undefined }
          : {
              state: 'held',
              number: d.expectedUsdc !== null ? usd(d.expectedUsdc, true) : btc(d.btcAdvanceSats, true),
              what: d.expectedUsdc !== null ? t('dollars.firmAbout') : t('dollars.toYouToday'),
              secondsLeft,
              secondsHeld: Math.max(1, a.validUntil - a.quotedAt),
              disclosure: terms(true)!,
              ack: t('dollars.ack', {
                btc: btc(req.collateralSats, true),
                strike: usd(strikeUsd),
                date: day(req.expirySec),
              }),
              busy: a.busy,
              error: chooseError,
            }

  const choose = (
    <>
      <Choose
        a={a}
        foot={
          <>
            {a.needsBitcoin ? (
              <AddBitcoinFoot reason={a.blocker} testId='collateral-advance-error' />
            ) : a.previewTransientError ? (
              <Button
                label={t('common.tryAgain')}
                testId='collateral-advance-retry'
                onClick={() => {
                  a.clearSubmit()
                  a.refreshPreview()
                }}
              />
            ) : (
              <Button
                label={REVIEW_LABEL}
                loading={a.preview.status === 'loading'}
                disabled={!a.canReview}
                testId='collateral-advance-review'
                onClick={() => {
                  a.clearSubmit()
                  if (a.validUntil <= Math.floor(Date.now() / 1000)) a.refreshPreview()
                  setFirmOpen(true)
                }}
              />
            )}
            <NclSeriesSection ncl={ncl} now={now} />
          </>
        }
      />
      <Review
        a={a}
        price={firm}
        isOpen={firmOpen}
        onClose={() => {
          if (a.stage === 'idle') setFirmOpen(false)
        }}
        confirm={req ? t('dollars.lock', { btc: btc(req.collateralSats, true) }) : t('contract.getFirmPrice')}
        onConfirm={() => void a.handleConfirm()}
        onRetry={a.refreshPreview}
      />
      <IntroSheet
        storageKey={DOLLARS_INTRO_KEY}
        isOpen={introOpen}
        onClose={() => setIntroOpen(false)}
        art={dollarsIntroArt}
        title={t('dollars.introTitle')}
        body={t('dollars.introBody')}
        steps={[
          { icon: 'lock', title: t('dollars.introLockTitle'), body: t('dollars.introLock') },
          { icon: 'dollar', title: t('dollars.introDollarsTitle'), body: t('dollars.introDollars') },
          { icon: 'clock', title: t('dollars.introEndTitle'), body: t('dollars.introEnd') },
        ]}
        note={t('dollars.introNote')}
        start={t('dollars.introStart')}
        testId='dollars-intro'
      />
    </>
  )

  const header = (
    <Header
      text={shown === 'list' ? t('contract.yourContracts') : tr('usdc.advanceTitle')}
      back={
        shown === 'choose'
          ? back
          : () => {
              a.dismissClose()
              setView({ kind: shown === 'track' && !desktop ? 'list' : 'choose' })
            }
      }
      {...(desktop
        ? pane.open
          ? {}
          : paneButton(rows, pane.toggle)
        : shown === 'choose'
          ? {
              auxIcon: <Glyph name='clock' size={22} strokeWidth={2} />,
              auxAriaLabel: t('contract.yourContracts'),
              auxFunc: () => setView({ kind: 'list' }),
            }
          : {})}
    />
  )
  return (
    <ContractDesk active={desktop} pane={list} paneOpen={pane.open} onHidePane={pane.toggle}>
      {header}
      {tracked ? (
        <Track key={tracked.rfqId} pos={tracked} advance={a} now={now} />
      ) : trackedNcl ? (
        <NclTrack key={trackedNcl.id} pos={trackedNcl} ncl={ncl} now={now} />
      ) : shown === 'list' ? (
        <Content>
          <Padded>{list}</Padded>
        </Content>
      ) : (
        choose
      )}
    </ContractDesk>
  )
}
