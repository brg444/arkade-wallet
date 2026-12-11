import { useEffect, useRef, useState } from 'react'
import Content from '../../../components/Content'
import {
  ContractDesk,
  ContractList,
  paneButton,
  takeRequestedContract,
  useContractPane,
} from '../../../components/Contract'
import Header from '../../../components/Header'
import IntroSheet, { introSeen } from '../../../components/IntroSheet'
import Padded from '../../../components/Padded'
import { useIsDesktop } from '../../../hooks/useIsDesktop'
import Glyph from '../../../icons/Glyph'
import { useTranslation } from '../../../providers/language'
import { advanceRow, t } from './Advance/rows'
import Track from './Advance/Track'
import { useAdvance, type UsdcAdvanceOverrides } from './Advance/useAdvance'
import { useNcl } from './Advance/useNcl'
import BorrowChoose from './Borrow/Choose'
import { copy } from './Borrow/copy'
import Loan from './Borrow/Loan'
import { loanRow } from './Borrow/model'
import BorrowReview from './Borrow/Review'
import { SafeSheet } from './Borrow/Sheets'

export type { UsdcAdvanceOverrides } from './Advance/useAdvance'

const BORROW_INTRO_KEY = 'arkade-borrow-intro-v1'

/** Borrow dollars' first-visit sketch: the loan repaid from the Bitcoin below the line, more back above it. */
const borrowIntroArt = (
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

/**
 * Borrow dollars: a Bitcoin-backed loan on the tokenized non-callable series, chosen on one
 * screen, confirmed in the review drawer and tracked until it is repaid. Get dollars' any-date
 * advance no longer opens here; its positions stay listed and tracked until they end.
 */
export default function UsdcAdvance({ back, overrides }: { back: () => void; overrides?: UsdcAdvanceOverrides }) {
  const { t: tr } = useTranslation()
  const desktop = useIsDesktop()
  const pane = useContractPane()
  const [view, setView] = useState<View>({ kind: 'choose' })
  const [reviewOpen, setReviewOpen] = useState(false)
  const [safeOpen, setSafeOpen] = useState(false)
  const [introOpen, setIntroOpen] = useState(() => !introSeen(BORROW_INTRO_KEY))
  const a = useAdvance(overrides, (id) => setView({ kind: 'track', id }), { quoting: false })
  const ncl = useNcl((id) => {
    setReviewOpen(false)
    setView({ kind: 'ncl', id })
  })
  const now = useNow(reviewOpen || a.closingTarget !== null || ncl.exitQuote !== null)

  // Home and the desktop pane open a loan or a position on arrival.
  const requested = useRef<string | null>(null)
  useEffect(() => {
    if (requested.current === null) requested.current = takeRequestedContract('dollars')
  }, [])
  useEffect(() => {
    const id = requested.current
    if (!id) return
    if (id.startsWith('ncl:')) {
      if (ncl.positions.some((pos) => pos.id === id.slice(4))) {
        requested.current = null
        setView({ kind: 'ncl', id: id.slice(4) })
      }
      return
    }
    const match = a.collateralPositions.find((pos) => pos.rfqId === id)
    if (match) {
      requested.current = null
      setView({ kind: 'track', id: match.rfqId })
    }
  }, [a.collateralPositions, ncl.positions])

  const select = (id: string) => {
    a.dismissClose()
    ncl.clearError()
    if (id.startsWith('ncl:')) {
      setView({ kind: 'ncl', id: id.slice(4) })
      return
    }
    setView({ kind: 'track', id })
  }
  const rows = [
    ...ncl.positions.map((pos) => loanRow(pos, now)),
    ...a.collateralPositions.map((pos) => advanceRow(pos, now)),
  ]
  const tracked = view.kind === 'track' ? a.collateralPositions.find((pos) => pos.rfqId === view.id) : undefined
  const trackedNcl = view.kind === 'ncl' ? ncl.positions.find((pos) => pos.id === view.id) : undefined
  const shown = tracked || trackedNcl ? 'track' : view.kind === 'list' && !desktop ? 'list' : 'choose'
  const list = <ContractList rows={rows} onSelect={select} testId='collateral-positions' />
  const emergencyDays = ncl.selectedEntry
    ? Math.max(1, Math.round(Number(ncl.selectedEntry.series.emergencyDelay) / 86_400))
    : 30

  const review = () => {
    ncl.clearError()
    setReviewOpen(true)
    void ncl.prepareFirmOpen()
  }

  const choose = (
    <>
      <BorrowChoose ncl={ncl} now={now} onReview={review} />
      <BorrowReview
        ncl={ncl}
        now={now}
        isOpen={reviewOpen}
        onClose={() => {
          if (ncl.busy) return
          setReviewOpen(false)
          ncl.clearFirmOpen()
        }}
        onSafe={() => setSafeOpen(true)}
        onRetry={review}
      />
      <SafeSheet isOpen={safeOpen} onClose={() => setSafeOpen(false)} emergencyDays={emergencyDays} />
      <IntroSheet
        storageKey={BORROW_INTRO_KEY}
        isOpen={introOpen}
        onClose={() => setIntroOpen(false)}
        art={borrowIntroArt}
        title={copy.introTitle}
        body={copy.introBody}
        steps={[
          { icon: 'lock', title: copy.introLockTitle, body: copy.introLock },
          { icon: 'dollar', title: copy.introDollarsTitle, body: copy.introDollars },
          { icon: 'clock', title: copy.introEndTitle, body: copy.introEnd },
        ]}
        note={copy.introNote}
        start={copy.introStart}
        testId='borrow-intro'
      />
    </>
  )

  const header = (
    <Header
      text={shown === 'list' ? t('contract.yourContracts') : trackedNcl ? copy.loanTitle : tr('usdc.advanceTitle')}
      back={
        shown === 'choose'
          ? back
          : () => {
              a.dismissClose()
              ncl.clearError()
              ncl.clearExitQuote()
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
        <Loan
          key={trackedNcl.id}
          pos={trackedNcl}
          ncl={ncl}
          now={now}
          onBorrowAgain={() => {
            ncl.clearError()
            setView({ kind: 'choose' })
          }}
        />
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
