import { useContext, useEffect, useState, type ReactNode } from 'react'
import { isEnded, t } from '../../components/Contract'
import TokenLogo from '../../components/TokenLogo'
import Glyph, { type GlyphName } from '../../icons/Glyph'
import { hapticLight } from '../../lib/haptics'
import { formatCountdown, upcomingWindows } from '../../lib/predict/pricing'
import { setEarnProtectTab, type EarnProtectTab } from '../../lib/sovereign/tab'
import { useTranslation } from '../../providers/language'
import { NavigationContext, Pages } from '../../providers/navigation'
import type { useHomeContracts } from './HomeContracts'
import './HomeFeatures.css'

type Contracts = ReturnType<typeof useHomeContracts>

/** Open contracts per feature, from the same rows the contracts list uses. */
export const openCount = (contracts: Contracts, feature: string) =>
  contracts.rows.filter((row) => row.id.startsWith(`${feature}:`) && !isEnded(row.status)).length

type FeatureKey = 'predict' | 'earn' | 'protect' | 'dollars'

/** One tile of the Do more with Bitcoin section. The first of three runs full width. */
function Tile({
  icon,
  coin,
  title,
  line,
  tag,
  tagTestId,
  wide,
  onOpen,
  testId,
}: {
  icon?: GlyphName
  coin?: boolean
  title: string
  line: ReactNode
  tag?: string
  tagTestId?: string
  wide?: boolean
  onOpen: () => void
  testId: string
}) {
  return (
    <button
      type='button'
      className={wide ? 'feature-tile feature-tile--wide focusable' : 'feature-tile focusable'}
      onClick={onOpen}
      data-testid={testId}
    >
      {coin ? (
        <span className='feature-tile__lead feature-tile__coin' aria-hidden='true'>
          <TokenLogo ticker='BTC' />
        </span>
      ) : (
        <span className='feature-tile__lead feature-tile__well' aria-hidden='true'>
          <Glyph name={icon!} size={17} strokeWidth={2} />
        </span>
      )}
      <span className='feature-tile__text'>
        <span className='feature-tile__title'>{title}</span>
        <span className='feature-tile__line'>{line}</span>
      </span>
      {tag ? (
        <span className='feature-tile__tag' data-testid={tagTestId}>
          {tag}
        </span>
      ) : wide ? (
        <Glyph name='chevronRight' size={18} strokeWidth={2} className='feature-tile__chev' />
      ) : null}
    </button>
  )
}

/** Predict's line: the call is always higher or lower, then a countdown to the next close. */
function PredictLine() {
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000))
  useEffect(() => {
    const id = setInterval(() => {
      if (document.visibilityState !== 'hidden') setNowSec(Math.floor(Date.now() / 1000))
    }, 1_000)
    return () => clearInterval(id)
  }, [])
  const next = upcomingWindows(nowSec, 1)[0] ?? 0
  return (
    <>
      {t('contract.homeTilePredict')}
      {next ? (
        <>
          {' · '}
          <span className='cx-num' data-testid='home-predict-countdown'>
            {formatCountdown(next - nowSec)}
          </span>
        </>
      ) : null}
    </>
  )
}

/**
 * Phone Home: every contract feature that is switched on, in one section.
 * One feature runs full width, two share a row, three put the first full
 * width over a pair, four make a 2 x 2. With none on, nothing renders.
 */
export function HomeFeatures({ enabled, contracts }: { enabled: Record<FeatureKey, boolean>; contracts: Contracts }) {
  const { navigate } = useContext(NavigationContext)
  const { t: tr } = useTranslation()
  const keys = (['predict', 'earn', 'protect', 'dollars'] as const).filter((key) => enabled[key])
  if (keys.length === 0) return null

  const open = (feature: string) => openCount(contracts, feature)
  const tag = (count: number) => (count ? t('contract.homeOpenTag', { count }) : undefined)
  const earnProtect = (tab: EarnProtectTab) => () => {
    hapticLight()
    setEarnProtectTab(tab)
    navigate(Pages.Sovereign)
  }
  const go = (page: Pages) => () => {
    hapticLight()
    navigate(page)
  }
  const wide = (key: FeatureKey) => keys.length === 1 || (keys.length === 3 && keys[0] === key)

  const tiles: Record<FeatureKey, ReactNode> = {
    predict: (
      <Tile
        key='predict'
        coin
        title={tr('predict.title')}
        line={<PredictLine />}
        tag={tag(open('predict'))}
        tagTestId='home-predict-active'
        wide={wide('predict')}
        onOpen={go(Pages.Predict)}
        testId='home-action-predict'
      />
    ),
    earn: (
      <Tile
        key='earn'
        icon='layers'
        title={tr('sovereign.tabEarn')}
        line={t('contract.homeTileEarn')}
        tag={tag(open('earn'))}
        wide={wide('earn')}
        onOpen={earnProtect('earn')}
        testId='home-action-earn'
      />
    ),
    protect: (
      <Tile
        key='protect'
        icon='shield'
        title={tr('sovereign.tabProtect')}
        line={t('contract.tileProtect')}
        tag={tag(open('protect'))}
        wide={wide('protect')}
        onOpen={earnProtect('protect')}
        testId='home-action-protect'
      />
    ),
    dollars: (
      <Tile
        key='dollars'
        icon='dollar'
        title={tr('usdc.advanceTitle')}
        line={t('contract.homeTileDollars')}
        tag={tag(open('dollars'))}
        tagTestId='home-advance-active'
        wide={wide('dollars')}
        onOpen={go(Pages.Advance)}
        testId='home-action-advance'
      />
    ),
  }

  return (
    <section className='home-section' aria-labelledby='home-features-title'>
      <div className='home-section__header'>
        <h2 className='home-section-label' id='home-features-title'>
          {t('contract.homeMoreTitle')}
        </h2>
      </div>
      <div className='feature-grid'>{keys.map((key) => tiles[key])}</div>
    </section>
  )
}
